import type { Hono } from 'hono';
import { checkRateLimit, ensureSchema, writeAudit } from '../db';
import { deriveCanonicalOrigin } from '../eco/sessionAuth';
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
import { runtimeNowSec } from '../services/runtime';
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
const TG_WEBHOOK_FAIL_LIMIT = 15;
const TG_WEBHOOK_FAIL_WINDOW_SEC = 5 * 60;

export function registerTgBotRoutes(app: Hono<OpsAppEnv>): void {
  app.get('/api/tgbot/config', requireAuth, requireAdmin, async (c) => {
    const box = await resolveCryptoBox(c.env);
    const cfg = await loadTgBotConfig(c.env.DB, box);
    return c.json(tgConfigToDto(cfg));
  });

  // PUT /api/tgbot/config（管理员 + Tier 2 验密 + 缺 Token/白名单同源硬拦截）
  app.put('/api/tgbot/config', requireAuth, requireAdmin, async (c) => {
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

  // 注册 Telegram Webhook（管理员 + Tier 2 验密 + HTTPS 路径与跨主机二次确认）
  app.post('/api/tgbot/register-webhook', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const box = await resolveCryptoBox(c.env);
    const body = await parseJsonBody<{
      webhookUrl?: string;
      confirmCrossHost?: boolean;
      admin_password?: string;
      adminPassword?: string;
    }>(c, true);

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const origin = deriveCanonicalOrigin(c.req.raw, c.env);
    try {
      const res = await registerTelegramWebhook(c.env.DB, box, origin, body.webhookUrl, {
        confirmCrossHost: Boolean(body.confirmCrossHost),
      });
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

  app.post('/api/tgbot/test', requireAuth, requireAdmin, async (c) => {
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
  app.post('/api/tgbot/daily-report/run', requireAuth, requireAdmin, dailyReportHandler);
  app.post('/api/tgbot/daily-report/test', requireAuth, requireAdmin, dailyReportHandler);

  // 公开 Webhook 端点（失败路径 IP 限频 + 常量时间校验 X-Telegram-Bot-Api-Secret-Token + Chat ID 白名单）
  app.post('/api/tgbot/webhook', async (c) => {
    await ensureSchema(c.env.DB);
    const ip = getClientIp(c);
    const now = runtimeNowSec();
    const failBucket = `tgbot-webhook-fail:${ip}`;
    const existingFail = await c.env.DB.prepare(
      'SELECT count, expires_at FROM rate_limits WHERE bucket_key = ?',
    )
      .bind(failBucket)
      .first<{ count: number; expires_at: number }>();
    if (existingFail && existingFail.expires_at > now && existingFail.count >= TG_WEBHOOK_FAIL_LIMIT) {
      throw new ApiHttpError(429, 'rate_limited', 'Webhook 失败尝试过于频繁，请稍后再试');
    }

    const box = await resolveCryptoBox(c.env);
    const providedSecret = (c.req.header(TG_WEBHOOK_SECRET_HEADER) ?? '').trim();
    const check = await verifyWebhookRequest(c.env.DB, box, providedSecret);
    if (!check.active) {
      await checkRateLimit(c.env.DB, failBucket, TG_WEBHOOK_FAIL_LIMIT, TG_WEBHOOK_FAIL_WINDOW_SEC, now);
      throw new ApiHttpError(404, 'webhook_disabled', 'Telegram Bot Webhook 未启用');
    }
    if (!check.valid) {
      await checkRateLimit(c.env.DB, failBucket, TG_WEBHOOK_FAIL_LIMIT, TG_WEBHOOK_FAIL_WINDOW_SEC, now);
      throw new ApiHttpError(403, 'invalid_webhook_secret', 'Webhook Secret 校验失败');
    }

    const update = await parseJsonBody<TgUpdate>(c);
    const res = await handleTelegramWebhookUpdate(
      c.env,
      box,
      check.config,
      update,
      ip,
    );
    return c.json({ ok: true, handled: res.handled });
  });
}
