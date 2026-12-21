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
      d1Databases: ['DB', 'MIGRATION_TEST_DB'],
    });
    db = await mf.getD1Database('DB');
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('ensureSchema is idempotent and creates all 18 expected tables (excluding proxies & ssh_connections)', async () => {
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

  it('migrations/0001_init.sql executes cleanly against a fresh D1 database', async () => {
    const migDb = await mf.getD1Database('MIGRATION_TEST_DB');
    const sqlPath = path.resolve(process.cwd(), 'migrations/0001_init.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    // Strip single-line SQL comments and split by statement terminator
    const statements = rawSql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

    await migDb.batch(statements.map((s) => migDb.prepare(s)));

    const rows = await migDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>();
    const tableNames = new Set(rows.results.map((r) => r.name));
    for (const expected of EXPECTED_TABLES) {
      expect(tableNames.has(expected)).toBe(true);
    }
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
});
