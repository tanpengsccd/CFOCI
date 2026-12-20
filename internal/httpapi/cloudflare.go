package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/cfclient"
	"ocicore/internal/store"
)

func (s *Server) newCFClient(token string) (*cfclient.Client, error) {
	var opts []cfclient.Option
	if s.cfBaseURL != "" {
		opts = append(opts, cfclient.WithBaseURL(s.cfBaseURL))
	}
	if s.cfHTTPClient != nil {
		opts = append(opts, cfclient.WithHTTPClient(s.cfHTTPClient))
	}
	return cfclient.New(token, opts...)
}

func (s *Server) savedCFClient(ctx context.Context) (*cfclient.Client, string, error) {
	token, err := s.st.GetCFToken(ctx)
	if err != nil {
		return nil, "", err
	}
	if strings.TrimSpace(token) == "" {
		return nil, "", errors.New("cf_not_configured")
	}
	client, err := s.newCFClient(token)
	if err != nil {
		return nil, "", err
	}
	defaultZoneID, _, _ := s.st.GetSetting(ctx, store.SettingCFDefaultZoneID)
	return client, strings.TrimSpace(defaultZoneID), nil
}

func (s *Server) loadCFStatus(ctx context.Context) (cfclient.Status, error) {
	token, err := s.st.GetCFToken(ctx)
	if err != nil {
		return cfclient.Status{}, err
	}
	if strings.TrimSpace(token) == "" {
		return cfclient.UnconfiguredStatus(), nil
	}
	defaultZoneID, _, _ := s.st.GetSetting(ctx, store.SettingCFDefaultZoneID)
	defaultZoneID = strings.TrimSpace(defaultZoneID)

	var snap cfclient.Status
	found, err := s.st.GetSettingJSON(ctx, store.SettingCFPermSnapshot, &snap)
	if err == nil && found {
		snap.Configured = true
		snap.TokenHint = cfclient.TokenHint(token)
		snap.DefaultZoneID = defaultZoneID
		if snap.Missing == nil {
			snap.Missing = []string{}
		}
		if snap.CreateTokenURL == "" {
			snap.CreateTokenURL = cfclient.CreateTokenURL
		}
		return snap, nil
	}

	st := cfclient.UnconfiguredStatus()
	st.Configured = true
	st.TokenHint = cfclient.TokenHint(token)
	st.DefaultZoneID = defaultZoneID
	st.Permissions = cfclient.PermissionsMap{
		TokenVerify: cfclient.PermissionItem{Key: "tokenVerify", Status: cfclient.PermUnknown, Detail: "尚未执行权限体检"},
		ZonesRead:   cfclient.PermissionItem{Key: "zonesRead", Status: cfclient.PermUnknown, Detail: "尚未执行权限体检"},
		DNSRead:     cfclient.PermissionItem{Key: "dnsRead", Status: cfclient.PermUnknown, Detail: "尚未执行权限体检"},
		DNSWrite:    cfclient.PermissionItem{Key: "dnsWrite", Status: cfclient.PermUnknown, Detail: "尚未执行权限体检"},
	}
	st.Missing = []string{}
	return st, nil
}

func writeCFError(w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	if err.Error() == "cf_not_configured" {
		writeError(w, http.StatusPreconditionFailed, "cf_not_configured", "尚未配置 Cloudflare API Token")
		return
	}
	if errors.Is(err, cfclient.ErrInvalidToken) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_cf_token", err.Error())
		return
	}
	if errors.Is(err, cfclient.ErrInvalidInput) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_input", err.Error())
		return
	}
	if errors.Is(err, cfclient.ErrZoneNotMatched) {
		writeError(w, http.StatusUnprocessableEntity, "cf_zone_not_matched", err.Error())
		return
	}
	var apiErr *cfclient.APIError
	if errors.As(err, &apiErr) {
		status := http.StatusBadGateway
		code := "cf_api_error"
		if apiErr.IsPermissionDenied() {
			status = http.StatusForbidden
			code = "cf_permission_denied"
		} else if apiErr.StatusCode == http.StatusNotFound {
			status = http.StatusNotFound
			code = "cf_not_found"
		} else if apiErr.StatusCode == http.StatusBadRequest || apiErr.StatusCode == http.StatusUnprocessableEntity {
			status = http.StatusUnprocessableEntity
			code = "cf_bad_request"
		}
		writeError(w, status, code, apiErr.Error())
		return
	}
	writeError(w, http.StatusBadGateway, "cf_network_error", err.Error())
}

// GET /api/cloudflare/status
func (s *Server) handleCFStatus(w http.ResponseWriter, r *http.Request) {
	status, err := s.loadCFStatus(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

type cfConfigUpdateRequest struct {
	APIToken           *string `json:"apiToken"`
	DefaultZoneID      *string `json:"defaultZoneId"`
	ClearToken         bool    `json:"clearToken"`
	DryRun             bool    `json:"dryRun"`
	AdminPassword      string  `json:"admin_password"`
	AdminPasswordCamel string  `json:"adminPassword"`
}

func (r cfConfigUpdateRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// PUT /api/cloudflare/config（Tier 2 管理员密码二次校验）
func (s *Server) handleUpdateCFConfig(w http.ResponseWriter, r *http.Request) {
	var req cfConfigUpdateRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	// 决定待测 Token 与默认 Zone
	savedToken, err := s.st.GetCFToken(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	savedZoneID, _, _ := s.st.GetSetting(r.Context(), store.SettingCFDefaultZoneID)
	savedZoneID = strings.TrimSpace(savedZoneID)

	effToken := savedToken
	if req.ClearToken {
		effToken = ""
	} else if req.APIToken != nil && strings.TrimSpace(*req.APIToken) != "" {
		effToken = strings.TrimSpace(*req.APIToken)
	}
	effZone := savedZoneID
	if req.ClearToken {
		effZone = ""
	} else if req.DefaultZoneID != nil {
		effZone = strings.TrimSpace(*req.DefaultZoneID)
	}

	if effToken != "" {
		if err := cfclient.ValidateToken(effToken); err != nil {
			writeCFError(w, err)
			return
		}
	}

	// dryRun=true：仅做只读多维体检，绝不写库。
	if req.DryRun {
		if effToken == "" {
			writeJSON(w, http.StatusOK, map[string]any{
				"dryRun": true,
				"status": cfclient.UnconfiguredStatus(),
			})
			return
		}
		client, err := s.newCFClient(effToken)
		if err != nil {
			writeCFError(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		status := client.CheckPermissions(ctx, effZone)
		writeJSON(w, http.StatusOK, map[string]any{
			"dryRun": true,
			"status": status,
		})
		return
	}

	user := userFrom(r.Context())
	if req.ClearToken {
		if err := s.st.ClearCFConfig(r.Context()); err != nil {
			writeStoreError(w, err)
			return
		}
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindSession,
			Action: "cf_config_update", Target: "cloudflare",
			Detail: "clear_token=true", IP: s.clientIP(r),
		})
		writeJSON(w, http.StatusOK, cfclient.UnconfiguredStatus())
		return
	}

	if req.APIToken != nil && strings.TrimSpace(*req.APIToken) != "" {
		if err := s.st.SetCFToken(r.Context(), effToken); err != nil {
			writeStoreError(w, err)
			return
		}
	}
	if req.DefaultZoneID != nil {
		if effZone == "" {
			if err := s.st.DeleteSetting(r.Context(), store.SettingCFDefaultZoneID); err != nil {
				writeStoreError(w, err)
				return
			}
		} else {
			if err := s.st.SetSetting(r.Context(), store.SettingCFDefaultZoneID, effZone); err != nil {
				writeStoreError(w, err)
				return
			}
		}
	}

	var status cfclient.Status
	if effToken == "" {
		status = cfclient.UnconfiguredStatus()
	} else {
		client, err := s.newCFClient(effToken)
		if err != nil {
			writeCFError(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		status = client.CheckPermissions(ctx, effZone)
		if err := s.st.SetSettingJSON(r.Context(), store.SettingCFPermSnapshot, status); err != nil {
			writeStoreError(w, err)
			return
		}
	}

	// 审计日志严禁写入明文 Token，仅记录脱敏 hint 与默认 Zone 变化。
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "cf_config_update", Target: "cloudflare",
		Detail: fmt.Sprintf("tokenHint=%s defaultZoneId=%s missing=%d", status.TokenHint, status.DefaultZoneID, len(status.Missing)),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, status)
}

type cfCheckRequest struct {
	APIToken      string `json:"apiToken"`
	DefaultZoneID string `json:"defaultZoneId"`
}

// POST /api/cloudflare/check
func (s *Server) handleCFCheck(w http.ResponseWriter, r *http.Request) {
	var req cfCheckRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}

	draftToken := strings.TrimSpace(req.APIToken)
	isDraft := draftToken != ""
	token := draftToken
	if !isDraft {
		var err error
		token, err = s.st.GetCFToken(r.Context())
		if err != nil {
			writeStoreError(w, err)
			return
		}
		if strings.TrimSpace(token) == "" {
			writeJSON(w, http.StatusOK, cfclient.UnconfiguredStatus())
			return
		}
	}

	zoneID := strings.TrimSpace(req.DefaultZoneID)
	if zoneID == "" {
		savedZone, _, _ := s.st.GetSetting(r.Context(), store.SettingCFDefaultZoneID)
		zoneID = strings.TrimSpace(savedZone)
	}

	client, err := s.newCFClient(token)
	if err != nil {
		writeCFError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	status := client.CheckPermissions(ctx, zoneID)

	if !isDraft {
		_ = s.st.SetSettingJSON(r.Context(), store.SettingCFPermSnapshot, status)
	}
	writeJSON(w, http.StatusOK, status)
}

// GET /api/cloudflare/zones
func (s *Server) handleCFListZones(w http.ResponseWriter, r *http.Request) {
	client, _, err := s.savedCFClient(r.Context())
	if err != nil {
		writeCFError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	zones, err := client.ListZones(ctx)
	if err != nil {
		writeCFError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": zones})
}

// GET /api/cloudflare/zones/{zoneId}/records
func (s *Server) handleCFListRecords(w http.ResponseWriter, r *http.Request) {
	client, _, err := s.savedCFClient(r.Context())
	if err != nil {
		writeCFError(w, err)
		return
	}
	zoneID := strings.TrimSpace(r.PathValue("zoneId"))
	q := r.URL.Query()
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	records, err := client.ListDNSRecords(ctx, zoneID, q.Get("type"), q.Get("name"))
	if err != nil {
		writeCFError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": records})
}

// POST /api/cloudflare/zones/{zoneId}/records
func (s *Server) handleCFCreateRecord(w http.ResponseWriter, r *http.Request) {
	client, _, err := s.savedCFClient(r.Context())
	if err != nil {
		writeCFError(w, err)
		return
	}
	var req cfclient.DNSRecordInput
	if !decodeJSON(w, r, &req) {
		return
	}
	zoneID := strings.TrimSpace(r.PathValue("zoneId"))
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	rec, err := client.CreateDNSRecord(ctx, zoneID, req)
	if err != nil {
		writeCFError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "cf_dns_create", Target: rec.Name,
		Detail: fmt.Sprintf("zone=%s type=%s content=%s proxied=%v", zoneID, rec.Type, rec.Content, rec.Proxied),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusCreated, map[string]any{"item": rec})
}

// PUT /api/cloudflare/zones/{zoneId}/records/{recordId}
func (s *Server) handleCFUpdateRecord(w http.ResponseWriter, r *http.Request) {
	client, _, err := s.savedCFClient(r.Context())
	if err != nil {
		writeCFError(w, err)
		return
	}
	var req cfclient.DNSRecordInput
	if !decodeJSON(w, r, &req) {
		return
	}
	zoneID := strings.TrimSpace(r.PathValue("zoneId"))
	recordID := strings.TrimSpace(r.PathValue("recordId"))
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	rec, err := client.UpdateDNSRecord(ctx, zoneID, recordID, req)
	if err != nil {
		writeCFError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "cf_dns_update", Target: rec.Name,
		Detail: fmt.Sprintf("zone=%s record=%s type=%s content=%s proxied=%v", zoneID, recordID, rec.Type, rec.Content, rec.Proxied),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"item": rec})
}

// DELETE /api/cloudflare/zones/{zoneId}/records/{recordId}
func (s *Server) handleCFDeleteRecord(w http.ResponseWriter, r *http.Request) {
	client, _, err := s.savedCFClient(r.Context())
	if err != nil {
		writeCFError(w, err)
		return
	}
	zoneID := strings.TrimSpace(r.PathValue("zoneId"))
	recordID := strings.TrimSpace(r.PathValue("recordId"))
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	if err := client.DeleteDNSRecord(ctx, zoneID, recordID); err != nil {
		writeCFError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "cf_dns_delete", Target: recordID,
		Detail: fmt.Sprintf("zone=%s", zoneID),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// POST /api/cloudflare/dns/sync
func (s *Server) handleCFDNSSync(w http.ResponseWriter, r *http.Request) {
	client, defaultZoneID, err := s.savedCFClient(r.Context())
	if err != nil {
		writeCFError(w, err)
		return
	}
	var req cfclient.SyncDNSRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.ZoneID) == "" && defaultZoneID != "" {
		// 优先按最长后缀自动匹配所有 Zone；仅在请求显式指定 zoneId 时锁定之。
		// 这里不强行覆盖 req.ZoneID，保证跨 Zone 域名同步按最长后缀匹配。
		_ = defaultZoneID
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	res, err := client.SyncDNSRecord(ctx, req)
	if err != nil {
		writeCFError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "cf_dns_sync", Target: res.Record.Name,
		Detail: fmt.Sprintf("action=%s zone=%s type=%s ip=%s", res.Action, res.ZoneID, res.Record.Type, res.Record.Content),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"action": res.Action,
		"zoneId": res.ZoneID,
		"record": res.Record,
	})
}
