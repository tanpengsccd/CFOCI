import type { Hono } from 'hono';
import {
  claimWorkspaceProbeSlot,
  getWorkspaceSnapshot,
  listWorkspaceSnapshots,
  releaseWorkspaceProbeSlot,
  saveWorkspaceSnapshot,
  writeAudit,
  type WorkspaceSnapshotRow,
} from '../db';
import {
  ApiHttpError,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAuth,
  requireDangerTotp,
  resolveCryptoBox,
  type OpsAppEnv,
  type OpsContext,
} from '../middleware';
import {
  FREE_EGRESS_QUOTA_BYTES,
  OciSubrequestBudgetError,
  SubrequestBudget,
  alignDayUtc,
  alignMonthUtc,
  attachBootVolume,
  attachVolume,
  createBootVolumeBackup,
  deleteBootVolume,
  deleteVolume,
  detachBootVolume,
  detachVolume,
  getBootVolume,
  getTrafficGranularityStep,
  getVolume,
  isOciApiError,
  listBootVolumeAttachments,
  listBootVolumes,
  listVnicAttachments,
  listVolumeAttachments,
  listVolumes,
  normalizeRegion,
  summarizeUsage,
  updateBootVolume,
  updateVolume,
  validateBootVolumeVpus,
  validateVolumeResize,
  validateVpus,
} from '../oci';
import { assertOwned, guardedOci, versionConflict, writeRegion } from './resourceGuard';
import {
  buildOciClientForAccount,
  getAccountRow,
  listAccounts,
} from '../services/accountsvc';
import {
  getInstanceRow,
  queryInstances,
  queryVnicTrafficDatapoints,
} from '../services/instancesvc';
import { createJob, updateJob } from '../services/jobsvc';
import { runtimeNowMs } from '../services/runtime';
import { fetchAccountQuotaItems } from './accounts';
import {
  WORKSPACE_ACCOUNT_CONCURRENCY,
  WORKSPACE_MIN_QUOTA_BUDGET,
  WORKSPACE_NORMAL_COOLDOWN_MS,
  WORKSPACE_OCI_CONCURRENCY,
  WORKSPACE_QUOTA_TIMEOUT_MS,
  WORKSPACE_RATE_LIMIT_COOLDOWN_MS,
  WORKSPACE_SYNCING_LEASE_MS,
  classifyWorkspaceError,
  invalidateWorkspace,
  mergeQuotaItems,
  parsePersistedPayload,
  type PersistedAccountPayload,
} from './workspace';

const TRAFFIC_WINDOW_SEC: Record<string, number> = {
  '1h': 3600,
  '6h': 6 * 3600,
  '24h': 24 * 3600,
  '7d': 7 * 86400,
  '30d': 30 * 86400,
};

const SUMMARY_WINDOW_SPEC: Record<string, { durationSec: number; gran: '1h' | '1d' }> = {
  '24h': { durationSec: 24 * 3600, gran: '1h' },
  '7d': { durationSec: 7 * 86400, gran: '1h' },
  '30d': { durationSec: 30 * 86400, gran: '1d' },
};

async function resolveStorageTarget(c: OpsContext) {
  const accountId = (c.req.query('accountId') ?? '').trim();
  if (!accountId) throw new ApiHttpError(400, 'missing_account', '缺少 accountId 参数');
  const acc = await getAccountRow(c.env.DB, accountId);
  if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
  const box = await resolveCryptoBox(c.env);
  const client = await buildOciClientForAccount(c.env, box, acc);
  const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
  return { acc, client, region, compartmentId: acc.compartment_ocid || acc.tenancy_ocid };
}

function trafficScope(accountId: string, raw: string | undefined, accounts: ReadonlyMap<string, unknown>) {
  if (!accountId && raw === undefined) return undefined;
  const ids = accountId ? [accountId] : [...new Set(raw!.split(',').map(id => id.trim()))];
  if (ids.some(id => !accounts.has(id))) {
    throw new ApiHttpError(404, 'not_found', '筛选范围包含无效账号，请刷新后重新选择');
  }
  return ids;
}

function foldTrafficSeries(
  inPts: Array<{ timestamp: string; value: number }>,
  outPts: Array<{ timestamp: string; value: number }>,
  stepSeconds: number,
) {
  const byTs = new Map<number, { ts: string; inBytes: number; outBytes: number }>();
  let totalInBytes = 0;
  let totalOutBytes = 0;

  const touch = (iso: string) => {
    const sec = Math.floor(Date.parse(iso) / 1000);
    let item = byTs.get(sec);
    if (!item) {
      item = { ts: new Date(sec * 1000).toISOString(), inBytes: 0, outBytes: 0 };
      byTs.set(sec, item);
    }
    return item;
  };

  for (const p of inPts) {
    touch(p.timestamp).inBytes += p.value;
    totalInBytes += p.value;
  }
  for (const p of outPts) {
    touch(p.timestamp).outBytes += p.value;
    totalOutBytes += p.value;
  }

  const keys = Array.from(byTs.keys()).sort((a, b) => a - b);
  let peakInBps = 0;
  let peakOutBps = 0;
  const points = keys.map((k) => {
    const pt = byTs.get(k)!;
    peakInBps = Math.max(peakInBps, (pt.inBytes * 8) / stepSeconds);
    peakOutBps = Math.max(peakOutBps, (pt.outBytes * 8) / stepSeconds);
    return pt;
  });

  return { points, totalInBytes, totalOutBytes, peakInBps, peakOutBps };
}

function runStorageValidation(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    throw new ApiHttpError(
      422,
      'invalid_volume_params',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export function registerStorageTrafficBillingRoutes(app: Hono<OpsAppEnv>): void {
  // 存储：引导卷与块存储卷
  app.get('/api/storage/boot-volumes', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveStorageTarget(c);
    const bootVolumes = await listBootVolumes(
      client,
      region,
      compartmentId,
      c.req.query('availabilityDomain')?.trim() || undefined,
    );
    return c.json({ bootVolumes });
  });

  app.patch('/api/storage/boot-volumes/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const id = c.req.param('id').trim();
    const body = await parseJsonBody<{
      displayName?: string;
      sizeInGbs?: number;
      sizeInGBs?: number;
      vpusPerGb?: number;
      vpusPerGB?: number;
    }>(c);
    const nextVpus = body.vpusPerGb ?? body.vpusPerGB;
    const nextSize = body.sizeInGbs ?? body.sizeInGBs;
    if (nextVpus !== undefined) runStorageValidation(() => validateBootVolumeVpus(nextVpus));
    if (nextSize !== undefined) {
      const cur = await getBootVolume(client, region, id);
      runStorageValidation(() => validateVolumeResize(cur.sizeInGBs, nextSize));
    }
    const job = await createJob(c.env, {
      kind: 'storage.update_boot_volume',
      title: `调整引导卷 (${id})`,
      accountId: acc.id,
      status: 'running',
      progress: 40,
    });
    const updated = await updateBootVolume(client, region, id, {
      displayName: body.displayName,
      sizeInGBs: nextSize,
      vpusPerGB: nextVpus,
    });
    await invalidateWorkspace(c.env.DB, acc.id);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '引导卷更新已提交',
      result: updated,
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'boot_volume_update',
      accountId: acc.id,
      target: id,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.get('/api/storage/volumes', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveStorageTarget(c);
    const volumes = await listVolumes(client, region, compartmentId);
    return c.json({ volumes });
  });

  app.patch('/api/storage/volumes/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const id = c.req.param('id').trim();
    const body = await parseJsonBody<{
      displayName?: string;
      sizeInGbs?: number;
      sizeInGBs?: number;
      vpusPerGb?: number;
      vpusPerGB?: number;
    }>(c);
    const nextVpus = body.vpusPerGb ?? body.vpusPerGB;
    const nextSize = body.sizeInGbs ?? body.sizeInGBs;
    if (nextVpus !== undefined) runStorageValidation(() => validateVpus(nextVpus));
    if (nextSize !== undefined) {
      const cur = await getVolume(client, region, id);
      runStorageValidation(() => validateVolumeResize(cur.sizeInGBs, nextSize));
    }
    const job = await createJob(c.env, {
      kind: 'storage.update_volume',
      title: `调整块存储卷 (${id})`,
      accountId: acc.id,
      status: 'running',
      progress: 40,
    });
    const updated = await updateVolume(client, region, id, {
      displayName: body.displayName,
      sizeInGBs: nextSize,
      vpusPerGB: nextVpus,
    });
    await invalidateWorkspace(c.env.DB, acc.id);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '块存储卷更新已提交',
      result: updated,
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_update',
      accountId: acc.id,
      target: id,
      detail: `size=${body.sizeInGbs ?? ''} vpu=${body.vpusPerGb ?? ''}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.delete('/api/storage/volumes/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client } = await resolveStorageTarget(c);
    const body = await parseJsonBody<{ confirm?: string; kind?: string; region?: string; expectedEtag?: string }>(c, true);
    const region = writeRegion(acc, c.req.query('region') || body.region);
    const rawKind = (c.req.query('kind') ?? body.kind ?? 'block').trim().toLowerCase();
    if (rawKind !== 'boot' && rawKind !== 'block') {
      throw new ApiHttpError(422, 'invalid_volume_kind', 'kind 仅支持 boot 或 block');
    }
    const id = c.req.param('id').trim();
    const confirm = (c.req.query('confirm') ?? body.confirm ?? '').trim();
    if (!confirm) {
      throw new ApiHttpError(400, 'confirm_required', '请回传卷名称以确认删除');
    }
    const boot = rawKind === 'boot';
    const volume = await guardedOci((boot ? getBootVolume : getVolume)(client, region, id));
    assertOwned(acc, id, volume);
    if (confirm !== (volume.displayName || volume.id)) {
      throw new ApiHttpError(409, 'volume_name_mismatch', '卷名称与确认词不符，请刷新后重新确认');
    }
    const ifMatch = c.req.header('If-Match')?.trim() || body.expectedEtag?.trim();
    if (ifMatch && volume.etag && ifMatch !== volume.etag.trim()) {
      throw versionConflict();
    }
    const attached = boot
      ? (await guardedOci(
          listBootVolumeAttachments(client, region, volume.compartmentId, volume.availabilityDomain, undefined, id),
        )).some((a) => a.bootVolumeId === id && a.lifecycleState !== 'DETACHED')
      : (await guardedOci(listVolumeAttachments(client, region, volume.compartmentId, undefined, id))).some(
          (a) => a.volumeId === id && a.lifecycleState !== 'DETACHED',
        );
    if (attached || volume.lifecycleState !== 'AVAILABLE') {
      throw new ApiHttpError(409, 'volume_in_use', '卷已挂载或状态已变化，无法删除，请刷新后核对');
    }
    await guardedOci((boot ? deleteBootVolume : deleteVolume)(client, region, id, ifMatch || volume.etag));
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_delete',
      accountId: acc.id,
      target: id,
      detail: `kind=${rawKind} region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  app.post('/api/storage/volumes/:id/detach', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const attachmentId = c.req.query('attachmentId')?.trim() || c.req.param('id').trim();
    await detachVolume(client, region, attachmentId);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_detach',
      accountId: acc.id,
      target: attachmentId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, notice: '数据盘已分离' });
  });

  app.post('/api/storage/volumes/:id/attach', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const body = await parseJsonBody<{ instanceId?: string; displayName?: string }>(c, true);
    const instanceId = body.instanceId?.trim() || c.req.query('instanceId')?.trim() || '';
    if (!instanceId) throw new ApiHttpError(400, 'missing_params', '缺少 instanceId');
    const volumeId = c.req.param('id').trim();
    const att = await attachVolume(client, region, instanceId, volumeId, body.displayName);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_attach',
      accountId: acc.id,
      target: volumeId,
      detail: `instanceId=${instanceId} region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, attachment: att, notice: '已挂载为数据盘' });
  });

  app.post('/api/storage/volumes/:id/backup', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const body = await parseJsonBody<{ displayName?: string; type?: 'FULL' | 'INCREMENTAL' }>(c, true);
    const volumeId = c.req.param('id').trim();
    const backup = await createBootVolumeBackup(client, region, {
      bootVolumeId: volumeId,
      displayName: body.displayName,
      type: body.type ?? 'FULL',
    });
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'boot_volume_backup_create',
      accountId: acc.id,
      target: volumeId,
      detail: `backupId=${backup.id} type=${body.type ?? 'FULL'} region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, backup }, 201);
  });

  app.post('/api/storage/boot-volume-attachments/detach', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const attachmentId = (c.req.query('attachmentId') ?? '').trim();
    if (!attachmentId) throw new ApiHttpError(400, 'missing_attachment', '缺少 attachmentId');
    await detachBootVolume(client, region, attachmentId);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'boot_volume_detach',
      accountId: acc.id,
      target: attachmentId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, notice: '引导卷已分离' });
  });

  app.post('/api/storage/boot-volume-attachments/attach', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const instanceId = (c.req.query('instanceId') ?? '').trim();
    const bootVolumeId = (c.req.query('bootVolumeId') ?? '').trim();
    if (!instanceId || !bootVolumeId) throw new ApiHttpError(400, 'missing_params', '缺少 instanceId 或 bootVolumeId');
    const attachment = await attachBootVolume(client, region, instanceId, bootVolumeId);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'boot_volume_attach',
      accountId: acc.id,
      target: bootVolumeId,
      detail: `instanceId=${instanceId} region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, attachment });
  });

  app.post('/api/storage/volume-attachments/attach', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const instanceId = (c.req.query('instanceId') ?? '').trim();
    const volumeId = (c.req.query('volumeId') ?? '').trim();
    if (!instanceId || !volumeId) throw new ApiHttpError(400, 'missing_params', '缺少 instanceId 或 volumeId');
    const attachment = await attachVolume(
      client,
      region,
      instanceId,
      volumeId,
      c.req.query('displayName')?.trim() || undefined,
    );
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_attach',
      accountId: acc.id,
      target: volumeId,
      detail: `instanceId=${instanceId} region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, attachment, notice: '卷已挂载为数据盘' });
  });

  app.post('/api/storage/volume-attachments/detach', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveStorageTarget(c);
    const attachmentId = (c.req.query('attachmentId') ?? '').trim();
    if (!attachmentId) throw new ApiHttpError(400, 'missing_attachment', '缺少 attachmentId');
    await detachVolume(client, region, attachmentId);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_detach',
      accountId: acc.id,
      target: attachmentId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, notice: '数据盘已分离' });
  });

  // 全局资源盘点摘要（/api/resources）
  app.get('/api/resources', requireAuth, async (c) => {
    const [accounts, instances] = await Promise.all([
      listAccounts(c.env.DB),
      queryInstances(c.env.DB),
    ]);
    return c.json({
      accounts: accounts.length,
      instances: instances.length,
      items: instances.map((i) => ({
        accountId: i.accountId,
        accountAlias: i.accountAlias,
        region: i.region,
        instanceId: i.id,
        displayName: i.displayName,
        shape: i.shape,
        lifecycleState: i.lifecycleState,
        publicIp: i.publicIp,
      })),
    });
  });

  // 跨账号配额（/api/quota，默认 D1 工作台快照缓存优先；refresh=true 遵循冷却、有界并发 <= 2、共享 SubrequestBudget(36) 并回写快照）
  app.get('/api/quota', requireAuth, async (c) => {
    const accountId = c.req.query('accountId')?.trim();
    const refreshRaw = (c.req.query('refresh') ?? '').trim().toLowerCase();
    const refresh = refreshRaw === 'true' || refreshRaw === '1';
    const all = await listAccounts(c.env.DB);
    const targets = all.filter((a) => a.enabled !== 0 && (!accountId || a.id === accountId));

    const snapMap = new Map<string, WorkspaceSnapshotRow>();
    if (accountId) {
      const snap = await getWorkspaceSnapshot(c.env.DB, accountId);
      if (snap) snapMap.set(accountId, snap);
    } else {
      const snaps = await listWorkspaceSnapshots(c.env.DB);
      for (const s of snaps) snapMap.set(s.account_id, s);
    }

    const box = await resolveCryptoBox(c.env);
    const now = runtimeNowMs();
    const budget = new SubrequestBudget(36);
    const QUOTA_UNCACHED_AD_MIN_BUDGET = 12;
    const activeReservations = new Set<{ reserved: number; startConsumed: number; localSpent: number }>();
    const availableUnreserved = () => {
      let reservedTotal = 0;
      for (const r of activeReservations) {
        reservedTotal += Math.max(0, r.reserved - r.localSpent);
      }
      return budget.remaining - reservedTotal;
    };

    type QuotaEntry = {
      accountId: string;
      region: string;
      items: Awaited<ReturnType<typeof fetchAccountQuotaItems>> | null;
      cached?: boolean;
      syncing?: boolean;
      pendingRefresh?: boolean;
      cooldownRemainingSec?: number;
      rateLimited?: boolean;
      error?: string;
      fetchedAt: string;
    };

    const quotas = new Array<QuotaEntry>(targets.length);
    let cursor = 0;
    const workerCount = Math.min(WORKSPACE_ACCOUNT_CONCURRENCY, Math.max(1, targets.length));

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const idx = cursor++;
          const acc = targets[idx]!;
          const home = acc.home_region || acc.default_region;
          const snap = snapMap.get(acc.id);
          const payload = parsePersistedPayload(snap?.payload_json);
          const sameCompartment = Boolean(
            payload && (!payload.compartmentOcid || payload.compartmentOcid === acc.compartment_ocid),
          );
          const cachedQuota = sameCompartment ? payload?.quota : undefined;

          if (!refresh) {
            if (cachedQuota?.some((q) => q.known)) {
              quotas[idx] = {
                accountId: acc.id,
                region: payload?.homeRegion || home,
                items: cachedQuota,
                cached: true,
                fetchedAt: new Date(snap!.quota_synced_at || snap!.synced_at || now).toISOString(),
              };
              continue;
            }
            // 全量后台预加载（未传 accountId 且未显式 refresh）若无快照，交由工作台主流程按节流策略拉取，绝不双倍轰炸 OCI
            if (!accountId) {
              quotas[idx] = {
                accountId: acc.id,
                region: home,
                items: null,
                cached: true,
                fetchedAt: new Date(now).toISOString(),
              };
              continue;
            }
          }

          // 遵循 workspace_snapshots 同步租约与 cooldown_until 冷却窗口，绝不绕过冷却双打 OCI
          if (snap && now < snap.cooldown_until) {
            const isSyncing = Boolean(payload?.syncLeaseUntil && now < payload.syncLeaseUntil);
            if (isSyncing) {
              quotas[idx] = {
                accountId: acc.id,
                region: (sameCompartment ? payload?.homeRegion : undefined) || home,
                items: cachedQuota ?? null,
                cached: true,
                syncing: true,
                fetchedAt: new Date(snap.quota_synced_at || snap.synced_at || now).toISOString(),
              };
              continue;
            }
            const cooldownRemainingSec = Math.max(1, Math.ceil((snap.cooldown_until - now) / 1000));
            quotas[idx] = {
              accountId: acc.id,
              region: (sameCompartment ? payload?.homeRegion : undefined) || home,
              items: cachedQuota ?? null,
              cached: true,
              cooldownRemainingSec,
              ...(snap.sync_state === 'cooldown' ? { rateLimited: true } : {}),
              fetchedAt: new Date(snap.quota_synced_at || snap.synced_at || now).toISOString(),
            };
            continue;
          }

          // 无缓存 AD 时单号 3-AD 配额探测实耗可达 11–17 次，预算门控提至 12（有缓存 AD 时 8）
          const initialKnownAds = sameCompartment ? payload?.regions?.[home]?.availabilityDomains : undefined;
          const requiredQuotaBudget =
            initialKnownAds && initialKnownAds.length >= 3
              ? WORKSPACE_MIN_QUOTA_BUDGET
              : QUOTA_UNCACHED_AD_MIN_BUDGET;

          // 预算门控：剩余未预留预算不足单号最小配额预算时返回 pendingRefresh=true，绝不占槽误锁 45s
          if (availableUnreserved() < requiredQuotaBudget) {
            quotas[idx] = {
              accountId: acc.id,
              region: (sameCompartment ? payload?.homeRegion : undefined) || home,
              items: cachedQuota ?? null,
              cached: true,
              pendingRefresh: true,
              fetchedAt: new Date(snap?.quota_synced_at || snap?.synced_at || now).toISOString(),
            };
            continue;
          }

          const reservation = {
            reserved: requiredQuotaBudget,
            startConsumed: budget.consumed,
            localSpent: 0,
          };
          activeReservations.add(reservation);
          const scopedBudget = new (class extends SubrequestBudget {
            override get consumed() {
              return budget.consumed;
            }
            override get remaining() {
              return budget.remaining;
            }
            override canSpend(cost = 1) {
              return budget.canSpend(cost);
            }
            override consume(cost = 1) {
              budget.consume(cost);
              reservation.localSpent += cost;
            }
          })(budget.limit);

          let slotClaimed = false;
          let slotSettled = false;
          try {
            // 原子抢占工作台探测租约槽，防止并发 /api/quota 与 /api/workspace/summary 双打 OCI 或竞态覆写快照
            slotClaimed = await claimWorkspaceProbeSlot(
              c.env.DB,
              acc.id,
              now,
              now + WORKSPACE_SYNCING_LEASE_MS,
            );
            if (!slotClaimed) {
              const latest = (await getWorkspaceSnapshot(c.env.DB, acc.id)) ?? snap;
              const latestPayload = parsePersistedPayload(latest?.payload_json);
              const latestSameComp = Boolean(
                latestPayload &&
                  (!latestPayload.compartmentOcid || latestPayload.compartmentOcid === acc.compartment_ocid),
              );
              const latestQuota = latestSameComp ? latestPayload?.quota : undefined;
              const isSyncing = Boolean(latestPayload?.syncLeaseUntil && now < latestPayload.syncLeaseUntil);
              if (isSyncing) {
                quotas[idx] = {
                  accountId: acc.id,
                  region: (latestSameComp ? latestPayload?.homeRegion : undefined) || home,
                  items: latestQuota ?? null,
                  cached: true,
                  syncing: true,
                  fetchedAt: new Date(latest?.quota_synced_at || latest?.synced_at || now).toISOString(),
                };
              } else if (latest && now < latest.cooldown_until) {
                const cooldownRemainingSec = Math.max(1, Math.ceil((latest.cooldown_until - now) / 1000));
                quotas[idx] = {
                  accountId: acc.id,
                  region: (latestSameComp ? latestPayload?.homeRegion : undefined) || home,
                  items: latestQuota ?? null,
                  cached: true,
                  cooldownRemainingSec,
                  ...(latest.sync_state === 'cooldown' ? { rateLimited: true } : {}),
                  fetchedAt: new Date(latest.quota_synced_at || latest.synced_at || now).toISOString(),
                };
              } else {
                quotas[idx] = {
                  accountId: acc.id,
                  region: (latestSameComp ? latestPayload?.homeRegion : undefined) || home,
                  items: latestQuota ?? null,
                  cached: true,
                  fetchedAt: new Date(latest?.quota_synced_at || latest?.synced_at || now).toISOString(),
                };
              }
              continue;
            }

            // 抢锁后重新读取最新快照再合并，避免覆写并发刚落库的全量区域清单
            const freshSnap = (await getWorkspaceSnapshot(c.env.DB, acc.id)) ?? snap;
            const freshPayload = parsePersistedPayload(freshSnap?.payload_json);
            const freshSameComp = Boolean(
              freshPayload &&
                (!freshPayload.compartmentOcid || freshPayload.compartmentOcid === acc.compartment_ocid),
            );
            const freshCachedQuota = freshSameComp ? freshPayload?.quota : undefined;
            const knownAds = freshSameComp ? freshPayload?.regions?.[home]?.availabilityDomains : undefined;

            let rateLimited = false;
            let budgetHit = false;
            const client = await buildOciClientForAccount(c.env, box, acc, {
              maxConcurrency: WORKSPACE_OCI_CONCURRENCY,
              subrequestBudget: scopedBudget,
              timeoutMs: WORKSPACE_QUOTA_TIMEOUT_MS,
              maxRetries: 0,
            });
            const items = await fetchAccountQuotaItems(client, acc, home, {
              availabilityDomains: knownAds && knownAds.length >= 3 ? knownAds : undefined,
              shouldStop: () => rateLimited || budgetHit || !budget.canSpend(1),
              onError: (err) => {
                if (err instanceof OciSubrequestBudgetError) {
                  budgetHit = true;
                } else if (classifyWorkspaceError(err) === 'rate_limit') {
                  rateLimited = true;
                }
              },
            });

            const hitBudget = budgetHit || items.some((q) => q.error === 'skipped_stopped');
            const hasFreshKnown = items.some((q) => q.known);

            // 中途撞子请求预算且无新增 known 配额：立即释放租约槽并返回 pendingRefresh=true，绝不误锁 45s 冷却
            if (hitBudget && !hasFreshKnown && !rateLimited) {
              await releaseWorkspaceProbeSlot(c.env.DB, acc.id, now).catch(() => undefined);
              slotSettled = true;
              quotas[idx] = {
                accountId: acc.id,
                region: (freshSameComp ? freshPayload?.homeRegion : undefined) || home,
                items: freshCachedQuota ?? null,
                cached: true,
                pendingRefresh: true,
                fetchedAt: new Date(freshSnap?.quota_synced_at || freshSnap?.synced_at || now).toISOString(),
              };
              continue;
            }

            const mergedQuota = mergeQuotaItems(freshCachedQuota, items) ?? items;
            const date = new Date(now);
            const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
            const basePayload: PersistedAccountPayload =
              freshSameComp && freshPayload
                ? { ...freshPayload, quota: mergedQuota, syncLeaseUntil: 0 }
                : {
                    v: 1,
                    compartmentOcid: acc.compartment_ocid,
                    homeRegion: home,
                    month,
                    regions: {},
                    quota: mergedQuota,
                    rateLimitStreak: 0,
                    dirty: true, // 未探测过区域清单时保持 dirty=true，避免阻断后续工作台首探
                    authError: '',
                    syncLeaseUntil: 0,
                  };
            if (rateLimited) {
              basePayload.rateLimitStreak = (basePayload.rateLimitStreak ?? 0) + 1;
            }

            // 若因预算截断仅拿回部分配额（非 OCI 429 限流），不锁 45s 冷却并标记 pendingRefresh=true 供下轮补全
            const nextCooldownUntil = rateLimited
              ? now + WORKSPACE_RATE_LIMIT_COOLDOWN_MS
              : hitBudget
                ? 0
                : now + WORKSPACE_NORMAL_COOLDOWN_MS;
            const nextRow: WorkspaceSnapshotRow = {
              account_id: acc.id,
              payload_json: JSON.stringify(basePayload),
              synced_at: freshSameComp ? (freshSnap?.synced_at ?? 0) : 0,
              quota_synced_at: hasFreshKnown ? now : (freshSameComp ? (freshSnap?.quota_synced_at ?? 0) : 0),
              last_attempt_at: now,
              cooldown_until: nextCooldownUntil,
              sync_warning: rateLimited
                ? 'OCI 配额查询触发限流，已自动进入冷却保护'
                : (freshSameComp ? (freshSnap?.sync_warning ?? '') : ''),
              sync_state: rateLimited ? 'cooldown' : (freshSameComp ? (freshSnap?.sync_state ?? 'cached') : 'cached'),
            };
            // 乐观围栏回写（传 fencingLastAttemptAt = now）：若探测期间触发 invalidateWorkspace，绝不覆盖 dirty=true 与 cooldown_until=0
            await saveWorkspaceSnapshot(c.env.DB, nextRow, now);
            slotSettled = true;

            quotas[idx] = {
              accountId: acc.id,
              region: home,
              items: mergedQuota,
              cached: false,
              ...(hitBudget && !rateLimited ? { pendingRefresh: true } : {}),
              ...(rateLimited ? { rateLimited: true } : {}),
              fetchedAt: new Date(now).toISOString(),
            };
          } catch (err) {
            if (slotClaimed && !slotSettled) {
              await releaseWorkspaceProbeSlot(c.env.DB, acc.id, now).catch(() => undefined);
              slotSettled = true;
            }
            if (err instanceof OciSubrequestBudgetError) {
              quotas[idx] = {
                accountId: acc.id,
                region: home,
                items: cachedQuota ?? null,
                cached: true,
                pendingRefresh: true,
                fetchedAt: new Date(snap?.quota_synced_at || snap?.synced_at || now).toISOString(),
              };
            } else {
              quotas[idx] = {
                accountId: acc.id,
                region: home,
                items: cachedQuota ?? null,
                error: err instanceof Error ? err.message : String(err),
                fetchedAt: new Date(now).toISOString(),
              };
            }
          } finally {
            if (slotClaimed && !slotSettled) {
              await releaseWorkspaceProbeSlot(c.env.DB, acc.id, now).catch(() => undefined);
            }
            activeReservations.delete(reservation);
          }
        }
      }),
    );

    return c.json({ quotas });
  });

  // 分钟级多粒度流量监控（支持空 instanceId 全量/账号级聚合与空库 200 空点集）
  app.get('/api/traffic/series', requireAuth, async (c) => {
    const accountId = (c.req.query('accountId') ?? '').trim();
    const region = normalizeRegion(c.req.query('region') || '');
    const instanceId = (c.req.query('instanceId') ?? '').trim();
    const granularity = (c.req.query('granularity') ?? '5m').trim();
    const window = (c.req.query('window') ?? '24h').trim();

    const granStep = getTrafficGranularityStep(granularity);
    if (!granStep) {
      throw new ApiHttpError(422, 'invalid_granularity', 'granularity 仅支持 1m、5m、1h、1d');
    }
    const winSec = TRAFFIC_WINDOW_SEC[window];
    if (!winSec) {
      throw new ApiHttpError(422, 'invalid_window', 'window 仅支持 1h、6h、24h、7d、30d');
    }

    const now = new Date();
    const start = new Date(now.getTime() - winSec * 1000);
    const box = await resolveCryptoBox(c.env);

    // 聚合模式（instanceId 为空）
    if (!instanceId) {
      const accounts = await listAccounts(c.env.DB);
      const accMap = new Map(accounts.map((a) => [a.id, a]));
      const instances = await queryInstances(c.env.DB, {
        accountIds: trafficScope(accountId, c.req.query('accountIds'), accMap),
        regions: region ? [region] : undefined,
      });

      if (instances.length === 0) {
        return c.json({
          accountId,
          region,
          instanceId: '',
          granularity,
          window,
          points: [],
          totalInBytes: 0,
          totalOutBytes: 0,
          peakInBps: 0,
          peakOutBps: 0,
        });
      }

      const budget = new SubrequestBudget(36);
      const allIn: Array<{ timestamp: string; value: number }> = [];
      const allOut: Array<{ timestamp: string; value: number }> = [];
      for (const inst of instances) {
        if (!budget.canSpend(2)) break;
        const acc = accMap.get(inst.accountId);
        if (!acc) continue;
        const client = await buildOciClientForAccount(c.env, box, acc, {
          subrequestBudget: budget,
          maxRetries: 0,
        });
        const comp = inst.compartmentId || acc.compartment_ocid || acc.tenancy_ocid;
        let vnics = inst.vnicId ? [inst.vnicId] : [];
        if (vnics.length === 0 && budget.canSpend(1)) {
          const atts = await listVnicAttachments(client, inst.region, comp, inst.id).catch(() => []);
          vnics = atts.filter((a) => a.vnicId && a.lifecycleState !== 'ATTACHING').map((a) => a.vnicId);
        }
        if (vnics.length === 0 || !budget.canSpend(2)) continue;
        const res = await queryVnicTrafficDatapoints(
          client,
          inst.region,
          comp,
          vnics.slice(0, 1),
          granStep.mqlInterval,
          start,
          now,
        );
        allIn.push(...res.inPoints);
        allOut.push(...res.outPoints);
      }

      const folded = foldTrafficSeries(allIn, allOut, granStep.stepSeconds);
      return c.json({
        accountId,
        region,
        instanceId: '',
        granularity,
        window,
        ...folded,
      });
    }

    // 单实例模式
    const cached = await getInstanceRow(c.env.DB, instanceId);
    const resolvedAccId = accountId || cached?.account_id || '';
    if (!resolvedAccId) throw new ApiHttpError(422, 'missing_account_id', '缺少 accountId 参数');
    const acc = await getAccountRow(c.env.DB, resolvedAccId);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const resolvedRegion = region || cached?.region || acc.default_region;
    const comp = cached?.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;
    const client = await buildOciClientForAccount(c.env, box, acc, {
      subrequestBudget: new SubrequestBudget(30),
      maxRetries: 0,
      timeoutMs: 8_000,
    });

    const atts = await listVnicAttachments(client, resolvedRegion, comp, instanceId);
    const vnics = atts.filter((a) => a.vnicId && a.lifecycleState !== 'ATTACHING').map((a) => a.vnicId);
    if (vnics.length === 0 && cached?.vnic_id) vnics.push(cached.vnic_id);

    const res = await queryVnicTrafficDatapoints(
      client,
      resolvedRegion,
      comp,
      vnics,
      granStep.mqlInterval,
      start,
      now,
    );
    if (res.total > 0 && res.failed === res.total) {
      throw new ApiHttpError(502, 'oci_error', res.firstError);
    }
    const folded = foldTrafficSeries(res.inPoints, res.outPoints, granStep.stepSeconds);
    return c.json({
      accountId: acc.id,
      region: resolvedRegion,
      instanceId,
      granularity,
      window,
      ...folded,
      ...(res.failed > 0 ? { error: res.firstError } : {}),
    });
  });

  app.get('/api/traffic/summary', requireAuth, async (c) => {
    const accountId = (c.req.query('accountId') ?? '').trim();
    const window = (c.req.query('window') ?? '30d').trim();
    const spec = SUMMARY_WINDOW_SPEC[window];
    if (!spec) throw new ApiHttpError(422, 'invalid_window', 'window 仅支持 24h、7d、30d');

    const accounts = await listAccounts(c.env.DB);
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const instances = await queryInstances(c.env.DB, {
      accountIds: trafficScope(accountId, c.req.query('accountIds'), accMap),
    });

    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(36);
    const now = new Date();
    const start = new Date(now.getTime() - spec.durationSec * 1000);

    let totalInBytes = 0;
    let totalOutBytes = 0;
    const items: Array<{
      accountId: string;
      accountName: string;
      region: string;
      instanceId: string;
      instanceName: string;
      inBytes: number;
      outBytes: number;
    }> = [];

    for (const inst of instances) {
      const acc = accMap.get(inst.accountId);
      if (!acc) continue;
      let inBytes = 0;
      let outBytes = 0;
      if (budget.canSpend(2)) {
        try {
          const client = await buildOciClientForAccount(c.env, box, acc, {
            subrequestBudget: budget,
            maxRetries: 0,
          });
          const comp = inst.compartmentId || acc.compartment_ocid || acc.tenancy_ocid;
          let vnics = inst.vnicId ? [inst.vnicId] : [];
          if (vnics.length === 0 && budget.canSpend(1)) {
            const atts = await listVnicAttachments(client, inst.region, comp, inst.id).catch(() => []);
            vnics = atts.filter((a) => a.vnicId && a.lifecycleState !== 'ATTACHING').map((a) => a.vnicId);
          }
          if (vnics.length > 0 && budget.canSpend(2)) {
            const res = await queryVnicTrafficDatapoints(
              client,
              inst.region,
              comp,
              vnics.slice(0, 1),
              spec.gran,
              start,
              now,
            );
            inBytes = res.inPoints.reduce((s, p) => s + p.value, 0);
            outBytes = res.outPoints.reduce((s, p) => s + p.value, 0);
          }
        } catch {
          // 单台实例查询失败不拖垮全局汇总
        }
      }
      totalInBytes += inBytes;
      totalOutBytes += outBytes;
      items.push({
        accountId: inst.accountId,
        accountName: acc.alias,
        region: inst.region,
        instanceId: inst.id,
        instanceName: inst.displayName,
        inBytes,
        outBytes,
      });
    }

    items.sort((a, b) => b.outBytes - a.outBytes || a.instanceName.localeCompare(b.instanceName));
    return c.json({
      window,
      totalInBytes,
      totalOutBytes,
      freeQuotaBytes: FREE_EGRESS_QUOTA_BYTES,
      items,
    });
  });

  // 账单（兼容 /api/billing 与 /api/billing/summary，共享 SubrequestBudget(36) 与 8s 超时）
  const billingListHandler = async (c: OpsContext) => {
    const accounts = await listAccounts(c.env.DB);
    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(36);
    const now = new Date();
    const thisMonthStart = alignMonthUtc(now);
    const lastMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const tomorrow = new Date(alignDayUtc(now).getTime() + 86400 * 1000);

    const summaries: Array<{
      accountId: string;
      status: 'ok' | 'free' | 'no_permission' | 'disabled' | 'budget_skipped' | 'error';
      currency: string;
      thisMonth: number;
      lastMonth: number;
      region: string;
      error?: string;
      fetchedAt: string;
    }> = [];
    const byCurrency = new Map<string, { currency: string; thisMonth: number; lastMonth: number; accounts: number }>();
    let countedAccounts = 0;
    let noPermissionCount = 0;

    for (const acc of accounts) {
      const region = acc.home_region || acc.default_region;
      if (acc.enabled === 0) {
        summaries.push({
          accountId: acc.id,
          status: 'disabled',
          currency: '',
          thisMonth: 0,
          lastMonth: 0,
          region,
          fetchedAt: now.toISOString(),
        });
        continue;
      }
      if (!budget.canSpend(1)) {
        summaries.push({
          accountId: acc.id,
          status: 'budget_skipped',
          currency: '',
          thisMonth: 0,
          lastMonth: 0,
          region,
          error: '本轮账单查询子请求预算已达上限，请按单账号查看明细',
          fetchedAt: now.toISOString(),
        });
        continue;
      }
      try {
        const client = await buildOciClientForAccount(c.env, box, acc, {
          subrequestBudget: budget,
          maxRetries: 0,
          timeoutMs: 8_000,
        });
        const items = await summarizeUsage(client, {
          region,
          start: lastMonthStart,
          end: tomorrow,
          granularity: 'MONTHLY',
          queryType: 'COST',
          maxPages: 5,
        });
        let thisMonth = 0;
        let lastMonth = 0;
        let currency = '';
        for (const it of items) {
          const amt = it.computedAmount ?? 0;
          if (!currency && it.currency) currency = it.currency;
          if (Date.parse(it.timeUsageStarted) >= thisMonthStart.getTime()) {
            thisMonth += amt;
          } else {
            lastMonth += amt;
          }
        }
        const status = thisMonth === 0 && lastMonth === 0 ? 'free' : 'ok';
        countedAccounts++;
        summaries.push({
          accountId: acc.id,
          status,
          currency,
          thisMonth,
          lastMonth,
          region,
          fetchedAt: now.toISOString(),
        });
        if (currency) {
          const agg = byCurrency.get(currency) ?? { currency, thisMonth: 0, lastMonth: 0, accounts: 0 };
          agg.thisMonth += thisMonth;
          agg.lastMonth += lastMonth;
          agg.accounts += 1;
          byCurrency.set(currency, agg);
        }
      } catch (err) {
        if (err instanceof OciSubrequestBudgetError) {
          summaries.push({
            accountId: acc.id,
            status: 'budget_skipped',
            currency: '',
            thisMonth: 0,
            lastMonth: 0,
            region,
            error: '本轮账单查询子请求预算已达上限，请按单账号查看明细',
            fetchedAt: now.toISOString(),
          });
        } else if (isOciApiError(err) && (err.status === 403 || err.status === 404)) {
          noPermissionCount++;
          summaries.push({
            accountId: acc.id,
            status: 'no_permission',
            currency: '',
            thisMonth: 0,
            lastMonth: 0,
            region,
            error: err.message,
            fetchedAt: now.toISOString(),
          });
        } else {
          summaries.push({
            accountId: acc.id,
            status: 'error',
            currency: '',
            thisMonth: 0,
            lastMonth: 0,
            region,
            error: err instanceof Error ? err.message : String(err),
            fetchedAt: now.toISOString(),
          });
        }
      }
    }

    return c.json({
      summaries,
      totals: Array.from(byCurrency.values()),
      countedAccounts,
      noPermissionCount,
      notice: '账单数据来自 OCI Usage API（不同币种分列合计）',
    });
  };
  app.get('/api/billing', requireAuth, billingListHandler);
  app.get('/api/billing/summary', requireAuth, billingListHandler);

  app.get('/api/billing/:id', requireAuth, async (c) => {
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const days = Math.min(Math.max(Number(c.req.query('days') ?? 30), 1), 90);
    const region = acc.home_region || acc.default_region;
    const now = new Date();
    const end = new Date(alignDayUtc(now).getTime() + 86400 * 1000);
    const start = new Date(end.getTime() - days * 86400 * 1000);
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      subrequestBudget: new SubrequestBudget(10),
      maxRetries: 0,
      timeoutMs: 8_000,
    });

    const items = await summarizeUsage(client, {
      region,
      start,
      end,
      granularity: 'DAILY',
      queryType: 'COST',
      groupBy: ['service'],
    });
    let total = 0;
    let currency = '';
    const byDay = new Map<string, number>();
    const bySvc = new Map<string, { key: string; amount: number; quantity: number; unit: string }>();
    for (const it of items) {
      const amt = it.computedAmount ?? 0;
      const qty = it.computedQuantity ?? 0;
      total += amt;
      if (!currency && it.currency) currency = it.currency;
      const day = it.timeUsageStarted.slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + amt);
      const svc = it.service || 'Other';
      const cur = bySvc.get(svc) ?? { key: svc, amount: 0, quantity: 0, unit: it.unit ?? '' };
      cur.amount += amt;
      cur.quantity += qty;
      bySvc.set(svc, cur);
    }

    return c.json({
      accountId: acc.id,
      status: total === 0 ? 'free' : 'ok',
      currency,
      region,
      start: start.toISOString(),
      end: end.toISOString(),
      days,
      total,
      series: Array.from(byDay.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, amount]) => ({ date, amount })),
      services: Array.from(bySvc.values()),
      regions: null,
      usage: null,
      skus: null,
      fetchedAt: now.toISOString(),
    });
  });

  app.get('/api/billing/:id/egress', requireAuth, async (c) => {
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const region = acc.home_region || acc.default_region;
    const now = new Date();
    const start = alignMonthUtc(now);
    const end = new Date(alignDayUtc(now).getTime() + 86400 * 1000);
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);

    const items = await summarizeUsage(client, {
      region,
      start,
      end,
      granularity: 'DAILY',
      queryType: 'USAGE',
      groupBy: ['skuName'],
    });
    let usedGb = 0;
    let amount = 0;
    let currency = '';
    const byDay = new Map<string, number>();
    for (const it of items) {
      const name = (it.skuName ?? '').toLowerCase();
      if (!name.includes('outbound') && !name.includes('egress')) continue;
      const qty = it.computedQuantity ?? 0;
      usedGb += qty;
      amount += it.computedAmount ?? 0;
      if (!currency && it.currency) currency = it.currency;
      const day = it.timeUsageStarted.slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + qty);
    }

    return c.json({
      accountId: acc.id,
      status: 'ok',
      region,
      month: start.toISOString().slice(0, 7),
      usedGb,
      freeGb: 10240,
      unit: 'GB',
      series: Array.from(byDay.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, gb]) => ({ date, gb })),
      amount,
      currency,
      fetchedAt: now.toISOString(),
    });
  });
}
