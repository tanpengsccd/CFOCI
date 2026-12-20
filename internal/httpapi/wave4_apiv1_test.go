package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/config"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

func generateTestRSAKey(t *testing.T) (string, string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(key),
	})
	return string(keyPEM), ociclient.FingerprintOf(&key.PublicKey)
}

func (h *harness) doV1(method, path string, body any, headers map[string]string) *http.Response {
	h.t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			h.t.Fatal(err)
		}
	}
	req, err := http.NewRequest(method, h.srv.URL+path, &buf)
	if err != nil {
		h.t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	// 使用不含 CookieJar 的独立客户端，确保测试纯令牌鉴权不混入 Web 会话 Cookie。
	cli := &http.Client{Timeout: 10 * time.Second}
	resp, err := cli.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	return resp
}

func TestAPITokenManagementOpenAPIETagCORSAndHardIsolation(t *testing.T) {
	h := newHarnessWithConfig(t, config.Config{
		TrustProxyHeaders: true,
		SessionTTL:        time.Hour,
	})
	h.setupAndLogin()

	// 1. 预置 2 个测试账号与 1 台缓存实例（私钥永远不得泄露）。
	ctx := context.Background()
	pem1, fp1 := generateTestRSAKey(t)
	acc1, err := h.store.CreateAccount(ctx, store.NewAccount{
		Alias:         "Tokyo-Free",
		Code:          "TKY",
		ColorIndex:    1,
		TenancyOCID:   "ocid1.tenancy.oc1..aaaaaaaademotenancy1",
		UserOCID:      "ocid1.user.oc1..aaaaaaaademouser1",
		Fingerprint:   fp1,
		PrivateKeyPEM: pem1,
		DefaultRegion: "ap-tokyo-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	pem2, fp2 := generateTestRSAKey(t)
	acc2, err := h.store.CreateAccount(ctx, store.NewAccount{
		Alias:         "Osaka-Lab",
		Code:          "KIX",
		ColorIndex:    2,
		TenancyOCID:   "ocid1.tenancy.oc1..aaaaaaaademotenancy2",
		UserOCID:      "ocid1.user.oc1..aaaaaaaademouser2",
		Fingerprint:   fp2,
		PrivateKeyPEM: pem2,
		DefaultRegion: "ap-osaka-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.store.UpsertInstance(ctx, store.Instance{
		ID:             "ocid1.instance.oc1.ap-tokyo-1.demo1",
		AccountID:      acc1.ID,
		Region:         "ap-tokyo-1",
		DisplayName:    "arm-node-1",
		Shape:          "VM.Standard.A1.Flex",
		Ocpus:          4,
		MemoryGB:       24,
		LifecycleState: "RUNNING",
		PublicIP:       "198.51.100.11",
	}); err != nil {
		t.Fatal(err)
	}

	// 2. /api/api-mcp/info 返回 24 工具 / 5 资源 / 3 提示词。
	infoResp := h.get("/api/api-mcp/info")
	expectStatus(t, infoResp, http.StatusOK)
	info := decode[struct {
		Version       string              `json:"version"`
		MCPEndpoint   string              `json:"mcpEndpoint"`
		OpenAPIURL    string              `json:"openapiUrl"`
		ToolCount     int                 `json:"toolCount"`
		ResourceCount int                 `json:"resourceCount"`
		PromptCount   int                 `json:"promptCount"`
		Tools         []map[string]string `json:"tools"`
		Resources     []map[string]string `json:"resources"`
		Prompts       []map[string]string `json:"prompts"`
	}](t, infoResp)
	if info.ToolCount != 24 || len(info.Tools) != 24 || info.ResourceCount != 5 || len(info.Resources) != 5 || info.PromptCount != 3 || len(info.Prompts) != 3 {
		t.Fatalf("unexpected api-mcp info counts: %+v", info)
	}

	// 3. 创建静态 Token 必须通过 Tier 2 VerifyAdminPassword。
	rNoPw := h.do(http.MethodPost, "/api/tokens", map[string]any{
		"name": "readonly-utools", "scope": "read",
	}, true)
	expectAPIError(t, rNoPw, http.StatusForbidden, "admin_password_required")

	// 签发只读令牌（限定 acc1 白名单）。
	rRead := h.do(http.MethodPost, "/api/tokens", map[string]any{
		"name":           "readonly-utools",
		"scope":          "read",
		"accountIds":     []string{acc1.ID},
		"expiresInDays":  30,
		"admin_password": "a-very-long-password",
	}, true)
	expectStatus(t, rRead, http.StatusCreated)
	readCreated := decode[struct {
		Item  apiTokenDTO `json:"item"`
		Token string      `json:"token"`
	}](t, rRead)
	if !strings.HasPrefix(readCreated.Token, auth.StaticTokenPrefix) || readCreated.Item.Scope != "read" || !readCreated.Item.Active {
		t.Fatalf("invalid read token creation: %+v", readCreated)
	}

	// 签发全权限令牌（此时 5 分钟 Tier 2 会话提权已生效）。
	rFull := h.do(http.MethodPost, "/api/tokens", map[string]any{
		"name":  "ops-automation",
		"scope": "full",
	}, true)
	expectStatus(t, rFull, http.StatusCreated)
	fullCreated := decode[struct {
		Item  apiTokenDTO `json:"item"`
		Token string      `json:"token"`
	}](t, rFull)

	// 4. GET /api/v1/openapi.json（公开，无需令牌）返回合法 OpenAPI 3.1.0。
	oaResp := h.doV1(http.MethodGet, "/api/v1/openapi.json", nil, nil)
	expectStatus(t, oaResp, http.StatusOK)
	oaDoc := decode[map[string]any](t, oaResp)
	if oaDoc["openapi"] != "3.1.0" {
		t.Fatalf("openapi version = %v, want 3.1.0", oaDoc["openapi"])
	}

	// 5. CORS 预检 + uTools 暴露头核验。
	optResp := h.doV1(http.MethodOptions, "/api/v1/accounts", nil, map[string]string{
		"Origin": "https://utools.example.com",
	})
	expectStatus(t, optResp, http.StatusNoContent)
	expose := optResp.Header.Get("Access-Control-Expose-Headers")
	for _, wantHdr := range []string{"X-CFOCI-Token-Scope", "ETag", "X-Request-Id"} {
		if !strings.Contains(expose, wantHdr) {
			t.Fatalf("Access-Control-Expose-Headers = %q missing %s", expose, wantHdr)
		}
	}

	// 6. X-API-Key 只读令牌测试：账号白名单过滤 + 私钥零泄露 + 弱 ETag 304。
	accResp := h.doV1(http.MethodGet, "/api/v1/accounts", nil, map[string]string{
		"X-API-Key": readCreated.Token,
	})
	expectStatus(t, accResp, http.StatusOK)
	if accResp.Header.Get("X-CFOCI-Token-Scope") != "read" {
		t.Fatalf("X-CFOCI-Token-Scope = %q, want read", accResp.Header.Get("X-CFOCI-Token-Scope"))
	}
	if accResp.Header.Get("X-Request-Id") == "" {
		t.Fatal("missing X-Request-Id header")
	}
	etag := accResp.Header.Get("ETag")
	if !strings.HasPrefix(etag, `W/"`) {
		t.Fatalf("expected weak ETag, got %q", etag)
	}
	var accBody struct {
		OK   bool `json:"ok"`
		Data struct {
			Accounts []store.Account `json:"accounts"`
		} `json:"data"`
	}
	rawAccBytes := readBodyBytes(t, accResp)
	if strings.Contains(string(rawAccBytes), "BEGIN PRIVATE KEY") || strings.Contains(string(rawAccBytes), "BEGIN RSA PRIVATE KEY") {
		t.Fatal("private key leaked in /api/v1/accounts response!")
	}
	if err := json.Unmarshal(rawAccBytes, &accBody); err != nil {
		t.Fatal(err)
	}
	if !accBody.OK || len(accBody.Data.Accounts) != 1 || accBody.Data.Accounts[0].ID != acc1.ID {
		t.Fatalf("account whitelist filter failed: %+v", accBody.Data.Accounts)
	}

	// If-None-Match 命中弱 ETag 返回 304。
	acc304 := h.doV1(http.MethodGet, "/api/v1/accounts", nil, map[string]string{
		"X-API-Key":     readCreated.Token,
		"If-None-Match": etag,
	})
	expectStatus(t, acc304, http.StatusNotModified)
	acc304.Body.Close()

	// 访问白名单外账号返回 403 account_not_allowed。
	acc2Denied := h.doV1(http.MethodGet, "/api/v1/accounts/"+acc2.ID, nil, map[string]string{
		"Authorization": "Bearer " + readCreated.Token,
	})
	expectV1Error(t, acc2Denied, http.StatusForbidden, "account_not_allowed")

	// 只读令牌调用写接口返回 403 insufficient_scope。
	readWriteDenied := h.doV1(http.MethodPost, "/api/v1/ip-tasks", map[string]any{
		"accountId": acc1.ID, "instanceId": "ocid1.instance.oc1.ap-tokyo-1.demo1",
	}, map[string]string{
		"Authorization": "Bearer " + readCreated.Token,
	})
	expectV1Error(t, readWriteDenied, http.StatusForbidden, "insufficient_scope")

	// 7. Full 令牌调用写接口（instances 单复数筛选 / ip-tasks pause+resume+run / DELETE confirm 校验）并记审计。
	// P2-1: GET /api/v1/instances 同时兼容单数 region/state 与复数 regions/states 参数。
	instMatchResp := h.doV1(http.MethodGet, "/api/v1/instances?region=ap-tokyo-1&state=RUNNING", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, instMatchResp, http.StatusOK)
	instMatch := decode[struct {
		OK   bool `json:"ok"`
		Data struct {
			Instances []store.Instance `json:"instances"`
		} `json:"data"`
	}](t, instMatchResp)
	if !instMatch.OK || len(instMatch.Data.Instances) != 1 || instMatch.Data.Instances[0].ID != "ocid1.instance.oc1.ap-tokyo-1.demo1" {
		t.Fatalf("singular region/state filter failed: %+v", instMatch)
	}

	instMismatchRegion := h.doV1(http.MethodGet, "/api/v1/instances?region=ap-osaka-1&state=RUNNING", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, instMismatchRegion, http.StatusOK)
	instNoMatch1 := decode[struct {
		OK   bool `json:"ok"`
		Data struct {
			Instances []store.Instance `json:"instances"`
		} `json:"data"`
	}](t, instMismatchRegion)
	if !instNoMatch1.OK || len(instNoMatch1.Data.Instances) != 0 {
		t.Fatalf("expected 0 instances for mismatched singular region, got %+v", instNoMatch1.Data.Instances)
	}

	instMismatchState := h.doV1(http.MethodGet, "/api/v1/instances?region=ap-tokyo-1&state=STOPPED", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, instMismatchState, http.StatusOK)
	instNoMatch2 := decode[struct {
		OK   bool `json:"ok"`
		Data struct {
			Instances []store.Instance `json:"instances"`
		} `json:"data"`
	}](t, instMismatchState)
	if !instNoMatch2.OK || len(instNoMatch2.Data.Instances) != 0 {
		t.Fatalf("expected 0 instances for mismatched singular state, got %+v", instNoMatch2.Data.Instances)
	}

	termNoConfirm := h.doV1(http.MethodDelete, "/api/v1/instances/ocid1.instance.oc1.ap-tokyo-1.demo1", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectV1Error(t, termNoConfirm, http.StatusUnprocessableEntity, "confirm_required")

	ipTaskResp := h.doV1(http.MethodPost, "/api/v1/ip-tasks", map[string]any{
		"accountId":   acc1.ID,
		"instanceId":  "ocid1.instance.oc1.ap-tokyo-1.demo1",
		"intervalSec": 60,
		"spec":        map[string]any{"ipVersion": "ipv4", "cidrList": []string{"198.51.100.0/24"}},
	}, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, ipTaskResp, http.StatusCreated)
	ipTaskCreated := decode[struct {
		OK   bool `json:"ok"`
		Data struct {
			Task store.AutomationTask `json:"task"`
		} `json:"data"`
	}](t, ipTaskResp)
	taskID := ipTaskCreated.Data.Task.ID
	if taskID == "" {
		t.Fatalf("expected created ip task id, got %+v", ipTaskCreated)
	}

	// P2-1: POST /api/v1/ip-tasks/{id}/{action} 支持 pause / resume / start / run 并记录 ip_task_run 审计。
	pauseResp := h.doV1(http.MethodPost, "/api/v1/ip-tasks/"+taskID+"/pause", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, pauseResp, http.StatusOK)
	pauseResp.Body.Close()

	resumeResp := h.doV1(http.MethodPost, "/api/v1/ip-tasks/"+taskID+"/resume", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, resumeResp, http.StatusOK)
	resumeResp.Body.Close()

	// 注入离线桩避免单测外连真实 OCI，立即单次触发 run。
	h.api.testClientFor = func(ctx context.Context, acc *store.Account) (*ociclient.Client, error) {
		return nil, errors.New("offline test stub")
	}
	runResp := h.doV1(http.MethodPost, "/api/v1/ip-tasks/"+taskID+"/run", nil, map[string]string{
		"Authorization": "Bearer " + fullCreated.Token,
	})
	expectStatus(t, runResp, http.StatusOK)
	runData := decode[struct {
		OK   bool `json:"ok"`
		Data struct {
			Task store.AutomationTask `json:"task"`
		} `json:"data"`
	}](t, runResp)
	if !runData.OK || runData.Data.Task.Attempts < 1 {
		t.Fatalf("expected ip-task run to execute once (attempts>=1), got %+v", runData)
	}

	// 验证审计日志记录了 actor_kind=api_token、ip_task_create 与 ip_task_run。
	audits, _, err := h.store.ListAudit(ctx, store.AuditFilter{ActorKind: store.ActorKindAPIToken, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	foundCreate, foundRun := false, false
	for _, a := range audits {
		if a.Action == "ip_task_create" && a.TokenID == fullCreated.Item.ID {
			foundCreate = true
		}
		if a.Action == "ip_task_run" && a.TokenID == fullCreated.Item.ID {
			foundRun = true
		}
	}
	if !foundCreate || !foundRun {
		t.Fatalf("expected api_token audit entries for ip_task_create (%v) & ip_task_run (%v), got %+v", foundCreate, foundRun, audits)
	}

	// 8. Refresh Token (cfoci_ort.*) 作为 Bearer 使用必须立返 401 invalid_token_type。
	refResp := h.doV1(http.MethodGet, "/api/v1/me", nil, map[string]string{
		"Authorization": "Bearer cfoci_ort.fake_payload.fake_sig",
	})
	expectV1Error(t, refResp, http.StatusUnauthorized, "invalid_token_type")

	// 9. 凭据硬隔离红线：即使 scope=full，访问所有敏感管理路径均强制 403 credential_modification_forbidden！
	forbiddenCases := []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/auth/password"},
		{http.MethodGet, "/api/passkeys"},
		{http.MethodPost, "/api/tokens"},
		{http.MethodDelete, "/api/tokens/" + readCreated.Item.ID},
		{http.MethodPost, "/api/users"},
		{http.MethodPost, "/api/backup/import"},
		{http.MethodPost, "/api/v1/tokens"},
		{http.MethodPost, "/api/v1/passkeys"},
		{http.MethodPost, "/api/v1/users"},
		{http.MethodPost, "/api/v1/backup/restore"},
		{http.MethodPost, "/api/v1/auth/password"},
	}
	for _, fc := range forbiddenCases {
		resp := h.doV1(fc.method, fc.path, map[string]any{}, map[string]string{
			"Authorization": "Bearer " + fullCreated.Token,
		})
		expectV1Error(t, resp, http.StatusForbidden, "credential_modification_forbidden")
	}

	// 10. 吊销令牌后立刻失效。
	revResp := h.do(http.MethodDelete, "/api/tokens/"+readCreated.Item.ID, map[string]any{}, true)
	expectStatus(t, revResp, http.StatusOK)
	afterRevoke := h.doV1(http.MethodGet, "/api/v1/me", nil, map[string]string{
		"Authorization": "Bearer " + readCreated.Token,
	})
	expectV1Error(t, afterRevoke, http.StatusUnauthorized, "invalid_token")
}

func expectV1Error(t *testing.T, resp *http.Response, wantStatus int, wantCode string) {
	t.Helper()
	if resp.StatusCode != wantStatus {
		body := readBodyBytes(t, resp)
		t.Fatalf("HTTP status = %d, want %d (body=%s)", resp.StatusCode, wantStatus, string(body))
	}
	var parsed struct {
		OK    bool   `json:"ok"`
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		resp.Body.Close()
		t.Fatalf("decode v1 error: %v", err)
	}
	resp.Body.Close()
	if parsed.OK || parsed.Code != wantCode {
		t.Fatalf("v1 error = %+v, want ok=false code=%q", parsed, wantCode)
	}
}

func readBodyBytes(t *testing.T, resp *http.Response) []byte {
	t.Helper()
	defer resp.Body.Close()
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(resp.Body); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
