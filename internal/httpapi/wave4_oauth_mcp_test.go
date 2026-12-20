package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/config"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

func pkceChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func TestOAuth21PKCEHandshakeRotationRevokeAndMCPServer(t *testing.T) {
	h := newHarnessWithConfig(t, config.Config{
		TrustProxyHeaders: true,
		SessionTTL:        time.Hour,
	})
	h.setupAndLogin()

	// 预置 1 个账号与 1 台实例供 MCP 工具与资源查询。
	ctx := context.Background()
	pem1, fp1 := generateTestRSAKey(t)
	acc, err := h.store.CreateAccount(ctx, store.NewAccount{
		Alias:         "Singapore-Prod",
		Code:          "SIN",
		ColorIndex:    3,
		TenancyOCID:   "ocid1.tenancy.oc1..aaaaaaaademosg1",
		UserOCID:      "ocid1.user.oc1..aaaaaaaademosgu1",
		Fingerprint:   fp1,
		PrivateKeyPEM: pem1,
		DefaultRegion: "ap-singapore-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	instID := "ocid1.instance.oc1.ap-singapore-1.demosg1"
	if err := h.store.UpsertInstance(ctx, store.Instance{
		ID:             instID,
		AccountID:      acc.ID,
		Region:         "ap-singapore-1",
		DisplayName:    "sg-arm-01",
		Shape:          "VM.Standard.A1.Flex",
		Ocpus:          2,
		MemoryGB:       12,
		LifecycleState: "RUNNING",
		PublicIP:       "203.0.113.55",
	}); err != nil {
		t.Fatal(err)
	}

	// 1. OAuth 2.1 Discovery 端点（RFC 9728 / RFC 8414 / OpenID）。
	for _, discPath := range []string{
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/mcp",
		"/.well-known/oauth-authorization-server",
		"/.well-known/oauth-authorization-server/mcp",
		"/.well-known/openid-configuration",
	} {
		resp := h.doV1(http.MethodGet, discPath, nil, nil)
		expectStatus(t, resp, http.StatusOK)
		resp.Body.Close()
	}

	// 2. 未鉴权访问 /mcp 必须返回 401 + 标准 WWW-Authenticate resource_metadata 头；GET /mcp 返回 405。
	unauthMCP := h.doV1(http.MethodPost, "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
	}, nil)
	expectStatus(t, unauthMCP, http.StatusUnauthorized)
	wwwAuth := unauthMCP.Header.Get("WWW-Authenticate")
	if !strings.Contains(wwwAuth, "Bearer") || !strings.Contains(wwwAuth, "resource_metadata=") || !strings.Contains(wwwAuth, "/.well-known/oauth-protected-resource") {
		t.Fatalf("unexpected WWW-Authenticate header: %q", wwwAuth)
	}
	unauthMCP.Body.Close()

	getMCP := h.doV1(http.MethodGet, "/mcp", nil, nil)
	expectStatus(t, getMCP, http.StatusMethodNotAllowed)
	getMCP.Body.Close()

	// 3. RFC 7591 动态客户端注册（无状态 HMAC 签名，0 写库）。
	redirectURI := "http://127.0.0.1:43123/oauth/callback"
	regResp := h.doV1(http.MethodPost, "/oauth/register", map[string]any{
		"client_name":                "Claude Desktop Test",
		"redirect_uris":              []string{redirectURI},
		"token_endpoint_auth_method": "none",
	}, nil)
	expectStatus(t, regResp, http.StatusCreated)
	regData := decode[struct {
		ClientID string `json:"client_id"`
	}](t, regResp)
	if !strings.HasPrefix(regData.ClientID, auth.OAuthClientIDPrefix) {
		t.Fatalf("unexpected client_id: %q", regData.ClientID)
	}

	// 4. OAuth 2.1 授权流程：拒绝 plain PKCE；走完整 S256 授权。
	verifier := "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	challenge := pkceChallengeS256(verifier)

	plainResp := h.doV1(http.MethodGet, "/oauth/authorize?"+url.Values{
		"response_type":         {"code"},
		"client_id":             {regData.ClientID},
		"redirect_uri":          {redirectURI},
		"scope":                 {"mcp:full"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"plain"},
	}.Encode(), nil, nil)
	expectStatus(t, plainResp, http.StatusBadRequest)
	plainResp.Body.Close()

	// 使用带 CookieJar 且禁用自动重定向的客户端模拟浏览器同意授权页。
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{
		Jar:     jar,
		Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	authzQuery := url.Values{
		"response_type":         {"code"},
		"client_id":             {regData.ClientID},
		"redirect_uri":          {redirectURI},
		"scope":                 {"mcp:full"},
		"state":                 {"state-xyz"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}
	getConsent, err := browser.Get(h.srv.URL + "/oauth/authorize?" + authzQuery.Encode())
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, getConsent, http.StatusOK)
	htmlBytes := readBodyBytes(t, getConsent)
	csrfMatch := regexp.MustCompile(`name="csrf_token"\s+value="([^"]+)"`).FindSubmatch(htmlBytes)
	if len(csrfMatch) < 2 {
		t.Fatalf("csrf_token not found in consent HTML")
	}
	csrfToken := string(csrfMatch[1])

	form := url.Values{
		"csrf_token":            {csrfToken},
		"response_type":         {"code"},
		"client_id":             {regData.ClientID},
		"redirect_uri":          {redirectURI},
		"scope":                 {"mcp:full"},
		"granted_scope":         {"mcp:full"},
		"state":                 {"state-xyz"},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
		"username":              {"admin"},
		"password":              {"a-very-long-password"},
		"decision":              {"approve"},
	}
	postConsent, err := browser.PostForm(h.srv.URL+"/oauth/authorize", form)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, postConsent, http.StatusFound)
	loc, err := url.Parse(postConsent.Header.Get("Location"))
	postConsent.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	authCode := loc.Query().Get("code")
	if !strings.HasPrefix(authCode, auth.OAuthCodePrefix) || loc.Query().Get("state") != "state-xyz" {
		t.Fatalf("unexpected callback redirect: %s", loc.String())
	}

	// 5. 用 authorization_code 换令牌（验证 PKCE S256、单次消费防重放）。
	tokResp := postFormV1(t, h.srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {authCode},
		"redirect_uri":  {redirectURI},
		"client_id":     {regData.ClientID},
		"code_verifier": {verifier},
	})
	expectStatus(t, tokResp, http.StatusOK)
	tokPair := decode[struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		Scope        string `json:"scope"`
		ExpiresIn    int    `json:"expires_in"`
	}](t, tokResp)
	if !strings.HasPrefix(tokPair.AccessToken, auth.OAuthAccessTokenPrefix) ||
		!strings.HasPrefix(tokPair.RefreshToken, auth.OAuthRefreshTokenPrefix) ||
		tokPair.Scope != "mcp:full" {
		t.Fatalf("unexpected token pair: %+v", tokPair)
	}

	// 二次重放同一授权码必须被拒收！
	replayResp := postFormV1(t, h.srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {authCode},
		"redirect_uri":  {redirectURI},
		"client_id":     {regData.ClientID},
		"code_verifier": {verifier},
	})
	expectStatus(t, replayResp, http.StatusBadRequest)
	replayResp.Body.Close()

	// Refresh Token 直接充当 Bearer 请求 /mcp 必须被 401 invalid_token_type 拒绝。
	refOnMCP := h.doV1(http.MethodPost, "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "ping",
	}, map[string]string{
		"Authorization": "Bearer " + tokPair.RefreshToken,
	})
	expectV1Error(t, refOnMCP, http.StatusUnauthorized, "invalid_token_type")

	// OAuth full 令牌尝试访问凭据敏感路径仍被 403 credential_modification_forbidden 硬拦截。
	oauthCredDenied := h.doV1(http.MethodPost, "/api/auth/password", map[string]any{}, map[string]string{
		"Authorization": "Bearer " + tokPair.AccessToken,
	})
	expectV1Error(t, oauthCredDenied, http.StatusForbidden, "credential_modification_forbidden")

	// 6. Streamable HTTP /mcp 协议全链路验收（24 工具 / 5 Resources / 3 Prompts / confirm 拦截 / 只读拒写）。
	mcpCall := func(token string, payload map[string]any) map[string]any {
		t.Helper()
		resp := h.doV1(http.MethodPost, "/mcp", payload, map[string]string{
			"Authorization": "Bearer " + token,
		})
		expectStatus(t, resp, http.StatusOK)
		return decode[map[string]any](t, resp)
	}

	// initialize & notifications/initialized (202) & ping
	initRes := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{"protocolVersion": "2025-06-18"},
	})
	if initRes["result"].(map[string]any)["protocolVersion"] != "2025-06-18" {
		t.Fatalf("unexpected initialize result: %+v", initRes)
	}
	notifResp := h.doV1(http.MethodPost, "/mcp", map[string]any{
		"jsonrpc": "2.0", "method": "notifications/initialized",
	}, map[string]string{
		"Authorization": "Bearer " + tokPair.AccessToken,
	})
	expectStatus(t, notifResp, http.StatusAccepted)
	notifResp.Body.Close()

	// tools/list：必须恰好 24 个工具（12 read + 12 full）
	toolsRes := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/list",
	})
	toolsArr := toolsRes["result"].(map[string]any)["tools"].([]any)
	if len(toolsArr) != 24 {
		t.Fatalf("MCP tools count = %d, want 24", len(toolsArr))
	}
	var readCnt, fullCnt int
	for _, item := range toolsArr {
		m := item.(map[string]any)
		switch m["scope"] {
		case "mcp:read":
			readCnt++
		case "mcp:full":
			fullCnt++
		}
	}
	if readCnt != 12 || fullCnt != 12 {
		t.Fatalf("MCP tool scopes: read=%d full=%d, want 12/12", readCnt, fullCnt)
	}

	// resources/list (5) & resources/read (含实例详情 URI)
	resList := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "resources/list",
	})
	resArr := resList["result"].(map[string]any)["resources"].([]any)
	if len(resArr) != 5 {
		t.Fatalf("MCP resources count = %d, want 5", len(resArr))
	}
	for _, uri := range []string{"cfoci://overview", "cfoci://accounts", "cfoci://instances", "cfoci://audit-logs", "cfoci://instances/" + instID} {
		readRes := mcpCall(tokPair.AccessToken, map[string]any{
			"jsonrpc": "2.0", "id": 4, "method": "resources/read",
			"params": map[string]any{"uri": uri},
		})
		if readRes["error"] != nil {
			t.Fatalf("resources/read %s failed: %+v", uri, readRes["error"])
		}
	}

	// prompts/list (3) & prompts/get
	prList := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "prompts/list",
	})
	prArr := prList["result"].(map[string]any)["prompts"].([]any)
	if len(prArr) != 3 {
		t.Fatalf("MCP prompts count = %d, want 3", len(prArr))
	}
	prGet := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 6, "method": "prompts/get",
		"params": map[string]any{"name": "oci-network-exposure-audit", "arguments": map[string]string{"account_id": acc.ID}},
	})
	if prGet["error"] != nil {
		t.Fatalf("prompts/get failed: %+v", prGet["error"])
	}

	// cfoci_toggle_ip_rotate_task 枚举必须含 pause / resume / run，并支持通过 MCP 立即触发 run。
	var toggleIPSchema map[string]any
	for _, item := range toolsArr {
		m := item.(map[string]any)
		if m["name"] == "cfoci_toggle_ip_rotate_task" {
			toggleIPSchema = m["inputSchema"].(map[string]any)
		}
	}
	if toggleIPSchema == nil {
		t.Fatal("cfoci_toggle_ip_rotate_task tool not found")
	}
	actionEnum := toggleIPSchema["properties"].(map[string]any)["action"].(map[string]any)["enum"].([]any)
	enumStrs := make([]string, 0, len(actionEnum))
	for _, e := range actionEnum {
		enumStrs = append(enumStrs, e.(string))
	}
	if strings.Join(enumStrs, ",") != "pause,resume,run" {
		t.Fatalf("cfoci_toggle_ip_rotate_task action enum = %v, want [pause resume run]", enumStrs)
	}

	h.api.testClientFor = func(ctx context.Context, acc *store.Account) (*ociclient.Client, error) {
		return nil, errors.New("offline test stub")
	}
	createIPRes := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 61, "method": "tools/call",
		"params": map[string]any{
			"name": "cfoci_create_ip_rotate_task",
			"arguments": map[string]any{
				"account_id":   acc.ID,
				"instance_id":  instID,
				"interval_sec": 60,
				"spec":         map[string]any{"ipVersion": "ipv4", "cidrList": []string{"203.0.113.0/24"}},
			},
		},
	})
	if createIPRes["error"] != nil {
		t.Fatalf("cfoci_create_ip_rotate_task failed: %+v", createIPRes["error"])
	}
	mcpTasks, err := h.store.ListAutomationTasks(ctx, store.AutomationFilter{AccountID: acc.ID})
	if err != nil || len(mcpTasks) == 0 {
		t.Fatalf("expected created automation task for MCP run test, got %+v err=%v", mcpTasks, err)
	}
	runIPRes := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 62, "method": "tools/call",
		"params": map[string]any{
			"name": "cfoci_toggle_ip_rotate_task",
			"arguments": map[string]any{
				"task_id": mcpTasks[0].ID,
				"action":  "run",
			},
		},
	})
	if runIPRes["error"] != nil {
		t.Fatalf("cfoci_toggle_ip_rotate_task(run) failed: %+v", runIPRes["error"])
	}
	afterRunTask, err := h.store.GetAutomationTask(ctx, mcpTasks[0].ID)
	if err != nil || afterRunTask.Attempts < 1 {
		t.Fatalf("expected MCP ip rotate run to increment attempts >= 1, got %+v err=%v", afterRunTask, err)
	}

	// cfoci_terminate_instance 缺 confirm: true 必须被拦截！
	termMissing := mcpCall(tokPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 7, "method": "tools/call",
		"params": map[string]any{
			"name":      "cfoci_terminate_instance",
			"arguments": map[string]any{"instance_id": instID},
		},
	})
	if termMissing["error"] == nil {
		t.Fatalf("expected error when confirm: true is missing on cfoci_terminate_instance, got %+v", termMissing)
	}

	// 7. Refresh Token 轮换（可降级为 mcp:read）：旧令牌链立即失效，新只读令牌无法调用写工具。
	rotResp := postFormV1(t, h.srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {tokPair.RefreshToken},
		"client_id":     {regData.ClientID},
		"scope":         {"mcp:read"},
	})
	expectStatus(t, rotResp, http.StatusOK)
	rotPair := decode[struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		Scope        string `json:"scope"`
	}](t, rotResp)
	if rotPair.Scope != "mcp:read" {
		t.Fatalf("rotated scope = %q, want mcp:read", rotPair.Scope)
	}

	// 旧 access_token 与旧 refresh_token 均立刻失效。
	oldAccMCP := h.doV1(http.MethodPost, "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 8, "method": "ping",
	}, map[string]string{
		"Authorization": "Bearer " + tokPair.AccessToken,
	})
	expectStatus(t, oldAccMCP, http.StatusUnauthorized)
	oldAccMCP.Body.Close()

	oldRefReplay := postFormV1(t, h.srv.URL+"/oauth/token", url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {tokPair.RefreshToken},
		"client_id":     {regData.ClientID},
	})
	expectStatus(t, oldRefReplay, http.StatusBadRequest)
	oldRefReplay.Body.Close()

	// 新只读 OAuth 令牌可调用只读工具，但调用写工具返回 JSON-RPC 权限错误 -32003。
	readOK := mcpCall(rotPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 9, "method": "tools/call",
		"params": map[string]any{"name": "cfoci_get_overview", "arguments": map[string]any{}},
	})
	if readOK["error"] != nil {
		t.Fatalf("read token cfoci_get_overview failed: %+v", readOK["error"])
	}
	readDenied := mcpCall(rotPair.AccessToken, map[string]any{
		"jsonrpc": "2.0", "id": 10, "method": "tools/call",
		"params": map[string]any{"name": "cfoci_sync_instances", "arguments": map[string]any{}},
	})
	rpcErr, ok := readDenied["error"].(map[string]any)
	if !ok || int(rpcErr["code"].(float64)) != -32003 {
		t.Fatalf("expected JSON-RPC -32003 forbidden for read token calling write tool, got %+v", readDenied)
	}

	// 8. RFC 7009 /oauth/revoke 吊销后即刻失效并写审计 oauth_token_revoke。
	revResp := postFormV1(t, h.srv.URL+"/oauth/revoke", url.Values{
		"token": {rotPair.AccessToken},
	})
	expectStatus(t, revResp, http.StatusOK)
	revResp.Body.Close()

	afterRevMCP := h.doV1(http.MethodPost, "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 11, "method": "ping",
	}, map[string]string{
		"Authorization": "Bearer " + rotPair.AccessToken,
	})
	expectStatus(t, afterRevMCP, http.StatusUnauthorized)
	afterRevMCP.Body.Close()

	audits, _, err := h.store.ListAudit(ctx, store.AuditFilter{Action: "oauth_token_revoke", Limit: 10})
	if err != nil || len(audits) == 0 {
		t.Fatalf("expected oauth_token_revoke audit entry, got %+v err=%v", audits, err)
	}
}

func postFormV1(t *testing.T, targetURL string, vals url.Values) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, targetURL, bytes.NewBufferString(vals.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	cli := &http.Client{Timeout: 10 * time.Second}
	resp, err := cli.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}
