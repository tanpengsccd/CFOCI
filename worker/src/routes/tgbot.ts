import type { Hono } from 'hono';
import { writeAudit } from '../db';
import {
  ApiHttpError,
  extractInlineAdminPassword,
  getClientIp,
  parseJsonBody,
  requireAuth,
  requireTier2AdminPassword,
  resolveCryptoBox,
  type OpsAppEnv,
  type OpsContext,
} from '../middleware';
import {
  handleTelegramWebhookUpdate,
  loadTgBotConfig,
  registerTelegramWebhook,
  saveTgBotConfig,
  sendTelegramDailyReport,
  testTelegramBot,
  tgConfigToDto,
  verifyWebhookRequest,
  type TgBotConfigUpdateInput,
  type TgUpdate,
} from '../services/tgbot';

const TG_WEBHOOK_SECRET_HEADER = 'X-Telegram-Bot-Api-Secret-Token';

export function registerTgBotRoutes(app: Hono<OpsAppEnv>): void {
  app.get('/api/tgbot/config', requireAuth, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const cfg = await loadTgBotConfig(c.env.DB, box);
    return c.json(tgConfigToDto(cfg));
  });

  // PUT /api/tgbot/config（Tier 2 验密 + 缺 Token/白名单同源硬拦截）
  app.put('/api/tgbot/config', requireAuth, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<
      TgBotConfigUpdateInput & { admin_password?: string; adminPassword?: string }
    >(c);

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const saved = await saveTgBotConfig(c.env.DB, box, body);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'tgbot_config_update',
      target: 'tgbot',
      detail: `enabled=${saved.enabled} mode=webhook chats=${saved.chatIds.length} daily=${saved.dailyReportEnabled} hour=${saved.dailyReportHour} tz=${saved.dailyReportTimezone}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    return c.json({ config: tgConfigToDto(saved) });
  });

  // 注册 Telegram Webhook（绑定 secret_token）
  app.post('/api/tgbot/register-webhook', requireAuth, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{ webhookUrl?: string }>(c, true);
    const origin = new URL(c.req.url).origin;
    try {
      const res = await registerTelegramWebhook(c.env.DB, box, origin, body.webhookUrl);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'tgbot_register_webhook',
        target: res.webhookUrl,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json(res);
    } catch (err) {
      if (err instanceof ApiHttpError) throw err;
      throw new ApiHttpError(502, 'tgbot_webhook_register_failed', err instanceof Error ? err.message : String(err));
    }
  });

  app.post('/api/tgbot/test', requireAuth, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{ botToken?: string; chatIds?: string[] }>(c, true);
    try {
      const res = await testTelegramBot(c.env.DB, box, body);
      return c.json(res);
    } catch (err) {
      if (err instanceof ApiHttpError) throw err;
      throw new ApiHttpError(502, 'tgbot_test_failed', err instanceof Error ? err.message : String(err));
    }
  });

  // 每日播报手动触发/测试（同时兼容 /api/tgbot/daily-report/run 与 /api/tgbot/daily-report/test）
  const dailyReportHandler = async (c: OpsContext) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    try {
      const res = await sendTelegramDailyReport(c.env.DB, box);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'tgbot_daily_report',
        target: 'tgbot',
        detail: `sent=${res.sent}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json(res);
    } catch (err) {
      if (err instanceof ApiHttpError) throw err;
      throw new ApiHttpError(502, 'tgbot_daily_report_failed', err instanceof Error ? err.message : String(err));
    }
  };
  app.post('/api/tgbot/daily-report/run', requireAuth, dailyReportHandler);
  app.post('/api/tgbot/daily-report/test', requireAuth, dailyReportHandler);

  // 公开 Webhook 端点（常量时间校验 X-Telegram-Bot-Api-Secret-Token + Chat ID 白名单）
  app.post('/api/tgbot/webhook', async (c) => {
    const box = await resolveCryptoBox(c.env);
    const providedSecret = (c.req.header(TG_WEBHOOK_SECRET_HEADER) ?? '').trim();
    const check = await verifyWebhookRequest(c.env.DB, box, providedSecret);
    if (!check.active) {
      throw new ApiHttpError(404, 'webhook_disabled', 'Telegram Bot Webhook 未启用');
    }
    if (!check.valid) {
      throw new ApiHttpError(403, 'invalid_webhook_secret', 'Webhook Secret 校验失败');
    }

    const update = await parseJsonBody<TgUpdate>(c);
    const res = await handleTelegramWebhookUpdate(
      c.env,
      box,
      check.config,
      update,
      getClientIp(c),
    );
    return c.json({ ok: true, handled: res.handled });
  });
}
