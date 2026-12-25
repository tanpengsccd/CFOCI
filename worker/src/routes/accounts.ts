import type { Hono } from 'hono';
import { generateRescuePassword } from '../crypto';
import { assertOwned, guardedOci, writeRegion } from './resourceGuard';
import { clearWorkspaceSnapshot, invalidateWorkspace } from './workspace';
import { markWorkspaceSnapshotAuthError, writeAudit } from '../db';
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
  LIMIT_ARM_CORES,
  LIMIT_ARM_MEMORY,
  LIMIT_E2_MICRO_VMS,
  LIMIT_SERVICE_BLOCK_STORAGE,
  LIMIT_SERVICE_COMPUTE,
  LIMIT_STORAGE_GB,
  OciSubrequestBudgetError,
  PERMISSION_CATALOG,
  SubrequestBudget,
  checkPermissions,
  computeOciKeyFingerprint,
  deleteBootVolume,
  deleteConsoleConnection,
  deletePublicIp,
  deleteVolume,
  getBootVolume,
  getConsoleConnection,
  getPublicIp,
  getVolume,
  getDomainEndpoint,
  getNotificationSetting,
  getPrimaryEmail,
  getScopedQuota,
  listAllCompartments,
  listAuditEvents,
  listAvailabilityDomains,
  listBootVolumeAttachments,
  listBootVolumes,
  listConsoleConnections,
  listDomains,
  listIdcsUsers,
  listImages,
  listInternetGateways,
  listPasswordPolicies,
  listPublicIps,
  listRegionSubscriptions,
  listShapes,
  listSubnets,
  listVcns,
  listVolumeAttachments,
  listVolumes,
  normalizeRegion,
  parseOciConfigText,
  resetIdcsUserPassword,
  setIdcsUserActive,
  setPasswordExpiry,
  updateNotificationRecipients,
} from '../oci';
import {
  accountKeyAad,
  buildOciClientForAccount,
  buildOciClientFromDraft,
  createAccountRow,
  getAccountRow,
  listAccounts,
  mapPermReportToDto,
  rowToAccountDto,
  runAndSaveAccountPermissions,
  runCredentialCheck,
  saveAccountCheckResult,
  suggestAccountCode,
  type AccountRow,
  type PermReportDTO,
} from '../services/accountsvc';
import { ALWAYS_FREE_LIMITS, isPaygPaymentModel } from '../services/freeTier';
import { launchPresets, queryInstances } from '../services/instancesvc';
import { runtimeNowSec } from '../services/runtime';

async function requireAccount(c: OpsContext, accountId: string): Promise<AccountRow> {
  const acc = await getAccountRow(c.env.DB, accountId.trim());
  if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
  return acc;
}

async function resolveIdcsDomain(
  c: OpsContext,
  acc: AccountRow,
  regionOverride?: string,
) {
  const box = await resolveCryptoBox(c.env);
  const client = await buildOciClientForAccount(c.env, box, acc);
  const region = normalizeRegion(regionOverride || acc.home_region || acc.default_region) || acc.default_region;
  const domains = await listDomains(client, region, acc.tenancy_ocid);
  const active = domains.find((d) => getDomainEndpoint(d)) ?? null;
  return { client, region, domain: active, domainUrl: active ? getDomainEndpoint(active) : '' };
}

export function registerAccountRoutes(app: Hono<OpsAppEnv>): void {
  // 静态辅助路由（必须注册在 /:id 之前）
  const parseConfigHandler = async (c: OpsContext) => {
    const body = await parseJsonBody<{ text?: string }>(c);
    const profiles = parseOciConfigText(body.text ?? '').map((p) => ({
      name: p.name,
      userOcid: p.user,
      fingerprint: p.fingerprint,
      tenancyOcid: p.tenancy,
      region: p.region,
      keyFile: p.keyFile,
      hasPassPhrase: p.hasPassPhrase,
      complete: p.complete,
      missing: p.missingFields.length > 0 ? p.missingFields : null,
      suggestedCode: suggestAccountCode(p.name, p.region),
    }));
    return c.json({ profiles });
  };
  app.post('/api/accounts/parse-config', requireAuth, requireAdmin, parseConfigHandler);
  app.post('/api/accounts/parse', requireAuth, requireAdmin, parseConfigHandler);

  const checkDraftHandler = async (c: OpsContext) => {
    const body = await parseJsonBody<{
      tenancyOcid?: string;
      userOcid?: string;
      fingerprint?: string;
      privateKeyPem?: string;
      region?: string;
      defaultRegion?: string;
    }>(c);
    const region = normalizeRegion(body.region || body.defaultRegion || '');
    if (!body.tenancyOcid || !body.userOcid || !body.privateKeyPem || !region) {
      throw new ApiHttpError(400, 'missing_fields', '请填写完整租户 OCID、用户 OCID、私钥与区域');
    }
    const fp = body.fingerprint?.trim() || computeOciKeyFingerprint(body.privateKeyPem);
    const client = buildOciClientFromDraft(
      {
        tenancyOcid: body.tenancyOcid.trim(),
        userOcid: body.userOcid.trim(),
        fingerprint: fp,
        region,
        privateKeyPem: body.privateKeyPem.trim(),
      },
      { skipOfflineValidation: true },
    );
    const result = await runCredentialCheck(client, region);
    return c.json(result);
  };
  app.post('/api/accounts/check-draft', requireAuth, requireAdmin, checkDraftHandler);
  app.post('/api/accounts/test', requireAuth, requireAdmin, checkDraftHandler);

  app.post('/api/accounts/check-draft/permissions', requireAuth, requireAdmin, async (c) => {
    const body = await parseJsonBody<{
      tenancyOcid?: string;
      userOcid?: string;
      fingerprint?: string;
      privateKeyPem?: string;
      region?: string;
    }>(c);
    const region = normalizeRegion(body.region || '');
    if (!body.tenancyOcid || !body.userOcid || !body.privateKeyPem || !region) {
      throw new ApiHttpError(400, 'missing_fields', '请填写完整凭据信息');
    }
    const fp = body.fingerprint?.trim() || computeOciKeyFingerprint(body.privateKeyPem);
    const client = buildOciClientFromDraft({
      tenancyOcid: body.tenancyOcid.trim(),
      userOcid: body.userOcid.trim(),
      fingerprint: fp,
      region,
      privateKeyPem: body.privateKeyPem.trim(),
    });
    const report = await checkPermissions(client, { region });
    return c.json({ report: mapPermReportToDto(report) });
  });

  app.get('/api/permissions/catalog', requireAuth, (c) => {
    return c.json({ items: PERMISSION_CATALOG });
  });

  // 账号列表与创建
  app.get('/api/accounts', requireAuth, async (c) => {
    const rows = await listAccounts(c.env.DB);
    return c.json({ accounts: rows.map(rowToAccountDto) });
  });

  app.post('/api/accounts', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      alias?: string;
      code?: string;
      colorIndex?: number;
      tenancyOcid?: string;
      userOcid?: string;
      fingerprint?: string;
      privateKeyPem?: string;
      defaultRegion?: string;
      compartmentOcid?: string;
      skipCheck?: boolean;
    }>(c);

    let created = await createAccountRow(c.env.DB, box, {
      alias: body.alias ?? '',
      code: body.code,
      colorIndex: body.colorIndex,
      tenancyOcid: body.tenancyOcid ?? '',
      userOcid: body.userOcid ?? '',
      fingerprint: body.fingerprint ?? '',
      privateKeyPem: body.privateKeyPem ?? '',
      defaultRegion: body.defaultRegion ?? '',
      compartmentOcid: body.compartmentOcid,
    });

    let check: Awaited<ReturnType<typeof runCredentialCheck>> | undefined;
    if (!body.skipCheck) {
      try {
        const client = await buildOciClientForAccount(c.env, box, created);
        check = await runCredentialCheck(client, created.default_region);
        created = await saveAccountCheckResult(c.env.DB, created.id, check);
      } catch {
        // 凭据预检异常不影响账号保存，状态保留 unchecked/error
      }
    }

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'account_create',
      accountId: created.id,
      target: created.alias,
      detail: `code=${created.code} region=${created.default_region}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({ account: rowToAccountDto(created), ...(check ? { check } : {}) }, 201);
  });

  // 单账号详情 / 更新 / 删除 / 体检
  app.get('/api/accounts/:id', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    return c.json(rowToAccountDto(acc));
  });

  app.patch('/api/accounts/:id', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      alias?: string;
      code?: string;
      colorIndex?: number;
      defaultRegion?: string;
      compartmentOcid?: string;
      enabled?: boolean;
      privateKeyPem?: string;
      fingerprint?: string;
    }>(c);

    const nextAlias = body.alias !== undefined ? body.alias.trim() : acc.alias;
    const nextCode = body.code !== undefined ? body.code.trim().toUpperCase() : acc.code;
    const nextColor =
      typeof body.colorIndex === 'number' && Number.isInteger(body.colorIndex)
        ? body.colorIndex % 8
        : acc.color_index;
    const nextRegion =
      body.defaultRegion !== undefined
        ? normalizeRegion(body.defaultRegion) || acc.default_region
        : acc.default_region;
    const nextComp =
      body.compartmentOcid !== undefined ? body.compartmentOcid.trim() : acc.compartment_ocid;
    const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : acc.enabled;

    let nextCiphertext = acc.key_ciphertext;
    let nextFingerprint = body.fingerprint ? body.fingerprint.trim().toLowerCase() : acc.fingerprint;
    if (body.privateKeyPem?.trim()) {
      const computedFp = computeOciKeyFingerprint(body.privateKeyPem.trim());
      if (body.fingerprint?.trim() && body.fingerprint.trim().toLowerCase() !== computedFp) {
        throw new ApiHttpError(422, 'fingerprint_mismatch', '新私钥与指纹不匹配');
      }
      nextFingerprint = computedFp;
      nextCiphertext = await box.encrypt(body.privateKeyPem.trim(), accountKeyAad(acc.id));
    }

    const keyUpdated = Boolean(body.privateKeyPem?.trim());
    const now = runtimeNowSec();
    await c.env.DB.prepare(
      `UPDATE accounts
       SET alias = ?, code = ?, color_index = ?, default_region = ?, compartment_ocid = ?,
           enabled = ?, fingerprint = ?, key_ciphertext = ?,
           status = CASE WHEN ? = 1 AND status = 'error' THEN 'unchecked' ELSE status END,
           status_message = CASE WHEN ? = 1 AND status = 'error' THEN '' ELSE status_message END,
           updated_at = ?
       WHERE id = ?`,
    )
      .bind(
        nextAlias,
        nextCode,
        nextColor,
        nextRegion,
        nextComp,
        nextEnabled,
        nextFingerprint,
        nextCiphertext,
        keyUpdated ? 1 : 0,
        keyUpdated ? 1 : 0,
        now,
        acc.id,
      )
      .run();

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'account_update',
      accountId: acc.id,
      target: nextAlias,
      ip: getClientIp(c),
      result: 'ok',
    });

    await invalidateWorkspace(c.env.DB, acc.id, { clearAuthError: true });
    const fresh = (await getAccountRow(c.env.DB, acc.id))!;
    return c.json(rowToAccountDto(fresh));
  });

  app.delete('/api/accounts/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const confirm = (c.req.query('confirm') ?? '').trim();
    if (confirm !== acc.alias) {
      throw new ApiHttpError(400, 'confirm_required', `请回传账号别名 "${acc.alias}" 以确认删除`);
    }
    await clearWorkspaceSnapshot(c.env.DB, acc.id);
    await c.env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(acc.id).run();
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'account_delete',
      accountId: acc.id,
      target: acc.alias,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  app.post('/api/accounts/:id/check', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const result = await runCredentialCheck(client, acc.default_region);
    await saveAccountCheckResult(c.env.DB, acc.id, result);
    if (result.ok) {
      await invalidateWorkspace(c.env.DB, acc.id, { clearAuthError: true });
    } else if (result.accountFatal) {
      const errDetail = result.steps.find((s) => !s.ok)?.detail || '账号凭据校验失败（401）';
      await markWorkspaceSnapshotAuthError(c.env.DB, acc.id, errDetail);
    }
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'account_check',
      accountId: acc.id,
      target: acc.alias,
      detail: result.ok ? 'ok' : `fatal=${Boolean(result.accountFatal)}`,
      ip: getClientIp(c),
      result: result.ok ? 'ok' : 'fail',
    });
    return c.json(result);
  });

  // 23 项权限自检
  app.get('/api/accounts/:id/permissions', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    let report: PermReportDTO | null = null;
    if (acc.perm_report) {
      try {
        report = JSON.parse(acc.perm_report) as PermReportDTO;
      } catch {
        report = null;
      }
    }
    return c.json({ report });
  });

  app.post('/api/accounts/:id/permissions', requireAuth, requireAdmin, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const report = await runAndSaveAccountPermissions(c.env, box, acc);
    return c.json({ report });
  });

  // 区域、分区、AD、Shape、Image、LaunchOptions、Quota
  app.get('/api/accounts/:id/regions', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const subs = await listRegionSubscriptions(client);
    return c.json({
      regions: subs.map((s) => ({ regionName: s.regionName, isHomeRegion: s.isHomeRegion })),
    });
  });

  app.get('/api/accounts/:id/compartments', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const list = await listAllCompartments(client, acc.tenancy_ocid).catch(() => []);
    const compartments = [
      {
        id: acc.tenancy_ocid,
        name: acc.tenancy_name || 'root',
        path: '/',
        isRoot: true,
        lifecycleState: 'ACTIVE',
      },
      ...list.map((cp) => ({
        id: cp.id,
        name: cp.name,
        path: `/${cp.name}`,
        isRoot: false,
        lifecycleState: cp.lifecycleState,
      })),
    ];
    return c.json({
      compartments,
      defaultCompartmentId: acc.compartment_ocid || acc.tenancy_ocid,
      partial: false,
    });
  });

  app.get('/api/accounts/:id/availability-domains', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const ads = await listAvailabilityDomains(client, region, acc.compartment_ocid || acc.tenancy_ocid);
    return c.json({ availabilityDomains: ads });
  });

  app.get('/api/accounts/:id/shapes', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const ad = c.req.query('availabilityDomain')?.trim() || undefined;
    const shapes = await listShapes(client, region, acc.compartment_ocid || acc.tenancy_ocid, ad);
    return c.json({ shapes });
  });

  app.get('/api/accounts/:id/images', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      subrequestBudget: new SubrequestBudget(10),
      maxRetries: 0,
      timeoutMs: 8_000,
    });
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const images = await listImages(client, {
      region,
      compartmentId: acc.compartment_ocid || acc.tenancy_ocid,
      shape: c.req.query('shape')?.trim() || undefined,
      operatingSystem: c.req.query('os')?.trim() || undefined,
      limit: 50,
      maxPages: 3,
    });
    return c.json({ images });
  });

  app.get('/api/accounts/:id/launch-options', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;
    const [availabilityDomains, shapes, subnets] = await Promise.all([
      listAvailabilityDomains(client, region, comp).catch(() => []),
      listShapes(client, region, comp).catch(() => []),
      listSubnets(client, region, comp).catch(() => []),
    ]);
    return c.json({
      region,
      availabilityDomains,
      shapes,
      subnets,
      presets: launchPresets(),
    });
  });

  app.get('/api/accounts/:id/quota', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      maxConcurrency: 2,
      subrequestBudget: new SubrequestBudget(24),
      maxRetries: 0,
      timeoutMs: 8_000,
    });
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const items = await fetchAccountQuotaItems(client, acc, region);
    return c.json({
      accountId: acc.id,
      region,
      items,
      fetchedAt: new Date().toISOString(),
    });
  });

  // OCI 云端审计日志
  app.get('/api/accounts/:id/cloud-audit', requireAuth, requireAdmin, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const compartmentId = c.req.query('compartmentId')?.trim() || acc.compartment_ocid || acc.tenancy_ocid;
    const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 24), 1), 24 * 31);
    const endTime = c.req.query('endTime')?.trim() || new Date().toISOString();
    const startTime =
      c.req.query('startTime')?.trim() ||
      new Date(Date.parse(endTime) - hours * 3600 * 1000).toISOString();

    const page = await listAuditEvents(client, {
      region,
      compartmentId,
      startTime,
      endTime,
      page: c.req.query('page')?.trim() || undefined,
    });

    const events = page.events.map((ev) => {
      const data = (ev.data ?? {}) as Record<string, unknown>;
      const req = (data.request ?? {}) as Record<string, unknown>;
      const resp = (data.response ?? {}) as Record<string, unknown>;
      const ident = (data.identity ?? {}) as Record<string, unknown>;
      const statusStr = String(resp.status ?? '200');
      const statusCode = Number(statusStr) || 200;
      const action = String(req.action ?? 'GET');
      return {
        eventId: ev.eventId,
        eventTime: ev.eventTime,
        eventType: ev.eventType,
        eventName: String(data.eventName ?? ev.eventType),
        source: ev.source,
        compartmentId: String(data.compartmentId ?? compartmentId),
        compartmentName: String(data.compartmentName ?? ''),
        resourceId: String(data.resourceId ?? ''),
        resourceName: String(data.resourceName ?? ''),
        availabilityDomain: String(data.availabilityDomain ?? ''),
        eventGroupingId: String(data.eventGroupingId ?? ''),
        action,
        path: String(req.path ?? ''),
        requestId: String(req.id ?? page.opcRequestId),
        isWrite: action !== 'GET' && action !== 'HEAD',
        status: statusStr,
        statusCode,
        isError: statusCode >= 400,
        message: String(resp.message ?? ''),
        responseTime: String(resp.responseTime ?? ''),
        principalId: String(ident.principalId ?? ''),
        principalName: String(ident.principalName ?? ''),
        callerId: String(ident.callerId ?? ''),
        callerName: String(ident.callerName ?? ''),
        authType: String(ident.authType ?? ''),
        ipAddress: String(ident.ipAddress ?? ''),
        userAgent: String(ident.userAgent ?? ''),
        detail: data,
      };
    });

    return c.json({
      accountId: acc.id,
      region,
      homeRegion: acc.home_region || acc.default_region,
      isHomeRegion: region === (acc.home_region || acc.default_region),
      compartmentId,
      startTime,
      endTime,
      retentionDays: 365,
      maxSpanDays: 31,
      order: 'desc',
      nextPage: page.nextPage,
      hasMore: Boolean(page.nextPage),
      notice: '数据来自 OCI 官方只读 Audit API',
      events,
    });
  });

  // 账号资源汇总与清理（强制单账号并发 <= 2、共享 SubrequestBudget(36)、0 重试、8s 超时）
  app.get('/api/accounts/:id/resources', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(36);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      maxConcurrency: 2,
      subrequestBudget: budget,
      maxRetries: 0,
      timeoutMs: 8_000,
    });
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const comp = acc.compartment_ocid || acc.tenancy_ocid;

    const errors: Array<{ region: string; part: string; error: string }> = [];
    const cachedInstances = await queryInstances(c.env.DB, {
      accountIds: [acc.id],
      regions: [region],
    });
    const instNameMap = new Map(cachedInstances.map((i) => [i.id, i.displayName]));

    let bootVols: Awaited<ReturnType<typeof listBootVolumes>> = [];
    let blockVols: Awaited<ReturnType<typeof listVolumes>> = [];
    let pubIps: Awaited<ReturnType<typeof listPublicIps>> = [];
    let consoles: Awaited<ReturnType<typeof listConsoleConnections>> = [];
    let vcns: Awaited<ReturnType<typeof listVcns>> = [];
    let subnets: Awaited<ReturnType<typeof listSubnets>> = [];
    let igws: Awaited<ReturnType<typeof listInternetGateways>> = [];
    let volAtts: Awaited<ReturnType<typeof listVolumeAttachments>> = [];
    const bootAtts: Awaited<ReturnType<typeof listBootVolumeAttachments>> = [];
    let quotaItems: Awaited<ReturnType<typeof fetchAccountQuotaItems>> = [];

    // 先拉取引导卷以提取去重 availabilityDomain，保证后续 listBootVolumeAttachments 必传 AD
    if (budget.canSpend(1)) {
      try {
        bootVols = await listBootVolumes(client, region, comp);
      } catch (e) {
        errors.push({ region, part: 'bootVolumes', error: e instanceof Error ? e.message : String(e) });
      }
    } else {
      errors.push({ region, part: 'bootVolumes', error: '子请求预算已达上限' });
    }

    const bootAds = [
      ...new Set(
        bootVols
          .filter((v) => v.lifecycleState !== 'TERMINATED')
          .map((v) => v.availabilityDomain?.trim())
          .filter(Boolean) as string[],
      ),
    ];

    // 其余核心资源任务以有界并发 <= 2 队列调度，彻底规避 Cloudflare Workers 6 连接上限与 OCI 429
    const coreTasks: Array<() => Promise<void>> = [
      async () => {
        if (!budget.canSpend(1)) {
          errors.push({ region, part: 'volumes', error: '子请求预算已达上限' });
          return;
        }
        try {
          blockVols = await listVolumes(client, region, comp);
        } catch (e) {
          errors.push({ region, part: 'volumes', error: e instanceof Error ? e.message : String(e) });
        }
      },
      async () => {
        for (const ad of bootAds) {
          if (!budget.canSpend(1)) {
            errors.push({ region, part: 'bootVolumeAttachments', error: `子请求预算已达上限（跳过 ${ad}）` });
            break;
          }
          try {
            const list = await listBootVolumeAttachments(client, region, comp, ad);
            bootAtts.push(...list);
          } catch (e) {
            errors.push({
              region,
              part: 'bootVolumeAttachments',
              error: `${ad}: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
        }
      },
      async () => {
        if (!budget.canSpend(1)) {
          errors.push({ region, part: 'volumeAttachments', error: '子请求预算已达上限' });
          return;
        }
        try {
          volAtts = await listVolumeAttachments(client, region, comp);
        } catch (e) {
          errors.push({ region, part: 'volumeAttachments', error: e instanceof Error ? e.message : String(e) });
        }
      },
      async () => {
        if (!budget.canSpend(1)) {
          errors.push({ region, part: 'publicIps', error: '子请求预算已达上限' });
          return;
        }
        try {
          pubIps = await listPublicIps(client, region, comp, 'REGION');
        } catch (e) {
          errors.push({ region, part: 'publicIps', error: e instanceof Error ? e.message : String(e) });
        }
      },
      async () => {
        if (!budget.canSpend(1)) {
          errors.push({ region, part: 'consoleConnections', error: '子请求预算已达上限' });
          return;
        }
        try {
          consoles = await listConsoleConnections(client, region, comp);
        } catch (e) {
          errors.push({ region, part: 'consoleConnections', error: e instanceof Error ? e.message : String(e) });
        }
      },
      async () => {
        if (!budget.canSpend(1)) {
          errors.push({ region, part: 'vcns', error: '子请求预算已达上限' });
          return;
        }
        try {
          vcns = await listVcns(client, region, comp);
        } catch (e) {
          errors.push({ region, part: 'vcns', error: e instanceof Error ? e.message : String(e) });
        }
      },
      async () => {
        if (!budget.canSpend(1)) return;
        try {
          subnets = await listSubnets(client, region, comp);
        } catch (e) {
          if (e instanceof OciSubrequestBudgetError) {
            errors.push({ region, part: 'subnets', error: e.message });
          }
        }
      },
      async () => {
        if (!budget.canSpend(1)) return;
        try {
          igws = await listInternetGateways(client, region, comp);
        } catch (e) {
          if (e instanceof OciSubrequestBudgetError) {
            errors.push({ region, part: 'internetGateways', error: e.message });
          }
        }
      },
    ];

    let coreCursor = 0;
    const coreWorkers = Math.min(2, coreTasks.length);
    await Promise.all(
      Array.from({ length: coreWorkers }, async () => {
        while (coreCursor < coreTasks.length) {
          const fn = coreTasks[coreCursor++]!;
          await fn();
        }
      }),
    );

    if (budget.canSpend(1)) {
      try {
        quotaItems = await fetchAccountQuotaItems(client, acc, region, {
          availabilityDomains: bootAds.length >= 3 ? bootAds : undefined,
          shouldStop: () => !budget.canSpend(1),
        });
      } catch (e) {
        errors.push({ region, part: 'quota', error: e instanceof Error ? e.message : String(e) });
      }
    } else {
      errors.push({ region, part: 'quota', error: '子请求预算已达上限，已跳过配额查询' });
    }

    const volumes = [
      ...bootVols
        .filter((v) => v.lifecycleState !== 'TERMINATED')
        .map((v) => ({
          id: v.id,
          kind: 'boot' as const,
          displayName: v.displayName,
          region,
          availabilityDomain: v.availabilityDomain,
          sizeInGbs: v.sizeInGBs,
          vpusPerGb: v.vpusPerGB,
          lifecycleState: v.lifecycleState,
          timeCreated: v.timeCreated ?? '',
          attachedTo: bootAtts
            .filter((a) => a.bootVolumeId === v.id && a.lifecycleState === 'ATTACHED')
            .map((a) => ({ instanceId: a.instanceId, name: instNameMap.get(a.instanceId) ?? '' })),
        })),
      ...blockVols
        .filter((v) => v.lifecycleState !== 'TERMINATED')
        .map((v) => ({
          id: v.id,
          kind: 'block' as const,
          displayName: v.displayName,
          region,
          availabilityDomain: v.availabilityDomain,
          sizeInGbs: v.sizeInGBs,
          vpusPerGb: v.vpusPerGB,
          lifecycleState: v.lifecycleState,
          timeCreated: v.timeCreated ?? '',
          attachedTo: volAtts
            .filter((a) => a.volumeId === v.id && a.lifecycleState === 'ATTACHED')
            .map((a) => ({ instanceId: a.instanceId, name: instNameMap.get(a.instanceId) ?? '' })),
        })),
    ];

    const armInstances = cachedInstances.filter((i) => i.shape.includes('.A1.'));
    const microInstances = cachedInstances.filter((i) => i.shape.includes('E2.1.Micro')).length;
    const storageGb = volumes.reduce((s, v) => s + (v.sizeInGbs || 0), 0);

    return c.json({
      accountId: acc.id,
      regions: acc.subscribed_regions
        ? acc.subscribed_regions.split(',').map((s) => s.trim()).filter(Boolean)
        : [region],
      instances: cachedInstances.map((i) => ({
        id: i.id,
        name: i.displayName,
        region: i.region,
        shape: i.shape,
        lifecycleState: i.lifecycleState,
        ocpus: i.ocpus,
        memoryGb: i.memoryGb,
        bootVolumeGb: i.bootVolumeGb,
      })),
      volumes,
      publicIps: pubIps.map((p) => ({
        id: p.id,
        ipAddress: p.ipAddress,
        region,
        lifetime: p.lifetime,
        lifecycleState: p.lifecycleState,
        displayName: p.displayName ?? '',
        assigned: Boolean(p.privateIpId || p.assignedEntityId),
      })),
      consoleConnections: consoles.map((cc) => ({
        id: cc.id,
        region,
        lifecycleState: cc.lifecycleState,
        fingerprint: cc.fingerprint ?? cc.serviceHostKeyFingerprint ?? '',
        instance: { instanceId: cc.instanceId, name: instNameMap.get(cc.instanceId) ?? '' },
      })),
      vcns: vcns.map((v) => {
        const igw = igws.find((g) => g.vcnId === v.id);
        return {
          id: v.id,
          displayName: v.displayName,
          region,
          cidrBlocks: v.cidrBlocks ?? [v.cidrBlock],
          ipv6CidrBlocks: v.ipv6CidrBlocks ?? [],
          lifecycleState: v.lifecycleState,
          subnets: subnets.filter((s) => s.vcnId === v.id).length,
          internetGateway: igw ? { id: igw.id, name: igw.displayName, isEnabled: igw.isEnabled } : null,
        };
      }),
      usage: {
        armOcpus: armInstances.reduce((s, i) => s + i.ocpus, 0),
        armMemoryGb: armInstances.reduce((s, i) => s + i.memoryGb, 0),
        microInstances,
        storageGb,
      },
      freeTier: {
        tier: isPaygPaymentModel(acc.payment_model)
          ? 'paid'
          : acc.payment_model
            ? 'free'
            : 'unknown',
        armOcpus: ALWAYS_FREE_LIMITS.armOcpus,
        armMemoryGb: ALWAYS_FREE_LIMITS.armMemoryGb,
        microInstances: ALWAYS_FREE_LIMITS.amdMicroCount,
        storageGb: ALWAYS_FREE_LIMITS.blockStorageGb,
        checkedAt: '2026-12',
      },
      quota: {
        accountId: acc.id,
        region,
        items: quotaItems,
        fetchedAt: new Date().toISOString(),
      },
      ...(errors.length > 0 ? { errors } : {}),
      fetchedAt: new Date().toISOString(),
    });
  });

  app.delete('/api/accounts/:id/resources/volumes/:volumeId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = writeRegion(acc, c.req.query('region'));
    const kind = c.req.query('kind');
    if (kind !== 'boot' && kind !== 'block') {
      throw new ApiHttpError(422, 'invalid_volume_kind', '请指定引导卷或块存储卷');
    }
    const volumeId = c.req.param('volumeId').trim();
    if (!c.req.query('confirm')?.trim()) {
      throw new ApiHttpError(400, 'confirm_required', '请回传卷名称以确认删除');
    }
    const boot = kind === 'boot';
    const volume = await guardedOci((boot ? getBootVolume : getVolume)(client, region, volumeId));
    assertOwned(acc, volumeId, volume);
    if (c.req.query('confirm') !== (volume.displayName || volume.id)) {
      throw new ApiHttpError(409, 'volume_name_mismatch', '卷名称与确认词不符，请刷新后重新确认');
    }
    const attached = boot
      ? (await guardedOci(listBootVolumeAttachments(client, region, volume.compartmentId, volume.availabilityDomain, undefined, volumeId)))
          .some(a => a.bootVolumeId === volumeId && a.lifecycleState !== 'DETACHED')
      : (await guardedOci(listVolumeAttachments(client, region, volume.compartmentId, undefined, volumeId)))
          .some(a => a.volumeId === volumeId && a.lifecycleState !== 'DETACHED');
    if (attached || volume.lifecycleState !== 'AVAILABLE') {
      throw new ApiHttpError(409, 'volume_in_use', '卷已挂载或状态已变化，无法删除，请刷新后核对');
    }
    await guardedOci((boot ? deleteBootVolume : deleteVolume)(client, region, volumeId, volume.etag));
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'volume_delete',
      accountId: acc.id,
      target: volumeId,
      detail: `kind=${kind} region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, notice: '卷删除请求已提交' });
  });

  app.delete('/api/accounts/:id/resources/public-ips/:ipId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = writeRegion(acc, c.req.query('region'));
    const ipId = c.req.param('ipId').trim();
    if (!c.req.query('confirm')?.trim()) {
      throw new ApiHttpError(400, 'confirm_required', '请回传 IP 地址以确认释放');
    }
    const ip = await guardedOci(getPublicIp(client, region, ipId));
    assertOwned(acc, ipId, ip);
    if (ip.ipAddress !== c.req.query('confirm') || ip.lifetime !== 'RESERVED' ||
        ip.privateIpId || ip.assignedEntityId || ip.lifecycleState !== 'AVAILABLE') {
      throw new ApiHttpError(409, 'ip_not_idle', '地址不符或该 IP 已不再是闲置预留地址，请刷新后核对');
    }
    await guardedOci(deletePublicIp(client, region, ipId, ip.etag));
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'public_ip_release',
      accountId: acc.id,
      target: ipId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  app.delete('/api/accounts/:id/resources/console-connections/:connId', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = writeRegion(acc, c.req.query('region'));
    const connId = c.req.param('connId').trim();
    const connection = await guardedOci(getConsoleConnection(client, region, connId));
    assertOwned(acc, connId, connection);
    await guardedOci(deleteConsoleConnection(client, region, connId, connection.etag));
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'console_connection_delete',
      accountId: acc.id,
      target: connId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  // 身份域密码策略（/api/accounts/:id/password-policy）
  app.get('/api/accounts/:id/password-policy', requireAuth, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const { client, domain, domainUrl } = await resolveIdcsDomain(c, acc);
    if (!domain || !domainUrl) {
      return c.json({
        policy: { accountId: acc.id, supported: false, expiresAfterDays: null },
        notice: '当前租户未发现活跃的身份域',
      });
    }
    const policies = await listPasswordPolicies(client, domainUrl);
    const p = policies[0];
    return c.json({
      policy: {
        accountId: acc.id,
        supported: true,
        domainName: domain.displayName,
        domainUrl,
        policyId: p?.id,
        policyName: p?.name,
        expiresAfterDays: p?.passwordExpiresAfter ?? null,
        warnBeforeDays: p?.passwordExpireWarning ?? null,
        minLength: p?.minLength ?? null,
      },
      notice: p ? '已读取身份域密码策略' : '身份域未返回密码策略对象',
    });
  });

  app.patch('/api/accounts/:id/password-policy', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const body = await parseJsonBody<{ days?: number | null; disable?: boolean }>(c);
    const { client, domain, domainUrl } = await resolveIdcsDomain(c, acc);
    if (!domain || !domainUrl) {
      throw new ApiHttpError(400, 'unsupported', '当前租户无可用身份域');
    }
    const policies = await listPasswordPolicies(client, domainUrl);
    const target = policies[0];
    if (!target) throw new ApiHttpError(404, 'not_found', '未找到身份域密码策略');
    const days = body.disable ? null : (body.days ?? null);
    const updated = await setPasswordExpiry(client, domainUrl, target.id, days);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'password_policy_update',
      accountId: acc.id,
      target: target.id,
      detail: `days=${days === null ? 'never' : days}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({
      policy: {
        accountId: acc.id,
        supported: true,
        domainName: domain.displayName,
        domainUrl,
        policyId: updated.id,
        policyName: updated.name,
        expiresAfterDays: updated.passwordExpiresAfter ?? null,
        warnBeforeDays: updated.passwordExpireWarning ?? null,
        minLength: updated.minLength ?? null,
      },
      notice: '身份域密码策略已更新',
    });
  });

  // IDCS 身份域用户管理与租户设置
  app.get('/api/accounts/:id/iam/users', requireAuth, requireAdmin, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const { client, domain, domainUrl } = await resolveIdcsDomain(c, acc, c.req.query('region'));
    if (!domain || !domainUrl) {
      return c.json({ supported: false, items: [], users: [] });
    }
    const rawUsers = await listIdcsUsers(client, domainUrl);
    const items = rawUsers.map((u) => ({
      id: u.id,
      userName: u.userName,
      displayName: u.displayName ?? u.userName,
      email: getPrimaryEmail(u),
      active: Boolean(u.active),
      domainName: domain.displayName,
    }));
    return c.json({
      supported: true,
      domainName: domain.displayName,
      domainUrl,
      items,
      users: items,
    });
  });

  app.post('/api/accounts/:id/iam/users/:uid/action', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const actor = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const uid = c.req.param('uid').trim();
    const body = await parseJsonBody<{
      region?: string;
      action?: 'reset_password' | 'enable' | 'disable';
    }>(c);
    const { client, domainUrl } = await resolveIdcsDomain(c, acc, body.region);
    if (!domainUrl) throw new ApiHttpError(400, 'unsupported', '当前租户无可用身份域');

    if (body.action === 'enable' || body.action === 'disable') {
      await setIdcsUserActive(client, domainUrl, uid, body.action === 'enable');
      await writeAudit(c.env.DB, {
        userId: actor.id,
        actorKind: 'session',
        action: `iam_user_${body.action}`,
        accountId: acc.id,
        target: uid,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ ok: true, message: body.action === 'enable' ? '用户已启用' : '用户已停用' });
    }

    if (body.action === 'reset_password') {
      const tempPwd = `${generateRescuePassword(16)}!9`;
      await resetIdcsUserPassword(client, domainUrl, uid, tempPwd);
      await writeAudit(c.env.DB, {
        userId: actor.id,
        actorKind: 'session',
        action: 'iam_user_reset_password',
        accountId: acc.id,
        target: uid,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ ok: true, message: '密码已重置', temporaryPassword: tempPwd });
    }

    throw new ApiHttpError(422, 'invalid_action', 'action 仅支持 reset_password / enable / disable');
  });

  app.get('/api/accounts/:id/iam/settings', requireAuth, requireAdmin, async (c) => {
    const acc = await requireAccount(c, c.req.param('id'));
    const { client, region, domain, domainUrl } = await resolveIdcsDomain(c, acc, c.req.query('region'));
    if (!domain || !domainUrl) {
      return c.json({
        region,
        supported: false,
        passwordNeverExpires: false,
        notificationRecipients: [],
        notice: '当前租户未发现活跃的身份域',
      });
    }
    const [policies, notif] = await Promise.all([
      listPasswordPolicies(client, domainUrl).catch(() => []),
      getNotificationSetting(client, domainUrl).catch(() => null),
    ]);
    const p = policies[0];
    return c.json({
      region,
      domainName: domain.displayName,
      policyId: p?.id,
      passwordExpiresAfter: p?.passwordExpiresAfter ?? null,
      passwordNeverExpires: p ? p.passwordExpiresAfter === null || p.passwordExpiresAfter === undefined || p.passwordExpiresAfter === 0 : false,
      notificationRecipients: notif?.setting.testRecipients ?? [],
      supported: true,
    });
  });

  app.put('/api/accounts/:id/iam/settings', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const actor = c.get('user')!;
    const acc = await requireAccount(c, c.req.param('id'));
    const body = await parseJsonBody<{
      region?: string;
      passwordNeverExpires?: boolean;
      notificationRecipients?: string[];
    }>(c);
    const { client, region, domain, domainUrl } = await resolveIdcsDomain(c, acc, body.region);
    if (!domain || !domainUrl) throw new ApiHttpError(400, 'unsupported', '当前租户无可用身份域');

    const policies = await listPasswordPolicies(client, domainUrl);
    let policyId = policies[0]?.id;
    let expiresAfter: number | null = policies[0]?.passwordExpiresAfter ?? null;
    if (policyId && body.passwordNeverExpires !== undefined) {
      const updated = await setPasswordExpiry(
        client,
        domainUrl,
        policyId,
        body.passwordNeverExpires ? null : 120,
      );
      expiresAfter = updated.passwordExpiresAfter ?? null;
    }

    let recipients: string[] = [];
    if (Array.isArray(body.notificationRecipients)) {
      const updatedNotif = await updateNotificationRecipients(
        client,
        domainUrl,
        body.notificationRecipients,
      );
      recipients = updatedNotif.testRecipients;
    }

    await writeAudit(c.env.DB, {
      userId: actor.id,
      actorKind: 'session',
      action: 'iam_settings_update',
      accountId: acc.id,
      target: domain.displayName,
      detail: `neverExpires=${Boolean(body.passwordNeverExpires)} recipients=${recipients.length}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({
      region,
      domainName: domain.displayName,
      policyId,
      passwordExpiresAfter: expiresAfter,
      passwordNeverExpires: expiresAfter === null || expiresAfter === 0,
      notificationRecipients: recipients,
      supported: true,
    });
  });
}

export interface FetchQuotaOptions {
  onError?: (err: unknown) => void;
  shouldStop?: () => boolean;
  availabilityDomains?: string[];
  onAvailabilityDomains?: (ads: string[]) => void;
}

export async function fetchAccountQuotaItems(
  client: Awaited<ReturnType<typeof buildOciClientForAccount>>,
  acc: Pick<AccountRow, 'tenancy_ocid' | 'compartment_ocid'>,
  region: string,
  opts?: FetchQuotaOptions,
) {
  const comp = acc.compartment_ocid || acc.tenancy_ocid;
  const specs = [
    { key: 'ocpu', service: LIMIT_SERVICE_COMPUTE, name: LIMIT_ARM_CORES, label: 'ARM OCPU' },
    { key: 'memory', service: LIMIT_SERVICE_COMPUTE, name: LIMIT_ARM_MEMORY, label: 'ARM 内存 (GB)' },
    { key: 'micro', service: LIMIT_SERVICE_COMPUTE, name: LIMIT_E2_MICRO_VMS, label: 'AMD E2.1.Micro' },
    { key: 'block', service: LIMIT_SERVICE_BLOCK_STORAGE, name: LIMIT_STORAGE_GB, label: '免费存储 (GB)' },
  ];

  const preloadedAds = (opts?.availabilityDomains ?? []).map((ad) => ad.trim()).filter(Boolean);
  let adDiscoveryPromise: Promise<string[]> | null = null;
  const resolveAvailabilityDomains = async (): Promise<string[]> => {
    if (preloadedAds.length > 0) return preloadedAds;
    if (!adDiscoveryPromise) {
      adDiscoveryPromise = listAvailabilityDomains(client, region, client.tenancyOcid)
        .then((list) => {
          const names = [...new Set(list.map((ad) => ad.name?.trim()).filter(Boolean) as string[])];
          if (names.length > 0) opts?.onAvailabilityDomains?.(names);
          return names;
        })
        .catch((err) => {
          adDiscoveryPromise = null;
          throw err;
        });
    }
    return adDiscoveryPromise;
  };

  const items = new Array<{
    key: string;
    name: string;
    label: string;
    used: number;
    limit: number;
    known: boolean;
    unlimited?: boolean;
    error?: string;
  }>(specs.length);

  let cursor = 0;
  const workerCount = Math.min(2, specs.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < specs.length) {
        const idx = cursor++;
        const s = specs[idx]!;
        if (opts?.shouldStop?.()) {
          items[idx] = {
            key: s.key,
            name: s.name,
            label: s.label,
            used: 0,
            limit: 0,
            known: false,
            error: 'skipped_stopped',
          };
          continue;
        }
        try {
          const { used, limit } = await getScopedQuota(client, region, comp, s.service, s.name, {
            availabilityDomains: preloadedAds.length > 0 ? preloadedAds : undefined,
            resolveAvailabilityDomains,
          });
          const unlimited = limit >= 100_000_000;
          items[idx] = {
            key: s.key,
            name: s.name,
            label: s.label,
            used,
            limit,
            known: true,
            ...(unlimited ? { unlimited: true } : {}),
          };
        } catch (err) {
          opts?.onError?.(err);
          items[idx] = {
            key: s.key,
            name: s.name,
            label: s.label,
            used: 0,
            limit: 0,
            known: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }),
  );
  return items;
}
