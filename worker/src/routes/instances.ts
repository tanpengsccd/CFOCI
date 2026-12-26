import { utf8ToBase64 } from '../crypto';
import type { Hono } from 'hono';
import { getSetting, getWorkspaceSnapshot, listAuditLogs, writeAudit } from '../db';
import {
  ApiHttpError,
  ensureDangerTotp,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAdminWrite,
  requireAuth,
  requireDangerTotp,
  resolveCryptoBox,
  type OpsAppEnv,
  type OpsContext,
} from '../middleware';
import {
  METRIC_CPU_UTILIZATION,
  METRIC_DISK_BYTES_READ,
  METRIC_DISK_BYTES_WRITTEN,
  METRIC_MEMORY_UTILIZATION,
  METRIC_NETWORK_BYTES_IN,
  METRIC_NETWORK_BYTES_OUT,
  NAMESPACE_COMPUTE_AGENT,
  OciSubrequestBudgetError,
  SubrequestBudget,
  alignDayUtc,
  alignMonthUtc,
  buildInstanceMetricQuery,
  createConsoleConnection,
  defaultAggregationForMetric,
  deleteConsoleConnection,
  instanceAction,
  launchInstance,
  listAvailabilityDomains,
  listConsoleConnections,
  listImages,
  listShapes,
  listVnicAttachments,
  normalizeRegion,
  summarizeMetrics,
  terminateInstance,
  updateInstance,
  type InstanceActionType,
  type OciClient,
  type OciClientOptions,
} from '../oci';
import { buildOciClientForAccount, getAccountRow } from '../services/accountsvc';
import { ALWAYS_FREE_LIMITS, isPaygPaymentModel } from '../services/freeTier';
import {
  fetchInstanceDetail,
  getInstanceDto,
  getInstanceRow,
  launchPresets,
  queryInstances,
  queryVnicTrafficDatapoints,
  syncAllInstances,
  upsertInstanceFromOci,
} from '../services/instancesvc';
import {
  cancelJob,
  clearFinishedJobs,
  createJob,
  deleteJob,
  getJob,
  listJobs,
  publishEvent,
  updateJob,
} from '../services/jobsvc';
import {
  IPV6_ASSIGN_CONCURRENCY,
  IPV6_ASSIGN_SUBREQUEST_BUDGET,
  IPV6_STEP_TIMEOUT_MS,
  ensureExistingSubnetIpv6Ready,
  ensurePublicSubnet,
} from '../services/networksvc';
import { getRuntimeIpv6PollDelayMs, runtimeNowSec } from '../services/runtime';
import { getAppSettings } from '../services/settings';
import { invalidateWorkspace, parsePersistedPayload } from './workspace';

const VALID_ACTIONS = new Set<InstanceActionType>(['START', 'SOFTSTOP', 'SOFTRESET', 'STOP', 'RESET']);
const MAX_BULK_INSTANCE_IDS = 20;
const MAX_INSTANCE_METRICS = 8;
const DEFAULT_INSTANCE_METRICS = [
  METRIC_CPU_UTILIZATION,
  METRIC_MEMORY_UTILIZATION,
  METRIC_NETWORK_BYTES_IN,
  METRIC_NETWORK_BYTES_OUT,
  METRIC_DISK_BYTES_READ,
  METRIC_DISK_BYTES_WRITTEN,
] as const;
const ALLOWED_INSTANCE_METRICS = new Set<string>([
  ...DEFAULT_INSTANCE_METRICS,
  'LoadAverage',
  'DiskIopsRead',
  'DiskIopsWritten',
]);

async function requireInstanceAndAccount(
  c: OpsContext,
  instanceId: string,
  ociOpts?: OciClientOptions,
) {
  const inst = await getInstanceRow(c.env.DB, instanceId.trim());
  if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
  const acc = await getAccountRow(c.env.DB, inst.account_id);
  if (!acc) throw new ApiHttpError(404, 'not_found', '关联账号不存在');
  const box = await resolveCryptoBox(c.env);
  const client = await buildOciClientForAccount(c.env, box, acc, ociOpts);
  return { inst, acc, box, client };
}

export function registerInstanceAndJobRoutes(app: Hono<OpsAppEnv>): void {
  // 实例列表与创建（/api/instances）
  app.get('/api/instances', requireAuth, async (c) => {
    const splitCsv = (v?: string) =>
      v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const instances = await queryInstances(c.env.DB, {
      accountIds: splitCsv(c.req.query('accountIds')),
      regions: splitCsv(c.req.query('regions')),
      states: splitCsv(c.req.query('states')),
      search: c.req.query('search'),
      includeTerminated: c.req.query('includeTerminated') === 'true',
    });
    const lastSync = (await getSetting(c.env.DB, 'sync.last_at')) ?? '';
    return c.json({
      instances,
      sync: { syncing: false, lastSync },
    });
  });

  // 同步（须在 /:id 之前）
  app.post('/api/instances/sync', requireAuth, requireAdmin, async (c) => {
    const accountId = c.req.query('accountId')?.trim() || undefined;
    const box = await resolveCryptoBox(c.env);
    const job = await createJob(c.env, {
      kind: 'instances.sync',
      title: accountId ? `同步账号实例 (${accountId})` : '全量同步实例',
      accountId,
      status: 'running',
      progress: 10,
    });
    try {
      const report = await syncAllInstances(c.env, box, accountId);
      await invalidateWorkspace(c.env.DB, accountId);
      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        summary: `已同步 ${report.accounts} 个账号、${report.instances} 台实例`,
        result: report,
      }))!;
      return c.json({ job: done }, 202);
    } catch (err) {
      const failed = (await updateJob(c.env, job.id, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }))!;
      return c.json({ job: failed }, 202);
    }
  });

  // 批量电源操作（同时兼容 /api/instances/bulk 与 /api/instances/:id/batch-action）
  const bulkHandler = async (c: OpsContext) => {
    const settings = await getAppSettings(c.env.DB);
    if (!settings.allowBulkActions) {
      throw new ApiHttpError(403, 'bulk_disabled', '系统设置已禁用批量操作');
    }
    const body = await parseJsonBody<{
      instanceIds?: string[];
      action?: string;
      force?: boolean;
    }>(c);
    const ids = Array.isArray(body.instanceIds) ? body.instanceIds.map(String).filter(Boolean) : [];
    const action = String(body.action ?? '').toUpperCase() as InstanceActionType;
    if (ids.length === 0 || !VALID_ACTIONS.has(action)) {
      throw new ApiHttpError(400, 'invalid_input', '请提供合法的 instanceIds 与 action');
    }
    if (ids.length > MAX_BULK_INSTANCE_IDS) {
      throw new ApiHttpError(
        422,
        'too_many_instances',
        `单次批量电源操作最多支持 ${MAX_BULK_INSTANCE_IDS} 台实例，请分批执行`,
      );
    }
    if (action === 'STOP' || action === 'RESET' || body.force) {
      await ensureDangerTotp(c);
    }

    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(36);
    const job = await createJob(c.env, {
      kind: 'instances.bulk',
      title: `批量操作 ${action} (${ids.length} 台)`,
      status: 'running',
      progress: 10,
      budget,
    });

    const succeeded: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    const touchedAccountIds = new Set<string>();
    const clientCache = new Map<string, OciClient>();
    for (const id of ids) {
      if (!budget.canSpend(1)) {
        failed.push({ id, error: '本轮批量操作子请求预算已达上限，请分批重试' });
        continue;
      }
      try {
        const inst = await getInstanceRow(c.env.DB, id);
        if (!inst) throw new Error('实例不存在');
        const acc = await getAccountRow(c.env.DB, inst.account_id);
        if (!acc) throw new Error('账号不存在');
        let client = clientCache.get(acc.id);
        if (!client) {
          client = await buildOciClientForAccount(c.env, box, acc, {
            subrequestBudget: budget,
            maxRetries: 0,
            timeoutMs: 8_000,
          });
          clientCache.set(acc.id, client);
        }
        const updated = await instanceAction(client, inst.region, inst.id, action);
        await upsertInstanceFromOci(c.env.DB, acc.id, updated);
        succeeded.push(id);
        touchedAccountIds.add(acc.id);
      } catch (err) {
        failed.push({
          id,
          error:
            err instanceof OciSubrequestBudgetError
              ? '本轮批量操作子请求预算已达上限，请分批重试'
              : err instanceof Error
                ? err.message
                : String(err),
        });
      }
    }

    for (const accId of touchedAccountIds) {
      await invalidateWorkspace(c.env.DB, accId);
    }

    const done = (await updateJob(c.env, job.id, {
      status: failed.length === ids.length ? 'failed' : 'succeeded',
      progress: 100,
      summary: `成功 ${succeeded.length} 台，失败 ${failed.length} 台`,
      result: { succeeded, failed },
      budget,
    }))!;

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_bulk_action',
      target: `${action} (${ids.length})`,
      detail: `ok=${succeeded.length} fail=${failed.length}`,
      ip: getClientIp(c),
      result: failed.length === ids.length ? 'fail' : 'ok',
    });

    return c.json({ job: done }, 202);
  };
  app.post('/api/instances/bulk', requireAuth, requireAdmin, bulkHandler);
  app.post('/api/instances/:id/batch-action', requireAuth, requireAdmin, bulkHandler);

  // 创建实例（同时支持 POST /api/launch 与 POST /api/instances）
  const launchHandler = async (c: OpsContext) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      accountId?: string;
      region?: string;
      availabilityDomain?: string;
      displayName?: string;
      shape?: string;
      ocpus?: number;
      memoryInGbs?: number;
      baselineOcpuUtilization?: string;
      imageId?: string;
      bootVolumeGb?: number;
      vpu?: number;
      bootVolumeVpusPerGB?: number;
      subnetId?: string;
      autoCreateNetwork?: boolean;
      assignPublicIp?: boolean;
      enableIpv6?: boolean;
      sshPublicKey?: string;
      cloudInit?: string;
      allowPaid?: boolean;
      allowPaidFallback?: boolean;
    }>(c);

    if (!body.accountId || !body.displayName?.trim() || !body.shape || !body.imageId) {
      throw new ApiHttpError(400, 'missing_fields', 'accountId、displayName、shape 与 imageId 为必填项');
    }
    const rawVpu = body.vpu !== undefined ? body.vpu : body.bootVolumeVpusPerGB;
    if (rawVpu !== undefined && rawVpu !== null) {
      if (typeof rawVpu !== 'number' || !Number.isInteger(rawVpu) || rawVpu < 0 || rawVpu > 120 || rawVpu % 10 !== 0) {
        throw new ApiHttpError(422, 'invalid_vpu', '引导卷 VPU 必须为 0–120 的整十数（0=低成本，10=平衡，20+=高性能）');
      }
    }
    if (body.bootVolumeGb !== undefined && body.bootVolumeGb !== null) {
      if (
        typeof body.bootVolumeGb !== 'number' ||
        !Number.isInteger(body.bootVolumeGb) ||
        body.bootVolumeGb < 50 ||
        body.bootVolumeGb > 32768
      ) {
        throw new ApiHttpError(422, 'invalid_boot_volume_gb', '引导卷容量必须为 50–32768 GB 之间的整数');
      }
    }
    if (body.ocpus !== undefined && body.ocpus !== null) {
      if (typeof body.ocpus !== 'number' || !Number.isFinite(body.ocpus) || body.ocpus <= 0) {
        throw new ApiHttpError(422, 'invalid_shape_config', 'ocpus 必须为正数');
      }
    }
    if (body.memoryInGbs !== undefined && body.memoryInGbs !== null) {
      if (typeof body.memoryInGbs !== 'number' || !Number.isFinite(body.memoryInGbs) || body.memoryInGbs <= 0) {
        throw new ApiHttpError(422, 'invalid_shape_config', 'memoryInGbs 必须为正数');
      }
    }

    const acc = await getAccountRow(c.env.DB, body.accountId.trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');

    // 服务端付费/免费额度护栏：触发非 Always Free 规格、vpu >= 20 或超出免费余量且未显式确认 allowPaid 时返回 422
    const allowPaid = body.allowPaid === true || body.allowPaidFallback === true;
    if (!allowPaid) {
      const paidReasons: string[] = [];
      const shape = body.shape.trim();
      const isArmFreeShape = shape === 'VM.Standard.A1.Flex';
      const isMicroFreeShape = shape === 'VM.Standard.E2.1.Micro';
      if (!isArmFreeShape && !isMicroFreeShape) {
        paidReasons.push(`规格 ${shape} 不属于 OCI Always Free 免费规格族`);
      }
      if (rawVpu !== undefined && rawVpu !== null && rawVpu >= 20) {
        paidReasons.push(`引导卷性能 ${rawVpu} VPU 超出 Always Free 免费档位（仅 0/10 VPU 免费）`);
      }

      if (!isPaygPaymentModel(acc.payment_model)) {
        const [existingInstances, snap] = await Promise.all([
          queryInstances(c.env.DB, { accountIds: [acc.id] }),
          getWorkspaceSnapshot(c.env.DB, acc.id),
        ]);
        const snapPayload = parsePersistedPayload(snap?.payload_json);
        const quotaItems = snapPayload?.quota ?? [];
        const findLimit = (key: string, fallback: number): number | null => {
          const item = quotaItems.find((q) => q.key === key && q.known);
          if (item?.unlimited) return null;
          if (item && typeof item.limit === 'number' && Number.isFinite(item.limit) && item.limit > 0) {
            return item.limit;
          }
          return fallback;
        };

        if (isArmFreeShape) {
          const armInstances = existingInstances.filter((i) => i.shape === 'VM.Standard.A1.Flex');
          const usedOcpu = armInstances.reduce((s, i) => s + (i.ocpus || 0), 0);
          const usedMem = armInstances.reduce((s, i) => s + (i.memoryGb || 0), 0);
          const ocpuLimit = findLimit('ocpu', ALWAYS_FREE_LIMITS.armOcpus);
          const memLimit = findLimit('memory', ALWAYS_FREE_LIMITS.armMemoryGb);
          const reqOcpu = body.ocpus ?? 1;
          const reqMem = body.memoryInGbs ?? 6;
          if (ocpuLimit !== null && usedOcpu + reqOcpu > ocpuLimit) {
            paidReasons.push(`ARM OCPU 需求（${usedOcpu + reqOcpu}C）超出免费上限（${ocpuLimit}C）`);
          }
          if (memLimit !== null && usedMem + reqMem > memLimit) {
            paidReasons.push(`ARM 内存需求（${usedMem + reqMem}GB）超出免费上限（${memLimit}GB）`);
          }
        } else if (isMicroFreeShape) {
          const usedMicro = existingInstances.filter((i) => i.shape === 'VM.Standard.E2.1.Micro').length;
          const microLimit = findLimit('micro', ALWAYS_FREE_LIMITS.amdMicroCount);
          if (microLimit !== null && usedMicro + 1 > microLimit) {
            paidReasons.push(`AMD E2.1.Micro 实例数（${usedMicro + 1}）超出免费上限（${microLimit} 台）`);
          }
        }

        const reqBootGb = body.bootVolumeGb ?? 50;
        const usedDiskGb = existingInstances.reduce((s, i) => s + (i.bootVolumeGb || 0), 0);
        const diskLimit = findLimit('block', ALWAYS_FREE_LIMITS.blockStorageGb);
        if (diskLimit !== null && usedDiskGb + reqBootGb > diskLimit) {
          paidReasons.push(`预计总块存储（${usedDiskGb + reqBootGb} GB）超出免费上限（${diskLimit} GB）`);
        }
      }

      if (paidReasons.length > 0) {
        throw new ApiHttpError(
          422,
          'paid_resource_confirm_required',
          `${paidReasons.join('；')}。如确认按量付费创建请显式传入 allowPaid: true`,
        );
      }
    }

    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(body.region || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;

    let ad = body.availabilityDomain?.trim() || '';
    if (!ad) {
      const ads = await listAvailabilityDomains(client, region, comp);
      ad = ads[0]?.name ?? '';
      if (!ad) throw new ApiHttpError(400, 'no_ad', '当前区域未返回可用域');
    }

    let subnetId = body.subnetId?.trim() || '';
    if (!subnetId && body.autoCreateNetwork) {
      const networkBudget = new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
      const networkClient = client.withOptions({
        subrequestBudget: networkBudget,
        maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
        maxRetries: 0,
        timeoutMs: IPV6_STEP_TIMEOUT_MS,
      });
      const prepared = await ensurePublicSubnet(
        networkClient,
        region,
        comp,
        Boolean(body.enableIpv6),
        { budget: networkBudget, timeoutMs: IPV6_STEP_TIMEOUT_MS },
      );
      subnetId = prepared.subnetId;
    } else if (subnetId && body.enableIpv6) {
      const networkBudget = new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
      await ensureExistingSubnetIpv6Ready(client, region, subnetId, {
        fallbackCompartmentId: comp,
        budget: networkBudget,
        reserveBudgetForCaller: 4,
        pollDelayMs: getRuntimeIpv6PollDelayMs(),
        configureRouteAndSecurity: true,
        autoCreateIgw: false,
        timeoutMs: IPV6_STEP_TIMEOUT_MS,
      });
    }

    const job = await createJob(c.env, {
      kind: 'instance.launch',
      title: `创建实例 ${body.displayName.trim()}`,
      accountId: acc.id,
      status: 'running',
      progress: 20,
    });

    const metadata: Record<string, string> = {};
    if (body.sshPublicKey?.trim()) metadata.ssh_authorized_keys = body.sshPublicKey.trim();
    if (body.cloudInit?.trim()) metadata.user_data = utf8ToBase64(body.cloudInit);

    try {
      const created = await launchInstance(client, region, {
        compartmentId: comp,
        availabilityDomain: ad,
        displayName: body.displayName.trim(),
        shape: body.shape,
        ...(body.ocpus || body.memoryInGbs
          ? {
              shapeConfig: {
                ocpus: body.ocpus,
                memoryInGBs: body.memoryInGbs,
                baselineOcpuUtilization: body.baselineOcpuUtilization || undefined,
              },
            }
          : {}),
        sourceDetails: {
          sourceType: 'image',
          imageId: body.imageId,
          ...(body.bootVolumeGb ? { bootVolumeSizeInGBs: body.bootVolumeGb } : {}),
          ...(rawVpu !== undefined && rawVpu !== null ? { bootVolumeVpusPerGB: rawVpu } : {}),
        },
        ...(subnetId
          ? {
              createVnicDetails: {
                subnetId,
                assignPublicIp: body.assignPublicIp !== false,
                ...(body.enableIpv6 ? { assignIpv6Ip: true } : {}),
              },
            }
          : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      });

      await upsertInstanceFromOci(c.env.DB, acc.id, created, {
        subnetId,
        ...(body.bootVolumeGb ? { bootVolumeGb: body.bootVolumeGb } : {}),
        ...(rawVpu !== undefined && rawVpu !== null ? { bootVolumeVpus: rawVpu } : {}),
      });
      await invalidateWorkspace(c.env.DB, acc.id);
      await publishEvent(c.env, {
        type: 'instance.updated',
        accountId: acc.id,
        instanceId: created.id,
        state: created.lifecycleState,
      });

      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        summary: `已提交创建实例 ${created.displayName} (${created.id})`,
        result: created,
      }))!;

      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_launch',
        accountId: acc.id,
        target: created.displayName,
        detail: `shape=${created.shape} region=${region}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ job: done, instance: created }, 202);
    } catch (err) {
      await updateJob(c.env, job.id, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };
  app.post('/api/launch', requireAuth, requireAdmin, requireDangerTotp, launchHandler);
  app.post('/api/instances', requireAuth, requireAdmin, requireDangerTotp, launchHandler);

  // Launch 元数据查询
  app.get('/api/launch/presets', requireAuth, (c) => c.json({ presets: launchPresets() }));
  app.get('/api/launch/availability-domains', requireAuth, async (c) => {
    const accountId = c.req.query('accountId')?.trim() || '';
    const acc = await getAccountRow(c.env.DB, accountId);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const ads = await listAvailabilityDomains(client, region, acc.compartment_ocid || acc.tenancy_ocid);
    return c.json({ availabilityDomains: ads });
  });
  app.get('/api/launch/shapes', requireAuth, async (c) => {
    const accountId = c.req.query('accountId')?.trim() || '';
    const acc = await getAccountRow(c.env.DB, accountId);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const shapes = await listShapes(
      client,
      region,
      acc.compartment_ocid || acc.tenancy_ocid,
      c.req.query('availabilityDomain')?.trim() || undefined,
    );
    return c.json({ shapes });
  });
  app.get('/api/launch/images', requireAuth, async (c) => {
    const accountId = c.req.query('accountId')?.trim() || '';
    const acc = await getAccountRow(c.env.DB, accountId);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const images = await listImages(client, {
      region,
      compartmentId: acc.compartment_ocid || acc.tenancy_ocid,
      shape: c.req.query('shape')?.trim() || undefined,
      operatingSystem: c.req.query('os')?.trim() || undefined,
    });
    return c.json({ images });
  });

  // 单实例详情、重命名、备注、改配、换系统、终止、错误清除
  app.get('/api/instances/:id', requireAuth, async (c) => {
    const { inst, acc, box } = await requireInstanceAndAccount(c, c.req.param('id'));
    const detail = await fetchInstanceDetail(c.env, box, inst, acc);
    return c.json(detail);
  });

  app.get('/api/instances/:id/network', requireAuth, async (c) => {
    const { inst, acc, box } = await requireInstanceAndAccount(c, c.req.param('id'));
    const detail = await fetchInstanceDetail(c.env, box, inst, acc);
    return c.json({
      vnics: detail.vnics,
      maxVnics: detail.maxVnics,
      warnings: detail.warnings,
      ...(detail.ipv6Degraded ? { ipv6Degraded: detail.ipv6Degraded, ipv6FetchError: detail.ipv6FetchError } : {}),
    });
  });

  app.get('/api/instances/:id/storage', requireAuth, async (c) => {
    const { inst, acc, box } = await requireInstanceAndAccount(c, c.req.param('id'));
    const detail = await fetchInstanceDetail(c.env, box, inst, acc);
    return c.json({
      bootVolume: detail.bootVolume,
      bootVolumeAttachmentId: detail.bootVolumeAttachmentId,
      blockVolumes: detail.blockVolumes,
      warnings: detail.warnings,
    });
  });

  app.get('/api/instances/:id/history', requireAuth, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id'));
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const logs = await listAuditLogs(c.env.DB, { accountId: inst.account_id, limit: 100 });
    const filtered = logs.entries
      .filter((e) => e.target.includes(inst.display_name) || e.target.includes(inst.id) || e.detail.includes(inst.id))
      .map((e) => ({ ...e, createdAt: new Date(e.createdAt * 1000).toISOString() }));
    return c.json({ entries: filtered });
  });

  const actionHandler = async (c: OpsContext, actionRaw: string) => {
    const user = c.get('user')!;
    const action = actionRaw.toUpperCase() as InstanceActionType;
    if (!VALID_ACTIONS.has(action)) {
      throw new ApiHttpError(400, 'invalid_action', `不支持的操作 "${actionRaw}"`);
    }
    const force = c.req.query('force') === 'true';
    if (action === 'STOP' || action === 'RESET' || force) {
      await ensureDangerTotp(c);
    }

    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '');
    const updated = await instanceAction(client, inst.region, inst.id, action);
    await upsertInstanceFromOci(c.env.DB, acc.id, updated);
    await invalidateWorkspace(c.env.DB, acc.id);
    const dto = await getInstanceDto(c.env.DB, inst.id);

    await publishEvent(c.env, {
      type: 'instance.updated',
      accountId: acc.id,
      instanceId: inst.id,
      state: updated.lifecycleState,
    });
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: `instance_${action.toLowerCase()}`,
      accountId: acc.id,
      target: inst.display_name || inst.id,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(dto);
  };

  app.post('/api/instances/:id/actions/:action', requireAuth, requireAdmin, (c) =>
    actionHandler(c, c.req.param('action')),
  );
  app.post('/api/instances/:id/action', requireAuth, requireAdmin, async (c) => {
    const body = await parseJsonBody<{ action?: string }>(c);
    return actionHandler(c, body.action ?? '');
  });

  app.patch('/api/instances/:id', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{ displayName?: string }>(c);
    const displayName = (body.displayName ?? '').trim();
    if (!displayName) throw new ApiHttpError(400, 'invalid_input', 'displayName 不能为空');

    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '');
    const updated = await updateInstance(client, inst.region, inst.id, { displayName });
    await upsertInstanceFromOci(c.env.DB, acc.id, updated);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_rename',
      accountId: acc.id,
      target: inst.id,
      detail: displayName,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(await getInstanceDto(c.env.DB, inst.id));
  });

  app.patch('/api/instances/:id/note', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const inst = await getInstanceRow(c.env.DB, c.req.param('id'));
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const body = await parseJsonBody<{ note?: string }>(c);
    const note = (body.note ?? '').trim();
    const now = runtimeNowSec();
    await c.env.DB.prepare(
      `INSERT INTO instance_notes (instance_id, note, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(instance_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at`,
    )
      .bind(inst.id, note, now)
      .run();
    await invalidateWorkspace(c.env.DB, inst.account_id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_note_update',
      accountId: inst.account_id,
      target: inst.display_name || inst.id,
      detail: `len=${note.length}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(await getInstanceDto(c.env.DB, inst.id));
  });

  const reshapeHandler = async (c: OpsContext) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      shape?: string;
      ocpus?: number;
      memoryInGbs?: number;
      memoryGb?: number;
      baselineOcpuUtilization?: string;
    }>(c);
    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '');
    const memory = body.memoryInGbs ?? body.memoryGb;
    const job = await createJob(c.env, {
      kind: 'instance.reshape',
      title: `调整配置（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 25,
    });
    try {
      const updated = await updateInstance(client, inst.region, inst.id, {
        ...(body.shape ? { shape: body.shape } : {}),
        shapeConfig: {
          ...(body.ocpus ? { ocpus: body.ocpus } : {}),
          ...(memory ? { memoryInGBs: memory } : {}),
          ...(body.baselineOcpuUtilization
            ? { baselineOcpuUtilization: body.baselineOcpuUtilization }
            : {}),
        },
      });
      await upsertInstanceFromOci(c.env.DB, acc.id, updated);
      await invalidateWorkspace(c.env.DB, acc.id);
      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        summary: '规格调整请求已提交',
        result: updated,
      }))!;
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_reshape',
        accountId: acc.id,
        target: inst.display_name,
        detail: `ocpus=${body.ocpus ?? ''} mem=${memory ?? ''}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ job: done }, 202);
    } catch (err) {
      await updateJob(c.env, job.id, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };
  app.post('/api/instances/:id/reshape', requireAuth, requireAdmin, requireDangerTotp, reshapeHandler);
  app.patch('/api/instances/:id/spec', requireAuth, requireAdmin, requireDangerTotp, reshapeHandler);

  app.post('/api/instances/:id/replace-boot-volume', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      imageId?: string;
      bootVolumeGb?: number;
      preserveBootVolume?: boolean;
      sshPublicKey?: string;
      cloudInit?: string;
      confirm?: string;
    }>(c);
    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '');
    if (body.confirm !== inst.display_name) {
      throw new ApiHttpError(400, 'confirm_required', `请回传实例名 "${inst.display_name}" 以确认重装系统`);
    }
    if (!body.imageId?.trim()) throw new ApiHttpError(400, 'missing_fields', '缺少 imageId');

    const job = await createJob(c.env, {
      kind: 'instance.replace_boot_volume',
      title: `更换引导卷（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 25,
    });
    const metadata: Record<string, string> = {};
    if (body.sshPublicKey?.trim()) metadata.ssh_authorized_keys = body.sshPublicKey.trim();
    if (body.cloudInit?.trim()) metadata.user_data = utf8ToBase64(body.cloudInit);

    const updated = await updateInstance(client, inst.region, inst.id, {
      sourceDetails: {
        sourceType: 'image',
        imageId: body.imageId.trim(),
        ...(body.bootVolumeGb ? { bootVolumeSizeInGBs: body.bootVolumeGb } : {}),
        isPreserveBootVolumeEnabled: Boolean(body.preserveBootVolume),
      },
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });
    await upsertInstanceFromOci(c.env.DB, acc.id, updated);
    await invalidateWorkspace(c.env.DB, acc.id);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '引导卷替换请求已提交',
      result: updated,
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_replace_boot_volume',
      accountId: acc.id,
      target: inst.display_name,
      detail: `imageId=${body.imageId}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.delete('/api/instances/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const settings = await getAppSettings(c.env.DB);
    if (!settings.allowTerminate) {
      throw new ApiHttpError(403, 'terminate_disabled', '系统设置已禁止终止实例');
    }
    const user = c.get('user')!;
    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '');
    const confirm = (c.req.query('confirm') ?? '').trim();
    if (confirm !== inst.display_name) {
      throw new ApiHttpError(400, 'confirm_required', `请回传实例名 "${inst.display_name}" 以确认终止`);
    }
    const preserve = c.req.query('preserveBootVolume') === 'true';

    const job = await createJob(c.env, {
      kind: 'instance.terminate',
      title: `终止实例（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 30,
    });
    await terminateInstance(client, inst.region, inst.id, preserve);
    await c.env.DB.prepare("UPDATE instances SET lifecycle_state = 'TERMINATING' WHERE id = ?")
      .bind(inst.id)
      .run();
    await invalidateWorkspace(c.env.DB, acc.id);
    await publishEvent(c.env, {
      type: 'instance.removed',
      accountId: acc.id,
      instanceId: inst.id,
    });
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '实例终止指令已下发',
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_terminate',
      accountId: acc.id,
      target: inst.display_name,
      detail: `preserveBootVolume=${preserve}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.post('/api/instances/:id/dismiss-error', requireAuth, requireAdmin, async (c) => {
    await c.env.DB.prepare("UPDATE instances SET last_error = '' WHERE id = ?")
      .bind(c.req.param('id').trim())
      .run();
    return c.json({ ok: true });
  });

  // 监控指标与本月实例流量（白名单校验 + 去重上限 <= 8 + 并发 3 + 预算 24 + 0 重试）
  app.get('/api/instances/:id/metrics', requireAuth, async (c) => {
    const rawMetricsParam = c.req.query('metrics');
    let reqMetrics: string[];
    if (rawMetricsParam !== undefined && rawMetricsParam.trim() !== '') {
      reqMetrics = [...new Set(rawMetricsParam.split(',').map((s) => s.trim()).filter(Boolean))];
      if (reqMetrics.length === 0) {
        reqMetrics = [...DEFAULT_INSTANCE_METRICS];
      } else {
        const invalid = reqMetrics.filter((m) => !ALLOWED_INSTANCE_METRICS.has(m));
        if (invalid.length > 0) {
          throw new ApiHttpError(
            422,
            'invalid_metrics',
            `不支持的监控指标：${invalid.slice(0, 5).join(', ')}`,
          );
        }
        if (reqMetrics.length > MAX_INSTANCE_METRICS) {
          throw new ApiHttpError(
            422,
            'too_many_metrics',
            `单次最多查询 ${MAX_INSTANCE_METRICS} 项监控指标`,
          );
        }
      }
    } else {
      reqMetrics = [...DEFAULT_INSTANCE_METRICS];
    }

    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '', {
      maxConcurrency: 3,
      subrequestBudget: new SubrequestBudget(24),
      maxRetries: 0,
      timeoutMs: 8_000,
    });
    const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 6), 1), 168);
    const resolution = hours <= 6 ? '1m' : hours <= 24 ? '5m' : '1h';
    const end = new Date();
    const start = new Date(end.getTime() - hours * 3600 * 1000);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const series = await Promise.all(
      reqMetrics.map(async (metric) => {
        const aggregation = defaultAggregationForMetric(metric);
        try {
          const data = await summarizeMetrics(client, {
            compartmentId: comp,
            region: inst.region,
            namespace: NAMESPACE_COMPUTE_AGENT,
            query: buildInstanceMetricQuery(metric, inst.id, resolution, aggregation),
            startTime: start,
            endTime: end,
            resolution,
          });
          const datapoints = data.flatMap((s) =>
            (s.aggregatedDatapoints ?? []).map((dp) => ({
              timestamp: dp.timestamp,
              value: dp.value,
            })),
          );
          return { metric, aggregation, datapoints };
        } catch (err) {
          return {
            metric,
            aggregation,
            datapoints: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    return c.json({
      instanceId: inst.id,
      start: start.toISOString(),
      end: end.toISOString(),
      resolution,
      series,
      notice: '指标来自 OCI Monitoring (oci_computeagent)',
    });
  });

  app.get('/api/instances/:id/traffic', requireAuth, async (c) => {
    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '', {
      subrequestBudget: new SubrequestBudget(30),
      maxRetries: 0,
      timeoutMs: 8_000,
    });
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;
    const atts = await listVnicAttachments(client, inst.region, comp, inst.id);
    const vnics = atts
      .filter((a) => a.vnicId && a.lifecycleState !== 'ATTACHING')
      .map((a) => a.vnicId);
    if (vnics.length === 0 && inst.vnic_id) vnics.push(inst.vnic_id);

    const now = new Date();
    const start = alignMonthUtc(now);
    const { inPoints, outPoints, failed, firstError } = await queryVnicTrafficDatapoints(
      client,
      inst.region,
      comp,
      vnics,
      '1h',
      start,
      now,
    );

    const byDay = new Map<string, { date: string; outBytes: number; inBytes: number }>();
    const since24h = now.getTime() - 24 * 3600 * 1000;
    let outBytes = 0;
    let inBytes = 0;
    let last24hOutBytes = 0;
    let last24hInBytes = 0;

    const getDay = (iso: string) => {
      const key = new Date(iso).toISOString().slice(0, 10);
      let row = byDay.get(key);
      if (!row) {
        row = { date: key, outBytes: 0, inBytes: 0 };
        byDay.set(key, row);
      }
      return row;
    };

    for (const p of outPoints) {
      getDay(p.timestamp).outBytes += p.value;
      outBytes += p.value;
      if (Date.parse(p.timestamp) >= since24h) last24hOutBytes += p.value;
    }
    for (const p of inPoints) {
      getDay(p.timestamp).inBytes += p.value;
      inBytes += p.value;
      if (Date.parse(p.timestamp) >= since24h) last24hInBytes += p.value;
    }

    const series: Array<{ date: string; outBytes: number; inBytes: number }> = [];
    for (
      let cursor = alignDayUtc(start);
      cursor.getTime() <= now.getTime();
      cursor = new Date(cursor.getTime() + 86400 * 1000)
    ) {
      const key = cursor.toISOString().slice(0, 10);
      series.push(byDay.get(key) ?? { date: key, outBytes: 0, inBytes: 0 });
    }

    return c.json({
      instanceId: inst.id,
      month: start.toISOString().slice(0, 7),
      start: start.toISOString(),
      end: now.toISOString(),
      vnics: vnics.length,
      outBytes,
      inBytes,
      last24hOutBytes,
      last24hInBytes,
      series,
      ...(failed > 0 ? { error: firstError } : {}),
      notice: '统计口径为 VCN 网卡总流量（含同区域内网流量）',
    });
  });

  // 串行控制台连接（Cloud Shell & 控制台救砖）
  app.post('/api/instances/:id/console', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{ publicKey?: string }>(c);
    const pubKey = (body.publicKey ?? '').trim();
    if (!pubKey) throw new ApiHttpError(400, 'missing_fields', '必须提供 SSH 公钥');
    const { inst, acc, client } = await requireInstanceAndAccount(c, c.req.param('id') ?? '');
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;
    const conn = await createConsoleConnection(client, inst.region, comp, inst.id, pubKey);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'console_connection_create',
      accountId: acc.id,
      target: inst.display_name || inst.id,
      detail: `region=${inst.region} connId=${conn.id}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({
      id: conn.id,
      instanceId: conn.instanceId,
      lifecycleState: conn.lifecycleState,
      serialConsoleCommand: conn.connectionString ?? '',
      vncConsoleCommand: conn.vncConnectionString ?? '',
      notice: '请在本地 SSH 命令中通过 -i 指定与该公钥配对的私钥文件',
    });
  });

  app.get('/api/accounts/:id/instances/:instanceId/console-connections', requireAuth, async (c) => {
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const instanceId = c.req.param('instanceId').trim();
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;
    const list = await listConsoleConnections(client, region, comp, instanceId);
    const cloudShellUrl = `https://cloud.oracle.com/compute/instances/${encodeURIComponent(instanceId)}?region=${encodeURIComponent(region)}`;
    return c.json({
      items: list.map((cc) => ({
        id: cc.id,
        instanceId: cc.instanceId,
        compartmentId: cc.compartmentId,
        lifecycleState: cc.lifecycleState,
        fingerprint: cc.fingerprint ?? cc.serviceHostKeyFingerprint ?? '',
        connectionString: cc.connectionString ?? '',
        vncConnectionString: cc.vncConnectionString ?? '',
        serialConsoleCommand: cc.connectionString ?? '',
        vncConsoleCommand: cc.vncConnectionString ?? '',
      })),
      cloudShellUrl,
    });
  });

  app.post('/api/accounts/:id/instances/:instanceId/console-connections', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const instanceId = c.req.param('instanceId').trim();
    const body = await parseJsonBody<{ region?: string; sshPublicKey?: string; publicKey?: string }>(c);
    const pubKey = (body.sshPublicKey ?? body.publicKey ?? '').trim();
    if (!pubKey) throw new ApiHttpError(422, 'missing_fields', '必须提供 sshPublicKey');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(body.region || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;
    const cc = await createConsoleConnection(client, region, comp, instanceId, pubKey);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'console_connection_create',
      accountId: acc.id,
      target: instanceId,
      detail: `region=${region} connId=${cc.id}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(
      {
        item: {
          id: cc.id,
          instanceId: cc.instanceId,
          compartmentId: cc.compartmentId,
          lifecycleState: cc.lifecycleState,
          fingerprint: cc.fingerprint ?? cc.serviceHostKeyFingerprint ?? '',
          connectionString: cc.connectionString ?? '',
          vncConnectionString: cc.vncConnectionString ?? '',
          serialConsoleCommand: cc.connectionString ?? '',
          vncConsoleCommand: cc.vncConnectionString ?? '',
        },
      },
      201,
    );
  });

  app.delete(
    '/api/accounts/:id/instances/:instanceId/console-connections/:connId',
    requireAuth,
    requireAdmin,
    async (c) => {
      const user = c.get('user')!;
      const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
      if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
      const box = await resolveCryptoBox(c.env);
      const client = await buildOciClientForAccount(c.env, box, acc);
      const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
      const connId = c.req.param('connId').trim();
      await deleteConsoleConnection(client, region, connId);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'console_connection_delete',
        accountId: acc.id,
        target: connId,
        detail: `region=${region} instanceId=${c.req.param('instanceId').trim()}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ ok: true });
    },
  );

  // 后台任务管理（/api/jobs）
  app.get('/api/jobs', requireAuth, async (c) => {
    const activeOnly = c.req.query('status') === 'active';
    const jobs = await listJobs(c.env.DB, { activeOnly });
    return c.json({ jobs });
  });

  app.post('/api/jobs/clear', requireAuth, requireAdmin, async (c) => {
    const deleted = await clearFinishedJobs(c.env.DB);
    return c.json({ deleted });
  });

  app.get('/api/jobs/:id', requireAuth, async (c) => {
    const job = await getJob(c.env.DB, c.req.param('id').trim());
    if (!job) throw new ApiHttpError(404, 'not_found', '任务不存在');
    return c.json(job);
  });

  app.post('/api/jobs/:id/cancel', ...requireAdminWrite, async (c) => {
    const id = c.req.param('id').trim();
    const res = await cancelJob(c.env, id);
    if (res.status === 'not_found') throw new ApiHttpError(404, 'not_found', '任务不存在');
    if (res.status === 'conflict') {
      throw new ApiHttpError(409, 'conflict', '仅排队中或执行中的任务允许终止');
    }
    const user = c.get('user');
    await writeAudit(c.env.DB, {
      userId: user?.id ?? '',
      actorKind: 'session',
      action: 'job.cancel',
      accountId: res.job.accountId ?? '',
      target: res.job.id,
      detail: `${res.job.title} (${res.previousStatus} -> canceled)`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, job: res.job });
  });

  app.delete('/api/jobs/:id', requireAuth, requireAdmin, async (c) => {
    const ok = await deleteJob(c.env.DB, c.req.param('id').trim());
    if (!ok) throw new ApiHttpError(404, 'not_found', '任务不存在');
    return c.json({ ok: true });
  });
}
