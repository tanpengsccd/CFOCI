package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// SSH 认证类型常量，与数据库 CHECK 约束一致。
const (
	SSHAuthPassword = "password"
	SSHAuthKey      = "key"
)

// ErrInvalidSSHConnection 表示 SSH 连接档案输入不合法。
var ErrInvalidSSHConnection = errors.New("store: 无效的 SSH 连接配置")

// SshConnection 是可安全序列化给前端的 SSH 连接档案 DTO，绝不含密文或明文秘密。
type SshConnection struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	AccountID     string    `json:"accountId"`
	InstanceID    string    `json:"instanceId"`
	Host          string    `json:"host"`
	Port          int       `json:"port"`
	Username      string    `json:"username"`
	AuthType      string    `json:"authType"`
	HasSecret     bool      `json:"hasSecret"`
	HasPassphrase bool      `json:"hasPassphrase"`
	SortOrder     int       `json:"sortOrder"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

// SshConnectionSecret 持有解密后的 SSH 连接凭据，仅供内部建连与加密备份导出使用，严禁进入 HTTP 响应或日志。
type SshConnectionSecret struct {
	SshConnection
	Secret     string
	Passphrase string
}

// NewSshConnection 是新建 SSH 连接档案的输入。
type NewSshConnection struct {
	ID         string
	Name       string
	AccountID  string
	InstanceID string
	Host       string
	Port       int
	Username   string
	AuthType   string
	Secret     string
	Passphrase string
	SortOrder  int
}

// SshConnectionUpdate 是更新 SSH 连接档案的输入；Secret/Passphrase 为空字符串时保留原密文。
type SshConnectionUpdate struct {
	Name       *string
	AccountID  *string
	InstanceID *string
	Host       *string
	Port       *int
	Username   *string
	AuthType   *string
	Secret     string
	Passphrase string
	ClearPass  bool
	SortOrder  *int
}

// ValidSSHAuthType 校验 SSH 认证类型。
func ValidSSHAuthType(t string) bool {
	return t == SSHAuthPassword || t == SSHAuthKey
}

const sshConnColumns = `id, name, account_id, instance_id, host, port, username, auth_type,
	secret_cipher, secret_nonce, pass_cipher, pass_nonce, sort_order, created_at, updated_at`

func scanSshConnection(row rowScanner) (*SshConnection, []byte, []byte, []byte, []byte, error) {
	var (
		c                            SshConnection
		secCipher, secNonce          []byte
		passCipher, passNonce        []byte
		createdAt, updatedAt         int64
	)
	if err := row.Scan(
		&c.ID, &c.Name, &c.AccountID, &c.InstanceID, &c.Host, &c.Port, &c.Username, &c.AuthType,
		&secCipher, &secNonce, &passCipher, &passNonce, &c.SortOrder, &createdAt, &updatedAt,
	); err != nil {
		return nil, nil, nil, nil, nil, err
	}
	c.HasSecret = len(secCipher) > 0
	c.HasPassphrase = len(passCipher) > 0
	c.CreatedAt = unixToTime(createdAt)
	c.UpdatedAt = unixToTime(updatedAt)
	return &c, secCipher, secNonce, passCipher, passNonce, nil
}

// ListSshConnections 按排序字段与创建时间返回全部 SSH 连接档案。
func (s *Store) ListSshConnections(ctx context.Context) ([]SshConnection, error) {
	rows, err := s.reader().QueryContext(ctx,
		`SELECT `+sshConnColumns+` FROM ssh_connections ORDER BY sort_order ASC, created_at ASC, id ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: 查询 SSH 连接列表失败: %w", err)
	}
	defer rows.Close()

	items := make([]SshConnection, 0)
	for rows.Next() {
		c, _, _, _, _, err := scanSshConnection(rows)
		if err != nil {
			return nil, fmt.Errorf("store: 解析 SSH 连接失败: %w", err)
		}
		items = append(items, *c)
	}
	return items, rows.Err()
}

// GetSshConnection 按 ID 读取单个 SSH 连接档案（脱敏视图）。
func (s *Store) GetSshConnection(ctx context.Context, id string) (*SshConnection, error) {
	row := s.reader().QueryRowContext(ctx, `SELECT `+sshConnColumns+` FROM ssh_connections WHERE id = ?`, id)
	c, _, _, _, _, err := scanSshConnection(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("store: 读取 SSH 连接失败: %w", err)
	}
	return c, nil
}

// GetSshConnectionSecret 按 ID 解密读取完整 SSH 连接凭据。
func (s *Store) GetSshConnectionSecret(ctx context.Context, id string) (*SshConnectionSecret, error) {
	row := s.reader().QueryRowContext(ctx, `SELECT `+sshConnColumns+` FROM ssh_connections WHERE id = ?`, id)
	c, secCipher, secNonce, passCipher, passNonce, err := scanSshConnection(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("store: 读取 SSH 连接凭据失败: %w", err)
	}
	out := &SshConnectionSecret{SshConnection: *c}
	if len(secCipher) > 0 {
		plain, err := s.box.Open(secCipher, secNonce, aadSSHSecret+c.ID)
		if err != nil {
			return nil, fmt.Errorf("store: 解密 SSH 凭据失败: %w", err)
		}
		out.Secret = string(plain)
	}
	if len(passCipher) > 0 {
		plain, err := s.box.Open(passCipher, passNonce, aadSSHPassphrase+c.ID)
		if err != nil {
			return nil, fmt.Errorf("store: 解密 SSH 私钥口令失败: %w", err)
		}
		out.Passphrase = string(plain)
	}
	return out, nil
}

// CreateSshConnection 校验、加密敏感凭据并落库一条 SSH 连接档案。
func (s *Store) CreateSshConnection(ctx context.Context, in NewSshConnection) (*SshConnection, error) {
	name := strings.TrimSpace(in.Name)
	host := strings.TrimSpace(in.Host)
	username := strings.TrimSpace(in.Username)
	if username == "" {
		username = "root"
	}
	port := in.Port
	if port == 0 {
		port = 22
	}
	authType := strings.TrimSpace(in.AuthType)
	if authType == "" {
		authType = SSHAuthKey
	}

	if name == "" {
		return nil, fmt.Errorf("%w: 名称不能为空", ErrInvalidSSHConnection)
	}
	if host == "" || strings.ContainsAny(host, " \t\r\n/\\") {
		return nil, fmt.Errorf("%w: 主机地址格式无效", ErrInvalidSSHConnection)
	}
	if port < 1 || port > 65535 {
		return nil, fmt.Errorf("%w: 端口必须在 1-65535 之间", ErrInvalidSSHConnection)
	}
	if !ValidSSHAuthType(authType) {
		return nil, fmt.Errorf("%w: 认证类型必须为 password 或 key", ErrInvalidSSHConnection)
	}
	if in.Secret == "" {
		return nil, fmt.Errorf("%w: 密码或私钥不能为空", ErrInvalidSSHConnection)
	}

	id := strings.TrimSpace(in.ID)
	if id == "" {
		var err error
		id, err = newID()
		if err != nil {
			return nil, err
		}
	}

	// 模式归一化：password 模式剥离 passphrase 残留字段。
	passphrase := in.Passphrase
	if authType == SSHAuthPassword {
		passphrase = ""
	}

	secCipher, secNonce, err := s.box.Seal([]byte(in.Secret), aadSSHSecret+id)
	if err != nil {
		return nil, fmt.Errorf("store: 加密 SSH 凭据失败: %w", err)
	}
	var passCipher, passNonce []byte
	if passphrase != "" {
		passCipher, passNonce, err = s.box.Seal([]byte(passphrase), aadSSHPassphrase+id)
		if err != nil {
			return nil, fmt.Errorf("store: 加密 SSH 私钥口令失败: %w", err)
		}
	}

	sortOrder := in.SortOrder
	if sortOrder == 0 {
		var maxOrder sql.NullInt64
		_ = s.reader().QueryRowContext(ctx, `SELECT MAX(sort_order) FROM ssh_connections`).Scan(&maxOrder)
		if maxOrder.Valid {
			sortOrder = int(maxOrder.Int64) + 1
		}
	}

	now := nowUnix()
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO ssh_connections (
			id, name, account_id, instance_id, host, port, username, auth_type,
			secret_cipher, secret_nonce, pass_cipher, pass_nonce, sort_order,
			created_at, updated_at
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, name, strings.TrimSpace(in.AccountID), strings.TrimSpace(in.InstanceID),
		host, port, username, authType,
		secCipher, secNonce, passCipher, passNonce, sortOrder,
		now, now,
	)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, ErrConflict
		}
		return nil, fmt.Errorf("store: 创建 SSH 连接失败: %w", err)
	}
	return s.GetSshConnection(ctx, id)
}

// UpdateSshConnection 更新 SSH 连接档案。空 Secret / Passphrase 自动保留原密文。
func (s *Store) UpdateSshConnection(ctx context.Context, id string, up SshConnectionUpdate) (*SshConnection, error) {
	cur, err := s.GetSshConnection(ctx, id)
	if err != nil {
		return nil, err
	}

	sets := []string{"updated_at = ?"}
	args := []any{nowUnix()}
	add := func(clause string, v any) {
		sets = append(sets, clause)
		args = append(args, v)
	}

	effAuthType := cur.AuthType
	if up.Name != nil {
		name := strings.TrimSpace(*up.Name)
		if name == "" {
			return nil, fmt.Errorf("%w: 名称不能为空", ErrInvalidSSHConnection)
		}
		add("name = ?", name)
	}
	if up.AccountID != nil {
		add("account_id = ?", strings.TrimSpace(*up.AccountID))
	}
	if up.InstanceID != nil {
		add("instance_id = ?", strings.TrimSpace(*up.InstanceID))
	}
	if up.Host != nil {
		host := strings.TrimSpace(*up.Host)
		if host == "" || strings.ContainsAny(host, " \t\r\n/\\") {
			return nil, fmt.Errorf("%w: 主机地址格式无效", ErrInvalidSSHConnection)
		}
		add("host = ?", host)
	}
	if up.Port != nil {
		if *up.Port < 1 || *up.Port > 65535 {
			return nil, fmt.Errorf("%w: 端口必须在 1-65535 之间", ErrInvalidSSHConnection)
		}
		add("port = ?", *up.Port)
	}
	if up.Username != nil {
		u := strings.TrimSpace(*up.Username)
		if u == "" {
			u = "root"
		}
		add("username = ?", u)
	}
	if up.AuthType != nil {
		at := strings.TrimSpace(*up.AuthType)
		if !ValidSSHAuthType(at) {
			return nil, fmt.Errorf("%w: 认证类型必须为 password 或 key", ErrInvalidSSHConnection)
		}
		effAuthType = at
		add("auth_type = ?", at)
	}
	if up.SortOrder != nil {
		add("sort_order = ?", *up.SortOrder)
	}

	if up.Secret != "" {
		secCipher, secNonce, err := s.box.Seal([]byte(up.Secret), aadSSHSecret+id)
		if err != nil {
			return nil, fmt.Errorf("store: 加密 SSH 凭据失败: %w", err)
		}
		add("secret_cipher = ?", secCipher)
		add("secret_nonce = ?", secNonce)
	}

	// password 模式自动剥离 passphrase；key 模式下空字符串保留原密文。
	if effAuthType == SSHAuthPassword || up.ClearPass {
		add("pass_cipher = ?", nil)
		add("pass_nonce = ?", nil)
	} else if up.Passphrase != "" {
		passCipher, passNonce, err := s.box.Seal([]byte(up.Passphrase), aadSSHPassphrase+id)
		if err != nil {
			return nil, fmt.Errorf("store: 加密 SSH 私钥口令失败: %w", err)
		}
		add("pass_cipher = ?", passCipher)
		add("pass_nonce = ?", passNonce)
	}

	args = append(args, id)
	res, err := s.db.ExecContext(ctx,
		`UPDATE ssh_connections SET `+strings.Join(sets, ", ")+` WHERE id = ?`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: 更新 SSH 连接失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotFound
	}
	return s.GetSshConnection(ctx, id)
}

// DeleteSshConnection 删除一条 SSH 连接档案。
func (s *Store) DeleteSshConnection(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM ssh_connections WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("store: 删除 SSH 连接失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// ReorderSshConnections 按传入 ID 顺序批量更新 sort_order。
func (s *Store) ReorderSshConnections(ctx context.Context, ids []string) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		now := nowUnix()
		for idx, rawID := range ids {
			id := strings.TrimSpace(rawID)
			if id == "" {
				continue
			}
			if _, err := tx.ExecContext(ctx,
				`UPDATE ssh_connections SET sort_order = ?, updated_at = ? WHERE id = ?`,
				idx+1, now, id); err != nil {
				return fmt.Errorf("store: 更新 SSH 连接排序失败: %w", err)
			}
		}
		return nil
	})
}
