import { CryptoBox } from '../crypto';
import {
  claimDueTask,
  ensureSchema,
  purgeExpiredRateLimits,
  reapStaleRunningJobs,
} from '../db';
import { getJob, publishEvent } from '../services/jobsvc';
import { SubrequestBudget } from '../oci';
import {
  runAutomationTaskOnce,
  type AutomationTaskRow,
} from '../services/autosvc';
import {
  CAPACITY_PROBE_INTERVAL_SEC,
  runCapacityWatchOnce,
  runClaimedHunt,
  type CapacityWatchRow,
  type HuntTaskRow,
} from '../services/huntsvc';
import {
  RESCUE_STEP_MIN_BUDGET,
  advanceAllRunningRescueJobs,
} from '../services/rescuesvc';
import { runtimeNowMs, runtimeNowSec } from '../services/runtime';
import { getAppSettings } from '../services/settings';
import { maybeRunDailyReportCron } from '../services/tgbot';
import type { Env } from '../types/env';

/** 单轮 Cron 子请求预算硬上限（严格低于 Cloudflare Workers Free 50 子请求红线） */
export const CRON_SUBREQUEST_BUDGET = 35;

/** 单轮 Cron wall-clock 总时长截止守卫（超时后优雅跳过剩余外部请求并保底执行 D1 清理） */
export const CRON_DEADLINE_MS = 20_000;

export interface ScheduledTickSummary {
  huntsProcessed: number;
  automationsProcessed: number;
  rescuesAdvanced: number;
  capacitiesChecked: number;
  dailyReportSent: boolean;
  expiredSessionsPurged: number;
  expiredConfirmationsPurged: number;
  expiredRateLimitsPurged: number;
  expiredOAuthCodesPurged: number;
  expiredDangerElevPurged: number;
  staleJobsReaped: number;
  subrequestsUsed: number;
  deadlineReached: boolean;
}

/**
 * 每分钟 Cron 核心执行函数（可被单元测试直接调用验证）。
 */
export async function runScheduledTick(
  env: Env,
  opts?: {
    maxSubrequests?: number;
    maxHuntsPerTick?: number;
    maxAutosPerTick?: number;
    deadlineMs?: number;
  },
): Promise<ScheduledTickSummary> {
  const summary: ScheduledTickSummary = {
    huntsProcessed: 0,
    automationsProcessed: 0,
    rescuesAdvanced: 0,
    capacitiesChecked: 0,
    dailyReportSent: false,
    expiredSessionsPurged: 0,
    expiredConfirmationsPurged: 0,
    expiredRateLimitsPurged: 0,
    expiredOAuthCodesPurged: 0,
    expiredDangerElevPurged: 0,
    staleJobsReaped: 0,
    subrequestsUsed: 0,
    deadlineReached: false,
  };

  if (!env.DB) return summary;

  await ensureSchema(env.DB);
  const box = await CryptoBox.resolve(env, env.DB);
  const budget = new SubrequestBudget(opts?.maxSubrequests ?? CRON_SUBREQUEST_BUDGET);
  const deadlineMs = opts?.deadlineMs ?? CRON_DEADLINE_MS;
  const realStartMs = Date.now();
  const virtualStartMs = runtimeNowMs();
  const now = runtimeNowSec();

  const getRemainingMs = (): number => {
    const elapsed = Math.max(Date.now() - realStartMs, runtimeNowMs() - virtualStartMs);
    return Math.max(0, deadlineMs - elapsed);
  };

  const isPastDeadline = (): boolean => {
    if (getRemainingMs() <= 0) {
      summary.deadlineReached = true;
      return true;
    }
    return false;
  };

  // 1. 推进到期抢机任务（乐观锁防重入，并透传剩余 CRON_DEADLINE_MS 截止信号）
  const maxHunts = opts?.maxHuntsPerTick ?? 5;
  for (let i = 0; i < maxHunts; i++) {
    if (isPastDeadline() || !budget.canSpend(3)) break;
    const task = (await claimDueTask(env.DB, {
      table: 'hunt_tasks',
      lockDurationSec: 90,
      nowSec: now,
    })) as HuntTaskRow | null;
    if (!task) break;
    const remainingMs = Math.max(1, getRemainingMs());
    const huntAbort = new AbortController();
    const huntTimer = setTimeout(() => huntAbort.abort(), remainingMs);
    try {
      await runClaimedHunt(env, box, task, budget, undefined, huntAbort.signal);
    } finally {
      clearTimeout(huntTimer);
    }
    summary.huntsProcessed++;
  }

  // 2. 推进到期换 IP / 定时升配任务（乐观锁防重入，并透传剩余 CRON_DEADLINE_MS 截止信号）
  const maxAutos = opts?.maxAutosPerTick ?? 5;
  for (let i = 0; i < maxAutos; i++) {
    if (isPastDeadline() || !budget.canSpend(4)) break;
    const task = (await claimDueTask(env.DB, {
      table: 'automation_tasks',
      lockDurationSec: 90,
      nowSec: now,
    })) as AutomationTaskRow | null;
    if (!task) break;
    const remainingMs = Math.max(1, getRemainingMs());
    const autoAbort = new AbortController();
    const autoTimer = setTimeout(() => autoAbort.abort(), remainingMs);
    try {
      await runAutomationTaskOnce(env, box, task, budget, autoAbort.signal);
    } finally {
      clearTimeout(autoTimer);
    }
    summary.automationsProcessed++;
  }

  // 3. 推进进行中的 9 步自动救砖状态机（按 Step 1 真实子请求成本 5 预检，与 DO Alarm 双保险）
  if (!isPastDeadline() && budget.canSpend(RESCUE_STEP_MIN_BUDGET)) {
    summary.rescuesAdvanced = await advanceAllRunningRescueJobs(env, box, budget, isPastDeadline);
  }

  // 4. 推进到期容量监控
  if (!isPastDeadline() && budget.canSpend(2)) {
    const dueThreshold = now - CAPACITY_PROBE_INTERVAL_SEC;
    const watches = await env.DB.prepare(
      `SELECT * FROM capacity_watches WHERE enabled = 1 AND last_checked_at <= ? ORDER BY last_checked_at ASC LIMIT 5`,
    )
      .bind(dueThreshold)
      .all<CapacityWatchRow>();
    for (const w of watches.results) {
      if (isPastDeadline() || !budget.canSpend(2)) break;
      await runCapacityWatchOnce(env, box, w, budget);
      summary.capacitiesChecked++;
    }
  }

  // 5. 检查 Telegram 每日播报
  if (!isPastDeadline() && budget.canSpend(2)) {
    try {
      summary.dailyReportSent = await maybeRunDailyReportCron(env.DB, box, budget);
    } catch {
      // 每日播报失败不影响清理逻辑
    }
  }

  // 6. 过期会话、TG 确认码、限频桶、OAuth 授权码、临时 TOTP 提权键与历史审计日志清理（超时后依然保底执行）
  const [sessRes, confRes, rlPurged, oauthCodeRes, dangerElevRes] = await Promise.all([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run(),
    env.DB.prepare(
      `UPDATE tgbot_confirmations SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`,
    )
      .bind(now)
      .run(),
    purgeExpiredRateLimits(env.DB, now),
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').bind(now).run(),
    env.DB.prepare(
      "DELETE FROM settings WHERE key >= 'security.danger_elev:' AND key < 'security.danger_elev;' AND CAST(value AS INTEGER) <= ?",
    )
      .bind(now)
      .run(),
  ]);
  await env.DB.prepare('DELETE FROM tgbot_confirmations WHERE expires_at <= ?')
    .bind(now - 3600)
    .run();

  summary.expiredSessionsPurged = Number(sessRes.meta.changes ?? 0);
  summary.expiredConfirmationsPurged = Number(confRes.meta.changes ?? 0);
  summary.expiredRateLimitsPurged = rlPurged;
  summary.expiredOAuthCodesPurged = Number(oauthCodeRes.meta.changes ?? 0);
  summary.expiredDangerElevPurged = Number(dangerElevRes.meta.changes ?? 0);

  // 回收超过 15 分钟未更新且未持有效租约锁的僵尸 running 任务，并广播 job.updated 令前端顶栏角标立即归零
  try {
    const reapedIds = await reapStaleRunningJobs(env.DB, now);
    summary.staleJobsReaped = reapedIds.length;
    for (const jobId of reapedIds) {
      const reapedJob = await getJob(env.DB, jobId);
      if (reapedJob) {
        await publishEvent(
          env,
          {
            type: 'job.updated',
            accountId: reapedJob.accountId,
            instanceId: reapedJob.instanceId,
            data: reapedJob,
          },
          { budget },
        );
      }
    }
  } catch {
    // 僵尸任务回收异常不影响主清理闭环
  }

  try {
    const settings = await getAppSettings(env.DB);
    if (settings.auditRetentionDays > 0) {
      const cutoff = now - settings.auditRetentionDays * 86400;
      await env.DB.prepare('DELETE FROM audit_logs WHERE created_at < ?').bind(cutoff).run();
    }
  } catch {
    // ignore cleanup errors
  }

  summary.subrequestsUsed = budget.consumed;
  return summary;
}

/**
 * Cloudflare Workers `scheduled()` 入口适配器。
 */
export async function runScheduled(
  _controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const work = runScheduledTick(env);
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
  }
  await work;
}
