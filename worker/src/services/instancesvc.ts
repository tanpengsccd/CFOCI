import { ensureSchema } from '../db';
import {
  METRIC_VNIC_FROM_NETWORK_BYTES,
  METRIC_VNIC_TO_NETWORK_BYTES,
  NAMESPACE_VCN,
  PUBLIC_IP_EPHEMERAL,
  PUBLIC_IP_RESERVED,
  SubrequestBudget,
  buildVnicMetricQuery,
  createPublicIp,
  deletePublicIp,
  getBootVolume,
  getImage,
  getInstance,
  getPrivateIp,
  getPublicIp,
  getPublicIpByPrivateIp,
  getSubnet,
  getVcn,
  getVnic,
  isOciApiError,
  listBootVolumeAttachments,
  listInstances as ociListInstances,
  listIpv6s,
  listPrivateIps,
  listVnicAttachments,
  listVolumeAttachments,
  summarizeMetrics,
  updatePublicIp,
  type OciClient,
  type OciIngressSecurityRule,
  type OciInstance,
  type OciIpv6,
  type OciSecurityList,
} from '../oci';
import type { Env } from '../types/env';
import type { CryptoBox } from '../crypto';
import {
  buildOciClientForAccount,
  listAccounts,
  type AccountRow,
} from './accountsvc';
import { ALWAYS_FREE_LIMITS } from './freeTier';
import { publishEvent } from './jobsvc';
import { sameIpv6Address, selectPrimaryVnicAttachment } from './networksvc';
import { runtimeNowSec } from './runtime';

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
}

export interface InstanceDTO {
  id: string;
  accountId: string;
  region: string;
  compartmentId: string;
  displayName: string;
  availabilityDomain: string;
  faultDomain: string;
  shape: string;
  ocpus: number;
  memoryGb: number;
  baselineOcpuUtilization: string;
  lifecycleState: string;
  imageId: string;
  imageOs: string;
  publicIp: string;
  privateIp: string;
  ipv6: string;
  secondaryIpv4?: string;
  secondaryIpv6?: string;
  vnicId: string;
  subnetId: string;
  bootVolumeId: string;
  bootVolumeGb: number;
  bootVolumeVpus: number;
  timeCreated: string;
  runningSince: string | null;
  note: string;
  syncedAt: string;
  lastError: string;
  accountAlias: string;
  accountCode: string;
  accountColorIndex: number;
}

export interface InstanceFilter {
  accountIds?: string[];
  regions?: string[];
  states?: string[];
  search?: string;
  includeTerminated?: boolean;
}

export function rowToInstanceDto(
  row: InstanceRow,
  meta: {
    note?: string;
    accountAlias?: string;
    accountCode?: string;
    accountColorIndex?: number;
  } = {},
): InstanceDTO {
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
    ...(row.secondary_ipv4 ? { secondaryIpv4: row.secondary_ipv4 } : {}),
    ...(row.secondary_ipv6 ? { secondaryIpv6: row.secondary_ipv6 } : {}),
    vnicId: row.vnic_id,
    subnetId: row.subnet_id,
    bootVolumeId: row.boot_volume_id,
    bootVolumeGb: row.boot_volume_gb,
    bootVolumeVpus: row.boot_volume_vpus,
    timeCreated: row.time_created ? new Date(row.time_created * 1000).toISOString() : '',
    runningSince: row.running_since ? new Date(row.running_since * 1000).toISOString() : null,
    note: meta.note ?? '',
    syncedAt: row.synced_at ? new Date(row.synced_at * 1000).toISOString() : '',
    lastError: row.last_error,
    accountAlias: meta.accountAlias ?? '',
    accountCode: meta.accountCode ?? '',
    accountColorIndex: meta.accountColorIndex ?? 0,
  };
}

export async function queryInstances(
  db: D1Database,
  filter: InstanceFilter = {},
): Promise<InstanceDTO[]> {
  await ensureSchema(db);
  const clauses: string[] = ['1=1'];
  const params: unknown[] = [];

  if (!filter.includeTerminated) {
    clauses.push("i.lifecycle_state != 'TERMINATED'");
  }
  if (!filter.accountIds || filter.accountIds.length === 0) {
    clauses.push('i.time_created >= 0');
  }
  if (filter.accountIds && filter.accountIds.length > 0) {
    clauses.push(`i.account_id IN (${filter.accountIds.map(() => '?').join(',')})`);
    params.push(...filter.accountIds);
  }
  if (filter.regions && filter.regions.length > 0) {
    clauses.push(`i.region IN (${filter.regions.map(() => '?').join(',')})`);
    params.push(...filter.regions);
  }
  if (filter.states && filter.states.length > 0) {
    clauses.push(`i.lifecycle_state IN (${filter.states.map(() => '?').join(',')})`);
    params.push(...filter.states);
  }
  if (filter.search?.trim()) {
    const q = `%${filter.search.trim().toLowerCase()}%`;
    clauses.push(
      '(LOWER(i.display_name) LIKE ? OR LOWER(i.public_ip) LIKE ? OR LOWER(i.private_ip) LIKE ? OR LOWER(i.id) LIKE ? OR LOWER(COALESCE(n.note, \'\')) LIKE ?)',
    );
    params.push(q, q, q, q, q);
  }

  const rows = await db
    .prepare(
      `SELECT i.*, COALESCE(n.note, '') AS _note,
              COALESCE(a.alias, '') AS _account_alias,
              COALESCE(a.code, '') AS _account_code,
              COALESCE(a.color_index, 0) AS _account_color
       FROM instances i
       LEFT JOIN instance_notes n ON n.instance_id = i.id
       LEFT JOIN accounts a ON a.id = i.account_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY i.time_created DESC, i.display_name ASC`,
    )
    .bind(...params)
    .all<
      InstanceRow & {
        _note: string;
        _account_alias: string;
        _account_code: string;
        _account_color: number;
      }
    >();

  return rows.results.map((r) =>
    rowToInstanceDto(r, {
      note: r._note,
      accountAlias: r._account_alias,
      accountCode: r._account_code,
      accountColorIndex: r._account_color,
    }),
  );
}

export async function getInstanceDto(db: D1Database, id: string): Promise<InstanceDTO | null> {
  await ensureSchema(db);
  const r = await db
    .prepare(
      `SELECT i.*, COALESCE(n.note, '') AS _note,
              COALESCE(a.alias, '') AS _account_alias,
              COALESCE(a.code, '') AS _account_code,
              COALESCE(a.color_index, 0) AS _account_color
       FROM instances i
       LEFT JOIN instance_notes n ON n.instance_id = i.id
       LEFT JOIN accounts a ON a.id = i.account_id
       WHERE i.id = ?`,
    )
    .bind(id)
    .first<
      InstanceRow & {
        _note: string;
        _account_alias: string;
        _account_code: string;
        _account_color: number;
      }
    >();
  if (!r) return null;
  return rowToInstanceDto(r, {
    note: r._note,
    accountAlias: r._account_alias,
    accountCode: r._account_code,
    accountColorIndex: r._account_color,
  });
}

export async function getInstanceRow(db: D1Database, id: string): Promise<InstanceRow | null> {
  await ensureSchema(db);
  return db.prepare('SELECT * FROM instances WHERE id = ?').bind(id).first<InstanceRow>();
}

export async function upsertInstanceFromOci(
  db: D1Database,
  accountId: string,
  inst: OciInstance,
  extra?: Partial<{
    publicIp: string;
    privateIp: string;
    ipv6: string;
    secondaryIpv4: string;
    secondaryIpv6: string;
    vnicId: string;
    subnetId: string;
    bootVolumeId: string;
    bootVolumeGb: number;
    bootVolumeVpus: number;
    imageOs: string;
  }>,
): Promise<void> {
  await ensureSchema(db);
  const now = runtimeNowSec();
  const timeCreated = inst.timeCreated ? Math.floor(Date.parse(inst.timeCreated) / 1000) || 0 : 0;
  const existing = await getInstanceRow(db, inst.id);
  const runningSince =
    inst.lifecycleState === 'RUNNING'
      ? existing?.lifecycle_state === 'RUNNING'
        ? existing.running_since
        : now
      : null;

  await db
    .prepare(
      `INSERT INTO instances (
        id, account_id, region, compartment_id, display_name, availability_domain, fault_domain,
        shape, ocpus, memory_gb, baseline_ocpu, lifecycle_state, image_id, image_os,
        public_ip, private_ip, ipv6, secondary_ipv4, secondary_ipv6, vnic_id, subnet_id,
        boot_volume_id, boot_volume_gb, boot_volume_vpus, time_created, running_since, synced_at, last_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        compartment_id = excluded.compartment_id,
        availability_domain = excluded.availability_domain,
        fault_domain = excluded.fault_domain,
        shape = excluded.shape,
        ocpus = excluded.ocpus,
        memory_gb = excluded.memory_gb,
        baseline_ocpu = excluded.baseline_ocpu,
        lifecycle_state = excluded.lifecycle_state,
        image_id = CASE WHEN excluded.image_id != '' THEN excluded.image_id ELSE instances.image_id END,
        image_os = CASE WHEN excluded.image_os != '' THEN excluded.image_os ELSE instances.image_os END,
        public_ip = CASE WHEN excluded.public_ip != '' THEN excluded.public_ip ELSE instances.public_ip END,
        private_ip = CASE WHEN excluded.private_ip != '' THEN excluded.private_ip ELSE instances.private_ip END,
        ipv6 = CASE WHEN excluded.ipv6 != '' THEN excluded.ipv6 ELSE instances.ipv6 END,
        secondary_ipv4 = CASE WHEN excluded.secondary_ipv4 != '' THEN excluded.secondary_ipv4 ELSE instances.secondary_ipv4 END,
        secondary_ipv6 = CASE WHEN excluded.secondary_ipv6 != '' THEN excluded.secondary_ipv6 ELSE instances.secondary_ipv6 END,
        vnic_id = CASE WHEN excluded.vnic_id != '' THEN excluded.vnic_id ELSE instances.vnic_id END,
        subnet_id = CASE WHEN excluded.subnet_id != '' THEN excluded.subnet_id ELSE instances.subnet_id END,
        boot_volume_id = CASE WHEN excluded.boot_volume_id != '' THEN excluded.boot_volume_id ELSE instances.boot_volume_id END,
        boot_volume_gb = CASE WHEN excluded.boot_volume_gb > 0 THEN excluded.boot_volume_gb ELSE instances.boot_volume_gb END,
        boot_volume_vpus = CASE WHEN excluded.boot_volume_vpus > 0 THEN excluded.boot_volume_vpus ELSE instances.boot_volume_vpus END,
        running_since = excluded.running_since,
        synced_at = excluded.synced_at`,
    )
    .bind(
      inst.id,
      accountId,
      inst.region,
      inst.compartmentId || '',
      inst.displayName || '',
      inst.availabilityDomain || '',
      inst.faultDomain || '',
      inst.shape || '',
      inst.shapeConfig?.ocpus ?? 0,
      inst.shapeConfig?.memoryInGBs ?? 0,
      inst.shapeConfig?.baselineOcpuUtilization ?? '',
      inst.lifecycleState || '',
      inst.imageId || inst.sourceDetails?.imageId || '',
      extra?.imageOs ?? existing?.image_os ?? '',
      extra?.publicIp ?? existing?.public_ip ?? '',
      extra?.privateIp ?? existing?.private_ip ?? '',
      extra?.ipv6 ?? existing?.ipv6 ?? '',
      extra?.secondaryIpv4 ?? existing?.secondary_ipv4 ?? '',
      extra?.secondaryIpv6 ?? existing?.secondary_ipv6 ?? '',
      extra?.vnicId ?? existing?.vnic_id ?? '',
      extra?.subnetId ?? existing?.subnet_id ?? '',
      extra?.bootVolumeId ?? existing?.boot_volume_id ?? '',
      extra?.bootVolumeGb ?? existing?.boot_volume_gb ?? 0,
      extra?.bootVolumeVpus ?? existing?.boot_volume_vpus ?? 0,
      timeCreated,
      runningSince,
      now,
    )
    .run();
}

export interface SyncReportDTO {
  startedAt: string;
  durationMs: number;
  accounts: number;
  regions: number;
  instances: number;
  terminated: number;
  pruned: number;
  errors: Array<{
    accountId: string;
    accountAlias: string;
    region: string;
    message: string;
  }> | null;
}

export async function syncAllInstances(
  env: Env,
  box: CryptoBox,
  accountIdFilter?: string | string[],
  opts?: { clientFactory?: (acc: AccountRow) => Promise<OciClient> },
): Promise<SyncReportDTO> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const filterIds = Array.isArray(accountIdFilter)
    ? accountIdFilter.filter(Boolean)
    : accountIdFilter
      ? [accountIdFilter]
      : undefined;
  const singleAccountId = filterIds && filterIds.length === 1 ? filterIds[0] : undefined;
  await publishEvent(env, { type: 'sync.started', accountId: singleAccountId });

  const allAccounts = await listAccounts(env.DB);
  const targets = allAccounts.filter(
    (a) => a.enabled !== 0 && (!filterIds || filterIds.includes(a.id)),
  );

  const budget = new SubrequestBudget(40);
  let regionsChecked = 0;
  let totalInstances = 0;
  let totalTerminated = 0;
  let pruned = 0;
  const errors: NonNullable<SyncReportDTO['errors']> = [];

  for (const acc of targets) {
    if (!budget.canSpend(1)) break;
    let client: OciClient;
    try {
      client = opts?.clientFactory
        ? await opts.clientFactory(acc)
        : await buildOciClientForAccount(env, box, acc, {
            subrequestBudget: budget,
            maxRetries: 1,
          });
    } catch (err) {
      errors.push({
        accountId: acc.id,
        accountAlias: acc.alias,
        region: acc.default_region,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const regions = acc.subscribed_regions
      ? acc.subscribed_regions
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [acc.default_region];

    const seenIds = new Set<string>();
    const compartment = acc.compartment_ocid || acc.tenancy_ocid;

    for (const region of regions) {
      if (!budget.canSpend(1)) break;
      regionsChecked++;
      try {
        const list = await ociListInstances(client, { region, compartmentId: compartment });
        for (const inst of list) {
          seenIds.add(inst.id);
          if (inst.lifecycleState === 'TERMINATED') {
            totalTerminated++;
          } else {
            totalInstances++;
          }

          let publicIp = '';
          let privateIp = '';
          let ipv6 = '';
          let vnicId = '';
          let subnetId = '';
          if (inst.lifecycleState !== 'TERMINATED' && budget.canSpend(2)) {
            try {
              const atts = await listVnicAttachments(client, region, compartment, inst.id);
              const primaryAtt = selectPrimaryVnicAttachment(atts) ?? atts[0];
              if (primaryAtt?.vnicId && budget.canSpend(1)) {
                const vnic = await getVnic(client, region, primaryAtt.vnicId);
                vnicId = vnic.id;
                subnetId = vnic.subnetId;
                privateIp = vnic.privateIp || '';
                publicIp = vnic.publicIp || '';
                ipv6 = (vnic.ipv6Addresses ?? []).join(',');
              }
            } catch {
              // 网卡详情读取失败不阻塞实例列表入库
            }
          }

          await upsertInstanceFromOci(env.DB, acc.id, inst, {
            publicIp,
            privateIp,
            ipv6,
            vnicId,
            subnetId,
          });
        }
      } catch (err) {
        errors.push({
          accountId: acc.id,
          accountAlias: acc.alias,
          region,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 清理本账号下已不存在且未出错区域的陈旧实例
    if (errors.every((e) => e.accountId !== acc.id) && seenIds.size > 0) {
      const existing = await env.DB.prepare('SELECT id FROM instances WHERE account_id = ?')
        .bind(acc.id)
        .all<{ id: string }>();
      for (const row of existing.results) {
        if (!seenIds.has(row.id)) {
          await env.DB.prepare('DELETE FROM instances WHERE id = ?').bind(row.id).run();
          pruned++;
        }
      }
    }
  }

  const now = runtimeNowSec();
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('sync.last_at', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(new Date(now * 1000).toISOString(), now)
    .run();

  const report: SyncReportDTO = {
    startedAt,
    durationMs: Date.now() - startedMs,
    accounts: targets.length,
    regions: regionsChecked,
    instances: totalInstances,
    terminated: totalTerminated,
    pruned,
    errors: errors.length > 0 ? errors : null,
  };
  await publishEvent(env, { type: 'sync.finished', accountId: singleAccountId, data: report });
  return report;
}

export async function fetchInstanceDetail(
  env: Env,
  box: CryptoBox,
  instRow: InstanceRow,
  acc: AccountRow,
  clientOverride?: OciClient,
): Promise<Record<string, unknown>> {
  const baseClient = clientOverride ?? (await buildOciClientForAccount(env, box, acc));
  const detailBudget = baseClient.subrequestBudget ?? new SubrequestBudget(36);
  const client = baseClient.withOptions({
    subrequestBudget: detailBudget,
    maxConcurrency: 2,
    maxRetries: 0,
    timeoutMs: 8_000,
  });
  const compartment = instRow.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;
  const warnings: string[] = [];

  let liveInst: OciInstance | null = null;
  try {
    liveInst = await getInstance(client, instRow.region, instRow.id);
    let imageOs = instRow.image_os;
    if (!imageOs && liveInst.imageId) {
      try {
        const img = await getImage(client, instRow.region, liveInst.imageId);
        imageOs = img.operatingSystem || '';
      } catch {
        // ignore
      }
    }
    await upsertInstanceFromOci(env.DB, acc.id, liveInst, { imageOs });
  } catch (err) {
    warnings.push(`实时刷新实例状态失败：${err instanceof Error ? err.message : String(err)}`);
  }

  const vnics: Array<Record<string, unknown>> = [];
  let anyIpv6Degraded = false;
  let firstIpv6FetchError = '';
  let primaryVnicRead = false;
  let primaryIpv6Degraded = false;
  let primaryVnicIdSynced = '';
  let primarySubnetIdSynced = '';
  const syncedPrimaryIpv6s: string[] = [];
  let secondaryVnicRead = false;
  let anySecondaryIpv6Degraded = false;
  const syncedSecondaryIpv6s: string[] = [];

  try {
    const atts = await listVnicAttachments(client, instRow.region, compartment, instRow.id);
    for (const att of atts) {
      if (att.lifecycleState !== 'ATTACHED' || !att.vnicId) continue;
      try {
        const vnic = await getVnic(client, instRow.region, att.vnicId);
        const privateIps = await listPrivateIps(client, instRow.region, vnic.id).catch(() => []);
        const primaryPriv = privateIps.find((p) => p.isPrimary) ?? privateIps[0];
        let primaryPubIp = vnic.publicIp || '';
        let primaryPubId = '';
        let primaryPubType = '';
        if (primaryPriv) {
          const pub = await getPublicIpByPrivateIp(client, instRow.region, primaryPriv.id).catch(() => null);
          if (pub) {
            primaryPubIp = pub.ipAddress;
            primaryPubId = pub.id;
            primaryPubType = pub.lifetime;
          }
        }
        const secondaryIps: Array<Record<string, unknown>> = [];
        for (const pip of privateIps) {
          if (pip.isPrimary) continue;
          const pub = await getPublicIpByPrivateIp(client, instRow.region, pip.id).catch(() => null);
          secondaryIps.push({
            privateIpId: pip.id,
            privateIp: pip.ipAddress,
            displayName: pip.displayName,
            publicIpId: pub?.id,
            publicIp: pub?.ipAddress,
            publicIpType: pub?.lifetime,
          });
        }

        let ipv6Objs: OciIpv6[] = [];
        let ipv6Degraded = false;
        let ipv6FetchError = '';
        try {
          ipv6Objs = await listIpv6s(client, instRow.region, vnic.id);
        } catch (err) {
          ipv6Degraded = true;
          anyIpv6Degraded = true;
          ipv6FetchError = isOciApiError(err)
            ? `OCI ${err.code || `HTTP${err.status}`} (${err.status}): ${err.rawMessage || err.message}`
            : err instanceof Error
              ? err.message
              : String(err);
          if (!firstIpv6FetchError) firstIpv6FetchError = ipv6FetchError;
          warnings.push(
            `网卡 ${vnic.displayName || vnic.id} 实时读取 IPv6 列表受限（${ipv6FetchError}），已回退展示网卡快照与本地缓存记录`,
          );
        }

        const resolvedIpv6s: string[] = [];
        const resolvedIpv6Info: Array<{ address: string; timeCreated?: string }> = [];
        const pushIpv6 = (addr: string | undefined, timeCreated?: string) => {
          const clean = (addr ?? '').trim();
          if (!clean) return;
          if (resolvedIpv6s.some((existing) => sameIpv6Address(existing, clean))) return;
          resolvedIpv6s.push(clean);
          resolvedIpv6Info.push(timeCreated ? { address: clean, timeCreated } : { address: clean });
        };

        if (!ipv6Degraded) {
          for (const obj of ipv6Objs) {
            pushIpv6(obj.ipAddress, obj.timeCreated);
          }
          if (resolvedIpv6s.length === 0 && Array.isArray(vnic.ipv6Addresses)) {
            for (const addr of vnic.ipv6Addresses) pushIpv6(addr);
          }
        } else {
          for (const addr of vnic.ipv6Addresses ?? []) pushIpv6(addr);
          const cachedCsv = vnic.isPrimary ? instRow.ipv6 : instRow.secondary_ipv6;
          for (const addr of (cachedCsv || '').split(',')) pushIpv6(addr);
        }

        if (vnic.isPrimary) {
          primaryVnicRead = true;
          if (ipv6Degraded) primaryIpv6Degraded = true;
          primaryVnicIdSynced = vnic.id;
          primarySubnetIdSynced = vnic.subnetId;
          for (const addr of resolvedIpv6s) {
            if (!syncedPrimaryIpv6s.some((x) => sameIpv6Address(x, addr))) {
              syncedPrimaryIpv6s.push(addr);
            }
          }
        } else {
          secondaryVnicRead = true;
          if (ipv6Degraded) anySecondaryIpv6Degraded = true;
          for (const addr of resolvedIpv6s) {
            if (!syncedSecondaryIpv6s.some((x) => sameIpv6Address(x, addr))) {
              syncedSecondaryIpv6s.push(addr);
            }
          }
        }

        const subnet = await getSubnet(client, instRow.region, vnic.subnetId).catch(() => null);
        const vcn = subnet?.vcnId ? await getVcn(client, instRow.region, subnet.vcnId).catch(() => null) : null;

        vnics.push({
          attachmentId: att.id,
          vnicId: vnic.id,
          displayName: vnic.displayName || att.displayName || '',
          isPrimary: vnic.isPrimary,
          nicIndex: att.nicIndex ?? 0,
          privateIp: vnic.privateIp,
          publicIp: primaryPubIp,
          publicIpId: primaryPubId || undefined,
          publicIpType: primaryPubType || undefined,
          privateIpId: primaryPriv?.id,
          secondaryIps,
          ipv6: resolvedIpv6s,
          ipv6Info: resolvedIpv6Info,
          ...(ipv6Degraded ? { ipv6Degraded: true, ipv6FetchError } : {}),
          macAddress: vnic.macAddress ?? '',
          subnetId: vnic.subnetId,
          subnetName: subnet?.displayName,
          vcnId: subnet?.vcnId,
          vcnName: vcn?.displayName,
        });
      } catch (err) {
        warnings.push(`读取网卡 ${att.vnicId} 详情失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    warnings.push(`读取网卡列表失败：${err instanceof Error ? err.message : String(err)}`);
  }

  // 将非降级实查到的 IPv6 同步回写 D1 instances 表（降级态绝不覆盖清空已有 IPv6）
  const nowSec = runtimeNowSec();
  if (primaryVnicRead && !primaryIpv6Degraded) {
    const nextPrimaryCsv = syncedPrimaryIpv6s.join(',');
    if (
      nextPrimaryCsv !== (instRow.ipv6 || '') ||
      (primaryVnicIdSynced && primaryVnicIdSynced !== instRow.vnic_id) ||
      (primarySubnetIdSynced && primarySubnetIdSynced !== instRow.subnet_id)
    ) {
      await env.DB.prepare(
        `UPDATE instances
         SET ipv6 = ?,
             vnic_id = CASE WHEN ? != '' THEN ? ELSE vnic_id END,
             subnet_id = CASE WHEN ? != '' THEN ? ELSE subnet_id END,
             synced_at = ?
         WHERE id = ?`,
      )
        .bind(
          nextPrimaryCsv,
          primaryVnicIdSynced,
          primaryVnicIdSynced,
          primarySubnetIdSynced,
          primarySubnetIdSynced,
          nowSec,
          instRow.id,
        )
        .run();
    }
  }
  if (secondaryVnicRead && !anySecondaryIpv6Degraded) {
    const nextSecondaryCsv = syncedSecondaryIpv6s.join(',');
    if (nextSecondaryCsv !== (instRow.secondary_ipv6 || '')) {
      await env.DB.prepare('UPDATE instances SET secondary_ipv6 = ?, synced_at = ? WHERE id = ?')
        .bind(nextSecondaryCsv, nowSec, instRow.id)
        .run();
    }
  }

  let bootVolume: Record<string, unknown> | null = null;
  let bootVolumeAttachmentId = '';
  try {
    const bootAtts = await listBootVolumeAttachments(
      client,
      instRow.region,
      compartment,
      instRow.availability_domain || liveInst?.availabilityDomain,
      instRow.id,
    );
    const attached = bootAtts.find((a) => a.lifecycleState === 'ATTACHED') ?? bootAtts[0];
    if (attached) {
      bootVolumeAttachmentId = attached.id;
      const bv = await getBootVolume(client, instRow.region, attached.bootVolumeId).catch(() => null);
      if (bv) {
        bootVolume = {
          id: bv.id,
          compartmentId: bv.compartmentId,
          displayName: bv.displayName,
          availabilityDomain: bv.availabilityDomain,
          sizeInGBs: bv.sizeInGBs,
          vpusPerGB: bv.vpusPerGB,
          lifecycleState: bv.lifecycleState,
          imageId: bv.imageId ?? '',
          isHydrated: Boolean(bv.isHydrated),
          timeCreated: bv.timeCreated ?? '',
        };
      }
    }
  } catch (err) {
    warnings.push(`读取引导卷失败：${err instanceof Error ? err.message : String(err)}`);
  }

  const blockVolumes: Array<Record<string, unknown>> = [];
  try {
    const volAtts = await listVolumeAttachments(client, instRow.region, compartment, instRow.id);
    for (const va of volAtts) {
      if (va.lifecycleState === 'DETACHED') continue;
      blockVolumes.push({
        volumeId: va.volumeId,
        attachmentId: va.id,
        displayName: va.displayName ?? '',
        sizeInGbs: 0,
        vpusPerGb: 0,
        device: va.device ?? '',
        isReadOnly: Boolean(va.isReadOnly),
        state: va.lifecycleState,
      });
    }
  } catch (err) {
    warnings.push(`读取数据卷挂载失败：${err instanceof Error ? err.message : String(err)}`);
  }

  const freshDto = await getInstanceDto(env.DB, instRow.id);
  return {
    instance: freshDto,
    vnics,
    bootVolume,
    bootVolumeAttachmentId,
    blockVolumes,
    metadata: liveInst?.metadata ?? null,
    maxVnics: liveInst?.shapeConfig?.maxVnicAttachments ?? 0,
    ...(anyIpv6Degraded ? { ipv6Degraded: true, ipv6FetchError: firstIpv6FetchError } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function changeInstancePublicIp(
  client: OciClient,
  region: string,
  compartmentId: string,
  instanceId: string,
  opts: {
    vnicId?: string;
    privateIpId?: string;
    allowReserved?: boolean;
  } = {},
): Promise<{
  oldIp: string;
  newIp: string;
  lifetime: string;
  privateIp: string;
  isPrimary: boolean;
  isPrimaryVnic: boolean;
}> {
  let vnicId = opts.vnicId?.trim() || '';
  let isPrimaryVnic = true;
  if (!vnicId) {
    const atts = await listVnicAttachments(client, region, compartmentId, instanceId);
    const attached = selectPrimaryVnicAttachment(atts);
    if (!attached?.vnicId) {
      throw new Error('未找到实例已挂载的网卡');
    }
    vnicId = attached.vnicId;
  } else {
    const vnic = await getVnic(client, region, vnicId).catch(() => null);
    if (vnic) isPrimaryVnic = vnic.isPrimary;
  }

  let privateIpId = opts.privateIpId?.trim() || '';
  let privateIpAddr = '';
  let isPrimary = true;
  if (!privateIpId) {
    const pips = await listPrivateIps(client, region, vnicId);
    const primary = pips.find((p) => p.isPrimary) ?? pips[0];
    if (!primary) throw new Error('未找到网卡私网 IP');
    privateIpId = primary.id;
    privateIpAddr = primary.ipAddress;
    isPrimary = primary.isPrimary;
  } else {
    const pip = await getPrivateIp(client, region, privateIpId);
    privateIpAddr = pip.ipAddress;
    isPrimary = pip.isPrimary;
  }

  const existing = await getPublicIpByPrivateIp(client, region, privateIpId);
  let oldIp = '';
  if (existing) {
    oldIp = existing.ipAddress;
    if (existing.lifetime === PUBLIC_IP_RESERVED) {
      if (!opts.allowReserved) {
        throw new Error('当前私网 IP 绑定的是预留公网 IP，请传 allowReserved=true 或改用切换临时 IP');
      }
      await updatePublicIp(client, region, existing.id, { privateIpId: '' });
    } else {
      await deletePublicIp(client, region, existing.id);
    }
  }

  const created = await createPublicIp(client, region, {
    compartmentId,
    lifetime: PUBLIC_IP_EPHEMERAL,
    privateIpId,
  });

  return {
    oldIp,
    newIp: created.ipAddress,
    lifetime: created.lifetime,
    privateIp: privateIpAddr,
    isPrimary,
    isPrimaryVnic,
  };
}

export async function bindReservedIpToInstance(
  client: OciClient,
  region: string,
  compartmentId: string,
  instanceId: string,
  opts: { reservedIpId: string; vnicId?: string; privateIpId?: string },
): Promise<{
  oldIp?: string;
  oldLifetime?: string;
  newIp: string;
  publicIpId: string;
  privateIp: string;
  isPrimary: boolean;
}> {
  let vnicId = opts.vnicId?.trim() || '';
  if (!vnicId) {
    const atts = await listVnicAttachments(client, region, compartmentId, instanceId);
    const attached = selectPrimaryVnicAttachment(atts);
    if (!attached?.vnicId) throw new Error('未找到实例已挂载网卡');
    vnicId = attached.vnicId;
  }
  let privateIpId = opts.privateIpId?.trim() || '';
  let privateIp = '';
  let isPrimary = true;
  if (!privateIpId) {
    const pips = await listPrivateIps(client, region, vnicId);
    const primary = pips.find((p) => p.isPrimary) ?? pips[0];
    if (!primary) throw new Error('未找到私网 IP');
    privateIpId = primary.id;
    privateIp = primary.ipAddress;
    isPrimary = primary.isPrimary;
  } else {
    const pip = await getPrivateIp(client, region, privateIpId);
    privateIp = pip.ipAddress;
    isPrimary = pip.isPrimary;
  }

  const existing = await getPublicIpByPrivateIp(client, region, privateIpId);
  let oldIp: string | undefined;
  let oldLifetime: string | undefined;
  if (existing) {
    oldIp = existing.ipAddress;
    oldLifetime = existing.lifetime;
    if (existing.lifetime === PUBLIC_IP_RESERVED) {
      await updatePublicIp(client, region, existing.id, { privateIpId: '' });
    } else {
      await deletePublicIp(client, region, existing.id);
    }
  }

  const bound = await updatePublicIp(client, region, opts.reservedIpId, { privateIpId });
  return {
    oldIp,
    oldLifetime,
    newIp: bound.ipAddress,
    publicIpId: bound.id,
    privateIp,
    isPrimary,
  };
}

export async function unassignInstancePublicIp(
  client: OciClient,
  region: string,
  compartmentId: string,
  instanceId: string,
  opts: { vnicId?: string; privateIpId?: string } = {},
): Promise<{
  oldIp: string;
  lifetime: string;
  publicIpId: string;
  privateIp: string;
  isPrimary: boolean;
}> {
  let vnicId = opts.vnicId?.trim() || '';
  if (!vnicId) {
    const atts = await listVnicAttachments(client, region, compartmentId, instanceId);
    const attached = selectPrimaryVnicAttachment(atts);
    if (!attached?.vnicId) throw new Error('未找到实例已挂载网卡');
    vnicId = attached.vnicId;
  }
  let privateIpId = opts.privateIpId?.trim() || '';
  let privateIp = '';
  let isPrimary = true;
  if (!privateIpId) {
    const pips = await listPrivateIps(client, region, vnicId);
    const primary = pips.find((p) => p.isPrimary) ?? pips[0];
    if (!primary) throw new Error('未找到私网 IP');
    privateIpId = primary.id;
    privateIp = primary.ipAddress;
    isPrimary = primary.isPrimary;
  } else {
    const pip = await getPrivateIp(client, region, privateIpId);
    privateIp = pip.ipAddress;
    isPrimary = pip.isPrimary;
  }

  const existing = await getPublicIpByPrivateIp(client, region, privateIpId);
  if (!existing) {
    throw new Error('该私网 IP 未绑定公网 IP');
  }
  if (existing.lifetime === PUBLIC_IP_RESERVED) {
    await updatePublicIp(client, region, existing.id, { privateIpId: '' });
  } else {
    await deletePublicIp(client, region, existing.id);
  }
  return {
    oldIp: existing.ipAddress,
    lifetime: existing.lifetime,
    publicIpId: existing.id,
    privateIp,
    isPrimary,
  };
}

export async function queryVnicTrafficDatapoints(
  client: OciClient,
  region: string,
  compartmentId: string,
  vnicIds: string[],
  interval: '1m' | '5m' | '1h' | '1d',
  start: Date,
  end: Date,
): Promise<{
  inPoints: Array<{ timestamp: string; value: number }>;
  outPoints: Array<{ timestamp: string; value: number }>;
  failed: number;
  total: number;
  firstError: string;
}> {
  const inPoints: Array<{ timestamp: string; value: number }> = [];
  const outPoints: Array<{ timestamp: string; value: number }> = [];
  let failed = 0;
  let firstError = '';
  const total = vnicIds.length * 2;

  for (const vnicId of vnicIds) {
    for (const metric of [METRIC_VNIC_TO_NETWORK_BYTES, METRIC_VNIC_FROM_NETWORK_BYTES]) {
      try {
        const series = await summarizeMetrics(client, {
          compartmentId,
          region,
          namespace: NAMESPACE_VCN,
          query: buildVnicMetricQuery(metric, vnicId, interval),
          startTime: start,
          endTime: end,
          resolution: interval,
        });
        for (const s of series) {
          for (const dp of s.aggregatedDatapoints ?? []) {
            if (metric === METRIC_VNIC_TO_NETWORK_BYTES) {
              outPoints.push({ timestamp: dp.timestamp, value: dp.value });
            } else {
              inPoints.push({ timestamp: dp.timestamp, value: dp.value });
            }
          }
        }
      } catch (err) {
        failed++;
        if (!firstError) firstError = err instanceof Error ? err.message : String(err);
      }
    }
  }
  return { inPoints, outPoints, failed, total, firstError };
}

/* ---------- Security List Risk Annotation & Rule Templates ---------- */

export function isAllowAllIngressRule(rule: OciIngressSecurityRule): boolean {
  const src = (rule.source ?? '').trim();
  const isPublic = src === '0.0.0.0/0' || src === '::/0';
  if (!isPublic) return false;
  const proto = (rule.protocol ?? '').trim().toLowerCase();
  if (proto === 'all') return true;
  if (proto === '6' && !rule.tcpOptions?.destinationPortRange) return true;
  if (proto === '17' && !rule.udpOptions?.destinationPortRange) return true;
  return false;
}

export function annotateSecurityList(list: OciSecurityList): Record<string, unknown> {
  const ingress = list.ingressSecurityRules ?? [];
  const egress = list.egressSecurityRules ?? [];
  const allowAllRules: number[] = [];
  ingress.forEach((rule, idx) => {
    if (isAllowAllIngressRule(rule)) allowAllRules.push(idx);
  });
  return {
    ...list,
    allowAllRules: allowAllRules.length > 0 ? allowAllRules : null,
    noEgress: egress.length === 0,
  };
}

export function securityRuleTemplates(): Array<{
  key: string;
  label: string;
  direction: 'ingress' | 'egress';
  protocol: string;
  port: number;
  description: string;
  dangerous: boolean;
}> {
  return [
    { key: 'ssh', label: 'SSH (22)', direction: 'ingress', protocol: '6', port: 22, description: 'SSH 远程登录', dangerous: false },
    { key: 'http', label: 'HTTP (80)', direction: 'ingress', protocol: '6', port: 80, description: 'HTTP Web 服务', dangerous: false },
    { key: 'https', label: 'HTTPS (443)', direction: 'ingress', protocol: '6', port: 443, description: 'HTTPS Web 服务', dangerous: false },
    { key: 'rdp', label: 'RDP (3389)', direction: 'ingress', protocol: '6', port: 3389, description: 'Windows 远程桌面', dangerous: false },
    { key: 'icmp', label: 'ICMP (Ping)', direction: 'ingress', protocol: '1', port: 0, description: '允许 ICMP Ping 探测', dangerous: false },
    { key: 'allow_all_in', label: '全端口入站放行', direction: 'ingress', protocol: 'all', port: 0, description: '向 0.0.0.0/0 放行全部入站协议与端口（高风险）', dangerous: true },
    { key: 'allow_all_out', label: '全出站放行', direction: 'egress', protocol: 'all', port: 0, description: '允许全部出站流量至 0.0.0.0/0', dangerous: false },
  ];
}

export function isValidIpv4OrIpv6Cidr(cidr: string): boolean {
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) return false;
  const ip = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^(?:0|[1-9]\d*)$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (ip.includes(':')) {
    return prefix >= 0 && prefix <= 128 && isValidIpv6Address(ip);
  }
  return prefix >= 0 && prefix <= 32 && isValidIpv4Address(ip);
}

export function isValidIpv4Address(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return false;
    const n = Number(p);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

export function isValidIpv6Address(ip: string): boolean {
  const s = ip.trim();
  if (!s || !s.includes(':')) return false;
  const doubleColonParts = s.split('::');
  if (doubleColonParts.length > 2) return false;
  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
  const groups = [...left, ...right];
  if (doubleColonParts.length === 1 && groups.length !== 8) return false;
  if (doubleColonParts.length === 2 && groups.length > 7) return false;
  return groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g));
}

export function launchPresets() {
  return [
    {
      key: 'arm-free-2-12',
      label: `ARM 免费满配 (${ALWAYS_FREE_LIMITS.armOcpus}C / ${ALWAYS_FREE_LIMITS.armMemoryGb}G)`,
      shape: 'VM.Standard.A1.Flex',
      ocpus: ALWAYS_FREE_LIMITS.armOcpus,
      memoryInGbs: ALWAYS_FREE_LIMITS.armMemoryGb,
      bootGb: 50,
      description: `Always Free Ampere A1 ${ALWAYS_FREE_LIMITS.armOcpus} OCPU + ${ALWAYS_FREE_LIMITS.armMemoryGb} GB 内存`,
      freeTier: true,
    },
    {
      key: 'arm-free-1-6',
      label: 'ARM 免费单核 (1C / 6G)',
      shape: 'VM.Standard.A1.Flex',
      ocpus: 1,
      memoryInGbs: 6,
      bootGb: 50,
      description: 'Always Free Ampere A1 1 OCPU + 6 GB 内存',
      freeTier: true,
    },
    {
      key: 'amd-micro',
      label: 'AMD 免费微实例 (E2.1.Micro)',
      shape: 'VM.Standard.E2.1.Micro',
      ocpus: 1,
      memoryInGbs: 1,
      bootGb: 50,
      description: `Always Free AMD E2.1.Micro（最多 ${ALWAYS_FREE_LIMITS.amdMicroCount} 台，可配免费 500M NLB）`,
      freeTier: true,
    },
    {
      key: 'arm-free-4-24',
      label: 'ARM 高配 (4C / 24G · 试用/老号/PAYG)',
      shape: 'VM.Standard.A1.Flex',
      ocpus: 4,
      memoryInGbs: 24,
      bootGb: 50,
      description: '超出 2C/12G 新免费基准，仅适用于保留 4C/24G 老配额账号、试用号或 PAYG 升级号',
      freeTier: false,
    },
  ];
}

export { getPublicIp };
