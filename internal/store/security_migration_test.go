package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"ocicore/internal/cryptobox"
)

func openTestStoreFile(t *testing.T, dbPath string) *Store {
	t.Helper()
	key := make([]byte, cryptobox.KeySize)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	box, err := cryptobox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	st, err := Open(dbPath, box)
	if err != nil {
		t.Fatalf("Open(%s): %v", dbPath, err)
	}
	return st
}

// TestWave1IdempotentMigrationFromLegacySchema 验证在不含 Wave 1 新列的旧库上重复 Open 幂等成功，
// 且所有新列与默认设置（security.admin_action_delay_secs = 10）均正确生效。
func TestWave1IdempotentMigrationFromLegacySchema(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	// 1. 先手工写入不含 Wave 1 增量列的旧版表与存量数据。
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	legacySQL := []string{
		`CREATE TABLE users (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			totp_secret TEXT NOT NULL DEFAULT '',
			totp_enabled INTEGER NOT NULL DEFAULT 0,
			totp_last_counter INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE sessions (
			token_hash TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			totp_verified INTEGER NOT NULL DEFAULT 0,
			ip TEXT NOT NULL DEFAULT '',
			user_agent TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		)`,
		`CREATE TABLE audit_logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id TEXT NOT NULL DEFAULT '',
			action TEXT NOT NULL,
			account_id TEXT NOT NULL DEFAULT '',
			target TEXT NOT NULL DEFAULT '',
			detail TEXT NOT NULL DEFAULT '',
			ip TEXT NOT NULL DEFAULT '',
			result TEXT NOT NULL DEFAULT 'ok',
			created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
	}
	for _, stmt := range legacySQL {
		if _, err := rawDB.Exec(stmt); err != nil {
			rawDB.Close()
			t.Fatalf("seed legacy schema: %v", err)
		}
	}
	if _, err := rawDB.Exec(
		`INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES ('u-legacy', 'admin', 'hash', ?, ?)`,
		now, now); err != nil {
		rawDB.Close()
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(
		`INSERT INTO audit_logs (user_id, action, target, ip, result, created_at) VALUES ('u-legacy', 'legacy_login', 'admin', '127.0.0.1', 'ok', ?)`,
		now); err != nil {
		rawDB.Close()
		t.Fatal(err)
	}
	rawDB.Close()

	// 2. 首次 Open 触发幂等迁移。
	key := make([]byte, cryptobox.KeySize)
	_, _ = rand.Read(key)
	box, _ := cryptobox.New(key)

	st, err := Open(dbPath, box)
	if err != nil {
		t.Fatalf("first Open failed: %v", err)
	}
	ctx := context.Background()

	u, err := st.GetUser(ctx, "u-legacy")
	if err != nil {
		st.Close()
		t.Fatalf("GetUser after migration: %v", err)
	}
	if u.Role != RoleAdmin || u.Disabled {
		st.Close()
		t.Fatalf("legacy user defaults = role:%q disabled:%v, want admin / false", u.Role, u.Disabled)
	}

	settings, err := st.Settings(ctx)
	if err != nil {
		st.Close()
		t.Fatalf("Settings after migration: %v", err)
	}
	if settings.AdminActionDelaySecs != DefaultAdminActionDelaySecs {
		st.Close()
		t.Fatalf("default admin_action_delay_secs = %d, want %d", settings.AdminActionDelaySecs, DefaultAdminActionDelaySecs)
	}

	var rawDelay string
	if err := st.ReadDB().QueryRowContext(ctx,
		`SELECT value FROM settings WHERE key = ?`, SettingAdminActionDelaySecs).Scan(&rawDelay); err != nil {
		st.Close()
		t.Fatalf("query seeded delay setting: %v", err)
	}
	if rawDelay != "10" {
		st.Close()
		t.Fatalf("seeded security.admin_action_delay_secs = %q, want '10'", rawDelay)
	}

	entries, _, err := st.ListAudit(ctx, AuditFilter{})
	if err != nil || len(entries) != 1 {
		st.Close()
		t.Fatalf("ListAudit after migration: entries=%d err=%v", len(entries), err)
	}
	if entries[0].ActorKind != ActorKindSession || entries[0].TokenID != "" {
		st.Close()
		t.Fatalf("legacy audit defaults = actorKind:%q tokenId:%q, want session / ''", entries[0].ActorKind, entries[0].TokenID)
	}
	st.Close()

	// 3. 修改设置后第二次 Open，验证幂等迁移不报错且不覆盖已有配置。
	st2, err := Open(dbPath, box)
	if err != nil {
		t.Fatalf("second Open (idempotency check) failed: %v", err)
	}
	defer st2.Close()

	v := 25
	if _, err := st2.UpdateSettings(ctx, SettingsUpdate{AdminActionDelaySecs: &v}); err != nil {
		t.Fatalf("UpdateSettings(25): %v", err)
	}
	st2.Close()

	st3, err := Open(dbPath, box)
	if err != nil {
		t.Fatalf("third Open failed: %v", err)
	}
	defer st3.Close()
	got, err := st3.Settings(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got.AdminActionDelaySecs != 25 {
		t.Fatalf("persisted delay after reopen = %d, want 25", got.AdminActionDelaySecs)
	}
}

func TestAdminActionDelaySecsBoundariesAndJSONCompat(t *testing.T) {
	st := openTestStoreFile(t, filepath.Join(t.TempDir(), "delay.db"))
	defer st.Close()
	ctx := context.Background()

	// 合法边界值：0、10、60。
	for _, valid := range []int{0, 10, 60} {
		v := valid
		got, err := st.UpdateSettings(ctx, SettingsUpdate{AdminActionDelaySecs: &v})
		if err != nil {
			t.Fatalf("UpdateSettings(%d) unexpected error: %v", valid, err)
		}
		if got.AdminActionDelaySecs != valid {
			t.Fatalf("AdminActionDelaySecs = %d, want %d", got.AdminActionDelaySecs, valid)
		}
		// 序列化应同时暴露 snake_case 与 camelCase。
		raw, err := json.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		if int(m["admin_action_delay_secs"].(float64)) != valid || int(m["adminActionDelaySecs"].(float64)) != valid {
			t.Fatalf("JSON output mismatch for %d: %s", valid, string(raw))
		}
	}

	// 越界值：-1、61、-999、999 均返回 ErrInvalidDelaySecs。
	for _, bad := range []int{-1, 61, -999, 999} {
		v := bad
		if _, err := st.UpdateSettings(ctx, SettingsUpdate{AdminActionDelaySecs: &v}); !errors.Is(err, ErrInvalidDelaySecs) {
			t.Fatalf("UpdateSettings(%d) err = %v, want ErrInvalidDelaySecs", bad, err)
		}
	}
}

func TestAuditActorKindAndTokenIDFilter(t *testing.T) {
	st := openTestStoreFile(t, filepath.Join(t.TempDir(), "audit.db"))
	defer st.Close()
	ctx := context.Background()

	if err := st.Audit(ctx, AuditEntry{UserID: "u1", Action: "login"}); err != nil {
		t.Fatal(err)
	}
	if err := st.Audit(ctx, AuditEntry{UserID: "u1", ActorKind: ActorKindAPIToken, TokenID: "tok_123", Action: "instance_action"}); err != nil {
		t.Fatal(err)
	}

	tokEntries, _, err := st.ListAudit(ctx, AuditFilter{ActorKind: ActorKindAPIToken})
	if err != nil {
		t.Fatal(err)
	}
	if len(tokEntries) != 1 || tokEntries[0].TokenID != "tok_123" || tokEntries[0].ActorKind != ActorKindAPIToken {
		t.Fatalf("unexpected api_token audit entries: %+v", tokEntries)
	}

	cnt, err := st.CountAudit(ctx, AuditFilter{ActorKind: ActorKindSession})
	if err != nil || cnt != 1 {
		t.Fatalf("CountAudit(session) = %d, err=%v, want 1", cnt, err)
	}
}

func TestTier0SelfLockoutAndLastAdminProtection(t *testing.T) {
	st := openTestStoreFile(t, filepath.Join(t.TempDir(), "tier0.db"))
	defer st.Close()
	ctx := context.Background()

	admin1, err := st.CreateUserWithRole(ctx, "admin1", "hash1", RoleAdmin)
	if err != nil {
		t.Fatal(err)
	}
	viewer, err := st.CreateUserWithRole(ctx, "viewer1", "hashv", RoleViewer)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 管理员不能禁用、降权、删除自己。
	yes := true
	viewerRole := RoleViewer
	if _, err := st.UpdateUserAdmin(ctx, admin1.ID, admin1.ID, UserAdminUpdate{Disabled: &yes}, AuditEntry{}); !errors.Is(err, ErrSelfLockoutBlocked) {
		t.Fatalf("self disable err = %v, want ErrSelfLockoutBlocked", err)
	}
	if _, err := st.UpdateUserAdmin(ctx, admin1.ID, admin1.ID, UserAdminUpdate{Role: &viewerRole}, AuditEntry{}); !errors.Is(err, ErrSelfLockoutBlocked) {
		t.Fatalf("self demote err = %v, want ErrSelfLockoutBlocked", err)
	}
	if _, err := st.DeleteUserAdmin(ctx, admin1.ID, admin1.ID, AuditEntry{}); !errors.Is(err, ErrSelfLockoutBlocked) {
		t.Fatalf("self delete err = %v, want ErrSelfLockoutBlocked", err)
	}

	// 2. 只有一名活跃 admin 时，即使换其他 actorID 也不能禁用/降权/删除最后一名活跃 admin。
	if _, err := st.UpdateUserAdmin(ctx, viewer.ID, admin1.ID, UserAdminUpdate{Disabled: &yes}, AuditEntry{}); !errors.Is(err, ErrLastAdminProtected) {
		t.Fatalf("last admin disable err = %v, want ErrLastAdminProtected", err)
	}
	if _, err := st.DeleteUserAdmin(ctx, viewer.ID, admin1.ID, AuditEntry{}); !errors.Is(err, ErrLastAdminProtected) {
		t.Fatalf("last admin delete err = %v, want ErrLastAdminProtected", err)
	}

	// 3. 新增第二个管理员 admin2 并创建活跃会话；admin1 合法禁用 admin2 时，会话原子撤销且写入审计日志。
	admin2, err := st.CreateUserWithRole(ctx, "admin2", "hash2", RoleAdmin)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSession(ctx, admin2.ID, "tok-admin2", "127.0.0.1", "ua", time.Hour, true); err != nil {
		t.Fatal(err)
	}

	updated, err := st.UpdateUserAdmin(ctx, admin1.ID, admin2.ID, UserAdminUpdate{Disabled: &yes}, AuditEntry{
		Action: "user_update", Detail: "disabled=true", IP: "198.51.100.1",
	})
	if err != nil {
		t.Fatalf("disable admin2 failed: %v", err)
	}
	if !updated.Disabled {
		t.Fatal("admin2 should be disabled")
	}
	if _, err := st.GetSession(ctx, "tok-admin2"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("disabled admin2 session should be atomically revoked, got err=%v", err)
	}
	if err := st.CreateSession(ctx, admin2.ID, "tok-admin2-new", "127.0.0.1", "ua", time.Hour, true); !errors.Is(err, ErrAuthStateChanged) {
		t.Fatalf("disabled user must not receive new session, got err=%v", err)
	}

	entries, _, err := st.ListAudit(ctx, AuditFilter{Action: "user_update"})
	if err != nil || len(entries) != 1 || entries[0].Target != "admin2" {
		t.Fatalf("expected atomic audit_logs entry for user_update, got %+v (err=%v)", entries, err)
	}

	// 4. 删除 admin2（已禁用），写入 user_delete 审计日志。
	if _, err := st.DeleteUserAdmin(ctx, admin1.ID, admin2.ID, AuditEntry{Action: "user_delete", IP: "198.51.100.1"}); err != nil {
		t.Fatalf("delete admin2 failed: %v", err)
	}
	if _, err := st.GetUser(ctx, admin2.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted user should not exist, err=%v", err)
	}
	delEntries, _, err := st.ListAudit(ctx, AuditFilter{Action: "user_delete"})
	if err != nil || len(delEntries) != 1 || delEntries[0].Target != "admin2" {
		t.Fatalf("expected atomic audit_logs entry for user_delete, got %+v (err=%v)", delEntries, err)
	}
}

// TestTier0ConcurrentMutualDisableAndDelete 验证并发 IMMEDIATE 事务下，两名活跃管理员互相禁用或互相删除时，
// 必然恰好一人成功、另一人被 ErrLastAdminProtected 硬拦截，系统绝不会出现 0 名活跃管理员。
func TestTier0ConcurrentMutualDisableAndDelete(t *testing.T) {
	for _, mode := range []string{"disable", "delete"} {
		t.Run(mode, func(t *testing.T) {
			st := openTestStoreFile(t, filepath.Join(t.TempDir(), "race-"+mode+".db"))
			defer st.Close()
			ctx := context.Background()

			a, err := st.CreateUserWithRole(ctx, "adminA", "hashA", RoleAdmin)
			if err != nil {
				t.Fatal(err)
			}
			b, err := st.CreateUserWithRole(ctx, "adminB", "hashB", RoleAdmin)
			if err != nil {
				t.Fatal(err)
			}

			start := make(chan struct{})
			errs := make([]error, 2)
			var wg sync.WaitGroup
			wg.Add(2)

			run := func(idx int, actorID, targetID string) {
				defer wg.Done()
				<-start
				if mode == "disable" {
					yes := true
					_, errs[idx] = st.UpdateUserAdmin(ctx, actorID, targetID, UserAdminUpdate{Disabled: &yes}, AuditEntry{IP: "127.0.0.1"})
				} else {
					_, errs[idx] = st.DeleteUserAdmin(ctx, actorID, targetID, AuditEntry{IP: "127.0.0.1"})
				}
			}

			go run(0, a.ID, b.ID)
			go run(1, b.ID, a.ID)
			close(start)
			wg.Wait()

			succeeded, protected := 0, 0
			for _, e := range errs {
				switch {
				case e == nil:
					succeeded++
				case errors.Is(e, ErrLastAdminProtected):
					protected++
				default:
					t.Fatalf("unexpected concurrent error: %v", e)
				}
			}
			if succeeded != 1 || protected != 1 {
				t.Fatalf("concurrent %s outcomes: succeeded=%d protected=%d (errs=%v), want 1 and 1", mode, succeeded, protected, errs)
			}

			users, err := st.ListUsers(ctx)
			if err != nil {
				t.Fatal(err)
			}
			activeAdmins := 0
			for _, u := range users {
				if u.Role == RoleAdmin && !u.Disabled {
					activeAdmins++
				}
			}
			if activeAdmins != 1 {
				t.Fatalf("active admins after concurrent %s = %d, want 1", mode, activeAdmins)
			}
		})
	}
}
