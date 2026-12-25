import type { Hono } from 'hono';
import { writeAudit } from '../db';
import {
  ApiHttpError,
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
import { normalizeRegion } from '../oci';
import { getAccountRow } from '../services/accountsvc';
import {
  revealRescueJobPassword,
  startAutoRescueJob,
  type AutoRescueRequest,
} from '../services/rescuesvc';

export function registerRescueRoutes(app: Hono<OpsAppEnv>): void {
  app.post(
    '/api/accounts/:id/instances/:instanceId/auto-rescue',
    requireAuth,
    requireAdmin,
    requireDangerTotp,
    async (c) => {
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
    },
  );

  // 管理员专属：阅后即焚查阅 9 步自动救砖生成的一次性高熵随机密码（需 Tier 2 管理员验密）
  app.post('/api/jobs/:id/reveal-rescue-password', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{ admin_password?: string; adminPassword?: string }>(c, true);
    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const jobId = c.req.param('id').trim();
    if (!jobId) throw new ApiHttpError(400, 'missing_job_id', '缺少任务 ID');
    const box = await resolveCryptoBox(c.env);
    const revealed = await revealRescueJobPassword(c.env.DB, box, jobId);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'rescue_password_reveal',
      accountId: revealed.accountId,
      target: revealed.instanceName,
      detail: `jobId=${jobId} burned=true`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({ password: revealed.password });
  });
}
