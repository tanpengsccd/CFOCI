package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"ocicore/internal/cryptobox"
)

func openTestStoreW2(t *testing.T) *Store {
	t.Helper()
	key := make([]byte, cryptobox.KeySize)
	for i := range key {
		key[i] = byte(i + 1)
	}
	box, err := cryptobox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	st, err := Open(filepath.Join(t.TempDir(), "w2.db"), box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st
}

func seedTestAccountW2(t *testing.T, st *Store) *Account {
	t.Helper()
	acc, err := st.CreateAccount(context.Background(), testAccount(t, "demo-acct", "DEM", "demo1"))
	if err != nil {
		t.Fatalf("seed account: %v", err)
	}
	return acc
}

func TestAutomationTasksCRUDLockAndCascade(t *testing.T) {
	st := openTestStoreW2(t)
	ctx := context.Background()
	acc := seedTestAccountW2(t, st)

	// 1. CHECK 约束拦截非法 kind / state
	if _, err := st.DB().ExecContext(ctx, `
		INSERT INTO automation_tasks (id, kind, account_id, region, state, spec_json, interval_sec, created_at, updated_at)
		VALUES ('bad1', 'invalid_kind', ?, 'ap-tokyo-1', 'running', '{}', 60, 1, 1)`, acc.ID); err == nil {
		t.Fatal("expected CHECK constraint failure for invalid kind")
	}
	if _, err := st.DB().ExecContext(ctx, `
		INSERT INTO automation_tasks (id, kind, account_id, region, state, spec_json, interval_sec, created_at, updated_at)
		VALUES ('bad2', 'ip_rotate', ?, 'ap-tokyo-1', 'bad_state', '{}', 60, 1, 1)`, acc.ID); err == nil {
		t.Fatal("expected CHECK constraint failure for invalid state")
	}

	// 2. 创建、列表过滤与更新
	task, err := st.CreateAutomationTask(ctx, AutomationTask{
		Kind:         AutoKindIPRotate,
		AccountID:    acc.ID,
		Region:       "ap-tokyo-1",
		InstanceID:   "ocid1.instance.oc1..demo1",
		InstanceName: "demo-vm",
		State:        AutoStateRunning,
		SpecJSON:     `{"ipVersion":"ipv4","cidrList":["192.0.2.0/24"]}`,
		IntervalSec:  30,
	})
	if err != nil {
		t.Fatalf("create automation task: %v", err)
	}

	list, err := st.ListAutomationTasks(ctx, AutomationFilter{Kind: AutoKindIPRotate, AccountID: acc.ID, State: AutoStateRunning})
	if err != nil || len(list) != 1 || list[0].ID != task.ID {
		t.Fatalf("unexpected list result: len=%d err=%v", len(list), err)
	}

	// 3. 乐观锁防并发重入
	now := nowUnix()
	ok1, err := st.AcquireAutomationLock(ctx, task.ID, now, now+120)
	if err != nil || !ok1 {
		t.Fatalf("first lock acquire should succeed: ok=%v err=%v", ok1, err)
	}
	ok2, err := st.AcquireAutomationLock(ctx, task.ID, now+10, now+130)
	if err != nil || ok2 {
		t.Fatalf("second concurrent lock acquire should fail: ok=%v err=%v", ok2, err)
	}
	// 到期后可重新抢占
	ok3, err := st.AcquireAutomationLock(ctx, task.ID, now+121, now+240)
	if err != nil || !ok3 {
		t.Fatalf("expired lock acquire should succeed: ok=%v err=%v", ok3, err)
	}

	// RecordAutomationRun 回写结果并释放锁
	recorded, err := st.RecordAutomationRun(ctx, task.ID, AutomationRunUpdate{
		State:       AutoStateRunning,
		Attempts:    1,
		LastIP:      "198.51.100.10",
		LastMessage: "unmatched",
		NextRunAt:   now + 300,
	})
	if err != nil {
		t.Fatalf("record run: %v", err)
	}
	if recorded.LockedUntil != 0 || recorded.Attempts != 1 || recorded.LastIP != "198.51.100.10" {
		t.Fatalf("unexpected recorded task: %+v", recorded)
	}

	// 4. 外键级联删除：删除账号后 automation_tasks 自动清空
	if err := st.DeleteAccount(ctx, acc.ID); err != nil {
		t.Fatalf("delete account: %v", err)
	}
	if _, err := st.GetAutomationTask(ctx, task.ID); err != ErrAutomationNotFound {
		t.Fatalf("expected ErrAutomationNotFound after account cascade delete, got %v", err)
	}
}

func TestCFTokenEncryptedAtRestWithAAD(t *testing.T) {
	st := openTestStoreW2(t)
	ctx := context.Background()
	const plainToken = "cf_demo_token_placeholder_9876543210"

	if err := st.SetCFToken(ctx, plainToken); err != nil {
		t.Fatalf("SetCFToken: %v", err)
	}

	raw, ok, err := st.GetSetting(ctx, SettingCFAPITokenEnc)
	if err != nil || !ok {
		t.Fatalf("GetSetting raw: ok=%v err=%v", ok, err)
	}
	if !strings.HasPrefix(raw, sealedPrefix) {
		t.Fatalf("expected encrypted prefix %q, got %q", sealedPrefix, raw)
	}
	if strings.Contains(raw, plainToken) {
		t.Fatal("stored setting must not contain plaintext token")
	}

	got, err := st.GetCFToken(ctx)
	if err != nil || got != plainToken {
		t.Fatalf("GetCFToken = %q, err=%v; want %q", got, err, plainToken)
	}

	if err := st.ClearCFConfig(ctx); err != nil {
		t.Fatalf("ClearCFConfig: %v", err)
	}
	gotAfter, err := st.GetCFToken(ctx)
	if err != nil || gotAfter != "" {
		t.Fatalf("expected empty token after ClearCFConfig, got %q err=%v", gotAfter, err)
	}
}
