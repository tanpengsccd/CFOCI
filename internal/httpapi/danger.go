package httpapi

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/i18n"
	"ocicore/internal/store"
)

// 危险操作的 TOTP 复核与 Tier 0 / Tier 2 分级安全防线。
//
// - Tier 0：防自锁死与最后活跃管理员保护（在 store 的 IMMEDIATE 事务内硬拦截，返回 422）。
// - Tier 1：TOTP 危险操作复核 + 全局延迟撤回（admin_action_delay_secs）。
// - Tier 2：管理员登录密码二次校验（POST /api/auth/verify-password 写入 5 分钟 session 提权戳，
//   或支持特权接口请求体 admin_password 字段直验）。

// dangerCodeHeader 是危险操作附带验证码的请求头。
const dangerCodeHeader = "X-OCI-TOTP-Code"

// dangerElevationTTL 是一次复核的有效期。
const dangerElevationTTL = 5 * time.Minute

// adminPasswordElevationTTL 是 Tier 2 管理员密码二次校验的会话提权有效期（5 分钟）。
const (
	adminPasswordElevationTTL        = 5 * time.Minute
	adminPasswordElevationTTLSeconds = 300
)

type elevationRecord struct {
	until  time.Time
	userID string
}

// dangerElevations 记录已通过复核的会话。只存在内存里：重启后需要重新输入，
// 这正是想要的；键是令牌指纹，不留原始令牌。
type dangerElevations struct {
	mu    sync.Mutex
	until map[string]elevationRecord
}

func newDangerElevations() *dangerElevations {
	return &dangerElevations{until: make(map[string]elevationRecord)}
}

func elevationKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (d *dangerElevations) active(token string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	key := elevationKey(token)
	rec, ok := d.until[key]
	if ok && time.Now().After(rec.until) {
		delete(d.until, key)
		return false
	}
	return ok
}

func (d *dangerElevations) grant(token string) {
	d.grantForUser(token, "")
}

func (d *dangerElevations) grantForUser(token, userID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	now := time.Now()
	// 顺手清掉过期条目，防止 map 随会话数无限增长。
	for k, rec := range d.until {
		if now.After(rec.until) {
			delete(d.until, k)
		}
	}
	d.until[elevationKey(token)] = elevationRecord{
		until:  now.Add(dangerElevationTTL),
		userID: userID,
	}
}

func (d *dangerElevations) revoke(token string) {
	if d == nil || token == "" {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.until, elevationKey(token))
}

func (d *dangerElevations) revokeUser(userID string) {
	if d == nil || userID == "" {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for k, rec := range d.until {
		if rec.userID == userID {
			delete(d.until, k)
		}
	}
}

func (d *dangerElevations) clear() {
	if d == nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.until = make(map[string]elevationRecord)
}

// requireDangerTOTP 在开关打开时校验危险操作的验证码。
//
// 返回 false 时已经写好了响应。全部拒绝都用 403 而不是 401：401 会让前端
// 以为会话失效、跳回登录页，而这里会话本身是好的，只是缺一次复核。
func (s *Server) requireDangerTOTP(w http.ResponseWriter, r *http.Request) bool {
	policy, err := s.st.Settings(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return false
	}
	if !policy.RequireTOTPForDanger {
		return true
	}

	user := userFrom(r.Context())
	token := tokenFrom(r.Context())
	if !user.TOTPEnabled {
		writeError(w, http.StatusForbidden, "danger_totp_not_enrolled",
			i18n.M("api.danger_not_enrolled"))
		return false
	}
	if s.elevations.active(token) {
		return true
	}

	code := strings.TrimSpace(r.Header.Get(dangerCodeHeader))
	if code == "" {
		writeError(w, http.StatusForbidden, "danger_totp_required", i18n.M("api.danger_totp_required"))
		return false
	}

	// 与登录第二步共用按 IP 与按用户的双维限流：复核同样是在猜 6 位数字。
	ip := s.clientIP(r)
	if allowed, _ := s.logins.Reserve("totp:" + ip); !allowed {
		writeError(w, http.StatusTooManyRequests, "rate_limited", i18n.M("api.rate_limited"))
		return false
	}
	if allowed, _ := s.logins.Reserve("totp-user:" + user.ID); !allowed {
		writeError(w, http.StatusTooManyRequests, "rate_limited", i18n.M("api.rate_limited"))
		return false
	}
	counter, ok := auth.VerifyTOTPWithCounter(user.TOTPSecret, code, time.Now())
	if !ok {
		writeError(w, http.StatusForbidden, "danger_totp_invalid", i18n.M("api.invalid_code"))
		return false
	}
	fresh, err := s.st.ConsumeTOTPCounter(r.Context(), user.ID, counter)
	if err != nil {
		writeStoreError(w, err)
		return false
	}
	if !fresh {
		writeError(w, http.StatusForbidden, "danger_totp_reused",
			i18n.M("api.code_reused"))
		return false
	}

	s.logins.Reset("totp:" + ip)
	s.logins.Reset("totp-user:" + user.ID)
	s.elevations.grantForUser(token, user.ID)
	return true
}

// danger 包装一律需要复核的接口。条件性危险的接口（比如只有强制关机才算）
// 在处理器里自己调 requireDangerTOTP。
func (s *Server) danger(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.requireDangerTOTP(w, r) {
			return
		}
		next(w, r)
	}
}

// ---- Tier 2：管理员密码二次校验 ----

type verifyAdminPasswordRequest struct {
	Password string `json:"password"`
}

// handleVerifyAdminPassword 校验当前管理员登录密码，成功后为当前会话写入 5 分钟提权戳并记审计。
func (s *Server) handleVerifyAdminPassword(w http.ResponseWriter, r *http.Request) {
	var req verifyAdminPasswordRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	until, ok := s.verifyAndElevateAdminPassword(w, r, req.Password, "endpoint")
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"verified_until": until.Unix(),
		"ttl_seconds":    adminPasswordElevationTTLSeconds,
	})
}

// VerifyAdminPassword 是 Tier 2 管理员密码二次校验器。
//
// 优先接受当前会话内未过期的 5 分钟 password_verified_until 提权戳；
// 若未提权则检查调用方请求体传入的 inlinePassword（admin_password 字段）并走防爆破限频与 Argon2id 直验；
// 均未提供时返回 403 admin_password_required。返回 false 时响应已写出。
func (s *Server) VerifyAdminPassword(w http.ResponseWriter, r *http.Request, inlinePassword string) bool {
	if sess := sessionFrom(r.Context()); sess != nil && sess.PasswordVerifiedUntil > time.Now().Unix() {
		return true
	}
	if inlinePassword == "" {
		writeError(w, http.StatusForbidden, "admin_password_required", "此高危操作需先完成管理员密码二次验证")
		return false
	}
	_, ok := s.verifyAndElevateAdminPassword(w, r, inlinePassword, "inline")
	return ok
}

// requireAdminPassword 是仅校验会话级 5 分钟二次验密提权的中间件。
func (s *Server) requireAdminPassword(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.VerifyAdminPassword(w, r, "") {
			return
		}
		next(w, r)
	}
}

func (s *Server) verifyAndElevateAdminPassword(w http.ResponseWriter, r *http.Request, password, via string) (time.Time, bool) {
	user := userFrom(r.Context())
	token := tokenFrom(r.Context())
	ip := s.clientIP(r)

	ipKey := "verify-pw:" + ip
	userKey := "verify-pw-user:" + user.ID
	if allowed, _ := s.logins.Reserve(ipKey); !allowed {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindSession,
			Action: "admin_password_verify", Target: user.Username, Detail: "rate_limited", IP: ip, Result: store.ResultFail,
		})
		writeError(w, http.StatusTooManyRequests, "rate_limited", i18n.M("api.rate_limited"))
		return time.Time{}, false
	}
	if allowed, _ := s.logins.Reserve(userKey); !allowed {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindSession,
			Action: "admin_password_verify", Target: user.Username, Detail: "rate_limited", IP: ip, Result: store.ResultFail,
		})
		writeError(w, http.StatusTooManyRequests, "rate_limited", i18n.M("api.rate_limited"))
		return time.Time{}, false
	}

	if password == "" {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindSession,
			Action: "admin_password_verify", Target: user.Username, Detail: via, IP: ip, Result: store.ResultFail,
		})
		writeError(w, http.StatusForbidden, "invalid_admin_password", "管理员密码校验失败")
		return time.Time{}, false
	}

	ok, err := auth.VerifyPassword(password, user.PasswordHash)
	if err != nil {
		writeHashError(w, "校验管理员口令失败", err)
		return time.Time{}, false
	}
	if !ok {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindSession,
			Action: "admin_password_verify", Target: user.Username, Detail: via, IP: ip, Result: store.ResultFail,
		})
		writeError(w, http.StatusForbidden, "invalid_admin_password", "管理员密码校验失败")
		return time.Time{}, false
	}

	s.logins.Reset(ipKey)
	s.logins.Reset(userKey)

	until := time.Now().Add(adminPasswordElevationTTL)
	if err := s.st.MarkPasswordVerified(r.Context(), token, until); err != nil {
		writeStoreError(w, err)
		return time.Time{}, false
	}
	if sess := sessionFrom(r.Context()); sess != nil {
		sess.PasswordVerifiedUntil = until.Unix()
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "admin_password_verify", Target: user.Username, Detail: via, IP: ip, Result: store.ResultOK,
	})
	return until, true
}

// ---- Tier 0：管理员角色守卫与用户管理接口 ----

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user := userFrom(r.Context())
		if user == nil || user.Disabled || user.Role != store.RoleAdmin {
			writeError(w, http.StatusForbidden, "admin_required", "需要活跃管理员权限")
			return
		}
		next(w, r)
	}
}

type userView struct {
	ID          string    `json:"id"`
	Username    string    `json:"username"`
	Role        string    `json:"role"`
	Disabled    bool      `json:"disabled"`
	TOTPEnabled bool      `json:"totpEnabled"`
	IsSelf      bool      `json:"isSelf"`
	IsLastAdmin bool      `json:"isLastAdmin"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func buildUserViews(users []*store.User, selfID string) []userView {
	activeAdmins := 0
	for _, u := range users {
		if u.Role == store.RoleAdmin && !u.Disabled {
			activeAdmins++
		}
	}
	out := make([]userView, 0, len(users))
	for _, u := range users {
		out = append(out, userView{
			ID:          u.ID,
			Username:    u.Username,
			Role:        u.Role,
			Disabled:    u.Disabled,
			TOTPEnabled: u.TOTPEnabled,
			IsSelf:      u.ID == selfID,
			IsLastAdmin: u.Role == store.RoleAdmin && !u.Disabled && activeAdmins <= 1,
			CreatedAt:   u.CreatedAt,
			UpdatedAt:   u.UpdatedAt,
		})
	}
	return out
}

func (s *Server) handleListUsers(w http.ResponseWriter, r *http.Request) {
	actor := userFrom(r.Context())
	users, err := s.st.ListUsers(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"users": buildUserViews(users, actor.ID),
	})
}

type createUserRequest struct {
	Username           string `json:"username"`
	Password           string `json:"password"`
	Role               string `json:"role"`
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r createUserRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	actor := userFrom(r.Context())
	var req createUserRequest
	if !decodeJSON(w, r, &req) {
		return
	}

	req.Username = strings.TrimSpace(req.Username)
	if req.Username == "" {
		writeError(w, http.StatusBadRequest, "invalid_username", i18n.M("api.username_required"))
		return
	}
	if len([]rune(req.Password)) < minPasswordLen {
		writeError(w, http.StatusBadRequest, "weak_password", i18n.M("api.password_too_short"))
		return
	}
	role := strings.TrimSpace(req.Role)
	if role == "" {
		role = store.RoleAdmin
	}
	if !store.ValidUserRole(role) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_role", "无效的用户角色")
		return
	}

	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeHashError(w, "散列口令失败", err)
		return
	}
	created, err := s.st.CreateUserWithRole(r.Context(), req.Username, hash, role)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    actor.ID,
		ActorKind: store.ActorKindSession,
		Action:    "user_create",
		Target:    created.Username,
		Detail:    fmt.Sprintf("role=%s", created.Role),
		IP:        s.clientIP(r),
	})
	users, _ := s.st.ListUsers(r.Context())
	for _, v := range buildUserViews(users, actor.ID) {
		if v.ID == created.ID {
			writeJSON(w, http.StatusCreated, map[string]any{"user": v})
			return
		}
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"user": userView{
			ID:        created.ID,
			Username:  created.Username,
			Role:      created.Role,
			Disabled:  created.Disabled,
			CreatedAt: created.CreatedAt,
			UpdatedAt: created.UpdatedAt,
		},
	})
}

type updateUserRequest struct {
	Role               *string `json:"role"`
	Disabled           *bool   `json:"disabled"`
	AdminPassword      string  `json:"admin_password"`
	AdminPasswordCamel string  `json:"adminPassword"`
}

func (r updateUserRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

func (s *Server) handleUpdateUser(w http.ResponseWriter, r *http.Request) {
	actor := userFrom(r.Context())
	targetID := strings.TrimSpace(r.PathValue("id"))
	if targetID == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少用户 ID")
		return
	}

	var req updateUserRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Role == nil && req.Disabled == nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "未提供可更新的字段")
		return
	}
	if req.Role != nil && !store.ValidUserRole(strings.TrimSpace(*req.Role)) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_role", "无效的用户角色")
		return
	}

	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	detailParts := make([]string, 0, 2)
	if req.Role != nil {
		detailParts = append(detailParts, "role="+strings.TrimSpace(*req.Role))
	}
	if req.Disabled != nil {
		if *req.Disabled {
			detailParts = append(detailParts, "disabled=true")
		} else {
			detailParts = append(detailParts, "disabled=false")
		}
	}
	audit := store.AuditEntry{
		UserID:    actor.ID,
		ActorKind: store.ActorKindSession,
		Action:    "user_update",
		Detail:    strings.Join(detailParts, ","),
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	}

	updated, err := s.st.UpdateUserAdmin(r.Context(), actor.ID, targetID, store.UserAdminUpdate{
		Role:     req.Role,
		Disabled: req.Disabled,
	}, audit)
	if err != nil {
		writeUserAdminError(w, err)
		return
	}

	if updated.Disabled {
		s.elevations.revokeUser(updated.ID)
	}

	users, _ := s.st.ListUsers(r.Context())
	for _, v := range buildUserViews(users, actor.ID) {
		if v.ID == updated.ID {
			writeJSON(w, http.StatusOK, map[string]any{"user": v})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"user": userView{
			ID:          updated.ID,
			Username:    updated.Username,
			Role:        updated.Role,
			Disabled:    updated.Disabled,
			TOTPEnabled: updated.TOTPEnabled,
			IsSelf:      updated.ID == actor.ID,
			CreatedAt:   updated.CreatedAt,
			UpdatedAt:   updated.UpdatedAt,
		},
	})
}

type deleteUserRequest struct {
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r deleteUserRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

func (s *Server) handleDeleteUser(w http.ResponseWriter, r *http.Request) {
	actor := userFrom(r.Context())
	targetID := strings.TrimSpace(r.PathValue("id"))
	if targetID == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少用户 ID")
		return
	}

	var req deleteUserRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}

	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	audit := store.AuditEntry{
		UserID:    actor.ID,
		ActorKind: store.ActorKindSession,
		Action:    "user_delete",
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	}
	deleted, err := s.st.DeleteUserAdmin(r.Context(), actor.ID, targetID, audit)
	if err != nil {
		writeUserAdminError(w, err)
		return
	}

	s.elevations.revokeUser(deleted.ID)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"id":       deleted.ID,
		"username": deleted.Username,
	})
}

func writeUserAdminError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrSelfLockoutBlocked):
		writeError(w, http.StatusUnprocessableEntity, "self_lockout_blocked", "不能禁用、删除或降权当前登录管理员自身")
	case errors.Is(err, store.ErrLastAdminProtected):
		writeError(w, http.StatusUnprocessableEntity, "last_admin_protected", "系统至少需保留一名活跃管理员，操作已拦截")
	case errors.Is(err, store.ErrInvalidUserRole):
		writeError(w, http.StatusUnprocessableEntity, "invalid_role", "无效的用户角色")
	case errors.Is(err, store.ErrActorInactive):
		writeError(w, http.StatusUnauthorized, "unauthenticated", i18n.M("api.login_required"))
	default:
		writeStoreError(w, err)
	}
}
