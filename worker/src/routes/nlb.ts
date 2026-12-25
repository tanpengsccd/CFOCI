import type { Hono } from 'hono';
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
import { normalizeRegion } from '../oci';
import { buildOciClientForAccount, getAccountRow } from '../services/accountsvc';
import { getInstanceRow } from '../services/instancesvc';
import { disableNlb500mJob, enableNlb500mJob, inspectNlb500m } from '../services/nlbsvc';

export function registerNlbRoutes(app: Hono<OpsAppEnv>): void {
  app.get('/api/accounts/:id/instances/:instanceId/nlb-500m', requireAuth, async (c) => {
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const instanceId = c.req.param('instanceId').trim();
    if (!instanceId) throw new ApiHttpError(400, 'missing_instance', '缺少 instanceId');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(c.req.query('region') || '') || acc.default_region;
    const status = await inspectNlb500m(client, acc.compartment_ocid || acc.tenancy_ocid, region, instanceId);
    return c.json(status);
  });

  app.post('/api/accounts/:id/instances/:instanceId/nlb-500m/enable', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const instanceId = c.req.param('instanceId').trim();
    if (!instanceId) throw new ApiHttpError(400, 'missing_instance', '缺少 instanceId');
    const body = await parseJsonBody<{
      region?: string;
      sshPort?: number;
      allowPaidFallback?: boolean;
    }>(c, true);

    if (
      body.sshPort !== undefined &&
      (typeof body.sshPort !== 'number' || !Number.isInteger(body.sshPort) || body.sshPort < 1 || body.sshPort > 65535)
    ) {
      throw new ApiHttpError(422, 'invalid_ssh_port', 'sshPort 必须为 1–65535 之间的整数');
    }

    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(body.region || c.req.query('region') || '') || acc.default_region;
    const cached = await getInstanceRow(c.env.DB, instanceId);
    const instanceName = cached?.display_name || instanceId;

    const result = await enableNlb500mJob(c.env, box, acc, client, {
      region,
      instanceId,
      instanceName,
      sshPort: body.sshPort,
      allowPaidFallback: body.allowPaidFallback,
    });

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'nlb_500m_enable',
      accountId: acc.id,
      target: instanceId,
      detail: `region=${region} sshPort=${body.sshPort ?? 22} allowPaid=${Boolean(body.allowPaidFallback)} jobId=${result.jobId}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json(result, 202);
  });

  app.post('/api/accounts/:id/instances/:instanceId/nlb-500m/disable', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const instanceId = c.req.param('instanceId').trim();
    const body = await parseJsonBody<{ region?: string; nlbId?: string }>(c);
    const nlbId = (body.nlbId ?? '').trim();
    if (!nlbId) throw new ApiHttpError(422, 'missing_nlb_id', '缺少 nlbId');

    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const region = normalizeRegion(body.region || c.req.query('region') || '') || acc.default_region;

    const result = await disableNlb500mJob(c.env, acc, client, {
      region,
      instanceId,
      nlbId,
    });

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'nlb_500m_disable',
      accountId: acc.id,
      target: nlbId,
      detail: `region=${region} instanceId=${instanceId} jobId=${result.jobId}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json(result, 202);
  });
}
