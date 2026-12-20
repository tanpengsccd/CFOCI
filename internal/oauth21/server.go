// Package oauth21 实现面向 MCP 与外部集成的 OAuth 2.1 授权服务器与受保护资源发现端点。
//
// 规范覆盖：
//   - RFC 9728: OAuth 2.0 Protected Resource Metadata (/.well-known/oauth-protected-resource[/mcp])
//   - RFC 8414: OAuth 2.0 Authorization Server Metadata (/.well-known/oauth-authorization-server[/mcp], openid-configuration)
//   - RFC 7591: Dynamic Client Registration (/oauth/register) —— 无状态 HMAC 签名 client_id（0 写库）
//   - RFC 7636: PKCE S256（强制）
//   - RFC 7009: Token Revocation (/oauth/revoke)
package oauth21

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/store"
)

const (
	accessTokenTTL  = time.Hour
	refreshTokenTTL = 90 * 24 * time.Hour
	authCodeTTL     = 5 * time.Minute
	csrfCookieName  = "cfoci_oauth_csrf"
	csrfTokenTTL    = 15 * time.Minute
	maxBodyBytes    = 128 << 10
)

// Deps 构造 OAuth 2.1 服务所需依赖。
type Deps struct {
	Store             *store.Store
	TrustProxyHeaders bool
	ClientIP          func(*http.Request) string
	IsSecure          func(*http.Request) bool
}

// Server 提供完整的 OAuth 2.1 发现、动态注册、授权确认、令牌签发/轮换与吊销处理器。
type Server struct {
	st         *store.Store
	trustProxy bool
	clientIPFn func(*http.Request) string
	isSecureFn func(*http.Request) bool

	rateMu  sync.Mutex
	buckets map[string]*rateBucket
}

type rateBucket struct {
	count   int
	resetAt time.Time
}

// New 构造 OAuth 2.1 服务器。
func New(deps Deps) *Server {
	return &Server{
		st:         deps.Store,
		trustProxy: deps.TrustProxyHeaders,
		clientIPFn: deps.ClientIP,
		isSecureFn: deps.IsSecure,
		buckets:    make(map[string]*rateBucket),
	}
}

// RegisterRoutes 将所有 OAuth 2.1 与 .well-known 路由挂载到 mux。
func (s *Server) RegisterRoutes(mux *http.ServeMux) {
	// RFC 9728 受保护资源元数据
	for _, p := range []string{
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/mcp",
		"/.well-known/oauth-protected-resource/api/mcp",
	} {
		path := p
		mux.HandleFunc("GET "+path, s.withCORS(s.handleProtectedResourceMetadata))
		mux.HandleFunc("OPTIONS "+path, s.handleOptions)
	}

	// RFC 8414 / OpenID 授权服务器元数据
	for _, p := range []string{
		"/.well-known/oauth-authorization-server",
		"/.well-known/oauth-authorization-server/mcp",
		"/.well-known/openid-configuration",
		"/.well-known/openid-configuration/mcp",
	} {
		path := p
		mux.HandleFunc("GET "+path, s.withCORS(s.handleAuthServerMetadata))
		mux.HandleFunc("OPTIONS "+path, s.handleOptions)
	}

	// RFC 7591 动态客户端注册
	mux.HandleFunc("POST /oauth/register", s.withCORS(s.handleRegister))
	mux.HandleFunc("OPTIONS /oauth/register", s.handleOptions)

	// OAuth 2.1 授权确认页与批准提交
	mux.HandleFunc("GET /oauth/authorize", s.handleAuthorizeGet)
	mux.HandleFunc("POST /oauth/authorize", s.handleAuthorizePost)

	// OAuth 2.1 令牌签发与刷新轮换
	mux.HandleFunc("POST /oauth/token", s.withCORS(s.handleToken))
	mux.HandleFunc("OPTIONS /oauth/token", s.handleOptions)

	// RFC 7009 令牌吊销
	mux.HandleFunc("POST /oauth/revoke", s.withCORS(s.handleRevoke))
	mux.HandleFunc("OPTIONS /oauth/revoke", s.handleOptions)
}

// CanonicalOrigin 根据请求（含可信代理头）构造规范 origin（scheme://host）。
func CanonicalOrigin(r *http.Request, trustProxy bool) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	host := strings.TrimSpace(r.Host)
	if trustProxy {
		if xfProto := firstCSVToken(r.Header.Get("X-Forwarded-Proto")); xfProto != "" {
			if strings.EqualFold(xfProto, "https") {
				scheme = "https"
			} else if strings.EqualFold(xfProto, "http") {
				scheme = "http"
			}
		}
		if xfHost := firstCSVToken(r.Header.Get("X-Forwarded-Host")); xfHost != "" {
			host = xfHost
		}
	}
	if host == "" {
		host = "127.0.0.1:8080"
	}
	return scheme + "://" + host
}

// BuildWwwAuthenticateHeader 构造 RFC 9728 规范的 Bearer WWW-Authenticate 响应头。
func BuildWwwAuthenticateHeader(r *http.Request, trustProxy bool, errCode, errDesc string) string {
	origin := CanonicalOrigin(r, trustProxy)
	metadataURL := origin + "/.well-known/oauth-protected-resource"
	parts := []string{
		`realm="CF-OCI MCP"`,
		fmt.Sprintf(`resource_metadata="%s"`, metadataURL),
		`scope="mcp:read mcp:full"`,
	}
	if errCode != "" {
		parts = append(parts, fmt.Sprintf(`error="%s"`, strings.ReplaceAll(errCode, `"`, "")))
	}
	if errDesc != "" {
		parts = append(parts, fmt.Sprintf(`error_description="%s"`, strings.ReplaceAll(errDesc, `"`, "")))
	}
	return "Bearer " + strings.Join(parts, ", ")
}

func (s *Server) origin(r *http.Request) string {
	return CanonicalOrigin(r, s.trustProxy)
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

func (s *Server) isSecure(r *http.Request) bool {
	if s.isSecureFn != nil {
		return s.isSecureFn(r)
	}
	if r.TLS != nil {
		return true
	}
	if s.trustProxy {
		return strings.EqualFold(firstCSVToken(r.Header.Get("X-Forwarded-Proto")), "https")
	}
	return false
}

func (s *Server) reserveRate(key string, max int, window time.Duration) bool {
	s.rateMu.Lock()
	defer s.rateMu.Unlock()
	now := time.Now()
	b, ok := s.buckets[key]
	if !ok || now.After(b.resetAt) {
		if len(s.buckets) > 4096 {
			for k, v := range s.buckets {
				if now.After(v.resetAt) {
					delete(s.buckets, k)
				}
			}
		}
		b = &rateBucket{resetAt: now.Add(window)}
		s.buckets[key] = b
	}
	if b.count >= max {
		return false
	}
	b.count++
	return true
}

func (s *Server) resetRate(key string) {
	s.rateMu.Lock()
	defer s.rateMu.Unlock()
	delete(s.buckets, key)
}

func (s *Server) withCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		setCORSHeaders(w, r)
		next(w, r)
	}
}

func (s *Server) handleOptions(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w, r)
	w.WriteHeader(http.StatusNoContent)
}

func setCORSHeaders(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
	reqHeaders := r.Header.Get("Access-Control-Request-Headers")
	if reqHeaders == "" {
		reqHeaders = "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, X-API-Key"
	}
	h.Set("Access-Control-Allow-Headers", reqHeaders)
	h.Set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, X-CFOCI-Token-Scope, X-Request-Id")
	h.Set("Access-Control-Max-Age", "86400")
}

// ---- Discovery (RFC 9728 / RFC 8414) ----

func (s *Server) handleProtectedResourceMetadata(w http.ResponseWriter, r *http.Request) {
	origin := s.origin(r)
	resource := origin + "/mcp"
	if strings.HasSuffix(r.URL.Path, "/api/mcp") {
		resource = origin + "/api/mcp"
	}
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"resource":                 resource,
		"resource_name":            "CF-OCI MCP",
		"authorization_servers":    []string{origin},
		"bearer_methods_supported": []string{"header"},
		"scopes_supported":         []string{"mcp:read", "mcp:full"},
	})
}

func (s *Server) handleAuthServerMetadata(w http.ResponseWriter, r *http.Request) {
	origin := s.origin(r)
	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"issuer":                                origin,
		"authorization_endpoint":                origin + "/oauth/authorize",
		"token_endpoint":                        origin + "/oauth/token",
		"registration_endpoint":                 origin + "/oauth/register",
		"revocation_endpoint":                   origin + "/oauth/revoke",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
		"code_challenge_methods_supported":      []string{"S256"},
		"scopes_supported":                      []string{"mcp:read", "mcp:full"},
		"token_endpoint_auth_methods_supported": []string{"none", "client_secret_post", "client_secret_basic"},
		"revocation_endpoint_auth_methods_supported": []string{"none", "client_secret_post", "client_secret_basic"},
	})
}

// ---- Dynamic Client Registration (RFC 7591，无状态 HMAC 签名，0 写库) ----

type clientRegistrationPayload struct {
	Name         string   `json:"n"`
	RedirectURIs []string `json:"r"`
	AuthMethod   string   `json:"a"`
	IssuedAt     int64    `json:"iat"`
}

type registerRequest struct {
	ClientName              string   `json:"client_name"`
	RedirectURIs            []string `json:"redirect_uris"`
	GrantTypes              []string `json:"grant_types"`
	ResponseTypes           []string `json:"response_types"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	Scope                   string   `json:"scope"`
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	if !s.reserveRate("dcr:"+ip, 30, time.Minute) {
		writeOAuthError(w, http.StatusTooManyRequests, "temporarily_unavailable", "客户端注册过于频繁，请稍后重试")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	var req registerRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "请求体 JSON 格式无效")
		return
	}
	if len(req.RedirectURIs) == 0 || len(req.RedirectURIs) > 10 {
		writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uris 必须包含 1 至 10 个合法回调地址")
		return
	}
	cleanURIs := make([]string, 0, len(req.RedirectURIs))
	for _, rawURI := range req.RedirectURIs {
		u := strings.TrimSpace(rawURI)
		if !isSafeRedirectURI(u) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_redirect_uri", fmt.Sprintf("不支持的回调地址: %s", u))
			return
		}
		cleanURIs = append(cleanURIs, u)
	}

	authMethod := strings.TrimSpace(req.TokenEndpointAuthMethod)
	if authMethod == "" {
		authMethod = "none"
	}
	switch authMethod {
	case "none", "client_secret_post", "client_secret_basic":
	default:
		writeOAuthError(w, http.StatusBadRequest, "invalid_client_metadata", "不支持的 token_endpoint_auth_method")
		return
	}

	clientName := sanitizeClientName(req.ClientName)
	secret, err := s.st.GetOrCreateOAuthSigningSecret(r.Context())
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "生成客户端凭据失败")
		return
	}

	now := time.Now().Unix()
	payload := clientRegistrationPayload{
		Name:         clientName,
		RedirectURIs: cleanURIs,
		AuthMethod:   authMethod,
		IssuedAt:     now,
	}
	clientID, err := auth.SignTaggedToken(auth.OAuthClientIDPrefix, payload, secret)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "签发 client_id 失败")
		return
	}

	resp := map[string]any{
		"client_id":                  clientID,
		"client_id_issued_at":        now,
		"client_name":                clientName,
		"redirect_uris":              cleanURIs,
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": authMethod,
		"scope":                      "mcp:read mcp:full",
	}
	if authMethod != "none" {
		resp["client_secret"] = deriveClientSecret(clientID, secret)
		resp["client_secret_expires_at"] = 0
	}
	writeOAuthJSON(w, http.StatusCreated, resp)
}

func (s *Server) verifyClient(ctx context.Context, clientID string) (*clientRegistrationPayload, []byte, error) {
	secret, err := s.st.GetOrCreateOAuthSigningSecret(ctx)
	if err != nil {
		return nil, nil, err
	}
	var payload clientRegistrationPayload
	if !auth.VerifyTaggedToken(auth.OAuthClientIDPrefix, clientID, secret, &payload) {
		return nil, nil, errors.New("invalid client_id")
	}
	return &payload, secret, nil
}

func deriveClientSecret(clientID string, secret []byte) string {
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte("client_secret:" + clientID))
	return auth.OAuthClientSecretPrefix + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// ---- Authorization Endpoint (/oauth/authorize) ----

type authzParams struct {
	ClientID            string
	RedirectURI         string
	Scope               string
	State               string
	CodeChallenge       string
	CodeChallengeMethod string
	Resource            string
	Client              *clientRegistrationPayload
}

func (s *Server) parseAuthzParams(ctx context.Context, vals url.Values) (*authzParams, string) {
	respType := strings.TrimSpace(vals.Get("response_type"))
	if respType != "code" {
		return nil, "unsupported_response_type: 仅支持 response_type=code"
	}
	clientID := strings.TrimSpace(vals.Get("client_id"))
	client, _, err := s.verifyClient(ctx, clientID)
	if err != nil {
		return nil, "invalid_client: 无效或未注册的 client_id"
	}
	redirectURI := strings.TrimSpace(vals.Get("redirect_uri"))
	if !isSafeRedirectURI(redirectURI) || !containsString(client.RedirectURIs, redirectURI) {
		return nil, "invalid_request: redirect_uri 与客户端注册信息不匹配"
	}
	method := strings.TrimSpace(vals.Get("code_challenge_method"))
	if method != "S256" {
		return nil, "invalid_request: OAuth 2.1 强制要求 code_challenge_method=S256"
	}
	challenge := strings.TrimSpace(vals.Get("code_challenge"))
	if len(challenge) < 43 || len(challenge) > 128 || !isBase64URL(challenge) {
		return nil, "invalid_request: code_challenge 格式无效（需 S256 Base64URL 编码）"
	}

	scope := normalizeRequestedScope(vals.Get("scope"))
	return &authzParams{
		ClientID:            clientID,
		RedirectURI:         redirectURI,
		Scope:               scope,
		State:               strings.TrimSpace(vals.Get("state")),
		CodeChallenge:       challenge,
		CodeChallengeMethod: method,
		Resource:            strings.TrimSpace(vals.Get("resource")),
		Client:              client,
	}, ""
}

type csrfPayload struct {
	Nonce   string `json:"n"`
	Expires int64  `json:"exp"`
}

func (s *Server) issueCSRFCookie(ctx context.Context, w http.ResponseWriter, r *http.Request) (string, error) {
	secret, err := s.st.GetOrCreateOAuthSigningSecret(ctx)
	if err != nil {
		return "", err
	}
	buf := make([]byte, 16)
	_, _ = io.ReadFull(rand.Reader, buf)
	tok, err := auth.SignTaggedToken(auth.OAuthCSRFPrefix, csrfPayload{
		Nonce:   hex.EncodeToString(buf),
		Expires: time.Now().Add(csrfTokenTTL).Unix(),
	}, secret)
	if err != nil {
		return "", err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     csrfCookieName,
		Value:    tok,
		Path:     "/oauth/authorize",
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(csrfTokenTTL.Seconds()),
	})
	return tok, nil
}

func (s *Server) verifyCSRF(ctx context.Context, r *http.Request, formToken string) bool {
	cookie, err := r.Cookie(csrfCookieName)
	if err != nil || cookie.Value == "" || formToken == "" {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(formToken)) != 1 {
		return false
	}
	secret, err := s.st.GetOrCreateOAuthSigningSecret(ctx)
	if err != nil {
		return false
	}
	var p csrfPayload
	if !auth.VerifyTaggedToken(auth.OAuthCSRFPrefix, formToken, secret, &p) {
		return false
	}
	return p.Expires > time.Now().Unix()
}

func (s *Server) handleAuthorizeGet(w http.ResponseWriter, r *http.Request) {
	params, errMsg := s.parseAuthzParams(r.Context(), r.URL.Query())
	if errMsg != "" {
		renderErrorPage(w, http.StatusBadRequest, "授权请求参数无效", errMsg)
		return
	}
	csrfTok, err := s.issueCSRFCookie(r.Context(), w, r)
	if err != nil {
		renderErrorPage(w, http.StatusInternalServerError, "服务异常", "无法生成安全校验令牌")
		return
	}
	renderConsentPage(w, http.StatusOK, params, csrfTok, "")
}

func (s *Server) handleAuthorizePost(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	if err := r.ParseForm(); err != nil {
		renderErrorPage(w, http.StatusBadRequest, "提交格式无效", "请重新发起授权")
		return
	}
	params, errMsg := s.parseAuthzParams(r.Context(), r.PostForm)
	if errMsg != "" {
		renderErrorPage(w, http.StatusBadRequest, "授权请求参数无效", errMsg)
		return
	}

	csrfForm := strings.TrimSpace(r.PostFormValue("csrf_token"))
	if !s.verifyCSRF(r.Context(), r, csrfForm) {
		csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
		renderConsentPage(w, http.StatusForbidden, params, csrfTok, "安全校验已过期，请重新确认授权")
		return
	}

	decision := strings.TrimSpace(r.PostFormValue("decision"))
	if decision == "deny" {
		redirectOAuthError(w, r, params.RedirectURI, "access_denied", "管理员拒绝了本次授权", params.State)
		return
	}

	ip := s.clientIP(r)
	if !s.reserveRate("oauth-authz:"+ip, 10, 15*time.Minute) {
		csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
		renderConsentPage(w, http.StatusTooManyRequests, params, csrfTok, "尝试次数过多，请稍后再试")
		return
	}

	username := strings.TrimSpace(r.PostFormValue("username"))
	password := r.PostFormValue("password")
	totpCode := strings.TrimSpace(r.PostFormValue("totp_code"))

	if username == "" || password == "" {
		csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
		renderConsentPage(w, http.StatusUnauthorized, params, csrfTok, "请输入管理员用户名与登录密码")
		return
	}

	user, err := s.st.GetUserByUsername(r.Context(), username)
	if err != nil {
		_, _ = auth.HashPassword(password)
		csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
		renderConsentPage(w, http.StatusUnauthorized, params, csrfTok, "管理员用户名或密码错误")
		return
	}
	ok, err := auth.VerifyPassword(password, user.PasswordHash)
	if err != nil || !ok {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindOAuth,
			Action: "oauth_authorize", Target: params.Client.Name, Detail: "invalid_password", IP: ip, Result: store.ResultFail,
		})
		csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
		renderConsentPage(w, http.StatusUnauthorized, params, csrfTok, "管理员用户名或密码错误")
		return
	}
	if user.Disabled || user.Role != store.RoleAdmin {
		csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
		renderConsentPage(w, http.StatusForbidden, params, csrfTok, "当前账号不具备活跃管理员授权资格")
		return
	}
	if user.TOTPEnabled {
		counter, valid := auth.VerifyTOTPWithCounter(user.TOTPSecret, totpCode, time.Now())
		if !valid {
			csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
			renderConsentPage(w, http.StatusUnauthorized, params, csrfTok, "此管理员已启用 TOTP，请输入有效的 6 位验证码")
			return
		}
		fresh, err := s.st.ConsumeTOTPCounter(r.Context(), user.ID, counter)
		if err != nil || !fresh {
			csrfTok, _ := s.issueCSRFCookie(r.Context(), w, r)
			renderConsentPage(w, http.StatusUnauthorized, params, csrfTok, "TOTP 验证码已被使用，请等待下一组验证码")
			return
		}
	}

	// 允许管理员在授权页勾选降级或指定作用域（仅限 mcp:read / mcp:full）。
	grantedScope := normalizeRequestedScope(r.PostFormValue("granted_scope"))
	if r.PostFormValue("granted_scope") == "" {
		grantedScope = params.Scope
	}

	rawCode, err := generateRandomPrefixed(auth.OAuthCodePrefix, 32)
	if err != nil {
		renderErrorPage(w, http.StatusInternalServerError, "授权失败", "生成授权码失败")
		return
	}

	now := time.Now()
	if err := s.st.StoreOAuthCode(r.Context(), store.OAuthCode{
		CodeHash:      store.HashAPIToken(rawCode),
		ClientID:      params.ClientID,
		RedirectURI:   params.RedirectURI,
		Scope:         grantedScope,
		CodeChallenge: params.CodeChallenge,
		UserID:        user.ID,
		ExpiresAt:     now.Add(authCodeTTL),
		CreatedAt:     now,
	}); err != nil {
		renderErrorPage(w, http.StatusInternalServerError, "授权失败", "保存授权码失败")
		return
	}

	s.resetRate("oauth-authz:" + ip)
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindOAuth,
		Action:    "oauth_authorize",
		Target:    params.Client.Name,
		Detail:    fmt.Sprintf("scope=%s redirect=%s", grantedScope, params.RedirectURI),
		IP:        ip,
		Result:    store.ResultOK,
	})

	// 清除一次性 CSRF Cookie
	http.SetCookie(w, &http.Cookie{
		Name:     csrfCookieName,
		Value:    "",
		Path:     "/oauth/authorize",
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})

	u, _ := url.Parse(params.RedirectURI)
	q := u.Query()
	q.Set("code", rawCode)
	if params.State != "" {
		q.Set("state", params.State)
	}
	u.RawQuery = q.Encode()
	http.Redirect(w, r, u.String(), http.StatusFound)
}

// ---- Token Endpoint (/oauth/token) ----

func (s *Server) handleToken(w http.ResponseWriter, r *http.Request) {
	vals, err := parseTokenParams(r)
	if err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}

	clientID, clientSecret := extractClientCredentials(r, vals)
	grantType := strings.TrimSpace(vals.Get("grant_type"))

	switch grantType {
	case "authorization_code":
		s.handleAuthCodeGrant(w, r, vals, clientID, clientSecret)
	case "refresh_token":
		s.handleRefreshTokenGrant(w, r, vals, clientID, clientSecret)
	default:
		writeOAuthError(w, http.StatusBadRequest, "unsupported_grant_type", "仅支持 authorization_code 与 refresh_token")
	}
}

func (s *Server) handleAuthCodeGrant(w http.ResponseWriter, r *http.Request, vals url.Values, clientID, clientSecret string) {
	code := strings.TrimSpace(vals.Get("code"))
	redirectURI := strings.TrimSpace(vals.Get("redirect_uri"))
	codeVerifier := strings.TrimSpace(vals.Get("code_verifier"))
	resource := strings.TrimSpace(vals.Get("resource"))

	if code == "" || redirectURI == "" || clientID == "" || codeVerifier == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "缺少 code、redirect_uri、client_id 或 code_verifier")
		return
	}

	client, secret, err := s.verifyClient(r.Context(), clientID)
	if err != nil {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "无效的 client_id")
		return
	}
	if !verifyClientAuth(client, clientID, clientSecret, secret) {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "客户端凭据校验失败")
		return
	}

	// 原子单次消费授权码（并发与二次重放一律失败）。
	codeRec, err := s.st.ConsumeOAuthCode(r.Context(), store.HashAPIToken(code))
	if err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "授权码无效、已过期或已被使用")
		return
	}
	if codeRec.ClientID != clientID || codeRec.RedirectURI != redirectURI {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "授权码与 client_id 或 redirect_uri 不匹配")
		return
	}
	if !verifyPKCES256(codeVerifier, codeRec.CodeChallenge) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "PKCE S256 校验失败")
		return
	}

	user, err := s.st.GetUser(r.Context(), codeRec.UserID)
	if err != nil || user.Disabled {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "授权用户已禁用或不存在")
		return
	}

	internalScope := oauthScopeToInternal(codeRec.Scope)
	tokenName := formatOAuthTokenName(client.Name, redirectURI)
	aud := s.origin(r) + "/mcp"
	if resource != "" {
		aud = resource
	}

	now := time.Now()
	refreshExp := now.Add(refreshTokenTTL)
	accessExp := now.Add(accessTokenTTL)

	tokenID, err := randomHexID(8)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "生成令牌 ID 失败")
		return
	}

	refreshToken, err := auth.SignTaggedToken(auth.OAuthRefreshTokenPrefix, auth.OAuthTokenClaims{
		TokenID:  tokenID,
		UserID:   user.ID,
		ClientID: clientID,
		Scope:    internalScope,
		Aud:      aud,
		IssuedAt: now.Unix(),
		Expires:  refreshExp.Unix(),
		Nonce:    randomNonce(8),
	}, secret)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "签发 Refresh Token 失败")
		return
	}

	accessToken, err := auth.SignTaggedToken(auth.OAuthAccessTokenPrefix, auth.OAuthTokenClaims{
		TokenID:  tokenID,
		UserID:   user.ID,
		ClientID: clientID,
		Scope:    internalScope,
		Aud:      aud,
		IssuedAt: now.Unix(),
		Expires:  accessExp.Unix(),
		Nonce:    randomNonce(8),
	}, secret)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "签发 Access Token 失败")
		return
	}

	prefix := accessToken
	if len(prefix) > 18 {
		prefix = prefix[:18]
	}
	if _, err := s.st.CreateAPIToken(r.Context(), store.NewAPIToken{
		ID:          tokenID,
		Name:        tokenName,
		TokenPrefix: prefix,
		TokenHash:   store.HashAPIToken(refreshToken),
		Kind:        store.TokenKindOAuth,
		Scope:       internalScope,
		ClientID:    clientID,
		ExpiresAt:   &refreshExp,
		CreatedBy:   user.ID,
	}); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "持久化 OAuth 令牌记录失败")
		return
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindOAuth,
		TokenID:   tokenID,
		Action:    "oauth_token_issue",
		Target:    tokenName,
		Detail:    "scope=" + internalScope,
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	})

	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"access_token":  accessToken,
		"token_type":    "Bearer",
		"expires_in":    int(accessTokenTTL.Seconds()),
		"refresh_token": refreshToken,
		"scope":         internalScopeToOAuth(internalScope),
	})
}

func (s *Server) handleRefreshTokenGrant(w http.ResponseWriter, r *http.Request, vals url.Values, clientID, clientSecret string) {
	rawRefresh := strings.TrimSpace(vals.Get("refresh_token"))
	if rawRefresh == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "缺少 refresh_token")
		return
	}
	secret, err := s.st.GetOrCreateOAuthSigningSecret(r.Context())
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "读取 OAuth 签名密钥失败")
		return
	}
	var claims auth.OAuthTokenClaims
	if !auth.VerifyTaggedToken(auth.OAuthRefreshTokenPrefix, rawRefresh, secret, &claims) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "refresh_token 无效")
		return
	}
	if claims.Expires <= time.Now().Unix() || claims.TokenID == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "refresh_token 已过期")
		return
	}

	if clientID != "" && clientID != claims.ClientID {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "client_id 与 refresh_token 不匹配")
		return
	}
	effectiveClientID := claims.ClientID
	client, _, err := s.verifyClient(r.Context(), effectiveClientID)
	if err != nil {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "无效的 client_id")
		return
	}
	if !verifyClientAuth(client, effectiveClientID, clientSecret, secret) {
		writeOAuthError(w, http.StatusUnauthorized, "invalid_client", "客户端凭据校验失败")
		return
	}

	oldRec, err := s.st.GetAPIToken(r.Context(), claims.TokenID)
	if err != nil || oldRec.Kind != store.TokenKindOAuth || !oldRec.IsActive(time.Now()) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "refresh_token 已失效或已吊销")
		return
	}
	if oldRec.TokenHash != store.HashAPIToken(rawRefresh) {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "refresh_token 已被轮换或撤销")
		return
	}
	user, err := s.st.GetUser(r.Context(), oldRec.CreatedBy)
	if err != nil || user.Disabled {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "关联管理员账号已禁用")
		return
	}

	// 支持缩小作用域，禁止提权。
	scope := oldRec.Scope
	if reqScope := strings.TrimSpace(vals.Get("scope")); reqScope != "" {
		requested := oauthScopeToInternal(reqScope)
		if requested == store.TokenScopeFull && oldRec.Scope != store.TokenScopeFull {
			writeOAuthError(w, http.StatusBadRequest, "invalid_scope", "不允许通过 refresh_token 提升作用域")
			return
		}
		scope = requested
	}

	now := time.Now()
	newRefreshExp := now.Add(refreshTokenTTL)
	newAccessExp := now.Add(accessTokenTTL)
	newTokenID, err := randomHexID(8)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "生成轮换令牌 ID 失败")
		return
	}

	newRefreshToken, err := auth.SignTaggedToken(auth.OAuthRefreshTokenPrefix, auth.OAuthTokenClaims{
		TokenID:  newTokenID,
		UserID:   user.ID,
		ClientID: effectiveClientID,
		Scope:    scope,
		Aud:      claims.Aud,
		IssuedAt: now.Unix(),
		Expires:  newRefreshExp.Unix(),
		Nonce:    randomNonce(8),
	}, secret)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "签发新 Refresh Token 失败")
		return
	}
	newAccessToken, err := auth.SignTaggedToken(auth.OAuthAccessTokenPrefix, auth.OAuthTokenClaims{
		TokenID:  newTokenID,
		UserID:   user.ID,
		ClientID: effectiveClientID,
		Scope:    scope,
		Aud:      claims.Aud,
		IssuedAt: now.Unix(),
		Expires:  newAccessExp.Unix(),
		Nonce:    randomNonce(8),
	}, secret)
	if err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error", "签发新 Access Token 失败")
		return
	}

	prefix := newAccessToken
	if len(prefix) > 18 {
		prefix = prefix[:18]
	}

	if _, err := s.st.RotateOAuthToken(r.Context(), oldRec.ID, store.HashAPIToken(rawRefresh), store.NewAPIToken{
		ID:          newTokenID,
		Name:        oldRec.Name,
		TokenPrefix: prefix,
		TokenHash:   store.HashAPIToken(newRefreshToken),
		Kind:        store.TokenKindOAuth,
		Scope:       scope,
		AccountIDs:  oldRec.AccountIDs,
		ClientID:    effectiveClientID,
		ExpiresAt:   &newRefreshExp,
		CreatedBy:   user.ID,
	}); err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_grant", "refresh_token 已被轮换或失效")
		return
	}

	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindOAuth,
		TokenID:   newTokenID,
		Action:    "oauth_token_refresh",
		Target:    oldRec.Name,
		Detail:    fmt.Sprintf("rotated_from=%s scope=%s", oldRec.ID, scope),
		IP:        s.clientIP(r),
		Result:    store.ResultOK,
	})

	writeOAuthJSON(w, http.StatusOK, map[string]any{
		"access_token":  newAccessToken,
		"token_type":    "Bearer",
		"expires_in":    int(accessTokenTTL.Seconds()),
		"refresh_token": newRefreshToken,
		"scope":         internalScopeToOAuth(scope),
	})
}

// ---- Token Revocation (RFC 7009 /oauth/revoke) ----

func (s *Server) handleRevoke(w http.ResponseWriter, r *http.Request) {
	vals, err := parseTokenParams(r)
	if err != nil {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	rawToken := strings.TrimSpace(vals.Get("token"))
	if rawToken == "" {
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "缺少 token 参数")
		return
	}

	var revoked *store.APIToken
	secret, secErr := s.st.GetOrCreateOAuthSigningSecret(r.Context())

	if secErr == nil && strings.HasPrefix(rawToken, auth.OAuthAccessTokenPrefix) {
		var claims auth.OAuthTokenClaims
		if auth.VerifyTaggedToken(auth.OAuthAccessTokenPrefix, rawToken, secret, &claims) && claims.TokenID != "" {
			revoked, _ = s.st.RevokeAPIToken(r.Context(), claims.TokenID)
		}
	} else if secErr == nil && strings.HasPrefix(rawToken, auth.OAuthRefreshTokenPrefix) {
		var claims auth.OAuthTokenClaims
		if auth.VerifyTaggedToken(auth.OAuthRefreshTokenPrefix, rawToken, secret, &claims) && claims.TokenID != "" {
			revoked, _ = s.st.RevokeAPIToken(r.Context(), claims.TokenID)
		}
		if revoked == nil {
			revoked, _ = s.st.RevokeAPITokenByHash(r.Context(), store.HashAPIToken(rawToken))
		}
	} else {
		revoked, _ = s.st.RevokeAPITokenByHash(r.Context(), store.HashAPIToken(rawToken))
	}

	if revoked != nil {
		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID:    revoked.CreatedBy,
			ActorKind: store.ActorKindOAuth,
			TokenID:   revoked.ID,
			Action:    "oauth_token_revoke",
			Target:    revoked.Name,
			Detail:    "kind=" + revoked.Kind,
			IP:        s.clientIP(r),
			Result:    store.ResultOK,
		})
	}

	// RFC 7009 §2.2：无论令牌是否存在，吊销端点统一返回 200 OK。
	writeOAuthJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- Helpers ----

func parseTokenParams(r *http.Request) (url.Values, error) {
	r.Body = http.MaxBytesReader(nil, r.Body, maxBodyBytes)
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		var obj map[string]any
		if err := json.NewDecoder(r.Body).Decode(&obj); err != nil {
			return nil, errors.New("JSON 请求体解析失败")
		}
		vals := url.Values{}
		for k, v := range obj {
			if v == nil {
				continue
			}
			vals.Set(k, fmt.Sprint(v))
		}
		return vals, nil
	}
	if err := r.ParseForm(); err != nil {
		return nil, errors.New("表单请求体解析失败")
	}
	return r.PostForm, nil
}

func extractClientCredentials(r *http.Request, vals url.Values) (clientID, clientSecret string) {
	if u, p, ok := r.BasicAuth(); ok {
		clientID = strings.TrimSpace(u)
		clientSecret = p
	}
	if id := strings.TrimSpace(vals.Get("client_id")); id != "" {
		clientID = id
	}
	if sec := vals.Get("client_secret"); sec != "" {
		clientSecret = sec
	}
	return clientID, clientSecret
}

func verifyClientAuth(client *clientRegistrationPayload, clientID, clientSecret string, secret []byte) bool {
	if client.AuthMethod == "" || client.AuthMethod == "none" {
		return true
	}
	expected := deriveClientSecret(clientID, secret)
	return subtle.ConstantTimeCompare([]byte(clientSecret), []byte(expected)) == 1
}

func verifyPKCES256(verifier, challenge string) bool {
	if len(verifier) < 43 || len(verifier) > 128 {
		return false
	}
	sum := sha256.Sum256([]byte(verifier))
	computed := base64.RawURLEncoding.EncodeToString(sum[:])
	return subtle.ConstantTimeCompare([]byte(computed), []byte(challenge)) == 1
}

func isSafeRedirectURI(raw string) bool {
	if raw == "" || len(raw) > 512 {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Fragment != "" {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme == "https" {
		return parsed.Hostname() != ""
	}
	if scheme == "http" {
		host := strings.ToLower(parsed.Hostname())
		return host == "localhost" || host == "127.0.0.1" || host == "::1"
	}
	return false
}

func sanitizeClientName(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if r >= 0x20 && r != 0x7f {
			b.WriteRune(r)
		}
		if b.Len() >= 64 {
			break
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "MCP Client"
	}
	return out
}

func formatOAuthTokenName(clientName, redirectURI string) string {
	host := ""
	if parsed, err := url.Parse(redirectURI); err == nil {
		host = parsed.Hostname()
	}
	base := sanitizeClientName(clientName)
	label := "OAuth: " + base
	if host != "" && !strings.Contains(strings.ToLower(base), strings.ToLower(host)) {
		label = fmt.Sprintf("OAuth: %s (%s)", base, host)
	}
	if len(label) > 80 {
		label = label[:80]
	}
	return label
}

func normalizeRequestedScope(raw string) string {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(raw)))
	if len(fields) == 0 {
		return "mcp:full"
	}
	hasRead := false
	hasFull := false
	for _, f := range fields {
		switch f {
		case "mcp:read", "read":
			hasRead = true
		case "mcp:full", "full", "write", "admin":
			hasFull = true
		}
	}
	if hasRead && !hasFull {
		return "mcp:read"
	}
	return "mcp:full"
}

func oauthScopeToInternal(scope string) string {
	if normalizeRequestedScope(scope) == "mcp:read" {
		return store.TokenScopeRead
	}
	return store.TokenScopeFull
}

func internalScopeToOAuth(scope string) string {
	if scope == store.TokenScopeFull {
		return "mcp:full"
	}
	return "mcp:read"
}

func isBase64URL(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func firstCSVToken(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if idx := strings.IndexByte(raw, ','); idx >= 0 {
		raw = raw[:idx]
	}
	return strings.TrimSpace(raw)
}

func generateRandomPrefixed(prefix string, byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(buf), nil
}

func randomHexID(byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func randomNonce(byteLen int) string {
	buf := make([]byte, byteLen)
	_, _ = io.ReadFull(rand.Reader, buf)
	return hex.EncodeToString(buf)
}

func writeOAuthJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeOAuthError(w http.ResponseWriter, status int, code, desc string) {
	writeOAuthJSON(w, status, map[string]string{
		"error":             code,
		"error_description": desc,
	})
}

func redirectOAuthError(w http.ResponseWriter, r *http.Request, redirectURI, code, desc, state string) {
	u, err := url.Parse(redirectURI)
	if err != nil {
		renderErrorPage(w, http.StatusBadRequest, code, desc)
		return
	}
	q := u.Query()
	q.Set("error", code)
	if desc != "" {
		q.Set("error_description", desc)
	}
	if state != "" {
		q.Set("state", state)
	}
	u.RawQuery = q.Encode()
	http.Redirect(w, r, u.String(), http.StatusFound)
}

func renderErrorPage(w http.ResponseWriter, status int, title, detail string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>%s - CF-OCI OAuth</title>
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--card:#ffffff;--text:#0f172a;--muted:#64748b;--border:#e2e8f0;--danger:#dc2626;}
@media(prefers-color-scheme:dark){:root{--bg:#0b0f14;--card:#111827;--text:#f1f5f9;--muted:#94a3b8;--border:#1f2937;--danger:#f87171;}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;padding:24px;}
.card{width:100%%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;box-shadow:0 12px 32px rgba(0,0,0,.08);}
h1{margin:0 0 10px;font-size:18px;color:var(--danger);}
p{margin:0;color:var(--muted);font-size:14px;line-height:1.6;word-break:break-word;}
</style>
</head>
<body><main class="card"><h1>%s</h1><p>%s</p></main></body>
</html>`, html.EscapeString(title), html.EscapeString(title), html.EscapeString(detail))
}

func renderConsentPage(w http.ResponseWriter, status int, p *authzParams, csrfToken, errBanner string) {
	redirectHost := p.RedirectURI
	if u, err := url.Parse(p.RedirectURI); err == nil && u.Host != "" {
		redirectHost = u.Scheme + "://" + u.Host
	}
	readChecked := ""
	fullChecked := "checked"
	if p.Scope == "mcp:read" {
		readChecked = "checked"
		fullChecked = ""
	}
	errHTML := ""
	if errBanner != "" {
		errHTML = fmt.Sprintf(`<div class="alert">%s</div>`, html.EscapeString(errBanner))
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权访问 - CF-OCI</title>
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--card:#ffffff;--text:#0f172a;--muted:#64748b;--border:#e2e8f0;--primary:#059669;--primary-fg:#ffffff;--surface:#f1f5f9;--danger-bg:#fef2f2;--danger-fg:#b91c1c;--danger-bd:#fecaca;}
@media(prefers-color-scheme:dark){:root{--bg:#090d12;--card:#111820;--text:#f1f5f9;--muted:#94a3b8;--border:#1e293b;--primary:#34d399;--primary-fg:#052e23;--surface:#0f172a;--danger-bg:#2a1215;--danger-fg:#fca5a5;--danger-bd:#7f1d1d;}}
*{box-sizing:border-box;}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;padding:20px;}
.card{width:100%%;max-width:460px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;box-shadow:0 16px 40px rgba(0,0,0,.12);}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;background:color-mix(in srgb,var(--primary) 16%%,transparent);color:var(--primary);margin-bottom:12px;}
h1{margin:0 0 6px;font-size:20px;line-height:1.3;}
.sub{margin:0 0 20px;color:var(--muted);font-size:13px;line-height:1.5;}
.meta{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-size:13px;margin-bottom:18px;}
.meta div{display:flex;justify-content:space-between;gap:12px;margin:4px 0;}
.meta span{color:var(--muted);}
.alert{background:var(--danger-bg);color:var(--danger-fg);border:1px solid var(--danger-bd);border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:16px;}
label.field{display:block;font-size:13px;font-weight:500;margin-bottom:12px;}
input[type=text],input[type=password]{width:100%%;margin-top:6px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:14px;}
.scopes{display:grid;gap:8px;margin:14px 0 20px;}
.scope-opt{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;cursor:pointer;font-size:13px;}
.scope-opt small{display:block;color:var(--muted);margin-top:2px;}
.actions{display:flex;gap:10px;margin-top:8px;}
button{flex:1;padding:11px 14px;border-radius:10px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid var(--border);}
button.primary{background:var(--primary);color:var(--primary-fg);border-color:transparent;}
button.secondary{background:transparent;color:var(--text);}
.note{margin-top:14px;font-size:12px;color:var(--muted);line-height:1.5;}
</style>
</head>
<body>
<main class="card">
  <span class="badge">CF-OCI · OAuth 2.1 + PKCE</span>
  <h1>确认客户端授权</h1>
  <p class="sub">外部 MCP 客户端正在请求访问您的 CF-OCI 面板，授权后可随时在「API / MCP」页一键吊销。</p>
  <div class="meta">
    <div><span>客户端</span><strong>%s</strong></div>
    <div><span>回调域</span><strong>%s</strong></div>
  </div>
  %s
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="csrf_token" value="%s">
    <input type="hidden" name="response_type" value="code">
    <input type="hidden" name="client_id" value="%s">
    <input type="hidden" name="redirect_uri" value="%s">
    <input type="hidden" name="scope" value="%s">
    <input type="hidden" name="state" value="%s">
    <input type="hidden" name="code_challenge" value="%s">
    <input type="hidden" name="code_challenge_method" value="%s">
    <input type="hidden" name="resource" value="%s">
    <div class="scopes">
      <label class="scope-opt">
        <input type="radio" name="granted_scope" value="mcp:read" %s>
        <div><strong>mcp:read（只读巡检）</strong><small>可查询账号摘要、实例、网络、流量、账单、配额、任务与审计日志。</small></div>
      </label>
      <label class="scope-opt">
        <input type="radio" name="granted_scope" value="mcp:full" %s>
        <div><strong>mcp:full（运维读写）</strong><small>包含只读能力及实例启停、换 IP、DNS 同步、抢机/换 IP 任务控制；仍硬禁止修改管理员凭据或系统恢复。</small></div>
      </label>
    </div>
    <label class="field">管理员用户名
      <input type="text" name="username" autocomplete="username" required>
    </label>
    <label class="field">管理员密码
      <input type="password" name="password" autocomplete="current-password" required>
    </label>
    <label class="field">TOTP 验证码（如已开启双因子）
      <input type="text" name="totp_code" inputmode="numeric" autocomplete="one-time-code" placeholder="未启用可留空">
    </label>
    <div class="actions">
      <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
      <button class="primary" type="submit" name="decision" value="approve">批准授权</button>
    </div>
  </form>
  <p class="note">安全边界：OAuth 令牌永不可导出 OCI 私钥、修改管理员密码、管理 Passkey/Token 或执行系统备份恢复。</p>
</main>
</body>
</html>`,
		html.EscapeString(p.Client.Name),
		html.EscapeString(redirectHost),
		errHTML,
		html.EscapeString(csrfToken),
		html.EscapeString(p.ClientID),
		html.EscapeString(p.RedirectURI),
		html.EscapeString(p.Scope),
		html.EscapeString(p.State),
		html.EscapeString(p.CodeChallenge),
		html.EscapeString(p.CodeChallengeMethod),
		html.EscapeString(p.Resource),
		readChecked,
		fullChecked,
	)
}
