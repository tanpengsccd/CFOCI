package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/mail"
	"strings"
	"time"

	"ocicore/internal/ociclient"
	"ocicore/internal/rescuesvc"
	"ocicore/internal/store"
)

const iamTimeout = 30 * time.Second

type iamUserView struct {
	ID          string `json:"id"`
	OCID        string `json:"ocid,omitempty"`
	UserName    string `json:"userName"`
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
	Active      bool   `json:"active"`
	Description string `json:"description,omitempty"`
}

func (s *Server) resolveIdentityDomain(ctx context.Context, acc *store.Account, regionOverride string) (*ociclient.Client, *ociclient.Domain, error) {
	var (
		client *ociclient.Client
		err    error
	)
	if s.testClientFor != nil {
		client, err = s.testClientFor(ctx, acc)
	} else {
		client, err = s.conns.For(ctx, acc)
	}
	if err != nil {
		return nil, nil, err
	}

	region := ociclient.NormalizeRegion(regionOverride)
	if region == "" {
		region = ociclient.NormalizeRegion(acc.HomeRegion)
	}
	if region == "" {
		region = acc.DefaultRegion
	}

	domains, err := client.ListDomains(ctx, region, acc.TenancyOCID)
	if err != nil {
		return client, nil, err
	}
	if len(domains) == 0 {
		return client, nil, nil
	}
	chosen := domains[0]
	for _, d := range domains {
		if d.IsDefault() {
			chosen = d
			break
		}
	}
	return client, &chosen, nil
}

// GET /api/accounts/{id}/iam/users?region=...
func (s *Server) handleListIAMUsers(w http.ResponseWriter, r *http.Request) {
	acc, err := s.st.GetAccount(r.Context(), r.PathValue("id"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), iamTimeout)
	defer cancel()

	client, domain, err := s.resolveIdentityDomain(ctx, acc, r.URL.Query().Get("region"))
	if err != nil {
		writeOCIError(w, err)
		return
	}
	if domain == nil || domain.Endpoint() == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"supported": false,
			"items":     []iamUserView{},
		})
		return
	}

	users, err := client.ListIDCSUsers(ctx, domain.Endpoint())
	if err != nil {
		writeOCIError(w, err)
		return
	}
	items := make([]iamUserView, 0, len(users))
	for _, u := range users {
		items = append(items, iamUserView{
			ID:          u.ID,
			OCID:        u.OCID,
			UserName:    u.UserName,
			DisplayName: u.DisplayName,
			Email:       u.PrimaryEmail(),
			Active:      u.Active,
			Description: u.Description,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"supported":  true,
		"domainName": domain.DisplayName,
		"domainUrl":  domain.Endpoint(),
		"items":      items,
	})
}

type iamUserActionRequest struct {
	Region string `json:"region"`
	Action string `json:"action"` // reset_password | enable | disable
}

// POST /api/accounts/{id}/iam/users/{uid}/action
func (s *Server) handleIAMUserAction(w http.ResponseWriter, r *http.Request) {
	acc, err := s.st.GetAccount(r.Context(), r.PathValue("id"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	if uid == "" {
		writeError(w, http.StatusBadRequest, "missing_user_id", "缺少用户 ID")
		return
	}
	var req iamUserActionRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	switch action {
	case "reset_password", "enable", "disable":
	default:
		writeError(w, http.StatusUnprocessableEntity, "invalid_action", "不支持的操作类型（仅支持 reset_password / enable / disable）")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), iamTimeout)
	defer cancel()

	client, domain, err := s.resolveIdentityDomain(ctx, acc, req.Region)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	if domain == nil || domain.Endpoint() == "" {
		writeError(w, http.StatusConflict, "no_identity_domain", "当前租户未启用身份域（Identity Domains）")
		return
	}

	resp := map[string]any{
		"ok":     true,
		"userId": uid,
		"action": action,
	}

	switch action {
	case "enable":
		updated, err := client.SetIDCSUserActive(ctx, domain.Endpoint(), uid, true)
		if err != nil {
			writeOCIError(w, err)
			return
		}
		resp["active"] = updated.Active
	case "disable":
		updated, err := client.SetIDCSUserActive(ctx, domain.Endpoint(), uid, false)
		if err != nil {
			writeOCIError(w, err)
			return
		}
		resp["active"] = updated.Active
	case "reset_password":
		// 严禁硬编码密码：使用 crypto/rand 生成 20 位高熵密码，仅在当前受鉴权响应中单次返回，绝不写审计/日志。
		pwd, err := rescuesvc.GenerateRandomPassword(rescuesvc.RandomPasswordLength)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "password_generate_failed", err.Error())
			return
		}
		if err := client.ResetIDCSUserPassword(ctx, domain.Endpoint(), uid, pwd); err != nil {
			writeOCIError(w, err)
			return
		}
		resp["temporaryPassword"] = pwd
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "iam_user_action",
		AccountID: acc.ID,
		Target:    uid,
		Detail:    fmt.Sprintf("action=%s domain=%s", action, domain.DisplayName),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, resp)
}

// GET /api/accounts/{id}/iam/settings?region=...
func (s *Server) handleGetIAMSettings(w http.ResponseWriter, r *http.Request) {
	acc, err := s.st.GetAccount(r.Context(), r.PathValue("id"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), iamTimeout)
	defer cancel()

	client, domain, err := s.resolveIdentityDomain(ctx, acc, r.URL.Query().Get("region"))
	if err != nil {
		writeOCIError(w, err)
		return
	}
	if domain == nil || domain.Endpoint() == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"supported":              false,
			"passwordNeverExpires":   false,
			"passwordExpiresAfter":   nil,
			"notificationRecipients": []string{},
		})
		return
	}

	policies, err := client.ListPasswordPolicies(ctx, domain.Endpoint())
	if err != nil {
		writeOCIError(w, err)
		return
	}
	var bestPolicy *ociclient.PasswordPolicy
	if len(policies) > 0 {
		best := policies[0]
		for _, p := range policies[1:] {
			if p.Priority != nil && (best.Priority == nil || *p.Priority < *best.Priority) {
				best = p
			}
		}
		bestPolicy = &best
	}

	notif, _, notifErr := client.GetNotificationSetting(ctx, domain.Endpoint())
	recipients := []string{}
	if notifErr == nil && notif != nil && notif.TestRecipients != nil {
		recipients = notif.TestRecipients
	}

	var expiresAfter *int
	neverExpires := false
	policyID := ""
	if bestPolicy != nil {
		policyID = bestPolicy.ID
		expiresAfter = bestPolicy.PasswordExpiresAfter
		neverExpires = expiresAfter == nil || *expiresAfter == 0
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"supported":              true,
		"domainName":             domain.DisplayName,
		"policyId":               policyID,
		"passwordExpiresAfter":   expiresAfter,
		"passwordNeverExpires":   neverExpires,
		"notificationRecipients": recipients,
	})
}

type updateIAMSettingsRequest struct {
	Region                 string   `json:"region"`
	PasswordNeverExpires   *bool    `json:"passwordNeverExpires"`
	PasswordExpiresAfter   *int     `json:"passwordExpiresAfter"`
	NotificationRecipients []string `json:"notificationRecipients"`
}

// PUT /api/accounts/{id}/iam/settings
func (s *Server) handleUpdateIAMSettings(w http.ResponseWriter, r *http.Request) {
	acc, err := s.st.GetAccount(r.Context(), r.PathValue("id"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	var req updateIAMSettingsRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.PasswordNeverExpires == nil && req.PasswordExpiresAfter == nil && req.NotificationRecipients == nil {
		writeError(w, http.StatusUnprocessableEntity, "invalid_input", "未提供需要更新的 IAM 设置项")
		return
	}
	if req.PasswordExpiresAfter != nil && (*req.PasswordExpiresAfter < 0 || *req.PasswordExpiresAfter > 3650) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_input", "passwordExpiresAfter 必须在 0–3650 天之间")
		return
	}

	var cleanRecipients []string
	if req.NotificationRecipients != nil {
		cleanRecipients = make([]string, 0, len(req.NotificationRecipients))
		seen := make(map[string]struct{}, len(req.NotificationRecipients))
		for _, raw := range req.NotificationRecipients {
			addr := strings.TrimSpace(raw)
			if addr == "" {
				continue
			}
			parsed, err := mail.ParseAddress(addr)
			if err != nil || parsed.Address != addr || !strings.Contains(addr, "@") {
				writeError(w, http.StatusUnprocessableEntity, "invalid_email", fmt.Sprintf("无效的收件人邮箱：%q", addr))
				return
			}
			low := strings.ToLower(addr)
			if _, ok := seen[low]; ok {
				continue
			}
			seen[low] = struct{}{}
			cleanRecipients = append(cleanRecipients, addr)
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), iamTimeout)
	defer cancel()

	client, domain, err := s.resolveIdentityDomain(ctx, acc, req.Region)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	if domain == nil || domain.Endpoint() == "" {
		writeError(w, http.StatusConflict, "no_identity_domain", "当前租户未启用身份域（Identity Domains）")
		return
	}

	var (
		updatedExpiry     *int
		updatedRecipients []string
		detailParts       []string
	)

	if req.PasswordNeverExpires != nil || req.PasswordExpiresAfter != nil {
		policies, err := client.ListPasswordPolicies(ctx, domain.Endpoint())
		if err != nil {
			writeOCIError(w, err)
			return
		}
		if len(policies) == 0 {
			writeError(w, http.StatusConflict, "no_password_policy", "身份域未找到可更新的密码策略")
			return
		}
		best := policies[0]
		for _, p := range policies[1:] {
			if p.Priority != nil && (best.Priority == nil || *p.Priority < *best.Priority) {
				best = p
			}
		}

		var targetDays *int
		if req.PasswordNeverExpires != nil && *req.PasswordNeverExpires {
			targetDays = nil
		} else if req.PasswordExpiresAfter != nil {
			if *req.PasswordExpiresAfter == 0 {
				targetDays = nil
			} else {
				d := *req.PasswordExpiresAfter
				targetDays = &d
			}
		}

		updatedPolicy, err := client.SetPasswordExpiry(ctx, domain.Endpoint(), best.ID, targetDays)
		if err != nil {
			writeOCIError(w, err)
			return
		}
		updatedExpiry = updatedPolicy.PasswordExpiresAfter
		if updatedExpiry == nil {
			detailParts = append(detailParts, "passwordExpires=never")
		} else {
			detailParts = append(detailParts, fmt.Sprintf("passwordExpires=%dd", *updatedExpiry))
		}
	}

	if req.NotificationRecipients != nil {
		updatedNotif, err := client.UpdateNotificationRecipients(ctx, domain.Endpoint(), cleanRecipients)
		if err != nil {
			writeOCIError(w, err)
			return
		}
		updatedRecipients = updatedNotif.TestRecipients
		detailParts = append(detailParts, fmt.Sprintf("recipients=%d", len(updatedRecipients)))
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "iam_settings_update",
		AccountID: acc.ID,
		Target:    domain.DisplayName,
		Detail:    strings.Join(detailParts, ","),
		IP:        s.clientIP(r),
	})

	neverExpires := updatedExpiry == nil || *updatedExpiry == 0
	if updatedRecipients == nil {
		if cur, _, err := client.GetNotificationSetting(ctx, domain.Endpoint()); err == nil && cur != nil {
			updatedRecipients = cur.TestRecipients
		} else {
			updatedRecipients = []string{}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                     true,
		"supported":              true,
		"domainName":             domain.DisplayName,
		"passwordExpiresAfter":   updatedExpiry,
		"passwordNeverExpires":   neverExpires,
		"notificationRecipients": updatedRecipients,
	})
}
