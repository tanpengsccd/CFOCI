import type { Hono } from 'hono';
import type { EncryptedBackupEnvelope } from '../crypto';
import { writeAudit } from '../db';
import {
  ApiHttpError,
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
import { resolveBuildInfo } from '../lib/buildInfo';
import {
  dryRunBackupImport,
  exportEncryptedBackup,
  restoreEncryptedBackup,
} from '../services/backupsvc';

export function registerBackupRoutes(app: Hono<OpsAppEnv>): void {
  // POST /api/backup/export（管理员 + Tier 2 验密 + PBKDF2-SHA256 + AES-256-GCM 加密全量导出）
  app.post('/api/backup/export', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      passphrase?: string;
      includeAuditLogs?: boolean;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const envelope = await exportEncryptedBackup(c.env.DB, box, {
      passphrase: body.passphrase ?? '',
      version: resolveBuildInfo(c.env).version,
      includeAuditLogs: Boolean(body.includeAuditLogs),
    });

    const counts = (envelope.meta?.counts ?? {}) as Record<string, number>;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'backup_export',
      target: envelope.format,
      detail: `accounts=${counts.accounts ?? 0} channels=${counts.notifyChannels ?? 0} includeAudit=${Boolean(body.includeAuditLogs)}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json(envelope);
  });

  // POST /api/backup/import/dry-run（管理员只读校验，绝不修改数据库）
  app.post('/api/backup/import/dry-run', requireAuth, requireAdmin, async (c) => {
    const body = await parseJsonBody<{
      backup?: EncryptedBackupEnvelope;
      passphrase?: string;
      mode?: string;
    }>(c);

    const result = await dryRunBackupImport(
      c.env.DB,
      body.backup as EncryptedBackupEnvelope,
      body.passphrase ?? '',
      body.mode,
    );
    return c.json(result);
  });

  // POST /api/backup/import 与 POST /api/backup/import/restore（Tier 2 + RESTORE 确认 + 保留会话防自锁）
  const restoreHandler = async (c: OpsContext) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      backup?: EncryptedBackupEnvelope;
      passphrase?: string;
      mode?: string;
      confirmPhrase?: string;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    if ((body.confirmPhrase ?? '').trim() !== 'RESTORE') {
      throw new ApiHttpError(422, 'confirm_phrase_mismatch', '请输入确认词 RESTORE 以执行备份恢复');
    }

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const restored = await restoreEncryptedBackup(
      c.env.DB,
      box,
      body.backup as EncryptedBackupEnvelope,
      body.passphrase ?? '',
      body.mode,
    );

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'backup_import',
      target: body.mode || 'merge',
      detail: `accounts=${restored.accounts ?? 0} channels=${restored.notifyChannels ?? 0} settings=${restored.settings ?? 0}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({ ok: true, restored });
  };

  app.post('/api/backup/import', requireAuth, requireAdmin, restoreHandler);
  app.post('/api/backup/import/restore', requireAuth, requireAdmin, restoreHandler);
}
