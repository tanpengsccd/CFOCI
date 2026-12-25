import type { CryptoBox } from '../crypto';
import { ApiHttpError } from '../middleware/errors';
import {
  createNetworkLoadBalancer,
  deleteNetworkLoadBalancer,
  getNetworkLoadBalancer,
  getSecurityList,
  getSubnet,
  getVnic,
  listNetworkLoadBalancers,
  listVnicAttachments,
  updateSecurityList,
  type OciClient,
  type OciNlbBackendSet,
  type OciNlbIpAddress,
} from '../oci';
import { invalidateWorkspace } from '../routes/workspace';
import type { Env } from '../types/env';
import type { AccountRow } from './accountsvc';
import { createJob, updateJob, type JobDTO } from './jobsvc';

export interface Nlb500mStatusDTO {
  enabled: boolean;
  existingNlbCount: number;
  freeQuotaAvailable: boolean;
  activeNlb?: {
    id: string;
    displayName: string;
    ipAddresses: OciNlbIpAddress[];
    lifecycleState: string;
  } | null;
  instancePrivateIp: string;
  subnetId: string;
}

function nlbTargetsInstance(
  sets: Record<string, OciNlbBackendSet> | undefined,
  instanceId: string,
  privateIp: string,
): boolean {
  if (!sets) return false;
  for (const bs of Object.values(sets)) {
    for (const b of bs.backends ?? []) {
      if (instanceId && b.targetId === instanceId) return true;
      if (privateIp && b.ipAddress === privateIp) return true;
    }
  }
  return false;
}

async function resolvePrimaryVnic(
  client: OciClient,
  compartmentId: string,
  region: string,
  instanceId: string,
): Promise<{ privateIp: string; subnetId: string }> {
  const atts = await listVnicAttachments(client, region, compartmentId, instanceId);
  let fallback: { privateIp: string; subnetId: string } | null = null;
  for (const att of atts) {
    if (att.lifecycleState !== 'ATTACHED' || !att.vnicId) continue;
    const vnic = await getVnic(client, region, att.vnicId).catch(() => null);
    if (!vnic) continue;
    if (vnic.isPrimary) {
      return { privateIp: vnic.privateIp, subnetId: vnic.subnetId };
    }
    if (!fallback) fallback = { privateIp: vnic.privateIp, subnetId: vnic.subnetId };
  }
  if (fallback) return fallback;
  throw new ApiHttpError(422, 'vnic_not_found', '未找到目标实例的已挂载 VNIC');
}

export async function inspectNlb500m(
  client: OciClient,
  compartmentId: string,
  region: string,
  instanceId: string,
): Promise<Nlb500mStatusDTO> {
  const comp = compartmentId || client.tenancyOcid;
  const { privateIp, subnetId } = await resolvePrimaryVnic(client, comp, region, instanceId);
  const nlbs = await listNetworkLoadBalancers(client, region, comp);

  let existingNlbCount = 0;
  let activeNlb: Nlb500mStatusDTO['activeNlb'] = null;
  let enabled = false;

  for (const item of nlbs) {
    const state = (item.lifecycleState ?? '').toUpperCase();
    if (state === 'DELETED' || state === 'DELETING' || state === 'FAILED') continue;
    existingNlbCount++;

    let matched = nlbTargetsInstance(item.backendSets, instanceId, privateIp);
    let ipAddresses = item.ipAddresses ?? [];
    let lifecycleState = item.lifecycleState;

    if (!matched && (!item.backendSets || Object.keys(item.backendSets).length === 0) && item.id) {
      const full = await getNetworkLoadBalancer(client, region, item.id).catch(() => null);
      if (full && nlbTargetsInstance(full.backendSets, instanceId, privateIp)) {
        matched = true;
        ipAddresses = full.ipAddresses ?? [];
        lifecycleState = full.lifecycleState;
      }
    }

    if (matched && !activeNlb) {
      enabled = true;
      activeNlb = {
        id: item.id,
        displayName: item.displayName,
        ipAddresses,
        lifecycleState,
      };
    }
  }

  return {
    enabled,
    existingNlbCount,
    freeQuotaAvailable: existingNlbCount === 0,
    activeNlb,
    instancePrivateIp: privateIp,
    subnetId,
  };
}

export function assertNlbFreeQuota(status: Nlb500mStatusDTO, allowPaidFallback: boolean): void {
  if (!status.enabled && status.existingNlbCount >= 1 && !allowPaidFallback) {
    throw new ApiHttpError(
      422,
      'nlb_free_quota_exceeded',
      '当前区域免费 NLB 配额（1 个）已占用，继续创建可能产生费用',
    );
  }
}

function sanitizeNlbName(name: string): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 32)
    .replace(/^-+|-+$/g, '');
  return cleaned || 'instance';
}

export async function enableNlb500mJob(
  env: Env,
  _box: CryptoBox,
  acc: AccountRow,
  client: OciClient,
  opts: {
    region: string;
    instanceId: string;
    instanceName: string;
    sshPort?: number;
    allowPaidFallback?: boolean;
  },
): Promise<{ jobId: string; job: JobDTO }> {
  const sshPort = opts.sshPort && opts.sshPort > 0 && opts.sshPort <= 65535 ? opts.sshPort : 22;
  const compartmentId = acc.compartment_ocid || acc.tenancy_ocid;

  // 同步前置配额预检，避免误开付费 NLB
  const status = await inspectNlb500m(client, compartmentId, opts.region, opts.instanceId);
  assertNlbFreeQuota(status, Boolean(opts.allowPaidFallback));

  const job = await createJob(env, {
    kind: 'instance.nlb_500m_enable',
    title: `开启 500Mbps 解锁（${opts.instanceName}）`,
    accountId: acc.id,
    instanceId: opts.instanceId,
    status: 'running',
    progress: 15,
    steps: [{ at: new Date().toISOString(), text: '1/4 检查实例私网信息与区域免费 NLB 配额通过' }],
  });

  if (status.enabled && status.activeNlb) {
    const publicIp = status.activeNlb.ipAddresses.find((a) => a.isPublic)?.ipAddress ?? '';
    const done = (await updateJob(env, job.id, {
      status: 'succeeded',
      progress: 100,
      addStep: '目标实例已挂载活跃 NLB，直接复用现有配置',
      summary: publicIp ? `500Mbps NLB 已就绪（公网 IP：${publicIp}）` : '500Mbps NLB 已就绪',
      result: { nlb: status.activeNlb, publicIp },
    }))!;
    return { jobId: done.id, job: done };
  }

  try {
    const displayName = `nlb-500m-${sanitizeNlbName(opts.instanceName)}`;
    const { nlb, workRequestId } = await createNetworkLoadBalancer(client, opts.region, {
      compartmentId,
      displayName,
      subnetId: status.subnetId,
      isPrivate: false,
      listeners: {
        listener_all: {
          name: 'listener_all',
          defaultBackendSetName: 'backend_set_all',
          protocol: 'TCP_AND_UDP',
          port: 0,
        },
      },
      backendSets: {
        backend_set_all: {
          name: 'backend_set_all',
          policy: 'TWO_TUPLE',
          isPreserveSource: true,
          isFailOpen: true,
          healthChecker: { protocol: 'TCP', port: sshPort },
          backends: [
            {
              targetId: opts.instanceId,
              ipAddress: status.instancePrivateIp,
              port: 0,
              weight: 1,
            },
          ],
        },
      },
    });

    // 确保子网安全列表放行入站流量（失败不阻断已建好的 NLB）
    let secStep = '子网安全列表已确认放行';
    try {
      const subnet = await getSubnet(client, opts.region, status.subnetId);
      const slId = subnet.securityListIds?.[0];
      if (slId) {
        const sl = await getSecurityList(client, opts.region, slId);
        const hasAll = (sl.ingressSecurityRules ?? []).some(
          (r) => r.source === '0.0.0.0/0' && r.protocol.toLowerCase() === 'all',
        );
        if (!hasAll) {
          await updateSecurityList(
            client,
            opts.region,
            slId,
            [
              ...(sl.ingressSecurityRules ?? []),
              {
                protocol: 'all',
                source: '0.0.0.0/0',
                sourceType: 'CIDR_BLOCK',
                description: 'CFOCI AMD 500Mbps NLB allow inbound',
              },
            ],
            sl.egressSecurityRules ?? [],
            sl.etag,
          );
        }
      }
    } catch (secErr) {
      secStep = `⚠ 子网安全列表自动放行失败（请手动检查）：${secErr instanceof Error ? secErr.message : String(secErr)}`;
    }

    const publicIp = (nlb?.ipAddresses ?? []).find((a) => a.isPublic)?.ipAddress ?? '';
    await invalidateWorkspace(env.DB, acc.id);
    const updated = (await updateJob(env, job.id, {
      status: 'succeeded',
      progress: 100,
      addStep: `2/4 已提交创建 NLB (${nlb?.id || workRequestId})；${secStep}`,
      summary: publicIp ? `500Mbps NLB 已就绪（公网 IP：${publicIp}）` : '500Mbps NLB 创建已提交',
      result: { nlb, workRequestId, publicIp },
    }))!;
    return { jobId: updated.id, job: updated };
  } catch (err) {
    const failed = (await updateJob(env, job.id, {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      addStep: `创建 NLB 失败：${err instanceof Error ? err.message : String(err)}`,
    }))!;
    return { jobId: failed.id, job: failed };
  }
}

export async function disableNlb500mJob(
  env: Env,
  acc: AccountRow,
  client: OciClient,
  opts: { region: string; instanceId: string; nlbId: string },
): Promise<{ jobId: string; job: JobDTO }> {
  const nlbId = opts.nlbId.trim();
  if (!nlbId) {
    throw new ApiHttpError(422, 'missing_nlb_id', '缺少 nlbId');
  }

  const job = await createJob(env, {
    kind: 'instance.nlb_500m_disable',
    title: `关闭 500Mbps 解锁（${nlbId}）`,
    accountId: acc.id,
    instanceId: opts.instanceId,
    status: 'running',
    progress: 30,
    steps: [{ at: new Date().toISOString(), text: `1/2 提交删除 NLB（${nlbId}）` }],
  });

  try {
    const { workRequestId } = await deleteNetworkLoadBalancer(client, opts.region, nlbId);
    await invalidateWorkspace(env.DB, acc.id);
    const done = (await updateJob(env, job.id, {
      status: 'succeeded',
      progress: 100,
      addStep: '2/2 已提交删除 NLB 并释放免费配额',
      summary: 'NLB 已删除',
      result: { nlbId, workRequestId },
    }))!;
    return { jobId: done.id, job: done };
  } catch (err) {
    const failed = (await updateJob(env, job.id, {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      addStep: `删除 NLB 失败：${err instanceof Error ? err.message : String(err)}`,
    }))!;
    return { jobId: failed.id, job: failed };
  }
}
