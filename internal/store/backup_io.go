package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

// BackupAccountRecord 是加密备份快照内的完整账号记录（明文私钥仅存在于外层已 AES-256-GCM 加密的快照载荷中）。
type BackupAccountRecord struct {
	ID              string   `json:"id"`
	Alias           string   `json:"alias"`
	Code            string   `json:"code"`
	ColorIndex      int      `json:"colorIndex"`
	TenancyOCID     string   `json:"tenancyOcid"`
	UserOCID        string   `json:"userOcid"`
	Fingerprint     string   `json:"fingerprint"`
	PrivateKeyPEM   string   `json:"privateKeyPem"`
	DefaultRegion   string   `json:"defaultRegion"`
	CompartmentOCID string   `json:"compartmentOcid"`
	ProxyID         string   `json:"proxyId,omitempty"`
	LegacyProxyURL  string   `json:"legacyProxyUrl,omitempty"`
	Enabled         bool     `json:"enabled"`
	HomeRegion      string   `json:"homeRegion,omitempty"`
	Subscribed      []string `json:"subscribedRegions,omitempty"`
	Email           string   `json:"email,omitempty"`
	TenancyName     string   `json:"tenancyName,omitempty"`
	PaymentModel    string   `json:"paymentModel,omitempty"`
	CreatedAt       int64    `json:"createdAt"`
	UpdatedAt       int64    `json:"updatedAt"`
}

// BackupProxyRecord 是备份快照内的代理记录（含解密后的密码）。
type BackupProxyRecord struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Scheme    string `json:"scheme"`
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Username  string `json:"username"`
	Password  string `json:"password,omitempty"`
	Enabled   bool   `json:"enabled"`
	CreatedAt int64  `json:"createdAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

// BackupChannelRecord 是备份快照内的通知渠道记录。
type BackupChannelRecord struct {
	ID        string            `json:"id"`
	Kind      string            `json:"kind"`
	Name      string            `json:"name"`
	Config    map[string]string `json:"config"`
	Events    []string          `json:"events"`
	Enabled   bool              `json:"enabled"`
	CreatedAt int64             `json:"createdAt"`
	UpdatedAt int64             `json:"updatedAt"`
}

// BackupAutomationRecord 是备份快照内的自动化任务记录。
type BackupAutomationRecord struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	AccountID    string `json:"accountId"`
	Region       string `json:"region"`
	InstanceID   string `json:"instanceId"`
	InstanceName string `json:"instanceName"`
	State        string `json:"state"`
	SpecJSON     string `json:"specJson"`
	IntervalSec  int    `json:"intervalSec"`
	Attempts     int    `json:"attempts"`
	LastIP       string `json:"lastIp"`
	LastMessage  string `json:"lastMessage"`
	LastError    string `json:"lastError"`
	NextRunAt    int64  `json:"nextRunAt"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// BackupHuntRecord 是备份快照内的抢机任务记录。
type BackupHuntRecord struct {
	ID               string `json:"id"`
	AccountID        string `json:"accountId"`
	Region           string `json:"region"`
	Name             string `json:"name"`
	Spec             string `json:"spec"`
	ADs              string `json:"ads"`
	State            string `json:"state"`
	Attempts         int    `json:"attempts"`
	IntervalSeconds  int    `json:"intervalSeconds"`
	PrecheckCapacity bool   `json:"precheckCapacity"`
	MaxAttempts      int    `json:"maxAttempts"`
	ExpiresAt        int64  `json:"expiresAt"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
}

// BackupCapacityWatchRecord 是备份快照内的容量守候记录。
type BackupCapacityWatchRecord struct {
	ID                 string  `json:"id"`
	AccountID          string  `json:"accountId"`
	Region             string  `json:"region"`
	AvailabilityDomain string  `json:"availabilityDomain"`
	Shape              string  `json:"shape"`
	Ocpus              float64 `json:"ocpus"`
	MemoryGB           float64 `json:"memoryGb"`
	Enabled            bool    `json:"enabled"`
	CreatedAt          int64   `json:"createdAt"`
	UpdatedAt          int64   `json:"updatedAt"`
}

// BackupSSHConnectionRecord 是备份快照内的 SSH 连接记录（含解密后的密钥与口令）。
type BackupSSHConnectionRecord struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	AccountID  string `json:"accountId"`
	InstanceID string `json:"instanceId"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Username   string `json:"username"`
	AuthType   string `json:"authType"`
	Secret     string `json:"secret"`
	Passphrase string `json:"passphrase,omitempty"`
	SortOrder  int    `json:"sortOrder"`
	CreatedAt  int64  `json:"createdAt"`
	UpdatedAt  int64  `json:"updatedAt"`
}

// BackupSettingRecord 是备份快照内的设置项。加密设置项在快照中以解密态保存并在恢复时用目标实例 cryptobox 重加密。
type BackupSettingRecord struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// BackupAuditRecord 是可选导出的审计日志记录。
type BackupAuditRecord struct {
	UserID    string `json:"userId"`
	ActorKind string `json:"actorKind"`
	TokenID   string `json:"tokenId,omitempty"`
	Action    string `json:"action"`
	AccountID string `json:"accountId"`
	Target    string `json:"target"`
	Detail    string `json:"detail"`
	IP        string `json:"ip"`
	Result    string `json:"result"`
	CreatedAt int64  `json:"createdAt"`
}

// BackupSnapshot 是全量导出与恢复的数据载荷（不包含 users 与 sessions，绝不触碰管理员凭据与活跃会话）。
type BackupSnapshot struct {
	Version         string                      `json:"version"`
	ExportedAt      string                      `json:"exportedAt"`
	Accounts        []BackupAccountRecord       `json:"accounts"`
	Proxies         []BackupProxyRecord         `json:"proxies"`
	NotifyChannels  []BackupChannelRecord       `json:"notifyChannels"`
	AutomationTasks []BackupAutomationRecord    `json:"automationTasks"`
	HuntTasks       []BackupHuntRecord          `json:"huntTasks"`
	CapacityWatches []BackupCapacityWatchRecord `json:"capacityWatches"`
	SshConnections  []BackupSSHConnectionRecord `json:"sshConnections"`
	Settings        []BackupSettingRecord       `json:"settings"`
	AuditLogs       []BackupAuditRecord         `json:"auditLogs,omitempty"`
}

// BackupCounts 统计快照内各类实体数量。
type BackupCounts struct {
	Accounts        int `json:"accounts"`
	Proxies         int `json:"proxies"`
	NotifyChannels  int `json:"notifyChannels"`
	AutomationTasks int `json:"automationTasks"`
	HuntTasks       int `json:"huntTasks"`
	CapacityWatches int `json:"capacityWatches"`
	SshConnections  int `json:"sshConnections"`
	Settings        int `json:"settings"`
	AuditLogs       int `json:"auditLogs,omitempty"`
}

// Counts 返回快照中各类实体的数量。
func (b *BackupSnapshot) Counts() BackupCounts {
	return BackupCounts{
		Accounts:        len(b.Accounts),
		Proxies:         len(b.Proxies),
		NotifyChannels:  len(b.NotifyChannels),
		AutomationTasks: len(b.AutomationTasks),
		HuntTasks:       len(b.HuntTasks),
		CapacityWatches: len(b.CapacityWatches),
		SshConnections:  len(b.SshConnections),
		Settings:        len(b.Settings),
		AuditLogs:       len(b.AuditLogs),
	}
}

func settingAAD(key string) (string, bool) {
	switch key {
	case SettingCFAPITokenEnc:
		return aadCFAPIToken, true
	case SettingTGBotTokenEnc:
		return aadTGBotToken, true
	case SettingTGBotWebhookSecretEnc:
		return aadTGBotWebhookSecret, true
	default:
		return "", false
	}
}

// ExportBackupSnapshot 从数据库导出全量业务快照（将受主密钥保护的凭据解密后放入待外层口令加密的载荷，
// 以便跨主密钥实例无缝迁移）。绝不导出 users 与 sessions 表。
func (s *Store) ExportBackupSnapshot(ctx context.Context, version, exportedAt string, includeAuditLogs bool) (*BackupSnapshot, error) {
	snap := &BackupSnapshot{
		Version:         version,
		ExportedAt:      exportedAt,
		Accounts:        make([]BackupAccountRecord, 0),
		Proxies:         make([]BackupProxyRecord, 0),
		NotifyChannels:  make([]BackupChannelRecord, 0),
		AutomationTasks: make([]BackupAutomationRecord, 0),
		HuntTasks:       make([]BackupHuntRecord, 0),
		CapacityWatches: make([]BackupCapacityWatchRecord, 0),
		SshConnections:  make([]BackupSSHConnectionRecord, 0),
		Settings:        make([]BackupSettingRecord, 0),
	}

	// 1. Proxies
	pRows, err := s.reader().QueryContext(ctx, `SELECT `+proxyColumns+` FROM proxies ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: 导出代理失败: %w", err)
	}
	for pRows.Next() {
		p, cipher, nonce, err := scanProxy(pRows)
		if err != nil {
			pRows.Close()
			return nil, err
		}
		var pass string
		if len(cipher) > 0 {
			plain, err := s.box.Open(cipher, nonce, p.ID)
			if err != nil {
				pRows.Close()
				return nil, fmt.Errorf("store: 导出代理 %s 密码解密失败: %w", p.ID, err)
			}
			pass = string(plain)
		}
		snap.Proxies = append(snap.Proxies, BackupProxyRecord{
			ID:        p.ID,
			Label:     p.Label,
			Scheme:    p.Scheme,
			Host:      p.Host,
			Port:      p.Port,
			Username:  p.Username,
			Password:  pass,
			Enabled:   p.Enabled,
			CreatedAt: p.CreatedAt.Unix(),
			UpdatedAt: p.UpdatedAt.Unix(),
		})
	}
	if err := pRows.Close(); err != nil {
		return nil, err
	}

	// 2. Accounts
	aRows, err := s.reader().QueryContext(ctx, `
		SELECT id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint,
		       key_ciphertext, key_nonce, default_region, compartment_ocid,
		       COALESCE(proxy_id, ''), proxy_url, enabled,
		       subscribed_regions, home_region, email, tenancy_name, payment_model,
		       created_at, updated_at
		FROM accounts ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: 导出账号失败: %w", err)
	}
	for aRows.Next() {
		var (
			rec        BackupAccountRecord
			keyCipher  []byte
			keyNonce   []byte
			legacyURL  string
			enabled    int
			regionsCSV string
		)
		if err := aRows.Scan(
			&rec.ID, &rec.Alias, &rec.Code, &rec.ColorIndex, &rec.TenancyOCID, &rec.UserOCID, &rec.Fingerprint,
			&keyCipher, &keyNonce, &rec.DefaultRegion, &rec.CompartmentOCID,
			&rec.ProxyID, &legacyURL, &enabled,
			&regionsCSV, &rec.HomeRegion, &rec.Email, &rec.TenancyName, &rec.PaymentModel,
			&rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			aRows.Close()
			return nil, err
		}
		keyPlain, err := s.box.Open(keyCipher, keyNonce, rec.ID)
		if err != nil {
			aRows.Close()
			return nil, fmt.Errorf("store: 导出账号 %s 私钥解密失败: %w", rec.ID, err)
		}
		rec.PrivateKeyPEM = string(keyPlain)
		if legacyURL != "" {
			plainURL, err := s.openText(legacyURL, aadLegacyProxyURL+rec.ID)
			if err == nil {
				rec.LegacyProxyURL = plainURL
			}
		}
		rec.Enabled = enabled != 0
		if regionsCSV != "" {
			rec.Subscribed = strings.Split(regionsCSV, ",")
		}
		snap.Accounts = append(snap.Accounts, rec)
	}
	if err := aRows.Close(); err != nil {
		return nil, err
	}

	// 3. Notification Channels
	channels, err := s.ListChannels(ctx)
	if err != nil {
		return nil, err
	}
	for _, ch := range channels {
		snap.NotifyChannels = append(snap.NotifyChannels, BackupChannelRecord{
			ID:        ch.ID,
			Kind:      ch.Kind,
			Name:      ch.Name,
			Config:    ch.Config,
			Events:    ch.Events,
			Enabled:   ch.Enabled,
			CreatedAt: ch.CreatedAt.Unix(),
			UpdatedAt: ch.UpdatedAt.Unix(),
		})
	}

	// 4. Automation Tasks
	autoTasks, err := s.ListAutomationTasks(ctx, AutomationFilter{})
	if err != nil {
		return nil, err
	}
	for _, t := range autoTasks {
		snap.AutomationTasks = append(snap.AutomationTasks, BackupAutomationRecord{
			ID:           t.ID,
			Kind:         t.Kind,
			AccountID:    t.AccountID,
			Region:       t.Region,
			InstanceID:   t.InstanceID,
			InstanceName: t.InstanceName,
			State:        t.State,
			SpecJSON:     t.SpecJSON,
			IntervalSec:  t.IntervalSec,
			Attempts:     t.Attempts,
			LastIP:       t.LastIP,
			LastMessage:  t.LastMessage,
			LastError:    t.LastError,
			NextRunAt:    t.NextRunAt,
			CreatedAt:    t.CreatedAt.Unix(),
			UpdatedAt:    t.UpdatedAt.Unix(),
		})
	}

	// 5. Hunt Tasks
	hunts, err := s.ListHuntTasks(ctx)
	if err != nil {
		return nil, err
	}
	for _, h := range hunts {
		snap.HuntTasks = append(snap.HuntTasks, BackupHuntRecord{
			ID:               h.ID,
			AccountID:        h.AccountID,
			Region:           h.Region,
			Name:             h.Name,
			Spec:             h.Spec,
			ADs:              h.ADs,
			State:            h.State,
			Attempts:         h.Attempts,
			IntervalSeconds:  h.IntervalSeconds,
			PrecheckCapacity: h.PrecheckCapacity,
			MaxAttempts:      h.MaxAttempts,
			ExpiresAt:        timeToUnix(h.ExpiresAt),
			CreatedAt:        h.CreatedAt.Unix(),
			UpdatedAt:        h.UpdatedAt.Unix(),
		})
	}

	// 6. Capacity Watches
	watches, err := s.ListCapacityWatches(ctx)
	if err != nil {
		return nil, err
	}
	for _, w := range watches {
		snap.CapacityWatches = append(snap.CapacityWatches, BackupCapacityWatchRecord{
			ID:                 w.ID,
			AccountID:          w.AccountID,
			Region:             w.Region,
			AvailabilityDomain: w.AvailabilityDomain,
			Shape:              w.Shape,
			Ocpus:              w.Ocpus,
			MemoryGB:           w.MemoryGB,
			Enabled:            w.Enabled,
			CreatedAt:          w.CreatedAt.Unix(),
			UpdatedAt:          w.UpdatedAt.Unix(),
		})
	}

	// 7. SSH Connections
	sshList, err := s.ListSshConnections(ctx)
	if err != nil {
		return nil, err
	}
	for _, item := range sshList {
		sec, err := s.GetSshConnectionSecret(ctx, item.ID)
		if err != nil {
			return nil, err
		}
		snap.SshConnections = append(snap.SshConnections, BackupSSHConnectionRecord{
			ID:         sec.ID,
			Name:       sec.Name,
			AccountID:  sec.AccountID,
			InstanceID: sec.InstanceID,
			Host:       sec.Host,
			Port:       sec.Port,
			Username:   sec.Username,
			AuthType:   sec.AuthType,
			Secret:     sec.Secret,
			Passphrase: sec.Passphrase,
			SortOrder:  sec.SortOrder,
			CreatedAt:  sec.CreatedAt.Unix(),
			UpdatedAt:  sec.UpdatedAt.Unix(),
		})
	}

	// 8. Settings（敏感项先解开，恢复时由目标实例 cryptobox 重新加密）
	rawSettings, err := s.ListRawSettings(ctx)
	if err != nil {
		return nil, err
	}
	for k, v := range rawSettings {
		val := v
		if aad, encrypted := settingAAD(k); encrypted && v != "" {
			plain, err := s.openText(v, aad)
			if err != nil {
				return nil, fmt.Errorf("store: 导出设置 %s 解密失败: %w", k, err)
			}
			val = plain
		}
		snap.Settings = append(snap.Settings, BackupSettingRecord{Key: k, Value: val})
	}

	// 9. Optional Audit Logs
	if includeAuditLogs {
		snap.AuditLogs = make([]BackupAuditRecord, 0)
		if err := s.EachAudit(ctx, AuditFilter{}, func(e AuditEntry) error {
			snap.AuditLogs = append(snap.AuditLogs, BackupAuditRecord{
				UserID:    e.UserID,
				ActorKind: e.ActorKind,
				TokenID:   e.TokenID,
				Action:    e.Action,
				AccountID: e.AccountID,
				Target:    e.Target,
				Detail:    e.Detail,
				IP:        e.IP,
				Result:    e.Result,
				CreatedAt: e.CreatedAt.Unix(),
			})
			return nil
		}); err != nil {
			return nil, err
		}
	}

	return snap, nil
}

// RestoreBackupSnapshot 在单个 SQLite 事务内原子恢复全量快照，使用当前实例 cryptobox 重新加密全部凭据。
//
// Tier 0 绝对红线：严禁删除或修改 users 表与 sessions 表，防止管理员自锁死。
func (s *Store) RestoreBackupSnapshot(ctx context.Context, snap *BackupSnapshot, mode string) (BackupCounts, error) {
	var restored BackupCounts
	if snap == nil {
		return restored, fmt.Errorf("store: 备份快照为空")
	}
	if mode != "merge" && mode != "replace" {
		return restored, fmt.Errorf("store: 不支持的恢复模式 %q", mode)
	}

	err := s.inTx(ctx, func(tx *sql.Tx) error {
		now := nowUnix()

		if mode == "replace" {
			// 按外键依赖顺序清理业务表，绝对不触碰 users / sessions / audit_logs！
			for _, tbl := range []string{
				"automation_tasks",
				"hunt_tasks",
				"capacity_watches",
				"ssh_connections",
				"notification_channels",
				"instances",
				"accounts",
				"proxies",
				"settings",
			} {
				if _, err := tx.ExecContext(ctx, `DELETE FROM `+tbl); err != nil {
					return fmt.Errorf("store: 清空表 %s 失败: %w", tbl, err)
				}
			}
		}

		// 1. Proxies
		for _, p := range snap.Proxies {
			var cipher, nonce []byte
			var err error
			if p.Password != "" {
				cipher, nonce, err = s.box.Seal([]byte(p.Password), p.ID)
				if err != nil {
					return fmt.Errorf("store: 重加密代理 %s 密码失败: %w", p.ID, err)
				}
			}
			created := p.CreatedAt
			if created == 0 {
				created = now
			}
			updated := p.UpdatedAt
			if updated == 0 {
				updated = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO proxies (id, label, scheme, host, port, username,
					pass_ciphertext, pass_nonce, enabled, last_status, created_at, updated_at)
				VALUES (?,?,?,?,?,?,?,?,?,'unknown',?,?)
				ON CONFLICT(id) DO UPDATE SET
					label=excluded.label, scheme=excluded.scheme, host=excluded.host, port=excluded.port,
					username=excluded.username, pass_ciphertext=excluded.pass_ciphertext,
					pass_nonce=excluded.pass_nonce, enabled=excluded.enabled, updated_at=excluded.updated_at`,
				p.ID, p.Label, p.Scheme, p.Host, p.Port, p.Username,
				cipher, nonce, boolToInt(p.Enabled), created, updated,
			); err != nil {
				if mode == "merge" && isUniqueViolation(err) {
					continue
				}
				return fmt.Errorf("store: 恢复代理 %s 失败: %w", p.ID, err)
			}
			restored.Proxies++
		}

		// 2. Accounts
		for _, a := range snap.Accounts {
			keyCipher, keyNonce, err := s.box.Seal([]byte(a.PrivateKeyPEM), a.ID)
			if err != nil {
				return fmt.Errorf("store: 重加密账号 %s 私钥失败: %w", a.ID, err)
			}
			var legacySealed string
			if a.LegacyProxyURL != "" {
				legacySealed, err = s.sealText(a.LegacyProxyURL, aadLegacyProxyURL+a.ID)
				if err != nil {
					return fmt.Errorf("store: 重加密账号 %s 旧代理失败: %w", a.ID, err)
				}
			}
			var proxyID any
			if strings.TrimSpace(a.ProxyID) != "" {
				proxyID = strings.TrimSpace(a.ProxyID)
			}
			created := a.CreatedAt
			if created == 0 {
				created = now
			}
			updated := a.UpdatedAt
			if updated == 0 {
				updated = now
			}
			colorIdx := a.ColorIndex
			if colorIdx < 1 || colorIdx > ColorCount {
				colorIdx = 1
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO accounts (
					id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint,
					key_ciphertext, key_nonce, default_region, compartment_ocid,
					proxy_id, proxy_url, enabled, status, status_message,
					subscribed_regions, home_region, email, tenancy_name, payment_model,
					created_at, updated_at
				) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'unchecked','',?,?,?,?,?,?,?)
				ON CONFLICT(id) DO UPDATE SET
					alias=excluded.alias, code=excluded.code, color_index=excluded.color_index,
					tenancy_ocid=excluded.tenancy_ocid, user_ocid=excluded.user_ocid,
					fingerprint=excluded.fingerprint, key_ciphertext=excluded.key_ciphertext,
					key_nonce=excluded.key_nonce, default_region=excluded.default_region,
					compartment_ocid=excluded.compartment_ocid, proxy_id=excluded.proxy_id,
					proxy_url=excluded.proxy_url, enabled=excluded.enabled,
					subscribed_regions=excluded.subscribed_regions, home_region=excluded.home_region,
					email=excluded.email, tenancy_name=excluded.tenancy_name,
					payment_model=excluded.payment_model, updated_at=excluded.updated_at`,
				a.ID, a.Alias, a.Code, colorIdx, a.TenancyOCID, a.UserOCID, a.Fingerprint,
				keyCipher, keyNonce, a.DefaultRegion, a.CompartmentOCID,
				proxyID, legacySealed, boolToInt(a.Enabled),
				strings.Join(a.Subscribed, ","), a.HomeRegion, a.Email, a.TenancyName, a.PaymentModel,
				created, updated,
			); err != nil {
				if mode == "merge" && isUniqueViolation(err) {
					continue
				}
				return fmt.Errorf("store: 恢复账号 %s 失败: %w", a.ID, err)
			}
			restored.Accounts++
		}

		// 3. Notification Channels
		for _, ch := range snap.NotifyChannels {
			sealedCfg, err := s.sealChannelConfig(ch.ID, orMap(ch.Config))
			if err != nil {
				return fmt.Errorf("store: 重加密通知渠道 %s 失败: %w", ch.ID, err)
			}
			eventsJSON, err := json.Marshal(orSlice(ch.Events))
			if err != nil {
				return err
			}
			created := ch.CreatedAt
			if created == 0 {
				created = now
			}
			updated := ch.UpdatedAt
			if updated == 0 {
				updated = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO notification_channels (id, kind, name, config, events, enabled, created_at, updated_at)
				VALUES (?,?,?,?,?,?,?,?)
				ON CONFLICT(id) DO UPDATE SET
					kind=excluded.kind, name=excluded.name, config=excluded.config,
					events=excluded.events, enabled=excluded.enabled, updated_at=excluded.updated_at`,
				ch.ID, ch.Kind, ch.Name, sealedCfg, string(eventsJSON), boolToInt(ch.Enabled), created, updated,
			); err != nil {
				return fmt.Errorf("store: 恢复通知渠道 %s 失败: %w", ch.ID, err)
			}
			restored.NotifyChannels++
		}

		// 4. Automation Tasks
		for _, t := range snap.AutomationTasks {
			if !ValidAutomationKind(t.Kind) || !ValidAutomationState(t.State) {
				continue
			}
			var accExists int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM accounts WHERE id = ?`, t.AccountID).Scan(&accExists); err != nil || accExists == 0 {
				continue
			}
			specJSON := t.SpecJSON
			if strings.TrimSpace(specJSON) == "" {
				specJSON = "{}"
			}
			created := t.CreatedAt
			if created == 0 {
				created = now
			}
			updated := t.UpdatedAt
			if updated == 0 {
				updated = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO automation_tasks (
					id, kind, account_id, region, instance_id, instance_name, state, spec_json,
					interval_sec, attempts, last_ip, last_message, last_error, next_run_at, locked_until,
					created_at, updated_at
				) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)
				ON CONFLICT(id) DO UPDATE SET
					kind=excluded.kind, account_id=excluded.account_id, region=excluded.region,
					instance_id=excluded.instance_id, instance_name=excluded.instance_name,
					state=excluded.state, spec_json=excluded.spec_json, interval_sec=excluded.interval_sec,
					next_run_at=excluded.next_run_at, locked_until=0, updated_at=excluded.updated_at`,
				t.ID, t.Kind, t.AccountID, t.Region, t.InstanceID, t.InstanceName, t.State, specJSON,
				t.IntervalSec, t.Attempts, t.LastIP, t.LastMessage, t.LastError, t.NextRunAt, created, updated,
			); err != nil {
				return fmt.Errorf("store: 恢复自动化任务 %s 失败: %w", t.ID, err)
			}
			restored.AutomationTasks++
		}

		// 5. Hunt Tasks
		for _, h := range snap.HuntTasks {
			var accExists int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM accounts WHERE id = ?`, h.AccountID).Scan(&accExists); err != nil || accExists == 0 {
				continue
			}
			sealedSpec, err := s.sealText(h.Spec, aadHuntSpec+h.ID)
			if err != nil {
				return fmt.Errorf("store: 重加密抢机任务 %s 失败: %w", h.ID, err)
			}
			state := h.State
			if state == "" {
				state = HuntPaused
			}
			created := h.CreatedAt
			if created == 0 {
				created = now
			}
			updated := h.UpdatedAt
			if updated == 0 {
				updated = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO hunt_tasks (
					id, account_id, region, name, spec, ads, state, attempts, interval_seconds,
					precheck_capacity, last_class, last_error, last_ad, last_try_at, next_at,
					instance_id, max_attempts, expires_at, created_at, updated_at
				) VALUES (?,?,?,?,?,?,?,?,?,?,'','','',0,?,'',?,?,?,?)
				ON CONFLICT(id) DO UPDATE SET
					account_id=excluded.account_id, region=excluded.region, name=excluded.name,
					spec=excluded.spec, ads=excluded.ads, state=excluded.state,
					interval_seconds=excluded.interval_seconds, precheck_capacity=excluded.precheck_capacity,
					max_attempts=excluded.max_attempts, expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
				h.ID, h.AccountID, h.Region, h.Name, sealedSpec, h.ADs, state, h.Attempts, h.IntervalSeconds,
				boolToInt(h.PrecheckCapacity), now, h.MaxAttempts, h.ExpiresAt, created, updated,
			); err != nil {
				if isUniqueViolation(err) {
					// 合并模式下若同账号已有运行中任务，以 paused 安全落库，避免打断事务。
					if _, err2 := tx.ExecContext(ctx, `
						INSERT OR REPLACE INTO hunt_tasks (
							id, account_id, region, name, spec, ads, state, attempts, interval_seconds,
							precheck_capacity, last_class, last_error, last_ad, last_try_at, next_at,
							instance_id, max_attempts, expires_at, created_at, updated_at
						) VALUES (?,?,?,?,?,?,?,?,?,?,'','','',0,?,'',?,?,?,?)`,
						h.ID, h.AccountID, h.Region, h.Name, sealedSpec, h.ADs, HuntPaused, h.Attempts, h.IntervalSeconds,
						boolToInt(h.PrecheckCapacity), now, h.MaxAttempts, h.ExpiresAt, created, updated,
					); err2 != nil {
						return fmt.Errorf("store: 恢复抢机任务 %s 失败: %w", h.ID, err2)
					}
				} else {
					return fmt.Errorf("store: 恢复抢机任务 %s 失败: %w", h.ID, err)
				}
			}
			restored.HuntTasks++
		}

		// 6. Capacity Watches
		for _, w := range snap.CapacityWatches {
			var accExists int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM accounts WHERE id = ?`, w.AccountID).Scan(&accExists); err != nil || accExists == 0 {
				continue
			}
			created := w.CreatedAt
			if created == 0 {
				created = now
			}
			updated := w.UpdatedAt
			if updated == 0 {
				updated = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO capacity_watches (
					id, account_id, region, availability_domain, shape, ocpus, memory_gb,
					enabled, last_status, last_count, last_error, last_checked_at, last_changed_at,
					created_at, updated_at
				) VALUES (?,?,?,?,?,?,?,?,'',0,'',0,0,?,?)
				ON CONFLICT(account_id, availability_domain, shape, ocpus, memory_gb)
				DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at`,
				w.ID, w.AccountID, w.Region, w.AvailabilityDomain, w.Shape, w.Ocpus, w.MemoryGB,
				boolToInt(w.Enabled), created, updated,
			); err != nil {
				return fmt.Errorf("store: 恢复容量守候 %s 失败: %w", w.ID, err)
			}
			restored.CapacityWatches++
		}

		// 7. SSH Connections
		for _, c := range snap.SshConnections {
			if !ValidSSHAuthType(c.AuthType) {
				continue
			}
			var secCipher, secNonce, passCipher, passNonce []byte
			var err error
			if c.Secret != "" {
				secCipher, secNonce, err = s.box.Seal([]byte(c.Secret), aadSSHSecret+c.ID)
				if err != nil {
					return fmt.Errorf("store: 重加密 SSH 连接 %s 凭据失败: %w", c.ID, err)
				}
			}
			if c.AuthType == SSHAuthKey && c.Passphrase != "" {
				passCipher, passNonce, err = s.box.Seal([]byte(c.Passphrase), aadSSHPassphrase+c.ID)
				if err != nil {
					return fmt.Errorf("store: 重加密 SSH 连接 %s 口令失败: %w", c.ID, err)
				}
			}
			created := c.CreatedAt
			if created == 0 {
				created = now
			}
			updated := c.UpdatedAt
			if updated == 0 {
				updated = now
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO ssh_connections (
					id, name, account_id, instance_id, host, port, username, auth_type,
					secret_cipher, secret_nonce, pass_cipher, pass_nonce, sort_order,
					created_at, updated_at
				) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
				ON CONFLICT(id) DO UPDATE SET
					name=excluded.name, account_id=excluded.account_id, instance_id=excluded.instance_id,
					host=excluded.host, port=excluded.port, username=excluded.username,
					auth_type=excluded.auth_type, secret_cipher=excluded.secret_cipher,
					secret_nonce=excluded.secret_nonce, pass_cipher=excluded.pass_cipher,
					pass_nonce=excluded.pass_nonce, sort_order=excluded.sort_order,
					updated_at=excluded.updated_at`,
				c.ID, c.Name, c.AccountID, c.InstanceID, c.Host, c.Port, c.Username, c.AuthType,
				secCipher, secNonce, passCipher, passNonce, c.SortOrder, created, updated,
			); err != nil {
				return fmt.Errorf("store: 恢复 SSH 连接 %s 失败: %w", c.ID, err)
			}
			restored.SshConnections++
		}

		// 8. Settings（敏感键值使用目标实例 cryptobox 重新加密）
		for _, kv := range snap.Settings {
			val := kv.Value
			if aad, encrypted := settingAAD(kv.Key); encrypted && val != "" {
				var err error
				val, err = s.sealText(val, aad)
				if err != nil {
					return fmt.Errorf("store: 重加密设置 %s 失败: %w", kv.Key, err)
				}
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
				ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
				kv.Key, val, now,
			); err != nil {
				return fmt.Errorf("store: 恢复设置 %s 失败: %w", kv.Key, err)
			}
			restored.Settings++
		}

		// 9. Optional Audit Logs（只追加不清空，保持审计不可变）
		for _, a := range snap.AuditLogs {
			created := a.CreatedAt
			if created == 0 {
				created = now
			}
			actorKind := a.ActorKind
			if actorKind == "" {
				actorKind = ActorKindSession
			}
			result := a.Result
			if result == "" {
				result = ResultOK
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO audit_logs (user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at)
				VALUES (?,?,?,?,?,?,?,?,?,?)`,
				a.UserID, actorKind, a.TokenID, a.Action, a.AccountID, a.Target, a.Detail, a.IP, result, created,
			); err != nil {
				return fmt.Errorf("store: 恢复审计日志失败: %w", err)
			}
			restored.AuditLogs++
		}

		return nil
	})
	if err != nil {
		return BackupCounts{}, err
	}
	return restored, nil
}
