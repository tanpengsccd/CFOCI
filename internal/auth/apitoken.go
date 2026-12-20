package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/store"
)

// 令牌前缀常量（对标 CFSMX 命名风格）。
const (
	StaticTokenPrefix       = "cfoci_"
	OAuthAccessTokenPrefix  = "cfoci_oat."
	OAuthRefreshTokenPrefix = "cfoci_ort."
	OAuthClientIDPrefix     = "cfoci_cid."
	OAuthClientSecretPrefix = "cfoci_cs_"
	OAuthCodePrefix         = "cfoci_code."
	OAuthCSRFPrefix         = "cfoci_ocsrf."
)

// API/OAuth 令牌校验哨兵错误。
var (
	ErrMissingToken     = errors.New("auth: 缺少 API/OAuth 访问令牌")
	ErrInvalidTokenType = errors.New("auth: Refresh Token 不可直接作为 Bearer 访问令牌使用")
	ErrInvalidToken     = errors.New("auth: 无效、已过期或已吊销的访问令牌")
	ErrInsufficientScope = errors.New("auth: 当前令牌权限不足")
)

// OAuthTokenClaims 是签名后的 OAuth Access/Refresh Token 载荷。
type OAuthTokenClaims struct {
	TokenID  string `json:"tid"`
	UserID   string `json:"uid"`
	ClientID string `json:"cid"`
	Scope    string `json:"scp"`
	Aud      string `json:"aud,omitempty"`
	IssuedAt int64  `json:"iat"`
	Expires  int64  `json:"exp"`
	Nonce    string `json:"jti,omitempty"`
}

// TokenPrincipal 是经鉴权后的静态 API Token 或 OAuth 2.1 访问令牌主体。
type TokenPrincipal struct {
	TokenID     string
	Name        string
	TokenPrefix string
	Kind        string // "static" | "oauth"
	Scope       string // "read" | "full"
	AccountIDs  []string
	UserID      string
	ClientID    string
	ExpiresAt   *time.Time
	Audience    string
}

// HasFullScope 报告令牌是否具备读写运维作用域（仍受凭据硬隔离约束）。
func (p *TokenPrincipal) HasFullScope() bool {
	return p != nil && p.Scope == store.TokenScopeFull
}

// ActorKind 返回审计日志应写入的操作者来源类型。
func (p *TokenPrincipal) ActorKind() string {
	if p != nil && p.Kind == store.TokenKindOAuth {
		return store.ActorKindOAuth
	}
	return store.ActorKindAPIToken
}

// AllowsAccount 判断该令牌是否允许操作目标账号。空列表表示允许全部账号。
func (p *TokenPrincipal) AllowsAccount(accountID string) bool {
	if p == nil {
		return false
	}
	if len(p.AccountIDs) == 0 {
		return true
	}
	target := strings.TrimSpace(accountID)
	for _, id := range p.AccountIDs {
		if id == target {
			return true
		}
	}
	return false
}

// GenerateStaticToken 生成高熵静态 API Token（前缀 cfoci_），同时返回可展示前缀与 SHA-256 哈希。
func GenerateStaticToken() (raw, prefix, hash string, err error) {
	buf := make([]byte, 30)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", "", "", fmt.Errorf("auth: 生成静态 API 令牌失败: %w", err)
	}
	raw = StaticTokenPrefix + base64.RawURLEncoding.EncodeToString(buf)
	if len(raw) > 14 {
		prefix = raw[:14]
	} else {
		prefix = raw
	}
	hash = store.HashAPIToken(raw)
	return raw, prefix, hash, nil
}

// SignTaggedToken 使用 HMAC-SHA256 签发带前缀的无状态结构化令牌。
func SignTaggedToken(prefix string, payload any, secret []byte) (string, error) {
	rawJSON, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	encodedPayload := base64.RawURLEncoding.EncodeToString(rawJSON)
	signingInput := prefix + encodedPayload
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(signingInput))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return signingInput + "." + sig, nil
}

// VerifyTaggedToken 校验带前缀的 HMAC-SHA256 令牌签名并反序列化载荷。
func VerifyTaggedToken(prefix, raw string, secret []byte, dst any) bool {
	raw = strings.TrimSpace(raw)
	if !strings.HasPrefix(raw, prefix) {
		return false
	}
	rest := raw[len(prefix):]
	dot := strings.IndexByte(rest, '.')
	if dot <= 0 || dot == len(rest)-1 {
		return false
	}
	encodedPayload := rest[:dot]
	encodedSig := rest[dot+1:]
	if strings.ContainsRune(encodedSig, '.') {
		return false
	}
	gotSig, err := base64.RawURLEncoding.DecodeString(encodedSig)
	if err != nil || len(gotSig) != sha256.Size {
		return false
	}
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(prefix + encodedPayload))
	wantSig := mac.Sum(nil)
	if !hmac.Equal(gotSig, wantSig) {
		return false
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(encodedPayload)
	if err != nil {
		return false
	}
	return json.Unmarshal(payloadBytes, dst) == nil
}

// ExtractRawAPIToken 从 Authorization: Bearer 或 X-API-Key 请求头中提取原始令牌。
func ExtractRawAPIToken(r *http.Request) (string, bool) {
	if authz := strings.TrimSpace(r.Header.Get("Authorization")); authz != "" {
		if len(authz) > 7 && strings.EqualFold(authz[:7], "Bearer ") {
			tok := strings.TrimSpace(authz[7:])
			if tok != "" {
				return tok, true
			}
		}
	}
	if apiKey := strings.TrimSpace(r.Header.Get("X-API-Key")); apiKey != "" {
		return apiKey, true
	}
	return "", false
}

// AuthenticateAPIToken 校验静态令牌（cfoci_*）或 OAuth Access Token（cfoci_oat.*），
// 显式拒绝将 Refresh Token（cfoci_ort.*）作为 Bearer 使用，并校验实时吊销态与签发者存活态。
func AuthenticateAPIToken(ctx context.Context, st *store.Store, rawToken, clientIP string) (*TokenPrincipal, error) {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return nil, ErrMissingToken
	}

	// 严禁把 OAuth Refresh Token 当作 Bearer 访问令牌使用。
	if strings.HasPrefix(rawToken, OAuthRefreshTokenPrefix) {
		return nil, ErrInvalidTokenType
	}

	now := time.Now()

	// 1. OAuth 2.1 Access Token (cfoci_oat.*)
	if strings.HasPrefix(rawToken, OAuthAccessTokenPrefix) {
		secret, err := st.GetOrCreateOAuthSigningSecret(ctx)
		if err != nil {
			return nil, fmt.Errorf("auth: 加载 OAuth 签名密钥失败: %w", err)
		}
		var claims OAuthTokenClaims
		if !VerifyTaggedToken(OAuthAccessTokenPrefix, rawToken, secret, &claims) {
			return nil, ErrInvalidToken
		}
		if claims.Expires <= now.Unix() || claims.TokenID == "" {
			return nil, ErrInvalidToken
		}
		rec, err := st.GetAPIToken(ctx, claims.TokenID)
		if err != nil || rec.Kind != store.TokenKindOAuth || !rec.IsActive(now) {
			return nil, ErrInvalidToken
		}
		if claims.UserID != "" {
			u, err := st.GetUser(ctx, claims.UserID)
			if err != nil || u.Disabled {
				return nil, ErrInvalidToken
			}
		}
		_ = st.TouchAPITokenUsage(ctx, rec.ID, clientIP)
		exp := time.Unix(claims.Expires, 0)
		return &TokenPrincipal{
			TokenID:     rec.ID,
			Name:        rec.Name,
			TokenPrefix: rec.TokenPrefix,
			Kind:        store.TokenKindOAuth,
			Scope:       rec.Scope,
			AccountIDs:  rec.AccountIDs,
			UserID:      rec.CreatedBy,
			ClientID:    rec.ClientID,
			ExpiresAt:   &exp,
			Audience:    claims.Aud,
		}, nil
	}

	// 2. 静态 API Token (cfoci_*)
	if !strings.HasPrefix(rawToken, StaticTokenPrefix) {
		return nil, ErrInvalidToken
	}
	rec, err := st.GetAPITokenByHash(ctx, store.HashAPIToken(rawToken))
	if err != nil || rec.Kind != store.TokenKindStatic || !rec.IsActive(now) {
		return nil, ErrInvalidToken
	}
	if rec.CreatedBy != "" {
		u, err := st.GetUser(ctx, rec.CreatedBy)
		if err != nil || u.Disabled {
			return nil, ErrInvalidToken
		}
	}
	_ = st.TouchAPITokenUsage(ctx, rec.ID, clientIP)
	return &TokenPrincipal{
		TokenID:     rec.ID,
		Name:        rec.Name,
		TokenPrefix: rec.TokenPrefix,
		Kind:        store.TokenKindStatic,
		Scope:       rec.Scope,
		AccountIDs:  rec.AccountIDs,
		UserID:      rec.CreatedBy,
		ClientID:    rec.ClientID,
		ExpiresAt:   rec.ExpiresAt,
	}, nil
}

// IsCredentialModificationPath 判定路径是否属于 API/OAuth 令牌绝对禁止访问的敏感管理边界
// （管理员密码修改、TOTP/Passkey 管理、API Token 签发/吊销、系统备份恢复、管理员账号增删改与会话吊销）。
func IsCredentialModificationPath(path string) bool {
	p := strings.TrimSpace(path)
	if p == "" {
		return false
	}
	if idx := strings.IndexByte(p, '?'); idx >= 0 {
		p = p[:idx]
	}
	// 规范化尾部斜杠
	if len(p) > 1 {
		p = strings.TrimRight(p, "/")
	}

	prefixes := []string{
		"/api/auth/password",
		"/api/auth/totp",
		"/api/auth/sessions",
		"/api/passkeys",
		"/api/tokens",
		"/api/users",
		"/api/backup",
		"/api/v1/auth",
		"/api/v1/password",
		"/api/v1/passkeys",
		"/api/v1/tokens",
		"/api/v1/users",
		"/api/v1/backup",
		"/api/v1/admin",
		"/api/v1/totp",
	}
	for _, pref := range prefixes {
		if p == pref || strings.HasPrefix(p, pref+"/") {
			return true
		}
	}
	return false
}
