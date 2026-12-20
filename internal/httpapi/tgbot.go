package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/store"
	"ocicore/internal/tgbot"
)

const tgWebhookSecretHeader = "X-Telegram-Bot-Api-Secret-Token"

// GET /api/tgbot/config
func (s *Server) handleGetTGBotConfig(w http.ResponseWriter, r *http.Request) {
	cfg, err := tgbot.LoadConfig(r.Context(), s.st)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cfg.ToDTO(s.tgbot.Status()))
}

type updateTGBotConfigRequest struct {
	Enabled             bool     `json:"enabled"`
	Mode                string   `json:"mode"`
	BotToken            string   `json:"botToken"`
	ClearBotToken       bool     `json:"clearBotToken"`
	WebhookURL          string   `json:"webhookUrl"`
	WebhookSecret       string   `json:"webhookSecret"`
	ChatIDs             []string `json:"chatIds"`
	ProxyID             string   `json:"proxyId"`
	DailyReportEnabled  bool     `json:"dailyReportEnabled"`
	DailyReportHour     int      `json:"dailyReportHour"`
	DailyReportTimezone string   `json:"dailyReportTimezone"`
	AdminPassword       string   `json:"admin_password"`
	AdminPasswordCamel  string   `json:"adminPassword"`
}

func (r updateTGBotConfigRequest) adminPassword() string {
	if r.AdminPassword != "" {
		return r.AdminPassword
	}
	return r.AdminPasswordCamel
}

// PUT /api/tgbot/config（Tier 2 验密）
func (s *Server) handleUpdateTGBotConfig(w http.ResponseWriter, r *http.Request) {
	var req updateTGBotConfigRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.VerifyAdminPassword(w, r, req.adminPassword()) {
		return
	}

	saved, err := tgbot.SaveConfig(r.Context(), s.st, tgbot.ConfigUpdate{
		Enabled:             req.Enabled,
		Mode:                req.Mode,
		BotToken:            req.BotToken,
		ClearBotToken:       req.ClearBotToken,
		WebhookURL:          req.WebhookURL,
		WebhookSecret:       req.WebhookSecret,
		ChatIDs:             req.ChatIDs,
		ProxyID:             req.ProxyID,
		DailyReportEnabled:  req.DailyReportEnabled,
		DailyReportHour:     req.DailyReportHour,
		DailyReportTimezone: req.DailyReportTimezone,
	})
	if err != nil {
		if errors.Is(err, tgbot.ErrInvalidConfig) {
			writeError(w, http.StatusUnprocessableEntity, "invalid_tgbot_config", err.Error())
			return
		}
		writeStoreError(w, err)
		return
	}

	s.tgbot.Reload()

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "tgbot_config_update",
		Target:    "tgbot",
		Detail: fmt.Sprintf("enabled=%v mode=%s chats=%d daily=%v hour=%d tz=%s",
			saved.Enabled, saved.Mode, len(saved.ChatIDs),
			saved.DailyReportEnabled, saved.DailyReportHour, saved.DailyReportTimezone),
		IP: s.clientIP(r),
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"config": saved.ToDTO(s.tgbot.Status()),
	})
}

// POST /api/tgbot/test
func (s *Server) handleTestTGBot(w http.ResponseWriter, r *http.Request) {
	var req tgbot.TestRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	res, err := s.tgbot.Test(ctx, req)
	if err != nil {
		writeError(w, http.StatusBadGateway, "tgbot_test_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// POST /api/tgbot/webhook（公开入口：常量时间校验 X-Telegram-Bot-Api-Secret-Token；未启用或非 webhook 模式返回 404）
func (s *Server) handleTGBotWebhook(w http.ResponseWriter, r *http.Request) {
	provided := strings.TrimSpace(r.Header.Get(tgWebhookSecretHeader))
	active, valid, err := s.tgbot.VerifyWebhookSecret(r.Context(), provided)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if !active {
		writeError(w, http.StatusNotFound, "webhook_disabled", "Telegram Bot Webhook 未启用")
		return
	}
	if !valid {
		writeError(w, http.StatusForbidden, "invalid_webhook_secret", "Webhook Secret 校验失败")
		return
	}

	var upd tgbot.Update
	if !decodeJSONLenient(w, r, &upd, 1<<20) {
		return
	}
	if err := s.tgbot.HandleUpdate(r.Context(), upd); err != nil {
		writeError(w, http.StatusBadGateway, "tgbot_handle_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// POST /api/tgbot/daily-report/run
func (s *Server) handleRunDailyReport(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	sent, report, err := s.tgbot.SendDailyReport(ctx)
	if err != nil {
		writeError(w, http.StatusBadGateway, "tgbot_daily_report_failed", err.Error())
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID:    user.ID,
		ActorKind: store.ActorKindSession,
		Action:    "tgbot_daily_report",
		Target:    "tgbot",
		Detail:    fmt.Sprintf("sent=%d", sent),
		IP:        s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"sent":   sent,
		"report": report,
	})
}

// RunTGBot 启动 Telegram Bot 后台轮询与每日播报调度循环，供 cmd/server 挂入统一生命周期。
func (s *Server) RunTGBot(ctx context.Context) {
	if s.tgbot == nil {
		return
	}
	s.tgbot.Run(ctx)
}
