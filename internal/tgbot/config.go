// Package tgbot 实现 Telegram Bot 双向指令引擎、Inline Keyboard 交互、高危二次确认防重放与每日播报调度。
package tgbot

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"ocicore/internal/store"
)

const (
	ModePolling = "polling"
	ModeWebhook = "webhook"

	DefaultDailyReportHour     = 9
	DefaultDailyReportTimezone = "Asia/Shanghai"
)

// ErrInvalidConfig 表示 Telegram Bot 配置参数非法。
var ErrInvalidConfig = errors.New("tgbot: 无效的机器人配置")

// StoredConfig 是从 store 读取的完整配置（含内存态解密凭据，绝不直接序列化返回给客户端）。
type StoredConfig struct {
	Enabled             bool
	Mode                string
	BotToken            string
	WebhookURL          string
	WebhookSecret       string
	ChatIDs             []string
	ProxyID             string
	DailyReportEnabled  bool
	DailyReportHour     int
	DailyReportTimezone string
}

// ConfigDTO 是返回给前端的脱敏配置与运行状态视图。
type ConfigDTO struct {
	Enabled             bool     `json:"enabled"`
	Mode                string   `json:"mode"`
	HasBotToken         bool     `json:"hasBotToken"`
	TokenHint           string   `json:"tokenHint"`
	WebhookURL          string   `json:"webhookUrl"`
	HasWebhookSecret    bool     `json:"hasWebhookSecret"`
	ChatIDs             []string `json:"chatIds"`
	ProxyID             string   `json:"proxyId"`
	Running             bool     `json:"running"`
	LastUpdateAt        string   `json:"lastUpdateAt"`
	LastError           string   `json:"lastError"`
	DailyReportEnabled  bool     `json:"dailyReportEnabled"`
	DailyReportHour     int      `json:"dailyReportHour"`
	DailyReportTimezone string   `json:"dailyReportTimezone"`
}

// ConfigUpdate 描述 PUT /api/tgbot/config 的增量或全量更新输入。
type ConfigUpdate struct {
	Enabled             bool
	Mode                string
	BotToken            string
	ClearBotToken       bool
	WebhookURL          string
	WebhookSecret       string
	ChatIDs             []string
	ProxyID             string
	DailyReportEnabled  bool
	DailyReportHour     int
	DailyReportTimezone string
}

// RuntimeStatus 描述 Bot 引擎当前内存运行状态。
type RuntimeStatus struct {
	Running      bool
	LastUpdateAt time.Time
	LastError    string
}

// TokenHint 返回脱敏后的 Bot Token 提示串。
func TokenHint(token string) string {
	t := strings.TrimSpace(token)
	if t == "" {
		return ""
	}
	runes := []rune(t)
	if len(runes) <= 8 {
		return "••••••••"
	}
	return string(runes[:4]) + "••••" + string(runes[len(runes)-4:])
}

// ScrubToken 从错误字符串中清除明文 Bot Token，避免回显或写入日志。
func ScrubToken(msg, token string) string {
	if msg == "" {
		return ""
	}
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[REDACTED_TOKEN]")
	}
	return msg
}

// NormalizeChatIDs 清洗并去重白名单 chatIds。
func NormalizeChatIDs(raw []string) []string {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		id := strings.TrimSpace(item)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

// LoadConfig 从 store 读取 Telegram Bot 与每日播报配置。
func LoadConfig(ctx context.Context, st *store.Store) (StoredConfig, error) {
	cfg := StoredConfig{
		Mode:                ModePolling,
		ChatIDs:             []string{},
		DailyReportHour:     DefaultDailyReportHour,
		DailyReportTimezone: DefaultDailyReportTimezone,
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingTGBotEnabled); err != nil {
		return cfg, err
	} else if ok {
		cfg.Enabled = v == "true"
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingTGBotMode); err != nil {
		return cfg, err
	} else if ok && (v == ModePolling || v == ModeWebhook) {
		cfg.Mode = v
	}
	if tok, err := st.GetTGBotToken(ctx); err != nil {
		return cfg, err
	} else {
		cfg.BotToken = tok
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingTGBotWebhookURL); err != nil {
		return cfg, err
	} else if ok {
		cfg.WebhookURL = strings.TrimSpace(v)
	}
	if sec, err := st.GetTGBotWebhookSecret(ctx); err != nil {
		return cfg, err
	} else {
		cfg.WebhookSecret = sec
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingTGBotChatIDs); err != nil {
		return cfg, err
	} else if ok && strings.TrimSpace(v) != "" {
		var list []string
		if err := json.Unmarshal([]byte(v), &list); err == nil {
			cfg.ChatIDs = NormalizeChatIDs(list)
		}
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingTGBotProxyID); err != nil {
		return cfg, err
	} else if ok {
		cfg.ProxyID = strings.TrimSpace(v)
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingReportDailyEnabled); err != nil {
		return cfg, err
	} else if ok {
		cfg.DailyReportEnabled = v == "true"
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingReportDailyHour); err != nil {
		return cfg, err
	} else if ok {
		if h, err := strconv.Atoi(v); err == nil && h >= 0 && h <= 23 {
			cfg.DailyReportHour = h
		}
	}
	if v, ok, err := st.GetSetting(ctx, store.SettingReportDailyTimezone); err != nil {
		return cfg, err
	} else if ok && strings.TrimSpace(v) != "" {
		cfg.DailyReportTimezone = strings.TrimSpace(v)
	}
	return cfg, nil
}

// SaveConfig 校验并保存 Telegram Bot 与每日播报配置（加密存储 Token 与 Webhook Secret）。
func SaveConfig(ctx context.Context, st *store.Store, up ConfigUpdate) (StoredConfig, error) {
	mode := strings.TrimSpace(up.Mode)
	if mode == "" {
		mode = ModePolling
	}
	if mode != ModePolling && mode != ModeWebhook {
		return StoredConfig{}, fmt.Errorf("%w: mode 必须为 polling 或 webhook", ErrInvalidConfig)
	}
	if up.DailyReportHour < 0 || up.DailyReportHour > 23 {
		return StoredConfig{}, fmt.Errorf("%w: dailyReportHour 必须在 0–23 之间", ErrInvalidConfig)
	}
	tz := strings.TrimSpace(up.DailyReportTimezone)
	if tz == "" {
		tz = DefaultDailyReportTimezone
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return StoredConfig{}, fmt.Errorf("%w: 无效的时区 %q", ErrInvalidConfig, tz)
	}

	webhookURL := strings.TrimSpace(up.WebhookURL)
	if webhookURL != "" && !strings.HasPrefix(webhookURL, "https://") && !strings.HasPrefix(webhookURL, "http://") {
		return StoredConfig{}, fmt.Errorf("%w: webhookUrl 必须以 http:// 或 https:// 开头", ErrInvalidConfig)
	}

	proxyID := strings.TrimSpace(up.ProxyID)
	if proxyID != "" {
		if _, err := st.GetProxy(ctx, proxyID); err != nil {
			return StoredConfig{}, fmt.Errorf("%w: 指定的代理不存在", ErrInvalidConfig)
		}
	}

	cur, err := LoadConfig(ctx, st)
	if err != nil {
		return StoredConfig{}, err
	}

	effToken := cur.BotToken
	if up.ClearBotToken {
		effToken = ""
	} else if t := strings.TrimSpace(up.BotToken); t != "" {
		effToken = t
	}

	chatIDs := NormalizeChatIDs(up.ChatIDs)

	// 场景 A：切回 Long-Polling 时强制剥离 Webhook 脏字段。
	var effSecret string
	if mode == ModePolling {
		webhookURL = ""
		effSecret = ""
	} else {
		effSecret = cur.WebhookSecret
		if s := strings.TrimSpace(up.WebhookSecret); s != "" {
			effSecret = s
		} else if effSecret == "" {
			// 启用 Webhook 模式但未填 secret 时自动生成高熵密钥，防止未验签回调暴露。
			buf := make([]byte, 24)
			if _, err := rand.Read(buf); err == nil {
				effSecret = hex.EncodeToString(buf)
			}
		}
	}

	// 同源硬拦截：启用双向控制或每日定时播报前必须具备有效 Bot Token 与至少一个白名单 Chat ID。
	if up.Enabled {
		if effToken == "" {
			return StoredConfig{}, fmt.Errorf("%w: 启用 Telegram Bot 前必须配置 Bot Token", ErrInvalidConfig)
		}
		if len(chatIDs) == 0 {
			return StoredConfig{}, fmt.Errorf("%w: 启用 Telegram Bot 前必须至少配置一个授权 Chat ID 白名单", ErrInvalidConfig)
		}
		if mode == ModeWebhook && webhookURL == "" {
			return StoredConfig{}, fmt.Errorf("%w: Webhook 模式下必须配置 webhookUrl", ErrInvalidConfig)
		}
	}
	if up.DailyReportEnabled {
		if effToken == "" {
			return StoredConfig{}, fmt.Errorf("%w: 开启每日定时播报前必须配置 Bot Token", ErrInvalidConfig)
		}
		if len(chatIDs) == 0 {
			return StoredConfig{}, fmt.Errorf("%w: 开启每日定时播报前必须至少配置一个授权 Chat ID 白名单", ErrInvalidConfig)
		}
	}

	chatIDsJSON, err := json.Marshal(chatIDs)
	if err != nil {
		return StoredConfig{}, err
	}

	if err := st.SetSetting(ctx, store.SettingTGBotEnabled, strconv.FormatBool(up.Enabled)); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingTGBotMode, mode); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetTGBotToken(ctx, effToken); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingTGBotWebhookURL, webhookURL); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetTGBotWebhookSecret(ctx, effSecret); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingTGBotChatIDs, string(chatIDsJSON)); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingTGBotProxyID, proxyID); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingReportDailyEnabled, strconv.FormatBool(up.DailyReportEnabled)); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingReportDailyHour, strconv.Itoa(up.DailyReportHour)); err != nil {
		return StoredConfig{}, err
	}
	if err := st.SetSetting(ctx, store.SettingReportDailyTimezone, tz); err != nil {
		return StoredConfig{}, err
	}

	return LoadConfig(ctx, st)
}

// ToDTO 构造脱敏后的配置与运行态 DTO。
func (c StoredConfig) ToDTO(rt RuntimeStatus) ConfigDTO {
	lastUpd := ""
	if !rt.LastUpdateAt.IsZero() {
		lastUpd = rt.LastUpdateAt.UTC().Format(time.RFC3339)
	}
	chatIDs := c.ChatIDs
	if chatIDs == nil {
		chatIDs = []string{}
	}
	return ConfigDTO{
		Enabled:             c.Enabled,
		Mode:                c.Mode,
		HasBotToken:         c.BotToken != "",
		TokenHint:           TokenHint(c.BotToken),
		WebhookURL:          c.WebhookURL,
		HasWebhookSecret:    c.WebhookSecret != "",
		ChatIDs:             chatIDs,
		ProxyID:             c.ProxyID,
		Running:             rt.Running,
		LastUpdateAt:        lastUpd,
		LastError:           ScrubToken(rt.LastError, c.BotToken),
		DailyReportEnabled:  c.DailyReportEnabled,
		DailyReportHour:     c.DailyReportHour,
		DailyReportTimezone: c.DailyReportTimezone,
	}
}
