import { newId } from '../crypto';
import { ensureSchema } from '../db';
import type { SubrequestBudget } from '../oci';
import type { Env } from '../types/env';
import { runtimeNowSec } from './runtime';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted';

export const PUBLISH_EVENT_TIMEOUT_MS = 6_000;

export interface JobStepDTO {
  at: string;
  text: string;
}

export interface JobDTO {
  id: string;
  kind: string;
  title: string;
  accountId?: string;
  instanceId?: string;
  status: JobStatus;
  progress: number;
  steps: JobStepDTO[];
  summary?: string;
  error?: string;
  result?: unknown;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

interface JobRow {
  id: string;
  kind: string;
  title: string;
  account_id: string;
  instance_id: string;
  status: JobStatus;
  progress: number;
  steps: string;
  summary: string;
  error: string;
  result: string | null;
  locked_until?: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface ServerEventPayload {
  type:
    | 'instance.updated'
    | 'instance.removed'
    | 'instance.error'
    | 'instance.network'
    | 'account.status'
    | 'sync.started'
    | 'sync.finished'
    | 'job.updated';
  at?: string;
  instanceId?: string;
  accountId?: string;
  state?: string;
  message?: string;
  data?: unknown;
}

const SECRET_JOB_RESULT_KEYS = new Set(['encryptedPassword', 'generatedPassword']);

/**
 * 剥离任意作业结果对象中的救砖密文与明文密码字段，确保列表/详情/REST v1/MCP/SSE 广播零泄露。
 */
export function sanitizeJobResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return result;
  }
  const src = result as Record<string, unknown>;
  let hasSecret = false;
  for (const key of SECRET_JOB_RESULT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(src, key)) {
      hasSecret = true;
      break;
    }
  }
  if (!hasSecret) return result;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!SECRET_JOB_RESULT_KEYS.has(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

export function sanitizeJobDto(job: JobDTO): JobDTO {
  if (job.result === undefined) return job;
  const sanitized = sanitizeJobResult(job.result);
  if (sanitized === job.result) return job;
  return { ...job, result: sanitized };
}

function sanitizeEventData(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return data;
  }
  const obj = sanitizeJobResult(data) as Record<string, unknown>;
  if (obj.result !== undefined) {
    const cleanResult = sanitizeJobResult(obj.result);
    if (cleanResult !== obj.result) {
      return { ...obj, result: cleanResult };
    }
  }
  return obj;
}

function unixToIso(sec: number | null | undefined): string | undefined {
  if (!sec || sec <= 0) return undefined;
  return new Date(sec * 1000).toISOString();
}

function rowToJobDto(row: JobRow, includeSecrets = false): JobDTO {
  let steps: JobStepDTO[] = [];
  try {
    const parsed = JSON.parse(row.steps);
    if (Array.isArray(parsed)) steps = parsed as JobStepDTO[];
  } catch {
    steps = [];
  }
  let result: unknown = undefined;
  if (row.result) {
    try {
      result = JSON.parse(row.result);
    } catch {
      result = row.result;
    }
  }
  if (!includeSecrets && result !== undefined) {
    result = sanitizeJobResult(result);
  }
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    ...(row.account_id ? { accountId: row.account_id } : {}),
    ...(row.instance_id ? { instanceId: row.instance_id } : {}),
    status: row.status,
    progress: row.progress,
    steps,
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(result !== undefined ? { result } : {}),
    createdAt: new Date(row.created_at * 1000).toISOString(),
    ...(row.started_at ? { startedAt: unixToIso(row.started_at) } : {}),
    ...(row.finished_at ? { finishedAt: unixToIso(row.finished_at) } : {}),
  };
}

async function fetchStubWithTimeout(
  stub: DurableObjectStub,
  url: string,
  init: RequestInit,
  timeoutMs = PUBLISH_EVENT_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`EventHub 请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);
  });
  timeoutPromise.catch(() => undefined);
  try {
    return await Promise.race([
      stub.fetch(url, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function publishEvent(
  env: Env,
  event: ServerEventPayload,
  opts?: {
    budget?: SubrequestBudget;
    timeoutMs?: number;
    onBroadcast?: (event: Record<string, unknown>) => void;
  },
): Promise<void> {
  const payload: ServerEventPayload = {
    ...event,
    ...(event.data !== undefined ? { data: sanitizeEventData(event.data) } : {}),
    at: event.at ?? new Date().toISOString(),
  };
  if (opts?.onBroadcast) {
    try {
      opts.onBroadcast(payload as unknown as Record<string, unknown>);
    } catch {
      // 本地直连广播为旁路通知，不阻塞主链路。
    }
    return;
  }
  if (!env.EVENT_HUB) return;
  if (opts?.budget) {
    if (!opts.budget.canSpend(1)) return;
    opts.budget.consume(1);
  }
  try {
    const id = env.EVENT_HUB.idFromName('global');
    const stub = env.EVENT_HUB.get(id);
    await fetchStubWithTimeout(
      stub,
      'https://event-hub.internal/broadcast',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      opts?.timeoutMs ?? PUBLISH_EVENT_TIMEOUT_MS,
    );
  } catch {
    // EventHub 广播为旁路通知，不阻塞主链路。
  }
}

export async function scheduleRescueAlarm(
  env: Env,
  jobId: string,
  delayMs = 15_000,
  opts?: { budget?: SubrequestBudget; timeoutMs?: number },
): Promise<void> {
  if (!env.EVENT_HUB) return;
  if (opts?.budget) {
    if (!opts.budget.canSpend(1)) return;
    opts.budget.consume(1);
  }
  try {
    const id = env.EVENT_HUB.idFromName('global');
    const stub = env.EVENT_HUB.get(id);
    await fetchStubWithTimeout(
      stub,
      'https://event-hub.internal/schedule-rescue',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, delayMs }),
      },
      opts?.timeoutMs ?? PUBLISH_EVENT_TIMEOUT_MS,
    );
  } catch {
    // 即使 DO Alarm 未启用，每分钟 Cron 仍会兜底推进状态机。
  }
}

export async function createJob(
  env: Env,
  input: {
    id?: string;
    kind: string;
    title: string;
    accountId?: string;
    instanceId?: string;
    status?: JobStatus;
    progress?: number;
    steps?: JobStepDTO[];
    summary?: string;
    result?: unknown;
    budget?: SubrequestBudget;
    onBroadcast?: (event: Record<string, unknown>) => void;
  },
): Promise<JobDTO> {
  await ensureSchema(env.DB);
  const id = input.id?.trim() || newId();
  const now = runtimeNowSec();
  const status: JobStatus = input.status ?? 'running';
  const startedAt = status === 'queued' ? null : now;
  const finishedAt = status === 'succeeded' || status === 'failed' || status === 'canceled' ? now : null;

  await env.DB.prepare(
    `INSERT INTO jobs (id, kind, title, account_id, instance_id, status, progress, steps, summary, error, result, locked_until, created_at, started_at, finished_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.kind,
      input.title,
      input.accountId ?? '',
      input.instanceId ?? '',
      status,
      input.progress ?? 0,
      JSON.stringify(input.steps ?? []),
      input.summary ?? '',
      input.result !== undefined ? JSON.stringify(input.result) : null,
      now,
      startedAt,
      finishedAt,
      now,
    )
    .run();

  const job = (await getJob(env.DB, id))!;
  await publishEvent(
    env,
    {
      type: 'job.updated',
      accountId: job.accountId,
      instanceId: job.instanceId,
      data: job,
    },
    { budget: input.budget, onBroadcast: input.onBroadcast },
  );
  return job;
}

/**
 * 内部专用：读取未脱敏的原始作业行（仅供自动救砖状态机与管理员一次性取密接口使用）。
 */
export async function getJobRaw(
  db: D1Database,
  id: string,
): Promise<{ job: JobDTO; lockedUntil: number; rawResult: string | null } | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT id, kind, title, account_id, instance_id, status, progress, steps, summary, error, result, locked_until, created_at, started_at, finished_at
       FROM jobs WHERE id = ?`,
    )
    .bind(id)
    .first<JobRow>();
  if (!row) return null;
  return {
    job: rowToJobDto(row, true),
    lockedUntil: row.locked_until ?? 0,
    rawResult: row.result,
  };
}

export async function getJob(db: D1Database, id: string): Promise<JobDTO | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT id, kind, title, account_id, instance_id, status, progress, steps, summary, error, result, created_at, started_at, finished_at
       FROM jobs WHERE id = ?`,
    )
    .bind(id)
    .first<JobRow>();
  return row ? rowToJobDto(row, false) : null;
}

export async function listJobs(
  db: D1Database,
  opts: { activeOnly?: boolean; kind?: string; limit?: number } = {},
): Promise<JobDTO[]> {
  await ensureSchema(db);
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const cols =
    'id, kind, title, account_id, instance_id, status, progress, steps, summary, error, result, created_at, started_at, finished_at';

  let rows: D1Result<JobRow>;
  if (opts.activeOnly) {
    const kindClause = opts.kind ? ' AND kind = ?' : '';
    const params = opts.kind ? [opts.kind, opts.kind, limit] : [limit];
    rows = await db
      .prepare(
        `SELECT ${cols} FROM jobs WHERE status = 'queued' AND created_at >= 0${kindClause}
         UNION ALL
         SELECT ${cols} FROM jobs WHERE status = 'running' AND created_at >= 0${kindClause}
         ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(...params)
      .all<JobRow>();
  } else {
    const clauses: string[] = ['created_at >= 0'];
    const params: unknown[] = [];
    if (opts.kind) {
      clauses.push('kind = ?');
      params.push(opts.kind);
    }
    params.push(limit);
    rows = await db
      .prepare(
        `SELECT ${cols}
         FROM jobs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(...params)
      .all<JobRow>();
  }

  return rows.results.map((r) => rowToJobDto(r, false));
}

export async function updateJob(
  env: Env,
  id: string,
  patch: {
    status?: JobStatus;
    progress?: number;
    addStep?: string;
    steps?: JobStepDTO[];
    summary?: string;
    error?: string;
    result?: unknown;
    expectedLockedUntil?: number;
    releaseLock?: boolean;
    budget?: SubrequestBudget;
    onBroadcast?: (event: Record<string, unknown>) => void;
  },
): Promise<JobDTO | null> {
  await ensureSchema(env.DB);
  const raw = await getJobRaw(env.DB, id);
  if (!raw) return null;
  const current = raw.job;

  const now = runtimeNowSec();
  const nextStatus = patch.status ?? current.status;
  const nextProgress =
    patch.progress !== undefined
      ? Math.max(current.progress, Math.min(100, patch.progress))
      : nextStatus === 'succeeded'
        ? 100
        : current.progress;

  const nextSteps = patch.steps ?? [...current.steps];
  if (patch.addStep) {
    nextSteps.push({ at: new Date(now * 1000).toISOString(), text: patch.addStep });
  }
  const nextSummary = patch.summary !== undefined ? patch.summary : (current.summary ?? '');
  const nextError = patch.error !== undefined ? patch.error : (current.error ?? '');
  const nextResult = patch.result !== undefined ? patch.result : current.result;

  const isTerminal =
    nextStatus === 'succeeded' ||
    nextStatus === 'failed' ||
    nextStatus === 'canceled' ||
    nextStatus === 'interrupted';

  let res: D1Result;
  if (patch.expectedLockedUntil !== undefined) {
    const nextLockedUntil = patch.releaseLock === false ? patch.expectedLockedUntil : 0;
    res = await env.DB.prepare(
      `UPDATE jobs
       SET status = ?, progress = ?, steps = ?, summary = ?, error = ?, result = ?,
           locked_until = ?,
           updated_at = ?,
           started_at = COALESCE(started_at, CASE WHEN ? = 'running' THEN ? ELSE NULL END),
           finished_at = CASE WHEN ? = 1 THEN COALESCE(finished_at, ?) ELSE finished_at END
       WHERE id = ? AND locked_until = ?`,
    )
      .bind(
        nextStatus,
        nextProgress,
        JSON.stringify(nextSteps),
        nextSummary,
        nextError,
        nextResult !== undefined ? JSON.stringify(nextResult) : null,
        nextLockedUntil,
        now,
        nextStatus,
        now,
        isTerminal ? 1 : 0,
        now,
        id,
        patch.expectedLockedUntil,
      )
      .run();
    if (Number(res.meta.changes ?? 0) !== 1) {
      return null;
    }
  } else {
    res = await env.DB.prepare(
      `UPDATE jobs
       SET status = ?, progress = ?, steps = ?, summary = ?, error = ?, result = ?,
           locked_until = CASE WHEN ? = 1 THEN 0 ELSE locked_until END,
           updated_at = ?,
           started_at = COALESCE(started_at, CASE WHEN ? = 'running' THEN ? ELSE NULL END),
           finished_at = CASE WHEN ? = 1 THEN COALESCE(finished_at, ?) ELSE finished_at END
       WHERE id = ?`,
    )
      .bind(
        nextStatus,
        nextProgress,
        JSON.stringify(nextSteps),
        nextSummary,
        nextError,
        nextResult !== undefined ? JSON.stringify(nextResult) : null,
        isTerminal ? 1 : 0,
        now,
        nextStatus,
        now,
        isTerminal ? 1 : 0,
        now,
        id,
      )
      .run();
    if (Number(res.meta.changes ?? 0) !== 1) {
      return null;
    }
  }

  const updated = (await getJob(env.DB, id))!;
  await publishEvent(
    env,
    {
      type: 'job.updated',
      accountId: updated.accountId,
      instanceId: updated.instanceId,
      data: updated,
    },
    { budget: patch.budget, onBroadcast: patch.onBroadcast },
  );
  return updated;
}

export async function cancelJob(
  env: Env,
  id: string,
): Promise<
  | { status: 'ok'; job: JobDTO; previousStatus: JobStatus }
  | { status: 'not_found' }
  | { status: 'conflict' }
> {
  await ensureSchema(env.DB);
  const job = await getJob(env.DB, id);
  if (!job) return { status: 'not_found' };
  if (job.status !== 'queued' && job.status !== 'running') {
    return { status: 'conflict' };
  }
  const now = runtimeNowSec();
  const isRunning = job.status === 'running';
  const summary = isRunning ? '已由管理员手动终止' : '已取消';
  const errorText = isRunning ? '已由管理员手动终止（任务已清理）' : '';

  // 原子条件更新：仅允许仍处于 queued/running 的任务转为 canceled，并同步释放租约锁
  const res = await env.DB.prepare(
    `UPDATE jobs
     SET status = 'canceled',
         summary = ?,
         error = CASE WHEN ? != '' AND error = '' THEN ? ELSE error END,
         locked_until = 0,
         finished_at = COALESCE(finished_at, ?),
         updated_at = ?
     WHERE id = ? AND status IN ('queued', 'running')`,
  )
    .bind(summary, errorText, errorText, now, now, id)
    .run();

  if (Number(res.meta.changes ?? 0) !== 1) {
    return { status: 'conflict' };
  }

  const updated = (await getJob(env.DB, id))!;
  await publishEvent(env, {
    type: 'job.updated',
    accountId: updated.accountId,
    instanceId: updated.instanceId,
    data: updated,
  });
  return { status: 'ok', job: updated, previousStatus: job.status };
}

export async function deleteJob(db: D1Database, id: string): Promise<boolean> {
  await ensureSchema(db);
  const res = await db.prepare('DELETE FROM jobs WHERE id = ?').bind(id).run();
  return Number(res.meta.changes ?? 0) > 0;
}

export async function clearFinishedJobs(db: D1Database): Promise<number> {
  await ensureSchema(db);
  const res = await db
    .prepare("DELETE FROM jobs WHERE status IN ('succeeded', 'failed', 'canceled', 'interrupted')")
    .run();
  return Number(res.meta.changes ?? 0);
}
