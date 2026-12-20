package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"

	"ocicore/internal/apiv1"
	"ocicore/internal/auth"
	"ocicore/internal/autosvc"
	"ocicore/internal/billingsvc"
	"ocicore/internal/i18n"
	"ocicore/internal/instancesvc"
	"ocicore/internal/notify"
	"ocicore/internal/oauth21"
	"ocicore/internal/ociclient"
	"ocicore/internal/ociconn"
	"ocicore/internal/store"
)

const (
	defaultProtocolVersion = "2025-03-26"
	maxMCPBodyBytes        = 2 << 20

	rpcCodeParseError     = -32700
	rpcCodeInvalidRequest = -32600
	rpcCodeMethodNotFound = -32601
	rpcCodeInvalidParams  = -32602
	rpcCodeInternalError  = -32603
	rpcCodeForbidden      = -32003
)

var supportedProtocolVersions = []string{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}

// Deps 构造 Streamable HTTP /mcp 服务所需依赖。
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
	Hooks             apiv1.Hooks
}

// Server 提供无状态 Streamable HTTP /mcp 端点。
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
	hooks      apiv1.Hooks
	toolIndex  map[string]ToolDef
}

// New 构造 MCP 服务器。
func New(deps Deps) *Server {
	tools := Tools()
	idx := make(map[string]ToolDef, len(tools))
	for _, t := range tools {
		idx[t.Name] = t
	}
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
		toolIndex:  idx,
	}
}

// RegisterRoutes 注册 /mcp 与 /api/mcp 兼容路由。
func (s *Server) RegisterRoutes(mux *http.ServeMux) {
	for _, p := range []string{"/mcp", "/api/mcp"} {
		mux.HandleFunc("POST "+p, s.handleMCPPost)
		mux.HandleFunc("GET "+p, s.handleMCPGet)
		mux.HandleFunc("OPTIONS "+p, s.handleMCPOptions)
	}
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *rpcError) Error() string { return e.Message }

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

func setMCPCORS(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
	reqHdr := r.Header.Get("Access-Control-Request-Headers")
	if reqHdr == "" {
		reqHdr = "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, X-API-Key"
	}
	h.Set("Access-Control-Allow-Headers", reqHdr)
	h.Set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, X-CFOCI-Token-Scope, X-Request-Id")
	h.Set("Access-Control-Max-Age", "86400")
}

func (s *Server) handleMCPOptions(w http.ResponseWriter, r *http.Request) {
	setMCPCORS(w, r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMCPGet(w http.ResponseWriter, r *http.Request) {
	setMCPCORS(w, r)
	w.Header().Set("Allow", "POST, OPTIONS")
	w.WriteHeader(http.StatusMethodNotAllowed)
	_, _ = w.Write([]byte("Method Not Allowed: stateless Streamable HTTP MCP requires POST\n"))
}

func (s *Server) handleMCPPost(w http.ResponseWriter, r *http.Request) {
	setMCPCORS(w, r)

	rawToken, hasToken := auth.ExtractRawAPIToken(r)
	if !hasToken {
		w.Header().Set("WWW-Authenticate", oauth21.BuildWwwAuthenticateHeader(r, s.trustProxy, "", ""))
		writeMCPAuthError(w, "unauthorized", "缺少访问令牌，请通过 OAuth 2.1 授权或提供静态 API Token")
		return
	}

	principal, err := auth.AuthenticateAPIToken(r.Context(), s.st, rawToken, s.clientIP(r))
	if err != nil {
		errCode := "invalid_token"
		errDesc := "访问令牌无效、已过期或已吊销"
		if errors.Is(err, auth.ErrInvalidTokenType) {
			errCode = "invalid_token_type"
			errDesc = "Refresh Token 不可直接作为 Bearer 访问令牌使用"
		}
		w.Header().Set("WWW-Authenticate", oauth21.BuildWwwAuthenticateHeader(r, s.trustProxy, errCode, errDesc))
		writeMCPAuthError(w, errCode, errDesc)
		return
	}

	w.Header().Set(apiv1.HeaderTokenScope, principal.Scope)

	r.Body = http.MaxBytesReader(w, r.Body, maxMCPBodyBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		writeRPCJSON(w, http.StatusBadRequest, rpcResponse{
			JSONRPC: "2.0",
			ID:      json.RawMessage("null"),
			Error:   &rpcError{Code: rpcCodeParseError, Message: "读取请求体失败"},
		})
		return
	}
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		writeRPCJSON(w, http.StatusBadRequest, rpcResponse{
			JSONRPC: "2.0",
			ID:      json.RawMessage("null"),
			Error:   &rpcError{Code: rpcCodeParseError, Message: "请求体为空"},
		})
		return
	}

	// 支持 JSON-RPC 2.0 批量请求与单条请求。
	if strings.HasPrefix(trimmed, "[") {
		var batch []rpcRequest
		if err := json.Unmarshal([]byte(trimmed), &batch); err != nil || len(batch) == 0 {
			writeRPCJSON(w, http.StatusBadRequest, rpcResponse{
				JSONRPC: "2.0",
				ID:      json.RawMessage("null"),
				Error:   &rpcError{Code: rpcCodeParseError, Message: "JSON-RPC 批量请求格式无效"},
			})
			return
		}
		responses := make([]rpcResponse, 0, len(batch))
		for _, item := range batch {
			if resp := s.dispatchRPC(r, principal, item); resp != nil {
				responses = append(responses, *resp)
			}
		}
		if len(responses) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		writeRPCJSON(w, http.StatusOK, responses)
		return
	}

	var req rpcRequest
	if err := json.Unmarshal([]byte(trimmed), &req); err != nil {
		writeRPCJSON(w, http.StatusBadRequest, rpcResponse{
			JSONRPC: "2.0",
			ID:      json.RawMessage("null"),
			Error:   &rpcError{Code: rpcCodeParseError, Message: "JSON-RPC 解析失败"},
		})
		return
	}

	resp := s.dispatchRPC(r, principal, req)
	if resp == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeRPCJSON(w, http.StatusOK, resp)
}

func (s *Server) dispatchRPC(r *http.Request, p *auth.TokenPrincipal, req rpcRequest) *rpcResponse {
	if req.JSONRPC != "2.0" || strings.TrimSpace(req.Method) == "" {
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      nonEmptyID(req.ID),
			Error:   &rpcError{Code: rpcCodeInvalidRequest, Message: "Invalid JSON-RPC 2.0 Request"},
		}
	}

	// Notification（无 id 或 notifications/* 且无 id）：按 Streamable HTTP 规范返回 202。
	if len(req.ID) == 0 {
		return nil
	}
	if strings.HasPrefix(req.Method, "notifications/") {
		return &rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	}

	var (
		result any
		rpcErr *rpcError
	)

	switch req.Method {
	case "initialize":
		result = s.handleInitialize(req.Params)
	case "ping":
		result = map[string]any{}
	case "tools/list":
		result = map[string]any{"tools": Tools()}
	case "tools/call":
		result, rpcErr = s.handleToolsCall(r, p, req.Params)
	case "resources/list":
		result = map[string]any{"resources": Resources()}
	case "resources/templates/list":
		var templates []map[string]any
		for _, res := range Resources() {
			if res.Template {
				templates = append(templates, map[string]any{
					"uriTemplate": res.URI,
					"name":        res.Name,
					"description": res.Description,
					"mimeType":    res.MimeType,
				})
			}
		}
		result = map[string]any{"resourceTemplates": templates}
	case "resources/read":
		result, rpcErr = s.handleResourcesRead(r.Context(), p, req.Params)
	case "prompts/list":
		result = map[string]any{"prompts": Prompts()}
	case "prompts/get":
		result, rpcErr = s.handlePromptsGet(req.Params)
	default:
		rpcErr = &rpcError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("Method not found: %s", req.Method)}
	}

	return &rpcResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
		Result:  result,
		Error:   rpcErr,
	}
}

func (s *Server) handleInitialize(rawParams json.RawMessage) map[string]any {
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	_ = json.Unmarshal(rawParams, &params)
	proto := defaultProtocolVersion
	if slices.Contains(supportedProtocolVersions, strings.TrimSpace(params.ProtocolVersion)) {
		proto = strings.TrimSpace(params.ProtocolVersion)
	}
	return map[string]any{
		"protocolVersion": proto,
		"capabilities": map[string]any{
			"tools":     map[string]any{},
			"resources": map[string]any{},
			"prompts":   map[string]any{},
		},
		"serverInfo": map[string]any{
			"name":    "cf-oci",
			"version": s.version(),
		},
		"instructions": "CF-OCI Streamable HTTP MCP Server（支持 24 项 OCI 运维工具、5 项只读资源与 3 项审计提示词）。受凭据硬隔离保护，无法修改管理员密码或导出 OCI 私钥。",
	}
}

func (s *Server) ociClientFor(ctx context.Context, acc *store.Account) (*ociclient.Client, error) {
	if s.hooks.OCIForAccount != nil {
		return s.hooks.OCIForAccount(ctx, acc)
	}
	return s.conns.For(ctx, acc)
}

func (s *Server) auditMCP(r *http.Request, p *auth.TokenPrincipal, action, accountID, target, detail, result string) {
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

func nonEmptyID(id json.RawMessage) json.RawMessage {
	if len(id) == 0 {
		return json.RawMessage("null")
	}
	return id
}

func writeMCPAuthError(w http.ResponseWriter, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusUnauthorized)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":    false,
		"code":  code,
		"error": message,
	})
}

func writeRPCJSON(w http.ResponseWriter, status int, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"internal error"}}` + "\n"))
		return
	}
	raw = i18n.RenderJSON(i18n.Default, raw)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(raw, '\n'))
}
