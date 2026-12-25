import type { Hono } from 'hono';
import type { CryptoBox } from '../crypto';
import {
  claimWorkspaceProbeSlot,
  deleteWorkspaceSnapshot,
  ensureSchema,
  getWorkspaceSnapshot,
  markWorkspaceSnapshotDirty,
  saveWorkspaceSnapshot,
  type WorkspaceSnapshotRow,
  type WorkspaceSyncState,
} from '../db';
import { requireAuth, resolveCryptoBox, type OpsAppEnv } from '../middleware';
import {
  FREE_EGRESS_QUOTA_BYTES,
  METRIC_VNIC_TO_NETWORK_BYTES,
  NAMESPACE_VCN,
  OciKeyError,
  OciSubrequestBudgetError,
  SubrequestBudget,
  isOciApiError,
  listBootVolumeAttachments,
  listBootVolumes,
  listSecurityLists,
  listSubnets,
  listVnicAttachments,
  listVolumeAttachments,
  listVolumes,
  summarizeMetrics,
  type OciClient,
  type OciSecurityList,
} from '../oci';
import { buildOciClientForAccount, rowToAccountDto, type AccountRow } from '../services/accountsvc';
import { rowToInstanceDto, type InstanceDTO, type InstanceRow } from '../services/instancesvc';
import { getRuntimeWorkspaceTimeouts, runtimeNowMs } from '../services/runtime';
import type { Env } from '../types/env';
import { fetchAccountQuotaItems } from './accounts';

const GIB = 1024 ** 3;
const FREE = { ocpu: 2, memory: 12, micro: 2, block: 200 };

/** 后端节流、冷却与超时分层常数（供测试与文档核验） */
export const WORKSPACE_NORMAL_COOLDOWN_MS = 45_000;
export const WORKSPACE_RATE_LIMIT_COOLDOWN_MS = 120_000;
export const WORKSPACE_RATE_LIMIT_MAX_COOLDOWN_MS = 300_000;
export const WORKSPACE_OCI_CONCURRENCY = 2;
export const WORKSPACE_REGION_STAGGER_MS = 200;
export const WORKSPACE_CORE_TIMEOUT_MS = 8_000;
export const WORKSPACE_QUOTA_TIMEOUT_MS = 7_000;
export const WORKSPACE_MONITORING_TIMEOUT_MS = 7_000;

/**
 * 整个工作台单次批量只读 D1 快照：
 * - accounts 走 INTEGER PRIMARY KEY 范围扫描
 * - instances 走 idx_instances_account 索引
 * - hunt_tasks 走 idx_hunt_running 覆盖索引
 * - workspace_snapshots 走 PRIMARY KEY (account_id) 索引
 * 4 条语句 EXPLAIN QUERY PLAN 均零 SCAN / AUTOMATIC。
 */
export const WORKSPACE_SQL = [
  'SELECT * FROM accounts WHERE rowid > 0 ORDER BY created_at',
  `SELECT i.*, n.note FROM instances i LEFT JOIN instance_notes n ON n.instance_id = i.id
   WHERE i.account_id > '' AND i.lifecycle_state != 'TERMINATED' ORDER BY i.time_created DESC, i.display_name`,
  "SELECT account_id, COUNT(*) AS total FROM hunt_tasks WHERE state = 'running' GROUP BY account_id",
  "SELECT * FROM workspace_snapshots WHERE account_id > ''",
] as const;

export interface PersistedRegionInventory {
  storage: number | null;
  idleGb: number | null;
  idleCount: number | null;
  egress: number | null;
  boots: Record<string, { sizeInGBs: number; vpusPerGB: number }>;
  attachments: Record<string, string>;
  subnets: Record<string, string[]>;
  lists: Record<string, { name: string; ports: string[] }>;
  traffic: Record<string, number>;
  primary: Record<string, { vnicId: string; subnetId: string }>;
  byInstance: Record<string, string[]>;
  members: Record<string, string[]>;
}

export interface PersistedQuotaItem {
  key: string;
  name: string;
  label: string;
  used: number;
  limit: number;
  known: boolean;
  unlimited?: boolean;
  error?: string;
}

export interface PersistedAccountPayload {
  v: 1;
  compartmentOcid: string;
  homeRegion: string;
  month: number;
  regions: Record<string, PersistedRegionInventory>;
  quota?: PersistedQuotaItem[];
  remainingArmOcpu?: number | null;
  remainingArmMemGb?: number | null;
  remainingAmdMicro?: number | null;
  remainingFreeDiskGb?: number | null;
  rateLimitStreak?: number;
  dirty?: boolean;
  authError?: string;
}

export type WorkspaceErrorKind = 'auth' | 'rate_limit' | 'timeout' | 'transient';

/**
 * 单源故障分级：
 * - auth：仅 401 NotAuthenticated / AuthFailed / 私钥解密或指纹异常 / 明确租户封禁 → 标红 status='error'
 * - rate_limit：429 TooManyRequests / LimitExceeded → 绝不标红，进入 120s/300s 退避冷却
 * - timeout：AbortError / Timeout / 408 / 504 → 绝不标红，沿用上次缓存并写温和 syncWarning
 * - transient：其余 5xx / 瞬时网络抖动 / 403 子接口无权 / 子请求预算不足 → 绝不标红
 */
export function classifyWorkspaceError(err: unknown): WorkspaceErrorKind {
  if (err instanceof OciKeyError) return 'auth';
  if (err instanceof OciSubrequestBudgetError) return 'transient';
  if (isOciApiError(err)) {
    if (
      err.status === 401 ||
      err.errorClass === 'AuthFailed' ||
      err.accountFatal ||
      err.code === 'NotAuthenticated' ||
      err.code === 'InvalidAuthorization' ||
      err.code === 'SignatureDoesNotMatch' ||
      err.code === 'TenantDisabled' ||
      err.code === 'AccountDisabled'
    ) {
      return 'auth';
    }
    if (
      err.status === 403 &&
      /(?:tenant|account).*(?:suspend|disabl|terminat|ban)/i.test(err.message)
    ) {
      return 'auth';
    }
    if (
      err.status === 429 ||
      err.errorClass === 'Throttled' ||
      err.code === 'TooManyRequests' ||
      err.code === 'LimitExceeded'
    ) {
      return 'rate_limit';
    }
    if (err.code === 'Timeout' || err.status === 408 || err.status === 504) {
      return 'timeout';
    }
    return 'transient';
  }
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return 'timeout';
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b401\b|NotAuthenticated|AuthFailed|SignatureDoesNotMatch/i.test(msg)) return 'auth';
  if (/\b429\b|TooManyRequests|LimitExceeded/i.test(msg)) return 'rate_limit';
  if (/timeout|timed out|aborted|AbortError/i.test(msg)) return 'timeout';
  return 'transient';
}

export function parsePersistedPayload(raw: string | null | undefined): PersistedAccountPayload | null {
  if (!raw || raw === '{}') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedAccountPayload>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      v: 1,
      compartmentOcid: typeof parsed.compartmentOcid === 'string' ? parsed.compartmentOcid : '',
      homeRegion: typeof parsed.homeRegion === 'string' ? parsed.homeRegion : '',
      month: typeof parsed.month === 'number' ? parsed.month : 0,
      regions: parsed.regions && typeof parsed.regions === 'object' ? parsed.regions : {},
      quota: Array.isArray(parsed.quota) ? parsed.quota : undefined,
      remainingArmOcpu: parsed.remainingArmOcpu ?? undefined,
      remainingArmMemGb: parsed.remainingArmMemGb ?? undefined,
      remainingAmdMicro: parsed.remainingAmdMicro ?? undefined,
      remainingFreeDiskGb: parsed.remainingFreeDiskGb ?? undefined,
      rateLimitStreak: typeof parsed.rateLimitStreak === 'number' ? parsed.rateLimitStreak : 0,
      dirty: Boolean(parsed.dirty),
      authError: typeof parsed.authError === 'string' ? parsed.authError : '',
    };
  } catch {
    return null;
  }
}

interface AccountProbeOutcome {
  row: WorkspaceSnapshotRow;
  payload: PersistedAccountPayload;
  cached: boolean;
  rateLimited: boolean;
  responseSyncState: WorkspaceSyncState;
  responseSyncWarning: string;
}

/** 进程内单飞锁：同一账号在途探测自动合并，绝不重复向 OCI 发请求 */
const inFlightByDb = new WeakMap<D1Database, Map<string, Promise<AccountProbeOutcome>>>();

function getInFlightMap(db: D1Database): Map<string, Promise<AccountProbeOutcome>> {
  let map = inFlightByDb.get(db);
  if (!map) {
    map = new Map();
    inFlightByDb.set(db, map);
  }
  return map;
}

/**
 * 精准局部失效：
 * - 传入 accountId 时仅标记受影响的单个账号需轻量刷新（保留其上次缓存供超时保底，并解除该账号冷却），绝不清其他账号缓存；
 * - 未传 accountId 时标记全部账号待刷新（如全量同步后）。
 */
export async function invalidateWorkspace(db: D1Database, accountId?: string): Promise<void> {
  const map = inFlightByDb.get(db);
  if (accountId) {
    map?.delete(accountId);
    await markWorkspaceSnapshotDirty(db, accountId);
    return;
  }
  inFlightByDb.delete(db);
  await markWorkspaceSnapshotDirty(db);
}

/** 彻底删除单个或全部账号的工作台持久化快照（用于删号或测试重置）。 */
export async function clearWorkspaceSnapshot(db: D1Database, accountId?: string): Promise<void> {
  const map = inFlightByDb.get(db);
  if (accountId) {
    map?.delete(accountId);
    await deleteWorkspaceSnapshot(db, accountId);
    return;
  }
  inFlightByDb.delete(db);
  await deleteWorkspaceSnapshot(db);
}

/** 仅用于测试模拟 Cloudflare Workers 无状态冷启动（清空进程内存，保留 D1 持久化快照）。 */
export function resetWorkspaceMemoryForTesting(db?: D1Database): void {
  if (db) {
    inFlightByDb.delete(db);
  }
}

function ports(list: OciSecurityList): string[] {
  const result = new Set<string>();
  for (const rule of list.ingressSecurityRules ?? []) {
    const proto = (rule.protocol ?? '').trim().toLowerCase();
    if (proto === 'all') result.add('all');
    if (proto !== '6' && proto !== '17') continue;
    const range = (proto === '6' ? rule.tcpOptions : rule.udpOptions)?.destinationPortRange;
    result.add(!range ? 'all' : range.min === range.max ? String(range.min) : `${range.min}-${range.max}`);
  }
  return [...result];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveTimeouts() {
  const ov = getRuntimeWorkspaceTimeouts();
  return {
    coreMs: ov?.coreMs ?? WORKSPACE_CORE_TIMEOUT_MS,
    quotaMs: ov?.quotaMs ?? WORKSPACE_QUOTA_TIMEOUT_MS,
    monitoringMs: ov?.monitoringMs ?? WORKSPACE_MONITORING_TIMEOUT_MS,
    regionStaggerMs: ov?.regionStaggerMs ?? WORKSPACE_REGION_STAGGER_MS,
  };
}

interface FreshRegionResult {
  hadAnySuccess: boolean;
  bootVolumesOk: boolean;
  blockVolumesOk: boolean;
  bootAttOk: boolean;
  blockAttOk: boolean;
  subnetsOk: boolean;
  listsOk: boolean;
  vnicsOk: boolean;
  metricsOk: boolean;
  inventory: PersistedRegionInventory;
  warnings: string[];
  rateLimited: boolean;
  authError: string;
}

function emptyRegionInventory(): PersistedRegionInventory {
  return {
    storage: null,
    idleGb: null,
    idleCount: null,
    egress: null,
    boots: {},
    attachments: {},
    subnets: {},
    lists: {},
    traffic: {},
    primary: {},
    byInstance: {},
    members: {},
  };
}

/**
 * 字段级保底合并：若某辅助接口（如月流量、卷、安全列表）本次超时/失败，保留上次成功缓存的对应字段，绝不覆写为空。
 */
function mergeRegionInventory(
  prev: PersistedRegionInventory | undefined,
  fresh: FreshRegionResult,
  sameMonth: boolean,
): PersistedRegionInventory {
  const prevSafe = prev ?? emptyRegionInventory();
  const inv = fresh.inventory;

  const storage =
    fresh.bootVolumesOk && fresh.blockVolumesOk ? inv.storage : prevSafe.storage;
  const idleGb =
    fresh.bootVolumesOk && fresh.blockVolumesOk && fresh.bootAttOk && fresh.blockAttOk
      ? inv.idleGb
      : prevSafe.idleGb;
  const idleCount =
    fresh.bootVolumesOk && fresh.blockVolumesOk && fresh.bootAttOk && fresh.blockAttOk
      ? inv.idleCount
      : prevSafe.idleCount;

  const useFreshTraffic = fresh.metricsOk;
  const usePrevTraffic = !useFreshTraffic && sameMonth && prevSafe.egress !== null;

  return {
    storage,
    idleGb,
    idleCount,
    egress: useFreshTraffic ? inv.egress : usePrevTraffic ? prevSafe.egress : null,
    traffic: useFreshTraffic ? inv.traffic : usePrevTraffic ? prevSafe.traffic : {},
    boots: fresh.bootVolumesOk ? inv.boots : prevSafe.boots,
    attachments: fresh.bootAttOk ? inv.attachments : prevSafe.attachments,
    subnets: fresh.subnetsOk ? inv.subnets : prevSafe.subnets,
    lists: fresh.listsOk ? inv.lists : prevSafe.lists,
    primary: fresh.vnicsOk ? inv.primary : prevSafe.primary,
    byInstance: fresh.vnicsOk ? inv.byInstance : prevSafe.byInstance,
    members: fresh.vnicsOk ? inv.members : prevSafe.members,
  };
}

/**
 * 配额字段级保底合并：若某项配额本次超时/未知，保留上次 D1 快照里的 known=true 项，绝不重置为未知。
 */
export function mergeQuotaItems(
  prev: PersistedQuotaItem[] | undefined,
  fresh: PersistedQuotaItem[] | undefined,
): PersistedQuotaItem[] | undefined {
  if (!fresh || fresh.length === 0) return prev;
  if (!prev || prev.length === 0) return fresh;
  const prevByKey = new Map(prev.map((item) => [item.key, item]));
  const merged: PersistedQuotaItem[] = [];
  const seen = new Set<string>();
  for (const item of fresh) {
    seen.add(item.key);
    if (item.known) {
      merged.push(item);
    } else {
      const old = prevByKey.get(item.key);
      merged.push(old && old.known ? old : item);
    }
  }
  for (const old of prev) {
    if (!seen.has(old.key) && old.known) {
      merged.push(old);
    }
  }
  return merged;
}

/**
 * 单区域受控探测：
 * - 通过共享 OciClient ConcurrencySemaphore 强制单账号同时至多 2 个在途 OCI 请求
 * - 核心资源步骤单步 8s 超时，monitoring 月流量独立 7s 超时
 * - 遇到 401 立即中止；遇到 429/LimitExceeded 立即中止剩余非关键探测并触发退避冷却
 */
async function probeRegionInventory(
  client: OciClient,
  acc: AccountRow,
  region: string,
  now: number,
  month: number,
  monitoringTimeoutMs: number,
  prevRegion: PersistedRegionInventory | undefined,
  sameMonth: boolean,
  budget: SubrequestBudget,
  sharedStop: { rateLimited: boolean; authError: string },
): Promise<FreshRegionResult> {
  const comp = acc.compartment_ocid || acc.tenancy_ocid;
  const warnings = new Set<string>();
  let hadAnySuccess = false;
  let bootTimedOut = false;

  const read = async <T>(
    label: string,
    op: () => Promise<T>,
    hasCachedFallback: boolean,
  ): Promise<{ ok: boolean; value: T | null }> => {
    if (sharedStop.rateLimited || sharedStop.authError) {
      return { ok: false, value: null };
    }
    if (!budget.canSpend(1)) {
      warnings.add(`${region} 已达本轮查询预算${hasCachedFallback ? '，已沿用上次缓存' : ''}`);
      return { ok: false, value: null };
    }
    try {
      const val = await op();
      hadAnySuccess = true;
      return { ok: true, value: val };
    } catch (err) {
      const kind = classifyWorkspaceError(err);
      if (kind === 'auth') {
        const statusCode = isOciApiError(err) ? err.status || 401 : 401;
        sharedStop.authError = `OCI 认证失败（${statusCode}），账号可能已失效，请检查凭据`;
        return { ok: false, value: null };
      }
      if (kind === 'rate_limit') {
        sharedStop.rateLimited = true;
        return { ok: false, value: null };
      }
      if (kind === 'timeout') {
        if (label === '引导卷') bootTimedOut = true;
        warnings.add(`${region} ${label}查询超时${hasCachedFallback ? '，已沿用上次缓存' : ''}`);
        return { ok: false, value: null };
      }
      warnings.add(`${region} ${label}读取受限${hasCachedFallback ? '，已沿用上次缓存' : ''}`);
      return { ok: false, value: null };
    }
  };

  // 先查引导卷以发现可用域；若首探即超时说明该区域当前不可达，立即止损并沿用上次缓存
  const bootRes = await read(
    '引导卷',
    () => listBootVolumes(client, region, comp),
    Boolean(prevRegion),
  );
  if (sharedStop.authError || sharedStop.rateLimited || bootTimedOut) {
    if (bootTimedOut) {
      warnings.clear();
      warnings.add(`${region} 区域查询超时${prevRegion ? '，已沿用上次缓存' : ''}`);
    }
    return {
      hadAnySuccess,
      bootVolumesOk: false,
      blockVolumesOk: false,
      bootAttOk: false,
      blockAttOk: false,
      subnetsOk: false,
      listsOk: false,
      vnicsOk: false,
      metricsOk: false,
      inventory: emptyRegionInventory(),
      warnings: [...warnings],
      rateLimited: sharedStop.rateLimited,
      authError: sharedStop.authError,
    };
  }

  const boot = bootRes.value;
  const domains = [
    ...new Set(
      boot
        ?.filter((v) => v.lifecycleState !== 'TERMINATED')
        .map((v) => v.availabilityDomain)
        .filter(Boolean) ?? [],
    ),
  ];

  // 通过并发度 2 的任务池依次派发，遇到 429/401 立即短路停止派发剩余非关键端点
  type ReadResult<T> = { ok: boolean; value: T | null };
  let blockRes: ReadResult<Awaited<ReturnType<typeof listVolumes>>> = { ok: false, value: null };
  let bootAttRes: ReadResult<Awaited<ReturnType<typeof listBootVolumeAttachments>>> = { ok: false, value: null };
  let blockAttRes: ReadResult<Awaited<ReturnType<typeof listVolumeAttachments>>> = { ok: false, value: null };
  let subnetsRes: ReadResult<Awaited<ReturnType<typeof listSubnets>>> = { ok: false, value: null };
  let listsRes: ReadResult<Awaited<ReturnType<typeof listSecurityLists>>> = { ok: false, value: null };
  let vnicsRes: ReadResult<Awaited<ReturnType<typeof listVnicAttachments>>> = { ok: false, value: null };
  let metricsRes: ReadResult<Awaited<ReturnType<typeof summarizeMetrics>>> = { ok: false, value: null };

  const tasks: Array<() => Promise<void>> = [
    async () => {
      blockRes = await read('块存储卷', () => listVolumes(client, region, comp), prevRegion?.storage != null);
    },
    async () => {
      bootAttRes = await read(
        '引导卷挂载',
        async () => {
          const parts = [];
          for (const ad of domains) {
            if (sharedStop.rateLimited || sharedStop.authError) break;
            parts.push(...(await listBootVolumeAttachments(client, region, comp, ad)));
          }
          return parts;
        },
        Boolean(prevRegion && Object.keys(prevRegion.attachments).length > 0),
      );
    },
    async () => {
      blockAttRes = await read('块卷挂载', () => listVolumeAttachments(client, region, comp), prevRegion?.idleCount != null);
    },
    async () => {
      subnetsRes = await read('子网', () => listSubnets(client, region, comp), Boolean(prevRegion && Object.keys(prevRegion.subnets).length > 0));
    },
    async () => {
      listsRes = await read('安全列表', () => listSecurityLists(client, region, comp), Boolean(prevRegion && Object.keys(prevRegion.lists).length > 0));
    },
    async () => {
      vnicsRes = await read('网卡', () => listVnicAttachments(client, region, comp), Boolean(prevRegion && Object.keys(prevRegion.primary).length > 0));
    },
    async () => {
      metricsRes = await read(
        '月流量',
        () =>
          summarizeMetrics(client, {
            compartmentId: comp,
            region,
            namespace: NAMESPACE_VCN,
            query: `${METRIC_VNIC_TO_NETWORK_BYTES}[1h].groupBy(resourceId).sum()`,
            startTime: new Date(month),
            endTime: new Date(now),
            resolution: '1h',
            timeoutMs: monitoringTimeoutMs,
          }),
        Boolean(prevRegion && sameMonth && prevRegion.egress != null),
      );
    },
  ];

  let taskIdx = 0;
  await Promise.all(
    Array.from({ length: WORKSPACE_OCI_CONCURRENCY }, async () => {
      while (taskIdx < tasks.length) {
        if (sharedStop.rateLimited || sharedStop.authError) break;
        const fn = tasks[taskIdx++]!;
        await fn();
      }
    }),
  );

  const block = blockRes.value;
  const bootAtt = bootAttRes.value;
  const blockAtt = blockAttRes.value;
  const subnets = subnetsRes.value;
  const lists = listsRes.value;
  const vnics = vnicsRes.value;
  const metrics = metricsRes.value;

  const volumes =
    boot && block ? [...boot, ...block].filter((v) => v.lifecycleState !== 'TERMINATED') : null;
  const inUse = new Set([
    ...(bootAtt?.filter((a) => a.lifecycleState !== 'DETACHED').map((a) => a.bootVolumeId) ?? []),
    ...(blockAtt?.filter((a) => a.lifecycleState !== 'DETACHED').map((a) => a.volumeId) ?? []),
  ]);
  const idle =
    bootAtt && blockAtt && volumes
      ? volumes.filter((v) => v.lifecycleState === 'AVAILABLE' && !inUse.has(v.id))
      : null;

  const traffic: Record<string, number> = {};
  for (const series of metrics ?? []) {
    const id = series.dimensions?.resourceId;
    if (!id || !series.aggregatedDatapoints.length) continue;
    const bytes = series.aggregatedDatapoints.reduce((sum, p) => sum + p.value, 0);
    traffic[id] = (traffic[id] ?? 0) + bytes / GIB;
  }

  const byInstanceSets = new Map<string, Set<string>>();
  const primary: Record<string, { vnicId: string; subnetId: string }> = {};
  const memberSets = new Map<string, Set<string>>();
  for (const a of vnics ?? []) {
    if (a.lifecycleState !== 'ATTACHED') continue;
    if (!primary[a.instanceId] || a.nicIndex === 0) {
      primary[a.instanceId] = { vnicId: a.vnicId, subnetId: a.subnetId };
    }
    if (a.subnetId) {
      if (!memberSets.has(a.subnetId)) memberSets.set(a.subnetId, new Set());
      memberSets.get(a.subnetId)!.add(a.instanceId);
    }
    if (!byInstanceSets.has(a.instanceId)) byInstanceSets.set(a.instanceId, new Set());
    byInstanceSets.get(a.instanceId)!.add(a.vnicId);
  }

  const bootsRec: Record<string, { sizeInGBs: number; vpusPerGB: number }> = {};
  for (const v of boot ?? []) {
    bootsRec[v.id] = { sizeInGBs: v.sizeInGBs, vpusPerGB: v.vpusPerGB };
  }
  const attRec: Record<string, string> = {};
  for (const a of bootAtt ?? []) {
    if (a.lifecycleState === 'ATTACHED') attRec[a.instanceId] = a.bootVolumeId;
  }
  const subnetRec: Record<string, string[]> = {};
  for (const s of subnets ?? []) {
    subnetRec[s.id] = s.securityListIds ?? [];
  }
  const listRec: Record<string, { name: string; ports: string[] }> = {};
  for (const l of lists ?? []) {
    listRec[l.id] = { name: l.displayName, ports: ports(l) };
  }
  const byInstanceRec: Record<string, string[]> = {};
  for (const [k, set] of byInstanceSets) byInstanceRec[k] = [...set];
  const membersRec: Record<string, string[]> = {};
  for (const [k, set] of memberSets) membersRec[k] = [...set];

  const egress = metricsRes.ok
    ? Object.values(traffic).reduce((a, b) => a + b, 0)
    : null;

  return {
    hadAnySuccess,
    bootVolumesOk: bootRes.ok,
    blockVolumesOk: blockRes.ok,
    bootAttOk: bootAttRes.ok,
    blockAttOk: blockAttRes.ok,
    subnetsOk: subnetsRes.ok,
    listsOk: listsRes.ok,
    vnicsOk: vnicsRes.ok,
    metricsOk: metricsRes.ok,
    inventory: {
      storage: volumes ? volumes.reduce((s, v) => s + v.sizeInGBs, 0) : null,
      idleGb: idle ? idle.reduce((s, v) => s + v.sizeInGBs, 0) : null,
      idleCount: idle ? idle.length : null,
      egress,
      boots: bootsRec,
      attachments: attRec,
      subnets: subnetRec,
      lists: listRec,
      traffic,
      primary,
      byInstance: byInstanceRec,
      members: membersRec,
    },
    warnings: [...warnings],
    rateLimited: sharedStop.rateLimited,
    authError: sharedStop.authError,
  };
}

function enrichInstancesFromPayload(
  instances: InstanceDTO[],
  payload: PersistedAccountPayload | null,
) {
  const regions = payload?.regions ?? {};
  const members = new Map<string, Set<string>>();
  const rows = instances.map((i) => {
    const data = regions[i.region];
    const primary = data?.primary[i.id];
    const subnetId = i.subnetId || primary?.subnetId || '';
    const subnetKey = JSON.stringify([i.region, subnetId]);
    if (subnetId) {
      if (!members.has(subnetKey)) {
        members.set(subnetKey, new Set(data?.members[subnetId] ?? []));
      }
      members.get(subnetKey)!.add(i.id);
    }
    return { i, data, primary, subnetId, subnetKey };
  });

  return rows.map(({ i, data, primary, subnetId, subnetKey }) => {
    const ids = data?.subnets[subnetId];
    const list = ids?.[0] ? data?.lists[ids[0]] : undefined;
    const known = !!ids && ids.every((id) => Boolean(data?.lists[id]));
    const openPorts = new Set(ids?.flatMap((id) => data?.lists[id]?.ports ?? []));
    const bootVolumeId = data?.attachments[i.id] ?? i.bootVolumeId;
    const boot = data?.boots[bootVolumeId];
    const vnicId = i.vnicId || primary?.vnicId || '';
    const vnics = data?.byInstance[i.id] ?? (vnicId ? [vnicId] : []);
    const metricsKnown = data?.egress !== null && data?.egress !== undefined;
    return {
      ...i,
      accountName: i.accountAlias,
      accountColor: i.accountColorIndex,
      memoryInGBs: i.memoryGb,
      createdAt: i.timeCreated,
      subnetId,
      vnicId,
      bootVolumeId,
      bootVolumeGb: boot?.sizeInGBs ?? i.bootVolumeGb,
      vpu: boot?.vpusPerGB ?? i.bootVolumeVpus,
      bootVolumeVpus: boot?.vpusPerGB ?? i.bootVolumeVpus,
      monthlyEgressGb:
        metricsKnown && vnics.length > 0
          ? vnics.reduce((sum, id) => sum + (data!.traffic[id] ?? 0), 0)
          : null,
      openPorts: [...openPorts],
      openPortsKnown: known,
      securityListId: ids?.[0] ?? null,
      securityListName: list?.name ?? null,
      securityListIds: ids ?? [],
      sharedSubnetInstanceCount: members.get(subnetKey)?.size ?? null,
    };
  });
}

function sumNullable(values: (number | null | undefined)[]): number | null {
  if (!values.length) return null;
  return values.every((n) => n != null) ? values.reduce((a, b) => a + b, 0) : null;
}

function computeRemainingQuota(
  quota: PersistedQuotaItem[] | undefined,
  homeInstances: Array<{ shape: string; ocpus: number; memoryGb: number }>,
  homeStorage: number | null,
  prev?: PersistedAccountPayload | null,
) {
  const arm = homeInstances.filter((i) => i.shape === 'VM.Standard.A1.Flex');
  const available = homeInstances.length > 0;
  const calc = (key: keyof typeof FREE, used: number | null, prevFallback?: number | null) => {
    const item = quota?.find((q) => q.key === key && q.known);
    if (!item && used === null) return prevFallback ?? null;
    return Math.max(0, Math.min(FREE[key], item?.limit ?? Infinity) - Math.max(used ?? 0, item?.used ?? 0));
  };
  const ocpu = calc('ocpu', available ? arm.reduce((s, i) => s + i.ocpus, 0) : null, prev?.remainingArmOcpu);
  const memory = calc('memory', available ? arm.reduce((s, i) => s + i.memoryGb, 0) : null, prev?.remainingArmMemGb);
  const micro = calc(
    'micro',
    available ? homeInstances.filter((i) => i.shape === 'VM.Standard.E2.1.Micro').length : null,
    prev?.remainingAmdMicro,
  );
  const disk = calc('block', homeStorage, prev?.remainingFreeDiskGb);
  return { ocpu, memory, micro, disk };
}

async function probeAccountAndPersist(
  env: Env,
  box: CryptoBox,
  acc: AccountRow,
  rows: InstanceDTO[],
  regions: string[],
  home: string,
  prevRow: WorkspaceSnapshotRow | null,
  prevPayload: PersistedAccountPayload | null,
  budget: SubrequestBudget,
  now: number,
  month: number,
): Promise<AccountProbeOutcome> {
  const timeouts = resolveTimeouts();
  const sameMonth = prevPayload?.month === month;
  const nextRegions: Record<string, PersistedRegionInventory> = {
    ...(prevPayload?.regions ?? {}),
  };

  let client: OciClient;
  try {
    client = await buildOciClientForAccount(env, box, acc, {
      subrequestBudget: budget,
      maxRetries: 0,
      timeoutMs: timeouts.coreMs,
      maxConcurrency: WORKSPACE_OCI_CONCURRENCY,
    });
  } catch (err) {
    const authError =
      err instanceof OciKeyError
        ? `私钥格式或指纹异常：${err.message}`
        : '无法解密账号私钥凭据，请检查账号配置';
    const nextPayload: PersistedAccountPayload = {
      v: 1,
      compartmentOcid: acc.compartment_ocid,
      homeRegion: home,
      month,
      regions: nextRegions,
      quota: prevPayload?.quota,
      remainingArmOcpu: prevPayload?.remainingArmOcpu ?? null,
      remainingArmMemGb: prevPayload?.remainingArmMemGb ?? null,
      remainingAmdMicro: prevPayload?.remainingAmdMicro ?? null,
      remainingFreeDiskGb: prevPayload?.remainingFreeDiskGb ?? null,
      rateLimitStreak: 0,
      dirty: false,
      authError,
    };
    const row: WorkspaceSnapshotRow = {
      account_id: acc.id,
      payload_json: JSON.stringify(nextPayload),
      synced_at: prevRow?.synced_at ?? 0,
      quota_synced_at: prevRow?.quota_synced_at ?? 0,
      last_attempt_at: now,
      cooldown_until: now + WORKSPACE_NORMAL_COOLDOWN_MS,
      sync_warning: '',
      sync_state: 'cached',
    };
    await saveWorkspaceSnapshot(env.DB, row);
    return {
      row,
      payload: nextPayload,
      cached: false,
      rateLimited: false,
      responseSyncState: 'cached',
      responseSyncWarning: '',
    };
  }

  const sharedStop = { rateLimited: false, authError: '' };
  const warnings: string[] = [];
  let hadAnyFreshData = false;
  let mergedQuota: PersistedQuotaItem[] | undefined = prevPayload?.quota;
  let allFreshQuotaKnown = false;

  // 多区域串行 + 200ms 错峰，严禁并发轰炸多个区域 OCI 端点
  for (let idx = 0; idx < regions.length; idx++) {
    if (sharedStop.rateLimited || sharedStop.authError) break;
    if (idx > 0 && timeouts.regionStaggerMs > 0) {
      await delay(timeouts.regionStaggerMs);
    }
    const region = regions[idx]!;
    const prevRegion = prevPayload?.regions[region];

    const regionRes = await probeRegionInventory(
      client,
      acc,
      region,
      now,
      month,
      timeouts.monitoringMs,
      prevRegion,
      sameMonth,
      budget,
      sharedStop,
    );
    if (regionRes.hadAnySuccess) hadAnyFreshData = true;
    warnings.push(...regionRes.warnings);

    if (sharedStop.authError) break;

    nextRegions[region] = mergeRegionInventory(prevRegion, regionRes, sameMonth);

    // 主区域配额独立 7s 超时探测，超时绝不标红账号且保留上次缓存值
    if (region === home && !sharedStop.rateLimited && !sharedStop.authError) {
      const hadCachedQuota = Boolean(prevPayload?.quota?.some((q) => q.known));
      if (!budget.canSpend(2)) {
        warnings.push(`${region} 配额查询受预算限制${hadCachedQuota ? '，已沿用上次缓存' : ''}`);
      } else {
        const quotaClient = client.withOptions({
          timeoutMs: timeouts.quotaMs,
          maxRetries: 0,
        });
        let quotaTimedOut = false;
        let quotaTransientFailed = false;
        let quotaTimer: ReturnType<typeof setTimeout> | undefined;

        try {
          const freshQuota = await Promise.race<PersistedQuotaItem[] | null>([
            fetchAccountQuotaItems(quotaClient, acc, region, {
              shouldStop: () => sharedStop.rateLimited || Boolean(sharedStop.authError) || quotaTimedOut,
              onError: (err) => {
                const kind = classifyWorkspaceError(err);
                if (kind === 'auth') {
                  const statusCode = isOciApiError(err) ? err.status || 401 : 401;
                  sharedStop.authError = `OCI 配额认证失败（${statusCode}），账号可能已失效，请检查凭据`;
                } else if (kind === 'rate_limit') {
                  sharedStop.rateLimited = true;
                } else if (kind === 'timeout') {
                  quotaTimedOut = true;
                } else {
                  quotaTransientFailed = true;
                }
              },
            }),
            new Promise<null>((resolve) => {
              quotaTimer = setTimeout(() => {
                quotaTimedOut = true;
                resolve(null);
              }, timeouts.quotaMs);
            }),
          ]);

          if (freshQuota) {
            if (freshQuota.some((item) => item.known)) hadAnyFreshData = true;
            allFreshQuotaKnown = freshQuota.length > 0 && freshQuota.every((item) => item.known);
            mergedQuota = mergeQuotaItems(prevPayload?.quota, freshQuota);
          } else {
            mergedQuota = prevPayload?.quota;
          }

          if (!sharedStop.authError && !sharedStop.rateLimited) {
            if (quotaTimedOut) {
              warnings.push(`${region} 配额查询超时${hadCachedQuota ? '，已沿用上次缓存' : ''}`);
            } else if (quotaTransientFailed && !allFreshQuotaKnown) {
              warnings.push(`${region} 部分配额查询失败${hadCachedQuota ? '，已沿用上次缓存' : ''}`);
            }
          }
        } finally {
          clearTimeout(quotaTimer);
        }
      }
    }
  }

  const homeRows = rows.filter((r) => r.region === home);
  const homeStorage = nextRegions[home]?.storage ?? null;
  const rem = computeRemainingQuota(mergedQuota, homeRows, homeStorage, prevPayload);

  let nextCooldownUntil = now + WORKSPACE_NORMAL_COOLDOWN_MS;
  let nextSyncState: WorkspaceSyncState = 'fresh';
  let nextSyncWarning = '';
  let nextRateLimitStreak = 0;
  let nextSyncedAt = prevRow?.synced_at ?? 0;
  let nextQuotaSyncedAt = prevRow?.quota_synced_at ?? 0;
  let nextAuthError = '';

  if (sharedStop.authError) {
    nextAuthError = sharedStop.authError;
    nextSyncState = 'cached';
    nextSyncWarning = '';
  } else if (sharedStop.rateLimited) {
    nextRateLimitStreak = (prevPayload?.rateLimitStreak ?? 0) + 1;
    const backoffMs =
      nextRateLimitStreak >= 2
        ? WORKSPACE_RATE_LIMIT_MAX_COOLDOWN_MS
        : WORKSPACE_RATE_LIMIT_COOLDOWN_MS;
    nextCooldownUntil = now + backoffMs;
    nextSyncState = 'cooldown';
    nextSyncWarning = 'OCI API 触发限流，已自动进入冷却保护并展示上次缓存';
    if (hadAnyFreshData) nextSyncedAt = now;
    if (allFreshQuotaKnown) nextQuotaSyncedAt = now;
  } else if (warnings.length > 0) {
    nextSyncState = 'partial';
    nextSyncWarning = [...new Set(warnings)].join('；');
    if (hadAnyFreshData) nextSyncedAt = now;
    if (allFreshQuotaKnown) nextQuotaSyncedAt = now;
  } else {
    nextSyncState = 'fresh';
    nextSyncWarning = '';
    nextSyncedAt = now;
    nextQuotaSyncedAt = allFreshQuotaKnown ? now : (prevRow?.quota_synced_at || now);
  }

  const nextPayload: PersistedAccountPayload = {
    v: 1,
    compartmentOcid: acc.compartment_ocid,
    homeRegion: home,
    month,
    regions: nextRegions,
    quota: mergedQuota,
    remainingArmOcpu: rem.ocpu,
    remainingArmMemGb: rem.memory,
    remainingAmdMicro: rem.micro,
    remainingFreeDiskGb: rem.disk,
    rateLimitStreak: nextRateLimitStreak,
    dirty: false,
    authError: nextAuthError,
  };

  const row: WorkspaceSnapshotRow = {
    account_id: acc.id,
    payload_json: JSON.stringify(nextPayload),
    synced_at: nextSyncedAt,
    quota_synced_at: nextQuotaSyncedAt,
    last_attempt_at: now,
    cooldown_until: nextCooldownUntil,
    sync_warning: nextSyncWarning,
    sync_state: nextSyncState,
  };

  await saveWorkspaceSnapshot(env.DB, row);

  return {
    row,
    payload: nextPayload,
    cached: false,
    rateLimited: sharedStop.rateLimited,
    responseSyncState: nextSyncState,
    responseSyncWarning: nextSyncWarning,
  };
}

function buildAccountOutput(
  acc: AccountRow,
  rows: InstanceDTO[],
  activeHuntCount: number,
  regions: string[],
  home: string,
  outcome: AccountProbeOutcome,
  now: number,
) {
  const dto = rowToAccountDto(acc);
  const { row, payload, responseSyncState, responseSyncWarning, rateLimited } = outcome;
  const instances = enrichInstancesFromPayload(rows, payload);
  const homeRows = instances.filter((i) => i.region === home);
  const homeRegionData = payload.regions[home];
  const rem = computeRemainingQuota(payload.quota, homeRows, homeRegionData?.storage ?? null, payload);

  const perm = dto.permissions;
  const checked = perm ? perm.ok + perm.unknown + perm.missing : 0;

  const hasHardAuthError = Boolean(payload.authError);
  const dbIsAuthError = dto.status === 'error' && !row.synced_at;
  const isError = hasHardAuthError || dbIsAuthError;
  const resolvedStatus = isError ? 'error' : 'ok';
  const resolvedLastError = hasHardAuthError
    ? payload.authError!
    : dbIsAuthError
      ? dto.statusMessage
      : '';
  const cooldownRemainingSec =
    row.cooldown_until > now ? Math.max(1, Math.ceil((row.cooldown_until - now) / 1000)) : 0;

  const regionDataList = regions.map((r) => payload.regions[r]);
  const idleVolumeGb = sumNullable(regionDataList.map((d) => d?.idleGb));
  const idleVolumeCount = sumNullable(regionDataList.map((d) => d?.idleCount));
  const monthlyEgressGb = sumNullable(regionDataList.map((d) => d?.egress));

  const account = {
    ...dto,
    name: dto.alias,
    color: dto.colorIndex,
    homeRegion: home,
    regions,
    activeHuntCount,
    status: resolvedStatus,
    lastError: resolvedLastError,
    accountMayBeInvalid: hasHardAuthError ? true : dto.accountMayBeInvalid,
    permScore: perm && checked ? Math.round((100 * perm.ok) / checked) : null,
    remainingArmOcpu: rem.ocpu,
    remainingArmMemGb: rem.memory,
    remainingAmdMicro: rem.micro,
    remainingFreeDiskGb: rem.disk,
    idleVolumeGb,
    idleVolumeCount,
    monthlyEgressGb,
    monthlyEgressLimitGb: FREE_EGRESS_QUOTA_BYTES / GIB,
    creatableSummary: `ARM ${rem.ocpu ?? '—'} 核 / ${rem.memory ?? '—'} GB · AMD Micro ${rem.micro ?? '—'} 台 · 磁盘 ${rem.disk ?? '—'} GB`,
    quotaEstimated: !payload.quota?.every((item) => item.known),
    resourcesAt: row.synced_at ? new Date(row.synced_at).toISOString() : null,
    syncState: responseSyncState,
    syncWarning: responseSyncWarning,
    syncedAt: row.synced_at || null,
    quotaSyncedAt: row.quota_synced_at || null,
    cooldownUntil: row.cooldown_until || null,
    cooldownRemainingSec,
    rateLimited,
  };

  return {
    account,
    instances,
    cached: outcome.cached,
    cooldownRemainingSec,
    rateLimited,
    syncWarning: responseSyncWarning,
    syncedAt: row.synced_at || null,
  };
}

async function resolveAccountSummary(
  env: Env,
  box: CryptoBox,
  acc: AccountRow,
  rows: InstanceDTO[],
  activeHuntCount: number,
  snapRow: WorkspaceSnapshotRow | null,
  budget: SubrequestBudget,
  now: number,
  month: number,
  refreshRequested: boolean,
  targetAccountId: string,
) {
  const dto = rowToAccountDto(acc);
  const home = dto.homeRegion || dto.defaultRegion;
  const regions = [...new Set([home, ...(dto.subscribedRegions ?? []), ...rows.map((i) => i.region)])].filter(Boolean);
  const prevPayload = parsePersistedPayload(snapRow?.payload_json);
  const basePayload: PersistedAccountPayload = prevPayload ?? {
    v: 1,
    compartmentOcid: acc.compartment_ocid,
    homeRegion: home,
    month,
    regions: {},
    rateLimitStreak: 0,
    dirty: false,
    authError: '',
  };

  const makeCachedOutcome = (
    row: WorkspaceSnapshotRow,
    payload: PersistedAccountPayload,
    override?: { state?: WorkspaceSyncState; warning?: string; rateLimited?: boolean },
  ): AccountProbeOutcome => {
    const isRateLimited =
      override?.rateLimited ??
      (row.sync_state === 'cooldown' && row.cooldown_until > now) ??
      false;
    const derivedState: WorkspaceSyncState =
      override?.state ??
      (row.sync_state === 'fresh' ? 'cached' : row.sync_state);
    const derivedWarning =
      override?.warning !== undefined ? override.warning : row.sync_warning;
    return {
      row,
      payload,
      cached: true,
      rateLimited: Boolean(isRateLimited),
      responseSyncState: derivedState,
      responseSyncWarning: derivedWarning,
    };
  };

  const defaultRow: WorkspaceSnapshotRow = snapRow ?? {
    account_id: acc.id,
    payload_json: JSON.stringify(basePayload),
    synced_at: 0,
    quota_synced_at: 0,
    last_attempt_at: 0,
    cooldown_until: 0,
    sync_warning: '',
    sync_state: 'cached',
  };

  // 停用账号绝不探测 OCI
  if (!acc.enabled) {
    return buildAccountOutput(acc, rows, activeHuntCount, regions, home, makeCachedOutcome(defaultRow, basePayload), now);
  }

  // 指定单账号刷新时，其他账号严格只读 D1 快照（0 次 OCI 请求）
  const targetedOther = Boolean(targetAccountId && targetAccountId !== acc.id);
  if (targetedOther) {
    return buildAccountOutput(acc, rows, activeHuntCount, regions, home, makeCachedOutcome(defaultRow, basePayload), now);
  }

  const refreshThisAccount = refreshRequested && (!targetAccountId || targetAccountId === acc.id);
  const neverAttempted = !snapRow || (snapRow.synced_at === 0 && snapRow.last_attempt_at === 0);
  const needsDirtySync = Boolean(prevPayload?.dirty) && !prevPayload?.authError;
  const shouldProbe = refreshThisAccount || neverAttempted || needsDirtySync;

  // 默认请求且已有快照（或先前已记录探测结果且未标 dirty）：严格 D1 缓存优先，0 次远端 OCI 请求！
  if (!shouldProbe) {
    return buildAccountOutput(acc, rows, activeHuntCount, regions, home, makeCachedOutcome(defaultRow, basePayload), now);
  }

  // 1. 内存单飞复用（In-Flight Dedup）
  const inFlight = getInFlightMap(env.DB);
  const existingFlight = inFlight.get(acc.id);
  if (existingFlight) {
    const sharedOutcome = await existingFlight;
    return buildAccountOutput(acc, rows, activeHuntCount, regions, home, sharedOutcome, now);
  }

  // 2. D1 持久化跨实例冷却拦截
  if (snapRow && now < snapRow.cooldown_until) {
    const remainingSec = Math.max(1, Math.ceil((snapRow.cooldown_until - now) / 1000));
    const wasRateLimited = snapRow.sync_state === 'cooldown' || (prevPayload?.rateLimitStreak ?? 0) > 0;
    const cooldownWarning = refreshThisAccount
      ? wasRateLimited
        ? `OCI API 触发限流，冷却还剩 ${remainingSec}s，已展示缓存结果`
        : `操作过于频繁，距离上次同步冷却还剩 ${remainingSec}s，已展示缓存结果`
      : snapRow.sync_warning;
    return buildAccountOutput(
      acc,
      rows,
      activeHuntCount,
      regions,
      home,
      makeCachedOutcome(snapRow, basePayload, {
        state: 'cooldown',
        warning: cooldownWarning,
        rateLimited: wasRateLimited,
      }),
      now,
    );
  }

  // 3. 原子抢占 D1 冷却占位槽，防跨 Isolate 并发穿透
  const claimed = await claimWorkspaceProbeSlot(
    env.DB,
    acc.id,
    now,
    now + WORKSPACE_NORMAL_COOLDOWN_MS,
  );
  if (!claimed) {
    const latest = (await getWorkspaceSnapshot(env.DB, acc.id)) ?? defaultRow;
    const latestPayload = parsePersistedPayload(latest.payload_json) ?? basePayload;
    const remainingSec = Math.max(1, Math.ceil(Math.max(1000, latest.cooldown_until - now) / 1000));
    const wasRateLimited = latest.sync_state === 'cooldown' || (latestPayload.rateLimitStreak ?? 0) > 0;
    return buildAccountOutput(
      acc,
      rows,
      activeHuntCount,
      regions,
      home,
      makeCachedOutcome(latest, latestPayload, {
        state: 'cooldown',
        warning: `操作过于频繁，距离上次同步冷却还剩 ${remainingSec}s，已展示缓存结果`,
        rateLimited: wasRateLimited,
      }),
      now,
    );
  }

  // 4. 发起受控探测（进入单飞锁）
  const flight = probeAccountAndPersist(
    env,
    box,
    acc,
    rows,
    regions,
    home,
    snapRow,
    prevPayload,
    budget,
    now,
    month,
  ).finally(() => {
    if (inFlight.get(acc.id) === flight) {
      inFlight.delete(acc.id);
    }
  });
  inFlight.set(acc.id, flight);

  const outcome = await flight;
  return buildAccountOutput(acc, rows, activeHuntCount, regions, home, outcome, now);
}

export function registerWorkspaceRoutes(app: Hono<OpsAppEnv>) {
  app.get('/api/workspace/summary', requireAuth, async (c) => {
    await ensureSchema(c.env.DB);
    const refreshRaw = (c.req.query('refresh') ?? '').trim().toLowerCase();
    const refresh = refreshRaw === 'true' || refreshRaw === '1';
    const targetAccountId = (c.req.query('accountId') ?? '').trim();

    const [accountsRes, instancesRes, runningRes, snapshotsRes] = await c.env.DB.batch(
      WORKSPACE_SQL.map((sql) => c.env.DB.prepare(sql)),
    );
    const accountRows = accountsRes.results as AccountRow[];
    if (!accountRows.length) {
      return c.json({
        accounts: [],
        instances: [],
        meta: {
          cached: true,
          syncedAt: null,
          cooldownRemainingSec: 0,
          rateLimited: false,
          warnings: [],
          ...(targetAccountId ? { refreshedAccountId: targetAccountId } : {}),
        },
      });
    }

    const box = await resolveCryptoBox(c.env);
    const grouped = new Map<string, Array<InstanceRow & { note?: string }>>();
    for (const row of instancesRes.results as InstanceRow[]) {
      if (!grouped.has(row.account_id)) grouped.set(row.account_id, []);
      grouped.get(row.account_id)!.push(row);
    }
    const counts = new Map(
      (runningRes.results as { account_id: string; total: number }[]).map((row) => [
        row.account_id,
        row.total,
      ]),
    );
    const snapshotMap = new Map(
      (snapshotsRes.results as WorkspaceSnapshotRow[]).map((row) => [row.account_id, row]),
    );

    const now = runtimeNowMs();
    const date = new Date(now);
    const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const budget = new SubrequestBudget(40);

    const results = await Promise.all(
      accountRows.map((acc) => {
        const rows = (grouped.get(acc.id) ?? []).map((i) =>
          rowToInstanceDto(i, {
            note: i.note,
            accountAlias: acc.alias,
            accountCode: acc.code,
            accountColorIndex: acc.color_index,
          }),
        );
        return resolveAccountSummary(
          c.env,
          box,
          acc,
          rows,
          counts.get(acc.id) ?? 0,
          snapshotMap.get(acc.id) ?? null,
          budget,
          now,
          month,
          refresh,
          targetAccountId,
        );
      }),
    );

    const relevant = targetAccountId
      ? results.filter((r) => r.account.id === targetAccountId)
      : results.filter((r) => r.account.enabled);
    const syncedTimestamps = results.map((r) => r.syncedAt).filter((t): t is number => Boolean(t));
    const latestSyncedAt = syncedTimestamps.length ? Math.max(...syncedTimestamps) : null;
    const allCached = relevant.length > 0 ? relevant.every((r) => r.cached) : results.every((r) => r.cached);
    const cooldownRemainingSec = relevant.reduce((max, r) => Math.max(max, r.cooldownRemainingSec), 0);
    const rateLimited = relevant.some((r) => r.rateLimited);
    const warnings = [...new Set(results.map((r) => r.syncWarning).filter(Boolean))];

    return c.json({
      accounts: results.map((r) => r.account),
      instances: results.flatMap((r) => r.instances),
      meta: {
        cached: allCached,
        syncedAt: latestSyncedAt,
        cooldownRemainingSec,
        rateLimited,
        warnings,
        ...(targetAccountId ? { refreshedAccountId: targetAccountId } : {}),
      },
    });
  });
}
