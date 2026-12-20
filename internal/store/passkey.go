package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// PasskeyCredential 表示一条持久化存储的 WebAuthn Passkey 凭据。
type PasskeyCredential struct {
	ID             string     `json:"id"`
	UserID         string     `json:"-"`
	CredentialID   []byte     `json:"-"`
	PublicKey      []byte     `json:"-"`
	Attestation    string     `json:"-"`
	SignCount      uint32     `json:"-"`
	Transports     []string   `json:"transports"`
	Name           string     `json:"name"`
	BackupEligible bool       `json:"backupEligible"`
	BackupState    bool       `json:"backupState"`
	LastUsedAt     *time.Time `json:"lastUsedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
}

const passkeyColumns = `id, user_id, credential_id, public_key, attestation, sign_count, transports, name, backup_eligible, backup_state, last_used_at, created_at`

// CountPasskeys 返回活跃用户的已注册 Passkey 总数。
func (s *Store) CountPasskeys(ctx context.Context) (int, error) {
	var n int
	err := s.reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM passkey_credentials p
		INNER JOIN users u ON u.id = p.user_id
		WHERE u.disabled = 0`).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: 统计 Passkey 数量失败: %w", err)
	}
	return n, nil
}

// CreatePasskey 保存一条新注册的 WebAuthn 凭据。
func (s *Store) CreatePasskey(ctx context.Context, in PasskeyCredential) (*PasskeyCredential, error) {
	if strings.TrimSpace(in.UserID) == "" || len(in.CredentialID) == 0 || len(in.PublicKey) == 0 {
		return nil, errors.New("store: Passkey 凭据参数不完整")
	}
	id := strings.TrimSpace(in.ID)
	if id == "" {
		var err error
		id, err = newID()
		if err != nil {
			return nil, err
		}
	}
	transportsJSON, err := json.Marshal(normalizeStringList(in.Transports))
	if err != nil {
		return nil, fmt.Errorf("store: 序列化 Passkey transports 失败: %w", err)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = "Passkey"
	}
	now := nowUnix()
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO passkey_credentials (id, user_id, credential_id, public_key, attestation, sign_count, transports, name, backup_eligible, backup_state, created_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		id, in.UserID, in.CredentialID, in.PublicKey, strings.TrimSpace(in.Attestation),
		int64(in.SignCount), string(transportsJSON), name,
		boolToInt(in.BackupEligible), boolToInt(in.BackupState), now)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrConflict
		}
		return nil, fmt.Errorf("store: 保存 Passkey 失败: %w", err)
	}
	return s.GetPasskey(ctx, id)
}

// GetPasskey 按主键读取 Passkey。
func (s *Store) GetPasskey(ctx context.Context, id string) (*PasskeyCredential, error) {
	row := s.reader().QueryRowContext(ctx, `SELECT `+passkeyColumns+` FROM passkey_credentials WHERE id = ?`, strings.TrimSpace(id))
	return scanPasskey(row)
}

// GetPasskeyByCredentialID 按 WebAuthn CredentialID 字节读取 Passkey。
func (s *Store) GetPasskeyByCredentialID(ctx context.Context, credentialID []byte) (*PasskeyCredential, error) {
	row := s.reader().QueryRowContext(ctx, `SELECT `+passkeyColumns+` FROM passkey_credentials WHERE credential_id = ?`, credentialID)
	return scanPasskey(row)
}

// ListPasskeysByUser 按创建时间倒序返回指定用户的 Passkey 列表。
func (s *Store) ListPasskeysByUser(ctx context.Context, userID string) ([]PasskeyCredential, error) {
	rows, err := s.reader().QueryContext(ctx,
		`SELECT `+passkeyColumns+` FROM passkey_credentials WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
		strings.TrimSpace(userID))
	if err != nil {
		return nil, fmt.Errorf("store: 查询用户 Passkey 失败: %w", err)
	}
	defer rows.Close()

	out := make([]PasskeyCredential, 0)
	for rows.Next() {
		item, err := scanPasskey(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *item)
	}
	return out, rows.Err()
}

// ListActivePasskeys 返回所有活跃（未禁用）用户的 Passkey，用于登录选项的 allowCredentials。
func (s *Store) ListActivePasskeys(ctx context.Context) ([]PasskeyCredential, error) {
	rows, err := s.reader().QueryContext(ctx, `
		SELECT p.id, p.user_id, p.credential_id, p.public_key, p.attestation, p.sign_count,
		       p.transports, p.name, p.backup_eligible, p.backup_state, p.last_used_at, p.created_at
		FROM passkey_credentials p
		INNER JOIN users u ON u.id = p.user_id
		WHERE u.disabled = 0
		ORDER BY p.created_at DESC`)
	if err != nil {
		return nil, fmt.Errorf("store: 查询活跃 Passkey 失败: %w", err)
	}
	defer rows.Close()

	out := make([]PasskeyCredential, 0)
	for rows.Next() {
		item, err := scanPasskey(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *item)
	}
	return out, rows.Err()
}

// UpdatePasskeyName 重命名指定用户的 Passkey。
func (s *Store) UpdatePasskeyName(ctx context.Context, id, userID, name string) (*PasskeyCredential, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("store: Passkey 名称不能为空")
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE passkey_credentials SET name = ? WHERE id = ? AND user_id = ?`,
		name, strings.TrimSpace(id), strings.TrimSpace(userID))
	if err != nil {
		return nil, fmt.Errorf("store: 重命名 Passkey 失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotFound
	}
	return s.GetPasskey(ctx, id)
}

// UpdatePasskeyUsage 更新 Passkey 的 sign_count、备份状态与最近使用时间。
func (s *Store) UpdatePasskeyUsage(ctx context.Context, credentialID []byte, signCount uint32, backupEligible, backupState bool) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE passkey_credentials
		SET sign_count = ?, backup_eligible = ?, backup_state = ?, last_used_at = ?
		WHERE credential_id = ?`,
		int64(signCount), boolToInt(backupEligible), boolToInt(backupState), nowUnix(), credentialID)
	if err != nil {
		return fmt.Errorf("store: 更新 Passkey 使用状态失败: %w", err)
	}
	return nil
}

// DeletePasskey 删除指定用户的 Passkey。
func (s *Store) DeletePasskey(ctx context.Context, id, userID string) (*PasskeyCredential, error) {
	item, err := s.GetPasskey(ctx, id)
	if err != nil {
		return nil, err
	}
	if item.UserID != userID {
		return nil, ErrNotFound
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM passkey_credentials WHERE id = ? AND user_id = ?`, item.ID, userID)
	if err != nil {
		return nil, fmt.Errorf("store: 删除 Passkey 失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotFound
	}
	return item, nil
}

func scanPasskey(sc rowScanner) (*PasskeyCredential, error) {
	var (
		p              PasskeyCredential
		signCount      int64
		transportsRaw  string
		backupEligible int
		backupState    int
		lastUsedAt     sql.NullInt64
		createdAt      int64
	)
	err := sc.Scan(
		&p.ID, &p.UserID, &p.CredentialID, &p.PublicKey, &p.Attestation, &signCount,
		&transportsRaw, &p.Name, &backupEligible, &backupState, &lastUsedAt, &createdAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("store: 读取 Passkey 失败: %w", err)
	}
	if signCount > 0 {
		p.SignCount = uint32(signCount)
	}
	p.Transports = []string{}
	if strings.TrimSpace(transportsRaw) != "" {
		_ = json.Unmarshal([]byte(transportsRaw), &p.Transports)
	}
	if p.Transports == nil {
		p.Transports = []string{}
	}
	p.BackupEligible = backupEligible != 0
	p.BackupState = backupState != 0
	p.LastUsedAt = nullUnixToTime(lastUsedAt)
	p.CreatedAt = unixToTime(createdAt)
	return &p, nil
}
