package httpapi

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/i18n"
	"ocicore/internal/store"
	wa "ocicore/internal/webauthn"
)

// passkeyDTO 是 Passkey 对外展示模型，绝不暴露公钥原文与底层 credential_id。
type passkeyDTO struct {
	ID             string     `json:"id"`
	Name           string     `json:"name"`
	Transports     []string   `json:"transports"`
	BackupEligible bool       `json:"backupEligible"`
	BackupState    bool       `json:"backupState"`
	LastUsedAt     *time.Time `json:"lastUsedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
}

func toPasskeyDTO(c store.PasskeyCredential) passkeyDTO {
	transports := c.Transports
	if transports == nil {
		transports = []string{}
	}
	return passkeyDTO{
		ID:             c.ID,
		Name:           c.Name,
		Transports:     transports,
		BackupEligible: c.BackupEligible,
		BackupState:    c.BackupState,
		LastUsedAt:     c.LastUsedAt,
		CreatedAt:      c.CreatedAt,
	}
}

// GET /api/auth/passkey/status（公开）
func (s *Server) handlePasskeyStatus(w http.ResponseWriter, r *http.Request) {
	count, err := s.st.CountPasskeys(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"available": count > 0,
		"count":     count,
	})
}

// POST /api/auth/passkey/login/options（公开）
func (s *Server) handlePasskeyLoginOptions(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	if allowed, _ := s.logins.Reserve("passkey-opt:" + ip); !allowed {
		writeError(w, http.StatusTooManyRequests, "rate_limited", i18n.M("api.rate_limited"))
		return
	}

	creds, err := s.st.ListActivePasskeys(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if len(creds) == 0 {
		writeError(w, http.StatusNotFound, "passkey_unavailable", "当前尚未注册可用的 Passkey")
		return
	}

	challengeID, options, err := s.webauthn.BeginLogin(r, creds)
	if err != nil {
		writePasskeyError(w, err)
		return
	}
	s.logins.Reset("passkey-opt:" + ip)
	writeJSON(w, http.StatusOK, map[string]any{
		"challengeId": challengeID,
		"options":     options,
	})
}

type passkeyLoginVerifyRequest struct {
	ChallengeID string          `json:"challengeId"`
	Credential  json.RawMessage `json:"credential"`
}

// POST /api/auth/passkey/login/verify（公开）
func (s *Server) handlePasskeyLoginVerify(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	if allowed, _ := s.logins.Reserve("passkey-login:" + ip); !allowed {
		writeError(w, http.StatusTooManyRequests, "rate_limited", i18n.M("api.rate_limited"))
		return
	}

	var req passkeyLoginVerifyRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.ChallengeID) == "" || len(req.Credential) == 0 {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少 challengeId 或 credential")
		return
	}

	user, cred, err := s.webauthn.FinishLogin(req.ChallengeID, req.Credential, func(credID, userHandle []byte) (*store.User, []store.PasskeyCredential, error) {
		stored, err := s.st.GetPasskeyByCredentialID(r.Context(), credID)
		if err != nil {
			return nil, nil, err
		}
		if len(userHandle) > 0 && string(userHandle) != stored.UserID {
			return nil, nil, wa.ErrUnknownCredential
		}
		u, err := s.st.GetUser(r.Context(), stored.UserID)
		if err != nil {
			return nil, nil, err
		}
		list, err := s.st.ListPasskeysByUser(r.Context(), u.ID)
		if err != nil {
			return nil, nil, err
		}
		return u, list, nil
	})
	if err != nil {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			ActorKind: store.ActorKindSession,
			Action:    "passkey_login",
			Detail:    err.Error(),
			IP:        ip,
			Result:    store.ResultFail,
		})
		writePasskeyError(w, err)
		return
	}

	if err := s.st.UpdatePasskeyUsage(r.Context(), cred.ID, cred.Authenticator.SignCount, cred.Flags.BackupEligible, cred.Flags.BackupState); err != nil {
		slog.Warn("更新 Passkey 使用状态失败", "user", user.ID, "err", err)
	}

	token, err := auth.NewToken()
	if err != nil {
		slog.Error("生成 Passkey 会话令牌失败", "err", err)
		writeError(w, http.StatusInternalServerError, "internal", i18n.M("api.internal"))
		return
	}
	if err := s.st.CreatePasskeySession(r.Context(), user.ID, token, ip, r.UserAgent(), s.cfg.SessionTTL); err != nil {
		if errors.Is(err, store.ErrAuthStateChanged) {
			writeError(w, http.StatusForbidden, "account_disabled", "该管理员账号已被禁用")
			return
		}
		writeStoreError(w, err)
		return
	}

	s.logins.Reset("passkey-login:" + ip)
	s.setSessionCookie(w, r, token)
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "passkey_login",
		Target:    user.Username,
		IP:        ip,
		Result:    store.ResultOK,
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"user": meResponse{
			ID:          user.ID,
			Username:    user.Username,
			Role:        user.Role,
			Disabled:    user.Disabled,
			TOTPEnabled: user.TOTPEnabled,
			CreatedAt:   user.CreatedAt,
		},
	})
}

// GET /api/passkeys（需登录）
func (s *Server) handleListPasskeys(w http.ResponseWriter, r *http.Request) {
	user := userFrom(r.Context())
	items, err := s.st.ListPasskeysByUser(r.Context(), user.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	out := make([]passkeyDTO, 0, len(items))
	for _, it := range items {
		out = append(out, toPasskeyDTO(it))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

type passkeyRegisterOptionsRequest struct {
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r passkeyRegisterOptionsRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// POST /api/passkeys/register/options（需登录 + Tier 2）
func (s *Server) handlePasskeyRegisterOptions(w http.ResponseWriter, r *http.Request) {
	var req passkeyRegisterOptionsRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	user := userFrom(r.Context())
	existing, err := s.st.ListPasskeysByUser(r.Context(), user.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	challengeID, options, err := s.webauthn.BeginRegistration(r, user, existing)
	if err != nil {
		writePasskeyError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"challengeId": challengeID,
		"options":     options,
	})
}

type passkeyRegisterVerifyRequest struct {
	ChallengeID        string          `json:"challengeId"`
	Name               string          `json:"name"`
	Credential         json.RawMessage `json:"credential"`
	AdminPassword      string          `json:"admin_password"`
	AdminPasswordCamel string          `json:"adminPassword"`
}

func (r passkeyRegisterVerifyRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// POST /api/passkeys/register/verify（需登录 + Tier 2）
func (s *Server) handlePasskeyRegisterVerify(w http.ResponseWriter, r *http.Request) {
	var req passkeyRegisterVerifyRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}
	if strings.TrimSpace(req.ChallengeID) == "" || len(req.Credential) == 0 {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少 challengeId 或 credential")
		return
	}

	user := userFrom(r.Context())
	existing, err := s.st.ListPasskeysByUser(r.Context(), user.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	cred, err := s.webauthn.FinishRegistration(user, existing, req.ChallengeID, req.Credential)
	if err != nil {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID:    user.ID,
			ActorKind: store.ActorKindSession,
			Action:    "passkey_register",
			Target:    strings.TrimSpace(req.Name),
			Detail:    err.Error(),
			IP:        s.clientIP(r),
			Result:    store.ResultFail,
		})
		writePasskeyError(w, err)
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = "Passkey"
	}
	saved, err := s.st.CreatePasskey(r.Context(), store.PasskeyCredential{
		UserID:         user.ID,
		CredentialID:   cred.ID,
		PublicKey:      cred.PublicKey,
		Attestation:    cred.AttestationType,
		SignCount:      cred.Authenticator.SignCount,
		Transports:     wa.TransportsToStrings(cred.Transport),
		Name:           name,
		BackupEligible: cred.Flags.BackupEligible,
		BackupState:    cred.Flags.BackupState,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "passkey_register",
		Target:    saved.Name,
		Detail:    "passkey_id=" + saved.ID,
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	})
	writeJSON(w, http.StatusCreated, map[string]any{"item": toPasskeyDTO(*saved)})
}

type updatePasskeyRequest struct {
	Name string `json:"name"`
}

// PATCH /api/passkeys/{id}（需登录）
func (s *Server) handleUpdatePasskey(w http.ResponseWriter, r *http.Request) {
	user := userFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少 Passkey ID")
		return
	}
	var req updatePasskeyRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len([]rune(name)) > 80 {
		writeError(w, http.StatusBadRequest, "invalid_input", "Passkey 名称不能为空且不超过 80 个字符")
		return
	}

	updated, err := s.st.UpdatePasskeyName(r.Context(), id, user.ID, name)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": toPasskeyDTO(*updated)})
}

type deletePasskeyRequest struct {
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r deletePasskeyRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// DELETE /api/passkeys/{id}（需登录 + Tier 2）
func (s *Server) handleDeletePasskey(w http.ResponseWriter, r *http.Request) {
	user := userFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少 Passkey ID")
		return
	}
	var req deletePasskeyRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	deleted, err := s.st.DeletePasskey(r.Context(), id, user.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "passkey_delete",
		Target:    deleted.Name,
		Detail:    "passkey_id=" + deleted.ID,
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writePasskeyError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, wa.ErrChallengeNotFound):
		writeError(w, http.StatusBadRequest, "passkey_challenge_invalid", "Passkey 挑战已过期或已被使用，请重试")
	case errors.Is(err, wa.ErrInvalidOrigin):
		writeError(w, http.StatusBadRequest, "passkey_invalid_origin", "当前请求来源不支持 WebAuthn Passkey")
	case errors.Is(err, wa.ErrUnknownCredential):
		writeError(w, http.StatusUnauthorized, "passkey_unknown_credential", "未找到匹配的 Passkey 凭据或账号已禁用")
	case errors.Is(err, wa.ErrInvalidCredential):
		writeError(w, http.StatusUnauthorized, "passkey_verify_failed", "Passkey 签名验证失败")
	default:
		slog.Error("WebAuthn 处理失败", "err", err)
		writeError(w, http.StatusInternalServerError, "internal", i18n.M("api.internal"))
	}
}
