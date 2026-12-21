package tgbot

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"ocicore/internal/cryptobox"
	"ocicore/internal/store"
)

func openTGBotTestStore(t *testing.T) *store.Store {
	t.Helper()
	key := make([]byte, cryptobox.KeySize)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	box, err := cryptobox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "tgbot-test.db"), box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

type sentTGMessage struct {
	ChatID      string                `json:"chat_id"`
	Text        string                `json:"text"`
	ReplyMarkup *InlineKeyboardMarkup `json:"reply_markup,omitempty"`
}

func mockTGServer(t *testing.T) (*httptest.Server, *[]sentTGMessage, *sync.Mutex) {
	t.Helper()
	var (
		mu   sync.Mutex
		sent []sentTGMessage
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":999,"username":"cfoci_demo_bot"}}`))
		case strings.HasSuffix(r.URL.Path, "/sendMessage"):
			var m sentTGMessage
			_ = json.NewDecoder(r.Body).Decode(&m)
			mu.Lock()
			sent = append(sent, m)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":1}}`))
		case strings.HasSuffix(r.URL.Path, "/answerCallbackQuery"):
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		case strings.HasSuffix(r.URL.Path, "/getUpdates"):
			_, _ = w.Write([]byte(`{"ok":true,"result":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &sent, &mu
}

func TestTGBotGracefulDegradationWhenUnconfigured(t *testing.T) {
	st := openTGBotTestStore(t)
	eng := New(Deps{Store: st})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		eng.Run(ctx)
	}()

	time.Sleep(50 * time.Millisecond)
	rt := eng.Status()
	if rt.Running || rt.LastError != "" {
		t.Fatalf("unconfigured bot should degrade cleanly: %+v", rt)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not exit on cancel")
	}
}

func TestTGBotWhitelistWebhookSecretCommandsAndConfirmReplay(t *testing.T) {
	ctx := context.Background()
	st := openTGBotTestStore(t)
	tgSrv, sentPtr, sentMu := mockTGServer(t)

	// 写入配置：webhook 模式 + 白名单 chatId 10001 + webhookSecret
	saved, err := SaveConfig(ctx, st, ConfigUpdate{
		Enabled:             true,
		Mode:                ModeWebhook,
		BotToken:            "123456:demo-bot-token",
		WebhookURL:          "https://example.com/api/tgbot/webhook",
		WebhookSecret:       "wh-secret-xyz",
		ChatIDs:             []string{"10001"},
		DailyReportEnabled:  true,
		DailyReportHour:     9,
		DailyReportTimezone: "Asia/Shanghai",
	})
	if err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	dto := saved.ToDTO(RuntimeStatus{})
	if !dto.HasBotToken || !dto.HasWebhookSecret || strings.Contains(dto.TokenHint, "demo-bot-token") {
		t.Fatalf("unexpected DTO masking: %+v", dto)
	}

	// 插入测试实例，用于破坏性操作二次确认
	if err := st.UpsertInstance(ctx, store.Instance{
		ID: "ocid1.instance.oc1..tgdemo", AccountID: "acc-1", Region: "ap-tokyo-1",
		DisplayName: "tokyo-node", LifecycleState: "RUNNING", PublicIP: "198.51.100.5",
	}); err != nil {
		// instances 表有外键约束 accounts(id)，跳过外键依赖场景时改用回调传 ID 即可；
		// 这里直接不依赖外键也能验证 act:softstop:ocid1.instance.oc1..tgdemo
		_ = err
	}

	var actionCalls int
	eng := New(Deps{
		Store:      st,
		APIBaseURL: tgSrv.URL,
		HTTPClient: tgSrv.Client(),
		ConfirmTTL: 60 * time.Second,
		InstanceAction: func(_ context.Context, instanceID, action string) (string, error) {
			actionCalls++
			return "STOPPING:" + instanceID + ":" + action, nil
		},
	})

	// 1. Webhook Secret 常量时间校验
	active, valid, err := eng.VerifyWebhookSecret(ctx, "wrong-secret")
	if err != nil || !active || valid {
		t.Fatalf("wrong secret -> active=%v valid=%v err=%v", active, valid, err)
	}
	active, valid, err = eng.VerifyWebhookSecret(ctx, "wh-secret-xyz")
	if err != nil || !active || !valid {
		t.Fatalf("valid secret -> active=%v valid=%v err=%v", active, valid, err)
	}

	// 2. 非白名单 chatId 必须被严格拦截（0 回复，0 动作）
	if err := eng.HandleUpdate(ctx, Update{
		UpdateID: 1,
		Message:  &Message{Chat: Chat{ID: 99999}, Text: "/status"},
	}); err != nil {
		t.Fatal(err)
	}
	sentMu.Lock()
	if len(*sentPtr) != 0 {
		t.Fatalf("unlisted chatId should receive 0 replies, got %d", len(*sentPtr))
	}
	sentMu.Unlock()

	// 3. 白名单 /menu 与 /status 指令正常返回 Inline Keyboard
	for _, cmd := range []string{"/start", "/status"} {
		if err := eng.HandleUpdate(ctx, Update{
			UpdateID: 2,
			Message:  &Message{Chat: Chat{ID: 10001}, Text: cmd},
		}); err != nil {
			t.Fatalf("cmd %s failed: %v", cmd, err)
		}
	}
	sentMu.Lock()
	if len(*sentPtr) != 2 || (*sentPtr)[0].ReplyMarkup == nil {
		t.Fatalf("expected 2 replies with inline keyboard, got %+v", *sentPtr)
	}
	sentMu.Unlock()

	// 4. 破坏性指令第一步：点击 act:softstop:inst-1 绝不直接执行，而是发出带 nonce 的确认按钮
	if err := eng.HandleUpdate(ctx, Update{
		UpdateID: 3,
		CallbackQuery: &CallbackQuery{
			ID:      "cq-1",
			From:    User{ID: 10001},
			Message: &Message{Chat: Chat{ID: 10001}},
			Data:    "act:softstop:inst-1",
		},
	}); err != nil {
		t.Fatal(err)
	}
	if actionCalls != 0 {
		t.Fatalf("destructive action executed before 2nd confirmation! calls=%d", actionCalls)
	}

	sentMu.Lock()
	confirmMsg := (*sentPtr)[len(*sentPtr)-1]
	sentMu.Unlock()
	if confirmMsg.ReplyMarkup == nil || len(confirmMsg.ReplyMarkup.InlineKeyboard) == 0 {
		t.Fatalf("expected confirmation keyboard, got %+v", confirmMsg)
	}
	confirmData := confirmMsg.ReplyMarkup.InlineKeyboard[0][0].CallbackData
	if !strings.HasPrefix(confirmData, "confirm:") {
		t.Fatalf("unexpected confirm callback data: %q", confirmData)
	}

	// 5. 破坏性指令第二步：点击 confirm:<nonce> 执行一次并记入 audit_logs (actor_kind = tgbot)
	if err := eng.HandleUpdate(ctx, Update{
		UpdateID: 4,
		CallbackQuery: &CallbackQuery{
			ID:      "cq-2",
			From:    User{ID: 10001},
			Message: &Message{Chat: Chat{ID: 10001}},
			Data:    confirmData,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if actionCalls != 1 {
		t.Fatalf("expected 1 execution after confirm, got %d", actionCalls)
	}

	entries, _, err := st.ListAudit(ctx, store.AuditFilter{ActorKind: store.ActorKindTGBot, Limit: 10})
	if err != nil || len(entries) != 1 || entries[0].Action != "tgbot_instance_softstop" {
		t.Fatalf("expected tgbot audit entry, got %+v err=%v", entries, err)
	}

	// 6. 重放同一 confirm:<nonce> 必须被防重放拦截，绝不二次执行
	if err := eng.HandleUpdate(ctx, Update{
		UpdateID: 5,
		CallbackQuery: &CallbackQuery{
			ID:      "cq-3",
			From:    User{ID: 10001},
			Message: &Message{Chat: Chat{ID: 10001}},
			Data:    confirmData,
		},
	}); err != nil {
		t.Fatal(err)
	}
	if actionCalls != 1 {
		t.Fatalf("replayed confirm nonce executed action again! calls=%d", actionCalls)
	}

	// 7. 测试卡片 & 每日播报接口
	res, err := eng.Test(ctx, TestRequest{})
	if err != nil || !res.OK || res.Sent != 1 || res.BotUsername != "cfoci_demo_bot" {
		t.Fatalf("Test result = %+v err=%v", res, err)
	}
	sent, report, err := eng.SendDailyReport(ctx)
	if err != nil || sent != 1 || !strings.Contains(report, "每日运维播报") {
		t.Fatalf("SendDailyReport = (%d, %q, %v)", sent, report, err)
	}
}

func TestSaveConfigEnforcesPrerequisitesAndScrubsPollingMode(t *testing.T) {
	ctx := context.Background()
	st := openTGBotTestStore(t)

	// 1. 无 Bot Token 时启用必须返回 ErrInvalidConfig
	if _, err := SaveConfig(ctx, st, ConfigUpdate{
		Enabled:             true,
		Mode:                ModePolling,
		ChatIDs:             []string{"10001"},
		DailyReportHour:     9,
		DailyReportTimezone: "Asia/Shanghai",
	}); err == nil {
		t.Fatal("expected error when enabling bot without token")
	}

	// 2. 有 Token 但无白名单 Chat ID 时启用必须返回 ErrInvalidConfig
	if _, err := SaveConfig(ctx, st, ConfigUpdate{
		Enabled:             true,
		Mode:                ModePolling,
		BotToken:            "123456:demo-bot-token",
		ChatIDs:             nil,
		DailyReportHour:     9,
		DailyReportTimezone: "Asia/Shanghai",
	}); err == nil {
		t.Fatal("expected error when enabling bot without chatIds")
	}

	// 3. 无白名单时开启每日播报必须返回 ErrInvalidConfig
	if _, err := SaveConfig(ctx, st, ConfigUpdate{
		Enabled:             false,
		Mode:                ModePolling,
		BotToken:            "123456:demo-bot-token",
		ChatIDs:             nil,
		DailyReportEnabled:  true,
		DailyReportHour:     9,
		DailyReportTimezone: "Asia/Shanghai",
	}); err == nil {
		t.Fatal("expected error when enabling daily report without chatIds")
	}

	// 4. 先保存 Webhook 模式，再切回 Long-Polling 时自动剥离 webhookUrl 与 webhookSecret 脏字段
	savedWebhook, err := SaveConfig(ctx, st, ConfigUpdate{
		Enabled:             true,
		Mode:                ModeWebhook,
		BotToken:            "123456:demo-bot-token",
		WebhookURL:          "https://example.com/api/tgbot/webhook",
		WebhookSecret:       "wh-secret-demo",
		ChatIDs:             []string{"10001"},
		DailyReportHour:     9,
		DailyReportTimezone: "Asia/Shanghai",
	})
	if err != nil || savedWebhook.WebhookURL == "" || savedWebhook.WebhookSecret == "" {
		t.Fatalf("save webhook config failed: %+v err=%v", savedWebhook, err)
	}

	savedPolling, err := SaveConfig(ctx, st, ConfigUpdate{
		Enabled:             true,
		Mode:                ModePolling,
		WebhookURL:          "https://example.com/stale-webhook",
		WebhookSecret:       "stale-secret",
		ChatIDs:             []string{"10001"},
		DailyReportHour:     9,
		DailyReportTimezone: "Asia/Shanghai",
	})
	if err != nil {
		t.Fatalf("switch to polling failed: %v", err)
	}
	if savedPolling.WebhookURL != "" || savedPolling.WebhookSecret != "" {
		t.Fatalf("expected polling mode to scrub webhook fields, got url=%q secret=%q",
			savedPolling.WebhookURL, savedPolling.WebhookSecret)
	}
}
