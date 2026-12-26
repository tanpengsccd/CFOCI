import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { CryptoBox, SETTING_AUTO_MASTER_KEY } from '../src/crypto';
import {
  EXPECTED_TABLES,
  checkRateLimit,
  claimDueTask,
  deleteSetting,
  ensureSchema,
  getEncryptedSetting,
  getSetting,
  getSettingJson,
  listAuditLogs,
  purgeExpiredRateLimits,
  releaseTaskLock,
  setEncryptedSetting,
  setSetting,
  setSettingJson,
  writeAudit,
} from '../src/db';
import { resetSchemaCacheForTesting } from '../src/db/schema';

describe('D1 Idempotent Schema, Settings, Audit, Optimistic Lock & Rate Limit', () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: ['DB', 'MIGRATION_TEST_DB', 'UPGRADE_DB', 'RUNTIME_DB', 'ENSURE_FIRST_DB', 'LEGACY_UPGRADE_DB'],
    });
    db = await mf.getD1Database('DB');
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('ensureSchema is idempotent and creates all expected tables (excluding proxies & ssh_connections)', async () => {
    await ensureSchema(db);
    // Reset cache and run a second time to verify SQL idempotency
    resetSchemaCacheForTesting(db);
    await ensureSchema(db);

    const rows = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>();
    const tableNames = new Set(rows.results.map((r) => r.name));

    for (const expected of EXPECTED_TABLES) {
      expect(tableNames.has(expected), `missing table ${expected}`).toBe(true);
    }
    expect(tableNames.has('proxies')).toBe(false);
    expect(tableNames.has('ssh_connections')).toBe(false);

    // Default admin_action_delay_secs seeded
    expect(await getSetting(db, 'security.admin_action_delay_secs')).toBe('10');
  });

  async function migrate(database: D1Database, file: string) {
    const sql = fs.readFileSync(path.resolve(process.cwd(), 'migrations', file), 'utf8');
    const parts = sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
    await database.batch(parts.map(s => database.prepare(s)));
  }

  it.each(['MIGRATION_TEST_DB', 'UPGRADE_DB', 'RUNTIME_DB'])('新建与 v2 升级可重复执行 %s', async name => {
    const target = await mf.getD1Database(name);
    await migrate(target, '0001_init.sql');
    await target.prepare(`INSERT INTO accounts
      (id,alias,code,color_index,tenancy_ocid,user_ocid,fingerprint,key_ciphertext,default_region,created_at,updated_at)
      VALUES ('a','demo','A',0,'demo','demo','','','region',1,1)`).run();
    if (name !== 'MIGRATION_TEST_DB') {
      await target.prepare(`CREATE UNIQUE INDEX idx_hunt_active_account ON hunt_tasks(account_id)
        WHERE state IN ('running', 'pending')`).run();
      await target.prepare(`INSERT INTO hunt_tasks
        (id,account_id,region,name,spec,state,instance_id,created_at,updated_at)
        VALUES ('old','a','region','demo','{}','succeeded','vm',1,1)`).run();
    }
    if (name !== 'RUNTIME_DB') {
      await migrate(target, '0002_hunt_repeat.sql');
      await migrate(target, '0003_workspace_cache.sql');
      await migrate(target, '0004_audit_hardening.sql');
    }
    await ensureSchema(target);
    if (name !== 'MIGRATION_TEST_DB') {
      expect(await target.prepare("SELECT * FROM hunt_tasks WHERE id='old'").first()).toMatchObject({
        target_count: 1, succeeded_count: 1, created_instance_ids: '[{"id":"vm","displayName":"demo"}]',
      });
    }
    // 校验 0004 增量列在全新建库、v2 升级与仅运行时 ensureSchema 自补三种路径下均完整就位
    const [jobCols, launchCols, oauthCols] = await Promise.all([
      target.prepare('PRAGMA table_info(jobs)').all<{ name: string }>(),
      target.prepare('PRAGMA table_info(hunt_launch_names)').all<{ name: string }>(),
      target.prepare('PRAGMA table_info(oauth_codes)').all<{ name: string }>(),
    ]);
    expect(jobCols.results.map((r) => r.name)).toContain('locked_until');
    expect(launchCols.results.map((r) => r.name)).toContain('token_minted_at');
    expect(oauthCols.results.map((r) => r.name)).toContain('resource');
    await target.prepare(`INSERT INTO hunt_tasks
      (id,account_id,region,spec,created_at,updated_at)
      VALUES ('one','a','region','{}',1,1),('two','a','region','{}',1,1)`).run();
    expect(await target.prepare("SELECT * FROM hunt_tasks WHERE id='two'").first()).toMatchObject({
      target_count: 1, succeeded_count: 0, created_instance_ids: '[]',
    });
    await expect(target.prepare("UPDATE hunt_tasks SET target_count = 21 WHERE id='one'").run()).rejects.toThrow();
    await target.prepare(`UPDATE hunt_tasks SET target_count=3, succeeded_count=1,
      created_instance_ids='[{"id":"new","displayName":"node"}]' WHERE id='one'`).run();
    await target.prepare(`INSERT OR REPLACE INTO workspace_snapshots
      (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
      VALUES ('a', '{"v":1}', 1000, 1000, 1000, 46000, '', 'fresh')`).run();
    await expect(
      target.prepare("UPDATE workspace_snapshots SET sync_state = 'invalid' WHERE account_id = 'a'").run(),
    ).rejects.toThrow();
    const before = await target.prepare('SELECT * FROM hunt_tasks ORDER BY id').all();
    const snapBefore = await target.prepare('SELECT * FROM workspace_snapshots ORDER BY account_id').all();
    await migrate(target, '0001_init.sql');
    await migrate(target, '0002_hunt_repeat.sql');
    await migrate(target, '0003_workspace_cache.sql');
    await migrate(target, '0004_audit_hardening.sql');
    resetSchemaCacheForTesting(target);
    await ensureSchema(target);
    expect((await target.prepare('SELECT * FROM hunt_tasks ORDER BY id').all()).results).toEqual(before.results);
    expect((await target.prepare('SELECT * FROM workspace_snapshots ORDER BY account_id').all()).results).toEqual(snapBefore.results);
    const tables = await target.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{name: string}>();
    expect(tables.results.map(row => row.name)).toEqual(expect.arrayContaining([...EXPECTED_TABLES]));
  });

  it('先运行期 ensureSchema 再执行 0001-0004 全量迁移零 duplicate column 报错且全部新索引生效（R2-BC-P1-04）', async () => {
    const target = await mf.getD1Database('ENSURE_FIRST_DB');
    await ensureSchema(target);

    // 模拟存量库已运行过 ensureSchema 后执行 wrangler d1 migrations apply 0001..0004
    await migrate(target, '0001_init.sql');
    await migrate(target, '0002_hunt_repeat.sql');
    await migrate(target, '0003_workspace_cache.sql');
    await migrate(target, '0004_audit_hardening.sql');

    // 二次重放 0004 依然 100% 幂等
    await migrate(target, '0004_audit_hardening.sql');

    const idxRows = await target
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all<{ name: string }>();
    const idxSet = new Set(idxRows.results.map((r) => r.name));
    for (const expectedIdx of [
      'idx_capacity_watches_created',
      'idx_users_created',
      'idx_auto_tasks_kind_created',
      'idx_notify_channels_enabled_created',
      'idx_jobs_status_locked',
      'idx_jobs_status_created',
      'idx_jobs_active_rescue_instance',
    ]) {
      expect(idxSet.has(expectedIdx), `missing index ${expectedIdx}`).toBe(true);
    }

    // 验证 idx_jobs_active_rescue_instance 唯一部分索引拦截同实例并发救砖，完成后可再发起
    await target
      .prepare(
        `INSERT INTO jobs (id, kind, title, account_id, instance_id, status, progress, steps, created_at)
         VALUES ('r1', 'instance.auto_rescue', 't1', 'a1', 'inst-1', 'running', 5, '[]', 100)`,
      )
      .run();
    await expect(
      target
        .prepare(
          `INSERT INTO jobs (id, kind, title, account_id, instance_id, status, progress, steps, created_at)
           VALUES ('r2', 'instance.auto_rescue', 't2', 'a1', 'inst-1', 'running', 5, '[]', 101)`,
        )
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
    await target.prepare("UPDATE jobs SET status = 'succeeded' WHERE id = 'r1'").run();
    await target
      .prepare(
        `INSERT INTO jobs (id, kind, title, account_id, instance_id, status, progress, steps, created_at)
         VALUES ('r3', 'instance.auto_rescue', 't3', 'a1', 'inst-1', 'running', 5, '[]', 102)`,
      )
      .run();
  });

  it('真实存量旧库升级（不含 jobs.locked_until / hunt_launch_names.token_minted_at / oauth_codes.resource）直跑 0004 零报错，再 ensureSchema 补齐 3 列与 idx_jobs_status_locked（R3-P1-01）', async () => {
    const legacy = await mf.getD1Database('LEGACY_UPGRADE_DB');

    // 按历史 0001..0003 构造真实存量旧库表结构（仅移除 jobs.locked_until、hunt_launch_names.token_minted_at、oauth_codes.resource）
    const legacy0001 = fs
      .readFileSync(path.resolve(process.cwd(), 'migrations', '0001_init.sql'), 'utf8')
      .replace(
        /(\s+result\s+TEXT,\n)\s+locked_until\s+INTEGER NOT NULL DEFAULT 0,\n(\s+created_at\s+INTEGER NOT NULL,\n\s+started_at)/,
        '$1$2',
      )
      .replace(/,\s*\n\s*resource\s+TEXT NOT NULL DEFAULT ''\s*(?=\n\);)/, '');
    const legacy0002 = fs
      .readFileSync(path.resolve(process.cwd(), 'migrations', '0002_hunt_repeat.sql'), 'utf8')
      .replace(/^\s*token_minted_at\s+INTEGER NOT NULL DEFAULT 0,\s*$/gm, '');
    const execRawSql = async (sql: string) => {
      const parts = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
      await legacy.batch(parts.map((s) => legacy.prepare(s)));
    };
    await execRawSql(legacy0001);
    await execRawSql(legacy0002);
    await migrate(legacy, '0003_workspace_cache.sql');

    // 先验证 3 个新增列确实不存在（模拟从未运行过新版本 ensureSchema 的历史生产 D1 库）
    const [preJobCols, preLaunchCols, preOauthCols] = await Promise.all([
      legacy.prepare('PRAGMA table_info(jobs)').all<{ name: string }>(),
      legacy.prepare('PRAGMA table_info(hunt_launch_names)').all<{ name: string }>(),
      legacy.prepare('PRAGMA table_info(oauth_codes)').all<{ name: string }>(),
    ]);
    expect(preJobCols.results.map((r) => r.name)).not.toContain('locked_until');
    expect(preLaunchCols.results.map((r) => r.name)).not.toContain('token_minted_at');
    expect(preOauthCols.results.map((r) => r.name)).not.toContain('resource');

    // 直接按 D1 标准顺序执行 0004_audit_hardening.sql：零 no such column 报错，且 18 条索引全部落地
    await migrate(legacy, '0004_audit_hardening.sql');
    const after0004IdxRows = await legacy
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all<{ name: string }>();
    const after0004IdxSet = new Set(after0004IdxRows.results.map((r) => r.name));
    const expected18From0004 = [
      'idx_accounts_created',
      'idx_accounts_alias_id',
      'idx_api_tokens_kind_created',
      'idx_api_tokens_created',
      'idx_instances_account_created',
      'idx_instances_created',
      'idx_instances_display_name',
      'idx_users_disabled',
      'idx_users_created',
      'idx_passkey_user_created',
      'idx_hunt_created',
      'idx_capacity_watches_created',
      'idx_auto_tasks_created',
      'idx_auto_tasks_kind_created',
      'idx_notify_channels_created',
      'idx_notify_channels_enabled_created',
      'idx_jobs_status_created',
      'idx_jobs_active_rescue_instance',
    ];
    for (const idxName of expected18From0004) {
      expect(after0004IdxSet.has(idxName), `0004 must create ${idxName}`).toBe(true);
    }

    // 再执行运行期 ensureSchema：自动幂等补齐 3 列并创建 idx_jobs_status_locked
    await ensureSchema(legacy);
    const [postJobCols, postLaunchCols, postOauthCols, postIdxRows] = await Promise.all([
      legacy.prepare('PRAGMA table_info(jobs)').all<{ name: string }>(),
      legacy.prepare('PRAGMA table_info(hunt_launch_names)').all<{ name: string }>(),
      legacy.prepare('PRAGMA table_info(oauth_codes)').all<{ name: string }>(),
      legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>(),
    ]);
    expect(postJobCols.results.map((r) => r.name)).toContain('locked_until');
    expect(postLaunchCols.results.map((r) => r.name)).toContain('token_minted_at');
    expect(postOauthCols.results.map((r) => r.name)).toContain('resource');
    expect(postIdxRows.results.map((r) => r.name)).toContain('idx_jobs_status_locked');
  });

  it('supports plain, JSON, and row-AAD-encrypted settings plus auto_db master key resolution', async () => {
    await setSetting(db, 'ui.language', 'zh-CN');
    expect(await getSetting(db, 'ui.language')).toBe('zh-CN');

    await setSettingJson(db, 'sync.config', { intervalMinutes: 5, enabled: true });
    expect(await getSettingJson<{ intervalMinutes: number; enabled: boolean }>(db, 'sync.config')).toEqual({
      intervalMinutes: 5,
      enabled: true,
    });

    // Auto-generate master key into D1 when env secret is unset
    const box1 = await CryptoBox.resolve({}, db);
    expect(box1.masterKeySource).toBe('auto_db');
    const persistedKey = await getSetting(db, SETTING_AUTO_MASTER_KEY);
    expect(persistedKey).toMatch(/^[0-9a-f]{64}$/);

    // Subsequent resolve reuses the same key
    const box2 = await CryptoBox.resolve({}, db);
    expect(box2.masterKeySource).toBe('auto_db');

    await setEncryptedSetting(db, box1, 'cf.api_token_enc', 'demo_token_placeholder');
    const rawStored = await getSetting(db, 'cf.api_token_enc');
    expect(rawStored?.startsWith('v2.')).toBe(true);
    expect(rawStored).not.toContain('demo_token_placeholder');

    expect(await getEncryptedSetting(db, box2, 'cf.api_token_enc')).toBe('demo_token_placeholder');

    // Cross-key AAD swap must fail decryption
    await setSetting(db, 'tgbot.bot_token_enc', rawStored!);
    await expect(getEncryptedSetting(db, box2, 'tgbot.bot_token_enc')).rejects.toThrow();

    await deleteSetting(db, 'tgbot.bot_token_enc');
    expect(await getSetting(db, 'tgbot.bot_token_enc')).toBeNull();
  });

  it('writes and paginates immutable audit logs', async () => {
    const id1 = await writeAudit(db, {
      userId: 'usr_1',
      actorKind: 'session',
      action: 'account.create',
      accountId: 'acc_1',
      target: 'SIN',
      detail: 'created account',
      ip: '192.0.2.10',
      result: 'ok',
      createdAt: 1_760_000_001,
    });
    const id2 = await writeAudit(db, {
      userId: 'usr_1',
      actorKind: 'api_token',
      tokenId: 'tok_1',
      action: 'instance.action',
      accountId: 'acc_1',
      target: 'inst-demo',
      detail: 'SOFTSTOP',
      ip: '192.0.2.11',
      result: 'ok',
      createdAt: 1_760_000_002,
    });
    expect(id2).toBeGreaterThan(id1);

    const page1 = await listAuditLogs(db, { accountId: 'acc_1', limit: 1 });
    expect(page1.entries).toHaveLength(1);
    expect(page1.entries[0]!.id).toBe(id2);
    expect(page1.entries[0]!.actorKind).toBe('api_token');
    expect(page1.hasMore).toBe(true);

    const page2 = await listAuditLogs(db, {
      accountId: 'acc_1',
      beforeId: page1.entries[0]!.id,
      limit: 10,
    });
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]!.id).toBe(id1);
    expect(page2.hasMore).toBe(false);
  });

  it('enforces optimistic locking on claimDueTask for automation_tasks and hunt_tasks', async () => {
    const now = 1_760_000_100;
    // Insert parent account to satisfy FK
    await db
      .prepare(
        `INSERT INTO accounts (id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint, key_ciphertext, default_region, created_at, updated_at)
         VALUES ('acc_lock', 'LockTest', 'LCK', 1, 'ocid1.tenancy.oc1..demo1', 'ocid1.user.oc1..demo1', 'aa:bb', 'v2.dummy', 'ap-singapore-1', ?, ?)`,
      )
      .bind(now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO automation_tasks (id, kind, account_id, region, instance_id, state, spec_json, interval_sec, next_run_at, locked_until, created_at, updated_at)
         VALUES ('auto_1', 'ip_rotate', 'acc_lock', 'ap-singapore-1', 'inst_1', 'running', '{}', 60, ?, 0, ?, ?)`,
      )
      .bind(now - 10, now, now)
      .run();

    // First claim succeeds
    const claimed1 = await claimDueTask(db, {
      table: 'automation_tasks',
      lockDurationSec: 60,
      nowSec: now,
    });
    expect(claimed1?.id).toBe('auto_1');
    expect(claimed1?.locked_until).toBe(now + 60);

    // Second concurrent claim at same timestamp returns null (locked)
    const claimed2 = await claimDueTask(db, {
      table: 'automation_tasks',
      lockDurationSec: 60,
      nowSec: now + 5,
    });
    expect(claimed2).toBeNull();

    // After lock expiry, another worker can reclaim
    const claimed3 = await claimDueTask(db, {
      table: 'automation_tasks',
      lockDurationSec: 60,
      nowSec: now + 61,
    });
    expect(claimed3?.id).toBe('auto_1');

    // Explicit release allows immediate reclaim
    await releaseTaskLock(db, 'automation_tasks', 'auto_1');
    const claimed4 = await claimDueTask(db, {
      table: 'automation_tasks',
      lockDurationSec: 30,
      nowSec: now + 62,
    });
    expect(claimed4?.id).toBe('auto_1');

    // Also test hunt_tasks optimistic lock
    await db
      .prepare(
        `INSERT INTO hunt_tasks (id, account_id, region, name, spec, state, next_at, locked_until, created_at, updated_at)
         VALUES ('hunt_1', 'acc_lock', 'ap-singapore-1', 'arm-hunt', '{}', 'running', ?, 0, ?, ?)`,
      )
      .bind(now - 5, now, now)
      .run();

    const hunt1 = await claimDueTask(db, { table: 'hunt_tasks', lockDurationSec: 45, nowSec: now });
    expect(hunt1?.id).toBe('hunt_1');
    expect(await claimDueTask(db, { table: 'hunt_tasks', lockDurationSec: 45, nowSec: now + 1 })).toBeNull();
  });

  it('enforces fixed-window rate limits and rejects zero/negative limits strictly', async () => {
    const base = 1_760_001_000;

    // Zero limit must strictly deny (never treat 0 as unlimited)
    const zeroRes = await checkRateLimit(db, 'login:zero', 0, 60, base);
    expect(zeroRes.allowed).toBe(false);

    const r1 = await checkRateLimit(db, 'login:192.0.2.5', 2, 60, base);
    expect(r1.allowed).toBe(true);
    expect(r1.count).toBe(1);
    expect(r1.remaining).toBe(1);

    const r2 = await checkRateLimit(db, 'login:192.0.2.5', 2, 60, base + 10);
    expect(r2.allowed).toBe(true);
    expect(r2.count).toBe(2);
    expect(r2.remaining).toBe(0);

    const r3 = await checkRateLimit(db, 'login:192.0.2.5', 2, 60, base + 20);
    expect(r3.allowed).toBe(false);
    expect(r3.count).toBe(3);

    // After window expiry, counter resets cleanly
    const r4 = await checkRateLimit(db, 'login:192.0.2.5', 2, 60, base + 61);
    expect(r4.allowed).toBe(true);
    expect(r4.count).toBe(1);

    const purged = await purgeExpiredRateLimits(db, base + 500);
    expect(purged).toBeGreaterThanOrEqual(1);
  });

  it('passes EXPLAIN QUERY PLAN zero SCAN/AUTOMATIC gate across all hot queries and cleanup ranges (M-P2-06)', async () => {
    await ensureSchema(db);
    const hotQueries: Array<{ sql: string; binds?: unknown[] }> = [
      {
        sql: "DELETE FROM settings WHERE key >= 'webauthn.challenge.' AND key < 'webauthn.challenge/' AND updated_at < ?",
        binds: [1_760_000_000],
      },
      {
        sql: "DELETE FROM settings WHERE key >= 'security.danger_elev:' AND key < 'security.danger_elev;' AND CAST(value AS INTEGER) <= ?",
        binds: [1_760_000_000],
      },
      {
        sql: 'DELETE FROM oauth_codes WHERE expires_at <= ?',
        binds: [1_760_000_000],
      },
      {
        sql: 'SELECT * FROM accounts WHERE created_at >= 0 ORDER BY created_at ASC',
      },
      {
        sql: "SELECT * FROM accounts WHERE alias >= '' ORDER BY alias ASC, id ASC",
      },
      {
        sql: 'SELECT * FROM api_tokens WHERE kind = ? ORDER BY created_at DESC',
        binds: ['static'],
      },
      {
        sql: 'SELECT * FROM api_tokens WHERE created_at >= 0 ORDER BY created_at DESC',
      },
      {
        sql: 'SELECT * FROM hunt_tasks WHERE created_at >= 0 ORDER BY created_at DESC',
      },
      {
        sql: 'SELECT * FROM automation_tasks WHERE created_at >= 0 ORDER BY created_at DESC',
      },
      {
        sql: 'SELECT * FROM notification_channels WHERE created_at >= 0 ORDER BY created_at ASC',
      },
      {
        sql: 'SELECT COUNT(*) AS cnt FROM passkey_credentials p JOIN users u ON u.id = p.user_id WHERE u.disabled = 0',
      },
      {
        sql: "SELECT i.* FROM instances i WHERE i.lifecycle_state != 'TERMINATED' AND i.time_created >= 0 ORDER BY i.time_created DESC, i.display_name ASC",
      },
      {
        sql: "SELECT i.* FROM instances i WHERE i.display_name >= '' AND i.lifecycle_state != 'TERMINATED' ORDER BY i.display_name ASC, i.id ASC",
      },
      {
        sql: "SELECT * FROM jobs WHERE status = 'running' AND locked_until <= ?",
        binds: [1_760_000_000],
      },
      {
        sql: "SELECT id FROM jobs WHERE status = 'running' AND (locked_until IS NULL OR locked_until < ?) AND COALESCE(updated_at, created_at) < ? LIMIT ?",
        binds: [1_760_000_000, 1_759_999_100, 50],
      },
      {
        sql: "UPDATE jobs SET status = 'failed', finished_at = COALESCE(finished_at, ?), updated_at = ?, locked_until = 0, error = CASE WHEN error = '' THEN ? ELSE error END WHERE id = ? AND status = 'running' AND (locked_until IS NULL OR locked_until < ?) AND COALESCE(updated_at, created_at) < ?",
        binds: [1_760_000_000, 1_760_000_000, 'timeout', 'job_1', 1_760_000_000, 1_759_999_100],
      },
      {
        sql: "UPDATE jobs SET status = 'canceled', summary = ?, error = CASE WHEN ? != '' AND error = '' THEN ? ELSE error END, locked_until = 0, finished_at = COALESCE(finished_at, ?), updated_at = ? WHERE id = ? AND status IN ('queued', 'running')",
        binds: ['已终止', '已终止', '已终止', 1_760_000_000, 1_760_000_000, 'job_1'],
      },
      {
        sql: "SELECT key, value FROM settings WHERE key >= '' ORDER BY key ASC",
      },
      {
        sql: "SELECT * FROM capacity_watches WHERE created_at >= 0 ORDER BY created_at DESC",
      },
      {
        sql: 'SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at FROM users WHERE created_at >= 0 ORDER BY created_at ASC',
      },
      {
        sql: 'SELECT * FROM automation_tasks WHERE kind = ? AND created_at >= 0 ORDER BY created_at DESC',
        binds: ['ip_rotate'],
      },
      {
        sql: 'SELECT id, kind, name, config, enabled FROM notification_channels WHERE enabled = 1 ORDER BY created_at ASC',
      },
      {
        sql: 'SELECT * FROM jobs WHERE created_at >= 0 ORDER BY created_at DESC LIMIT ?',
        binds: [100],
      },
      {
        sql: "SELECT * FROM jobs WHERE status = 'queued' AND created_at >= 0 UNION ALL SELECT * FROM jobs WHERE status = 'running' AND created_at >= 0 ORDER BY created_at DESC LIMIT ?",
        binds: [100],
      },
      {
        sql: 'SELECT id, user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at FROM audit_logs WHERE id > 0 ORDER BY id DESC LIMIT ?',
        binds: [101],
      },
      {
        sql: 'SELECT COUNT(*) AS cnt FROM audit_logs WHERE account_id = ?',
        binds: ['acc_1'],
      },
      {
        sql: 'SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = ?',
        binds: ['settings_update'],
      },
      {
        sql: 'SELECT COUNT(*) AS cnt FROM audit_logs WHERE actor_kind = ?',
        binds: ['session'],
      },
      {
        sql: "SELECT instance_id, note, updated_at FROM instance_notes WHERE instance_id > '' ORDER BY instance_id ASC",
      },
    ];

    for (const q of hotQueries) {
      const prepared = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`);
      const stmt = q.binds ? prepared.bind(...q.binds) : prepared;
      const plan = await stmt.all<{ detail: string }>();
      const detail = plan.results.map((r) => r.detail).join(' | ');
      expect(detail, `Hot query must not SCAN, AUTOMATIC, or TEMP B-TREE: ${q.sql} -> ${detail}`).not.toMatch(
        /\bSCAN\b|\bAUTOMATIC\b|USE TEMP B-TREE/,
      );
    }
  });
});
