package httpapi

import (
	"context"
	"net/http"
	"net/http/cookiejar"
	"strings"
	"testing"
	"time"

	"ocicore/internal/config"
	"ocicore/internal/store"
)

func expectAPIError(t *testing.T, resp *http.Response, status int, code string) errorBody {
	t.Helper()
	if resp.StatusCode != status {
		t.Fatalf("HTTP status = %d, want %d", resp.StatusCode, status)
	}
	got := decode[errorBody](t, resp)
	if got.Code != code {
		t.Fatalf("error code = %q, want %q (body=%+v)", got.Code, code, got)
	}
	if strings.TrimSpace(got.Error) == "" {
		t.Fatalf("error field must be populated for contract compatibility: %+v", got)
	}
	return got
}

func TestSettingsAdminActionDelaySecsValidationAndTier2(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	// 1. 默认值为 10，同时暴露 snake_case 与 camelCase。
	resp := h.get("/api/settings")
	expectStatus(t, resp, http.StatusOK)
	raw := decode[map[string]any](t, resp)
	if int(raw["admin_action_delay_secs"].(float64)) != 10 {
		t.Fatalf("default admin_action_delay_secs = %v, want 10", raw["admin_action_delay_secs"])
	}
	if int(raw["adminActionDelaySecs"].(float64)) != 10 {
		t.Fatalf("default adminActionDelaySecs = %v, want 10", raw["adminActionDelaySecs"])
	}

	// 2. 越界值返回 422 + invalid_delay_secs + 中文错误。
	for _, bad := range []int{-1, 61} {
		r := h.do(http.MethodPatch, "/api/settings", map[string]any{"admin_action_delay_secs": bad}, true)
		eb := expectAPIError(t, r, http.StatusUnprocessableEntity, "invalid_delay_secs")
		if !strings.Contains(eb.Error, "0–60") {
			t.Errorf("delay=%d error message should state 0–60 range, got %q", bad, eb.Error)
		}
	}

	// 3. 未完成 Tier 2 验密时，修改 admin_action_delay_secs 被 403 admin_password_required 拦截。
	r := h.do(http.MethodPatch, "/api/settings", map[string]any{"admin_action_delay_secs": 0}, true)
	expectAPIError(t, r, http.StatusForbidden, "admin_password_required")

	// 4. 请求体附带错误 admin_password 返回 403 invalid_admin_password。
	r = h.do(http.MethodPatch, "/api/settings", map[string]any{
		"admin_action_delay_secs": 0,
		"admin_password":          "wrong-password",
	}, true)
	expectAPIError(t, r, http.StatusForbidden, "invalid_admin_password")

	// 5. 请求体附带正确 admin_password 直验成功并写入 0。
	r = h.do(http.MethodPatch, "/api/settings", map[string]any{
		"admin_action_delay_secs": 0,
		"admin_password":          "a-very-long-password",
	}, true)
	expectStatus(t, r, http.StatusOK)
	out := decode[struct {
		Settings store.Settings `json:"settings"`
	}](t, r)
	if out.Settings.AdminActionDelaySecs != 0 {
		t.Fatalf("updated delay = %d, want 0", out.Settings.AdminActionDelaySecs)
	}

	// 6. 刚通过内联直验已自动刷新 5 分钟 session 提权，后续可直接更新为 60。
	r = h.do(http.MethodPatch, "/api/settings", map[string]any{"admin_action_delay_secs": 60}, true)
	expectStatus(t, r, http.StatusOK)
	out2 := decode[struct {
		Settings store.Settings `json:"settings"`
	}](t, r)
	if out2.Settings.AdminActionDelaySecs != 60 {
		t.Fatalf("updated delay = %d, want 60", out2.Settings.AdminActionDelaySecs)
	}
}

func TestVerifyAdminPasswordEndpointRateLimitAndSessionElevation(t *testing.T) {
	h := newHarnessWithConfig(t, config.Config{
		TrustProxyHeaders: true,
		SessionTTL:        time.Hour,
	})
	h.setupAndLogin()

	// 缺 CSRF 头必须被 403 csrf 拦截。
	r := h.do(http.MethodPost, "/api/auth/verify-password", map[string]string{"password": "a-very-long-password"}, false)
	expectAPIError(t, r, http.StatusForbidden, "csrf")

	// 正确密码返回 200 { ok: true, verified_until, ttl_seconds: 300 }。
	before := time.Now().Unix()
	r = h.post("/api/auth/verify-password", map[string]string{"password": "a-very-long-password"})
	expectStatus(t, r, http.StatusOK)
	okResp := decode[struct {
		OK            bool  `json:"ok"`
		VerifiedUntil int64 `json:"verified_until"`
		TTLSeconds    int   `json:"ttl_seconds"`
	}](t, r)
	if !okResp.OK || okResp.TTLSeconds != 300 || okResp.VerifiedUntil < before+290 {
		t.Fatalf("unexpected verify-password response: %+v", okResp)
	}

	// GET /api/auth/me 应反映当前 session 已提权。
	meResp := h.get("/api/auth/me")
	expectStatus(t, meResp, http.StatusOK)
	me := decode[meResponse](t, meResp)
	if me.PasswordVerifiedUntil < before+290 {
		t.Fatalf("me.PasswordVerifiedUntil = %d, want >= %d", me.PasswordVerifiedUntil, before+290)
	}

	// 连续 5 次错误密码返回 403 invalid_admin_password，第 6 次即使换 IP 也命中按用户维度限频 429。
	for i := 1; i <= 5; i++ {
		req, err := http.NewRequest(http.MethodPost, h.srv.URL+"/api/auth/verify-password",
			strings.NewReader(`{"password":"bad-password"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(csrfHeader, csrfValue)
		req.Header.Set("X-Forwarded-For", "198.51.100."+itoa(40+i))
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		expectAPIError(t, resp, http.StatusForbidden, "invalid_admin_password")
	}

	req6, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/auth/verify-password",
		strings.NewReader(`{"password":"a-very-long-password"}`))
	req6.Header.Set("Content-Type", "application/json")
	req6.Header.Set(csrfHeader, csrfValue)
	req6.Header.Set("X-Forwarded-For", "203.0.113.88")
	resp6, err := h.client.Do(req6)
	if err != nil {
		t.Fatal(err)
	}
	expectAPIError(t, resp6, http.StatusTooManyRequests, "rate_limited")

	// 核查审计日志记录了成功、失败与限频。
	entries, _, err := h.store.ListAudit(context.Background(), store.AuditFilter{Action: "admin_password_verify"})
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) < 7 {
		t.Fatalf("expected >= 7 admin_password_verify audit entries, got %d", len(entries))
	}
}

func TestChangePasswordSupportsTier2ElevationAndInlineAdminPassword(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	// 未提供 current、未提供 admin_password 且未提权 -> 403 admin_password_required。
	r := h.post("/api/auth/password", map[string]string{"new": "new-password-tier2-1"})
	expectAPIError(t, r, http.StatusForbidden, "admin_password_required")

	// 使用内联 admin_password 直验修改密码成功。
	r = h.post("/api/auth/password", map[string]string{
		"admin_password": "a-very-long-password",
		"new":            "new-password-tier2-1",
	})
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()

	// 重新登录后使用 /api/auth/verify-password 5 分钟提权改密。
	r = h.post("/api/auth/login", map[string]string{
		"username": "admin", "password": "new-password-tier2-1",
	})
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()

	r = h.post("/api/auth/verify-password", map[string]string{"password": "new-password-tier2-1"})
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()

	r = h.post("/api/auth/password", map[string]string{"new": "new-password-tier2-2"})
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()
}

func TestUsersAPITier0AndTier2EndToEnd(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	// 1. 列表接口返回自身与 isLastAdmin 标记，绝不泄露密码散列。
	resp := h.get("/api/users")
	expectStatus(t, resp, http.StatusOK)
	list := decode[struct {
		Users []userView `json:"users"`
	}](t, resp)
	if len(list.Users) != 1 || !list.Users[0].IsSelf || !list.Users[0].IsLastAdmin {
		t.Fatalf("unexpected initial user list: %+v", list.Users)
	}
	admin1ID := list.Users[0].ID

	// 2. 未验密调用 PATCH/DELETE 均被 403 admin_password_required 拦截。
	r := h.do(http.MethodPatch, "/api/users/"+admin1ID, map[string]any{"disabled": true}, true)
	expectAPIError(t, r, http.StatusForbidden, "admin_password_required")
	r = h.do(http.MethodDelete, "/api/users/"+admin1ID, nil, true)
	expectAPIError(t, r, http.StatusForbidden, "admin_password_required")

	// 3. 完成 Tier 2 验密后，尝试禁用/降权/删除自身全部被 422 self_lockout_blocked 拦截。
	r = h.post("/api/auth/verify-password", map[string]string{"password": "a-very-long-password"})
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()

	r = h.do(http.MethodPatch, "/api/users/"+admin1ID, map[string]any{"disabled": true}, true)
	expectAPIError(t, r, http.StatusUnprocessableEntity, "self_lockout_blocked")

	r = h.do(http.MethodPatch, "/api/users/"+admin1ID, map[string]any{"role": "viewer"}, true)
	expectAPIError(t, r, http.StatusUnprocessableEntity, "self_lockout_blocked")

	r = h.do(http.MethodDelete, "/api/users/"+admin1ID, nil, true)
	expectAPIError(t, r, http.StatusUnprocessableEntity, "self_lockout_blocked")

	// 4. 创建第二个管理员 admin2 和一个只读用户 viewer1。
	r = h.post("/api/users", map[string]any{
		"username": "admin2",
		"password": "admin2-long-password",
		"role":     "admin",
	})
	expectStatus(t, r, http.StatusCreated)
	admin2 := decode[struct {
		User userView `json:"user"`
	}](t, r).User

	r = h.post("/api/users", map[string]any{
		"username": "viewer1",
		"password": "viewer1-long-password",
		"role":     "viewer",
	})
	expectStatus(t, r, http.StatusCreated)
	r.Body.Close()

	// 5. viewer1 登录后访问 /api/users 被 403 admin_required 拒绝。
	viewerJar, _ := cookiejar.New(nil)
	viewerClient := &http.Client{Jar: viewerJar}
	vLoginReq, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/auth/login",
		strings.NewReader(`{"username":"viewer1","password":"viewer1-long-password"}`))
	vLoginReq.Header.Set("Content-Type", "application/json")
	vLoginReq.Header.Set(csrfHeader, csrfValue)
	vLoginResp, err := viewerClient.Do(vLoginReq)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, vLoginResp, http.StatusOK)
	vLoginResp.Body.Close()

	vUsersResp, err := viewerClient.Get(h.srv.URL + "/api/users")
	if err != nil {
		t.Fatal(err)
	}
	expectAPIError(t, vUsersResp, http.StatusForbidden, "admin_required")

	// 6. admin2 在独立客户端登录，随后被 admin1 禁用 -> admin2 会话即时失效且无法再登录。
	a2Jar, _ := cookiejar.New(nil)
	a2Client := &http.Client{Jar: a2Jar}
	a2LoginReq, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/auth/login",
		strings.NewReader(`{"username":"admin2","password":"admin2-long-password"}`))
	a2LoginReq.Header.Set("Content-Type", "application/json")
	a2LoginReq.Header.Set(csrfHeader, csrfValue)
	a2LoginResp, err := a2Client.Do(a2LoginReq)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, a2LoginResp, http.StatusOK)
	a2LoginResp.Body.Close()

	a2MeBefore, _ := a2Client.Get(h.srv.URL + "/api/auth/me")
	expectStatus(t, a2MeBefore, http.StatusOK)
	a2MeBefore.Body.Close()

	r = h.do(http.MethodPatch, "/api/users/"+admin2.ID, map[string]any{"disabled": true}, true)
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()

	a2MeAfter, _ := a2Client.Get(h.srv.URL + "/api/auth/me")
	expectStatus(t, a2MeAfter, http.StatusUnauthorized)
	a2MeAfter.Body.Close()

	// 被禁用的 admin2 再次登录被 403 account_disabled 拒绝。
	a2ReLoginReq, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/auth/login",
		strings.NewReader(`{"username":"admin2","password":"admin2-long-password"}`))
	a2ReLoginReq.Header.Set("Content-Type", "application/json")
	a2ReLoginReq.Header.Set(csrfHeader, csrfValue)
	a2ReLoginResp, _ := a2Client.Do(a2ReLoginReq)
	expectAPIError(t, a2ReLoginResp, http.StatusForbidden, "account_disabled")

	// 7. 删除 admin2 后返回 200 并写入不可变审计日志。
	r = h.do(http.MethodDelete, "/api/users/"+admin2.ID, nil, true)
	expectStatus(t, r, http.StatusOK)
	r.Body.Close()

	delAudits, _, err := h.store.ListAudit(context.Background(), store.AuditFilter{Action: "user_delete"})
	if err != nil || len(delAudits) != 1 || delAudits[0].Target != "admin2" {
		t.Fatalf("expected user_delete audit log for admin2, got %+v (err=%v)", delAudits, err)
	}
}

func TestPermissionsCatalogEndpoint(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	resp := h.get("/api/permissions/catalog")
	expectStatus(t, resp, http.StatusOK)
	body := decode[struct {
		Items []struct {
			Key            string   `json:"key"`
			Label          string   `json:"label"`
			Description    string   `json:"description"`
			RecommendedFix []string `json:"recommendedFix"`
		} `json:"items"`
	}](t, resp)

	seen := map[string]bool{}
	for _, it := range body.Items {
		seen[it.Key] = true
		if it.Key == "nlb" || it.Key == "monitoring" || it.Key == "identity_domains" {
			if it.Label == "" || it.Description == "" || len(it.RecommendedFix) == 0 {
				t.Errorf("catalog item %s incomplete: %+v", it.Key, it)
			}
		}
	}
	for _, want := range []string{"nlb", "monitoring", "identity_domains"} {
		if !seen[want] {
			t.Errorf("catalog endpoint missing %q", want)
		}
	}
}
