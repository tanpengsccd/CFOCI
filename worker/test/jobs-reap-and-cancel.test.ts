import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { app } from '../src/index';
import { sha256Hex } from '../src/crypto';
import { runScheduledTick } from '../src/cron/scheduler';
import {
  ensureSchema,
  reapStaleRunningJobs,
  STALE_RUNNING_JOB_ERROR,
} from '../src/db';
import { createJob, getJobRaw } from '../src/services/jobsvc';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { Env } from '../src/types/env';

describe('Live Fix #2: Cron stale running jobs reaper & admin POST /api/jobs/:id/cancel', () => {
  let mf: Miniflare;
  let db: D1Database;
  let broadcasts: Array<Record<string, unknown>> = [];
  let adminToken = '';
  let viewerToken = '';

  function makeEnv(): Env {
    const stub = {
      fetch: async (_url: string, init?: RequestInit) => {
        if (init?.body && typeof init.body === 'string') {
          broadcasts.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response('ok', { status: 200 });
      },
    } as unknown as DurableObjectStub;
    const eventHub = {
      idFromName: () => 'global' as unknown as DurableObjectId,
      get: () => stub,
    } as unknown as DurableObjectNamespace;
    return {
      DB: db,
      EVENT_HUB: eventHub,
      ENCRYPTION_SECRET: 'test-jobs-reaper-secret-key-0123456789',
    } as unknown as Env;
  }

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
    await ensureSchema(db);

    const now = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
         VALUES ('u_admin', 'admin', 'hash', 'admin', 0, ?, ?),
                ('u_viewer', 'viewer', 'hash', 'viewer', 0, ?, ?)`,
      )
      .bind(now, now, now, now)
      .run();

    adminToken = 'demo_admin_session_token_jobs_reaper_test';
    viewerToken = 'demo_viewer_session_token_jobs_reaper_test';
    const adminHash = await sha256Hex(adminToken);
    const viewerHash = await sha256Hex(viewerToken);
    await db
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, totp_verified, password_verified_until, ip, user_agent, created_at, expires_at)
         VALUES (?, 'u_admin', 1, ?, '198.51.100.10', 'vitest', ?, ?),
                (?, 'u_viewer', 1, 0, '198.51.100.11', 'vitest', ?, ?)`,
      )
      .bind(adminHash, now + 3600, now, now + 3600, viewerHash, now, now + 3600)
      .run();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  beforeEach(async () => {
    broadcasts = [];
    resetOpsRuntimeOverrides();
    await db.prepare('DELETE FROM jobs').run();
    await db.prepare('DELETE FROM audit_logs').run();
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  it('reapStaleRunningJobs 仅回收无活跃锁且超过 15 分钟未更新的僵尸任务，绝不误杀持锁或近期活跃任务', async () => {
    const baseNow = 1_770_000_000;
    const env = makeEnv();
    setOpsRuntimeOverrides({ nowMs: () => baseNow * 1000 });

    // 1. 僵尸无锁任务：20 分钟前创建/更新，locked_until = 0 -> 必被回收
    await createJob(env, { id: 'job-stale-unlocked', kind: 'instance.enable_ipv6', title: '僵尸无锁任务' });
    await db
      .prepare('UPDATE jobs SET created_at = ?, started_at = ?, updated_at = ?, locked_until = 0 WHERE id = ?')
      .bind(baseNow - 1200, baseNow - 1200, baseNow - 1200, 'job-stale-unlocked')
      .run();

    // 2. 僵尸锁已过期任务：18 分钟前更新，locked_until = baseNow - 30 -> 必被回收
    await createJob(env, { id: 'job-stale-expired-lock', kind: 'instance.sync', title: '过期锁同步任务' });
    await db
      .prepare('UPDATE jobs SET created_at = ?, started_at = ?, updated_at = ?, locked_until = ? WHERE id = ?')
      .bind(baseNow - 1100, baseNow - 1100, baseNow - 1080, baseNow - 30, 'job-stale-expired-lock')
      .run();

    // 3. 正在持锁运行的救砖任务：即使创建于 30 分钟前，只要 locked_until >= baseNow -> 绝不误杀
    await createJob(env, { id: 'job-active-locked', kind: 'instance.auto_rescue', instanceId: 'inst-rescue-active', title: '持锁活跃救砖任务' });
    await db
      .prepare('UPDATE jobs SET created_at = ?, started_at = ?, updated_at = ?, locked_until = ? WHERE id = ?')
      .bind(baseNow - 1800, baseNow - 1800, baseNow - 1800, baseNow + 90, 'job-active-locked')
      .run();

    // 4. 近期活跃无锁任务：5 分钟前更新 -> 绝不误杀
    await createJob(env, { id: 'job-fresh-running', kind: 'instance.sync', title: '近期活跃同步任务' });
    await db
      .prepare('UPDATE jobs SET created_at = ?, started_at = ?, updated_at = ?, locked_until = 0 WHERE id = ?')
      .bind(baseNow - 300, baseNow - 300, baseNow - 300, 'job-fresh-running')
      .run();

    // 5. 历史无 updated_at 的僵尸任务（updated_at IS NULL，created_at 16 分钟前）-> COALESCE(updated_at, created_at) 兜底回收
    await createJob(env, { id: 'job-legacy-null-updated', kind: 'instance.change_ip', title: '旧库无 updated_at 僵尸任务' });
    await db
      .prepare('UPDATE jobs SET created_at = ?, started_at = ?, updated_at = NULL, locked_until = 0 WHERE id = ?')
      .bind(baseNow - 960, baseNow - 960, 'job-legacy-null-updated')
      .run();

    broadcasts = [];
    const tick = await runScheduledTick(env, { maxHuntsPerTick: 0, maxAutosPerTick: 0 });
    expect(tick.staleJobsReaped).toBe(3);

    const stale1 = await getJobRaw(db, 'job-stale-unlocked');
    expect(stale1?.job.status).toBe('failed');
    expect(stale1?.job.error).toBe(STALE_RUNNING_JOB_ERROR);
    expect(stale1?.job.finishedAt).toBeTruthy();

    const stale2 = await getJobRaw(db, 'job-stale-expired-lock');
    expect(stale2?.job.status).toBe('failed');
    expect(stale2?.job.error).toBe(STALE_RUNNING_JOB_ERROR);
    expect(stale2?.lockedUntil).toBe(0);

    const legacy = await getJobRaw(db, 'job-legacy-null-updated');
    expect(legacy?.job.status).toBe('failed');
    expect(legacy?.job.error).toBe(STALE_RUNNING_JOB_ERROR);

    // 持锁任务与近期活跃任务毫发无损
    const activeLocked = await getJobRaw(db, 'job-active-locked');
    expect(activeLocked?.job.status).toBe('running');
    expect(activeLocked?.lockedUntil).toBe(baseNow + 90);

    const fresh = await getJobRaw(db, 'job-fresh-running');
    expect(fresh?.job.status).toBe('running');

    // 验证 Cron 广播了 3 条 job.updated 令前端顶栏角标立即归零
    const jobEvents = broadcasts.filter((e) => e.type === 'job.updated');
    expect(jobEvents.length).toBe(3);
    const reapedIds = jobEvents.map((e) => (e.data as { id?: string })?.id).sort();
    expect(reapedIds).toEqual(['job-legacy-null-updated', 'job-stale-expired-lock', 'job-stale-unlocked']);

    // 再次调用幂等返回 0
    const again = await reapStaleRunningJobs(db, baseNow);
    expect(again).toEqual([]);
  });

  it('POST /api/jobs/:id/cancel 拦截非管理员 403、允许管理员终止 running/queued 任务并写审计日志、拒绝已结束任务 409', async () => {
    const env = makeEnv();
    await createJob(env, {
      id: 'job-running-cancel',
      kind: 'instance.enable_ipv6',
      title: '卡死 IPv6 分配任务',
      accountId: 'acc-1',
      status: 'running',
    });
    await createJob(env, {
      id: 'job-queued-cancel',
      kind: 'instance.sync',
      title: '排队中同步任务',
      status: 'queued',
    });
    await createJob(env, {
      id: 'job-done-no-cancel',
      kind: 'instance.sync',
      title: '已完成同步任务',
      status: 'succeeded',
    });

    // 1. 非管理员（viewer）调用必返回 403
    const viewerRes = await app.request(
      'https://oci.example.com/api/jobs/job-running-cancel/cancel',
      {
        method: 'POST',
        headers: {
          Origin: 'https://oci.example.com',
          'X-OCI-Tools': '1',
          Cookie: `cfoci_session=${viewerToken}`,
        },
      },
      env,
    );
    expect(viewerRes.status).toBe(403);

    // 2. 管理员终止 running 任务 -> 200 + canceled + 释放锁 + 广播 job.updated + 写审计日志
    broadcasts = [];
    const adminRunRes = await app.request(
      'https://oci.example.com/api/jobs/job-running-cancel/cancel',
      {
        method: 'POST',
        headers: {
          Origin: 'https://oci.example.com',
          'X-OCI-Tools': '1',
          Cookie: `cfoci_session=${adminToken}`,
        },
      },
      env,
    );
    expect(adminRunRes.status).toBe(200);
    const adminRunBody = (await adminRunRes.json()) as { ok: boolean; job: { id: string; status: string } };
    expect(adminRunBody.ok).toBe(true);
    expect(adminRunBody.job.status).toBe('canceled');

    const afterRun = await getJobRaw(db, 'job-running-cancel');
    expect(afterRun?.job.status).toBe('canceled');
    expect(afterRun?.lockedUntil).toBe(0);
    expect(broadcasts.some((e) => e.type === 'job.updated' && (e.data as { id?: string })?.id === 'job-running-cancel')).toBe(true);

    const audit = await db
      .prepare("SELECT user_id, action, target, detail, result FROM audit_logs WHERE action = 'job.cancel' AND target = ?")
      .bind('job-running-cancel')
      .first<{ user_id: string; action: string; target: string; detail: string; result: string }>();
    expect(audit).not.toBeNull();
    expect(audit?.user_id).toBe('u_admin');
    expect(audit?.result).toBe('ok');
    expect(audit?.detail).toContain('running -> canceled');

    // 3. 管理员取消 queued 任务 -> 200
    const adminQueuedRes = await app.request(
      'https://oci.example.com/api/jobs/job-queued-cancel/cancel',
      {
        method: 'POST',
        headers: {
          Origin: 'https://oci.example.com',
          'X-OCI-Tools': '1',
          Cookie: `cfoci_session=${adminToken}`,
        },
      },
      env,
    );
    expect(adminQueuedRes.status).toBe(200);

    // 4. 对已完成任务调用 -> 409 conflict
    const doneRes = await app.request(
      'https://oci.example.com/api/jobs/job-done-no-cancel/cancel',
      {
        method: 'POST',
        headers: {
          Origin: 'https://oci.example.com',
          'X-OCI-Tools': '1',
          Cookie: `cfoci_session=${adminToken}`,
        },
      },
      env,
    );
    expect(doneRes.status).toBe(409);

    // 5. 不存在的任务 -> 404
    const missingRes = await app.request(
      'https://oci.example.com/api/jobs/job-does-not-exist/cancel',
      {
        method: 'POST',
        headers: {
          Origin: 'https://oci.example.com',
          'X-OCI-Tools': '1',
          Cookie: `cfoci_session=${adminToken}`,
        },
      },
      env,
    );
    expect(missingRes.status).toBe(404);
  });
});
