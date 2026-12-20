// Package webauthn 封装基于 github.com/go-webauthn/webauthn 的 Passkey 注册与认证流程。
//
// 按请求 Host/Origin 动态派生 RPID 与允许的 Origins（兼容本地 localhost / 127.0.0.1
// 与反向代理 X-Forwarded-Host / X-Forwarded-Proto），并使用原子单次消费挑战表防重放。
package webauthn

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	gowebauthn "github.com/go-webauthn/webauthn/webauthn"
	"github.com/go-webauthn/webauthn/protocol"

	"ocicore/internal/store"
)

const (
	challengeTTL     = 5 * time.Minute
	maxChallenges    = 4096
	rpDisplayName    = "CF-OCI"
	kindRegistration = "register"
	kindLogin        = "login"
)

// 哨兵错误，便于 HTTP 层精确映射错误码。
var (
	ErrChallengeNotFound = errors.New("webauthn: 挑战不存在、已过期或已使用")
	ErrInvalidOrigin     = errors.New("webauthn: 无法确定合法的 WebAuthn RPID 或 Origin")
	ErrInvalidCredential = errors.New("webauthn: 凭据校验失败")
	ErrUnknownCredential = errors.New("webauthn: 未找到匹配的 Passkey 凭据")
)

// Config 控制动态 RPID / Origin 派生行为。
type Config struct {
	TrustProxyHeaders bool
	RPDisplayName     string
}

type challengeRecord struct {
	kind      string
	userID    string
	rpID      string
	origins   []string
	session   gowebauthn.SessionData
	expiresAt time.Time
	createdAt time.Time
}

// Service 管理 WebAuthn 挑战与校验。
type Service struct {
	cfg        Config
	mu         sync.Mutex
	challenges map[string]challengeRecord
}

// New 构造 Passkey 服务。
func New(cfg Config) *Service {
	if strings.TrimSpace(cfg.RPDisplayName) == "" {
		cfg.RPDisplayName = rpDisplayName
	}
	return &Service{
		cfg:        cfg,
		challenges: make(map[string]challengeRecord),
	}
}

// UserAdapter 将 store.User 与其名下 Passkey 列表适配为 go-webauthn User 接口。
type UserAdapter struct {
	User        *store.User
	Credentials []store.PasskeyCredential
}

func (u *UserAdapter) WebAuthnID() []byte          { return []byte(u.User.ID) }
func (u *UserAdapter) WebAuthnName() string        { return u.User.Username }
func (u *UserAdapter) WebAuthnDisplayName() string { return u.User.Username }

func (u *UserAdapter) WebAuthnCredentials() []gowebauthn.Credential {
	out := make([]gowebauthn.Credential, 0, len(u.Credentials))
	for _, c := range u.Credentials {
		out = append(out, toGoWebAuthnCredential(c))
	}
	return out
}

func toGoWebAuthnCredential(c store.PasskeyCredential) gowebauthn.Credential {
	transports := make([]protocol.AuthenticatorTransport, 0, len(c.Transports))
	for _, t := range c.Transports {
		if v := strings.TrimSpace(t); v != "" {
			transports = append(transports, protocol.AuthenticatorTransport(v))
		}
	}
	return gowebauthn.Credential{
		ID:              c.CredentialID,
		PublicKey:       c.PublicKey,
		AttestationType: c.Attestation,
		Transport:       transports,
		Flags: gowebauthn.CredentialFlags{
			UserPresent:    true,
			BackupEligible: c.BackupEligible,
			BackupState:    c.BackupState,
		},
		Authenticator: gowebauthn.Authenticator{
			SignCount: c.SignCount,
		},
	}
}

// DeriveRP 从当前 HTTP 请求派生 RPID 与允许的 Origins 列表。
func (s *Service) DeriveRP(r *http.Request) (rpID string, origins []string, err error) {
	host := strings.TrimSpace(r.Host)
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if s.cfg.TrustProxyHeaders {
		if xfHost := firstForwardedValue(r.Header.Get("X-Forwarded-Host")); xfHost != "" {
			host = xfHost
		}
		if xfProto := firstForwardedValue(r.Header.Get("X-Forwarded-Proto")); xfProto != "" {
			if strings.EqualFold(xfProto, "https") {
				scheme = "https"
			} else if strings.EqualFold(xfProto, "http") {
				scheme = "http"
			}
		}
	}

	if host == "" {
		if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
			if parsed, perr := url.Parse(origin); perr == nil && parsed.Host != "" {
				host = parsed.Host
				scheme = strings.ToLower(parsed.Scheme)
			}
		}
	}
	if host == "" {
		return "", nil, ErrInvalidOrigin
	}

	hostname := extractHostname(host)
	if hostname == "" {
		return "", nil, ErrInvalidOrigin
	}
	rpID = strings.ToLower(hostname)
	// WebAuthn 规范要求 RPID 必须为合法域名而不能是裸 IP；
	// 本地回环访问（127.0.0.1 / ::1）自动归一化为 localhost 并同时放行原回环 Origin。
	if ip := net.ParseIP(rpID); ip != nil {
		if !ip.IsLoopback() {
			return "", nil, ErrInvalidOrigin
		}
		rpID = "localhost"
	}

	originSet := map[string]struct{}{}
	addOrigin := func(o string) {
		o = strings.TrimSpace(o)
		if o == "" {
			return
		}
		if _, exists := originSet[o]; !exists {
			originSet[o] = struct{}{}
			origins = append(origins, o)
		}
	}

	addOrigin(fmt.Sprintf("%s://%s", scheme, host))
	if rpID == "localhost" && !strings.EqualFold(hostname, "localhost") {
		if _, port, err := net.SplitHostPort(host); err == nil && port != "" {
			addOrigin(fmt.Sprintf("%s://localhost:%s", scheme, port))
		} else {
			addOrigin(fmt.Sprintf("%s://localhost", scheme))
		}
	}

	// 若浏览器携带了 Origin 头且主机名同属当前 RPID（或同属本机回环开发端口），加入允许列表。
	if reqOrigin := strings.TrimSpace(r.Header.Get("Origin")); reqOrigin != "" {
		if parsed, perr := url.Parse(reqOrigin); perr == nil && parsed.Host != "" {
			origScheme := strings.ToLower(parsed.Scheme)
			origHost := strings.ToLower(parsed.Hostname())
			if origScheme == "https" || (origScheme == "http" && isLoopbackHost(origHost)) {
				if origHost == rpID || (isLoopbackHost(origHost) && isLoopbackHost(rpID)) {
					addOrigin(parsed.Scheme + "://" + parsed.Host)
				}
			}
		}
	}

	if len(origins) == 0 {
		return "", nil, ErrInvalidOrigin
	}
	return rpID, origins, nil
}

func firstForwardedValue(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if idx := strings.IndexByte(raw, ','); idx >= 0 {
		raw = raw[:idx]
	}
	return strings.TrimSpace(raw)
}

func extractHostname(host string) string {
	host = strings.TrimSpace(host)
	if host == "" {
		return ""
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		return strings.Trim(h, "[]")
	}
	return strings.Trim(host, "[]")
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if h == "localhost" || h == "127.0.0.1" || h == "::1" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func (s *Service) newWebAuthn(rpID string, origins []string) (*gowebauthn.WebAuthn, error) {
	return gowebauthn.New(&gowebauthn.Config{
		RPDisplayName: s.cfg.RPDisplayName,
		RPID:          rpID,
		RPOrigins:     origins,
		AuthenticatorSelection: protocol.AuthenticatorSelection{
			ResidentKey:      protocol.ResidentKeyRequirementPreferred,
			UserVerification: protocol.VerificationPreferred,
		},
		AttestationPreference: protocol.PreferNoAttestation,
	})
}

// BeginRegistration 生成 WebAuthn 注册挑战与兼容 @simplewebauthn/browser startRegistration 的 publicKey 选项。
func (s *Service) BeginRegistration(r *http.Request, user *store.User, existing []store.PasskeyCredential) (string, protocol.PublicKeyCredentialCreationOptions, error) {
	rpID, origins, err := s.DeriveRP(r)
	if err != nil {
		return "", protocol.PublicKeyCredentialCreationOptions{}, err
	}
	wa, err := s.newWebAuthn(rpID, origins)
	if err != nil {
		return "", protocol.PublicKeyCredentialCreationOptions{}, fmt.Errorf("webauthn: 初始化失败: %w", err)
	}

	adapter := &UserAdapter{User: user, Credentials: existing}
	exclude := make([]protocol.CredentialDescriptor, 0, len(existing))
	for _, c := range existing {
		transports := make([]protocol.AuthenticatorTransport, 0, len(c.Transports))
		for _, t := range c.Transports {
			transports = append(transports, protocol.AuthenticatorTransport(t))
		}
		exclude = append(exclude, protocol.CredentialDescriptor{
			Type:         protocol.PublicKeyCredentialType,
			CredentialID: c.CredentialID,
			Transport:    transports,
		})
	}

	creation, session, err := wa.BeginRegistration(adapter,
		gowebauthn.WithExclusions(exclude),
		gowebauthn.WithResidentKeyRequirement(protocol.ResidentKeyRequirementPreferred),
	)
	if err != nil {
		return "", protocol.PublicKeyCredentialCreationOptions{}, fmt.Errorf("webauthn: 生成注册选项失败: %w", err)
	}

	challengeID, err := s.saveChallenge(challengeRecord{
		kind:      kindRegistration,
		userID:    user.ID,
		rpID:      rpID,
		origins:   origins,
		session:   *session,
		expiresAt: time.Now().Add(challengeTTL),
		createdAt: time.Now(),
	})
	if err != nil {
		return "", protocol.PublicKeyCredentialCreationOptions{}, err
	}
	return challengeID, creation.Response, nil
}

// FinishRegistration 原子消费注册挑战并校验浏览器返回的 attestation 载荷。
func (s *Service) FinishRegistration(user *store.User, existing []store.PasskeyCredential, challengeID string, credentialJSON []byte) (*gowebauthn.Credential, error) {
	rec, ok := s.consumeChallenge(challengeID, kindRegistration, user.ID)
	if !ok {
		return nil, ErrChallengeNotFound
	}
	wa, err := s.newWebAuthn(rec.rpID, rec.origins)
	if err != nil {
		return nil, fmt.Errorf("webauthn: 初始化失败: %w", err)
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes(credentialJSON)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidCredential, err)
	}
	adapter := &UserAdapter{User: user, Credentials: existing}
	cred, err := wa.CreateCredential(adapter, rec.session, parsed)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidCredential, err)
	}
	return cred, nil
}

// BeginLogin 生成 WebAuthn 登录挑战与兼容 @simplewebauthn/browser startAuthentication 的 publicKey 选项。
func (s *Service) BeginLogin(r *http.Request, activeCreds []store.PasskeyCredential) (string, protocol.PublicKeyCredentialRequestOptions, error) {
	rpID, origins, err := s.DeriveRP(r)
	if err != nil {
		return "", protocol.PublicKeyCredentialRequestOptions{}, err
	}
	wa, err := s.newWebAuthn(rpID, origins)
	if err != nil {
		return "", protocol.PublicKeyCredentialRequestOptions{}, fmt.Errorf("webauthn: 初始化失败: %w", err)
	}

	allowed := make([]protocol.CredentialDescriptor, 0, len(activeCreds))
	allowedIDs := make([][]byte, 0, len(activeCreds))
	for _, c := range activeCreds {
		transports := make([]protocol.AuthenticatorTransport, 0, len(c.Transports))
		for _, t := range c.Transports {
			transports = append(transports, protocol.AuthenticatorTransport(t))
		}
		allowed = append(allowed, protocol.CredentialDescriptor{
			Type:         protocol.PublicKeyCredentialType,
			CredentialID: c.CredentialID,
			Transport:    transports,
		})
		allowedIDs = append(allowedIDs, c.CredentialID)
	}

	assertion, session, err := wa.BeginDiscoverableLogin(
		gowebauthn.WithUserVerification(protocol.VerificationPreferred),
	)
	if err != nil {
		return "", protocol.PublicKeyCredentialRequestOptions{}, fmt.Errorf("webauthn: 生成登录选项失败: %w", err)
	}
	if len(allowed) > 0 {
		assertion.Response.AllowedCredentials = allowed
		session.AllowedCredentialIDs = allowedIDs
	}

	challengeID, err := s.saveChallenge(challengeRecord{
		kind:      kindLogin,
		rpID:      rpID,
		origins:   origins,
		session:   *session,
		expiresAt: time.Now().Add(challengeTTL),
		createdAt: time.Now(),
	})
	if err != nil {
		return "", protocol.PublicKeyCredentialRequestOptions{}, err
	}
	return challengeID, assertion.Response, nil
}

// UserResolver 按凭据 ID 或用户句柄查找对应的用户及其全部 Passkey。
type UserResolver func(credentialID, userHandle []byte) (*store.User, []store.PasskeyCredential, error)

// FinishLogin 原子消费登录挑战并验证浏览器返回的 assertion 载荷。
func (s *Service) FinishLogin(challengeID string, credentialJSON []byte, resolve UserResolver) (*store.User, *gowebauthn.Credential, error) {
	rec, ok := s.consumeChallenge(challengeID, kindLogin, "")
	if !ok {
		return nil, nil, ErrChallengeNotFound
	}
	wa, err := s.newWebAuthn(rec.rpID, rec.origins)
	if err != nil {
		return nil, nil, fmt.Errorf("webauthn: 初始化失败: %w", err)
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(credentialJSON)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrInvalidCredential, err)
	}

	user, creds, err := resolve(parsed.RawID, parsed.Response.UserHandle)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, nil, ErrUnknownCredential
		}
		return nil, nil, err
	}
	if user == nil || user.Disabled {
		return nil, nil, ErrUnknownCredential
	}
	adapter := &UserAdapter{User: user, Credentials: creds}

	if len(parsed.Response.UserHandle) > 0 {
		_, cred, err := wa.ValidatePasskeyLogin(func(rawID, userHandle []byte) (gowebauthn.User, error) {
			if string(userHandle) != user.ID {
				return nil, ErrUnknownCredential
			}
			return adapter, nil
		}, rec.session, parsed)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: %v", ErrInvalidCredential, err)
		}
		return user, cred, nil
	}

	cred, err := wa.ValidateLogin(adapter, rec.session, parsed)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrInvalidCredential, err)
	}
	return user, cred, nil
}

// TransportsToStrings 将 go-webauthn 传输枚举转为字符串切片。
func TransportsToStrings(in []protocol.AuthenticatorTransport) []string {
	out := make([]string, 0, len(in))
	for _, t := range in {
		if v := strings.TrimSpace(string(t)); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func (s *Service) saveChallenge(rec challengeRecord) (string, error) {
	buf := make([]byte, 24)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", fmt.Errorf("webauthn: 生成挑战 ID 失败: %w", err)
	}
	id := base64.RawURLEncoding.EncodeToString(buf)

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if len(s.challenges) >= maxChallenges {
		for k, v := range s.challenges {
			if now.After(v.expiresAt) {
				delete(s.challenges, k)
			}
		}
		if len(s.challenges) >= maxChallenges {
			var oldestKey string
			var oldestTime time.Time
			first := true
			for k, v := range s.challenges {
				if first || v.createdAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = v.createdAt
					first = false
				}
			}
			if !first {
				delete(s.challenges, oldestKey)
			}
		}
	}
	s.challenges[id] = rec
	return id, nil
}

// consumeChallenge 原子取出并删除挑战（单次消费防重放）。
func (s *Service) consumeChallenge(id, expectedKind, expectedUserID string) (challengeRecord, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return challengeRecord{}, false
	}
	s.mu.Lock()
	rec, ok := s.challenges[id]
	if ok {
		delete(s.challenges, id)
	}
	s.mu.Unlock()

	if !ok {
		return challengeRecord{}, false
	}
	if time.Now().After(rec.expiresAt) {
		return challengeRecord{}, false
	}
	if rec.kind != expectedKind {
		return challengeRecord{}, false
	}
	if expectedUserID != "" && rec.userID != expectedUserID {
		return challengeRecord{}, false
	}
	return rec, true
}
