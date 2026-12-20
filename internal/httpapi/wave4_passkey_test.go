package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ocicore/internal/config"
	"ocicore/internal/store"
	wa "ocicore/internal/webauthn"
)

func TestWebAuthnDeriveRPVariants(t *testing.T) {
	svc := wa.New(wa.Config{TrustProxyHeaders: true})

	// 1. 反向代理头 X-Forwarded-Host + X-Forwarded-Proto
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/auth/passkey/login/options", nil)
	req.Header.Set("X-Forwarded-Host", "oci.example.com")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Origin", "https://oci.example.com")
	rpID, origins, err := svc.DeriveRP(req)
	if err != nil {
		t.Fatalf("DeriveRP proxy: %v", err)
	}
	if rpID != "oci.example.com" || len(origins) == 0 || origins[0] != "https://oci.example.com" {
		t.Fatalf("unexpected proxy RP: rpID=%q origins=%v", rpID, origins)
	}

	// 2. 本地 localhost / 127.0.0.1（127.0.0.1 归一化 RPID 为 localhost，同时放行回环 Origins）
	localReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/auth/passkey/login/options", nil)
	localReq.Header.Set("Origin", "http://localhost:5173")
	rpID2, origins2, err := svc.DeriveRP(localReq)
	if err != nil {
		t.Fatalf("DeriveRP local: %v", err)
	}
	if rpID2 != "localhost" || len(origins2) < 2 {
		t.Fatalf("unexpected local RP: rpID=%q origins=%v", rpID2, origins2)
	}
}

func TestPasskeyEndpointsLifecycleTier2ReplayAndAudit(t *testing.T) {
	h := newHarnessWithConfig(t, config.Config{
		TrustProxyHeaders: true,
		SessionTTL:        time.Hour,
	})
	h.setupAndLogin()

	// 1. 初始公开状态：available=false, count=0。
	stResp := h.get("/api/auth/passkey/status")
	expectStatus(t, stResp, http.StatusOK)
	stBody := decode[struct {
		Available bool `json:"available"`
		Count     int  `json:"count"`
	}](t, stResp)
	if stBody.Available || stBody.Count != 0 {
		t.Fatalf("initial status = %+v, want available=false count=0", stBody)
	}

	// 2. 注册 options 强制要求 Tier 2 管理员密码二次验证。
	rNoPw := h.do(http.MethodPost, "/api/passkeys/register/options", map[string]any{}, true)
	expectAPIError(t, rNoPw, http.StatusForbidden, "admin_password_required")

	rOpt := h.do(http.MethodPost, "/api/passkeys/register/options", map[string]any{
		"admin_password": "a-very-long-password",
	}, true)
	expectStatus(t, rOpt, http.StatusOK)
	regOpt := decode[struct {
		ChallengeID string         `json:"challengeId"`
		Options     map[string]any `json:"options"`
	}](t, rOpt)
	if regOpt.ChallengeID == "" || regOpt.Options["challenge"] == nil || regOpt.Options["rp"] == nil || regOpt.Options["user"] == nil {
		t.Fatalf("invalid registration options: %+v", regOpt)
	}

	// 3. 无效 credential 校验失败，且同一 challengeId 被原子消费后二次提交立即拒收防重放。
	rBadCred := h.do(http.MethodPost, "/api/passkeys/register/verify", map[string]any{
		"challengeId": regOpt.ChallengeID,
		"name":        "Bad Key",
		"credential":  map[string]any{"id": "invalid"},
	}, true)
	expectAPIError(t, rBadCred, http.StatusUnauthorized, "passkey_verify_failed")

	rReplay := h.do(http.MethodPost, "/api/passkeys/register/verify", map[string]any{
		"challengeId": regOpt.ChallengeID,
		"name":        "Replay Key",
		"credential":  map[string]any{"id": "invalid"},
	}, true)
	expectAPIError(t, rReplay, http.StatusBadRequest, "passkey_challenge_invalid")

	// 4. 在库中植入一条合法 Passkey 凭据，验证 status、login/options、login/verify 防重放及 CRUD + 审计。
	u, err := h.store.GetUserByUsername(context.Background(), "admin")
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.store.CreatePasskey(context.Background(), store.PasskeyCredential{
		UserID:         u.ID,
		CredentialID:   []byte("test-passkey-cred-id-01"),
		PublicKey:      []byte("test-cose-pubkey"),
		Attestation:    "none",
		SignCount:      2,
		Transports:     []string{"internal"},
		Name:           "YubiKey 5",
		BackupEligible: true,
		BackupState:    false,
	})
	if err != nil {
		t.Fatal(err)
	}

	stResp2 := h.get("/api/auth/passkey/status")
	expectStatus(t, stResp2, http.StatusOK)
	stBody2 := decode[struct {
		Available bool `json:"available"`
		Count     int  `json:"count"`
	}](t, stResp2)
	if !stBody2.Available || stBody2.Count != 1 {
		t.Fatalf("status after seed = %+v, want available=true count=1", stBody2)
	}

	// 登录 options 返回标准 publicKey 请求选项。
	lOptResp := h.do(http.MethodPost, "/api/auth/passkey/login/options", nil, true)
	expectStatus(t, lOptResp, http.StatusOK)
	lOpt := decode[struct {
		ChallengeID string         `json:"challengeId"`
		Options     map[string]any `json:"options"`
	}](t, lOptResp)
	if lOpt.ChallengeID == "" || lOpt.Options["challenge"] == nil || lOpt.Options["rpId"] == nil {
		t.Fatalf("invalid login options: %+v", lOpt)
	}
	if allowCreds, ok := lOpt.Options["allowCredentials"].([]any); !ok || len(allowCreds) != 1 {
		t.Fatalf("expected 1 allowCredential, got %#v", lOpt.Options["allowCredentials"])
	}

	// 登录 verify 校验失败并单次消费挑战 + 写入审计。
	lVerifyBad := h.do(http.MethodPost, "/api/auth/passkey/login/verify", map[string]any{
		"challengeId": lOpt.ChallengeID,
		"credential":  map[string]any{"id": "bad"},
	}, true)
	expectAPIError(t, lVerifyBad, http.StatusUnauthorized, "passkey_verify_failed")

	lVerifyReplay := h.do(http.MethodPost, "/api/auth/passkey/login/verify", map[string]any{
		"challengeId": lOpt.ChallengeID,
		"credential":  map[string]any{"id": "bad"},
	}, true)
	expectAPIError(t, lVerifyReplay, http.StatusBadRequest, "passkey_challenge_invalid")

	// 列表、重命名与删除（需 Tier 2）。
	listResp := h.get("/api/passkeys")
	expectStatus(t, listResp, http.StatusOK)
	listBody := decode[struct {
		Items []passkeyDTO `json:"items"`
	}](t, listResp)
	if len(listBody.Items) != 1 || listBody.Items[0].Name != "YubiKey 5" {
		t.Fatalf("unexpected passkey list: %+v", listBody.Items)
	}

	renameResp := h.do(http.MethodPatch, "/api/passkeys/"+saved.ID, map[string]any{"name": "Mac Touch ID"}, true)
	expectStatus(t, renameResp, http.StatusOK)
	renamed := decode[struct {
		Item passkeyDTO `json:"item"`
	}](t, renameResp)
	if renamed.Item.Name != "Mac Touch ID" {
		t.Fatalf("renamed name = %q, want Mac Touch ID", renamed.Item.Name)
	}

	delResp := h.do(http.MethodDelete, "/api/passkeys/"+saved.ID, map[string]any{}, true)
	expectStatus(t, delResp, http.StatusOK)

	// 验证 passkey_delete 与 passkey_login 均落入审计日志。
	entries, _, err := h.store.ListAudit(context.Background(), store.AuditFilter{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	seenDelete := false
	seenLoginFail := false
	for _, e := range entries {
		if e.Action == "passkey_delete" && e.Result == store.ResultOK && strings.Contains(e.Detail, saved.ID) {
			seenDelete = true
		}
		if e.Action == "passkey_login" && e.Result == store.ResultFail {
			seenLoginFail = true
		}
	}
	if !seenDelete || !seenLoginFail {
		t.Fatalf("expected passkey_delete and passkey_login audit logs (delete=%v, loginFail=%v)", seenDelete, seenLoginFail)
	}
}
