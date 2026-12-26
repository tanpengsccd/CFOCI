import type { CryptoBox } from '../crypto/cryptobox';
import { ensureSchema } from './schema';

export { ensureSchema, EXPECTED_TABLES, SCHEMA_STATEMENTS } from './schema';

export function nowUnixSec(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000);
}

/* ---------- Settings KV Helpers ---------- */

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return row ? row.value : null;
}

export async function setSetting(
  db: D1Database,
  key: string,
  value: string,
  nowSec = nowUnixSec(),
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(key, value, nowSec)
    .run();
}

export async function deleteSetting(db: D1Database, key: string): Promise<void> {
  await ensureSchema(db);
  await db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
}

export async function getSettingJson<T>(db: D1Database, key: string): Promise<T | null> {
  const raw = await getSetting(db, key);
  if (raw === null || raw === '') {
    return null;
  }
  return JSON.parse(raw) as T;
}

export async function setSettingJson(
  db: D1Database,
  key: string,
  value: unknown,
  nowSec = nowUnixSec(),
): Promise<void> {
  await setSetting(db, key, JSON.stringify(value), nowSec);
}

export async function listRawSettings(db: D1Database): Promise<Record<string, string>> {
  await ensureSchema(db);
  const res = await db
    .prepare("SELECT key, value FROM settings WHERE key >= '' ORDER BY key ASC")
    .all<{ key: string; value: string }>();
  const out: Record<string, string> = {};
  for (const row of res.results) {
    out[row.key] = row.value;
  }
  return out;
}

/* ---------- Encrypted Settings Helpers ---------- */

function settingAad(key: string): string {
  return `setting:${key}`;
}

export async function setEncryptedSetting(
  db: D1Database,
  box: CryptoBox,
  key: string,
  plaintext: string,
  nowSec = nowUnixSec(),
): Promise<void> {
  if (!plaintext) {
    await deleteSetting(db, key);
    return;
  }
  const sealed = await box.encrypt(plaintext, settingAad(key));
  await setSetting(db, key, sealed, nowSec);
}

export async function getEncryptedSetting(
  db: D1Database,
  box: CryptoBox,
  key: string,
): Promise<string | null> {
  const raw = await getSetting(db, key);
  if (!raw) {
    return null;
  }
  return box.decrypt(raw, settingAad(key));
}

/* ---------- Immutable Audit Logs ---------- */

export type AuditActorKind = 'session' | 'api_token' | 'oauth' | 'tgbot' | 'cron' | 'system';
export type AuditResult = 'ok' | 'fail';

export interface AuditLogInput {
  userId?: string;
  actorKind?: AuditActorKind;
  tokenId?: string;
  action: string;
  accountId?: string;
  target?: string;
  detail?: string;
  ip?: string;
  result?: AuditResult;
  createdAt?: number;
}

export interface AuditLogEntry {
  id: number;
  userId: string;
  actorKind: AuditActorKind;
  tokenId: string;
  action: string;
  accountId: string;
  target: string;
  detail: string;
  ip: string;
  result: AuditResult;
  createdAt: number;
}

export async function writeAudit(db: D1Database, entry: AuditLogInput): Promise<number> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `INSERT INTO audit_logs
       (user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      entry.userId ?? '',
      entry.actorKind ?? 'session',
      entry.tokenId ?? '',
      entry.action,
      entry.accountId ?? '',
      entry.target ?? '',
      entry.detail ?? '',
      entry.ip ?? '',
      entry.result ?? 'ok',
      entry.createdAt ?? nowUnixSec(),
    )
    .run();

  return Number(result.meta.last_row_id ?? 0);
}

export interface ListAuditFilter {
  userId?: string;
  actorKind?: AuditActorKind;
  accountId?: string;
  action?: string;
  beforeId?: number;
  limit?: number;
}

export async function listAuditLogs(
  db: D1Database,
  filter: ListAuditFilter = {},
): Promise<{ entries: AuditLogEntry[]; hasMore: boolean }> {
  await ensureSchema(db);
  const clauses: string[] = ['id > 0'];
  const params: unknown[] = [];

  if (filter.userId) {
    clauses.push('user_id = ?');
    params.push(filter.userId);
  }
  if (filter.actorKind) {
    clauses.push('actor_kind = ?');
    params.push(filter.actorKind);
  }
  if (filter.accountId) {
    clauses.push('account_id = ?');
    params.push(filter.accountId);
  }
  if (filter.action) {
    clauses.push('action = ?');
    params.push(filter.action);
  }
  if (filter.beforeId && filter.beforeId > 0) {
    clauses.push('id < ?');
    params.push(filter.beforeId);
  }

  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  params.push(limit + 1);

  const rows = await db
    .prepare(
      `SELECT id, user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at
       FROM audit_logs
       WHERE ${clauses.join(' AND ')}
       ORDER BY id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<{
      id: number;
      user_id: string;
      actor_kind: AuditActorKind;
      token_id: string;
      action: string;
      account_id: string;
      target: string;
      detail: string;
      ip: string;
      result: AuditResult;
      created_at: number;
    }>();

  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  return {
    hasMore,
    entries: slice.map((r) => ({
      id: r.id,
      userId: r.user_id,
      actorKind: r.actor_kind || 'session',
      tokenId: r.token_id,
      action: r.action,
      accountId: r.account_id,
      target: r.target,
      detail: r.detail,
      ip: r.ip,
      result: r.result,
      createdAt: r.created_at,
    })),
  };
}

/* ---------- Optimistic Lock Task Claimer ---------- */

export type ClaimableTaskTable = 'automation_tasks' | 'hunt_tasks';

export interface ClaimDueTaskOptions {
  table: ClaimableTaskTable;
  lockDurationSec?: number;
  nowSec?: number;
  candidateLimit?: number;
}

export interface ClaimedTaskRow {
  id: string;
  account_id: string;
  region: string;
  state: string;
  locked_until: number;
  [key: string]: unknown;
}

/**
 * 乐观锁原子认领一条到期且未加锁的任务，避免 Cron 重入或多 Isolate 并发重复执行。
 */
export async function claimDueTask<T extends ClaimedTaskRow = ClaimedTaskRow>(
  db: D1Database,
  opts: ClaimDueTaskOptions,
): Promise<T | null> {
  await ensureSchema(db);
  const now = opts.nowSec ?? nowUnixSec();
  const lockDuration = Math.max(opts.lockDurationSec ?? 120, 5);
  const lockUntil = now + lockDuration;
  const candidateLimit = Math.min(Math.max(opts.candidateLimit ?? 10, 1), 50);

  if (opts.table === 'hunt_tasks') {
    return db.prepare(`UPDATE hunt_tasks SET locked_until = ?, updated_at = ?
      WHERE id = (SELECT id FROM hunt_tasks
        WHERE state = 'running' AND next_at <= ? AND locked_until <= ? AND succeeded_count < target_count
        ORDER BY next_at ASC LIMIT 1)
      RETURNING *`).bind(lockUntil, now, now, now).first<T>();
  }
  const selectSql = `SELECT * FROM automation_tasks
    WHERE state = 'running' AND next_run_at <= ? AND locked_until <= ?
    ORDER BY next_run_at ASC LIMIT ?`;
  const updateSql = `UPDATE automation_tasks SET locked_until = ?, updated_at = ?
    WHERE id = ? AND state = 'running' AND next_run_at <= ? AND locked_until <= ?`;

  const candidates = await db.prepare(selectSql).bind(now, now, candidateLimit).all<T>();
  for (const row of candidates.results) {
    const res = await db
      .prepare(updateSql)
      .bind(lockUntil, now, row.id, now, now)
      .run();
    if ((res.meta.changes ?? 0) === 1) {
      return { ...row, locked_until: lockUntil };
    }
  }
  return null;
}

export async function releaseTaskLock(
  db: D1Database,
  table: ClaimableTaskTable,
  taskId: string,
): Promise<void> {
  await ensureSchema(db);
  const sql =
    table === 'automation_tasks'
      ? 'UPDATE automation_tasks SET locked_until = 0 WHERE id = ?'
      : 'UPDATE hunt_tasks SET locked_until = 0 WHERE id = ?';
  await db.prepare(sql).bind(taskId).run();
}

/* ---------- D1 Fixed-Window Rate Limiter ---------- */

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  resetAt: number;
}

/**
 * 固定时间窗限频计数。
 * 安全基线：limit <= 0 视为严格拒收（绝不把 0 误判为不限）。
 */
export async function checkRateLimit(
  db: D1Database,
  bucketKey: string,
  limit: number,
  windowSeconds: number,
  nowSec = nowUnixSec(),
): Promise<RateLimitResult> {
  await ensureSchema(db);
  const windowSec = Math.max(Math.floor(windowSeconds), 1);
  if (!Number.isFinite(limit) || limit <= 0) {
    return {
      allowed: false,
      count: 0,
      limit: Math.max(0, Math.floor(limit || 0)),
      remaining: 0,
      resetAt: nowSec + windowSec,
    };
  }

  const maxAllowed = Math.floor(limit);
  const nextExpires = nowSec + windowSec;

  // 原子 upsert：窗口已过期则归零重启，否则在当前窗口内自增。
  await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, count, window_start, expires_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.window_start ELSE rate_limits.window_start END,
         expires_at = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.expires_at ELSE rate_limits.expires_at END`,
    )
    .bind(bucketKey, nowSec, nextExpires)
    .run();

  const row = await db
    .prepare('SELECT count, expires_at FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first<{ count: number; expires_at: number }>();

  const count = row?.count ?? 1;
  const resetAt = row?.expires_at ?? nextExpires;
  const allowed = count <= maxAllowed;

  return {
    allowed,
    count,
    limit: maxAllowed,
    remaining: Math.max(0, maxAllowed - count),
    resetAt,
  };
}

export async function purgeExpiredRateLimits(
  db: D1Database,
  nowSec = nowUnixSec(),
): Promise<number> {
  await ensureSchema(db);
  const res = await db
    .prepare('DELETE FROM rate_limits WHERE expires_at <= ?')
    .bind(nowSec)
    .run();
  return Number(res.meta.changes ?? 0);
}

/* ---------- Workspace L2 Persistent Snapshot Cache ---------- */

export type WorkspaceSyncState = 'fresh' | 'cached' | 'partial' | 'cooldown';

export interface WorkspaceSnapshotRow {
  account_id: string;
  payload_json: string;
  synced_at: number;
  quota_synced_at: number;
  last_attempt_at: number;
  cooldown_until: number;
  sync_warning: string;
  sync_state: WorkspaceSyncState;
}

export async function getWorkspaceSnapshot(
  db: D1Database,
  accountId: string,
): Promise<WorkspaceSnapshotRow | null> {
  await ensureSchema(db);
  return db
    .prepare('SELECT * FROM workspace_snapshots WHERE account_id = ?')
    .bind(accountId)
    .first<WorkspaceSnapshotRow>();
}

export async function listWorkspaceSnapshots(
  db: D1Database,
): Promise<WorkspaceSnapshotRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare("SELECT * FROM workspace_snapshots WHERE account_id > ''")
    .all<WorkspaceSnapshotRow>();
  return res.results;
}

/**
 * 原子抢占某账号的远端探测租约槽，防止多个 Workers Isolate 或同 Isolate 并发穿透向 OCI 重复发请求。
 * 写入短租约 `$.syncLeaseUntil` 以便并发请求识别“正在同步”而非误报 45s 冷却；
 * 返回 true 表示本请求赢得探测权并持有围栏令牌 `last_attempt_at = nowMs`。
 */
export async function claimWorkspaceProbeSlot(
  db: D1Database,
  accountId: string,
  nowMs: number,
  leaseUntilMs: number,
): Promise<boolean> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT OR IGNORE INTO workspace_snapshots
       (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
       VALUES (?, '{}', 0, 0, 0, 0, '', 'cached')`,
    )
    .bind(accountId)
    .run();

  const res = await db
    .prepare(
      `UPDATE workspace_snapshots
       SET last_attempt_at = ?,
           cooldown_until = ?,
           payload_json = CASE
             WHEN json_valid(payload_json) THEN json_set(payload_json, '$.syncLeaseUntil', ?)
             ELSE json_object('syncLeaseUntil', ?)
           END
       WHERE account_id = ? AND cooldown_until <= ?`,
    )
    .bind(nowMs, leaseUntilMs, leaseUntilMs, leaseUntilMs, accountId, nowMs)
    .run();
  return Number(res.meta.changes ?? 0) === 1;
}

/** 探测发生未预期异常时安全释放当前围栏租约，避免账号被短租约卡住。 */
export async function releaseWorkspaceProbeSlot(
  db: D1Database,
  accountId: string,
  fencingLastAttemptAt: number,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `UPDATE workspace_snapshots
       SET cooldown_until = 0,
           payload_json = CASE
             WHEN json_valid(payload_json) THEN json_set(payload_json, '$.syncLeaseUntil', 0)
             ELSE '{}'
           END
       WHERE account_id = ? AND last_attempt_at = ?`,
    )
    .bind(accountId, fencingLastAttemptAt)
    .run();
}

/**
 * 保存工作台快照。
 * 当传入 `fencingLastAttemptAt` 时启用乐观围栏：仅在 `last_attempt_at = ? AND cooldown_until > 0`
 * 仍成立时才落库，防止在途探测回写覆盖探测期间触发的 `invalidateWorkspace`（dirty=1, cooldown_until=0）。
 */
export async function saveWorkspaceSnapshot(
  db: D1Database,
  row: WorkspaceSnapshotRow,
  fencingLastAttemptAt?: number,
): Promise<boolean> {
  await ensureSchema(db);
  if (fencingLastAttemptAt !== undefined) {
    const res = await db
      .prepare(
        `UPDATE workspace_snapshots
         SET payload_json = ?,
             synced_at = ?,
             quota_synced_at = ?,
             cooldown_until = ?,
             sync_warning = ?,
             sync_state = ?
         WHERE account_id = ?
           AND last_attempt_at = ?
           AND cooldown_until > 0`,
      )
      .bind(
        row.payload_json,
        row.synced_at,
        row.quota_synced_at,
        row.cooldown_until,
        row.sync_warning,
        row.sync_state,
        row.account_id,
        fencingLastAttemptAt,
      )
      .run();
    return Number(res.meta.changes ?? 0) === 1;
  }

  await db
    .prepare(
      `INSERT INTO workspace_snapshots
       (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         payload_json = excluded.payload_json,
         synced_at = excluded.synced_at,
         quota_synced_at = excluded.quota_synced_at,
         last_attempt_at = excluded.last_attempt_at,
         cooldown_until = excluded.cooldown_until,
         sync_warning = excluded.sync_warning,
         sync_state = excluded.sync_state`,
    )
    .bind(
      row.account_id,
      row.payload_json,
      row.synced_at,
      row.quota_synced_at,
      row.last_attempt_at,
      row.cooldown_until,
      row.sync_warning,
      row.sync_state,
    )
    .run();
  return true;
}

/**
 * 精准标记单个（或全部）账号的工作台快照待轻量刷新，保留已有 payload_json 供超时保底合并并解除冷却。
 * 传入 `{ clearAuthError: true }` 时同时清除陈旧 `authError`（如更新私钥或区域后解除 401 刷新死锁）。
 */
export async function markWorkspaceSnapshotDirty(
  db: D1Database,
  accountId?: string,
  opts?: { clearAuthError?: boolean },
): Promise<void> {
  await ensureSchema(db);
  const patchExpr = opts?.clearAuthError
    ? `CASE WHEN json_valid(payload_json) THEN json_set(payload_json, '$.dirty', json('true'), '$.authError', '', '$.syncLeaseUntil', 0) ELSE '{"dirty":true,"authError":"","syncLeaseUntil":0}' END`
    : `CASE WHEN json_valid(payload_json) THEN json_set(payload_json, '$.dirty', json('true'), '$.syncLeaseUntil', 0) ELSE '{"dirty":true,"syncLeaseUntil":0}' END`;

  if (accountId) {
    await db
      .prepare(
        `UPDATE workspace_snapshots
         SET payload_json = ${patchExpr},
             cooldown_until = 0
         WHERE account_id = ?`,
      )
      .bind(accountId)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE workspace_snapshots
       SET payload_json = ${patchExpr},
           cooldown_until = 0
       WHERE account_id > ''`,
    )
    .run();
}

export async function deleteWorkspaceSnapshot(
  db: D1Database,
  accountId?: string,
): Promise<void> {
  await ensureSchema(db);
  if (accountId) {
    await db.prepare('DELETE FROM workspace_snapshots WHERE account_id = ?').bind(accountId).run();
    return;
  }
  await db.prepare("DELETE FROM workspace_snapshots WHERE account_id > ''").run();
}

/**
 * 凭据体检确认 401/凭据致命错误时，同步将已有工作台快照写入 authError 并将 sync_state 保持合法枚举 'cached'，
 * 防止旧 ok 快照掩盖凭据异常或触发 workspace_snapshots.sync_state CHECK 违例。
 */
export async function markWorkspaceSnapshotAuthError(
  db: D1Database,
  accountId: string,
  message: string,
): Promise<void> {
  await ensureSchema(db);
  const errMsg = message.trim() || '凭据校验失败（401）';
  await db
    .prepare(
      `UPDATE workspace_snapshots
       SET sync_state = 'cached',
           sync_warning = '',
           cooldown_until = 0,
           payload_json = CASE
             WHEN json_valid(payload_json) THEN json_set(payload_json, '$.authError', ?, '$.dirty', json('false'), '$.syncLeaseUntil', 0)
             ELSE json_object('authError', ?, 'dirty', json('false'), 'syncLeaseUntil', 0)
           END
       WHERE account_id = ?`,
    )
    .bind(errMsg, errMsg, accountId)
    .run();
}

/* ---------- Stale Running Jobs Reaper ---------- */

/** 无活跃租约锁的 running 任务超过 15 分钟未更新即视为僵尸孤儿任务并自动回收 */
export const STALE_RUNNING_JOB_THRESHOLD_SEC = 900;

export const STALE_RUNNING_JOB_ERROR =
  '任务执行超时或已中断（超过 15 分钟未更新，系统已自动回收）';

/**
 * 自动回收超过阈值且未持有有效租约锁的僵尸 running 任务。
 *
 * - 使用 idx_jobs_status_locked(status, locked_until) 索引检索候选 ID，再按主键条件更新，
 *   保证 EXPLAIN QUERY PLAN 严格 0 SCAN / 0 TEMP B-TREE；
 * - 对仍持锁（locked_until >= now）的活跃 9 步救砖/同步任务绝不误杀；
 * - 返回实际被回收的 job ID 列表，供调用方广播 job.updated 令前端顶栏角标即刻归零。
 */
export async function reapStaleRunningJobs(
  db: D1Database,
  nowSec = nowUnixSec(),
  opts?: { thresholdSec?: number; limit?: number },
): Promise<string[]> {
  await ensureSchema(db);
  const thresholdSec = Math.max(60, opts?.thresholdSec ?? STALE_RUNNING_JOB_THRESHOLD_SEC);
  const staleBefore = nowSec - thresholdSec;
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);

  const candidates = await db
    .prepare(
      `SELECT id
       FROM jobs
       WHERE status = 'running'
         AND (locked_until IS NULL OR locked_until < ?)
         AND COALESCE(updated_at, created_at) < ?
       LIMIT ?`,
    )
    .bind(nowSec, staleBefore, limit)
    .all<{ id: string }>();

  const reapedIds: string[] = [];
  for (const row of candidates.results) {
    const res = await db
      .prepare(
        `UPDATE jobs
         SET status = 'failed',
             finished_at = COALESCE(finished_at, ?),
             updated_at = ?,
             locked_until = 0,
             error = CASE WHEN error = '' THEN ? ELSE error END
         WHERE id = ?
           AND status = 'running'
           AND (locked_until IS NULL OR locked_until < ?)
           AND COALESCE(updated_at, created_at) < ?`,
      )
      .bind(nowSec, nowSec, STALE_RUNNING_JOB_ERROR, row.id, nowSec, staleBefore)
      .run();
    if (Number(res.meta.changes ?? 0) === 1) {
      reapedIds.push(row.id);
    }
  }
  return reapedIds;
}
