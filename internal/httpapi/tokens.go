package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"ocicore/internal/apiv1"
	"ocicore/internal/auth"
	"ocicore/internal/cfclient"
	"ocicore/internal/i18n"
	"ocicore/internal/mcpserver"
	"ocicore/internal/nlbsvc"
	"ocicore/internal/oauth21"
	"ocicore/internal/ociclient"
	"ocicore/internal/permsvc"
	"ocicore/internal/store"
)

// apiTokenDTO 是 Web 后台管理接口返回的 API / OAuth 令牌脱敏视图。
type apiTokenDTO struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	TokenPrefix string     `json:"tokenPrefix"`
	Kind        string     `json:"kind"`
	Scope       string     `json:"scope"`
	AccountIDs  []string   `json:"accountIds"`
	ClientID    string     `json:"clientId"`
	ExpiresAt   *time.Time `json:"expiresAt,omitempty"`
	RevokedAt   *time.Time `json:"revokedAt,omitempty"`
	LastUsedAt  *time.Time `json:"lastUsedAt,omitempty"`
	LastUsedIP  string     `json:"lastUsedIp"`
	CreatedBy   string     `json:"createdBy"`
	CreatedAt   time.Time  `json:"createdAt"`
	Active      bool       `json:"active"`
}

func toAPITokenDTO(t store.APIToken) apiTokenDTO {
	ids := t.AccountIDs
	if ids == nil {
		ids = []string{}
	}
	return apiTokenDTO{
		ID:          t.ID,
		Name:        t.Name,
		TokenPrefix: t.TokenPrefix,
		Kind:        t.Kind,
		Scope:       t.Scope,
		AccountIDs:  ids,
		ClientID:    t.ClientID,
		ExpiresAt:   t.ExpiresAt,
		RevokedAt:   t.RevokedAt,
		LastUsedAt:  t.LastUsedAt,
		LastUsedIP:  t.LastUsedIP,
		CreatedBy:   t.CreatedBy,
		CreatedAt:   t.CreatedAt,
		Active:      t.Active,
	}
}

// GET /api/tokens（需登录）
func (s *Server) handleListAPITokens(w http.ResponseWriter, r *http.Request) {
	items, err := s.st.ListAPITokens(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	out := make([]apiTokenDTO, 0, len(items))
	for _, item := range items {
		out = append(out, toAPITokenDTO(item))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

type createAPITokenRequest struct {
	Name               string   `json:"name"`
	Scope              string   `json:"scope"`
	AccountIDs         []string `json:"accountIds"`
	ExpiresInDays      *int     `json:"expiresInDays"`
	AdminPassword      string   `json:"admin_password"`
	AdminPasswordCamel string   `json:"adminPassword"`
}

func (r createAPITokenRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// POST /api/tokens（需登录 + Tier 2 VerifyAdminPassword）
func (s *Server) handleCreateAPIToken(w http.ResponseWriter, r *http.Request) {
	var req createAPITokenRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" || len([]rune(name)) > 80 {
		writeError(w, http.StatusBadRequest, "invalid_input", "令牌名称不能为空且不超过 80 个字符")
		return
	}
	scope := strings.TrimSpace(req.Scope)
	if scope == "" {
		scope = store.TokenScopeRead
	}
	if !store.ValidTokenScope(scope) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_scope", "scope 仅支持 read 或 full")
		return
	}

	var expiresAt *time.Time
	if req.ExpiresInDays != nil {
		days := *req.ExpiresInDays
		if days < 0 || days > 3650 {
			writeError(w, http.StatusUnprocessableEntity, "invalid_expiry", "expiresInDays 必须在 0–3650 之间（0 表示永不过期）")
			return
		}
		if days > 0 {
			t := time.Now().Add(time.Duration(days) * 24 * time.Hour)
			expiresAt = &t
		}
	}

	rawToken, prefix, hash, err := auth.GenerateStaticToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", i18n.M("api.internal"))
		return
	}

	user := userFrom(r.Context())
	created, err := s.st.CreateAPIToken(r.Context(), store.NewAPIToken{
		Name:        name,
		TokenPrefix: prefix,
		TokenHash:   hash,
		Kind:        store.TokenKindStatic,
		Scope:       scope,
		AccountIDs:  req.AccountIDs,
		ExpiresAt:   expiresAt,
		CreatedBy:   user.ID,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		TokenID:   created.ID,
		Action:    "api_token_create",
		Target:    created.Name,
		Detail:    fmt.Sprintf("scope=%s accounts=%d", created.Scope, len(created.AccountIDs)),
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	})

	writeJSON(w, http.StatusCreated, map[string]any{
		"item":  toAPITokenDTO(*created),
		"token": rawToken,
	})
}

type deleteAPITokenRequest struct {
	AdminPassword      string `json:"admin_password"`
	AdminPasswordCamel string `json:"adminPassword"`
}

func (r deleteAPITokenRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// DELETE /api/tokens/{id}（需登录 + Tier 2 VerifyAdminPassword）
func (s *Server) handleRevokeAPIToken(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "缺少令牌 ID")
		return
	}
	var req deleteAPITokenRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	revoked, err := s.st.RevokeAPIToken(r.Context(), id)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		TokenID:   revoked.ID,
		Action:    "api_token_revoke",
		Target:    revoked.Name,
		Detail:    "kind=" + revoked.Kind,
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// GET /api/api-mcp/info（需登录）
func (s *Server) handleAPIMCPInfo(w http.ResponseWriter, r *http.Request) {
	origin := oauth21.CanonicalOrigin(r, s.cfg.TrustProxyHeaders)
	rawTools := mcpserver.Tools()
	rawResources := mcpserver.Resources()
	rawPrompts := mcpserver.Prompts()

	tools := make([]map[string]string, 0, len(rawTools))
	for _, t := range rawTools {
		tools = append(tools, map[string]string{
			"name":        t.Name,
			"scope":       t.Scope,
			"description": t.Description,
		})
	}
	resources := make([]map[string]string, 0, len(rawResources))
	for _, res := range rawResources {
		resources = append(resources, map[string]string{
			"uri":         res.URI,
			"name":        res.Name,
			"description": res.Description,
		})
	}
	prompts := make([]map[string]string, 0, len(rawPrompts))
	for _, pr := range rawPrompts {
		prompts = append(prompts, map[string]string{
			"name":        pr.Name,
			"description": pr.Description,
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"version":                   Version,
		"mcpEndpoint":               origin + "/mcp",
		"openapiUrl":                origin + "/api/v1/openapi.json",
		"oauthProtectedResourceUrl": origin + "/.well-known/oauth-protected-resource",
		"oauthAuthServerUrl":        origin + "/.well-known/oauth-authorization-server",
		"toolCount":                 len(tools),
		"resourceCount":             len(resources),
		"promptCount":               len(prompts),
		"tools":                     tools,
		"resources":                 resources,
		"prompts":                   prompts,
	})
}

// withTokenCredentialIsolation 在进入具体路由之前拦截任何携带 API/OAuth 令牌访问敏感凭据/管理路径的请求，
// 即使令牌具备 full 作用域也强制返回 403 credential_modification_forbidden。
func (s *Server) withTokenCredentialIsolation(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth.IsCredentialModificationPath(r.URL.Path) {
			if raw, ok := auth.ExtractRawAPIToken(r); ok {
				if p, err := auth.AuthenticateAPIToken(r.Context(), s.st, raw, s.clientIP(r)); err == nil && p != nil {
					w.Header().Set(apiv1.HeaderTokenScope, p.Scope)
				}
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":    false,
					"code":  "credential_modification_forbidden",
					"error": "API/OAuth 令牌禁止修改管理员凭据、管理令牌或执行系统恢复",
				})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// buildAPIHooks 为 apiv1 与 mcpserver 提供复用 Server 现有业务逻辑与测试桩的统一钩子。
func (s *Server) buildAPIHooks() apiv1.Hooks {
	return apiv1.Hooks{
		OCIForAccount: func(ctx context.Context, acc *store.Account) (*ociclient.Client, error) {
			return s.ociClientForAccount(ctx, acc)
		},
		CheckAccount: func(ctx context.Context, acc *store.Account) (any, error) {
			res := s.checkAccount(ctx, acc)
			if res == nil {
				return nil, errors.New("账号体检未返回结果")
			}
			return res, nil
		},
		CheckPermissions: func(ctx context.Context, acc *store.Account) (*permsvc.Report, error) {
			return s.checkPermissions(ctx, acc)
		},
		QuotaForAccount: func(ctx context.Context, acc *store.Account, refresh bool) any {
			return s.accountQuota(ctx, acc, refresh)
		},
		TrafficForInstance: func(ctx context.Context, inst *store.Instance) (map[string]any, error) {
			return s.queryInstanceMonthlyTraffic(ctx, inst)
		},
		CheckCFToken: func(ctx context.Context) (cfclient.Status, error) {
			client, defaultZoneID, err := s.savedCFClient(ctx)
			if err != nil {
				return cfclient.Status{}, err
			}
			st := client.CheckPermissions(ctx, defaultZoneID)
			_ = s.st.SetSettingJSON(ctx, store.SettingCFPermSnapshot, st)
			return st, nil
		},
		SyncCFDNS: func(ctx context.Context, req cfclient.SyncDNSRequest) (*cfclient.SyncDNSResult, error) {
			client, defaultZoneID, err := s.savedCFClient(ctx)
			if err != nil {
				return nil, err
			}
			if strings.TrimSpace(req.ZoneID) == "" {
				req.ZoneID = defaultZoneID
			}
			return client.SyncDNSRecord(ctx, req)
		},
		ToggleNLB500M: func(ctx context.Context, acc *store.Account, inst *store.Instance, enable bool, sshPort int, allowPaid bool) (any, error) {
			client, err := s.ociClientForAccount(ctx, acc)
			if err != nil {
				return nil, err
			}
			compartment := orText(inst.CompartmentID, orText(acc.CompartmentOCID, acc.TenancyOCID))
			st, err := nlbsvc.Inspect(ctx, client, compartment, inst.Region, inst.ID)
			if err != nil {
				return nil, err
			}
			if enable {
				if err := nlbsvc.CheckQuotaForEnable(st, allowPaid); err != nil {
					return nil, err
				}
				return nlbsvc.Enable(ctx, client, nlbsvc.EnableOptions{
					CompartmentID:     compartment,
					Region:            inst.Region,
					InstanceID:        inst.ID,
					SSHPort:           sshPort,
					AllowPaidFallback: allowPaid,
					PollInterval:      s.nlbPollInterval,
				}, nil)
			}
			if !st.Enabled || st.ActiveNLB == nil {
				return map[string]any{"disabled": true, "alreadyDisabled": true}, nil
			}
			return nlbsvc.Disable(ctx, client, inst.Region, st.ActiveNLB.ID, s.nlbPollInterval, nil)
		},
		RefreshInstanceNet: func(ctx context.Context, instanceID, accountID string) {
			s.refreshInstanceAfterIPMutation(ctx, instanceID, accountID)
		},
	}
}

func (s *Server) queryInstanceMonthlyTraffic(ctx context.Context, inst *store.Instance) (map[string]any, error) {
	acc, err := s.st.GetAccount(ctx, inst.AccountID)
	if err != nil {
		return nil, err
	}
	client, err := s.ociClientForAccount(ctx, acc)
	if err != nil {
		return nil, err
	}
	qCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	compartment := orText(inst.CompartmentID, orText(acc.CompartmentOCID, acc.TenancyOCID))
	atts, err := client.ListVnicAttachments(qCtx, inst.Region, compartment, inst.ID)
	if err != nil {
		return nil, err
	}
	vnics := make([]string, 0, len(atts))
	for _, att := range atts {
		if att.VnicID != "" && att.LifecycleState != "ATTACHING" {
			vnics = append(vnics, att.VnicID)
		}
	}

	now := time.Now().UTC()
	start := ociclient.AlignMonth(now)

	type job struct {
		metric string
		vnic   string
	}
	jobs := make([]job, 0, len(vnics)*2)
	for _, v := range vnics {
		jobs = append(jobs,
			job{ociclient.MetricVnicToNetworkBytes, v},
			job{ociclient.MetricVnicFromNetworkBytes, v})
	}

	var (
		mu     sync.Mutex
		wg     sync.WaitGroup
		points = make(map[string][]ociclient.Datapoint)
		failed int
		firstE error
	)
	for _, j := range jobs {
		wg.Add(1)
		go func(j job) {
			defer wg.Done()
			series, err := client.SummarizeMetrics(qCtx, ociclient.MetricQuery{
				CompartmentID: compartment,
				Region:        inst.Region,
				Namespace:     ociclient.NamespaceVCN,
				Query:         ociclient.VnicMetricQuery(j.metric, j.vnic, "1h"),
				StartTime:     start,
				EndTime:       now,
				Resolution:    "1h",
			})
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed++
				if firstE == nil {
					firstE = err
				}
				return
			}
			for _, sr := range series {
				points[j.metric] = append(points[j.metric], sr.AggregatedDatapoints...)
			}
		}(j)
	}
	wg.Wait()

	if len(jobs) > 0 && failed == len(jobs) && firstE != nil {
		return nil, firstE
	}
	series, outBytes, inBytes, out24h, in24h := foldTraffic(
		points[ociclient.MetricVnicToNetworkBytes],
		points[ociclient.MetricVnicFromNetworkBytes],
		start, now)

	return map[string]any{
		"instanceId":      inst.ID,
		"month":           start.Format("2006-01"),
		"start":           start,
		"end":             now,
		"vnics":           len(vnics),
		"outBytes":        outBytes,
		"inBytes":         inBytes,
		"last24hOutBytes": out24h,
		"last24hInBytes":  in24h,
		"series":          series,
	}, nil
}
