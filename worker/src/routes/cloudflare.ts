import type { Hono } from 'hono';
import { getSetting, writeAudit } from '../db';
import {
  extractInlineAdminPassword,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAuth,
  requireDangerTotp,
  requireTier2AdminPassword,
  resolveCryptoBox,
  type OpsAppEnv,
} from '../middleware';
import {
  CfClient,
  SETTING_CF_DEFAULT_ZONE_ID,
  clearCfConfig,
  getSavedCfClient,
  getSavedCfToken,
  loadCfStatusFromDb,
  mapCfErrorToHttp,
  saveCfDefaultZoneId,
  saveCfStatusSnapshot,
  saveCfToken,
  unconfiguredCfStatus,
  validateCfToken,
  type CfDnsRecordInput,
  type CfDnsSyncInput,
} from '../services/cfclient';

export function registerCloudflareRoutes(app: Hono<OpsAppEnv>): void {
  app.get('/api/cloudflare/status', requireAuth, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const status = await loadCfStatusFromDb(c.env.DB, box);
    return c.json(status);
  });

  // PUT /api/cloudflare/config（管理员 + Tier 2 管理员密码二次校验 + dryRun）
  app.put('/api/cloudflare/config', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      apiToken?: string;
      defaultZoneId?: string;
      clearToken?: boolean;
      dryRun?: boolean;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const savedToken = await getSavedCfToken(c.env.DB, box);
    const savedZoneId = ((await getSetting(c.env.DB, SETTING_CF_DEFAULT_ZONE_ID)) ?? '').trim();

    let effToken = savedToken;
    if (body.clearToken) effToken = '';
    else if (typeof body.apiToken === 'string' && body.apiToken.trim()) effToken = body.apiToken.trim();

    let effZone = savedZoneId;
    if (body.clearToken) effZone = '';
    else if (typeof body.defaultZoneId === 'string') effZone = body.defaultZoneId.trim();

    if (effToken) validateCfToken(effToken);

    if (body.dryRun) {
      if (!effToken) {
        return c.json({ dryRun: true, status: unconfiguredCfStatus() });
      }
      const client = new CfClient(effToken);
      const status = await client.checkPermissions(effZone);
      return c.json({ dryRun: true, status });
    }

    if (body.clearToken) {
      await clearCfConfig(c.env.DB);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'cf_config_update',
        target: 'cloudflare',
        detail: 'clear_token=true',
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json(unconfiguredCfStatus());
    }

    if (typeof body.apiToken === 'string' && body.apiToken.trim()) {
      await saveCfToken(c.env.DB, box, effToken);
    }
    if (typeof body.defaultZoneId === 'string') {
      await saveCfDefaultZoneId(c.env.DB, effZone);
    }

    let status = unconfiguredCfStatus();
    if (effToken) {
      const client = new CfClient(effToken);
      status = await client.checkPermissions(effZone);
      await saveCfStatusSnapshot(c.env.DB, status);
    }

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'cf_config_update',
      target: 'cloudflare',
      detail: `tokenHint=${status.tokenHint} defaultZoneId=${status.defaultZoneId} missing=${status.missing.length}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(status);
  });

  app.post('/api/cloudflare/check', requireAuth, requireAdmin, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{ apiToken?: string; defaultZoneId?: string }>(c, true);
    const draftToken = (body.apiToken ?? '').trim();
    const isDraft = draftToken.length > 0;
    const token = isDraft ? draftToken : await getSavedCfToken(c.env.DB, box);
    if (!token) return c.json(unconfiguredCfStatus());

    const zoneId =
      (body.defaultZoneId ?? '').trim() ||
      ((await getSetting(c.env.DB, SETTING_CF_DEFAULT_ZONE_ID)) ?? '').trim();

    try {
      const client = new CfClient(token);
      const status = await client.checkPermissions(zoneId);
      if (!isDraft) {
        await saveCfStatusSnapshot(c.env.DB, status);
      }
      return c.json(status);
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });

  app.get('/api/cloudflare/zones', requireAuth, requireAdmin, async (c) => {
    const box = await resolveCryptoBox(c.env);
    try {
      const { client } = await getSavedCfClient(c.env.DB, box);
      const items = await client.listZones();
      return c.json({ items });
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });

  app.get('/api/cloudflare/zones/:zoneId/records', requireAuth, requireAdmin, async (c) => {
    const box = await resolveCryptoBox(c.env);
    try {
      const { client } = await getSavedCfClient(c.env.DB, box);
      const items = await client.listDnsRecords(
        c.req.param('zoneId'),
        c.req.query('type'),
        c.req.query('name'),
      );
      return c.json({ items });
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });

  app.post('/api/cloudflare/zones/:zoneId/records', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<CfDnsRecordInput>(c);
    try {
      const { client } = await getSavedCfClient(c.env.DB, box);
      const item = await client.createDnsRecord(c.req.param('zoneId'), body);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'cf_dns_create',
        target: item.name,
        detail: `zone=${item.zoneId} type=${item.type} content=${item.content}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ item }, 201);
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });

  app.put('/api/cloudflare/zones/:zoneId/records/:recordId', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<CfDnsRecordInput>(c);
    try {
      const { client } = await getSavedCfClient(c.env.DB, box);
      const item = await client.updateDnsRecord(
        c.req.param('zoneId'),
        c.req.param('recordId'),
        body,
      );
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'cf_dns_update',
        target: item.name,
        detail: `zone=${item.zoneId} record=${item.id} type=${item.type} content=${item.content}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ item });
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });

  app.delete('/api/cloudflare/zones/:zoneId/records/:recordId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const zoneId = c.req.param('zoneId');
    const recordId = c.req.param('recordId');
    try {
      const { client } = await getSavedCfClient(c.env.DB, box);
      await client.deleteDnsRecord(zoneId, recordId);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'cf_dns_delete',
        target: recordId,
        detail: `zone=${zoneId}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ ok: true });
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });

  app.post('/api/cloudflare/dns/sync', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<CfDnsSyncInput>(c);
    try {
      const { client } = await getSavedCfClient(c.env.DB, box);
      const res = await client.syncDnsRecord(body);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'cf_dns_sync',
        target: res.record.name,
        detail: `action=${res.action} zone=${res.zoneId} type=${res.record.type} ip=${res.record.content}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ ok: true, ...res });
    } catch (err) {
      mapCfErrorToHttp(err);
    }
  });
}
