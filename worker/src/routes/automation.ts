import type { Hono } from 'hono';
import { newId } from '../crypto';
import { writeAudit } from '../db';
import {
  ApiHttpError,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAuth,
  requireDangerTotp,
  resolveCryptoBox,
  type OpsAppEnv,
} from '../middleware';
import {
  OciSubrequestBudgetError,
  SubrequestBudget,
  createCapacityReport,
  listAvailabilityDomains,
  listShapes,
  normalizeRegion,
  type OciClient,
} from '../oci';
import { buildOciClientForAccount, getAccountRow, type AccountRow } from '../services/accountsvc';
import {
  claimAutomationTaskForRun,
  createAutomationTask,
  getAutomationTaskRow,
  getRegionOciCidrs,
  listAutomationTasks,
  normalizeAutomationSpec,
  rowToAutomationDto,
  runAutomationTaskOnce,
  validateAutomationInterval,
  type AutomationTaskKind,
} from '../services/autosvc';
import {
  CAPACITY_PROBE_INTERVAL_SEC,
  DEFAULT_HUNT_INTERVAL_SEC,
  MIN_HUNT_INTERVAL_SEC,
  WARN_HUNT_INTERVAL_SEC,
  capacityStatusText,
  cloneHuntTaskRow,
  huntTarget,
  MAX_HUNT_TARGET,
  toggleHunt,
  type HuntSpec,
  createHuntTaskRow,
  getHuntTaskRow,
  listHuntTasks,
  normalizeHuntInterval,
  resolveDefaultUbuntuImage,
  rowToCapacityDto,
  rowToHuntDto,
  runHuntTaskOnce,
  shortAdName,
  type CapacityWatchRow,
} from '../services/huntsvc';
import { getInstanceRow } from '../services/instancesvc';
import { runtimeNowSec } from '../services/runtime';

interface CreateHuntBody extends Partial<HuntSpec> {
  targetCount?: number;
  target_count?: number;
  ocpu?: number;
  memoryGb?: number;
  memoryInGBs?: number;
  bootVolumeVpus?: number;
  intervalSec?: number;
  availabilityDomain?: string;
  ad?: string;
  accountId?: string;
  region?: string;
  name?: string;
  availabilityDomains?: string[];
  intervalSeconds?: number;
  maxAttempts?: number;
  expiresInHours?: number;
  precheckCapacity?: boolean;
}

function huntAds(input: CreateHuntBody) {
  const ads = input.availabilityDomains ?? [input.availabilityDomain ?? input.ad ?? ''];
  if (!Array.isArray(ads) || ads.some(ad => typeof ad !== 'string')) {
    throw new ApiHttpError(422, 'invalid_ads', '可用域必须是字符串数组');
  }
  return ads.map(s => s.trim()).filter(Boolean);
}

function huntSpec(input: CreateHuntBody, imageId: string): HuntSpec {
  return {
    displayName: input.displayName!.trim(),
    shape: input.shape!.trim(),
    ocpus: input.ocpus ?? input.ocpu ?? 0,
    memoryInGbs: input.memoryInGbs ?? input.memoryInGBs ?? input.memoryGb ?? 0,
    baselineOcpuUtilization: input.baselineOcpuUtilization,
    imageId,
    bootVolumeGb: input.bootVolumeGb,
    vpu: input.vpu ?? input.bootVolumeVpus,
    subnetId: input.subnetId?.trim() || undefined,
    autoCreateNetwork: input.autoCreateNetwork,
    assignPublicIp: input.assignPublicIp !== false,
    enableIpv6: input.enableIpv6,
    sshPublicKey: input.sshPublicKey,
    cloudInit: input.cloudInit,
  };
}

export function registerAutomationAndHuntRoutes(app: Hono<OpsAppEnv>): void {
  // OCI 官方公网 CIDR 段库（D1 缓存 6 小时）
  app.get('/api/oci-cidrs', requireAuth, async (c) => {
    const region = (c.req.query('region') ?? '').trim();
    if (!region) throw new ApiHttpError(400, 'missing_region', '缺少 region 查询参数');
    const res = await getRegionOciCidrs(c.env.DB, region);
    return c.json(res);
  });

  /* ---------- 抢机任务（/api/hunt） ---------- */

  app.get('/api/hunt', requireAuth, async (c) => {
    const tasks = await listHuntTasks(c.env.DB);
    return c.json({
      tasks: tasks.map(rowToHuntDto),
      limits: {
        maxTargetCount: MAX_HUNT_TARGET,
        minIntervalSeconds: MIN_HUNT_INTERVAL_SEC,
        defaultIntervalSeconds: DEFAULT_HUNT_INTERVAL_SEC,
        warnIntervalSeconds: WARN_HUNT_INTERVAL_SEC,
      },
    });
  });

  app.get('/api/hunt/:id', requireAuth, async (c) => {
    const row = await getHuntTaskRow(c.env.DB, c.req.param('id'));
    if (!row) throw new ApiHttpError(404, 'not_found', '抢机任务不存在');
    return c.json({ task: rowToHuntDto(row) });
  });

  app.post('/api/hunt/:id/clone', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const source = await getHuntTaskRow(c.env.DB, c.req.param('id'));
    if (!source) throw new ApiHttpError(404, 'not_found', '抢机任务不存在');
    const body = await parseJsonBody<{
      targetCount?: number; target_count?: number; displayName?: string; startImmediately?: boolean;
    }>(c, true);
    const task = await cloneHuntTaskRow(c.env.DB, source, body, {
      sourceId: source.id, userId: c.get('user')!.id, ip: getClientIp(c),
    });
    return c.json({ task: rowToHuntDto(task) }, 201);
  });

  app.post('/api/hunt', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<CreateHuntBody>(c);
    const targetCount = huntTarget(body);

    if (
      typeof body.accountId !== 'string' || !body.accountId.trim() ||
      typeof body.shape !== 'string' || !body.shape.trim() ||
      typeof body.displayName !== 'string' || !body.displayName.trim() ||
      (body.name !== undefined && typeof body.name !== 'string') ||
      (body.imageId !== undefined && typeof body.imageId !== 'string') ||
      (body.subnetId !== undefined && body.subnetId !== null && typeof body.subnetId !== 'string')
    ) {
      throw new ApiHttpError(400, 'missing_fields', 'accountId、displayName 与 shape 为必填字符串项');
    }
    if (!body.subnetId?.trim() && !body.autoCreateNetwork) {
      throw new ApiHttpError(422, 'missing_subnet', '未指定 subnetId 时必须启用 autoCreateNetwork');
    }

    const acc = await getAccountRow(c.env.DB, body.accountId.trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(body.region || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;

    let imageId = (body.imageId ?? '').trim();
    if (!imageId) {
      imageId = await resolveDefaultUbuntuImage(client, comp, region, body.shape.trim());
    }

    const ads = huntAds(body);
    const interval = normalizeHuntInterval(body.intervalSeconds ?? body.intervalSec);
    const task = await createHuntTaskRow(c.env.DB, {
      accountId: acc.id,
      region,
      name: (body.name ?? body.displayName).trim(),
      targetCount,
      spec: huntSpec(body, imageId),
      ads,
      intervalSeconds: interval,
      precheckCapacity: body.precheckCapacity !== false,
      maxAttempts: body.maxAttempts ?? 0,
      expiresInHours: body.expiresInHours ?? 0,
    });

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'hunt_create',
      accountId: acc.id,
      target: task.name,
      detail: `shape=${body.shape} region=${region} interval=${interval}s`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json(
      {
        task: rowToHuntDto(task),
        notice:
          interval < WARN_HUNT_INTERVAL_SEC
            ? `抢机任务已启动（间隔低于 ${WARN_HUNT_INTERVAL_SEC} 秒可能触发 OCI 限流）`
            : '抢机任务已启动',
      },
      201,
    );
  });

  // 批量抢机（留空 imageId 自动解析最新 Canonical Ubuntu 镜像；请求内按 (accountId, region, ad, shape) 缓存解析并注入共享 SubrequestBudget(36)）
  app.post('/api/hunt/batch', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{ items?: CreateHuntBody[] }>(c);
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) throw new ApiHttpError(422, 'empty_items', 'items 不能为空');
    if (items.length > 50) throw new ApiHttpError(422, 'too_many_items', '单次批量抢机最多提交 50 条');

    const budget = new SubrequestBudget(36);
    const accountCache = new Map<string, AccountRow | null>();
    const clientCache = new Map<string, OciClient>();
    const adCache = new Map<string, string>();
    const shapesCache = new Map<string, Set<string>>();
    const imageCache = new Map<string, string>();

    const created = [];
    const errors: Array<{ index: number; accountId: string; code: string; error: string }> = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item.accountId !== 'string' || typeof item.shape !== 'string' ||
          typeof item.displayName !== 'string' || (item.subnetId != null && typeof item.subnetId !== 'string')) {
        errors.push({ index: i, accountId: '', code: 'missing_fields', error: '请检查账号、规格、实例名和子网' });
        continue;
      }
      const accountId = (item.accountId ?? '').trim();
      const shape = (item.shape ?? '').trim();
      const displayName = (item.displayName ?? '').trim();
      if (!accountId || !shape || !displayName) {
        errors.push({
          index: i,
          accountId,
          code: 'missing_fields',
          error: 'accountId、displayName 与 shape 均为必填项',
        });
        continue;
      }
      if (!item.subnetId?.trim() && !item.autoCreateNetwork) {
        errors.push({
          index: i,
          accountId,
          code: 'missing_subnet',
          error: '未指定 subnetId 时必须启用 autoCreateNetwork',
        });
        continue;
      }

      try {
        let acc = accountCache.get(accountId);
        if (acc === undefined) {
          acc = await getAccountRow(c.env.DB, accountId);
          accountCache.set(accountId, acc);
        }
        if (!acc) {
          errors.push({ index: i, accountId, code: 'account_not_found', error: '目标账号不存在' });
          continue;
        }
        const targetCount = huntTarget(item);
        let client = clientCache.get(acc.id);
        if (!client) {
          client = await buildOciClientForAccount(c.env, box, acc, {
            subrequestBudget: budget,
            maxRetries: 0,
            timeoutMs: 8_000,
          });
          clientCache.set(acc.id, client);
        }
        const region = normalizeRegion(item.region || '') || acc.default_region;
        const comp = acc.compartment_ocid || acc.tenancy_ocid;

        const ads = huntAds(item);
        let checkAd = ads[0] ?? '';
        if (!checkAd) {
          const adKey = `${acc.id}|${region}`;
          let cachedAd = adCache.get(adKey);
          if (!cachedAd) {
            const adList = await listAvailabilityDomains(client, region, comp);
            if (adList.length === 0) throw new Error('当前区域未返回可用域');
            cachedAd = adList[0]!.name;
            adCache.set(adKey, cachedAd);
          }
          checkAd = cachedAd;
        }

        const shapeKey = `${acc.id}|${region}|${checkAd}`;
        let shapeSet = shapesCache.get(shapeKey);
        if (!shapeSet) {
          const shapes = await listShapes(client, region, comp, checkAd);
          shapeSet = new Set(shapes.map((s) => s.shape));
          shapesCache.set(shapeKey, shapeSet);
        }
        if (!shapeSet.has(shape)) {
          errors.push({ index: i, accountId: acc.id, code: 'invalid_shape', error: `可用域不支持规格 ${shape}` });
          continue;
        }

        let imageId = (item.imageId ?? '').trim();
        if (!imageId) {
          const imgKey = `${acc.id}|${region}|${shape}`;
          let cachedImg = imageCache.get(imgKey);
          if (!cachedImg) {
            cachedImg = await resolveDefaultUbuntuImage(client, comp, region, shape);
            imageCache.set(imgKey, cachedImg);
          }
          imageId = cachedImg;
        }

        const task = await createHuntTaskRow(c.env.DB, {
          accountId: acc.id,
          region,
          name: (item.name ?? displayName).trim(),
          targetCount,
          spec: huntSpec(item, imageId),
          ads,
          intervalSeconds: normalizeHuntInterval(item.intervalSeconds ?? item.intervalSec),
          precheckCapacity: item.precheckCapacity !== false,
          maxAttempts: item.maxAttempts ?? 0,
          expiresInHours: item.expiresInHours ?? 0,
        });

        await writeAudit(c.env.DB, {
          userId: user.id,
          actorKind: 'session',
          action: 'hunt_batch_create',
          accountId: acc.id,
          target: task.name,
          detail: `shape=${shape} region=${region}`,
          ip: getClientIp(c),
          result: 'ok',
        });
        created.push(rowToHuntDto(task));
      } catch (err) {
        if (err instanceof OciSubrequestBudgetError) {
          errors.push({
            index: i,
            accountId,
            code: 'budget_exceeded',
            error: '本轮批量抢机子请求预算已达上限，请缩小批次或分批提交',
          });
        } else {
          errors.push({
            index: i,
            accountId,
            code: err instanceof ApiHttpError ? err.code : 'create_failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return c.json({ created, items: created, tasks: created, errors });
  });

  app.patch('/api/hunt/:id', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const existing = await getHuntTaskRow(c.env.DB, id);
    if (!existing) throw new ApiHttpError(404, 'not_found', '抢机任务不存在');
    const body = await parseJsonBody<{
      intervalSeconds?: number;
      precheckCapacity?: boolean;
      maxAttempts?: number;
      state?: string;
    }>(c);
    if (body.state !== undefined && body.state !== 'paused' && body.state !== 'running') {
      throw new ApiHttpError(422, 'invalid_state', 'state 仅允许修改为 paused 或 running');
    }
    const now = runtimeNowSec();
    const nextInterval =
      body.intervalSeconds !== undefined
        ? normalizeHuntInterval(body.intervalSeconds)
        : existing.interval_seconds;
    const nextPrecheck =
      body.precheckCapacity !== undefined ? (body.precheckCapacity ? 1 : 0) : existing.precheck_capacity;
    const nextMax =
      body.maxAttempts !== undefined ? Math.max(0, Math.trunc(body.maxAttempts)) : existing.max_attempts;
    const nextState = body.state === 'paused' || body.state === 'running' ? body.state : existing.state;
    if (!['pending', 'running', 'paused'].includes(existing.state)) {
      throw new ApiHttpError(409, 'invalid_state', '已结束的抢机任务不可修改，请使用克隆重新创建');
    }

    const changed = await c.env.DB.prepare(
      `UPDATE hunt_tasks SET interval_seconds = ?, precheck_capacity = ?, max_attempts = ?, state = ?, updated_at = ?
       WHERE id = ? AND locked_until <= ? AND succeeded_count < target_count AND state = ?`,
    )
      .bind(nextInterval, nextPrecheck, nextMax, nextState, now, id, now, existing.state)
      .run();
    if (!changed.meta.changes) throw new ApiHttpError(409, 'invalid_state', '任务执行中、已完成或状态已变化');
    const updated = (await getHuntTaskRow(c.env.DB, id))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'hunt_update',
      accountId: updated.account_id,
      target: updated.name,
      detail: `state=${updated.state} interval=${updated.interval_seconds}s maxAttempts=${updated.max_attempts}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ task: rowToHuntDto(updated) });
  });

  app.post('/api/hunt/:id/:action', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const action = c.req.param('action').trim().toLowerCase();
    const existing = await getHuntTaskRow(c.env.DB, id);
    if (!existing) throw new ApiHttpError(404, 'not_found', '抢机任务不存在');

    if (action === 'run') {
      const box = await resolveCryptoBox(c.env);
      const updated = await runHuntTaskOnce(c.env, box, existing, undefined, user.id);
      return c.json({ task: rowToHuntDto(updated) });
    }

    if (action !== 'pause' && action !== 'resume') {
      throw new ApiHttpError(400, 'bad_action', '仅支持 pause / resume / run');
    }

    if (action === 'resume' && existing.state !== 'paused') {
      throw new ApiHttpError(409, 'invalid_state', '仅暂停中的任务可恢复');
    }
    const updated = await toggleHunt(c.env.DB, id, action === 'pause' ? 'paused' : 'running');
    if (!updated) throw new ApiHttpError(409, 'invalid_state', '任务执行中或已完成');

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: `hunt_${action}`,
      accountId: existing.account_id,
      target: existing.name,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({ task: rowToHuntDto(updated) });
  });

  app.delete('/api/hunt/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const deleted = await c.env.DB.prepare(
      `DELETE FROM hunt_tasks
       WHERE id = ? AND locked_until <= ?
       RETURNING account_id, name, succeeded_count, last_class`,
    )
      .bind(id, runtimeNowSec())
      .first<{ account_id: string; name: string; succeeded_count: number; last_class: string }>();

    if (!deleted) {
      const stillExists = await getHuntTaskRow(c.env.DB, id);
      if (!stillExists) throw new ApiHttpError(404, 'not_found', '抢机任务不存在');
      throw new ApiHttpError(409, 'invalid_state', '任务执行中，请稍后删除');
    }
    if (deleted.last_class !== 'LaunchUncertain') {
      await c.env.DB.prepare('DELETE FROM hunt_launch_names WHERE task_id = ? AND ordinal > ?')
        .bind(id, deleted.succeeded_count)
        .run();
    }
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'hunt_delete',
      accountId: deleted.account_id,
      target: deleted.name,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, notice: '抢机任务已删除' });
  });

  /* ---------- 容量监控（/api/capacity） ---------- */

  app.get('/api/capacity', requireAuth, async (c) => {
    const rows = await c.env.DB.prepare(
      'SELECT * FROM capacity_watches WHERE created_at >= 0 ORDER BY created_at DESC',
    ).all<CapacityWatchRow>();
    return c.json({
      watches: rows.results.map(rowToCapacityDto),
      probeIntervalSeconds: CAPACITY_PROBE_INTERVAL_SEC,
    });
  });

  app.post('/api/capacity/probe', requireAuth, requireAdmin, async (c) => {
    const body = await parseJsonBody<{
      accountId?: string;
      region?: string;
      availabilityDomain?: string;
      shape?: string;
      ocpus?: number;
      memoryGb?: number;
    }>(c);
    if (!body.accountId?.trim() || !body.shape?.trim()) {
      throw new ApiHttpError(400, 'missing_fields', 'accountId 与 shape 为必填项');
    }
    const acc = await getAccountRow(c.env.DB, body.accountId.trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(body.region || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;

    const ads = body.availabilityDomain?.trim()
      ? [body.availabilityDomain.trim()]
      : (await listAvailabilityDomains(client, region, comp)).map((a) => a.name);

    const results = await Promise.all(
      ads.map(async (ad) => {
        try {
          const rep = await createCapacityReport(client, region, ad, [
            {
              instanceShape: body.shape!.trim(),
              ...(body.ocpus || body.memoryGb
                ? { instanceShapeConfig: { ocpus: body.ocpus, memoryInGBs: body.memoryGb } }
                : {}),
            },
          ]);
          const item = rep.shapeAvailabilities?.[0];
          const status = item?.availabilityStatus ?? 'UNKNOWN';
          return {
            availabilityDomain: ad,
            short: shortAdName(ad),
            status,
            statusText: capacityStatusText(status),
            availableCount: item?.availableCount ?? 0,
          };
        } catch (err) {
          return {
            availabilityDomain: ad,
            short: shortAdName(ad),
            status: 'ERROR',
            statusText: '查询失败',
            availableCount: 0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    return c.json({
      region,
      shape: body.shape.trim(),
      results,
      notice: '容量探测为只读查询，不占用配额',
    });
  });

  app.post('/api/capacity', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      accountId?: string;
      region?: string;
      availabilityDomain?: string;
      shape?: string;
      ocpus?: number;
      memoryGb?: number;
    }>(c);
    if (!body.accountId?.trim() || !body.shape?.trim()) {
      throw new ApiHttpError(400, 'missing_fields', 'accountId 与 shape 为必填项');
    }
    const acc = await getAccountRow(c.env.DB, body.accountId.trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const region = normalizeRegion(body.region || '') || acc.default_region;
    let ad = (body.availabilityDomain ?? '').trim();
    if (!ad) {
      const box = await resolveCryptoBox(c.env);
      const client = await buildOciClientForAccount(c.env, box, acc);
      const list = await listAvailabilityDomains(client, region, acc.compartment_ocid || acc.tenancy_ocid);
      ad = list[0]?.name ?? '';
      if (!ad) throw new ApiHttpError(400, 'no_ad', '未找到可用域');
    }
    const id = newId();
    const now = runtimeNowSec();
    await c.env.DB.prepare(
      `INSERT INTO capacity_watches (id, account_id, region, availability_domain, shape, ocpus, memory_gb, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
      .bind(id, acc.id, region, ad, body.shape.trim(), body.ocpus ?? 0, body.memoryGb ?? 0, now, now)
      .run();
    const watch = (await c.env.DB.prepare('SELECT * FROM capacity_watches WHERE id = ?').bind(id).first<CapacityWatchRow>())!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'capacity_watch_create',
      accountId: acc.id,
      target: watch.shape,
      detail: `region=${region} ad=${ad}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ watch: rowToCapacityDto(watch), notice: '已添加容量监控' }, 201);
  });

  app.post('/api/capacity/:id/:action', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const action = c.req.param('action').trim().toLowerCase();
    if (action !== 'enable' && action !== 'disable') {
      throw new ApiHttpError(400, 'bad_action', '仅支持 enable / disable');
    }
    const enabled = action === 'enable' ? 1 : 0;
    const res = await c.env.DB.prepare('UPDATE capacity_watches SET enabled = ?, updated_at = ? WHERE id = ?')
      .bind(enabled, runtimeNowSec(), id)
      .run();
    if (Number(res.meta.changes ?? 0) === 0) throw new ApiHttpError(404, 'not_found', '监控项不存在');
    const watch = (await c.env.DB.prepare('SELECT * FROM capacity_watches WHERE id = ?').bind(id).first<CapacityWatchRow>())!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: `capacity_watch_${action}`,
      accountId: watch.account_id,
      target: watch.shape,
      detail: `id=${id} region=${watch.region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ watch: rowToCapacityDto(watch) });
  });

  app.delete('/api/capacity/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const existing = await c.env.DB.prepare('SELECT * FROM capacity_watches WHERE id = ?')
      .bind(id)
      .first<CapacityWatchRow>();
    if (!existing) throw new ApiHttpError(404, 'not_found', '监控项不存在');
    const res = await c.env.DB.prepare('DELETE FROM capacity_watches WHERE id = ?')
      .bind(id)
      .run();
    if (Number(res.meta.changes ?? 0) === 0) throw new ApiHttpError(404, 'not_found', '监控项不存在');
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'capacity_watch_delete',
      accountId: existing.account_id,
      target: existing.shape,
      detail: `id=${id} region=${existing.region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  /* ---------- 自动化任务（换 IP / 定时升配：/api/automation/tasks） ---------- */

  app.get('/api/automation/tasks', requireAuth, async (c) => {
    const kind = c.req.query('kind')?.trim() || undefined;
    const accountId = c.req.query('accountId')?.trim() || undefined;
    const state = c.req.query('state')?.trim() || undefined;
    if (kind && kind !== 'ip_rotate' && kind !== 'resize') {
      throw new ApiHttpError(422, 'invalid_kind', 'kind 仅支持 ip_rotate 或 resize');
    }
    if (state && !['running', 'paused', 'succeeded', 'failed'].includes(state)) {
      throw new ApiHttpError(422, 'invalid_state', 'state 仅支持 running / paused / succeeded / failed');
    }
    const rows = await listAutomationTasks(c.env.DB, { kind, accountId, state });
    return c.json({ items: rows.map(rowToAutomationDto) });
  });

  app.post('/api/automation/tasks', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      kind?: string;
      accountId?: string;
      region?: string;
      instanceId?: string;
      instanceName?: string;
      state?: string;
      spec?: Record<string, unknown>;
      intervalSec?: number;
    }>(c);

    const kind = (body.kind ?? '').trim() as AutomationTaskKind;
    const accountId = (body.accountId ?? '').trim();
    const instanceId = (body.instanceId ?? '').trim();
    if (!accountId) throw new ApiHttpError(422, 'invalid_input', '缺少 accountId');

    const acc = await getAccountRow(c.env.DB, accountId);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const region = normalizeRegion(body.region || '') || acc.default_region;
    const intervalSec = validateAutomationInterval(body.intervalSec, true);
    const specJson = normalizeAutomationSpec(kind, instanceId, body.spec);

    const state = (body.state ?? 'running').trim();
    if (state !== 'running' && state !== 'paused') {
      throw new ApiHttpError(422, 'invalid_state', '新建任务 state 仅允许 running 或 paused');
    }

    let instanceName = (body.instanceName ?? '').trim();
    if (!instanceName && instanceId) {
      const cached = await getInstanceRow(c.env.DB, instanceId);
      if (cached) instanceName = cached.display_name;
    }

    const created = await createAutomationTask(c.env.DB, {
      kind,
      accountId: acc.id,
      region,
      instanceId,
      instanceName,
      state,
      specJson,
      intervalSec,
    });

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'automation_task_create',
      accountId: acc.id,
      target: created.id,
      detail: `kind=${created.kind} region=${created.region} interval=${created.interval_sec}s`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ item: rowToAutomationDto(created) }, 201);
  });

  app.patch('/api/automation/tasks/:id', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const existing = await getAutomationTaskRow(c.env.DB, id);
    if (!existing) throw new ApiHttpError(404, 'not_found', '自动化任务不存在');
    if (existing.state !== 'running' && existing.state !== 'paused') {
      throw new ApiHttpError(409, 'invalid_state', '已结束的自动化任务不可修改');
    }

    const body = await parseJsonBody<{
      state?: string;
      intervalSec?: number;
      instanceName?: string;
      spec?: Record<string, unknown>;
    }>(c);

    let nextState = existing.state;
    let nextRunAt = existing.next_run_at;
    const now = runtimeNowSec();
    if (body.state !== undefined) {
      const st = body.state.trim();
      if (st !== 'running' && st !== 'paused') {
        throw new ApiHttpError(422, 'invalid_state', '仅允许将 state 切换为 running 或 paused');
      }
      nextState = st;
      if (st === 'running' && existing.state !== 'running') nextRunAt = now;
    }
    const nextInterval =
      body.intervalSec !== undefined
        ? validateAutomationInterval(body.intervalSec, false)
        : existing.interval_sec;
    const nextSpecJson =
      body.spec !== undefined
        ? normalizeAutomationSpec(existing.kind, existing.instance_id, body.spec)
        : existing.spec_json;
    const nextName =
      body.instanceName !== undefined ? body.instanceName.trim() : existing.instance_name;

    const changed = await c.env.DB.prepare(
      `UPDATE automation_tasks
       SET state = ?, interval_sec = ?, spec_json = ?, instance_name = ?, next_run_at = ?, updated_at = ?
       WHERE id = ? AND locked_until <= ? AND state IN ('running', 'paused')`,
    )
      .bind(nextState, nextInterval, nextSpecJson, nextName, nextRunAt, now, id, now)
      .run();
    if (Number(changed.meta.changes ?? 0) !== 1) {
      throw new ApiHttpError(409, 'task_locked', '该任务正在执行中或已结束，请稍后再试');
    }

    const updated = (await getAutomationTaskRow(c.env.DB, id))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'automation_task_update',
      accountId: updated.account_id,
      target: updated.id,
      detail: `state=${updated.state} interval=${updated.interval_sec}s`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ item: rowToAutomationDto(updated) });
  });

  app.post('/api/automation/tasks/:id/run', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const claimed = await claimAutomationTaskForRun(c.env.DB, id);

    const box = await resolveCryptoBox(c.env);
    const updated = await runAutomationTaskOnce(c.env, box, claimed);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'automation_task_run',
      accountId: updated.account_id,
      target: updated.id,
      detail: `state=${updated.state} attempts=${updated.attempts} lastIp=${updated.last_ip}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ item: rowToAutomationDto(updated) });
  });

  app.delete('/api/automation/tasks/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const deleted = await c.env.DB.prepare(
      `DELETE FROM automation_tasks
       WHERE id = ? AND locked_until <= ?
       RETURNING account_id, kind, instance_id`,
    )
      .bind(id, runtimeNowSec())
      .first<{ account_id: string; kind: string; instance_id: string }>();
    if (!deleted) {
      const stillExists = await getAutomationTaskRow(c.env.DB, id);
      if (!stillExists) throw new ApiHttpError(404, 'not_found', '自动化任务不存在');
      throw new ApiHttpError(409, 'task_locked', '该任务正在执行中，请稍后删除');
    }
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'automation_task_delete',
      accountId: deleted.account_id,
      target: id,
      detail: `kind=${deleted.kind} instance=${deleted.instance_id}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });
}
