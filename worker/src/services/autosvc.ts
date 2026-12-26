import { newId, type CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { ApiHttpError } from '../middleware/errors';
import {
  PUBLIC_IP_RESERVED,
  SubrequestBudget,
  createPublicIp,
  deleteIpv6,
  deletePublicIp,
  getInstance,
  getPublicIp,
  isOciApiError,
  listIpv6s,
  listPrivateIps,
  listVnicAttachments,
  normalizeRegion,
  updateInstance,
  updatePublicIp,
} from '../oci';
import { invalidateWorkspace } from '../routes/workspace';
import type { Env } from '../types/env';
import { buildOciClientForAccount, getAccountRow } from './accountsvc';
import { getSavedCfClient } from './cfclient';
import {
  changeInstancePublicIp,
  getInstanceRow,
  isValidIpv4Address,
  isValidIpv6Address,
  upsertInstanceFromOci,
} from './instancesvc';
import {
  IPV6_ASSIGN_CONCURRENCY,
  IPV6_STEP_TIMEOUT_MS,
  Ipv6ProvisionError,
  assignInstanceIpv6,
  mergeIpv6Csv,
  selectPrimaryVnicAttachment,
} from './networksvc';
import { dispatchNotification, NOTIFY_EVENTS } from './notify';
import {
  getRuntimeFetch,
  getRuntimeIpv6PollDelayMs,
  getRuntimeOciCidrsUrl,
  runtimeNowSec,
} from './runtime';

export const MIN_AUTOMATION_INTERVAL_SEC = 60;
export const DEFAULT_AUTOMATION_INTERVAL_SEC = 60;
export const CIDR_CACHE_TTL_SEC = 6 * 3600;
export const RESERVED_PHASE_AWAIT_CREATE = 'await_create';

export type AutomationTaskKind = 'ip_rotate' | 'resize';
export type AutomationTaskState = 'running' | 'paused' | 'succeeded' | 'failed';

export interface IpRotateSpec {
  ipVersion: 'ipv4' | 'ipv6' | 'reserved';
  cidrList: string[];
  vnicId?: string;
  privateIpId?: string;
  reservedIpId?: string;
  dnsRecord?: string;
  dnsZoneId?: string;
  dnsProxied?: boolean;
  dnsTtl?: number;
  maxAttempts?: number;
  reservedPhase?: string;
  consecutive429Count?: number;
}

export interface ResizeSpec {
  targetShape?: string;
  targetOcpus: number;
  targetMemoryGb: number;
  baselineOcpuUtilization?: string;
  targetCount?: number;
  completedCount?: number;
  consecutive429Count?: number;
}

export interface AutomationTaskRow {
  id: string;
  kind: AutomationTaskKind;
  account_id: string;
  region: string;
  instance_id: string;
  instance_name: string;
  state: AutomationTaskState;
  spec_json: string;
  interval_sec: number;
  attempts: number;
  last_ip: string;
  last_message: string;
  last_error: string;
  next_run_at: number;
  locked_until: number;
  created_at: number;
  updated_at: number;
}

export interface AutomationTaskDTO {
  id: string;
  kind: AutomationTaskKind;
  accountId: string;
  region: string;
  instanceId: string;
  instanceName: string;
  state: AutomationTaskState;
  intervalSec: number;
  spec: IpRotateSpec | ResizeSpec | Record<string, unknown>;
  attempts: number;
  lastIp: string;
  lastMessage: string;
  lastError: string;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/* ---------- Pure TS IPv4 & IPv6 CIDR Parsing & Matching ---------- */

function ipv4ToBigInt(ip: string): bigint | null {
  if (!isValidIpv4Address(ip)) return null;
  const parts = ip.split('.').map(Number);
  return (
    (BigInt(parts[0]!) << 24n) |
    (BigInt(parts[1]!) << 16n) |
    (BigInt(parts[2]!) << 8n) |
    BigInt(parts[3]!)
  );
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!isValidIpv6Address(ip)) return null;
  const halves = ip.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  let out = 0n;
  for (const g of full) {
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

export interface ParsedCidr {
  isV6: boolean;
  network: bigint;
  mask: bigint;
  prefixLen: number;
  canonical: string;
}

export function parseCidr(raw: string): ParsedCidr | null {
  const s = raw.trim();
  const slash = s.indexOf('/');
  if (slash <= 0) return null;
  const ipStr = s.slice(0, slash);
  const lenStr = s.slice(slash + 1);
  if (!/^(?:0|[1-9]\d*)$/.test(lenStr)) return null;
  const prefixLen = Number(lenStr);

  if (ipStr.includes(':')) {
    if (prefixLen < 0 || prefixLen > 128) return null;
    const val = ipv6ToBigInt(ipStr);
    if (val === null) return null;
    const shift = BigInt(128 - prefixLen);
    const mask = prefixLen === 0 ? 0n : (((1n << BigInt(prefixLen)) - 1n) << shift);
    return { isV6: true, network: val & mask, mask, prefixLen, canonical: `${ipStr.toLowerCase()}/${prefixLen}` };
  }

  if (prefixLen < 0 || prefixLen > 32) return null;
  const val = ipv4ToBigInt(ipStr);
  if (val === null) return null;
  const shift = BigInt(32 - prefixLen);
  const mask = prefixLen === 0 ? 0n : (((1n << BigInt(prefixLen)) - 1n) << shift);
  const net = val & mask;
  const canonical = `${Number((net >> 24n) & 255n)}.${Number((net >> 16n) & 255n)}.${Number((net >> 8n) & 255n)}.${Number(net & 255n)}/${prefixLen}`;
  return { isV6: false, network: net, mask, prefixLen, canonical };
}

export function validateCidrs(cidrs: string[], wantV6: boolean): { parsed: ParsedCidr[]; normalized: string[] } {
  const parsed: ParsedCidr[] = [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of cidrs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const p = parseCidr(trimmed);
    if (!p) {
      throw new ApiHttpError(422, 'invalid_spec', `非法 CIDR 网段 "${trimmed}"`);
    }
    if (wantV6 && !p.isV6) {
      throw new ApiHttpError(422, 'invalid_spec', `IPv6 模式仅支持 IPv6 CIDR，非法项 "${trimmed}"`);
    }
    if (!wantV6 && p.isV6) {
      throw new ApiHttpError(422, 'invalid_spec', `IPv4/预留 IP 模式仅支持 IPv4 CIDR，非法项 "${trimmed}"`);
    }
    if (!seen.has(p.canonical)) {
      seen.add(p.canonical);
      parsed.push(p);
      normalized.push(p.canonical);
    }
  }
  return { parsed, normalized };
}

export function matchesAnyCidr(ipStr: string, cidrs: string[]): boolean {
  if (!cidrs || cidrs.length === 0) return true;
  const clean = ipStr.trim();
  const isV6 = clean.includes(':');
  const addr = isV6 ? ipv6ToBigInt(clean) : ipv4ToBigInt(clean);
  if (addr === null) return false;
  for (const raw of cidrs) {
    const p = parseCidr(raw);
    if (!p || p.isV6 !== isV6) continue;
    if ((addr & p.mask) === p.network) return true;
  }
  return false;
}

/* ---------- OCI Public CIDR Cache (D1 oci_cidr_cache, 6h TTL) ---------- */

export async function getRegionOciCidrs(
  db: D1Database,
  rawRegion: string,
  fetchImpl = getRuntimeFetch(),
): Promise<{ region: string; cidrs: string[]; fetchedAt: string; stale?: boolean }> {
  await ensureSchema(db);
  const region = normalizeRegion(rawRegion);
  if (!region) {
    throw new ApiHttpError(422, 'invalid_region', `非法区域名 "${rawRegion}"`);
  }

  const now = runtimeNowSec();
  const cachedRows = await db
    .prepare('SELECT cidr, updated_at FROM oci_cidr_cache WHERE region = ? ORDER BY cidr ASC')
    .bind(region)
    .all<{ cidr: string; updated_at: number }>();

  const hasCache = cachedRows.results.length > 0;
  const maxUpdatedAt = cachedRows.results.reduce((acc, r) => Math.max(acc, r.updated_at), 0);
  if (hasCache && now - maxUpdatedAt < CIDR_CACHE_TTL_SEC) {
    return {
      region,
      cidrs: cachedRows.results.map((r) => r.cidr),
      fetchedAt: new Date(maxUpdatedAt * 1000).toISOString(),
    };
  }

  try {
    const resp = await fetchImpl(getRuntimeOciCidrsUrl(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = (await resp.json()) as {
      regions?: Array<{
        region: string;
        cidrs?: Array<{ cidr: string; tags?: string[] }>;
      }>;
    };

    const stmts: D1PreparedStatement[] = [];
    const targetCidrs: string[] = [];
    for (const r of data.regions ?? []) {
      const norm = normalizeRegion(r.region);
      if (!norm) continue;
      // 仅刷新当前请求区域以控制 D1 写入行数在 Workers 限制内
      if (norm !== region) continue;
      stmts.push(db.prepare('DELETE FROM oci_cidr_cache WHERE region = ?').bind(norm));
      const seen = new Set<string>();
      for (const item of r.cidrs ?? []) {
        const cidr = (item.cidr ?? '').trim();
        if (!cidr || seen.has(cidr)) continue;
        seen.add(cidr);
        targetCidrs.push(cidr);
        stmts.push(
          db
            .prepare(
              'INSERT OR REPLACE INTO oci_cidr_cache (region, cidr, tags, updated_at) VALUES (?, ?, ?, ?)',
            )
            .bind(norm, cidr, JSON.stringify(item.tags ?? []), now),
        );
      }
    }
    if (stmts.length > 0) {
      await db.batch(stmts);
    }
    targetCidrs.sort();
    return {
      region,
      cidrs: targetCidrs,
      fetchedAt: new Date(now * 1000).toISOString(),
    };
  } catch (err) {
    if (hasCache) {
      return {
        region,
        cidrs: cachedRows.results.map((r) => r.cidr),
        fetchedAt: new Date(maxUpdatedAt * 1000).toISOString(),
        stale: true,
      };
    }
    throw new ApiHttpError(
      502,
      'cidr_fetch_failed',
      `拉取 OCI 公网 CIDR 段库失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/* ---------- Spec Normalization & Interval Guard ---------- */

export function validateAutomationInterval(intervalSec: number | undefined, allowDefault: boolean): number {
  if ((intervalSec === undefined || intervalSec === 0) && allowDefault) {
    return DEFAULT_AUTOMATION_INTERVAL_SEC;
  }
  if (!Number.isInteger(intervalSec) || intervalSec! < MIN_AUTOMATION_INTERVAL_SEC || intervalSec! > 86400) {
    throw new ApiHttpError(
      422,
      'invalid_interval',
      `执行间隔必须在 ${MIN_AUTOMATION_INTERVAL_SEC}–86400 秒之间（Workers 最小间隔 60 秒）`,
    );
  }
  return intervalSec!;
}

export function normalizeAutomationSpec(
  kind: string,
  instanceId: string,
  raw: Record<string, unknown> | undefined,
): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiHttpError(422, 'invalid_spec', '自动化任务必须提供合法的 spec 配置对象');
  }
  const input = raw;
  if (kind === 'ip_rotate') {
    if (typeof input.ipVersion !== 'string' || !input.ipVersion.trim()) {
      throw new ApiHttpError(
        422,
        'invalid_spec',
        'ip_rotate 任务的 spec 必须显式指定 ipVersion（ipv4 / ipv6 / reserved）',
      );
    }
    const ipVersion = input.ipVersion.trim().toLowerCase() as IpRotateSpec['ipVersion'];
    if (ipVersion !== 'ipv4' && ipVersion !== 'ipv6' && ipVersion !== 'reserved') {
      throw new ApiHttpError(422, 'invalid_spec', `不支持的 ipVersion "${ipVersion}"（仅支持 ipv4 / ipv6 / reserved）`);
    }
    const reservedIpId = typeof input.reservedIpId === 'string' ? input.reservedIpId.trim() : '';
    if (!instanceId.trim() && !(ipVersion === 'reserved' && reservedIpId)) {
      throw new ApiHttpError(422, 'invalid_spec', 'ip_rotate 任务必须指定 instanceId');
    }
    const rawCidrs = Array.isArray(input.cidrList) ? input.cidrList.map(String) : [];
    const { normalized } = validateCidrs(rawCidrs, ipVersion === 'ipv6');
    const maxAttempts = Number(input.maxAttempts ?? 0);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 0 || maxAttempts > 10000) {
      throw new ApiHttpError(422, 'invalid_spec', 'maxAttempts 必须在 0–10000 之间');
    }
    const dnsRecord = typeof input.dnsRecord === 'string' ? input.dnsRecord.trim().replace(/\.+$/, '') : '';
    const spec: IpRotateSpec = {
      ipVersion,
      cidrList: normalized,
      ...(typeof input.vnicId === 'string' && input.vnicId.trim() ? { vnicId: input.vnicId.trim() } : {}),
      ...(typeof input.privateIpId === 'string' && input.privateIpId.trim() ? { privateIpId: input.privateIpId.trim() } : {}),
      ...(ipVersion === 'reserved' && reservedIpId ? { reservedIpId } : {}),
      ...(dnsRecord
        ? {
            dnsRecord,
            ...(typeof input.dnsZoneId === 'string' && input.dnsZoneId.trim() ? { dnsZoneId: input.dnsZoneId.trim() } : {}),
            ...(typeof input.dnsProxied === 'boolean' ? { dnsProxied: input.dnsProxied } : {}),
            ...(typeof input.dnsTtl === 'number' && input.dnsTtl > 0 ? { dnsTtl: Math.trunc(input.dnsTtl) } : {}),
          }
        : {}),
      ...(maxAttempts > 0 ? { maxAttempts } : {}),
      ...(ipVersion === 'reserved' && typeof input.reservedPhase === 'string' && input.reservedPhase
        ? { reservedPhase: input.reservedPhase }
        : {}),
      ...(typeof input.consecutive429Count === 'number' && input.consecutive429Count > 0
        ? { consecutive429Count: Math.trunc(input.consecutive429Count) }
        : {}),
    };
    return JSON.stringify(spec);
  }

  if (kind === 'resize') {
    if (!instanceId.trim()) {
      throw new ApiHttpError(422, 'invalid_spec', 'resize 任务必须指定 instanceId');
    }
    const targetShape = typeof input.targetShape === 'string' ? input.targetShape.trim() : '';
    const targetOcpus = Number(input.targetOcpus ?? 0);
    const targetMemoryGb = Number(input.targetMemoryGb ?? 0);
    if (!targetShape && (targetOcpus <= 0 || targetMemoryGb <= 0)) {
      throw new ApiHttpError(422, 'invalid_spec', 'resize 任务必须提供合法的 targetOcpus 与 targetMemoryGb（或 targetShape）');
    }
    if (targetOcpus < 0 || targetMemoryGb < 0) {
      throw new ApiHttpError(422, 'invalid_spec', 'targetOcpus 与 targetMemoryGb 不能为负数');
    }
    const targetCount = Number(input.targetCount ?? 1);
    if (!Number.isInteger(targetCount) || targetCount < 0 || targetCount > 10) {
      throw new ApiHttpError(422, 'invalid_spec', 'targetCount 必须在 0–10 之间');
    }
    const spec: ResizeSpec = {
      ...(targetShape ? { targetShape } : {}),
      targetOcpus,
      targetMemoryGb,
      ...(typeof input.baselineOcpuUtilization === 'string' && input.baselineOcpuUtilization.trim()
        ? { baselineOcpuUtilization: input.baselineOcpuUtilization.trim() }
        : {}),
      targetCount: targetCount || 1,
      completedCount: Math.max(0, Math.trunc(Number(input.completedCount ?? 0))),
      ...(typeof input.consecutive429Count === 'number' && input.consecutive429Count > 0
        ? { consecutive429Count: Math.trunc(input.consecutive429Count) }
        : {}),
    };
    return JSON.stringify(spec);
  }

  throw new ApiHttpError(422, 'invalid_kind', `不支持的任务类型 "${kind}"`);
}

export function backoff429Seconds(consecutiveCount: number): number {
  const n = Math.max(0, consecutiveCount);
  let sec = 120;
  for (let i = 0; i < n && sec < 300; i++) {
    sec *= 2;
  }
  return Math.min(sec, 300);
}

export function rowToAutomationDto(row: AutomationTaskRow): AutomationTaskDTO {
  let spec: Record<string, unknown> = {};
  try {
    spec = JSON.parse(row.spec_json) as Record<string, unknown>;
  } catch {
    spec = {};
  }
  return {
    id: row.id,
    kind: row.kind,
    accountId: row.account_id,
    region: row.region,
    instanceId: row.instance_id,
    instanceName: row.instance_name,
    state: row.state,
    intervalSec: row.interval_sec,
    spec,
    attempts: row.attempts,
    lastIp: row.last_ip,
    lastMessage: row.last_message,
    lastError: row.last_error,
    nextRunAt: row.next_run_at > 0 ? new Date(row.next_run_at * 1000).toISOString() : null,
    createdAt: new Date(row.created_at * 1000).toISOString(),
    updatedAt: new Date(row.updated_at * 1000).toISOString(),
  };
}

export async function listAutomationTasks(
  db: D1Database,
  filter: { kind?: string; accountId?: string; state?: string } = {},
): Promise<AutomationTaskRow[]> {
  await ensureSchema(db);
  const clauses = ['created_at >= 0'];
  const params: unknown[] = [];
  if (filter.kind) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  if (filter.accountId) {
    clauses.push('account_id = ?');
    params.push(filter.accountId);
  }
  if (filter.state) {
    clauses.push('state = ?');
    params.push(filter.state);
  }
  const res = await db
    .prepare(`SELECT * FROM automation_tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
    .bind(...params)
    .all<AutomationTaskRow>();
  return res.results;
}

export async function getAutomationTaskRow(db: D1Database, id: string): Promise<AutomationTaskRow | null> {
  await ensureSchema(db);
  return db.prepare('SELECT * FROM automation_tasks WHERE id = ?').bind(id).first<AutomationTaskRow>();
}

/**
 * 原子 CAS 抢占单条自动化任务的执行租约锁，防止面板双击、API/MCP 与 Cron 并发重入。
 */
export async function claimAutomationTaskForRun(
  db: D1Database,
  id: string,
  lockDurationSec = 90,
): Promise<AutomationTaskRow> {
  await ensureSchema(db);
  const now = runtimeNowSec();
  const claimed = await db
    .prepare(
      `UPDATE automation_tasks
       SET locked_until = ?, updated_at = ?
       WHERE id = ? AND locked_until <= ? AND state IN ('running', 'paused')
       RETURNING *`,
    )
    .bind(now + lockDurationSec, now, id, now)
    .first<AutomationTaskRow>();
  if (claimed) return claimed;

  const existing = await getAutomationTaskRow(db, id);
  if (!existing) throw new ApiHttpError(404, 'not_found', '自动化任务不存在');
  if (existing.locked_until > now) {
    throw new ApiHttpError(409, 'task_locked', '该任务正在执行中，请稍后再试');
  }
  throw new ApiHttpError(409, 'invalid_state', '已结束的自动化任务不可再次执行');
}

export async function createAutomationTask(
  db: D1Database,
  input: {
    kind: AutomationTaskKind;
    accountId: string;
    region: string;
    instanceId: string;
    instanceName: string;
    state: 'running' | 'paused';
    specJson: string;
    intervalSec: number;
  },
): Promise<AutomationTaskRow> {
  await ensureSchema(db);
  const id = newId();
  const now = runtimeNowSec();
  await db
    .prepare(
      `INSERT INTO automation_tasks (
        id, kind, account_id, region, instance_id, instance_name, state, spec_json,
        interval_sec, attempts, last_ip, last_message, last_error, next_run_at, locked_until, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', '', '', ?, 0, ?, ?)`,
    )
    .bind(
      id,
      input.kind,
      input.accountId,
      input.region,
      input.instanceId,
      input.instanceName,
      input.state,
      input.specJson,
      input.intervalSec,
      input.state === 'running' ? now : 0,
      now,
      now,
    )
    .run();
  return (await getAutomationTaskRow(db, id))!;
}

/* ---------- Execution Engine (Single Tick for Cron & RunNow) ---------- */

const TRANSITIONAL_STATES = new Set([
  'PROVISIONING',
  'STARTING',
  'STOPPING',
  'TERMINATING',
  'CREATING_IMAGE',
  'MOVING',
]);

export async function runAutomationTaskOnce(
  env: Env,
  box: CryptoBox,
  task: AutomationTaskRow,
  budget?: SubrequestBudget,
  signal?: AbortSignal,
): Promise<AutomationTaskRow> {
  const now = runtimeNowSec();
  const acc = await getAccountRow(env.DB, task.account_id);
  if (!acc) {
    await env.DB.prepare(
      `UPDATE automation_tasks SET state = 'failed', last_error = '关联账号不存在', locked_until = 0, updated_at = ?
       WHERE id = ? AND locked_until = ?`,
    )
      .bind(now, task.id, task.locked_until)
      .run();
    return (await getAutomationTaskRow(env.DB, task.id))!;
  }

  const client = await buildOciClientForAccount(env, box, acc, {
    subrequestBudget: budget,
    maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
    maxRetries: 0,
    ...(signal ? { signal } : {}),
  });
  const compartmentId = acc.compartment_ocid || acc.tenancy_ocid;

  if (task.kind === 'ip_rotate') {
    return executeIpRotateTick(env, box, task, client, compartmentId, now, budget, signal);
  }
  return executeResizeTick(env, box, task, client, acc.id, now, budget);
}

async function executeIpRotateTick(
  env: Env,
  box: CryptoBox,
  task: AutomationTaskRow,
  client: Awaited<ReturnType<typeof buildOciClientForAccount>>,
  compartmentId: string,
  now: number,
  budget?: SubrequestBudget,
  signal?: AbortSignal,
): Promise<AutomationTaskRow> {
  const spec = JSON.parse(task.spec_json) as IpRotateSpec;
  let attempts = task.attempts;
  let lastIp = task.last_ip;
  let lastMessage = '';
  let lastError = '';
  let nextState: AutomationTaskState = 'running';
  let nextRunAt = now + Math.max(task.interval_sec, MIN_AUTOMATION_INTERVAL_SEC);
  let ipChanged = false;
  let ipv6Sync: {
    isPrimaryVnic: boolean;
    vnicId: string;
    subnetId: string;
    existingAddresses: string[];
    deletedAddress?: string;
    instRow: Awaited<ReturnType<typeof getInstanceRow>>;
  } | null = null;

  try {
    let obtainedIp = '';

    if (spec.ipVersion === 'ipv4') {
      attempts++;
      const res = await changeInstancePublicIp(client, task.region, compartmentId, task.instance_id, {
        vnicId: spec.vnicId,
        privateIpId: spec.privateIpId,
        allowReserved: false,
      });
      obtainedIp = res.newIp;
      lastIp = obtainedIp;
      lastMessage = `已分配新 IPv4：${obtainedIp}`;
    } else if (spec.ipVersion === 'ipv6') {
      attempts++;
      const instRow = task.instance_id ? await getInstanceRow(env.DB, task.instance_id) : null;
      const instComp = instRow?.compartment_id || compartmentId;
      let vnicId = spec.vnicId || '';
      if (!vnicId) {
        const atts = await listVnicAttachments(client, task.region, instComp, task.instance_id);
        const primary = selectPrimaryVnicAttachment(atts);
        if (!primary?.vnicId) throw new Error('未找到实例已挂载网卡');
        vnicId = primary.vnicId;
      }
      const existingV6 = await listIpv6s(client, task.region, vnicId).catch(() => []);
      const assigned = await assignInstanceIpv6({
        client,
        region: task.region,
        instanceId: task.instance_id,
        compartmentId: instComp,
        vnicId,
        budget,
        pollDelayMs: getRuntimeIpv6PollDelayMs(),
        timeoutMs: IPV6_STEP_TIMEOUT_MS,
        signal,
      });
      obtainedIp = assigned.address;
      lastIp = obtainedIp;
      let deletedAddress: string | undefined;
      if (existingV6.length > 0 && !signal?.aborted && (!budget || budget.canSpend(1))) {
        const deleted = await deleteIpv6(client, task.region, existingV6[0]!.id)
          .then(() => true)
          .catch(() => false);
        if (deleted) {
          deletedAddress = existingV6[0]!.ipAddress;
        }
      }
      ipv6Sync = {
        isPrimaryVnic: assigned.isPrimaryVnic,
        vnicId: assigned.vnicId,
        subnetId: assigned.subnetId,
        existingAddresses: [
          ...existingV6.map((x) => x.ipAddress),
          ...assigned.existingIpv6Addresses,
        ],
        deletedAddress,
        instRow,
      };
      lastMessage = `已分配新 IPv6：${obtainedIp}`;
    } else if (spec.ipVersion === 'reserved') {
      // 预留 IP 两阶段：阶段 1 解绑并删除旧预留 IP，60 秒后阶段 2 创建并绑定新预留 IP
      if (spec.reservedPhase !== RESERVED_PHASE_AWAIT_CREATE) {
        if (spec.reservedIpId) {
          const cur = await getPublicIp(client, task.region, spec.reservedIpId).catch(() => null);
          if (cur) {
            if (cur.privateIpId) {
              await updatePublicIp(client, task.region, cur.id, { privateIpId: '' });
            }
            await deletePublicIp(client, task.region, cur.id);
          }
          spec.reservedIpId = '';
        }
        spec.reservedPhase = RESERVED_PHASE_AWAIT_CREATE;
        spec.consecutive429Count = 0;
        lastMessage = '预留 IP 第一阶段：旧 IP 已释放，60 秒后自动申请新预留 IP';
        nextRunAt = now + 60;
        await env.DB.prepare(
          `UPDATE automation_tasks
           SET spec_json = ?, last_message = ?, last_error = '', next_run_at = ?, locked_until = 0, updated_at = ?
           WHERE id = ? AND locked_until = ?`,
        )
          .bind(JSON.stringify(spec), lastMessage, nextRunAt, now, task.id, task.locked_until)
          .run();
        return (await getAutomationTaskRow(env.DB, task.id))!;
      }

      // 阶段 2：创建新预留 IP 并绑定到实例主私网 IP（若有 instanceId）
      attempts++;
      let privateIpId = spec.privateIpId || '';
      if (!privateIpId && task.instance_id) {
        let vnicId = spec.vnicId || '';
        if (!vnicId) {
          const atts = await listVnicAttachments(client, task.region, compartmentId, task.instance_id);
          vnicId = selectPrimaryVnicAttachment(atts)?.vnicId ?? '';
        }
        if (vnicId) {
          const pips = await listPrivateIps(client, task.region, vnicId);
          privateIpId = (pips.find((p) => p.isPrimary) ?? pips[0])?.id ?? '';
        }
      }
      const created = await createPublicIp(client, task.region, {
        compartmentId,
        lifetime: PUBLIC_IP_RESERVED,
        ...(privateIpId ? { privateIpId } : {}),
        displayName: `auto-rot-${task.id.slice(0, 8)}`,
      });
      spec.reservedIpId = created.id;
      spec.reservedPhase = '';
      obtainedIp = created.ipAddress;
      lastIp = obtainedIp;
      lastMessage = `预留 IP 第二阶段：已分配并绑定 ${obtainedIp}`;
    } else {
      throw new Error(`任务 spec 缺少合法的 ipVersion（实际 "${String(spec.ipVersion ?? '')}"）`);
    }

    if (!obtainedIp || !obtainedIp.trim()) {
      throw new Error('未获取到有效的新公网 IP，拒绝判定命中');
    }

    ipChanged = true;
    spec.consecutive429Count = 0;

    // 同步本地实例表 IP 缓存（IPv6 按主/辅网卡分流并与未删剩余地址按 128-bit 语义去重合并）
    if (task.instance_id && obtainedIp) {
      if (spec.ipVersion === 'ipv6') {
        if (ipv6Sync && !ipv6Sync.isPrimaryVnic) {
          const nextSecondary = mergeIpv6Csv(
            ipv6Sync.instRow?.secondary_ipv6 ?? '',
            ipv6Sync.existingAddresses,
            obtainedIp,
            ipv6Sync.deletedAddress,
          );
          await env.DB.prepare('UPDATE instances SET secondary_ipv6 = ?, synced_at = ? WHERE id = ?')
            .bind(nextSecondary, now, task.instance_id)
            .run();
        } else {
          const nextIpv6 = mergeIpv6Csv(
            ipv6Sync?.instRow?.ipv6 ?? '',
            ipv6Sync?.existingAddresses ?? [],
            obtainedIp,
            ipv6Sync?.deletedAddress,
          );
          if (ipv6Sync) {
            await env.DB.prepare(
              'UPDATE instances SET ipv6 = ?, vnic_id = ?, subnet_id = ?, synced_at = ? WHERE id = ?',
            )
              .bind(nextIpv6, ipv6Sync.vnicId, ipv6Sync.subnetId, now, task.instance_id)
              .run();
          } else {
            await env.DB.prepare('UPDATE instances SET ipv6 = ?, synced_at = ? WHERE id = ?')
              .bind(nextIpv6, now, task.instance_id)
              .run();
          }
        }
      } else {
        await env.DB.prepare('UPDATE instances SET public_ip = ?, synced_at = ? WHERE id = ?')
          .bind(obtainedIp, now, task.instance_id)
          .run();
      }
    }

    // 检查是否命中目标 CIDR
    if (matchesAnyCidr(obtainedIp, spec.cidrList)) {
      nextState = 'succeeded';
      nextRunAt = 0;
      lastMessage = `命中目标 CIDR，新 IP：${obtainedIp}`;

      // 若配置了 Cloudflare DNS 联动则同步更新记录（受 Cron 子请求预算记账保护）
      if (spec.dnsRecord) {
        if (budget && !budget.canSpend(2)) {
          lastMessage += '；本轮子请求预算不足，跳过 CF DNS 自动同步';
        } else {
          try {
            const { client: cfClient } = await getSavedCfClient(env.DB, box, { budget });
            const syncRes = await cfClient.syncDnsRecord({
              recordName: spec.dnsRecord,
              ip: obtainedIp,
              ipVersion: spec.ipVersion === 'ipv6' ? 'ipv6' : 'ipv4',
              zoneId: spec.dnsZoneId,
              proxied: spec.dnsProxied,
              ttl: spec.dnsTtl,
            });
            lastMessage += `；已同步 CF DNS ${syncRes.record.name} -> ${obtainedIp}`;
          } catch (cfErr) {
            lastMessage += `；CF DNS 同步失败：${cfErr instanceof Error ? cfErr.message : String(cfErr)}`;
          }
        }
      }
    } else if (spec.maxAttempts && spec.maxAttempts > 0 && attempts >= spec.maxAttempts) {
      nextState = 'failed';
      nextRunAt = 0;
      lastError = `已达最大尝试次数上限 (${spec.maxAttempts})，仍未命中目标 CIDR（最后 IP：${obtainedIp}）`;
    } else {
      lastMessage += '（未命中目标 CIDR，继续等待下轮）';
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    const isThrottled =
      (isOciApiError(err) && err.errorClass === 'Throttled') ||
      (err instanceof Ipv6ProvisionError &&
        (err.ociStatus === 429 ||
          err.status === 429 ||
          (err.ociCode ?? '').toLowerCase() === 'toomanyrequests'));
    if (isThrottled) {
      const cnt = spec.consecutive429Count ?? 0;
      const delay = backoff429Seconds(cnt);
      spec.consecutive429Count = cnt + 1;
      nextRunAt = now + delay;
      lastMessage = `触发 OCI 429 限流，退避 ${delay} 秒后重试`;
    }
  }

  const upd = await env.DB.prepare(
    `UPDATE automation_tasks
     SET state = ?, spec_json = ?, attempts = ?, last_ip = ?, last_message = ?, last_error = ?,
         next_run_at = ?, locked_until = 0, updated_at = ?
     WHERE id = ? AND locked_until = ?`,
  )
    .bind(
      nextState,
      JSON.stringify(spec),
      attempts,
      lastIp,
      lastMessage,
      lastError,
      nextRunAt,
      now,
      task.id,
      task.locked_until,
    )
    .run();

  if (Number(upd.meta.changes ?? 0) === 1) {
    if (ipChanged) {
      await invalidateWorkspace(env.DB, task.account_id);
    }
    if (nextState === 'succeeded' || nextState === 'failed') {
      const ok = nextState === 'succeeded';
      await dispatchNotification(
        env.DB,
        {
          event: ok ? NOTIFY_EVENTS.rotateSucceeded : NOTIFY_EVENTS.rotateFailed,
          title: '换 IP' + (ok ? '成功' : '失败') + ' · ' + (task.instance_name || task.instance_id),
          body: ok ? lastMessage : '任务已停止，请在控制台查看详情。',
        },
        { env, box, budget },
      );
    }
  }
  return (await getAutomationTaskRow(env.DB, task.id))!;
}

async function executeResizeTick(
  env: Env,
  box: CryptoBox,
  task: AutomationTaskRow,
  client: Awaited<ReturnType<typeof buildOciClientForAccount>>,
  accountId: string,
  now: number,
  budget?: SubrequestBudget,
): Promise<AutomationTaskRow> {
  const spec = JSON.parse(task.spec_json) as ResizeSpec;
  let attempts = task.attempts;
  let nextState: AutomationTaskState = 'running';
  let lastMessage = '';
  let lastError = '';
  let nextRunAt = now + Math.max(task.interval_sec, MIN_AUTOMATION_INTERVAL_SEC);
  let resized = false;

  try {
    const live = await getInstance(client, task.region, task.instance_id);
    // 实例处于过渡态时延后重试，不计入失败次数
    if (TRANSITIONAL_STATES.has(live.lifecycleState.toUpperCase())) {
      lastMessage = `实例处于过渡态 ${live.lifecycleState}，延后至下一轮重试`;
      await env.DB.prepare(
        `UPDATE automation_tasks SET last_message = ?, last_error = '', next_run_at = ?, locked_until = 0, updated_at = ?
         WHERE id = ? AND locked_until = ?`,
      )
        .bind(lastMessage, nextRunAt, now, task.id, task.locked_until)
        .run();
      return (await getAutomationTaskRow(env.DB, task.id))!;
    }

    attempts++;
    const updated = await updateInstance(client, task.region, task.instance_id, {
      ...(spec.targetShape ? { shape: spec.targetShape } : {}),
      ...(spec.targetOcpus > 0 || spec.targetMemoryGb > 0
        ? {
            shapeConfig: {
              ...(spec.targetOcpus > 0 ? { ocpus: spec.targetOcpus } : {}),
              ...(spec.targetMemoryGb > 0 ? { memoryInGBs: spec.targetMemoryGb } : {}),
              ...(spec.baselineOcpuUtilization
                ? { baselineOcpuUtilization: spec.baselineOcpuUtilization }
                : {}),
            },
          }
        : {}),
    });

    await upsertInstanceFromOci(env.DB, accountId, updated);
    resized = true;
    spec.consecutive429Count = 0;
    spec.completedCount = (spec.completedCount ?? 0) + 1;
    const targetCount = spec.targetCount && spec.targetCount > 0 ? spec.targetCount : 1;

    if (spec.completedCount >= targetCount) {
      nextState = 'succeeded';
      nextRunAt = 0;
      lastMessage = `升配成功（${spec.completedCount}/${targetCount}）：${updated.shape} ${updated.shapeConfig?.ocpus ?? spec.targetOcpus}C/${updated.shapeConfig?.memoryInGBs ?? spec.targetMemoryGb}G`;
    } else {
      lastMessage = `已完成第 ${spec.completedCount}/${targetCount} 次升配，继续等待下一轮`;
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    if (isOciApiError(err)) {
      if (err.errorClass === 'Throttled') {
        const cnt = spec.consecutive429Count ?? 0;
        const delay = backoff429Seconds(cnt);
        spec.consecutive429Count = cnt + 1;
        nextRunAt = now + delay;
        lastMessage = `触发 OCI 429 限流，退避 ${delay} 秒`;
      } else if (err.errorClass === 'OutOfCapacity') {
        lastMessage = '目标可用域暂无容量，等待下轮重试';
      } else if (err.errorClass === 'AuthFailed' || err.errorClass === 'BadRequest') {
        nextState = 'failed';
        nextRunAt = 0;
      }
    }
  }

  const cached = await getInstanceRow(env.DB, task.instance_id);
  const upd = await env.DB.prepare(
    `UPDATE automation_tasks
     SET state = ?, spec_json = ?, attempts = ?, instance_name = COALESCE(NULLIF(?, ''), instance_name),
         last_message = ?, last_error = ?, next_run_at = ?, locked_until = 0, updated_at = ?
     WHERE id = ? AND locked_until = ?`,
  )
    .bind(
      nextState,
      JSON.stringify(spec),
      attempts,
      cached?.display_name ?? task.instance_name,
      lastMessage,
      lastError,
      nextRunAt,
      now,
      task.id,
      task.locked_until,
    )
    .run();

  if (Number(upd.meta.changes ?? 0) === 1) {
    if (resized) {
      await invalidateWorkspace(env.DB, accountId);
    }
    if (nextState === 'succeeded' || nextState === 'failed') {
      const ok = nextState === 'succeeded';
      await dispatchNotification(
        env.DB,
        {
          event: ok ? NOTIFY_EVENTS.resizeSucceeded : NOTIFY_EVENTS.resizeFailed,
          title: '升配' + (ok ? '成功' : '失败') + ' · ' + (task.instance_name || task.instance_id),
          body: ok ? lastMessage : '任务已停止，请在控制台查看详情。',
        },
        { env, box, budget },
      );
    }
  }
  return (await getAutomationTaskRow(env.DB, task.id))!;
}
