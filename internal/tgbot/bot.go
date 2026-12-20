package tgbot

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

const (
	defaultAPIBaseURL  = "https://api.telegram.org"
	defaultConfirmTTL  = 60 * time.Second
	defaultPollTimeout = 20 // Telegram getUpdates 长轮询秒数
)

// Deps 是构造 Telegram Bot 引擎所需的依赖。
type Deps struct {
	Store          *store.Store
	InstanceAction func(ctx context.Context, instanceID, action string) (string, error)
	ChangeIP       func(ctx context.Context, instanceID string) (string, error)
	TrafficSummary func(ctx context.Context) (string, error)
	WebSSHEnabled  func(ctx context.Context) bool

	AllowPrivateProxy bool
	ProxyAllowedNets  []*net.IPNet

	// 以下钩子仅供测试替换端点与计时参数，生产环境保持零值。
	APIBaseURL   string
	HTTPClient   *http.Client
	PollInterval time.Duration
	ConfirmTTL   time.Duration
}

// Update 是 Telegram Bot API 推送或轮询返回的更新事件。
type Update struct {
	UpdateID      int64          `json:"update_id"`
	Message       *Message       `json:"message,omitempty"`
	CallbackQuery *CallbackQuery `json:"callback_query,omitempty"`
}

// Message 是 Telegram 文本消息。
type Message struct {
	MessageID int64  `json:"message_id"`
	Chat      Chat   `json:"chat"`
	From      *User  `json:"from,omitempty"`
	Text      string `json:"text"`
}

// Chat 是 Telegram 会话标识。
type Chat struct {
	ID int64 `json:"id"`
}

// User 是 Telegram 发送者信息。
type User struct {
	ID       int64  `json:"id"`
	Username string `json:"username,omitempty"`
}

// CallbackQuery 是 Inline Keyboard 按钮点击回调。
type CallbackQuery struct {
	ID      string   `json:"id"`
	From    User     `json:"from"`
	Message *Message `json:"message,omitempty"`
	Data    string   `json:"data"`
}

// InlineKeyboardButton 是单个 Inline 按钮。
type InlineKeyboardButton struct {
	Text         string `json:"text"`
	CallbackData string `json:"callback_data,omitempty"`
}

// InlineKeyboardMarkup 是 Inline 按钮矩阵。
type InlineKeyboardMarkup struct {
	InlineKeyboard [][]InlineKeyboardButton `json:"inline_keyboard"`
}

// TestRequest 是 POST /api/tgbot/test 的可选草稿参数。
type TestRequest struct {
	BotToken string   `json:"botToken"`
	ChatIDs  []string `json:"chatIds"`
	ProxyID  string   `json:"proxyId"`
}

// TestResult 是测试卡片发送结果。
type TestResult struct {
	OK          bool   `json:"ok"`
	Sent        int    `json:"sent"`
	BotUsername string `json:"botUsername"`
}

type pendingConfirmation struct {
	ChatID       string
	Action       string // start | stop | softstop | reset | softreset | change_ip
	InstanceID   string
	InstanceName string
	ExpiresAt    time.Time
}

// Engine 是 Telegram Bot 双向指令与每日播报引擎。
type Engine struct {
	deps Deps

	mu           sync.Mutex
	running      bool
	lastUpdateAt time.Time
	lastError    string
	offset       int64
	lastDailyDay string

	confirmMu sync.Mutex
	confirms  map[string]pendingConfirmation

	reloadCh chan struct{}
}

// New 创建 Telegram Bot 引擎。
func New(deps Deps) *Engine {
	if deps.APIBaseURL == "" {
		deps.APIBaseURL = defaultAPIBaseURL
	}
	if deps.ConfirmTTL <= 0 {
		deps.ConfirmTTL = defaultConfirmTTL
	}
	if deps.PollInterval <= 0 {
		deps.PollInterval = 2 * time.Second
	}
	return &Engine{
		deps:     deps,
		confirms: make(map[string]pendingConfirmation),
		reloadCh: make(chan struct{}, 1),
	}
}

// Reload 通知后台循环立刻重新读取数据库中的 Bot 配置。
func (e *Engine) Reload() {
	select {
	case e.reloadCh <- struct{}{}:
	default:
	}
}

// Status 返回当前运行状态快照。
func (e *Engine) Status() RuntimeStatus {
	e.mu.Lock()
	defer e.mu.Unlock()
	return RuntimeStatus{
		Running:      e.running,
		LastUpdateAt: e.lastUpdateAt,
		LastError:    e.lastError,
	}
}

func (e *Engine) setRunning(v bool) {
	e.mu.Lock()
	e.running = v
	e.mu.Unlock()
}

func (e *Engine) recordError(err error, token string) {
	e.mu.Lock()
	if err == nil {
		e.lastError = ""
	} else {
		e.lastError = ScrubToken(err.Error(), token)
	}
	e.mu.Unlock()
}

func (e *Engine) touchUpdate() {
	e.mu.Lock()
	e.lastUpdateAt = time.Now().UTC()
	e.lastError = ""
	e.mu.Unlock()
}

// Run 启动 Bot 轮询循环与每日播报调度。未配置或关闭时静默空转，零报错降级；
// 收到 ctx.Done() 时优雅退出。
func (e *Engine) Run(ctx context.Context) {
	defer e.setRunning(false)

	dailyTicker := time.NewTicker(time.Minute)
	defer dailyTicker.Stop()

	for {
		if ctx.Err() != nil {
			return
		}
		cfg, err := LoadConfig(ctx, e.deps.Store)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			e.recordError(err, "")
			if !waitOrReload(ctx, e.reloadCh, 10*time.Second) {
				return
			}
			continue
		}

		// 检查是否到达每日播报时间点。
		e.maybeRunDailyReport(ctx, cfg)

		// 未配置或未启用：平滑降级，不打印任何错误日志，静默等待配置变更或定时检查。
		if !cfg.Enabled || cfg.BotToken == "" {
			e.setRunning(false)
			e.recordError(nil, "")
			select {
			case <-ctx.Done():
				return
			case <-e.reloadCh:
			case <-dailyTicker.C:
			}
			continue
		}

		// Webhook 模式下不需要后台 getUpdates，只需标记 running 并负责每日播报。
		if cfg.Mode == ModeWebhook {
			e.setRunning(true)
			select {
			case <-ctx.Done():
				return
			case <-e.reloadCh:
			case <-dailyTicker.C:
			}
			continue
		}

		// Long-Polling 模式。
		e.setRunning(true)
		if err := e.pollOnce(ctx, cfg); err != nil {
			if ctx.Err() != nil {
				return
			}
			e.recordError(err, cfg.BotToken)
			if !waitOrReload(ctx, e.reloadCh, e.deps.PollInterval) {
				return
			}
			continue
		}
		if !waitOrReload(ctx, e.reloadCh, 200*time.Millisecond) {
			return
		}
	}
}

func waitOrReload(ctx context.Context, reloadCh <-chan struct{}, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-reloadCh:
		return true
	case <-t.C:
		return true
	}
}

func (e *Engine) maybeRunDailyReport(ctx context.Context, cfg StoredConfig) {
	if !cfg.DailyReportEnabled || cfg.BotToken == "" || len(cfg.ChatIDs) == 0 {
		return
	}
	loc, err := time.LoadLocation(cfg.DailyReportTimezone)
	if err != nil {
		loc = time.UTC
	}
	now := time.Now().In(loc)
	dayKey := now.Format("2006-01-02")
	if now.Hour() != cfg.DailyReportHour {
		return
	}

	e.mu.Lock()
	already := e.lastDailyDay == dayKey
	if !already {
		e.lastDailyDay = dayKey
	}
	e.mu.Unlock()
	if already {
		return
	}

	if _, _, err := e.SendDailyReport(ctx); err != nil {
		slog.Warn("Telegram 每日播报发送失败", "err", ScrubToken(err.Error(), cfg.BotToken))
	}
}

func (e *Engine) pollOnce(ctx context.Context, cfg StoredConfig) error {
	e.mu.Lock()
	offset := e.offset
	e.mu.Unlock()

	timeoutSec := defaultPollTimeout
	if e.deps.HTTPClient != nil {
		timeoutSec = 1
	}
	params := map[string]any{
		"offset":          offset,
		"timeout":         timeoutSec,
		"allowed_updates": []string{"message", "callback_query"},
	}
	var updates []Update
	pollCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec+10)*time.Second)
	defer cancel()

	if err := e.callAPI(pollCtx, cfg.BotToken, cfg.ProxyID, "getUpdates", params, &updates); err != nil {
		return err
	}

	for _, u := range updates {
		e.mu.Lock()
		if u.UpdateID >= e.offset {
			e.offset = u.UpdateID + 1
		}
		e.mu.Unlock()

		if err := e.HandleUpdateWithConfig(ctx, cfg, u); err != nil {
			slog.Warn("处理 Telegram 更新失败", "update_id", u.UpdateID, "err", ScrubToken(err.Error(), cfg.BotToken))
		}
	}
	return nil
}

// VerifyWebhookSecret 以常量时间校验 Telegram Webhook Secret Token，并检查是否已启用 webhook 模式。
func (e *Engine) VerifyWebhookSecret(ctx context.Context, provided string) (webhookActive bool, secretValid bool, err error) {
	cfg, err := LoadConfig(ctx, e.deps.Store)
	if err != nil {
		return false, false, err
	}
	if !cfg.Enabled || cfg.Mode != ModeWebhook {
		return false, false, nil
	}
	if cfg.WebhookSecret == "" || provided == "" {
		return true, false, nil
	}
	ok := subtle.ConstantTimeCompare([]byte(cfg.WebhookSecret), []byte(provided)) == 1
	return true, ok, nil
}

// HandleUpdate 加载最新配置并分发单条 Telegram Update（供 Webhook 入口直接调用）。
func (e *Engine) HandleUpdate(ctx context.Context, upd Update) error {
	cfg, err := LoadConfig(ctx, e.deps.Store)
	if err != nil {
		return err
	}
	return e.HandleUpdateWithConfig(ctx, cfg, upd)
}

// HandleUpdateWithConfig 在已加载配置下处理消息或回调，严格拦截非白名单 chatId。
func (e *Engine) HandleUpdateWithConfig(ctx context.Context, cfg StoredConfig, upd Update) error {
	if !cfg.Enabled || cfg.BotToken == "" {
		return nil
	}
	e.touchUpdate()

	if upd.Message != nil {
		chatID := strconv.FormatInt(upd.Message.Chat.ID, 10)
		if !isAllowedChat(cfg.ChatIDs, chatID) {
			slog.Warn("拦截非白名单 Telegram Chat 消息", "chat_id", chatID)
			return nil
		}
		return e.handleCommand(ctx, cfg, chatID, upd.Message.Text)
	}

	if upd.CallbackQuery != nil {
		var chatID string
		if upd.CallbackQuery.Message != nil {
			chatID = strconv.FormatInt(upd.CallbackQuery.Message.Chat.ID, 10)
		} else {
			chatID = strconv.FormatInt(upd.CallbackQuery.From.ID, 10)
		}
		if !isAllowedChat(cfg.ChatIDs, chatID) {
			slog.Warn("拦截非白名单 Telegram CallbackQuery", "chat_id", chatID)
			return nil
		}
		return e.handleCallback(ctx, cfg, chatID, upd.CallbackQuery)
	}
	return nil
}

func isAllowedChat(whitelist []string, chatID string) bool {
	if len(whitelist) == 0 || chatID == "" {
		return false
	}
	for _, id := range whitelist {
		if id == chatID {
			return true
		}
	}
	return false
}

func (e *Engine) handleCommand(ctx context.Context, cfg StoredConfig, chatID, rawText string) error {
	fields := strings.Fields(strings.TrimSpace(rawText))
	if len(fields) == 0 {
		return nil
	}
	cmd := strings.ToLower(fields[0])
	if idx := strings.IndexByte(cmd, '@'); idx > 0 {
		cmd = cmd[:idx]
	}

	switch cmd {
	case "/start", "/menu":
		text := "🤖 *CF-OCI 控制台机器人*\n请选择要查看或执行的功能："
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, mainMenuKeyboard())
	case "/accounts":
		text, err := e.formatAccounts(ctx)
		if err != nil {
			return err
		}
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, mainMenuKeyboard())
	case "/instances":
		text, kb, err := e.formatInstances(ctx)
		if err != nil {
			return err
		}
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, kb)
	case "/tasks":
		text, err := e.formatTasks(ctx)
		if err != nil {
			return err
		}
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, mainMenuKeyboard())
	case "/traffic":
		text, err := e.formatTraffic(ctx)
		if err != nil {
			return err
		}
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, mainMenuKeyboard())
	case "/status":
		text, err := e.formatStatus(ctx)
		if err != nil {
			return err
		}
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, mainMenuKeyboard())
	default:
		text := "未识别指令。可用指令：/menu /accounts /instances /tasks /traffic /status"
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, text, mainMenuKeyboard())
	}
}

func (e *Engine) handleCallback(ctx context.Context, cfg StoredConfig, chatID string, cq *CallbackQuery) error {
	data := strings.TrimSpace(cq.Data)
	_ = e.answerCallback(ctx, cfg.BotToken, cfg.ProxyID, cq.ID, "")

	switch {
	case data == "menu:root":
		return e.handleCommand(ctx, cfg, chatID, "/menu")
	case data == "menu:accounts":
		return e.handleCommand(ctx, cfg, chatID, "/accounts")
	case data == "menu:instances":
		return e.handleCommand(ctx, cfg, chatID, "/instances")
	case data == "menu:tasks":
		return e.handleCommand(ctx, cfg, chatID, "/tasks")
	case data == "menu:traffic":
		return e.handleCommand(ctx, cfg, chatID, "/traffic")
	case data == "menu:status":
		return e.handleCommand(ctx, cfg, chatID, "/status")
	case data == "menu:daily":
		report, err := e.BuildDailyReport(ctx)
		if err != nil {
			return err
		}
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, report, mainMenuKeyboard())

	case strings.HasPrefix(data, "act:"):
		// act:<action>:<instanceId> -> 强制生成 60s 一次性防重放确认按钮，绝不直接执行破坏性动作！
		parts := strings.SplitN(data, ":", 3)
		if len(parts) != 3 {
			return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, "无效的操作指令", nil)
		}
		action := strings.ToLower(strings.TrimSpace(parts[1]))
		instanceID := strings.TrimSpace(parts[2])
		if !isDestructiveAction(action) || instanceID == "" {
			return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, "不支持的实例操作", nil)
		}
		instName := instanceID
		if inst, err := e.deps.Store.GetInstance(ctx, instanceID); err == nil && inst != nil && inst.DisplayName != "" {
			instName = inst.DisplayName
		}
		nonce, err := e.issueConfirmNonce(chatID, action, instanceID, instName)
		if err != nil {
			return err
		}
		kb := &InlineKeyboardMarkup{
			InlineKeyboard: [][]InlineKeyboardButton{
				{
					{Text: "✅ 确认执行 " + actionLabel(action), CallbackData: "confirm:" + nonce},
					{Text: "❌ 取消", CallbackData: "cancel:" + nonce},
				},
			},
		}
		msg := fmt.Sprintf("⚠️ 高危操作二次确认\n目标实例：%s\n执行动作：%s\n请在 60 秒内点击下方按钮确认（单次有效，不可重放）。", instName, actionLabel(action))
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, msg, kb)

	case strings.HasPrefix(data, "cancel:"):
		nonce := strings.TrimPrefix(data, "cancel:")
		e.consumeConfirmNonce(chatID, nonce)
		return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, "已取消该操作。", mainMenuKeyboard())

	case strings.HasPrefix(data, "confirm:"):
		nonce := strings.TrimPrefix(data, "confirm:")
		pending, ok := e.consumeConfirmNonce(chatID, nonce)
		if !ok {
			return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, "⚠️ 确认令牌已过期、已使用或会话不匹配，操作已拒绝。", mainMenuKeyboard())
		}
		return e.executeConfirmedAction(ctx, cfg, chatID, pending)
	}
	return nil
}

func isDestructiveAction(action string) bool {
	switch action {
	case "start", "stop", "softstop", "reset", "softreset", "change_ip":
		return true
	default:
		return false
	}
}

func actionLabel(action string) string {
	switch action {
	case "start":
		return "开机 (START)"
	case "stop":
		return "强制关机 (STOP)"
	case "softstop":
		return "关机 (SOFTSTOP)"
	case "reset":
		return "强制重启 (RESET)"
	case "softreset":
		return "重启 (SOFTRESET)"
	case "change_ip":
		return "更换公网 IP"
	default:
		return action
	}
}

func (e *Engine) issueConfirmNonce(chatID, action, instanceID, instanceName string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	nonce := hex.EncodeToString(buf)
	now := time.Now()

	e.confirmMu.Lock()
	defer e.confirmMu.Unlock()
	for k, v := range e.confirms {
		if now.After(v.ExpiresAt) {
			delete(e.confirms, k)
		}
	}
	e.confirms[nonce] = pendingConfirmation{
		ChatID:       chatID,
		Action:       action,
		InstanceID:   instanceID,
		InstanceName: instanceName,
		ExpiresAt:    now.Add(e.deps.ConfirmTTL),
	}
	return nonce, nil
}

func (e *Engine) consumeConfirmNonce(chatID, nonce string) (pendingConfirmation, bool) {
	if nonce == "" {
		return pendingConfirmation{}, false
	}
	now := time.Now()
	e.confirmMu.Lock()
	defer e.confirmMu.Unlock()
	item, ok := e.confirms[nonce]
	if !ok {
		return pendingConfirmation{}, false
	}
	// 严格校验同一 chatId；无论是否过期，匹配后立刻删除防重放。
	if item.ChatID != chatID {
		return pendingConfirmation{}, false
	}
	delete(e.confirms, nonce)
	if now.After(item.ExpiresAt) {
		return pendingConfirmation{}, false
	}
	return item, true
}

func (e *Engine) executeConfirmedAction(ctx context.Context, cfg StoredConfig, chatID string, p pendingConfirmation) error {
	var (
		summary string
		execErr error
		auditOp string
	)
	if p.Action == "change_ip" {
		auditOp = "tgbot_change_ip"
		if e.deps.ChangeIP == nil {
			execErr = errors.New("未挂载换 IP 执行器")
		} else {
			summary, execErr = e.deps.ChangeIP(ctx, p.InstanceID)
		}
	} else {
		auditOp = "tgbot_instance_" + p.Action
		if e.deps.InstanceAction == nil {
			execErr = errors.New("未挂载实例控制执行器")
		} else {
			summary, execErr = e.deps.InstanceAction(ctx, p.InstanceID, strings.ToUpper(p.Action))
		}
	}

	accountID := ""
	if inst, err := e.deps.Store.GetInstance(ctx, p.InstanceID); err == nil && inst != nil {
		accountID = inst.AccountID
	}

	result := store.ResultOK
	detail := fmt.Sprintf("chat_id=%s action=%s", chatID, p.Action)
	reply := fmt.Sprintf("✅ 已执行 %s\n实例：%s\n结果：%s", actionLabel(p.Action), p.InstanceName, summary)
	if execErr != nil {
		result = store.ResultFail
		detail = fmt.Sprintf("chat_id=%s action=%s err=%s", chatID, p.Action, execErr.Error())
		reply = fmt.Sprintf("❌ 执行 %s 失败\n实例：%s\n原因：%s", actionLabel(p.Action), p.InstanceName, execErr.Error())
	}

	_ = e.deps.Store.Audit(ctx, store.AuditEntry{
		ActorKind: store.ActorKindTGBot,
		Action:    auditOp,
		AccountID: accountID,
		Target:    p.InstanceName,
		Detail:    detail,
		Result:    result,
	})
	return e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, reply, mainMenuKeyboard())
}

func mainMenuKeyboard() *InlineKeyboardMarkup {
	return &InlineKeyboardMarkup{
		InlineKeyboard: [][]InlineKeyboardButton{
			{
				{Text: "👤 账号列表", CallbackData: "menu:accounts"},
				{Text: "🖥️ 实例管理", CallbackData: "menu:instances"},
			},
			{
				{Text: "⚙️ 自动化任务", CallbackData: "menu:tasks"},
				{Text: "📊 流量汇总", CallbackData: "menu:traffic"},
			},
			{
				{Text: "🩺 系统状态", CallbackData: "menu:status"},
				{Text: "📰 发送日报", CallbackData: "menu:daily"},
			},
		},
	}
}

func (e *Engine) formatAccounts(ctx context.Context) (string, error) {
	accounts, err := e.deps.Store.ListAccounts(ctx)
	if err != nil {
		return "", err
	}
	if len(accounts) == 0 {
		return "暂无已接入的 OCI 账号。", nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "👤 OCI 账号总览（共 %d 个）\n", len(accounts))
	for _, a := range accounts {
		state := a.Status
		if !a.Enabled {
			state = "disabled"
		}
		fmt.Fprintf(&b, "• [%s] %s · %s · 区域 %d\n", a.Code, a.Alias, state, len(a.EffectiveRegions()))
	}
	return b.String(), nil
}

func (e *Engine) formatInstances(ctx context.Context) (string, *InlineKeyboardMarkup, error) {
	instances, err := e.deps.Store.ListInstances(ctx, store.InstanceFilter{})
	if err != nil {
		return "", nil, err
	}
	if len(instances) == 0 {
		return "暂无实例缓存记录。", mainMenuKeyboard(), nil
	}
	var b strings.Builder
	fmt.Fprintf(&b, "🖥️ 实例列表（共 %d 台，展示前 8 台操作按钮）\n", len(instances))
	rows := make([][]InlineKeyboardButton, 0)
	for i, inst := range instances {
		if i < 12 {
			ip := inst.PublicIP
			if ip == "" {
				ip = "-"
			}
			fmt.Fprintf(&b, "• %s [%s] %s · %s\n", inst.DisplayName, inst.AccountCode, inst.LifecycleState, ip)
		}
		if i < 8 {
			rows = append(rows, []InlineKeyboardButton{
				{Text: "▶️ " + inst.DisplayName, CallbackData: "act:start:" + inst.ID},
				{Text: "⏹️ 关机", CallbackData: "act:softstop:" + inst.ID},
				{Text: "🔄 重启", CallbackData: "act:softreset:" + inst.ID},
				{Text: "🌐 换IP", CallbackData: "act:change_ip:" + inst.ID},
			})
		}
	}
	rows = append(rows, []InlineKeyboardButton{{Text: "⬅️ 返回主菜单", CallbackData: "menu:root"}})
	return b.String(), &InlineKeyboardMarkup{InlineKeyboard: rows}, nil
}

func (e *Engine) formatTasks(ctx context.Context) (string, error) {
	hunts, err := e.deps.Store.ListHuntTasks(ctx)
	if err != nil {
		return "", err
	}
	autos, err := e.deps.Store.ListAutomationTasks(ctx, store.AutomationFilter{})
	if err != nil {
		return "", err
	}
	var b strings.Builder
	fmt.Fprintf(&b, "⚙️ 任务概览：抢机任务 %d 条 · 自动化任务 %d 条\n", len(hunts), len(autos))
	for i, h := range hunts {
		if i >= 6 {
			break
		}
		fmt.Fprintf(&b, "• [抢机] %s (%s) · %s · 尝试 %d 次\n", h.Name, h.Region, h.State, h.Attempts)
	}
	for i, a := range autos {
		if i >= 6 {
			break
		}
		fmt.Fprintf(&b, "• [%s] %s (%s) · %s · 尝试 %d 次\n", a.Kind, a.InstanceName, a.Region, a.State, a.Attempts)
	}
	return b.String(), nil
}

func (e *Engine) formatTraffic(ctx context.Context) (string, error) {
	if e.deps.TrafficSummary != nil {
		if s, err := e.deps.TrafficSummary(ctx); err == nil && s != "" {
			return s, nil
		}
	}
	instances, err := e.deps.Store.ListInstances(ctx, store.InstanceFilter{})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("📊 当前托管实例 %d 台（免费出站额度 10 TiB/月，可在面板流量页查看分钟级明细）。", len(instances)), nil
}

func (e *Engine) formatStatus(ctx context.Context) (string, error) {
	accounts, err := e.deps.Store.ListAccounts(ctx)
	if err != nil {
		return "", err
	}
	byState, err := e.deps.Store.CountInstancesByState(ctx)
	if err != nil {
		return "", err
	}
	okAcc, errAcc := 0, 0
	for _, a := range accounts {
		if a.Status == store.StatusOK {
			okAcc++
		} else if a.Status == store.StatusError {
			errAcc++
		}
	}
	webssh := true
	if e.deps.WebSSHEnabled != nil {
		webssh = e.deps.WebSSHEnabled(ctx)
	}
	return fmt.Sprintf(
		"🩺 系统运行状态\n• 账号：共 %d（正常 %d / 异常 %d）\n• 实例：运行中 %d / 已停止 %d\n• WebSSH 终端总闸：%v\n• 时间：%s",
		len(accounts), okAcc, errAcc,
		byState[ociclient.LifecycleRunning], byState[ociclient.LifecycleStopped],
		webssh, time.Now().UTC().Format(time.RFC3339),
	), nil
}

// BuildDailyReport 组装多账号、实例、自动化任务与流量概览日报正文。
func (e *Engine) BuildDailyReport(ctx context.Context) (string, error) {
	statusText, err := e.formatStatus(ctx)
	if err != nil {
		return "", err
	}
	tasksText, err := e.formatTasks(ctx)
	if err != nil {
		return "", err
	}
	trafficText, err := e.formatTraffic(ctx)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("📰 CF-OCI 每日运维播报\n\n%s\n\n%s\n%s", statusText, tasksText, trafficText), nil
}

// SendDailyReport 立即生成并向所有白名单 chatIds 发送日报。
func (e *Engine) SendDailyReport(ctx context.Context) (int, string, error) {
	cfg, err := LoadConfig(ctx, e.deps.Store)
	if err != nil {
		return 0, "", err
	}
	if cfg.BotToken == "" {
		return 0, "", errors.New("tgbot: 尚未配置 Bot Token")
	}
	if len(cfg.ChatIDs) == 0 {
		return 0, "", errors.New("tgbot: 尚未配置接收 Chat ID 白名单")
	}
	report, err := e.BuildDailyReport(ctx)
	if err != nil {
		return 0, "", err
	}
	sent := 0
	var errs []error
	for _, chatID := range cfg.ChatIDs {
		if err := e.sendMessage(ctx, cfg.BotToken, cfg.ProxyID, chatID, report, mainMenuKeyboard()); err != nil {
			errs = append(errs, err)
			continue
		}
		sent++
	}
	if sent == 0 && len(errs) > 0 {
		return 0, report, errors.Join(errs...)
	}
	return sent, report, nil
}

// Test 使用草稿参数或已存储配置调用 getMe 并发送测试卡片。
func (e *Engine) Test(ctx context.Context, draft TestRequest) (*TestResult, error) {
	cfg, err := LoadConfig(ctx, e.deps.Store)
	if err != nil {
		return nil, err
	}
	token := strings.TrimSpace(draft.BotToken)
	if token == "" {
		token = cfg.BotToken
	}
	if token == "" {
		return nil, errors.New("tgbot: 缺少 Bot Token")
	}
	chatIDs := NormalizeChatIDs(draft.ChatIDs)
	if len(chatIDs) == 0 {
		chatIDs = cfg.ChatIDs
	}
	proxyID := strings.TrimSpace(draft.ProxyID)
	if proxyID == "" {
		proxyID = cfg.ProxyID
	}

	var me struct {
		ID       int64  `json:"id"`
		Username string `json:"username"`
	}
	if err := e.callAPI(ctx, token, proxyID, "getMe", nil, &me); err != nil {
		return nil, fmt.Errorf("tgbot: getMe 校验失败: %s", ScrubToken(err.Error(), token))
	}

	sent := 0
	msg := fmt.Sprintf("✅ CF-OCI Telegram Bot 连通测试成功\n机器人：@%s\n时间：%s",
		me.Username, time.Now().UTC().Format(time.RFC3339))
	for _, chatID := range chatIDs {
		if err := e.sendMessage(ctx, token, proxyID, chatID, msg, mainMenuKeyboard()); err != nil {
			return nil, fmt.Errorf("tgbot: 发送测试消息到 %s 失败: %s", chatID, ScrubToken(err.Error(), token))
		}
		sent++
	}

	return &TestResult{
		OK:          true,
		Sent:        sent,
		BotUsername: me.Username,
	}, nil
}

func (e *Engine) sendMessage(ctx context.Context, token, proxyID, chatID, text string, kb *InlineKeyboardMarkup) error {
	payload := map[string]any{
		"chat_id": chatID,
		"text":    text,
	}
	if kb != nil {
		payload["reply_markup"] = kb
	}
	return e.callAPI(ctx, token, proxyID, "sendMessage", payload, nil)
}

func (e *Engine) answerCallback(ctx context.Context, token, proxyID, callbackID, text string) error {
	if callbackID == "" {
		return nil
	}
	payload := map[string]any{
		"callback_query_id": callbackID,
	}
	if text != "" {
		payload["text"] = text
	}
	return e.callAPI(ctx, token, proxyID, "answerCallbackQuery", payload, nil)
}

func (e *Engine) httpClientFor(ctx context.Context, proxyID string) (*http.Client, error) {
	if e.deps.HTTPClient != nil {
		return e.deps.HTTPClient, nil
	}
	if strings.TrimSpace(proxyID) != "" {
		rawURL, err := e.deps.Store.ProxyURL(ctx, proxyID)
		if err != nil {
			return nil, fmt.Errorf("tgbot: 加载代理失败: %w", err)
		}
		parsed, err := url.Parse(rawURL)
		if err != nil {
			return nil, fmt.Errorf("tgbot: 解析代理地址失败: %w", err)
		}
		tr := ociclient.NewProxyTransport(parsed, e.deps.AllowPrivateProxy, e.deps.ProxyAllowedNets)
		return &http.Client{Transport: tr, Timeout: 35 * time.Second}, nil
	}
	return &http.Client{Timeout: 35 * time.Second}, nil
}

func (e *Engine) callAPI(ctx context.Context, token, proxyID, method string, body any, dst any) error {
	client, err := e.httpClientFor(ctx, proxyID)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(e.deps.APIBaseURL, "/") + "/bot" + token + "/" + method

	var reqBody io.Reader
	httpMethod := http.MethodGet
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reqBody = bytes.NewReader(data)
		httpMethod = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, httpMethod, endpoint, reqBody)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := client.Do(req)
	if err != nil {
		return errors.New(ScrubToken(err.Error(), token))
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	var env struct {
		OK          bool            `json:"ok"`
		Description string          `json:"description"`
		Result      json.RawMessage `json:"result"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("HTTP %d: 无效响应", resp.StatusCode)
	}
	if !env.OK {
		desc := env.Description
		if desc == "" {
			desc = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return errors.New(ScrubToken(desc, token))
	}
	if dst != nil && len(env.Result) > 0 {
		if err := json.Unmarshal(env.Result, dst); err != nil {
			return err
		}
	}
	return nil
}
