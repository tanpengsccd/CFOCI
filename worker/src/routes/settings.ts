import type { Hono } from 'hono';
import { getSetting, listAuditLogs, writeAudit, type AuditActorKind } from '../db';
import {
  ApiHttpError,
  ensureDangerTotp,
  extractInlineAdminPassword,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAuth,
  requireTier2AdminPassword,
  resolveCryptoBox,
  type OpsAppEnv,
  type OpsContext,
} from '../middleware';
import { knownRegions } from '../oci';
import { listAccounts } from '../services/accountsvc';
import { queryInstances } from '../services/instancesvc';
import {
  MAX_ADMIN_ACTION_DELAY_SECS,
  MIN_ADMIN_ACTION_DELAY_SECS,
  getAppSettings,
  updateAppSettings,
} from '../services/settings';

function escapeCsvCell(value: string): string {
  if (!value) return '';
  const trimmed = value.replace(/^[ \n]+/, '');
  const first = value[0]!;
  const check = trimmed ? trimmed[0]! : first;
  const formulaChars = new Set(['=', '+', '-', '@', '\t', '\r']);
  const safe = formulaChars.has(first) || formulaChars.has(check) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

async function handleListAudit(c: OpsContext) {
  const actorKind = c.req.query('actorKind')?.trim() as AuditActorKind | undefined;
  const accountId = c.req.query('accountId')?.trim() || undefined;
  const action = c.req.query('action')?.trim() || undefined;
  const limit = Number(c.req.query('limit') ?? 100);
  const beforeId = Number(c.req.query('beforeId') ?? 0);

  const page = await listAuditLogs(c.env.DB, {
    actorKind: actorKind || undefined,
    accountId,
    action,
    beforeId: Number.isFinite(beforeId) && beforeId > 0 ? beforeId : undefined,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 100,
  });

  const entries = page.entries.map((e) => ({
    ...e,
    createdAt: new Date(e.createdAt * 1000).toISOString(),
  }));

  let total: number | undefined;
  if (!beforeId) {
    if (!page.hasMore) {
      // 首页已完整返回全部记录时直接复用条数，零额外全表 COUNT(*) 读行消耗
      total = entries.length;
    } else if (actorKind || accountId || action) {
      // 仅在存在索引筛选条件时统计命中总数（走 idx_audit_actor_kind / idx_audit_account / idx_audit_action_id 覆盖索引）
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (actorKind) {
        clauses.push('actor_kind = ?');
        params.push(actorKind);
      }
      if (accountId) {
        clauses.push('account_id = ?');
        params.push(accountId);
      }
      if (action) {
        clauses.push('action = ?');
        params.push(action);
      }
      const row = await c.env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM audit_logs WHERE ${clauses.join(' AND ')}`,
      )
        .bind(...params)
        .first<{ cnt: number }>();
      total = row?.cnt ?? entries.length;
    }
  }

  return c.json({ entries, hasMore: page.hasMore, ...(total !== undefined ? { total } : {}) });
}

async function handleExportAudit(c: OpsContext) {
  const format = (c.req.query('format') ?? 'csv').trim().toLowerCase();
  const actorKind = c.req.query('actorKind')?.trim() as AuditActorKind | undefined;
  const accountId = c.req.query('accountId')?.trim() || undefined;
  const action = c.req.query('action')?.trim() || undefined;

  const page = await listAuditLogs(c.env.DB, {
    actorKind: actorKind || undefined,
    accountId,
    action,
    limit: 500,
  });

  const dateTag = new Date().toISOString().slice(0, 10);
  if (format === 'json') {
    const payload = page.entries.map((e) => ({
      ...e,
      createdAt: new Date(e.createdAt * 1000).toISOString(),
    }));
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="audit-${dateTag}.json"`,
      },
    });
  }

  // 流式生成 UTF-8 BOM CSV
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0xef, 0xbb, 0xbf]));
      controller.enqueue(encoder.encode('时间,操作,账号,目标,详情,IP,结果\n'));
      for (const e of page.entries) {
        const line = [
          new Date(e.createdAt * 1000).toISOString().replace('T', ' ').slice(0, 19),
          e.action,
          e.accountId,
          e.target,
          e.detail,
          e.ip,
          e.result,
        ]
          .map(escapeCsvCell)
          .join(',');
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit-${dateTag}.csv"`,
    },
  });
}

export function registerSettingsAndOverviewRoutes(app: Hono<OpsAppEnv>): void {
  // 系统设置
  app.get('/api/settings', requireAuth, async (c) => {
    const [settings, box] = await Promise.all([
      getAppSettings(c.env.DB),
      resolveCryptoBox(c.env),
    ]);
    return c.json({
      ...settings,
      masterKeySource: box.masterKeySource,
    });
  });

  app.patch('/api/settings', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      allowTerminate?: boolean;
      allowBulkActions?: boolean;
      requireTotpForDanger?: boolean;
      confirmForceRestart?: boolean;
      syncIntervalMinutes?: number;
      checkIntervalHours?: number;
      auditRetentionDays?: number;
      language?: string;
      admin_action_delay_secs?: number;
      adminActionDelaySecs?: number;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    if (
      body.admin_action_delay_secs !== undefined &&
      body.adminActionDelaySecs !== undefined &&
      body.admin_action_delay_secs !== body.adminActionDelaySecs
    ) {
      throw new ApiHttpError(422, 'invalid_delay_secs', '高危操作延迟撤回秒数字段取值冲突');
    }
    const delaySecs =
      body.admin_action_delay_secs !== undefined
        ? body.admin_action_delay_secs
        : body.adminActionDelaySecs;

    if (
      delaySecs !== undefined &&
      (!Number.isInteger(delaySecs) ||
        delaySecs < MIN_ADMIN_ACTION_DELAY_SECS ||
        delaySecs > MAX_ADMIN_ACTION_DELAY_SECS)
    ) {
      throw new ApiHttpError(
        422,
        'invalid_delay_secs',
        `高危操作延迟撤回秒数必须在 ${MIN_ADMIN_ACTION_DELAY_SECS}–${MAX_ADMIN_ACTION_DELAY_SECS} 之间`,
      );
    }

    const current = await getAppSettings(c.env.DB);
    if (body.requireTotpForDanger === true && user.totp_enabled !== 1) {
      throw new ApiHttpError(409, 'totp_not_enabled', '请先绑定两步验证后再开启危险操作复核');
    }

    const inlinePwd = extractInlineAdminPassword(body);
    if (delaySecs !== undefined || inlinePwd) {
      await requireTier2AdminPassword(c, inlinePwd);
    }

    // 放宽安全策略时：已启用危险操作 TOTP 复核走 ensureDangerTotp；未绑定 TOTP（或未启用 TOTP 危险复核）强制走 Tier 2 管理员密码二次验证
    const loosens =
      (current.requireTotpForDanger && body.requireTotpForDanger === false) ||
      (!current.allowTerminate && body.allowTerminate === true) ||
      (!current.allowBulkActions && body.allowBulkActions === true) ||
      (current.confirmForceRestart && body.confirmForceRestart === false) ||
      (body.auditRetentionDays !== undefined && body.auditRetentionDays !== current.auditRetentionDays);
    if (loosens) {
      const hasActiveDangerTotp = user.totp_enabled === 1 && current.requireTotpForDanger;
      if (hasActiveDangerTotp) {
        await ensureDangerTotp(c);
      } else {
        await requireTier2AdminPassword(c, inlinePwd);
      }
    }

    const updated = await updateAppSettings(c.env.DB, {
      allowTerminate: body.allowTerminate,
      allowBulkActions: body.allowBulkActions,
      requireTotpForDanger: body.requireTotpForDanger,
      confirmForceRestart: body.confirmForceRestart,
      syncIntervalMinutes: body.syncIntervalMinutes,
      checkIntervalHours: body.checkIntervalHours,
      auditRetentionDays: body.auditRetentionDays,
      language: body.language,
      adminActionDelaySecs: delaySecs,
    });
    const box = await resolveCryptoBox(c.env);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'settings_update',
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({
      settings: { ...updated, masterKeySource: box.masterKeySource },
      notice: '系统设置已保存',
    });
  });

  // 审计日志与导出（兼容 /api/audit 与 /api/audit-logs 两组路径，收口为管理员专属）
  app.get('/api/audit', requireAuth, requireAdmin, handleListAudit);
  app.get('/api/audit-logs', requireAuth, requireAdmin, handleListAudit);
  app.get('/api/audit/export', requireAuth, requireAdmin, handleExportAudit);
  app.get('/api/audit-logs/export', requireAuth, requireAdmin, handleExportAudit);

  // 全局已知区域列表
  app.get('/api/regions', requireAuth, (c) => c.json({ regions: knownRegions() }));

  // 总览
  app.get('/api/overview', requireAuth, async (c) => {
    const [accounts, instances, lastSync] = await Promise.all([
      listAccounts(c.env.DB),
      queryInstances(c.env.DB),
      getSetting(c.env.DB, 'sync.last_at'),
    ]);

    let ok = 0;
    let error = 0;
    let disabled = 0;
    const regionSet = new Set<string>();
    const attention: Array<{
      kind: string;
      accountId?: string;
      target: string;
      message: string;
      severity: 'warning' | 'danger';
    }> = [];

    for (const a of accounts) {
      if (a.enabled === 0) disabled++;
      else if (a.status === 'ok') ok++;
      else if (a.status === 'error') {
        error++;
        attention.push({
          kind: 'account.error',
          accountId: a.id,
          target: a.alias,
          message: a.status_message || '账号凭据体检异常',
          severity: 'danger',
        });
      }
      if (a.default_region) regionSet.add(a.default_region);
      for (const r of a.subscribed_regions.split(',').map((s) => s.trim()).filter(Boolean)) {
        regionSet.add(r);
      }
    }

    const byState: Record<string, number> = {};
    const distMap = new Map<string, { accountId: string; region: string; count: number }>();

    for (const inst of instances) {
      byState[inst.lifecycleState] = (byState[inst.lifecycleState] ?? 0) + 1;
      regionSet.add(inst.region);
      const dk = `${inst.accountId}|${inst.region}`;
      const cur = distMap.get(dk);
      if (cur) cur.count++;
      else distMap.set(dk, { accountId: inst.accountId, region: inst.region, count: 1 });
      if (inst.lastError) {
        attention.push({
          kind: 'instance.error',
          accountId: inst.accountId,
          target: inst.displayName || inst.id,
          message: inst.lastError,
          severity: 'warning',
        });
      }
    }

    return c.json({
      accounts: { total: accounts.length, ok, error, disabled },
      instances: { total: instances.length, byState },
      distribution: Array.from(distMap.values()),
      regions: Array.from(regionSet).sort(),
      sync: { syncing: false, lastSync: lastSync ?? '' },
      attention: attention.length > 0 ? attention : null,
    });
  });

  // 实时事件流（支持 Upgrade: websocket 透传激活 EventHub DO Hibernation，SSE 优雅降级）
  app.get('/api/events', requireAuth, async (c) => {
    if (c.env.EVENT_HUB) {
      const id = c.env.EVENT_HUB.idFromName('global');
      const stub = c.env.EVENT_HUB.get(id);
      if (c.req.header('Upgrade')?.toLowerCase() === 'websocket') {
        return stub.fetch(c.req.raw);
      }
      return stub.fetch('https://event-hub.internal/events', { method: 'GET' });
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': connected\n\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
      },
    });
  });
}
