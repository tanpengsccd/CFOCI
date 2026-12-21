import { CryptoBox } from '../crypto';
import {
  claimDueTask,
  ensureSchema,
  purgeExpiredRateLimits,
} from '../db';
import { SubrequestBudget } from '../oci';
import {
  runAutomationTaskOnce,
  type AutomationTaskRow,
} from '../services/autosvc';
import {
  CAPACITY_PROBE_INTERVAL_SEC,
  runCapacityWatchOnce,
  runHuntTaskOnce,
  type CapacityWatchRow,
  type HuntTaskRow,
} from '../services/huntsvc';
import { advanceAllRunningRescueJobs } from '../services/rescuesvc';
import { runtimeNowSec } from '../services/runtime';
import { getAppSettings } from '../services/settings';
import { maybeRunDailyReportCron } from '../services/tgbot';
import type { Env } from '../types/env';

/** 单轮 Cron 子请求预算硬上限（严格低于 Cloudflare Workers Free 50 子请求红线） */
export const CRON_SUBREQUEST_BUDGET = 35;

export interface ScheduledTickSummary {
  huntsProcessed: number;
  automationsProcessed: number;
  rescuesAdvanced: number;
  capacitiesChecked: number;
  dailyReportSent: boolean;
  expiredSessionsPurged: number;
  expiredConfirmationsPurged: number;
  expiredRateLimitsPurged: number;
  subrequestsUsed: number;
}

/**
 * 每分钟 Cron 核心执行函数（可被单元测试直接调用验证）。
 */
export async function runScheduledTick(
  env: Env,
  opts?: { maxSubrequests?: number; maxHuntsPerTick?: number; maxAutosPerTick?: number },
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
    subrequestsUsed: 0,
  };

  if (!env.DB) return summary;

  await ensureSchema(env.DB);
  const box = await CryptoBox.resolve(env, env.DB);
  const budget = new SubrequestBudget(opts?.maxSubrequests ?? CRON_SUBREQUEST_BUDGET);
  const now = runtimeNowSec();

  // 1. 推进到期抢机任务（乐观锁防重入）
  const maxHunts = opts?.maxHuntsPerTick ?? 5;
  for (let i = 0; i < maxHunts; i++) {
    if (!budget.canSpend(3)) break;
    const task = (await claimDueTask(env.DB, {
      table: 'hunt_tasks',
      lockDurationSec: 90,
      nowSec: now,
    })) as HuntTaskRow | null;
    if (!task) break;
    await runHuntTaskOnce(env, box, task, budget);
    summary.huntsProcessed++;
  }

  // 2. 推进到期换 IP / 定时升配任务（乐观锁防重入）
  const maxAutos = opts?.maxAutosPerTick ?? 5;
  for (let i = 0; i < maxAutos; i++) {
    if (!budget.canSpend(4)) break;
    const task = (await claimDueTask(env.DB, {
      table: 'automation_tasks',
      lockDurationSec: 90,
      nowSec: now,
    })) as AutomationTaskRow | null;
    if (!task) break;
    await runAutomationTaskOnce(env, box, task, budget);
    summary.automationsProcessed++;
  }

  // 3. 推进进行中的 9 步自动救砖状态机（与 EventHub DO Alarm 双保险）
  if (budget.canSpend(3)) {
    summary.rescuesAdvanced = await advanceAllRunningRescueJobs(env, box, budget);
  }

  // 4. 推进到期容量监控
  if (budget.canSpend(2)) {
    const dueThreshold = now - CAPACITY_PROBE_INTERVAL_SEC;
    const watches = await env.DB.prepare(
      `SELECT * FROM capacity_watches WHERE enabled = 1 AND last_checked_at <= ? ORDER BY last_checked_at ASC LIMIT 5`,
    )
      .bind(dueThreshold)
      .all<CapacityWatchRow>();
    for (const w of watches.results) {
      if (!budget.canSpend(2)) break;
      await runCapacityWatchOnce(env, box, w, budget);
      summary.capacitiesChecked++;
    }
  }

  // 5. 检查 Telegram 每日播报
  if (budget.canSpend(2)) {
    try {
      summary.dailyReportSent = await maybeRunDailyReportCron(env.DB, box);
    } catch {
      // 每日播报失败不影响清理逻辑
    }
  }

  // 6. 过期会话、TG 确认码、限频桶与历史审计日志清理
  const [sessRes, confRes, rlPurged] = await Promise.all([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run(),
    env.DB.prepare(
      `UPDATE tgbot_confirmations SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`,
    )
      .bind(now)
      .run(),
    purgeExpiredRateLimits(env.DB, now),
  ]);
  await env.DB.prepare('DELETE FROM tgbot_confirmations WHERE expires_at <= ?')
    .bind(now - 3600)
    .run();

  summary.expiredSessionsPurged = Number(sessRes.meta.changes ?? 0);
  summary.expiredConfirmationsPurged = Number(confRes.meta.changes ?? 0);
  summary.expiredRateLimitsPurged = rlPurged;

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
