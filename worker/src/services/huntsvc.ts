import { newId, utf8ToBase64, type CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { ApiHttpError } from '../middleware/errors';
import {
  CAPACITY_AVAILABLE,
  SubrequestBudget,
  createCapacityReport,
  isOciApiError,
  launchInstance,
  listAvailabilityDomains,
  listImages,
  type OciClient,
} from '../oci';
import type { Env } from '../types/env';
import { buildOciClientForAccount, getAccountRow } from './accountsvc';
import { upsertInstanceFromOci } from './instancesvc';
import { publishEvent } from './jobsvc';
import { dispatchNotification, NOTIFY_EVENTS } from './notify';
import { runtimeNowSec } from './runtime';

export const MIN_HUNT_INTERVAL_SEC = 60;
export const DEFAULT_HUNT_INTERVAL_SEC = 60;
export const WARN_HUNT_INTERVAL_SEC = 120;
export const DEFAULT_HUNT_EXPIRY_HOURS = 7 * 24;
export const CAPACITY_PROBE_INTERVAL_SEC = 300;

export interface HuntSpec {
  displayName: string;
  shape: string;
  ocpus: number;
  memoryInGbs: number;
  baselineOcpuUtilization?: string;
  imageId: string;
  bootVolumeGb?: number;
  subnetId?: string;
  autoCreateNetwork?: boolean;
  assignPublicIp?: boolean;
  enableIpv6?: boolean;
  sshPublicKey?: string;
  cloudInit?: string;
}

export interface HuntTaskRow {
  id: string;
  account_id: string;
  region: string;
  name: string;
  spec: string;
  ads: string;
  state: string;
  attempts: number;
  interval_seconds: number;
  precheck_capacity: number;
  last_class: string;
  last_error: string;
  last_ad: string;
  last_try_at: number;
  next_at: number;
  locked_until: number;
  instance_id: string;
  max_attempts: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

export interface HuntTaskDTO {
  id: string;
  accountId: string;
  region: string;
  name: string;
  state: string;
  attempts: number;
  intervalSeconds: number;
  precheckCapacity: boolean;
  lastClass: string;
  lastError: string;
  lastAd: string;
  lastTryAt: string;
  nextAt: string;
  instanceId: string;
  maxAttempts: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  shape: string;
  ocpus: number;
  memoryGb: number;
  displayName: string;
  ads: string[] | null;
}

export function normalizeHuntInterval(sec?: number): number {
  if (!sec || sec <= 0) return DEFAULT_HUNT_INTERVAL_SEC;
  return Math.max(MIN_HUNT_INTERVAL_SEC, Math.min(86400, Math.trunc(sec)));
}

export function rowToHuntDto(row: HuntTaskRow): HuntTaskDTO {
  let spec: Partial<HuntSpec> = {};
  try {
    spec = JSON.parse(row.spec) as Partial<HuntSpec>;
  } catch {
    spec = {};
  }
  const ads = row.ads
    ? row.ads
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
  return {
    id: row.id,
    accountId: row.account_id,
    region: row.region,
    name: row.name,
    state: row.state,
    attempts: row.attempts,
    intervalSeconds: row.interval_seconds,
    precheckCapacity: row.precheck_capacity !== 0,
    lastClass: row.last_class,
    lastError: row.last_error,
    lastAd: row.last_ad,
    lastTryAt: row.last_try_at > 0 ? new Date(row.last_try_at * 1000).toISOString() : '',
    nextAt: row.next_at > 0 ? new Date(row.next_at * 1000).toISOString() : '',
    instanceId: row.instance_id,
    maxAttempts: row.max_attempts,
    expiresAt: row.expires_at > 0 ? new Date(row.expires_at * 1000).toISOString() : '',
    createdAt: new Date(row.created_at * 1000).toISOString(),
    updatedAt: new Date(row.updated_at * 1000).toISOString(),
    shape: spec.shape ?? '',
    ocpus: spec.ocpus ?? 0,
    memoryGb: spec.memoryInGbs ?? 0,
    displayName: spec.displayName ?? row.name,
    ads,
  };
}

export async function listHuntTasks(db: D1Database): Promise<HuntTaskRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare('SELECT * FROM hunt_tasks ORDER BY created_at DESC')
    .all<HuntTaskRow>();
  return res.results;
}

export async function getHuntTaskRow(db: D1Database, id: string): Promise<HuntTaskRow | null> {
  await ensureSchema(db);
  return db.prepare('SELECT * FROM hunt_tasks WHERE id = ?').bind(id).first<HuntTaskRow>();
}

export async function countActiveHuntTasks(db: D1Database, accountId: string): Promise<number> {
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM hunt_tasks WHERE account_id = ? AND state IN ('running', 'pending')")
    .bind(accountId)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
}

export async function resolveDefaultUbuntuImage(
  client: OciClient,
  compartmentId: string,
  region: string,
  shape: string,
): Promise<string> {
  const images = await listImages(client, {
    compartmentId,
    region,
    operatingSystem: 'Canonical Ubuntu',
    shape,
    limit: 25,
  });
  if (images.length === 0) {
    throw new Error(`未在区域 ${region} 找到兼容 ${shape} 的 Canonical Ubuntu 镜像，请手动填写 imageId`);
  }
  const standard = images.find((img) => img.id && !img.displayName.toLowerCase().includes('minimal'));
  return (standard ?? images[0]!).id;
}

export async function createHuntTaskRow(
  db: D1Database,
  input: {
    accountId: string;
    region: string;
    name: string;
    spec: HuntSpec;
    ads: string[];
    intervalSeconds: number;
    precheckCapacity: boolean;
    maxAttempts: number;
    expiresInHours: number;
  },
): Promise<HuntTaskRow> {
  await ensureSchema(db);
  const active = await countActiveHuntTasks(db, input.accountId);
  if (active > 0) {
    throw new ApiHttpError(409, 'hunt_already_running', '该账号已存在运行中的抢机任务');
  }
  const id = newId();
  const now = runtimeNowSec();
  const hours = input.expiresInHours > 0 ? input.expiresInHours : DEFAULT_HUNT_EXPIRY_HOURS;
  const expiresAt = now + hours * 3600;
  const interval = normalizeHuntInterval(input.intervalSeconds);

  await db
    .prepare(
      `INSERT INTO hunt_tasks (
        id, account_id, region, name, spec, ads, state, attempts, interval_seconds,
        precheck_capacity, last_class, last_error, last_ad, last_try_at, next_at,
        locked_until, instance_id, max_attempts, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, '', '', '', 0, ?, 0, '', ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.accountId,
      input.region,
      input.name,
      JSON.stringify(input.spec),
      input.ads.join(','),
      interval,
      input.precheckCapacity ? 1 : 0,
      now,
      Math.max(0, input.maxAttempts),
      expiresAt,
      now,
      now,
    )
    .run();

  return (await getHuntTaskRow(db, id))!;
}

export async function runHuntTaskOnce(
  env: Env,
  box: CryptoBox,
  task: HuntTaskRow,
  budget?: SubrequestBudget,
): Promise<HuntTaskRow> {
  const now = runtimeNowSec();

  // 检查是否已过期或达到尝试次数上限
  if (task.expires_at > 0 && now >= task.expires_at) {
    await env.DB.prepare(
      `UPDATE hunt_tasks SET state = 'expired', last_error = '任务已到达过期时间自动停止', locked_until = 0, updated_at = ? WHERE id = ?`,
    )
      .bind(now, task.id)
      .run();
    await dispatchNotification(env.DB, {
      event: NOTIFY_EVENTS.huntStopped,
      title: `抢机任务已过期：${task.name}`,
      body: `任务在尝试 ${task.attempts} 次后到达设定寿命上限自动停止。`,
    });
    return (await getHuntTaskRow(env.DB, task.id))!;
  }

  if (task.max_attempts > 0 && task.attempts >= task.max_attempts) {
    await env.DB.prepare(
      `UPDATE hunt_tasks SET state = 'failed', last_error = '已达最大尝试次数上限', locked_until = 0, updated_at = ? WHERE id = ?`,
    )
      .bind(now, task.id)
      .run();
    await dispatchNotification(env.DB, {
      event: NOTIFY_EVENTS.huntStopped,
      title: '抢机任务已停止',
      body: '已达最大尝试次数上限',
    });
    return (await getHuntTaskRow(env.DB, task.id))!;
  }

  const acc = await getAccountRow(env.DB, task.account_id);
  if (!acc) {
    await env.DB.prepare(
      `UPDATE hunt_tasks SET state = 'failed', last_error = '目标账号不存在', locked_until = 0, updated_at = ? WHERE id = ?`,
    )
      .bind(now, task.id)
      .run();
    return (await getHuntTaskRow(env.DB, task.id))!;
  }

  const spec = JSON.parse(task.spec) as HuntSpec;
  const client = await buildOciClientForAccount(env, box, acc, {
    subrequestBudget: budget,
    maxRetries: 0,
  });
  const compartmentId = acc.compartment_ocid || acc.tenancy_ocid;

  let ads = task.ads
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (ads.length === 0) {
    const adList = await listAvailabilityDomains(client, task.region, compartmentId);
    ads = adList.map((a) => a.name).filter(Boolean);
  }
  if (ads.length === 0) {
    await env.DB.prepare(
      `UPDATE hunt_tasks SET state = 'failed', last_error = '当前区域未返回可用域', locked_until = 0, updated_at = ? WHERE id = ?`,
    )
      .bind(now, task.id)
      .run();
    return (await getHuntTaskRow(env.DB, task.id))!;
  }

  // 轮转 AD，每次 Cron 尝试当前轮次对应的可用域，控制子请求数
  const ad = ads[task.attempts % ads.length]!;
  const nextAttempts = task.attempts + 1;
  const nextAt = now + Math.max(task.interval_seconds, MIN_HUNT_INTERVAL_SEC);

  try {
    if (task.precheck_capacity !== 0) {
      const report = await createCapacityReport(client, task.region, ad, [
        {
          instanceShape: spec.shape,
          ...(spec.ocpus > 0 || spec.memoryInGbs > 0
            ? {
                instanceShapeConfig: {
                  ocpus: spec.ocpus || undefined,
                  memoryInGBs: spec.memoryInGbs || undefined,
                  baselineOcpuUtilization: spec.baselineOcpuUtilization || undefined,
                },
              }
            : {}),
        },
      ]);
      const avail = report.shapeAvailabilities?.[0]?.availabilityStatus;
      if (avail && avail !== CAPACITY_AVAILABLE) {
        await env.DB.prepare(
          `UPDATE hunt_tasks
           SET attempts = ?, last_ad = ?, last_class = 'OutOfCapacity', last_error = ?,
               last_try_at = ?, next_at = ?, locked_until = 0, updated_at = ?
           WHERE id = ?`,
        )
          .bind(nextAttempts, ad, `容量预检无货 (${avail})`, now, nextAt, now, task.id)
          .run();
        return (await getHuntTaskRow(env.DB, task.id))!;
      }
    }

    const metadata: Record<string, string> = {};
    if (spec.sshPublicKey?.trim()) metadata.ssh_authorized_keys = spec.sshPublicKey.trim();
    if (spec.cloudInit?.trim()) metadata.user_data = utf8ToBase64(spec.cloudInit);

    const launched = await launchInstance(client, task.region, {
      compartmentId,
      availabilityDomain: ad,
      displayName: spec.displayName || task.name,
      shape: spec.shape,
      ...(spec.ocpus > 0 || spec.memoryInGbs > 0
        ? {
            shapeConfig: {
              ocpus: spec.ocpus || undefined,
              memoryInGBs: spec.memoryInGbs || undefined,
              baselineOcpuUtilization: spec.baselineOcpuUtilization || undefined,
            },
          }
        : {}),
      sourceDetails: {
        sourceType: 'image',
        imageId: spec.imageId,
        ...(spec.bootVolumeGb && spec.bootVolumeGb > 0 ? { bootVolumeSizeInGBs: spec.bootVolumeGb } : {}),
      },
      ...(spec.subnetId
        ? {
            createVnicDetails: {
              subnetId: spec.subnetId,
              assignPublicIp: spec.assignPublicIp !== false,
              ...(spec.enableIpv6 ? { assignIpv6Ip: true } : {}),
            },
          }
        : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });

    await upsertInstanceFromOci(env.DB, acc.id, launched, { subnetId: spec.subnetId ?? '' });
    await env.DB.prepare(
      `UPDATE hunt_tasks
       SET state = 'succeeded', attempts = ?, last_ad = ?, last_class = '', last_error = '',
           last_try_at = ?, next_at = 0, locked_until = 0, instance_id = ?, updated_at = ?
       WHERE id = ?`,
    )
      .bind(nextAttempts, ad, now, launched.id, now, task.id)
      .run();

    await publishEvent(env, {
      type: 'instance.updated',
      accountId: acc.id,
      instanceId: launched.id,
      state: launched.lifecycleState,
    });
    await dispatchNotification(env.DB, {
      event: NOTIFY_EVENTS.huntSucceeded,
      title: `抢机成功：${launched.displayName}`,
      body: `账号 ${acc.alias} 在 ${task.region} (${ad}) 成功创建实例 ${launched.id}`,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    let lastClass = 'Unknown';
    let nextState = 'running';
    let effectiveNextAt = nextAt;

    if (isOciApiError(err)) {
      lastClass = err.errorClass;
      if (err.errorClass === 'QuotaExceeded' || err.errorClass === 'AuthFailed' || err.errorClass === 'BadRequest') {
        nextState = 'failed';
        effectiveNextAt = 0;
      } else if (err.errorClass === 'Throttled') {
        effectiveNextAt = now + Math.max(120, task.interval_seconds * 2);
      }
    }

    await env.DB.prepare(
      `UPDATE hunt_tasks
       SET state = ?, attempts = ?, last_ad = ?, last_class = ?, last_error = ?,
           last_try_at = ?, next_at = ?, locked_until = 0, updated_at = ?
       WHERE id = ?`,
    )
      .bind(nextState, nextAttempts, ad, lastClass, errMsg, now, effectiveNextAt, now, task.id)
      .run();

    if (lastClass === 'QuotaExceeded') {
      await dispatchNotification(env.DB, {
        event: NOTIFY_EVENTS.quotaExceeded,
        title: 'OCI 额度不足',
        body: '抢机任务因配额不足停止，请检查账号限额。',
      });
    }
    if (nextState === 'failed') {
      await dispatchNotification(env.DB, {
        event: NOTIFY_EVENTS.huntStopped,
        title: `抢机任务已停止：${task.name}`,
        body: `错误分类：${lastClass}；详情：${errMsg}`,
      });
    }
  }

  return (await getHuntTaskRow(env.DB, task.id))!;
}

/* ---------- Capacity Watches ---------- */

export interface CapacityWatchRow {
  id: string;
  account_id: string;
  region: string;
  availability_domain: string;
  shape: string;
  ocpus: number;
  memory_gb: number;
  enabled: number;
  last_status: string;
  last_count: number;
  last_error: string;
  last_checked_at: number;
  last_changed_at: number;
  created_at: number;
  updated_at: number;
}

export function capacityStatusText(status: string): string {
  switch (status) {
    case 'AVAILABLE':
      return '有货';
    case 'OUT_OF_HOST_CAPACITY':
      return '暂无容量';
    case 'HARDWARE_NOT_SUPPORTED':
      return '硬件不支持';
    default:
      return status || '未探测';
  }
}

export function shortAdName(ad: string): string {
  const idx = ad.lastIndexOf(':');
  return idx >= 0 ? ad.slice(idx + 1) : ad;
}

export function rowToCapacityDto(row: CapacityWatchRow) {
  return {
    id: row.id,
    accountId: row.account_id,
    region: row.region,
    availabilityDomain: row.availability_domain,
    availabilityDomainShort: shortAdName(row.availability_domain),
    shape: row.shape,
    ocpus: row.ocpus,
    memoryGb: row.memory_gb,
    enabled: row.enabled !== 0,
    lastStatus: row.last_status,
    statusText: capacityStatusText(row.last_status),
    lastCount: row.last_count,
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at > 0 ? new Date(row.last_checked_at * 1000).toISOString() : '',
    lastChangedAt: row.last_changed_at > 0 ? new Date(row.last_changed_at * 1000).toISOString() : '',
    createdAt: new Date(row.created_at * 1000).toISOString(),
    updatedAt: new Date(row.updated_at * 1000).toISOString(),
  };
}

export async function runCapacityWatchOnce(
  env: Env,
  box: CryptoBox,
  watch: CapacityWatchRow,
  budget?: SubrequestBudget,
): Promise<void> {
  const now = runtimeNowSec();
  const acc = await getAccountRow(env.DB, watch.account_id);
  if (!acc) return;
  const client = await buildOciClientForAccount(env, box, acc, {
    subrequestBudget: budget,
    maxRetries: 0,
  });

  try {
    const report = await createCapacityReport(client, watch.region, watch.availability_domain, [
      {
        instanceShape: watch.shape,
        ...(watch.ocpus > 0 || watch.memory_gb > 0
          ? { instanceShapeConfig: { ocpus: watch.ocpus || undefined, memoryInGBs: watch.memory_gb || undefined } }
          : {}),
      },
    ]);
    const item = report.shapeAvailabilities?.[0];
    const nextStatus = item?.availabilityStatus ?? 'UNKNOWN';
    const nextCount = item?.availableCount ?? 0;
    const changed = watch.last_status !== '' && watch.last_status !== nextStatus;

    await env.DB.prepare(
      `UPDATE capacity_watches
       SET last_status = ?, last_count = ?, last_error = '', last_checked_at = ?,
           last_changed_at = CASE WHEN ? = 1 THEN ? ELSE last_changed_at END,
           updated_at = ?
       WHERE id = ?`,
    )
      .bind(nextStatus, nextCount, now, changed ? 1 : 0, now, now, watch.id)
      .run();

    if (changed) {
      await dispatchNotification(env.DB, {
        event: NOTIFY_EVENTS.capacityChanged,
        title: `容量状态变化：${watch.shape} (${shortAdName(watch.availability_domain)})`,
        body: `账号 ${acc.alias} 区域 ${watch.region} 状态由 ${capacityStatusText(watch.last_status)} 变为 ${capacityStatusText(nextStatus)}`,
      });
    }
  } catch (err) {
    await env.DB.prepare(
      `UPDATE capacity_watches SET last_error = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(err instanceof Error ? err.message : String(err), now, now, watch.id)
      .run();
  }
}
