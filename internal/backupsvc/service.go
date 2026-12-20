// Package backupsvc 实现 AES-256-GCM + Argon2id 加密全量备份导出、dry-run 冲突预校验与原子事务恢复。
//
// 安全基线：
//   - 导出包外层 JSON 仅包含元信息与密文，严禁暴露任何明文私钥、密码或 Token；
//   - 导出强制用户提供至少 12 字符口令，使用 16B 随机盐 Argon2id 派生 256-bit 密钥 + 12B 随机 nonce 执行 AES-256-GCM；
//   - 恢复在单事务内原子完成并使用目标实例 cryptobox 重新加密所有凭据，绝对不触碰 users 与活跃 sessions（Tier 0 防自锁死）。
package backupsvc

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"

	"ocicore/internal/store"
)

const (
	BackupFormatV1 = "cf-oci-backup-v1"
	BackupKDFName  = "argon2id"

	MinPassphraseLen = 12
	saltSize         = 16
	nonceSize        = 12
	keySize          = 32

	argonTime    uint32 = 3
	argonMemory  uint32 = 64 * 1024
	argonThreads uint8  = 4
)

var (
	// ErrWeakPassphrase 表示备份导出/恢复口令不足 12 位。
	ErrWeakPassphrase = errors.New("backupsvc: 备份口令长度不能少于 12 个字符")
	// ErrInvalidBackup 表示备份解密口令错误、格式非法或密文已被篡改。
	ErrInvalidBackup = errors.New("备份解密口令错误或文件已损坏")
	// ErrInvalidMode 表示恢复模式既不是 merge 也不是 replace。
	ErrInvalidMode = errors.New("backupsvc: 恢复模式仅支持 merge 或 replace")
)

// EnvelopeMeta 是外层明文元信息（绝不含任何凭据或敏感细节）。
type EnvelopeMeta struct {
	ExportedAt string             `json:"exportedAt"`
	Version    string             `json:"version"`
	Counts     store.BackupCounts `json:"counts"`
}

// EncryptedBackup 是导出的加密全量备份包格式。
type EncryptedBackup struct {
	Format     string       `json:"format"`
	KDF        string       `json:"kdf"`
	Salt       string       `json:"salt"`
	Nonce      string       `json:"nonce"`
	Ciphertext string       `json:"ciphertext"`
	Meta       EnvelopeMeta `json:"meta"`
}

// ConflictItem 描述 dry-run 检测到的单条潜在冲突。
type ConflictItem struct {
	Entity string `json:"entity"`
	Key    string `json:"key"`
	Action string `json:"action"`
}

// DryRunResult 是 dry-run 预检的结构化输出。
type DryRunResult struct {
	OK         bool               `json:"ok"`
	Version    string             `json:"version"`
	ExportedAt string             `json:"exportedAt"`
	Mode       string             `json:"mode"`
	Counts     store.BackupCounts `json:"counts"`
	Conflicts  []ConflictItem     `json:"conflicts"`
	Warnings   []string           `json:"warnings"`
}

// Export 导出并加密当前数据库全量业务快照。
func Export(ctx context.Context, st *store.Store, passphrase, version string, includeAuditLogs bool) (*EncryptedBackup, error) {
	if len([]rune(passphrase)) < MinPassphraseLen {
		return nil, ErrWeakPassphrase
	}
	if strings.TrimSpace(version) == "" {
		version = "dev"
	}
	exportedAt := time.Now().UTC().Format(time.RFC3339)

	snap, err := st.ExportBackupSnapshot(ctx, version, exportedAt, includeAuditLogs)
	if err != nil {
		return nil, err
	}
	plain, err := json.Marshal(snap)
	if err != nil {
		return nil, fmt.Errorf("backupsvc: 序列化快照失败: %w", err)
	}

	salt := make([]byte, saltSize)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, fmt.Errorf("backupsvc: 生成随机盐失败: %w", err)
	}
	nonce := make([]byte, nonceSize)
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("backupsvc: 生成随机 nonce 失败: %w", err)
	}

	key := deriveKey(passphrase, salt)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("backupsvc: 初始化 AES 失败: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("backupsvc: 初始化 GCM 失败: %w", err)
	}

	// 将格式名作为 AAD 参与认证，任何外层格式或密文篡改都会在 Open 阶段被硬拦截。
	ciphertext := aead.Seal(nil, nonce, plain, []byte(BackupFormatV1))

	return &EncryptedBackup{
		Format:     BackupFormatV1,
		KDF:        BackupKDFName,
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ciphertext),
		Meta: EnvelopeMeta{
			ExportedAt: exportedAt,
			Version:    version,
			Counts:     snap.Counts(),
		},
	}, nil
}

// Decrypt 校验外层信封并使用口令解密出明文快照。口令错误或密文损坏统一返回 ErrInvalidBackup。
func Decrypt(env *EncryptedBackup, passphrase string) (*store.BackupSnapshot, error) {
	if env == nil || passphrase == "" {
		return nil, ErrInvalidBackup
	}
	if env.Format != BackupFormatV1 || env.KDF != BackupKDFName {
		return nil, ErrInvalidBackup
	}
	salt, err := base64.StdEncoding.DecodeString(strings.TrimSpace(env.Salt))
	if err != nil || len(salt) != saltSize {
		return nil, ErrInvalidBackup
	}
	nonce, err := base64.StdEncoding.DecodeString(strings.TrimSpace(env.Nonce))
	if err != nil || len(nonce) != nonceSize {
		return nil, ErrInvalidBackup
	}
	ciphertext, err := base64.StdEncoding.DecodeString(strings.TrimSpace(env.Ciphertext))
	if err != nil || len(ciphertext) == 0 {
		return nil, ErrInvalidBackup
	}

	key := deriveKey(passphrase, salt)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, ErrInvalidBackup
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, ErrInvalidBackup
	}
	plain, err := aead.Open(nil, nonce, ciphertext, []byte(BackupFormatV1))
	if err != nil {
		return nil, ErrInvalidBackup
	}

	var snap store.BackupSnapshot
	if err := json.Unmarshal(plain, &snap); err != nil {
		return nil, ErrInvalidBackup
	}
	return &snap, nil
}

// DryRun 仅解密并对比现有数据库生成冲突与告警清单，绝对不修改数据库。
func DryRun(ctx context.Context, st *store.Store, env *EncryptedBackup, passphrase, mode string) (*DryRunResult, error) {
	mode = strings.TrimSpace(mode)
	if mode == "" {
		mode = "merge"
	}
	if mode != "merge" && mode != "replace" {
		return nil, ErrInvalidMode
	}

	snap, err := Decrypt(env, passphrase)
	if err != nil {
		return nil, err
	}

	conflicts := make([]ConflictItem, 0)
	warnings := make([]string, 0)

	existingAccounts, err := st.ListAccounts(ctx)
	if err != nil {
		return nil, err
	}
	accByID := make(map[string]store.Account, len(existingAccounts))
	accByCode := make(map[string]string, len(existingAccounts))
	accByTenancy := make(map[string]string, len(existingAccounts))
	for _, a := range existingAccounts {
		accByID[a.ID] = a
		accByCode[a.Code] = a.ID
		accByTenancy[a.TenancyOCID] = a.ID
	}

	actionForMode := "overwrite"
	if mode == "replace" {
		actionForMode = "replace"
		if len(existingAccounts) > 0 {
			warnings = append(warnings, fmt.Sprintf("replace 模式将替换当前库中的 %d 个账号及关联资源；管理员账户与活跃会话保持不变（Tier 0 保护）", len(existingAccounts)))
		}
	}

	for _, a := range snap.Accounts {
		if _, ok := accByID[a.ID]; ok {
			conflicts = append(conflicts, ConflictItem{Entity: "account", Key: a.Alias + " (" + a.Code + ")", Action: actionForMode})
			continue
		}
		if mode == "merge" {
			if _, ok := accByCode[a.Code]; ok {
				conflicts = append(conflicts, ConflictItem{Entity: "account", Key: "code:" + a.Code, Action: "skip"})
				warnings = append(warnings, fmt.Sprintf("账号短代号 %s 已存在且 ID 不同，merge 模式将跳过该条目", a.Code))
			} else if _, ok := accByTenancy[a.TenancyOCID]; ok {
				conflicts = append(conflicts, ConflictItem{Entity: "account", Key: "tenancy:" + a.Code, Action: "skip"})
				warnings = append(warnings, fmt.Sprintf("账号 %s 对应的租户已存在且 ID 不同，merge 模式将跳过该条目", a.Alias))
			}
		}
	}

	existingProxies, err := st.ListProxies(ctx)
	if err != nil {
		return nil, err
	}
	proxyByID := make(map[string]struct{}, len(existingProxies))
	for _, p := range existingProxies {
		proxyByID[p.ID] = struct{}{}
	}
	for _, p := range snap.Proxies {
		if _, ok := proxyByID[p.ID]; ok {
			conflicts = append(conflicts, ConflictItem{
				Entity: "proxy",
				Key:    fmt.Sprintf("%s://%s:%d", p.Scheme, p.Host, p.Port),
				Action: actionForMode,
			})
		}
	}

	existingChannels, err := st.ListChannels(ctx)
	if err != nil {
		return nil, err
	}
	chByID := make(map[string]struct{}, len(existingChannels))
	for _, ch := range existingChannels {
		chByID[ch.ID] = struct{}{}
	}
	for _, ch := range snap.NotifyChannels {
		if _, ok := chByID[ch.ID]; ok {
			conflicts = append(conflicts, ConflictItem{Entity: "notifyChannel", Key: ch.Name, Action: actionForMode})
		}
	}

	existingSSH, err := st.ListSshConnections(ctx)
	if err != nil {
		return nil, err
	}
	sshByID := make(map[string]struct{}, len(existingSSH))
	for _, s := range existingSSH {
		sshByID[s.ID] = struct{}{}
	}
	for _, c := range snap.SshConnections {
		if _, ok := sshByID[c.ID]; ok {
			conflicts = append(conflicts, ConflictItem{Entity: "sshConnection", Key: c.Name, Action: actionForMode})
		}
	}

	existingAuto, err := st.ListAutomationTasks(ctx, store.AutomationFilter{})
	if err != nil {
		return nil, err
	}
	autoByID := make(map[string]struct{}, len(existingAuto))
	for _, t := range existingAuto {
		autoByID[t.ID] = struct{}{}
	}
	for _, t := range snap.AutomationTasks {
		if _, ok := autoByID[t.ID]; ok {
			conflicts = append(conflicts, ConflictItem{Entity: "automationTask", Key: t.ID, Action: actionForMode})
		}
	}

	existingHunts, err := st.ListHuntTasks(ctx)
	if err != nil {
		return nil, err
	}
	huntByID := make(map[string]struct{}, len(existingHunts))
	for _, h := range existingHunts {
		huntByID[h.ID] = struct{}{}
	}
	for _, h := range snap.HuntTasks {
		if _, ok := huntByID[h.ID]; ok {
			conflicts = append(conflicts, ConflictItem{Entity: "huntTask", Key: h.Name, Action: actionForMode})
		}
	}

	existingSettings, err := st.ListRawSettings(ctx)
	if err != nil {
		return nil, err
	}
	for _, kv := range snap.Settings {
		if _, ok := existingSettings[kv.Key]; ok {
			conflicts = append(conflicts, ConflictItem{Entity: "setting", Key: kv.Key, Action: actionForMode})
		}
	}

	version := snap.Version
	if version == "" {
		version = env.Meta.Version
	}
	exportedAt := snap.ExportedAt
	if exportedAt == "" {
		exportedAt = env.Meta.ExportedAt
	}

	return &DryRunResult{
		OK:         true,
		Version:    version,
		ExportedAt: exportedAt,
		Mode:       mode,
		Counts:     snap.Counts(),
		Conflicts:  conflicts,
		Warnings:   warnings,
	}, nil
}

// Import 解密备份并在单个 SQLite 事务内原子恢复（绝不破坏 users 与 sessions）。
func Import(ctx context.Context, st *store.Store, env *EncryptedBackup, passphrase, mode string) (store.BackupCounts, error) {
	mode = strings.TrimSpace(mode)
	if mode == "" {
		mode = "merge"
	}
	if mode != "merge" && mode != "replace" {
		return store.BackupCounts{}, ErrInvalidMode
	}
	snap, err := Decrypt(env, passphrase)
	if err != nil {
		return store.BackupCounts{}, err
	}
	return st.RestoreBackupSnapshot(ctx, snap, mode)
}

func deriveKey(passphrase string, salt []byte) []byte {
	return argon2.IDKey([]byte(passphrase), salt, argonTime, argonMemory, argonThreads, keySize)
}
