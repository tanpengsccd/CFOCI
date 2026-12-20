// Package apiv1 实现面向自动化脚本、第三方集成与 uTools 桌面插件的 REST API v1（/api/v1/*）与 OpenAPI 3.1 规范。
package apiv1

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/autosvc"
	"ocicore/internal/billingsvc"
	"ocicore/internal/cfclient"
	"ocicore/internal/i18n"
	"ocicore/internal/instancesvc"
	"ocicore/internal/nlbsvc"
	"ocicore/internal/notify"
	"ocicore/internal/ociclient"
	"ocicore/internal/ociconn"
	"ocicore/internal/permsvc"
	"ocicore/internal/store"
)

const (
	// HeaderTokenScope 暴露当前令牌作用域（read / full），便于 uTools 等客户端动态调整 UI 能力。
	HeaderTokenScope = "X-CFOCI-Token-Scope"
	maxV1BodyBytes   = 256 << 10
)

// Hooks 注入来自上层 httpapi.Server 的组合业务能力，避免重复实现并复用测试桩。
type Hooks struct {
	OCIForAccount       func(ctx context.Context, acc *store.Account) (*ociclient.Client, error)
	CheckAccount        func(ctx context.Context, acc *store.Account) (any, error)
	CheckPermissions    func(ctx context.Context, acc *store.Account) (*permsvc.Report, error)
	QuotaForAccount     func(ctx context.Context, acc *store.Account, refresh bool) any
	TrafficForInstance  func(ctx context.Context, inst *store.Instance) (map[string]any, error)
	CheckCFToken        func(ctx context.Context) (cfclient.Status, error)
	SyncCFDNS           func(ctx context.Context, req cfclient.SyncDNSRequest) (*cfclient.SyncDNSResult, error)
	ToggleNLB500M       func(ctx context.Context, acc *store.Account, inst *store.Instance, enable bool, sshPort int, allowPaid bool) (any, error)
	RefreshInstanceNet  func(ctx context.Context, instanceID, accountID string)
}

// Deps 构造 REST API v1 处理器所需依赖。
type Deps struct {
	Store             *store.Store
	Conns             *ociconn.Factory
	Instances         *instancesvc.Service
	Billing           *billingsvc.Service
	Auto              *autosvc.Service
	Notifier          *notify.Dispatcher
	Version           func() string
	TrustProxyHeaders bool
	ClientIP          func(*http.Request) string
	Hooks             Hooks
}

// Server 提供 /api/v1/* 全部端点与 OpenAPI 3.1 规范。
type Server struct {
	st         *store.Store
	conns      *ociconn.Factory
	instances  *instancesvc.Service
	billing    *billingsvc.Service
	auto       *autosvc.Service
	notifier   *notify.Dispatcher
	versionFn  func() string
	trustProxy bool
	clientIPFn func(*http.Request) string
	hooks      Hooks
}

// New 构造 REST API v1 处理器。
func New(deps Deps) *Server {
	return &Server{
		st:         deps.Store,
		conns:      deps.Conns,
		instances:  deps.Instances,
		billing:    deps.Billing,
		auto:       deps.Auto,
		notifier:   deps.Notifier,
		versionFn:  deps.Version,
		trustProxy: deps.TrustProxyHeaders,
		clientIPFn: deps.ClientIP,
		hooks:      deps.Hooks,
	}
}

// RegisterRoutes 将全部 /api/v1/* 端点与 CORS 预检、凭据硬隔离注册到独立子路由并挂到主 mux。
func (s *Server) RegisterRoutes(parent *http.ServeMux) {
	mux := http.NewServeMux()

	// 公开：OpenAPI 3.1 实时规范
	mux.HandleFunc("GET /api/v1/openapi.json", s.handleOpenAPI)

	// 元信息与总览
	mux.HandleFunc("GET /api/v1/me", s.requireRead(s.handleMe))
	mux.HandleFunc("GET /api/v1/overview", s.requireRead(s.handleOverview))

	// 账号与权限
	mux.HandleFunc("GET /api/v1/accounts", s.requireRead(s.handleListAccounts))
	mux.HandleFunc("GET /api/v1/accounts/{id}", s.requireRead(s.handleGetAccount))
	mux.HandleFunc("POST /api/v1/accounts/{id}/check", s.requireFull(s.handleCheckAccount))
	mux.HandleFunc("GET /api/v1/accounts/{id}/permissions", s.requireRead(s.handleGetAccountPermissions))
	mux.HandleFunc("GET /api/v1/accounts/{id}/quota", s.requireRead(s.handleGetAccountQuota))

	// 实例生命周期
	mux.HandleFunc("GET /api/v1/instances", s.requireRead(s.handleListInstances))
	mux.HandleFunc("GET /api/v1/instances/{id}", s.requireRead(s.handleGetInstance))
	mux.HandleFunc("POST /api/v1/instances/sync", s.requireFull(s.handleSyncInstances))
	mux.HandleFunc("POST /api/v1/instances/{id}/action", s.requireFull(s.handleInstanceAction))
	mux.HandleFunc("POST /api/v1/instances/{id}/change-ip", s.requireFull(s.handleChangeInstanceIP))
	mux.HandleFunc("POST /api/v1/instances/{id}/nlb-500m", s.requireFull(s.handleNLB500M))
	mux.HandleFunc("DELETE /api/v1/instances/{id}", s.requireFull(s.handleTerminateInstance))

	// 网络与 Cloudflare
	mux.HandleFunc("GET /api/v1/network/vcns", s.requireRead(s.handleListVcns))
	mux.HandleFunc("GET /api/v1/network/public-ips", s.requireRead(s.handleListPublicIPs))
	mux.HandleFunc("GET /api/v1/network/security-lists", s.requireRead(s.handleListSecurityLists))
	mux.HandleFunc("PUT /api/v1/network/security-lists/{id}", s.requireFull(s.handleUpdateSecurityList))
	mux.HandleFunc("GET /api/v1/cloudflare/token-check", s.requireRead(s.handleCFTokenCheck))
	mux.HandleFunc("POST /api/v1/cloudflare/dns/sync", s.requireFull(s.handleCFDNSSync))

	// 自动化任务与后台作业
	mux.HandleFunc("GET /api/v1/hunt", s.requireRead(s.handleListHunt))
	mux.HandleFunc("POST /api/v1/hunt", s.requireFull(s.handleCreateHunt))
	mux.HandleFunc("POST /api/v1/hunt/{id}/{action}", s.requireFull(s.handleToggleHunt))
	mux.HandleFunc("GET /api/v1/ip-tasks", s.requireRead(s.handleListIPTasks))
	mux.HandleFunc("POST /api/v1/ip-tasks", s.requireFull(s.handleCreateIPTask))
	mux.HandleFunc("POST /api/v1/ip-tasks/{id}/{action}", s.requireFull(s.handleToggleIPTask))
	mux.HandleFunc("GET /api/v1/capacity", s.requireRead(s.handleListCapacity))
	mux.HandleFunc("POST /api/v1/capacity", s.requireFull(s.handleCreateCapacity))
	mux.HandleFunc("GET /api/v1/jobs", s.requireRead(s.handleListJobs))

	// 流量、账单、审计与通知测试
	mux.HandleFunc("GET /api/v1/instances/{id}/traffic", s.requireRead(s.handleInstanceTraffic))
	mux.HandleFunc("GET /api/v1/billing", s.requireRead(s.handleBilling))
	mux.HandleFunc("GET /api/v1/audit-logs", s.requireRead(s.handleAuditLogs))
	mux.HandleFunc("POST /api/v1/notifications/test", s.requireFull(s.handleTestNotification))

	parent.Handle("/api/v1/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.setCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if auth.IsCredentialModificationPath(r.URL.Path) {
			s.handleCredentialForbidden(w, r)
			return
		}
		mux.ServeHTTP(w, r)
	}))
}

type principalCtxKey struct{}

func principalFrom(ctx context.Context) *auth.TokenPrincipal {
	v, _ := ctx.Value(principalCtxKey{}).(*auth.TokenPrincipal)
	return v
}

func (s *Server) version() string {
	if s.versionFn != nil {
		if v := strings.TrimSpace(s.versionFn()); v != "" {
			return v
		}
	}
	return "dev"
}

func (s *Server) clientIP(r *http.Request) string {
	if s.clientIPFn != nil {
		return s.clientIPFn(r)
	}
	host := r.RemoteAddr
	if idx := strings.LastIndex(host, ":"); idx > 0 {
		host = host[:idx]
	}
	return strings.Trim(host, "[]")
}

func (s *Server) setCORS(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
	reqHdr := r.Header.Get("Access-Control-Request-Headers")
	if reqHdr == "" {
		reqHdr = "Authorization, X-API-Key, Content-Type, Accept, If-None-Match, X-Request-Id"
	}
	h.Set("Access-Control-Allow-Headers", reqHdr)
	h.Set("Access-Control-Expose-Headers", "X-CFOCI-Token-Scope, ETag, X-Request-Id")
	h.Set("Access-Control-Max-Age", "86400")
}

func (s *Server) withCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.setCORS(w, r)
		next(w, r)
	}
}

func (s *Server) handleOptions(w http.ResponseWriter, r *http.Request) {
	s.setCORS(w, r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) authenticate(w http.ResponseWriter, r *http.Request, requireFull bool) (*auth.TokenPrincipal, bool) {
	s.setCORS(w, r)

	raw, ok := auth.ExtractRawAPIToken(r)
	if !ok {
		writeV1Error(w, http.StatusUnauthorized, "unauthorized", "缺少访问令牌（请通过 Authorization: Bearer 或 X-API-Key 传入）")
		return nil, false
	}

	p, err := auth.AuthenticateAPIToken(r.Context(), s.st, raw, s.clientIP(r))
	if err != nil {
		if errors.Is(err, auth.ErrInvalidTokenType) {
			writeV1Error(w, http.StatusUnauthorized, "invalid_token_type", "Refresh Token 不可直接作为 Bearer 访问令牌使用")
			return nil, false
		}
		writeV1Error(w, http.StatusUnauthorized, "invalid_token", "访问令牌无效、已过期或已吊销")
		return nil, false
	}

	w.Header().Set(HeaderTokenScope, p.Scope)

	if auth.IsCredentialModificationPath(r.URL.Path) {
		writeV1Error(w, http.StatusForbidden, "credential_modification_forbidden", "API/OAuth 令牌禁止修改管理员凭据、管理令牌或执行系统恢复")
		return nil, false
	}
	if requireFull && !p.HasFullScope() {
		writeV1Error(w, http.StatusForbidden, "insufficient_scope", "当前令牌为只读作用域（read），执行写操作需要 full 权限")
		return nil, false
	}
	return p, true
}

func (s *Server) requireRead(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, ok := s.authenticate(w, r, false)
		if !ok {
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), principalCtxKey{}, p)))
	}
}

func (s *Server) requireFull(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, ok := s.authenticate(w, r, true)
		if !ok {
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), principalCtxKey{}, p)))
	}
}

func (s *Server) handleCredentialForbidden(w http.ResponseWriter, r *http.Request) {
	if raw, ok := auth.ExtractRawAPIToken(r); ok {
		if p, err := auth.AuthenticateAPIToken(r.Context(), s.st, raw, s.clientIP(r)); err == nil && p != nil {
			w.Header().Set(HeaderTokenScope, p.Scope)
		}
	}
	writeV1Error(w, http.StatusForbidden, "credential_modification_forbidden", "API/OAuth 令牌禁止修改管理员凭据、管理令牌或执行系统恢复")
}

// ---- 响应封装与弱 ETag 支持 ----

func writeV1OK(w http.ResponseWriter, status int, data any) {
	payload := map[string]any{"ok": true, "data": data}
	raw, err := json.Marshal(payload)
	if err != nil {
		writeV1Error(w, http.StatusInternalServerError, "internal", "序列化响应失败")
		return
	}
	raw = i18n.RenderJSON(i18n.Default, raw)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(raw, '\n'))
}

func writeV1OKWithETag(w http.ResponseWriter, r *http.Request, data any) {
	payload := map[string]any{"ok": true, "data": data}
	raw, err := json.Marshal(payload)
	if err != nil {
		writeV1Error(w, http.StatusInternalServerError, "internal", "序列化响应失败")
		return
	}
	raw = i18n.RenderJSON(i18n.Default, raw)
	sum := sha256.Sum256(raw)
	etag := `W/"` + hex.EncodeToString(sum[:8]) + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "no-cache")

	if matchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(append(raw, '\n'))
}

func matchesIfNoneMatch(headerVal, etag string) bool {
	headerVal = strings.TrimSpace(headerVal)
	if headerVal == "" {
		return false
	}
	if headerVal == "*" {
		return true
	}
	target := stripWeakPrefix(etag)
	for _, part := range strings.Split(headerVal, ",") {
		cand := stripWeakPrefix(strings.TrimSpace(part))
		if cand != "" && cand == target {
			return true
		}
	}
	return false
}

func stripWeakPrefix(tag string) string {
	tag = strings.TrimSpace(tag)
	if strings.HasPrefix(tag, "W/") || strings.HasPrefix(tag, "w/") {
		return strings.TrimSpace(tag[2:])
	}
	return tag
}

func writeV1Error(w http.ResponseWriter, status int, code, msg string) {
	rendered := i18n.Render(i18n.Default, msg)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":    false,
		"code":  code,
		"error": rendered,
	})
}

func decodeV1JSON(w http.ResponseWriter, r *http.Request, dst any, optional bool) bool {
	if r.Body == nil || r.Body == http.NoBody {
		if optional {
			return true
		}
		writeV1Error(w, http.StatusBadRequest, "empty_body", "请求体不能为空")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxV1BodyBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		if optional && errors.Is(err, io.EOF) {
			return true
		}
		writeV1Error(w, http.StatusBadRequest, "bad_request", "请求体 JSON 格式无效: "+err.Error())
		return false
	}
	return true
}

func (s *Server) auditV1(r *http.Request, p *auth.TokenPrincipal, action, accountID, target, detail, result string) {
	if result == "" {
		result = store.ResultOK
	}
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    p.UserID,
		ActorKind: p.ActorKind(),
		TokenID:   p.TokenID,
		Action:    action,
		AccountID: accountID,
		Target:    target,
		Detail:    detail,
		IP:        s.clientIP(r),
		Result:    result,
	})
}

func (s *Server) ociClientFor(ctx context.Context, acc *store.Account) (*ociclient.Client, error) {
	if s.hooks.OCIForAccount != nil {
		return s.hooks.OCIForAccount(ctx, acc)
	}
	return s.conns.For(ctx, acc)
}

func (s *Server) ensureAccountAllowed(w http.ResponseWriter, p *auth.TokenPrincipal, accountID string) bool {
	if !p.AllowsAccount(accountID) {
		writeV1Error(w, http.StatusForbidden, "account_not_allowed", "当前令牌无权访问指定账号")
		return false
	}
	return true
}

func (s *Server) writeStoreErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound),
		errors.Is(err, store.ErrHuntNotFound),
		errors.Is(err, store.ErrAutomationNotFound),
		errors.Is(err, store.ErrJobNotFound),
		errors.Is(err, store.ErrCapacityWatchNotFound):
		writeV1Error(w, http.StatusNotFound, "not_found", "资源不存在")
	case errors.Is(err, store.ErrConflict):
		writeV1Error(w, http.StatusConflict, "conflict", err.Error())
	default:
		writeV1Error(w, http.StatusInternalServerError, "internal", err.Error())
	}
}

// 避免未使用的包导入告警（nlbsvc 在 handlers.go 中使用）。
var _ = nlbsvc.ErrFreeQuotaExceeded
var _ = time.Second
