import { rowToHuntDto, type HuntTaskRow } from '../services/huntsvc';
export type { HuntTaskRow } from '../services/huntsvc';
import type { Context } from 'hono';
import { CryptoBox } from '../crypto/cryptobox';
import { newId, sha256Hex } from '../crypto/tokens';
import { ensureSchema, getSetting, nowUnixSec } from '../db';
import {
  OciClient,
  OciSubrequestBudgetError,
  SubrequestBudget,
  alignDayUtc,
  alignMonthUtc,
  buildVnicMetricQuery,
  checkPermissions as ociCheckPermissions,
  getTenancy,
  getUser,
  listRegionSubscriptions,
  listVnicAttachments,
  METRIC_VNIC_FROM_NETWORK_BYTES,
  METRIC_VNIC_TO_NETWORK_BYTES,
  NAMESPACE_VCN,
  normalizeRegion,
  summarizeMetrics,
  summarizeUsage,
  type PermissionReport,
} from '../oci';
import { fetchAccountQuotaItems } from '../routes/accounts';
import { invalidateWorkspace } from '../routes/workspace';
import { buildOciClientForAccount, type AccountRow } from '../services/accountsvc';
export type { AccountRow } from '../services/accountsvc';
import { getSavedCfClient } from '../services/cfclient';
import { changeInstancePublicIp } from '../services/instancesvc';
import { publishEvent, sanitizeJobResult } from '../services/jobsvc';
import { disableNlb500mJob, enableNlb500mJob, inspectNlb500m } from '../services/nlbsvc';
import type { Env } from '../types/env';

/* ---------- Timestamp & Formatting ---------- */

export function unixSecToIso(sec: number | null | undefined): string | null {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec <= 0) {
    return null;
  }
  return new Date(sec * 1000).toISOString();
}

export function unixSecToIsoRequired(sec: number | null | undefined): string {
  return unixSecToIso(sec) ?? new Date(0).toISOString();
}

/* ---------- Weak ETag Helpers ---------- */

export async function computeWeakEtag(payloadText: string): Promise<string> {
  const hash = await sha256Hex(payloadText);
  return `W/"${hash.slice(0, 16)}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return trimmed.slice(2).trim();
  }
  return trimmed;
}

export function matchesIfNoneMatch(headerVal: string | null | undefined, etag: string): boolean {
  if (!headerVal) {
    return false;
  }
  const trimmed = headerVal.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed === '*') {
    return true;
  }
  const target = stripWeakPrefix(etag);
  for (const part of trimmed.split(',')) {
    const candidate = stripWeakPrefix(part);
    if (candidate && candidate === target) {
      return true;
    }
  }
  return false;
}

/* ---------- Sanitized DTO Mappers (NEVER expose private keys / ciphertexts) ---------- */

export interface SanitizedAccountDTO {
  id: string;
  alias: string;
  code: string;
  colorIndex: number;
  tenancyOcid: string;
  userOcid: string;
  fingerprint: string;
  defaultRegion: string;
  compartmentOcid: string;
  enabled: boolean;
  status: string;
  statusMessage: string;
  lastCheckedAt: string | null;
  subscribedRegions: string[];
  homeRegion: string;
  email: string;
  tenancyName: string;
  paymentModel: string;
  subscriptionState: string;
  subscriptionStartsAt: string | null;
  subscriptionEndsAt: string | null;
  permissions?: unknown;
  createdAt: string;
  updatedAt: string;
}

export function parseSubscribedRegions(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      }
    } catch {
      // fall through to CSV split
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function toSanitizedAccount(row: AccountRow): SanitizedAccountDTO {
  let permissions: unknown = undefined;
  if (row.perm_summary) {
    try {
      permissions = JSON.parse(row.perm_summary);
    } catch {
      permissions = undefined;
    }
  }
  return {
    id: row.id,
    alias: row.alias,
    code: row.code,
    colorIndex: row.color_index,
    tenancyOcid: row.tenancy_ocid,
    userOcid: row.user_ocid,
    fingerprint: row.fingerprint,
    defaultRegion: row.default_region,
    compartmentOcid: row.compartment_ocid,
    enabled: row.enabled === 1,
    status: row.status,
    statusMessage: row.status_message,
    lastCheckedAt: unixSecToIso(row.last_checked_at),
    subscribedRegions: parseSubscribedRegions(row.subscribed_regions),
    homeRegion: row.home_region,
    email: row.email,
    tenancyName: row.tenancy_name,
    paymentModel: row.payment_model,
    subscriptionState: row.subscription_state,
    subscriptionStartsAt: unixSecToIso(row.subscription_starts_at),
    subscriptionEndsAt: unixSecToIso(row.subscription_ends_at),
    ...(permissions !== undefined ? { permissions } : {}),
    createdAt: unixSecToIsoRequired(row.created_at),
    updatedAt: unixSecToIsoRequired(row.updated_at),
  };
}

export interface InstanceRow {
  id: string;
  account_id: string;
  region: string;
  compartment_id: string;
  display_name: string;
  availability_domain: string;
  fault_domain: string;
  shape: string;
  ocpus: number;
  memory_gb: number;
  baseline_ocpu: string;
  lifecycle_state: string;
  image_id: string;
  image_os: string;
  public_ip: string;
  private_ip: string;
  ipv6: string;
  secondary_ipv4: string;
  secondary_ipv6: string;
  vnic_id: string;
  subnet_id: string;
  boot_volume_id: string;
  boot_volume_gb: number;
  boot_volume_vpus: number;
  time_created: number;
  running_since: number | null;
  synced_at: number;
  last_error: string;
  account_alias?: string;
  account_code?: string;
  account_color_index?: number;
  note?: string;
}

export function toInstanceDTO(row: InstanceRow): Record<string, unknown> {
  return {
    id: row.id,
    accountId: row.account_id,
    region: row.region,
    compartmentId: row.compartment_id,
    displayName: row.display_name,
    availabilityDomain: row.availability_domain,
    faultDomain: row.fault_domain,
    shape: row.shape,
    ocpus: row.ocpus,
    memoryGb: row.memory_gb,
    baselineOcpuUtilization: row.baseline_ocpu,
    lifecycleState: row.lifecycle_state,
    imageId: row.image_id,
    imageOs: row.image_os,
    publicIp: row.public_ip,
    privateIp: row.private_ip,
    ipv6: row.ipv6,
    secondaryIpv4: row.secondary_ipv4,
    secondaryIpv6: row.secondary_ipv6,
    vnicId: row.vnic_id,
    subnetId: row.subnet_id,
    bootVolumeId: row.boot_volume_id,
    bootVolumeGb: row.boot_volume_gb,
    bootVolumeVpus: row.boot_volume_vpus,
    timeCreated: unixSecToIsoRequired(row.time_created),
    runningSince: unixSecToIso(row.running_since),
    syncedAt: unixSecToIsoRequired(row.synced_at),
    lastError: row.last_error,
    note: row.note ?? '',
    accountAlias: row.account_alias ?? '',
    accountCode: row.account_code ?? '',
    accountColorIndex: row.account_color_index ?? 0,
  };
}

export function toHuntTaskDTO(row: HuntTaskRow): Record<string, unknown> {
  let spec: Record<string, unknown> = {};
  try { spec = JSON.parse(row.spec); } catch { /* 兼容旧数据 */ }
  const dto = rowToHuntDto(row);
  return { ...dto, ads: dto.ads ?? [], spec };
}

export interface AutomationTaskRow {
  id: string;
  kind: string;
  account_id: string;
  region: string;
  instance_id: string;
  instance_name: string;
  state: string;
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

export function toAutomationTaskDTO(row: AutomationTaskRow): Record<string, unknown> {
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
    nextRunAt: unixSecToIso(row.next_run_at),
    createdAt: unixSecToIsoRequired(row.created_at),
    updatedAt: unixSecToIsoRequired(row.updated_at),
  };
}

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

export function toCapacityWatchDTO(row: CapacityWatchRow): Record<string, unknown> {
  const shortAd = row.availability_domain.includes(':')
    ? row.availability_domain.split(':').slice(1).join(':')
    : row.availability_domain;
  return {
    id: row.id,
    accountId: row.account_id,
    region: row.region,
    availabilityDomain: row.availability_domain,
    availabilityDomainShort: shortAd,
    shape: row.shape,
    ocpus: row.ocpus,
    memoryGb: row.memory_gb,
    enabled: row.enabled === 1,
    lastStatus: row.last_status,
    lastCount: row.last_count,
    lastError: row.last_error,
    lastCheckedAt: unixSecToIso(row.last_checked_at) ?? '',
    lastChangedAt: unixSecToIso(row.last_changed_at) ?? '',
    createdAt: unixSecToIsoRequired(row.created_at),
    updatedAt: unixSecToIsoRequired(row.updated_at),
  };
}

export interface JobRow {
  id: string;
  kind: string;
  title: string;
  account_id: string;
  instance_id: string;
  status: string;
  progress: number;
  steps: string;
  summary: string;
  error: string;
  result: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export function toJobDTO(row: JobRow): Record<string, unknown> {
  let steps: unknown[] = [];
  let result: unknown = undefined;
  try {
    const p = JSON.parse(row.steps);
    if (Array.isArray(p)) steps = p;
  } catch {
    steps = [];
  }
  if (row.result) {
    try {
      result = sanitizeJobResult(JSON.parse(row.result));
    } catch {
      result = row.result;
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    accountId: row.account_id || undefined,
    instanceId: row.instance_id || undefined,
    status: row.status,
    progress: row.progress,
    steps,
    summary: row.summary || undefined,
    error: row.error || undefined,
    ...(result !== undefined ? { result } : {}),
    createdAt: unixSecToIsoRequired(row.created_at),
    ...(row.started_at ? { startedAt: unixSecToIso(row.started_at) } : {}),
    ...(row.finished_at ? { finishedAt: unixSecToIso(row.finished_at) } : {}),
  };
}

/* ---------- Injectable Operational Hooks (defaulting to direct WebCrypto OCI / Cloudflare / D1) ---------- */

export interface CloudflareSyncRequest {
  zoneId?: string;
  recordName: string;
  ip: string;
  ipVersion?: 'ipv4' | 'ipv6' | '';
  proxied?: boolean;
  ttl?: number;
}

export interface EcoHooks {
  ociForAccount?: (env: Env, account: AccountRow) => Promise<OciClient>;
  checkAccount?: (env: Env, account: AccountRow) => Promise<Record<string, unknown>>;
  checkPermissions?: (env: Env, account: AccountRow) => Promise<PermissionReport>;
  quotaForAccount?: (
    env: Env,
    account: AccountRow,
    refresh: boolean,
  ) => Promise<Record<string, unknown>>;
  syncInstances?: (env: Env, accountIds?: string[]) => Promise<Record<string, unknown>>;
  instanceAction?: (
    env: Env,
    account: AccountRow,
    instance: InstanceRow,
    action: 'START' | 'STOP' | 'SOFTSTOP' | 'RESET' | 'SOFTRESET',
  ) => Promise<Record<string, unknown>>;
  changeInstanceIp?: (
    env: Env,
    account: AccountRow,
    instance: InstanceRow,
  ) => Promise<Record<string, unknown>>;
  toggleNlb500m?: (
    env: Env,
    account: AccountRow,
    instance: InstanceRow,
    enable: boolean,
    sshPort: number,
    allowPaidFallback: boolean,
  ) => Promise<Record<string, unknown>>;
  terminateInstance?: (
    env: Env,
    account: AccountRow,
    instance: InstanceRow,
    preserveBootVolume: boolean,
  ) => Promise<void>;
  trafficForInstance?: (
    env: Env,
    account: AccountRow,
    instance: InstanceRow,
  ) => Promise<Record<string, unknown>>;
  billingSummary?: (
    env: Env,
    accounts: AccountRow[],
    refresh: boolean,
  ) => Promise<Record<string, unknown>[]>;
  checkCloudflareToken?: (env: Env) => Promise<Record<string, unknown>>;
  syncCloudflareDns?: (
    env: Env,
    req: CloudflareSyncRequest,
  ) => Promise<Record<string, unknown>>;
  runIpTaskNow?: (env: Env, task: AutomationTaskRow) => Promise<AutomationTaskRow>;
  sendTestNotification?: (
    env: Env,
    channel: { id: string; kind: string; name: string; config: Record<string, string> },
    message: { title: string; body: string },
  ) => Promise<void>;
}

export async function createDefaultOciClient(env: Env, account: AccountRow): Promise<OciClient> {
  const box = await CryptoBox.resolve(env, env.DB);
  return buildOciClientForAccount(env, box, account);
}

export async function getOciClient(
  env: Env,
  account: AccountRow,
  hooks?: EcoHooks,
): Promise<OciClient> {
  if (hooks?.ociForAccount) {
    return hooks.ociForAccount(env, account);
  }
  return createDefaultOciClient(env, account);
}

export async function defaultCheckAccount(
  env: Env,
  account: AccountRow,
  hooks?: EcoHooks,
): Promise<Record<string, unknown>> {
  const client = await getOciClient(env, account, hooks);
  const [user, tenancy, regions] = await Promise.all([
    getUser(client, account.user_ocid),
    getTenancy(client),
    listRegionSubscriptions(client),
  ]);
  const regionNames = regions.map((r) => r.regionName);
  const homeRegion = regions.find((r) => r.isHomeRegion)?.regionName ?? account.home_region;
  const now = nowUnixSec();
  await env.DB.prepare(
    `UPDATE accounts
     SET status = 'ok', status_message = '', last_checked_at = ?,
         subscribed_regions = ?, home_region = ?, email = ?, tenancy_name = ?, updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      now,
      regionNames.join(','),
      homeRegion,
      user.email ?? account.email,
      tenancy.name ?? account.tenancy_name,
      now,
      account.id,
    )
    .run();
  await invalidateWorkspace(env.DB, account.id, { clearAuthError: true });

  return {
    ok: true,
    userName: user.name,
    userEmail: user.email ?? '',
    tenancyName: tenancy.name,
    regions: regionNames,
    homeRegion,
    accountFatal: false,
    steps: [
      { key: 'user', label: 'Identity User', ok: true, detail: user.name },
      { key: 'tenancy', label: 'Tenancy', ok: true, detail: tenancy.name },
      { key: 'regions', label: 'Region Subscriptions', ok: true, detail: `${regionNames.length}` },
    ],
  };
}

export async function defaultCheckPermissions(
  env: Env,
  account: AccountRow,
  hooks?: EcoHooks,
): Promise<PermissionReport> {
  const client = await getOciClient(env, account, hooks);
  const report = await ociCheckPermissions(client, {
    compartmentOcid: account.compartment_ocid || account.tenancy_ocid,
    region: account.default_region,
  });
  const now = nowUnixSec();
  await env.DB.prepare(
    `UPDATE accounts SET perm_summary = ?, perm_report = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(JSON.stringify(report.summary), JSON.stringify(report), now, account.id)
    .run();
  return report;
}

export async function defaultQuotaForAccount(
  env: Env,
  account: AccountRow,
  hooks?: EcoHooks,
): Promise<Record<string, unknown>> {
  const client = await getOciClient(env, account, hooks);
  const region = account.home_region || account.default_region;
  const items = await fetchAccountQuotaItems(client, account, region);
  return {
    accountId: account.id,
    region,
    items,
    fetchedAt: new Date().toISOString(),
  };
}

export async function defaultChangeInstanceIp(
  env: Env,
  account: AccountRow,
  instance: InstanceRow,
  hooks?: EcoHooks,
): Promise<Record<string, unknown>> {
  const client = await getOciClient(env, account, hooks);
  const compartmentId = instance.compartment_id || account.compartment_ocid || account.tenancy_ocid;
  const res = await changeInstancePublicIp(client, instance.region, compartmentId, instance.id, {
    vnicId: instance.vnic_id || undefined,
    allowReserved: false,
  });
  if (res.isPrimary && res.isPrimaryVnic) {
    await env.DB.prepare('UPDATE instances SET public_ip = ?, synced_at = ? WHERE id = ?')
      .bind(res.newIp, nowUnixSec(), instance.id)
      .run();
  }
  await invalidateWorkspace(env.DB, account.id);
  await publishEvent(env, {
    type: 'instance.network',
    accountId: account.id,
    instanceId: instance.id,
    state: 'IP_CHANGED',
    data: res,
  });
  return res;
}

export async function defaultToggleNlb500m(
  env: Env,
  account: AccountRow,
  instance: InstanceRow,
  enable: boolean,
  sshPort: number,
  allowPaidFallback: boolean,
  hooks?: EcoHooks,
): Promise<Record<string, unknown>> {
  const box = await CryptoBox.resolve(env, env.DB);
  const client = await getOciClient(env, account, hooks);
  const compartmentId = instance.compartment_id || account.compartment_ocid || account.tenancy_ocid;

  if (!enable) {
    const status = await inspectNlb500m(client, compartmentId, instance.region, instance.id);
    if (!status.activeNlb) {
      return { disabled: true, alreadyDisabled: true };
    }
    const disabled = await disableNlb500mJob(env, account, client, {
      region: instance.region,
      instanceId: instance.id,
      nlbId: status.activeNlb.id,
    });
    if (disabled.job.status === 'failed') {
      throw new Error(disabled.job.error || '关闭 500Mbps NLB 失败');
    }
    return {
      disabled: true,
      nlbId: status.activeNlb.id,
      jobId: disabled.jobId,
      job: disabled.job,
    };
  }

  const enabled = await enableNlb500mJob(env, box, account, client, {
    region: instance.region,
    instanceId: instance.id,
    instanceName: instance.display_name || instance.id,
    sshPort,
    allowPaidFallback,
  });
  if (enabled.job.status === 'failed') {
    throw new Error(enabled.job.error || '开启 500Mbps NLB 失败');
  }
  const extra =
    enabled.job.result && typeof enabled.job.result === 'object' && !Array.isArray(enabled.job.result)
      ? (enabled.job.result as Record<string, unknown>)
      : {};
  return {
    enabled: true,
    jobId: enabled.jobId,
    job: enabled.job,
    ...extra,
  };
}

export async function defaultTrafficForInstance(
  env: Env,
  account: AccountRow,
  instance: InstanceRow,
  hooks?: EcoHooks,
): Promise<Record<string, unknown>> {
  const client = await getOciClient(env, account, hooks);
  const compartmentId = instance.compartment_id || account.compartment_ocid || account.tenancy_ocid;
  const atts = await listVnicAttachments(client, instance.region, compartmentId, instance.id);
  const vnicIds = atts
    .filter((a) => a.vnicId && a.lifecycleState !== 'ATTACHING')
    .map((a) => a.vnicId);

  const now = new Date();
  const start = alignMonthUtc(now);
  let outBytes = 0;
  let inBytes = 0;
  const cutoff24h = now.getTime() - 24 * 3600 * 1000;
  let last24hOutBytes = 0;
  let last24hInBytes = 0;
  const byDay = new Map<string, { outBytes: number; inBytes: number }>();

  for (const vnicId of vnicIds) {
    const [outSeries, inSeries] = await Promise.all([
      summarizeMetrics(client, {
        compartmentId,
        region: instance.region,
        namespace: NAMESPACE_VCN,
        query: buildVnicMetricQuery(METRIC_VNIC_TO_NETWORK_BYTES, vnicId, '1h'),
        startTime: start,
        endTime: now,
        resolution: '1h',
      }),
      summarizeMetrics(client, {
        compartmentId,
        region: instance.region,
        namespace: NAMESPACE_VCN,
        query: buildVnicMetricQuery(METRIC_VNIC_FROM_NETWORK_BYTES, vnicId, '1h'),
        startTime: start,
        endTime: now,
        resolution: '1h',
      }),
    ]);

    for (const s of outSeries) {
      for (const dp of s.aggregatedDatapoints ?? []) {
        const val = Number(dp.value) || 0;
        outBytes += val;
        const ts = Date.parse(dp.timestamp);
        if (!Number.isNaN(ts) && ts >= cutoff24h) last24hOutBytes += val;
        const day = dp.timestamp.slice(0, 10);
        const slot = byDay.get(day) ?? { outBytes: 0, inBytes: 0 };
        slot.outBytes += val;
        byDay.set(day, slot);
      }
    }
    for (const s of inSeries) {
      for (const dp of s.aggregatedDatapoints ?? []) {
        const val = Number(dp.value) || 0;
        inBytes += val;
        const ts = Date.parse(dp.timestamp);
        if (!Number.isNaN(ts) && ts >= cutoff24h) last24hInBytes += val;
        const day = dp.timestamp.slice(0, 10);
        const slot = byDay.get(day) ?? { outBytes: 0, inBytes: 0 };
        slot.inBytes += val;
        byDay.set(day, slot);
      }
    }
  }

  const series = Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, outBytes: v.outBytes, inBytes: v.inBytes }));

  return {
    instanceId: instance.id,
    month: start.toISOString().slice(0, 7),
    start: start.toISOString(),
    end: now.toISOString(),
    vnics: vnicIds.length,
    outBytes,
    inBytes,
    last24hOutBytes,
    last24hInBytes,
    series,
  };
}

export async function defaultBillingSummary(
  env: Env,
  accounts: AccountRow[],
  hooks?: EcoHooks,
): Promise<Record<string, unknown>[]> {
  const now = new Date();
  const start = alignMonthUtc(now);
  const end = alignDayUtc(new Date(now.getTime() + 24 * 3600 * 1000));
  const budget = new SubrequestBudget(36);
  const box = hooks?.ociForAccount ? null : await CryptoBox.resolve(env, env.DB);
  const out: Record<string, unknown>[] = [];
  for (const acc of accounts) {
    if (!budget.canSpend(1)) {
      out.push({
        accountId: acc.id,
        accountAlias: acc.alias,
        status: 'budget_skipped',
        currency: 'USD',
        totalAmount: 0,
        error: '本轮账单查询子请求预算已达上限，请按单账号查询',
      });
      continue;
    }
    try {
      const client = hooks?.ociForAccount
        ? (await hooks.ociForAccount(env, acc)).withOptions({
            subrequestBudget: budget,
            maxRetries: 0,
            timeoutMs: 8_000,
          })
        : await buildOciClientForAccount(env, box!, acc, {
            subrequestBudget: budget,
            maxRetries: 0,
            timeoutMs: 8_000,
          });
      const items = await summarizeUsage(client, {
        tenantId: acc.tenancy_ocid,
        start,
        end,
        granularity: 'MONTHLY',
        queryType: 'COST',
        region: acc.home_region || acc.default_region,
        maxPages: 5,
      });
      let totalAmount = 0;
      let currency = 'USD';
      for (const item of items) {
        if (typeof item.computedAmount === 'number') {
          totalAmount += item.computedAmount;
        }
        if (item.currency) {
          currency = item.currency;
        }
      }
      out.push({
        accountId: acc.id,
        accountAlias: acc.alias,
        status: totalAmount === 0 ? 'free' : 'ok',
        currency,
        totalAmount,
        itemsCount: items.length,
      });
    } catch (err) {
      if (err instanceof OciSubrequestBudgetError) {
        out.push({
          accountId: acc.id,
          accountAlias: acc.alias,
          status: 'budget_skipped',
          currency: 'USD',
          totalAmount: 0,
          error: '本轮账单查询子请求预算已达上限，请按单账号查询',
        });
      } else {
        out.push({
          accountId: acc.id,
          accountAlias: acc.alias,
          status: 'error',
          currency: 'USD',
          totalAmount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return out;
}

export async function defaultCheckCloudflareToken(env: Env): Promise<Record<string, unknown>> {
  const box = await CryptoBox.resolve(env, env.DB);
  const { client, defaultZoneId } = await getSavedCfClient(env.DB, box);
  const status = await client.checkPermissions(defaultZoneId);
  return {
    configured: status.configured,
    valid: status.permissions.tokenVerify.status === 'ok',
    status: status.permissions.tokenVerify.status === 'ok' ? 'active' : 'invalid',
    defaultZoneId: status.defaultZoneId,
    permissions: status.permissions,
    missing: status.missing,
    checkedAt: status.lastCheckedAt ?? new Date().toISOString(),
  };
}

export async function defaultSyncCloudflareDns(
  env: Env,
  req: CloudflareSyncRequest,
): Promise<Record<string, unknown>> {
  const box = await CryptoBox.resolve(env, env.DB);
  const { client, defaultZoneId } = await getSavedCfClient(env.DB, box);
  const synced = await client.syncDnsRecord({
    recordName: req.recordName,
    ip: req.ip,
    ipVersion: req.ipVersion,
    zoneId: req.zoneId?.trim() || defaultZoneId || undefined,
    proxied: req.proxied,
    ttl: req.ttl,
  });
  return {
    action: synced.action,
    zoneId: synced.zoneId,
    record: synced.record,
  };
}

export async function loadSettingsBool(
  db: D1Database,
  key: string,
  fallback: boolean,
): Promise<boolean> {
  const val = await getSetting(db, key);
  if (val === null) {
    return fallback;
  }
  return val === '1' || val.toLowerCase() === 'true';
}

export function normalizeRegionOrDefault(raw: string | undefined | null, fallback: string): string {
  const n = normalizeRegion(raw ?? '');
  return n || fallback;
}

export async function parseJsonBodySafe<T = Record<string, unknown>>(
  c: Context,
  optional = false,
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const text = await c.req.text();
    if (!text.trim()) {
      if (optional) {
        return { ok: true, data: {} as T };
      }
      return { ok: false, error: '请求体不能为空' };
    }
    return { ok: true, data: JSON.parse(text) as T };
  } catch (err) {
    return {
      ok: false,
      error: `请求体 JSON 格式无效: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function queryInstancesFiltered(
  db: D1Database,
  opts: {
    accountIds?: string[];
    regions?: string[];
    states?: string[];
    search?: string;
    includeTerminated?: boolean;
  },
): Promise<InstanceRow[]> {
  await ensureSchema(db);
  const clauses: string[] = ["i.display_name >= ''"];
  const params: unknown[] = [];

  if (!opts.includeTerminated && (!opts.states || opts.states.length === 0)) {
    clauses.push(`i.lifecycle_state != 'TERMINATED'`);
  }
  if (opts.accountIds && opts.accountIds.length > 0) {
    clauses.push(`i.account_id IN (${opts.accountIds.map(() => '?').join(', ')})`);
    params.push(...opts.accountIds);
  }
  if (opts.regions && opts.regions.length > 0) {
    clauses.push(`i.region IN (${opts.regions.map(() => '?').join(', ')})`);
    params.push(...opts.regions);
  }
  if (opts.states && opts.states.length > 0) {
    clauses.push(`UPPER(i.lifecycle_state) IN (${opts.states.map(() => 'UPPER(?)').join(', ')})`);
    params.push(...opts.states);
  }
  if (opts.search && opts.search.trim()) {
    const like = `%${opts.search.trim().toLowerCase()}%`;
    clauses.push(
      `(LOWER(i.display_name) LIKE ? OR LOWER(i.public_ip) LIKE ? OR LOWER(i.private_ip) LIKE ? OR LOWER(i.id) LIKE ? OR LOWER(COALESCE(n.note, '')) LIKE ?)`,
    );
    params.push(like, like, like, like, like);
  }

  const rows = await db
    .prepare(
      `SELECT i.*, a.alias AS account_alias, a.code AS account_code, a.color_index AS account_color_index,
              COALESCE(n.note, '') AS note
       FROM instances i
       LEFT JOIN accounts a ON a.id = i.account_id
       LEFT JOIN instance_notes n ON n.instance_id = i.id
       WHERE ${clauses.join(' AND ')}
       ORDER BY i.display_name ASC, i.id ASC`,
    )
    .bind(...params)
    .all<InstanceRow>();

  return rows.results;
}

export async function getInstanceById(db: D1Database, id: string): Promise<InstanceRow | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT i.*, a.alias AS account_alias, a.code AS account_code, a.color_index AS account_color_index,
              COALESCE(n.note, '') AS note
       FROM instances i
       LEFT JOIN accounts a ON a.id = i.account_id
       LEFT JOIN instance_notes n ON n.instance_id = i.id
       WHERE i.id = ?`,
    )
    .bind(id)
    .first<InstanceRow>();
  return row ?? null;
}

export async function getAccountById(db: D1Database, id: string): Promise<AccountRow | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM accounts WHERE id = ?')
    .bind(id)
    .first<AccountRow>();
  return row ?? null;
}

export async function listAllAccounts(db: D1Database): Promise<AccountRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare("SELECT * FROM accounts WHERE alias >= '' ORDER BY alias ASC, id ASC")
    .all<AccountRow>();
  return res.results;
}

export function generateJobId(): string {
  return newId();
}
