import type { Hono } from 'hono';
import type { CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { requireAuth, resolveCryptoBox, type OpsAppEnv } from '../middleware';
import {
  FREE_EGRESS_QUOTA_BYTES, METRIC_VNIC_TO_NETWORK_BYTES, NAMESPACE_VCN, SubrequestBudget,
  isOciApiError, listBootVolumeAttachments, listBootVolumes, listSecurityLists, listSubnets,
  listVnicAttachments, listVolumeAttachments, listVolumes, summarizeMetrics,
  type OciClient, type OciSecurityList,
} from '../oci';
import { buildOciClientForAccount, rowToAccountDto, type AccountRow } from '../services/accountsvc';
import { rowToInstanceDto, type InstanceDTO, type InstanceRow } from '../services/instancesvc';
import { runtimeNowMs } from '../services/runtime';
import type { Env } from '../types/env';
import { fetchAccountQuotaItems } from './accounts';

const GIB = 1024 ** 3;
const TTL = 60_000;
const TIMEOUT = 3500;
const FREE = { ocpu: 2, memory: 12, micro: 2, block: 200 };

// 整个工作台只读一次 D1 快照，实例按账号索引读取，抢机计数由覆盖索引完成。
export const WORKSPACE_SQL = [
  'SELECT * FROM accounts WHERE rowid > 0 ORDER BY created_at',
  `SELECT i.*, n.note FROM instances i LEFT JOIN instance_notes n ON n.instance_id = i.id
   WHERE i.account_id > '' AND i.lifecycle_state != 'TERMINATED' ORDER BY i.time_created DESC, i.display_name`,
  "SELECT account_id, COUNT(*) AS total FROM hunt_tasks WHERE state = 'running' GROUP BY account_id",
];

function ports(list: OciSecurityList) {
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

// OCI 按区域批量查询，禁止逐实例、逐网卡或逐安全列表请求。
async function inventory(client: OciClient, acc: AccountRow, region: string, now: number, month: number) {
  const comp = acc.compartment_ocid || acc.tenancy_ocid;
  const errors = new Set<string>();
  function read<T>(label: string, op: Promise<T>) {
    return op.catch((err: unknown) => {
      if (isOciApiError(err) && err.status === 401) throw err;
      errors.add(`${label}读取失败`);
      return null;
    });
  }
  // 引导卷列表允许跨 AD，挂载关系必须指定 AD。相同 AD 只查一次。
  const boot = await read('引导卷', listBootVolumes(client, region, comp));
  const domains = new Set(boot?.filter(v => v.lifecycleState !== 'TERMINATED').map(v => v.availabilityDomain));
  const [block, bootAtt, blockAtt, subnets, lists, vnics, metrics] = await Promise.all([
    read('块存储卷', listVolumes(client, region, comp)),
    read('引导卷挂载', Promise.all([...domains].map(async ad => {
      if (!ad) throw new Error('引导卷缺少可用域');
      return listBootVolumeAttachments(client, region, comp, ad);
    })).then(parts => parts.flat())),
    read('块卷挂载', listVolumeAttachments(client, region, comp)),
    read('子网', listSubnets(client, region, comp)),
    read('安全列表', listSecurityLists(client, region, comp)),
    read('网卡', listVnicAttachments(client, region, comp)),
    read('月流量', summarizeMetrics(client, {
      compartmentId: comp, region, namespace: NAMESPACE_VCN,
      query: `${METRIC_VNIC_TO_NETWORK_BYTES}[1h].groupBy(resourceId).sum()`,
      startTime: new Date(month), endTime: new Date(now), resolution: '1h',
    })),
  ]);
  const volumes = boot && block && [...boot, ...block].filter(v => v.lifecycleState !== 'TERMINATED');
  const inUse = new Set([
    ...bootAtt?.filter(a => a.lifecycleState !== 'DETACHED').map(a => a.bootVolumeId) ?? [],
    ...blockAtt?.filter(a => a.lifecycleState !== 'DETACHED').map(a => a.volumeId) ?? [],
  ]);
  const idle = bootAtt && blockAtt && volumes?.filter(v => v.lifecycleState === 'AVAILABLE' && !inUse.has(v.id));
  const traffic = new Map<string, number>();
  for (const series of metrics ?? []) {
    const id = series.dimensions?.resourceId;
    if (!id || !series.aggregatedDatapoints.length) continue;
    const bytes = series.aggregatedDatapoints.reduce((sum, p) => sum + p.value, 0);
    traffic.set(id, (traffic.get(id) ?? 0) + bytes / GIB);
  }
  const byInstance = new Map<string, Set<string>>();
  const primary = new Map<string, { vnicId: string; subnetId: string }>();
  const members = new Map<string, Set<string>>();
  for (const a of vnics ?? []) {
    if (a.lifecycleState !== 'ATTACHED') continue;
    if (!primary.has(a.instanceId) || a.nicIndex === 0) primary.set(a.instanceId, a);
    if (a.subnetId) {
      if (!members.has(a.subnetId)) members.set(a.subnetId, new Set());
      members.get(a.subnetId)!.add(a.instanceId);
    }
    if (!byInstance.has(a.instanceId)) byInstance.set(a.instanceId, new Set());
    byInstance.get(a.instanceId)!.add(a.vnicId);
  }
  return {
    errors: [...errors],
    storage: volumes?.reduce((s, v) => s + v.sizeInGBs, 0) ?? null,
    idleGb: idle?.reduce((s, v) => s + v.sizeInGBs, 0) ?? null,
    idleCount: idle?.length ?? null,
    boots: new Map(boot?.map(v => [v.id, v])),
    attachments: new Map(bootAtt?.filter(a => a.lifecycleState === 'ATTACHED').map(a => [a.instanceId, a.bootVolumeId])),
    subnets: new Map(subnets?.map(s => [s.id, s.securityListIds ?? []])),
    lists: new Map(lists?.map(l => [l.id, { name: l.displayName, ports: ports(l) }])),
    traffic, primary, byInstance, members,
    egress: metrics ? [...traffic.values()].reduce((a, b) => a + b, 0) : null,
  };
}

type Inventory = Awaited<ReturnType<typeof inventory>>;
type Quota = Awaited<ReturnType<typeof fetchAccountQuotaItems>>;
type Snapshot = { data?: Inventory; quota?: Quota; error?: string; at: number };
const caches = new WeakMap<D1Database, Map<string, Snapshot>>();

export function invalidateWorkspace(db: D1Database) {
  caches.delete(db);
}

async function regionalSnapshot(
  env: Env, box: CryptoBox, acc: AccountRow, region: string, home: string,
  budget: SubrequestBudget, now: number, month: number, refresh: boolean,
): Promise<Snapshot> {
  if (!acc.enabled) return { at: 0 };
  const cache = caches.get(env.DB) ?? new Map<string, Snapshot>();
  caches.set(env.DB, cache);
  const key = JSON.stringify([acc.id, acc.updated_at, acc.compartment_ocid, region, home, month]);
  const cached = cache.get(key);
  if (!refresh && cached && now - cached.at < TTL) return cached;
  const fallback = (error: string): Snapshot => ({
    ...(cached && now - cached.at < 5 * TTL ? cached : { at: 0 }), error,
  });
  if (!budget.canSpend(8)) return fallback('已达本轮查询预算');
  let partial: Inventory | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const load = async () => {
      const client = await buildOciClientForAccount(env, box, acc, {
        subrequestBudget: budget, maxRetries: 0, timeoutMs: TIMEOUT - 200,
      });
      if (!budget.canSpend(8)) return fallback('已达本轮查询预算');
      const data = await inventory(client, acc, region, now, month);
      partial = data;
      const quota = region === home && budget.canSpend(8) ? await fetchAccountQuotaItems(client, acc, region) : undefined;
      const errors = [...data.errors];
      if (quota?.some(item => !item.known && item.error?.includes('401 AuthFailed'))) errors.push('配额查询认证失败（401）');
      return { data, quota, at: now, error: errors.join('、') };
    };
    const result = await Promise.race([
      load(),
      new Promise<Snapshot>(resolve => {
        timer = setTimeout(() => resolve(partial
          ? { data: partial, at: now, error: '配额查询超时' }
          : fallback('区域查询超时')), TIMEOUT);
      }),
    ]);
    if (result.data && !result.error) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(key, result);
    }
    return result;
  } catch (err) {
    return fallback(isOciApiError(err) ? `OCI 请求失败（${err.status || '网络超时'}）` : '无法读取账号资源，请检查凭据');
  } finally {
    clearTimeout(timer);
  }
}

function enrichInstances(instances: InstanceDTO[], regions: Map<string, Snapshot>) {
  const members = new Map<string, Set<string>>();
  const rows = instances.map(i => {
    const data = regions.get(i.region)?.data;
    const primary = data?.primary.get(i.id);
    const subnetId = i.subnetId || primary?.subnetId || '';
    const subnetKey = JSON.stringify([i.region, subnetId]);
    if (subnetId) {
      if (!members.has(subnetKey)) members.set(subnetKey, new Set(data?.members.get(subnetId)));
      members.get(subnetKey)!.add(i.id);
    }
    return { i, data, primary, subnetId, subnetKey };
  });
  return rows.map(({ i, data, primary, subnetId, subnetKey }) => {
    const ids = data?.subnets.get(subnetId);
    const list = ids?.[0] ? data?.lists.get(ids[0]) : undefined;
    const known = !!ids && ids.every(id => data?.lists.has(id));
    const openPorts = new Set(ids?.flatMap(id => data?.lists.get(id)?.ports ?? []));
    const bootVolumeId = data?.attachments.get(i.id) ?? i.bootVolumeId;
    const boot = data?.boots.get(bootVolumeId);
    const vnicId = i.vnicId || primary?.vnicId || '';
    const vnics = data?.byInstance.get(i.id) ?? (vnicId ? new Set([vnicId]) : new Set<string>());
    const metricsKnown = data?.egress !== null && data?.egress !== undefined;
    return {
      ...i, accountName: i.accountAlias, accountColor: i.accountColorIndex,
      memoryInGBs: i.memoryGb, createdAt: i.timeCreated, subnetId, vnicId,
      bootVolumeId, bootVolumeGb: boot?.sizeInGBs ?? i.bootVolumeGb,
      vpu: boot?.vpusPerGB ?? i.bootVolumeVpus, bootVolumeVpus: boot?.vpusPerGB ?? i.bootVolumeVpus,
      monthlyEgressGb: metricsKnown && vnics.size > 0
        ? [...vnics].reduce((sum, id) => sum + (data!.traffic.get(id) ?? 0), 0)
        : null,
      openPorts: [...openPorts], openPortsKnown: known,
      securityListId: ids?.[0] ?? null, securityListName: list?.name ?? null, securityListIds: ids ?? [],
      sharedSubnetInstanceCount: members.get(subnetKey)?.size ?? null,
    };
  });
}

function total(values: (number | null | undefined)[]) {
  return values.every(n => n != null) ? values.reduce((a, b) => a + b, 0) : null;
}

async function accountSummary(env: Env, box: CryptoBox, acc: AccountRow, rows: InstanceDTO[],
  activeHuntCount: number, budget: SubrequestBudget, now: number, month: number, refresh: boolean) {
  const dto = rowToAccountDto(acc);
  const home = dto.homeRegion || dto.defaultRegion;
  const regions = [...new Set([home, ...(dto.subscribedRegions ?? []), ...rows.map(i => i.region)])].filter(Boolean);
  const snapshots = await Promise.all(regions.map(region => regionalSnapshot(env, box, acc, region, home, budget, now, month, refresh)));
  const regional = new Map(regions.map((region, idx) => [region, snapshots[idx]]));
  const instances = enrichInstances(rows, regional);
  const homeRows = instances.filter(i => i.region === home);
  const arm = homeRows.filter(i => i.shape === 'VM.Standard.A1.Flex');
  const head = snapshots[0];
  const remaining = (key: keyof typeof FREE, used: number | null) => {
    const item = head.quota?.find(q => q.key === key && q.known);
    if (!item && used === null) return null;
    return Math.max(0, Math.min(FREE[key], item?.limit ?? Infinity) - Math.max(used ?? 0, item?.used ?? 0));
  };
  const available = homeRows.length > 0;
  const ocpu = remaining('ocpu', available ? arm.reduce((s, i) => s + i.ocpus, 0) : null);
  const memory = remaining('memory', available ? arm.reduce((s, i) => s + i.memoryGb, 0) : null);
  const micro = remaining('micro', available ? homeRows.filter(i => i.shape === 'VM.Standard.E2.1.Micro').length : null);
  const disk = remaining('block', head.data?.storage ?? null);
  const perm = dto.permissions;
  const checked = perm ? perm.ok + perm.unknown + perm.missing : 0;
  const errors = snapshots.flatMap((s, idx) => s.error ? [`${regions[idx]} ${s.error}`] : []);
  const account = {
    ...dto, name: dto.alias, color: dto.colorIndex, homeRegion: home, regions, activeHuntCount,
    status: errors.length ? 'error' : dto.status, lastError: errors.join('，') || (dto.status === 'error' ? dto.statusMessage : ''),
    permScore: perm && checked ? Math.round(100 * perm.ok / checked) : null,
    remainingArmOcpu: ocpu, remainingArmMemGb: memory, remainingAmdMicro: micro, remainingFreeDiskGb: disk,
    idleVolumeGb: total(snapshots.map(s => s.data?.idleGb)),
    idleVolumeCount: total(snapshots.map(s => s.data?.idleCount)),
    monthlyEgressGb: total(snapshots.map(s => s.data?.egress)), monthlyEgressLimitGb: FREE_EGRESS_QUOTA_BYTES / GIB,
    creatableSummary: `ARM ${ocpu ?? '—'} 核 / ${memory ?? '—'} GB · AMD Micro ${micro ?? '—'} 台 · 磁盘 ${disk ?? '—'} GB`,
    quotaEstimated: !head.quota?.every(item => item.known),
    resourcesAt: head.at ? new Date(head.at).toISOString() : null,
  };
  return { account, instances };
}

export function registerWorkspaceRoutes(app: Hono<OpsAppEnv>) {
  app.get('/api/workspace/summary', requireAuth, async c => {
    await ensureSchema(c.env.DB);
    const refreshRaw = (c.req.query('refresh') ?? '').trim().toLowerCase();
    const refresh = refreshRaw === 'true' || refreshRaw === '1';
    const [accounts, instances, running] = await c.env.DB.batch(WORKSPACE_SQL.map(sql => c.env.DB.prepare(sql)));
    if (!accounts.results.length) return c.json({ accounts: [], instances: [] });
    const box = await resolveCryptoBox(c.env);
    const grouped = new Map<string, Array<InstanceRow & { note?: string }>>();
    for (const row of instances.results as InstanceRow[]) {
      if (!grouped.has(row.account_id)) grouped.set(row.account_id, []);
      grouped.get(row.account_id)!.push(row);
    }
    const counts = new Map((running.results as {account_id: string; total: number}[]).map(row => [row.account_id, row.total]));
    const now = runtimeNowMs();
    const date = new Date(now);
    const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const budget = new SubrequestBudget(40);
    const results = await Promise.all((accounts.results as AccountRow[]).map(acc => {
      const rows = (grouped.get(acc.id) ?? []).map(i => rowToInstanceDto(i, {
        note: i.note, accountAlias: acc.alias, accountCode: acc.code, accountColorIndex: acc.color_index,
      }));
      return accountSummary(c.env, box, acc, rows, counts.get(acc.id) ?? 0, budget, now, month, refresh);
    }));
    return c.json({ accounts: results.map(r => r.account), instances: results.flatMap(r => r.instances) });
  });
}
