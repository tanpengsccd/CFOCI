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
import {
  createChannel,
  deleteChannel,
  getChannelKinds,
  getChannelRow,
  getNotifyEventDefs,
  listChannels,
  rowToChannelDto,
  scrubChannelError,
  sendViaChannelConfig,
  updateChannel,
  validateChannelConfig,
} from '../services/notify';
import { runtimeNowSec } from '../services/runtime';

export function registerNotificationRoutes(app: Hono<OpsAppEnv>): void {
  app.get('/api/notifications/channels', requireAuth, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const rows = await listChannels(c.env.DB, box);
    return c.json({
      channels: rows.map((r) => rowToChannelDto(r, true)),
      kinds: getChannelKinds(),
    });
  });

  app.get('/api/notifications/events', requireAuth, (c) => {
    return c.json({ events: getNotifyEventDefs() });
  });

  app.post('/api/notifications/channels', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      kind?: string;
      name?: string;
      config?: Record<string, string>;
      events?: string[];
    }>(c);

    const created = await createChannel(
      c.env.DB,
      {
        kind: (body.kind ?? '').trim(),
        name: body.name ?? '',
        config: body.config ?? {},
        events: Array.isArray(body.events) ? body.events.map(String) : [],
      },
      box,
    );

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'channel_create',
      target: created.name,
      detail: created.kind,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(rowToChannelDto(created, true), 201);
  });

  app.patch('/api/notifications/channels/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      name?: string;
      config?: Record<string, string>;
      events?: string[];
      enabled?: boolean;
    }>(c);

    const updated = await updateChannel(c.env.DB, c.req.param('id').trim(), body, box);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'channel_update',
      target: updated.name,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(rowToChannelDto(updated, true));
  });

  app.delete('/api/notifications/channels/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id').trim();
    const existing = await getChannelRow(c.env.DB, id);
    if (!existing) throw new ApiHttpError(404, 'not_found', '通知渠道不存在');
    await deleteChannel(c.env.DB, id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'channel_delete',
      target: existing.name,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  // 已保存渠道直测（始终返回 200，成功与否看 ok）
  app.post('/api/notifications/channels/:id/test', requireAuth, requireAdmin, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const row = await getChannelRow(c.env.DB, c.req.param('id').trim(), box);
    if (!row) throw new ApiHttpError(404, 'not_found', '通知渠道不存在');
    const config = JSON.parse(row.config || '{}') as Record<string, string>;
    const now = runtimeNowSec();

    try {
      await sendViaChannelConfig(row.kind, config, {
        event: 'test',
        title: 'CFOCI 通知通道测试',
        body: '这是一条来自 CFOCI 面板的连通性测试消息。',
        fields: { 渠道: row.name, 类型: row.kind },
      });
      await c.env.DB.prepare(
        'UPDATE notification_channels SET last_error = ?, last_sent_at = ?, updated_at = ? WHERE id = ?',
      )
        .bind('', now, now, row.id)
        .run();
      return c.json({ ok: true });
    } catch (err) {
      const scrubbed = scrubChannelError(err instanceof Error ? err.message : String(err), config);
      await c.env.DB.prepare(
        'UPDATE notification_channels SET last_error = ?, updated_at = ? WHERE id = ?',
      )
        .bind(scrubbed, now, row.id)
        .run();
      return c.json({ ok: false, error: scrubbed });
    }
  });

  // 草稿直测（未入库前即可测试发送）
  app.post('/api/notifications/test', requireAuth, requireAdmin, async (c) => {
    const body = await parseJsonBody<{
      kind?: string;
      name?: string;
      config?: Record<string, string>;
    }>(c);
    const kind = (body.kind ?? '').trim();
    const config = body.config ?? {};
    validateChannelConfig(kind, config);
    try {
      await sendViaChannelConfig(kind, config, {
        event: 'test',
        title: 'CFOCI 通知草稿测试',
        body: '这是一条来自 CFOCI 面板的草稿直测消息。',
        fields: { 渠道: body.name || kind, 类型: kind },
      });
      return c.json({ ok: true });
    } catch (err) {
      return c.json({
        ok: false,
        error: scrubChannelError(err instanceof Error ? err.message : String(err), config),
      });
    }
  });
}
