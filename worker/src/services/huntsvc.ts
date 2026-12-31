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
  listInstances as ociListInstances,
  type OciClient,
  type OciInstance,
} from '../oci';
import { invalidateWorkspace } from '../routes/workspace';
import type { Env } from '../types/env';
import { buildOciClientForAccount, getAccountRow } from './accountsvc';
import { upsertInstanceFromOci } from './instancesvc';
import { publishEvent } from './jobsvc';
import { Ipv6ProvisionError, ensureExistingSubnetIpv6Ready, ensurePublicSubnet } from './networksvc';
import { dispatchNotification, NOTIFY_EVENTS } from './notify';
import { getRuntimeIpv6PollDelayMs, runtimeNowSec } from './runtime';

export const MIN_HUNT_INTERVAL_SEC = 60;
export const DEFAULT_HUNT_INTERVAL_SEC = 60;
export const WARN_HUNT_INTERVAL_SEC = 120;
export const DEFAULT_HUNT_EXPIRY_HOURS = 7 * 24;
export const CAPACITY_PROBE_INTERVAL_SEC = 300;
export const RETRY_TOKEN_MAX_AGE_SEC = 23 * 3600;

export interface HuntSpec {
  displayName: string;
  shape: string;
  ocpus: number;
  memoryInGbs: number;
  baselineOcpuUtilization?: string;
  imageId: string;
  bootVolumeGb?: number;
  vpu?: number;
  subnetId?: string;
  autoCreateNetwork?: boolean;
  assignPublicIp?: boolean;
  enableIpv6?: boolean;
  /** 已通过 ensureExistingSubnetIpv6Ready 核验/开通的已有子网 OCID（避免多轮抢机重复消耗子请求预算） */
  ipv6PreparedSubnetId?: string;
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
  target_count: number;
  succeeded_count: number;
  created_instance_ids: string;
  max_attempts: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

export const MAX_HUNT_TARGET = 20;

export function huntTarget(input: { targetCount?: unknown; target_count?: unknown }): number {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiHttpError(422, 'invalid_hunt', '抢机参数必须是对象');
  }
  const { targetCount, target_count } = input;
  const n = targetCount !== undefined ? targetCount : target_count;
  if (n === undefined) return 1;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_HUNT_TARGET ||
      (target_count !== undefined && target_count !== n)) {
    throw new ApiHttpError(422, 'invalid_target_count', '目标数量必须为 1–20 的整数，两个字段不能冲突');
  }
  return n;
}

export function huntProgress(row: HuntTaskRow) {
  let created: Array<{ id: string; displayName: string }> = [];
  try {
    const parsed = JSON.parse(row.created_instance_ids || '[]');
    if (Array.isArray(parsed)) created = parsed as Array<{ id: string; displayName: string }>;
  } catch {
    created = [];
  }
  const targetCount = row.target_count ?? 1;
  const succeededCount = row.succeeded_count ?? 0;
  return {
    targetCount, succeededCount, createdInstanceIds: created,
    target_count: targetCount, succeeded_count: succeededCount, created_instance_ids: created,
  };
}

export interface HuntTaskDTO extends ReturnType<typeof huntProgress> {
  status: string;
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
  bootVolumeGb: number;
  vpu: number;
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
    spec = JSON.parse(row.spec) ?? {};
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
    status: row.state,
    ...huntProgress(row),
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
    bootVolumeGb: spec.bootVolumeGb ?? 0,
    vpu: spec.vpu ?? 0,
    displayName: spec.displayName ?? row.name,
    ads,
  };
}

export async function listHuntTasks(db: D1Database): Promise<HuntTaskRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare('SELECT * FROM hunt_tasks WHERE created_at >= 0 ORDER BY created_at DESC')
    .all<HuntTaskRow>();
  return res.results;
}

export async function getHuntTaskRow(db: D1Database, id: string): Promise<HuntTaskRow | null> {
  await ensureSchema(db);
  return db.prepare('SELECT * FROM hunt_tasks WHERE id = ?').bind(id).first<HuntTaskRow>();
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
    maxPages: 1,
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
    expiresInHours?: number;
    expiresAt?: number;
    targetCount?: number;
    startImmediately?: boolean;
    cloneAudit?: { sourceId: string; userId: string; ip: string };
  },
): Promise<HuntTaskRow> {
  const target = huntTarget(input);
  if (!input.spec?.shape || !input.spec.imageId || !(input.spec.displayName || input.name)) {
    throw new ApiHttpError(422, 'invalid_hunt', '建机参数不完整，请核对名称、规格与镜像');
  }
  if (!input.spec.subnetId?.trim() && !input.spec.autoCreateNetwork) {
    throw new ApiHttpError(422, 'missing_subnet', '未指定 subnetId 时必须启用 autoCreateNetwork');
  }
  const vpu = input.spec.vpu;
  if (vpu !== undefined && vpu !== null && (typeof vpu !== 'number' || !Number.isInteger(vpu) || vpu < 10 || vpu > 120 || vpu % 10 !== 0)) {
    throw new ApiHttpError(422, 'invalid_vpu', '引导卷 VPU 必须为 10–120 的整十数（不支持 0，10=平衡，20+=高性能）');
  }
  await ensureSchema(db);
  const id = newId();
  const now = runtimeNowSec();
  const hours = input.expiresInHours && input.expiresInHours > 0 ? input.expiresInHours : DEFAULT_HUNT_EXPIRY_HOURS;
  const expiresAt = input.expiresAt ?? now + hours * 3600;
  const statements = [db.prepare(`INSERT INTO hunt_tasks
    (id, account_id, region, name, spec, ads, state, interval_seconds, precheck_capacity,
     next_at, max_attempts, expires_at, created_at, updated_at, target_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    id, input.accountId, input.region, input.name, JSON.stringify(input.spec), input.ads.join(','),
    input.startImmediately === false ? 'paused' : 'running', normalizeHuntInterval(input.intervalSeconds),
    input.precheckCapacity ? 1 : 0, now, Math.max(0, input.maxAttempts), expiresAt, now, now, target,
  )];
  const audit = input.cloneAudit;
  if (audit) statements.push(db.prepare(`INSERT INTO audit_logs
    (user_id, action, account_id, target, detail, ip, created_at)
    VALUES (?, 'hunt_clone', ?, ?, ?, ?, ?)`).bind(
    audit.userId, input.accountId, id, JSON.stringify({ sourceId: audit.sourceId, targetCount: target }), audit.ip, now,
  ));
  await db.batch(statements);
  return (await getHuntTaskRow(db, id))!;
}

export async function cloneHuntTaskRow(
  db: D1Database,
  source: HuntTaskRow,
  body: {
    targetCount?: unknown;
    target_count?: unknown;
    displayName?: unknown;
    startImmediately?: unknown;
  },
  cloneAudit?: { sourceId: string; userId: string; ip: string },
): Promise<HuntTaskRow> {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    (body.startImmediately !== undefined && typeof body.startImmediately !== 'boolean') ||
    (body.displayName !== undefined && (typeof body.displayName !== 'string' || !body.displayName.trim()))
  ) {
    throw new ApiHttpError(422, 'invalid_clone', '请输入非空实例名，startImmediately 必须为布尔值');
  }
  let spec: HuntSpec;
  try {
    spec = JSON.parse(source.spec);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error();
  } catch {
    throw new ApiHttpError(422, 'invalid_spec', '原任务参数损坏，无法克隆');
  }
  const nextDisplayName = typeof body.displayName === 'string' ? body.displayName.trim() : undefined;
  if (nextDisplayName) spec.displayName = nextDisplayName;
  // 历史任务若残留旧版 vpu=0（OCI 引导卷不支持），克隆时自动归正为 10（平衡）
  if (spec.vpu === 0) spec.vpu = 10;

  const now = runtimeNowSec();
  let expiresAt = source.expires_at;
  if (expiresAt > 0) {
    const originalTtl = source.expires_at - source.created_at;
    const ttl = Math.max(originalTtl, DEFAULT_HUNT_EXPIRY_HOURS * 3600);
    expiresAt = now + ttl;
  }
  const ads = source.ads
    ? source.ads.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  return createHuntTaskRow(db, {
    accountId: source.account_id,
    region: source.region,
    name: nextDisplayName ?? source.name,
    spec,
    ads,
    intervalSeconds: source.interval_seconds,
    maxAttempts: source.max_attempts,
    precheckCapacity: source.precheck_capacity !== 0,
    expiresAt,
    targetCount: huntTarget(body),
    startImmediately: body.startImmediately,
    cloneAudit,
  });
}

export async function toggleHunt(db: D1Database, id: string, state: 'paused' | 'running') {
  const now = runtimeNowSec();
  return db.prepare(`UPDATE hunt_tasks SET state = ?, updated_at = ?
    WHERE id = ? AND locked_until <= ? AND succeeded_count < target_count
      AND state IN ('pending', 'running', 'paused')
    RETURNING *`).bind(state, now, id, now).first<HuntTaskRow>();
}

function mintRetryToken(): string {
  return newId().replace(/-/g, '');
}

// 单条写语句分配账号内名称，跨任务、跨 Isolate 互斥。同一台重试沿用已占名称；
// 仅在 LaunchUncertain 期间复用未过期的 retry_token，明确失败后轮换新令牌避免 24h 过期冲突。
async function reserveLaunchSlot(db: D1Database, task: HuntTaskRow, base: string, now: number) {
  const ordinal = task.succeeded_count + 1;
  const previous = await db
    .prepare('SELECT display_name, retry_token, token_minted_at FROM hunt_launch_names WHERE task_id = ? AND ordinal = ?')
    .bind(task.id, ordinal)
    .first<{ display_name: string; retry_token: string; token_minted_at: number }>();
  if (previous) {
    if (previous.retry_token) {
      return {
        displayName: previous.display_name,
        retryToken: previous.retry_token,
        tokenMintedAt: previous.token_minted_at ?? 0,
      };
    }
    const freshToken = mintRetryToken();
    await db
      .prepare('UPDATE hunt_launch_names SET retry_token = ?, token_minted_at = ? WHERE task_id = ? AND ordinal = ?')
      .bind(freshToken, now, task.id, ordinal)
      .run();
    return { displayName: previous.display_name, retryToken: freshToken, tokenMintedAt: now };
  }
  const freshToken = mintRetryToken();
  const row = await db.prepare(`WITH RECURSIVE
    start(n) AS (SELECT COALESCE(MAX(suffix), 0) + 1 FROM hunt_launch_names WHERE account_id = ?1 AND base_name = ?2),
    candidates(n, candidate) AS (
      SELECT n, CASE WHEN n = 1 THEN ?2 ELSE ?2 || '-' || n END FROM start
      UNION ALL
      SELECT n + 1, ?2 || '-' || (n + 1) FROM candidates
      WHERE EXISTS (SELECT 1 FROM instances WHERE account_id = ?1 AND display_name = candidate)
         OR EXISTS (SELECT 1 FROM hunt_launch_names WHERE account_id = ?1 AND display_name = candidate)
    )
    INSERT INTO hunt_launch_names(account_id, task_id, ordinal, base_name, suffix, display_name, retry_token, token_minted_at)
    SELECT ?1, ?3, ?4, ?2, n, candidate, ?5, ?6 FROM candidates ORDER BY n DESC LIMIT 1
    RETURNING display_name, retry_token, token_minted_at`)
    .bind(task.account_id, base, task.id, ordinal, freshToken, now)
    .first<{ display_name: string; retry_token: string; token_minted_at: number }>();
  if (!row?.display_name) throw new Error('分配实例名失败');
  return {
    displayName: row.display_name,
    retryToken: row.retry_token,
    tokenMintedAt: row.token_minted_at ?? now,
  };
}

export async function runHuntTaskOnce(
  env: Env, box: CryptoBox, row: HuntTaskRow, budget?: SubrequestBudget, userId?: string, signal?: AbortSignal,
) {
  const now = runtimeNowSec();
  const claimed = await env.DB.prepare(`UPDATE hunt_tasks SET locked_until = ?, updated_at = ?
    WHERE id = ? AND state = 'running' AND next_at <= ? AND locked_until <= ? AND succeeded_count < target_count
    RETURNING *`).bind(now + 90, now, row.id, now, now).first<HuntTaskRow>();
  if (!claimed) throw new ApiHttpError(409, 'hunt_not_due', '任务正在执行、尚未到期或已停止');
  return runClaimedHunt(env, box, claimed, budget, userId, signal);
}

export async function runClaimedHunt(
  env: Env, box: CryptoBox, task: HuntTaskRow, budget?: SubrequestBudget, userId?: string, signal?: AbortSignal,
): Promise<HuntTaskRow> {
  const db = env.DB;
  const now = runtimeNowSec();
  const attempts = task.attempts + 1;
  const nextAt = now + Math.max(task.interval_seconds, MIN_HUNT_INTERVAL_SEC);
  const latest = async () => (await getHuntTaskRow(db, task.id))!;
  const stop = async (state: string, message: string) => {
    const upd = await db.prepare(`UPDATE hunt_tasks SET state = ?, last_error = ?, locked_until = 0, updated_at = ?
      WHERE id = ? AND locked_until = ?`).bind(state, message, now, task.id, task.locked_until).run();
    if (Number(upd.meta.changes ?? 0) === 1) {
      await dispatchNotification(
        db,
        {
          event: NOTIFY_EVENTS.huntStopped,
          title: `抢机任务已停止：${task.name}`,
          body: message,
        },
        { box, budget },
      );
    }
    return latest();
  };
  if (task.expires_at > 0 && now >= task.expires_at) return stop('expired', '任务已到达过期时间自动停止');
  if (task.max_attempts > 0 && task.attempts >= task.max_attempts) return stop('failed', '已达最大尝试次数上限');

  const acc = await getAccountRow(db, task.account_id);
  if (!acc) return stop('failed', '目标账号不存在');
  let ad = '';
  let launched: OciInstance;
  let spec: HuntSpec;
  let displayName = '';
  try {
    spec = JSON.parse(task.spec) as HuntSpec;
    const client = await buildOciClientForAccount(env, box, acc, {
      subrequestBudget: budget,
      maxRetries: 0,
      ...(signal ? { signal } : {}),
    });
    const compartmentId = acc.compartment_ocid || acc.tenancy_ocid;
    const retryAd = task.last_class === 'LaunchUncertain' && task.last_ad;
    let ads = task.ads.split(',').map(s => s.trim()).filter(Boolean);
    if (retryAd) ads = [retryAd];
    if (!ads.length) ads = (await listAvailabilityDomains(client, task.region, compartmentId)).map(a => a.name).filter(Boolean);
    if (!ads.length) return stop('failed', '当前区域未返回可用域');
    // 请求结果未知时，重试相同 AD 和创建令牌，避免网络超时导致超抢。
    ad = ads[task.attempts % ads.length];
    const shapeConfig = spec.ocpus > 0 || spec.memoryInGbs > 0 ? {
      ocpus: spec.ocpus || undefined, memoryInGBs: spec.memoryInGbs || undefined,
      baselineOcpuUtilization: spec.baselineOcpuUtilization || undefined,
    } : undefined;
    if (task.precheck_capacity && task.last_class !== 'LaunchUncertain') {
      const report = await createCapacityReport(client, task.region, ad, [
        { instanceShape: spec.shape, instanceShapeConfig: shapeConfig },
      ]);
      const avail = report.shapeAvailabilities?.[0]?.availabilityStatus;
      if (avail && avail !== CAPACITY_AVAILABLE) {
        await db.prepare(`UPDATE hunt_tasks SET attempts = ?, last_ad = ?, last_class = 'OutOfCapacity',
          last_error = ?, last_try_at = ?, next_at = ?, locked_until = 0, updated_at = ?
          WHERE id = ? AND locked_until = ?`)
          .bind(attempts, ad, `容量预检无货 (${avail})`, now, nextAt, now, task.id, task.locked_until).run();
        return latest();
      }
    }
    // 自动准备公网子网：当未指定 subnetId 且开启 autoCreateNetwork 时，幂等查/建公网子网并回写 spec；
    // 当已指定已有子网且勾选 enableIpv6 时，统一复用 ensureExistingSubnetIpv6Ready 前置开通 VCN/子网/路由/安全列表。
    if (!spec.subnetId?.trim()) {
      if (!spec.autoCreateNetwork) {
        return stop('failed', '未配置 subnetId 且未启用 autoCreateNetwork');
      }
      const prepared = await ensurePublicSubnet(
        client,
        task.region,
        compartmentId,
        Boolean(spec.enableIpv6),
        { budget, signal },
      );
      spec.subnetId = prepared.subnetId;
      if (spec.enableIpv6) {
        spec.ipv6PreparedSubnetId = prepared.subnetId;
      }
      await db
        .prepare('UPDATE hunt_tasks SET spec = ?, updated_at = ? WHERE id = ? AND locked_until = ?')
        .bind(JSON.stringify(spec), now, task.id, task.locked_until)
        .run();
    } else if (spec.enableIpv6 && spec.ipv6PreparedSubnetId !== spec.subnetId.trim()) {
      const targetSubnetId = spec.subnetId.trim();
      await ensureExistingSubnetIpv6Ready(client, task.region, targetSubnetId, {
        fallbackCompartmentId: compartmentId,
        budget,
        reserveBudgetForCaller: 4,
        pollDelayMs: getRuntimeIpv6PollDelayMs(),
        configureRouteAndSecurity: true,
        autoCreateIgw: false,
        signal,
      });
      spec.ipv6PreparedSubnetId = targetSubnetId;
      await db
        .prepare('UPDATE hunt_tasks SET spec = ?, updated_at = ? WHERE id = ? AND locked_until = ?')
        .bind(JSON.stringify(spec), now, task.id, task.locked_until)
        .run();
    }
    const metadata: Record<string, string> = {};
    if (spec.sshPublicKey?.trim()) metadata.ssh_authorized_keys = spec.sshPublicKey.trim();
    if (spec.cloudInit?.trim()) metadata.user_data = utf8ToBase64(spec.cloudInit);
    const slot = await reserveLaunchSlot(db, task, spec.displayName || task.name, now);
    displayName = slot.displayName;
    let retryToken = slot.retryToken;

    // LaunchUncertain 超过 23 小时：拒绝盲目重发已过 OCI 24h 幂等窗口的 retry_token，先查实 OCI 是否已建机
    let recoveredInstance: OciInstance | undefined;
    if (
      task.last_class === 'LaunchUncertain' &&
      slot.tokenMintedAt > 0 &&
      now - slot.tokenMintedAt >= RETRY_TOKEN_MAX_AGE_SEC
    ) {
      const existingList = await ociListInstances(client, { region: task.region, compartmentId });
      recoveredInstance = existingList.find(
        (inst) =>
          inst.displayName === displayName &&
          inst.lifecycleState !== 'TERMINATED' &&
          inst.lifecycleState !== 'TERMINATING',
      );
      if (!recoveredInstance) {
        retryToken = mintRetryToken();
        await db
          .prepare('UPDATE hunt_launch_names SET retry_token = ?, token_minted_at = ? WHERE task_id = ? AND ordinal = ?')
          .bind(retryToken, now, task.id, task.succeeded_count + 1)
          .run();
      }
    }

    launched = recoveredInstance ?? await launchInstance(client, task.region, {
      compartmentId, availabilityDomain: ad, displayName, shape: spec.shape, shapeConfig,
      sourceDetails: {
        sourceType: 'image', imageId: spec.imageId,
        bootVolumeSizeInGBs: spec.bootVolumeGb && spec.bootVolumeGb > 0 ? spec.bootVolumeGb : undefined,
        // 历史任务若残留 vpu=0 则不下发，交由 OCI 回落为默认 10 Balanced
        bootVolumeVpusPerGB: spec.vpu !== undefined && spec.vpu !== null && spec.vpu >= 10 ? spec.vpu : undefined,
      },
      createVnicDetails: {
        subnetId: spec.subnetId, assignPublicIp: spec.assignPublicIp !== false,
        ...(spec.enableIpv6 ? { assignIpv6Ip: true } : {}),
      },
      metadata: Object.keys(metadata).length ? metadata : undefined,
    }, retryToken);
    if (!launched.id) throw new Error('OCI 未返回实例 ID');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isIpv6Err = err instanceof Ipv6ProvisionError;
    let kind: string;
    if (isOciApiError(err)) {
      kind = err.errorClass;
    } else if (isIpv6Err) {
      const ociCodeLower = (err.ociCode ?? '').toLowerCase();
      if (
        err.ociStatus === 429 ||
        err.status === 429 ||
        ociCodeLower === 'toomanyrequests'
      ) {
        kind = 'Throttled';
      } else if (
        err.ociStatus === 401 ||
        ['notauthenticated', 'signaturedoesnotmatch', 'invalidauthorization'].includes(ociCodeLower)
      ) {
        kind = 'AuthFailed';
      } else if (
        err.code === 'ipv6_cidr_exhausted' ||
        err.ociStatus === 400
      ) {
        kind = 'BadRequest';
      } else if (
        err.code === 'ipv6_vcn_cidr_pending' ||
        err.code === 'ipv6_subnet_cidr_pending' ||
        err.code === 'ipv6_budget_exceeded'
      ) {
        kind = 'Transient';
      } else {
        kind = 'Unknown';
      }
    } else {
      kind = 'Unknown';
    }
    const uncertain =
      !isIpv6Err &&
      (!!displayName || task.last_class === 'LaunchUncertain') &&
      (!isOciApiError(err) || err.status === 0 || kind === 'Transient');
    const exhaustedAttempts = !uncertain && task.max_attempts > 0 && attempts >= task.max_attempts;
    const terminal = ['QuotaExceeded', 'AuthFailed', 'BadRequest'].includes(kind) || exhaustedAttempts;
    const retry = kind === 'Throttled' ? now + Math.max(120, task.interval_seconds * 2) : nextAt;
    const stmts = [
      db.prepare(`UPDATE hunt_tasks SET state = ?, attempts = ?, last_ad = ?, last_class = ?, last_error = ?,
        last_try_at = ?, next_at = ?, locked_until = 0, updated_at = ? WHERE id = ? AND locked_until = ?`)
        .bind(terminal ? 'failed' : 'running', attempts, ad || task.last_ad, uncertain ? 'LaunchUncertain' : kind,
          message, now, terminal ? 0 : retry, now, task.id, task.locked_until),
    ];
    if (!uncertain && displayName) {
      stmts.push(
        db.prepare(`UPDATE hunt_launch_names SET retry_token = '', token_minted_at = 0 WHERE task_id = ? AND ordinal = ?`)
          .bind(task.id, task.succeeded_count + 1),
      );
    }
    const [upd] = await db.batch(stmts);
    if (Number(upd?.meta.changes ?? 0) === 1) {
      if (kind === 'QuotaExceeded')
        await dispatchNotification(
          db,
          {
            event: NOTIFY_EVENTS.quotaExceeded,
            title: 'OCI 额度不足',
            body: '抢机任务因配额不足停止，请检查账号限额。',
          },
          { box, budget },
        );
      if (terminal)
        await dispatchNotification(
          db,
          {
            event: NOTIFY_EVENTS.huntStopped,
            title: `抢机任务已停止：${task.name}`,
            body: message,
          },
          { box, budget },
        );
    }
    return latest();
  }

  // 成功记录与审计同事务。缓存或通知失败不能把已经创建的实例退回待抢状态。
  const instance = JSON.stringify({ id: launched.id, displayName: launched.displayName || displayName });
  const progress = `${task.succeeded_count + 1}/${task.target_count}`;
  const [saved] = await db.batch([
    db.prepare(`UPDATE hunt_tasks SET attempts = ?, last_ad = ?, last_class = '', last_error = '',
      last_try_at = ?, locked_until = 0, instance_id = ?, updated_at = ?,
      succeeded_count = succeeded_count + 1, created_instance_ids = json_insert(created_instance_ids, '$[#]', json(?)),
      state = CASE WHEN succeeded_count + 1 >= target_count THEN 'succeeded' ELSE 'running' END,
      next_at = CASE WHEN succeeded_count + 1 >= target_count THEN 0 ELSE ? END
      WHERE id = ? AND locked_until = ? AND succeeded_count = ? AND succeeded_count < target_count`)
      .bind(attempts, ad, now, launched.id, now, instance, nextAt, task.id, task.locked_until, task.succeeded_count),
    db.prepare(`INSERT INTO audit_logs (user_id, actor_kind, action, account_id, target, detail, created_at)
      SELECT ?, ?, 'hunt_succeeded', ?, ?, ?, ? WHERE changes() = 1`)
      .bind(userId ?? '', userId ? 'session' : 'cron', acc.id, task.id, `${progress} ${instance}`, now),
  ]);
  if (saved.meta.changes === 1) {
    await invalidateWorkspace(db, acc.id);
    await Promise.allSettled([
      upsertInstanceFromOci(db, acc.id, launched, {
        subnetId: spec.subnetId, bootVolumeGb: spec.bootVolumeGb, bootVolumeVpus: spec.vpu,
      }),
      publishEvent(
        env,
        {
          type: 'instance.updated', accountId: acc.id, instanceId: launched.id, state: launched.lifecycleState,
        },
        { budget },
      ),
      dispatchNotification(
        db,
        {
          event: NOTIFY_EVENTS.huntSucceeded,
          title: `抢机成功 ${progress}：${displayName}`,
          body: `账号 ${acc.alias} 在 ${task.region} (${ad}) 成功创建实例 ${launched.id}`,
        },
        { box, budget },
      ),
    ]);
  }
  return latest();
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
      await dispatchNotification(
        env.DB,
        {
          event: NOTIFY_EVENTS.capacityChanged,
          title: `容量状态变化：${watch.shape} (${shortAdName(watch.availability_domain)})`,
          body: `账号 ${acc.alias} 区域 ${watch.region} 状态由 ${capacityStatusText(watch.last_status)} 变为 ${capacityStatusText(nextStatus)}`,
        },
        { box, budget },
      );
    }
  } catch (err) {
    await env.DB.prepare(
      `UPDATE capacity_watches SET last_error = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(err instanceof Error ? err.message : String(err), now, now, watch.id)
      .run();
  }
}
