package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// API Token 类型与作用域枚举。
const (
	TokenKindStatic = "static"
	TokenKindOAuth  = "oauth"

	TokenScopeRead = "read"
	TokenScopeFull = "full"

	SettingOAuthHMACSecretEnc = "oauth.hmac_secret_enc"
)

// ErrOAuthCodeUsed 表示 OAuth 授权码已被消费或已过期。
var ErrOAuthCodeUsed = errors.New("store: OAuth 授权码已使用或已过期")

// ValidTokenKind 校验令牌类型。
func ValidTokenKind(kind string) bool {
	return kind == TokenKindStatic || kind == TokenKindOAuth
}

// ValidTokenScope 校验令牌作用域。
func ValidTokenScope(scope string) bool {
	return scope == TokenScopeRead || scope == TokenScopeFull
}

// HashAPIToken 计算令牌的 SHA-256 十六进制摘要。
func HashAPIToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// APIToken 表示一条静态 API Token 或 OAuth 2.1 授权记录。
// TokenHash 绝不序列化给前端，明文仅在签发当次返回。
type APIToken struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	TokenPrefix string     `json:"tokenPrefix"`
	TokenHash   string     `json:"-"`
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

// IsActive 报告令牌此刻是否有效（未吊销且未过期）。
func (t *APIToken) IsActive(now time.Time) bool {
	if t == nil {
		return false
	}
	if t.RevokedAt != nil {
		return false
	}
	if t.ExpiresAt != nil && !t.ExpiresAt.After(now) {
		return false
	}
	return true
}

// NewAPIToken 是创建 api_tokens 记录的输入。
type NewAPIToken struct {
	ID          string
	Name        string
	TokenPrefix string
	TokenHash   string
	Kind        string
	Scope       string
	AccountIDs  []string
	ClientID    string
	ExpiresAt   *time.Time
	CreatedBy   string
}

const apiTokenColumns = `id, name, token_prefix, token_hash, kind, scope, account_ids, client_id, expires_at, revoked_at, last_used_at, last_used_ip, created_by, created_at`

// CreateAPIToken 插入一条新的 API Token 或 OAuth 授权记录。
func (s *Store) CreateAPIToken(ctx context.Context, in NewAPIToken) (*APIToken, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, errors.New("store: 令牌名称不能为空")
	}
	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = TokenKindStatic
	}
	if !ValidTokenKind(kind) {
		return nil, fmt.Errorf("store: 无效的令牌类型 %q", kind)
	}
	scope := strings.TrimSpace(in.Scope)
	if scope == "" {
		scope = TokenScopeRead
	}
	if !ValidTokenScope(scope) {
		return nil, fmt.Errorf("store: 无效的令牌作用域 %q", scope)
	}
	if strings.TrimSpace(in.TokenHash) == "" {
		return nil, errors.New("store: 令牌摘要不能为空")
	}
	id := strings.TrimSpace(in.ID)
	if id == "" {
		var err error
		id, err = newID()
		if err != nil {
			return nil, err
		}
	}

	accountIDs := normalizeStringList(in.AccountIDs)
	accountJSON, err := json.Marshal(accountIDs)
	if err != nil {
		return nil, fmt.Errorf("store: 序列化 account_ids 失败: %w", err)
	}

	var expiresVal any
	if in.ExpiresAt != nil {
		expiresVal = in.ExpiresAt.Unix()
	}
	now := nowUnix()
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, client_id, expires_at, created_by, created_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		id, name, strings.TrimSpace(in.TokenPrefix), strings.TrimSpace(in.TokenHash),
		kind, scope, string(accountJSON), strings.TrimSpace(in.ClientID),
		expiresVal, strings.TrimSpace(in.CreatedBy), now)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrConflict
		}
		return nil, fmt.Errorf("store: 创建 API 令牌失败: %w", err)
	}
	return s.GetAPIToken(ctx, id)
}

// ListAPITokens 按创建时间倒序返回全部 API / OAuth 令牌记录。
func (s *Store) ListAPITokens(ctx context.Context) ([]APIToken, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT `+apiTokenColumns+` FROM api_tokens ORDER BY created_at DESC, id DESC`)
	if err != nil {
		return nil, fmt.Errorf("store: 查询 API 令牌列表失败: %w", err)
	}
	defer rows.Close()

	out := make([]APIToken, 0)
	for rows.Next() {
		tok, err := scanAPIToken(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *tok)
	}
	return out, rows.Err()
}

// GetAPIToken 按 ID 读取令牌记录。
func (s *Store) GetAPIToken(ctx context.Context, id string) (*APIToken, error) {
	row := s.reader().QueryRowContext(ctx, `SELECT `+apiTokenColumns+` FROM api_tokens WHERE id = ?`, strings.TrimSpace(id))
	return scanAPIToken(row)
}

// GetAPITokenByHash 按 SHA-256 哈希读取令牌记录。
func (s *Store) GetAPITokenByHash(ctx context.Context, tokenHash string) (*APIToken, error) {
	row := s.reader().QueryRowContext(ctx, `SELECT `+apiTokenColumns+` FROM api_tokens WHERE token_hash = ?`, strings.TrimSpace(tokenHash))
	return scanAPIToken(row)
}

// TouchAPITokenUsage 记录令牌最近使用时间与来源 IP。
func (s *Store) TouchAPITokenUsage(ctx context.Context, id, ip string) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?`,
		nowUnix(), strings.TrimSpace(ip), strings.TrimSpace(id))
	if err != nil {
		return fmt.Errorf("store: 更新令牌使用时间失败: %w", err)
	}
	return nil
}

// RevokeAPIToken 立即吊销指定 ID 的令牌（幂等；记录不存在时返回 ErrNotFound）。
func (s *Store) RevokeAPIToken(ctx context.Context, id string) (*APIToken, error) {
	id = strings.TrimSpace(id)
	tok, err := s.GetAPIToken(ctx, id)
	if err != nil {
		return nil, err
	}
	if tok.RevokedAt == nil {
		now := nowUnix()
		if _, err := s.db.ExecContext(ctx, `UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, now, id); err != nil {
			return nil, fmt.Errorf("store: 吊销 API 令牌失败: %w", err)
		}
		t := unixToTime(now)
		tok.RevokedAt = &t
		tok.Active = false
	}
	return tok, nil
}

// RevokeAPITokenByHash 按哈希立即吊销令牌，返回被吊销的记录（若存在）。
func (s *Store) RevokeAPITokenByHash(ctx context.Context, tokenHash string) (*APIToken, error) {
	tok, err := s.GetAPITokenByHash(ctx, tokenHash)
	if err != nil {
		return nil, err
	}
	return s.RevokeAPIToken(ctx, tok.ID)
}

// RotateOAuthToken 在同一事务内原子吊销旧 OAuth 令牌记录并写入新记录，防止并发刷新重放。
func (s *Store) RotateOAuthToken(ctx context.Context, oldID, oldHash string, next NewAPIToken) (*APIToken, error) {
	var createdID string
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		now := nowUnix()
		res, err := tx.ExecContext(ctx,
			`UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND token_hash = ? AND kind = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
			now, strings.TrimSpace(oldID), strings.TrimSpace(oldHash), TokenKindOAuth, now)
		if err != nil {
			return fmt.Errorf("store: 吊销旧 OAuth 刷新令牌失败: %w", err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrOAuthCodeUsed
		}

		id := strings.TrimSpace(next.ID)
		if id == "" {
			id, err = newID()
			if err != nil {
				return err
			}
		}
		createdID = id
		accountJSON, err := json.Marshal(normalizeStringList(next.AccountIDs))
		if err != nil {
			return err
		}
		var expiresVal any
		if next.ExpiresAt != nil {
			expiresVal = next.ExpiresAt.Unix()
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, client_id, expires_at, created_by, created_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			id, strings.TrimSpace(next.Name), strings.TrimSpace(next.TokenPrefix), strings.TrimSpace(next.TokenHash),
			TokenKindOAuth, strings.TrimSpace(next.Scope), string(accountJSON), strings.TrimSpace(next.ClientID),
			expiresVal, strings.TrimSpace(next.CreatedBy), now)
		if err != nil {
			return fmt.Errorf("store: 写入轮换 OAuth 令牌失败: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.GetAPIToken(ctx, createdID)
}

func revokeUserAPITokensTx(ctx context.Context, tx *sql.Tx, userID string, now int64) error {
	if _, err := tx.ExecContext(ctx,
		`UPDATE api_tokens SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL`,
		now, userID); err != nil {
		return fmt.Errorf("store: 吊销用户 API 令牌失败: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE oauth_codes SET used = 1 WHERE user_id = ? AND used = 0`,
		userID); err != nil {
		return fmt.Errorf("store: 作废用户 OAuth 授权码失败: %w", err)
	}
	return nil
}

func scanAPIToken(sc rowScanner) (*APIToken, error) {
	var (
		t          APIToken
		accountRaw string
		expiresAt  sql.NullInt64
		revokedAt  sql.NullInt64
		lastUsedAt sql.NullInt64
		createdAt  int64
	)
	err := sc.Scan(
		&t.ID, &t.Name, &t.TokenPrefix, &t.TokenHash, &t.Kind, &t.Scope,
		&accountRaw, &t.ClientID, &expiresAt, &revokedAt, &lastUsedAt, &t.LastUsedIP,
		&t.CreatedBy, &createdAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("store: 读取 API 令牌失败: %w", err)
	}
	t.AccountIDs = []string{}
	if strings.TrimSpace(accountRaw) != "" {
		_ = json.Unmarshal([]byte(accountRaw), &t.AccountIDs)
	}
	if t.AccountIDs == nil {
		t.AccountIDs = []string{}
	}
	t.ExpiresAt = nullUnixToTime(expiresAt)
	t.RevokedAt = nullUnixToTime(revokedAt)
	t.LastUsedAt = nullUnixToTime(lastUsedAt)
	t.CreatedAt = unixToTime(createdAt)
	t.Active = t.IsActive(time.Now())
	return &t, nil
}

func normalizeStringList(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, item := range in {
		v := strings.TrimSpace(item)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

// ---- OAuth 2.1 一次性授权码 ----

// OAuthCode 表示一条 5 分钟有效期的单次消费 OAuth 授权码。
type OAuthCode struct {
	CodeHash      string
	ClientID      string
	RedirectURI   string
	Scope         string
	CodeChallenge string
	UserID        string
	Used          bool
	ExpiresAt     time.Time
	CreatedAt     time.Time
}

// StoreOAuthCode 持久化一条 OAuth 2.1 一次性授权码，并顺带清理已过期记录。
func (s *Store) StoreOAuthCode(ctx context.Context, code OAuthCode) error {
	now := nowUnix()
	if code.CreatedAt.IsZero() {
		code.CreatedAt = unixToTime(now)
	}
	_, _ = s.db.ExecContext(ctx, `DELETE FROM oauth_codes WHERE expires_at <= ?`, now)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, user_id, used, expires_at, created_at)
		VALUES (?,?,?,?,?,?,0,?,?)`,
		code.CodeHash, code.ClientID, code.RedirectURI, code.Scope,
		code.CodeChallenge, code.UserID, code.ExpiresAt.Unix(), code.CreatedAt.Unix())
	if err != nil {
		return fmt.Errorf("store: 保存 OAuth 授权码失败: %w", err)
	}
	return nil
}

// ConsumeOAuthCode 原子消费授权码（单次有效，防止并发与重放攻击）。
// 若授权码不存在、已使用或已过期，返回 ErrOAuthCodeUsed。
func (s *Store) ConsumeOAuthCode(ctx context.Context, codeHash string) (*OAuthCode, error) {
	var out *OAuthCode
	err := s.inTx(ctx, func(tx *sql.Tx) error {
		now := nowUnix()
		res, err := tx.ExecContext(ctx,
			`UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?`,
			strings.TrimSpace(codeHash), now)
		if err != nil {
			return fmt.Errorf("store: 消费 OAuth 授权码失败: %w", err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return ErrOAuthCodeUsed
		}
		row := tx.QueryRowContext(ctx, `
			SELECT code_hash, client_id, redirect_uri, scope, code_challenge, user_id, used, expires_at, created_at
			FROM oauth_codes WHERE code_hash = ?`, strings.TrimSpace(codeHash))
		var (
			c       OAuthCode
			usedInt int
			exp     int64
			created int64
		)
		if err := row.Scan(&c.CodeHash, &c.ClientID, &c.RedirectURI, &c.Scope, &c.CodeChallenge, &c.UserID, &usedInt, &exp, &created); err != nil {
			return err
		}
		c.Used = usedInt != 0
		c.ExpiresAt = unixToTime(exp)
		c.CreatedAt = unixToTime(created)
		out = &c
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// GetOrCreateOAuthSigningSecret 返回持久化的 32 字节 OAuth HMAC 签名密钥（以 AES-256-GCM 密文存于 settings）。
func (s *Store) GetOrCreateOAuthSigningSecret(ctx context.Context) ([]byte, error) {
	raw, ok, err := s.GetSetting(ctx, SettingOAuthHMACSecretEnc)
	if err != nil {
		return nil, err
	}
	if ok && strings.TrimSpace(raw) != "" {
		plain, err := s.openText(raw, aadOAuthSigningSecret)
		if err != nil {
			return nil, fmt.Errorf("store: 解密 OAuth 签名密钥失败: %w", err)
		}
		decoded, err := hex.DecodeString(strings.TrimSpace(plain))
		if err == nil && len(decoded) >= 32 {
			return decoded, nil
		}
	}

	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return nil, fmt.Errorf("store: 生成 OAuth 签名密钥失败: %w", err)
	}
	sealed, err := s.sealText(hex.EncodeToString(buf), aadOAuthSigningSecret)
	if err != nil {
		return nil, fmt.Errorf("store: 加密 OAuth 签名密钥失败: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)`,
		SettingOAuthHMACSecretEnc, sealed, nowUnix()); err != nil {
		return nil, fmt.Errorf("store: 保存 OAuth 签名密钥失败: %w", err)
	}

	raw, ok, err = s.GetSetting(ctx, SettingOAuthHMACSecretEnc)
	if err != nil || !ok {
		return nil, fmt.Errorf("store: 读取 OAuth 签名密钥失败: %w", err)
	}
	plain, err := s.openText(raw, aadOAuthSigningSecret)
	if err != nil {
		return nil, fmt.Errorf("store: 解密 OAuth 签名密钥失败: %w", err)
	}
	return hex.DecodeString(strings.TrimSpace(plain))
}
