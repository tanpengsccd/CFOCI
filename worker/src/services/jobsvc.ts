import { newId } from '../crypto';
import { ensureSchema } from '../db';
import type { Env } from '../types/env';
import { runtimeNowSec } from './runtime';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted';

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

function unixToIso(sec: number | null | undefined): string | undefined {
  if (!sec || sec <= 0) return undefined;
  return new Date(sec * 1000).toISOString();
}

function rowToJobDto(row: JobRow): JobDTO {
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

export async function publishEvent(env: Env, event: ServerEventPayload): Promise<void> {
  if (!env.EVENT_HUB) return;
  try {
    const id = env.EVENT_HUB.idFromName('global');
    const stub = env.EVENT_HUB.get(id);
    const payload: ServerEventPayload = {
      ...event,
      at: event.at ?? new Date().toISOString(),
    };
    await stub.fetch('https://event-hub.internal/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // EventHub 广播为旁路通知，不阻塞主链路。
  }
}

export async function scheduleRescueAlarm(env: Env, jobId: string, delayMs = 15_000): Promise<void> {
  if (!env.EVENT_HUB) return;
  try {
    const id = env.EVENT_HUB.idFromName('global');
    const stub = env.EVENT_HUB.get(id);
    await stub.fetch('https://event-hub.internal/schedule-rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, delayMs }),
    });
  } catch {
    // 即使 DO Alarm 未启用，每分钟 Cron 仍会兜底推进状态机。
  }
}

export async function createJob(
  env: Env,
  input: {
    kind: string;
    title: string;
    accountId?: string;
    instanceId?: string;
    status?: JobStatus;
    progress?: number;
    steps?: JobStepDTO[];
    summary?: string;
    result?: unknown;
  },
): Promise<JobDTO> {
  await ensureSchema(env.DB);
  const id = newId();
  const now = runtimeNowSec();
  const status: JobStatus = input.status ?? 'running';
  const startedAt = status === 'queued' ? null : now;
  const finishedAt = status === 'succeeded' || status === 'failed' || status === 'canceled' ? now : null;

  await env.DB.prepare(
    `INSERT INTO jobs (id, kind, title, account_id, instance_id, status, progress, steps, summary, error, result, created_at, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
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
    )
    .run();

  const job = (await getJob(env.DB, id))!;
  await publishEvent(env, {
    type: 'job.updated',
    accountId: job.accountId,
    instanceId: job.instanceId,
    data: job,
  });
  return job;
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
  return row ? rowToJobDto(row) : null;
}

export async function listJobs(
  db: D1Database,
  opts: { activeOnly?: boolean; kind?: string; limit?: number } = {},
): Promise<JobDTO[]> {
  await ensureSchema(db);
  const clauses: string[] = ['1=1'];
  const params: unknown[] = [];
  if (opts.activeOnly) {
    clauses.push("status IN ('queued', 'running')");
  }
  if (opts.kind) {
    clauses.push('kind = ?');
    params.push(opts.kind);
  }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  params.push(limit);

  const rows = await db
    .prepare(
      `SELECT id, kind, title, account_id, instance_id, status, progress, steps, summary, error, result, created_at, started_at, finished_at
       FROM jobs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(...params)
    .all<JobRow>();

  return rows.results.map(rowToJobDto);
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
  },
): Promise<JobDTO | null> {
  await ensureSchema(env.DB);
  const current = await getJob(env.DB, id);
  if (!current) return null;

  const now = runtimeNowSec();
  const nextStatus = patch.status ?? current.status;
  const nextProgress =
    patch.progress !== undefined
      ? Math.max(current.progress, Math.min(100, patch.progress))
      : nextStatus === 'succeeded'
        ? 100
        : current.progress;

  let nextSteps = patch.steps ?? [...current.steps];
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

  await env.DB.prepare(
    `UPDATE jobs
     SET status = ?, progress = ?, steps = ?, summary = ?, error = ?, result = ?,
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
      nextStatus,
      now,
      isTerminal ? 1 : 0,
      now,
      id,
    )
    .run();

  const updated = (await getJob(env.DB, id))!;
  await publishEvent(env, {
    type: 'job.updated',
    accountId: updated.accountId,
    instanceId: updated.instanceId,
    data: updated,
  });
  return updated;
}

export async function cancelJob(env: Env, id: string): Promise<'ok' | 'not_found' | 'conflict'> {
  await ensureSchema(env.DB);
  const job = await getJob(env.DB, id);
  if (!job) return 'not_found';
  if (job.status !== 'queued') return 'conflict';
  await updateJob(env, id, { status: 'canceled', summary: '已取消' });
  return 'ok';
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
