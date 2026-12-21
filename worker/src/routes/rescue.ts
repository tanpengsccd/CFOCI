import type { Hono } from 'hono';
import { writeAudit } from '../db';
import {
  ApiHttpError,
  getClientIp,
  parseJsonBody,
  requireAuth,
  requireDangerTotp,
  resolveCryptoBox,
  type OpsAppEnv,
} from '../middleware';
import { normalizeRegion } from '../oci';
import { getAccountRow } from '../services/accountsvc';
import { startAutoRescueJob, type AutoRescueRequest } from '../services/rescuesvc';

export function registerRescueRoutes(app: Hono<OpsAppEnv>): void {
  app.post('/api/accounts/:id/instances/:instanceId/auto-rescue', requireAuth, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const acc = await getAccountRow(c.env.DB, c.req.param('id').trim());
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const instanceId = c.req.param('instanceId').trim();
    if (!instanceId) throw new ApiHttpError(400, 'missing_instance', '缺少 instanceId');

    const body = await parseJsonBody<AutoRescueRequest>(c);
    const region = normalizeRegion(body.region || c.req.query('region') || '') || acc.default_region;
    const box = await resolveCryptoBox(c.env);

    const res = await startAutoRescueJob(c.env, box, acc, region, instanceId, body);

    // 审计日志仅记录脱敏元数据，绝不写入任何随机密码或私钥
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_auto_rescue',
      accountId: acc.id,
      target: body.confirmInstanceName,
      detail: `region=${region} instanceId=${instanceId} authMode=${body.authMode} keepBackup=${body.keepBackupVolume !== false} jobId=${res.jobId}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json(res, 202);
  });
}
