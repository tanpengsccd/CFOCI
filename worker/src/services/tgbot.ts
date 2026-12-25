import {
  randomHex,
  timingSafeEqualStrings,
  type CryptoBox,
} from '../crypto';
import {
  ensureSchema,
  getSetting,
  setEncryptedSetting,
  setSetting,
  writeAudit,
} from '../db';
import { ApiHttpError } from '../middleware/errors';
import { instanceAction, type SubrequestBudget } from '../oci';
import { invalidateWorkspace } from '../routes/workspace';
import type { Env } from '../types/env';
import { buildOciClientForAccount, getAccountRow, listAccounts } from './accountsvc';
import { listHuntTasks } from './huntsvc';
import {
  changeInstancePublicIp,
  getInstanceRow,
  queryInstances,
} from './instancesvc';
import { getRuntimeFetch, getRuntimeTgApiBaseUrl, runtimeNowMs, runtimeNowSec } from './runtime';

export const SETTING_TGBOT_ENABLED = 'tgbot.enabled';
export const SETTING_TGBOT_MODE = 'tgbot.mode';
export const SETTING_TGBOT_TOKEN_ENC = 'tgbot.bot_token_enc';
export const SETTING_TGBOT_WEBHOOK_URL = 'tgbot.webhook_url';
export const SETTING_TGBOT_WEBHOOK_SECRET_ENC = 'tgbot.webhook_secret_enc';
export const SETTING_TGBOT_CHAT_IDS = 'tgbot.chat_ids';
export const SETTING_TGBOT_LAST_UPDATE_AT = 'tgbot.last_update_at';
export const SETTING_TGBOT_LAST_ERROR = 'tgbot.last_error';
export const SETTING_REPORT_DAILY_ENABLED = 'report.daily_enabled';
export const SETTING_REPORT_DAILY_HOUR = 'report.daily_hour';
export const SETTING_REPORT_DAILY_TIMEZONE = 'report.daily_timezone';
export const SETTING_REPORT_LAST_DAY = 'report.daily_last_day';

export const TG_CONFIRM_TTL_SEC = 60;
export const DEFAULT_DAILY_REPORT_HOUR = 9;
export const DEFAULT_DAILY_REPORT_TIMEZONE = 'Asia/Shanghai';
export const TG_API_DEFAULT_TIMEOUT_MS = 6_000;
const TG_WEBHOOK_SECRET_RE = /^[A-Za-z0-9_-]{16,256}$/;

const TGBOT_SETTING_KEYS = [
  SETTING_TGBOT_ENABLED,
  SETTING_TGBOT_TOKEN_ENC,
  SETTING_TGBOT_WEBHOOK_URL,
  SETTING_TGBOT_WEBHOOK_SECRET_ENC,
  SETTING_TGBOT_CHAT_IDS,
  SETTING_TGBOT_LAST_UPDATE_AT,
  SETTING_TGBOT_LAST_ERROR,
  SETTING_REPORT_DAILY_ENABLED,
  SETTING_REPORT_DAILY_HOUR,
  SETTING_REPORT_DAILY_TIMEZONE,
] as const;

export interface StoredTgBotConfig {
  enabled: boolean;
  mode: 'webhook';
  botToken: string;
  webhookUrl: string;
  webhookSecret: string;
  chatIds: string[];
  lastUpdateAt: string | null;
  lastError: string;
  dailyReportEnabled: boolean;
  dailyReportHour: number;
  dailyReportTimezone: string;
}

export interface TgBotConfigDTO {
  enabled: boolean;
  mode: 'webhook';
  hasBotToken: boolean;
  tokenHint: string;
  webhookUrl: string;
  hasWebhookSecret: boolean;
  chatIds: string[];
  running: boolean;
  lastUpdateAt: string | null;
  lastError: string;
  dailyReportEnabled: boolean;
  dailyReportHour: number;
  dailyReportTimezone: string;
}

export interface TgBotConfigUpdateInput {
  enabled: boolean;
  mode?: string;
  botToken?: string;
  clearBotToken?: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
  chatIds?: string[];
  dailyReportEnabled?: boolean;
  dailyReportHour?: number;
  dailyReportTimezone?: string;
}

export interface TgUpdate {
  update_id?: number;
  message?: {
    message_id: number;
    chat: { id: number | string };
    from?: { id: number | string; username?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    from: { id: number | string; username?: string };
    message?: { message_id: number; chat: { id: number | string } };
    data?: string;
  };
}

export function tgTokenHint(token: string): string {
  const t = token.trim();
  if (!t) return '';
  const chars = [...t];
  if (chars.length <= 8) return '••••••••';
  return `${chars.slice(0, 4).join('')}••••${chars.slice(-4).join('')}`;
}

export function scrubTgToken(msg: string, token: string): string {
  if (!msg) return '';
  return token ? msg.split(token).join('[REDACTED_TOKEN]') : msg;
}

export function normalizeChatIds(raw?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw ?? []) {
    const id = String(item).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function loadTgBotConfig(db: D1Database, box: CryptoBox): Promise<StoredTgBotConfig> {
  await ensureSchema(db);
  const placeholders = TGBOT_SETTING_KEYS.map(() => '?').join(',');
  const rows = await db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...TGBOT_SETTING_KEYS)
    .all<{ key: string; value: string }>();

  const kv = new Map<string, string>();
  for (const r of rows.results) {
    kv.set(r.key, r.value);
  }

  const enabledRaw = kv.get(SETTING_TGBOT_ENABLED) ?? null;
  const botTokenRaw = kv.get(SETTING_TGBOT_TOKEN_ENC) ?? '';
  const webhookUrl = kv.get(SETTING_TGBOT_WEBHOOK_URL) ?? null;
  const webhookSecretRaw = kv.get(SETTING_TGBOT_WEBHOOK_SECRET_ENC) ?? '';
  const chatIdsRaw = kv.get(SETTING_TGBOT_CHAT_IDS) ?? null;
  const lastUpdateAt = kv.get(SETTING_TGBOT_LAST_UPDATE_AT) ?? null;
  const lastError = kv.get(SETTING_TGBOT_LAST_ERROR) ?? null;
  const dailyEnabledRaw = kv.get(SETTING_REPORT_DAILY_ENABLED) ?? null;
  const dailyHourRaw = kv.get(SETTING_REPORT_DAILY_HOUR) ?? null;
  const dailyTzRaw = kv.get(SETTING_REPORT_DAILY_TIMEZONE) ?? null;

  const [botToken, webhookSecret] = await Promise.all([
    botTokenRaw ? box.decrypt(botTokenRaw, `setting:${SETTING_TGBOT_TOKEN_ENC}`) : Promise.resolve(''),
    webhookSecretRaw
      ? box.decrypt(webhookSecretRaw, `setting:${SETTING_TGBOT_WEBHOOK_SECRET_ENC}`)
      : Promise.resolve(''),
  ]);

  let chatIds: string[] = [];
  if (chatIdsRaw) {
    try {
      const parsed = JSON.parse(chatIdsRaw);
      if (Array.isArray(parsed)) chatIds = normalizeChatIds(parsed.map(String));
    } catch {
      chatIds = [];
    }
  }

  const parsedHour = Number(dailyHourRaw);
  const dailyReportHour =
    Number.isInteger(parsedHour) && parsedHour >= 0 && parsedHour <= 23
      ? parsedHour
      : DEFAULT_DAILY_REPORT_HOUR;

  return {
    enabled: enabledRaw === 'true',
    mode: 'webhook',
    botToken: botToken ?? '',
    webhookUrl: (webhookUrl ?? '').trim(),
    webhookSecret: webhookSecret ?? '',
    chatIds,
    lastUpdateAt: lastUpdateAt || null,
    lastError: scrubTgToken(lastError ?? '', botToken ?? ''),
    dailyReportEnabled: dailyEnabledRaw === 'true',
    dailyReportHour,
    dailyReportTimezone: dailyTzRaw?.trim() || DEFAULT_DAILY_REPORT_TIMEZONE,
  };
}

export function tgConfigToDto(cfg: StoredTgBotConfig): TgBotConfigDTO {
  return {
    enabled: cfg.enabled,
    mode: 'webhook',
    hasBotToken: cfg.botToken.length > 0,
    tokenHint: tgTokenHint(cfg.botToken),
    webhookUrl: cfg.webhookUrl,
    hasWebhookSecret: cfg.webhookSecret.length > 0,
    chatIds: cfg.chatIds,
    running: cfg.enabled && cfg.botToken.length > 0 && cfg.chatIds.length > 0,
    lastUpdateAt: cfg.lastUpdateAt,
    lastError: cfg.lastError,
    dailyReportEnabled: cfg.dailyReportEnabled,
    dailyReportHour: cfg.dailyReportHour,
    dailyReportTimezone: cfg.dailyReportTimezone,
  };
}

export async function saveTgBotConfig(
  db: D1Database,
  box: CryptoBox,
  input: TgBotConfigUpdateInput,
): Promise<StoredTgBotConfig> {
  const mode = (input.mode ?? 'webhook').trim().toLowerCase();
  if (mode && mode !== 'webhook') {
    throw new ApiHttpError(
      422,
      'invalid_tgbot_config',
      'Cloudflare Workers 仅支持纯 Webhook 模式（mode 必须为 webhook）',
    );
  }

  const dailyHour = input.dailyReportHour ?? DEFAULT_DAILY_REPORT_HOUR;
  if (!Number.isInteger(dailyHour) || dailyHour < 0 || dailyHour > 23) {
    throw new ApiHttpError(422, 'invalid_tgbot_config', 'dailyReportHour 必须在 0–23 之间');
  }
  const tz = (input.dailyReportTimezone ?? '').trim() || DEFAULT_DAILY_REPORT_TIMEZONE;
  if (!isValidTimeZone(tz)) {
    throw new ApiHttpError(422, 'invalid_tgbot_config', `无效的时区 "${tz}"`);
  }

  const cur = await loadTgBotConfig(db, box);
  let effToken = cur.botToken;
  if (input.clearBotToken) {
    effToken = '';
  } else if (input.botToken?.trim()) {
    effToken = input.botToken.trim();
  }

  const chatIds =
    input.chatIds !== undefined ? normalizeChatIds(input.chatIds) : cur.chatIds;

  const webhookUrl =
    input.webhookUrl !== undefined ? input.webhookUrl.trim() : cur.webhookUrl;
  if (webhookUrl && !webhookUrl.startsWith('https://') && !webhookUrl.startsWith('http://')) {
    throw new ApiHttpError(422, 'invalid_tgbot_config', 'webhookUrl 必须以 https:// 或 http:// 开头');
  }

  let effSecret = cur.webhookSecret;
  if (input.webhookSecret?.trim()) {
    const candidate = input.webhookSecret.trim();
    if (!TG_WEBHOOK_SECRET_RE.test(candidate)) {
      throw new ApiHttpError(
        422,
        'invalid_tgbot_config',
        'Webhook Secret 须为 16–256 位字母、数字、下划线或连字符',
      );
    }
    effSecret = candidate;
  } else if (!effSecret) {
    effSecret = randomHex(24);
  }

  const enabled = Boolean(input.enabled);
  const dailyReportEnabled =
    input.dailyReportEnabled !== undefined
      ? Boolean(input.dailyReportEnabled)
      : cur.dailyReportEnabled;

  // 与前端 LockedControlGuard 100% 同源的后端硬拦截：无 Token 或无白名单禁开双向控制与每日播报
  if (enabled) {
    if (!effToken) {
      throw new ApiHttpError(422, 'invalid_tgbot_config', '启用 Telegram Bot 前必须先配置 Bot Token');
    }
    if (chatIds.length === 0) {
      throw new ApiHttpError(422, 'invalid_tgbot_config', '启用 Telegram Bot 前必须至少配置一个授权 Chat ID 白名单');
    }
  }
  if (dailyReportEnabled) {
    if (!effToken) {
      throw new ApiHttpError(422, 'invalid_tgbot_config', '开启每日定时播报前必须先配置 Bot Token');
    }
    if (chatIds.length === 0) {
      throw new ApiHttpError(422, 'invalid_tgbot_config', '开启每日定时播报前必须至少配置一个授权 Chat ID 白名单');
    }
  }

  const now = runtimeNowSec();
  await Promise.all([
    setSetting(db, SETTING_TGBOT_ENABLED, String(enabled), now),
    setSetting(db, SETTING_TGBOT_MODE, 'webhook', now),
    setEncryptedSetting(db, box, SETTING_TGBOT_TOKEN_ENC, effToken, now),
    setSetting(db, SETTING_TGBOT_WEBHOOK_URL, webhookUrl, now),
    setEncryptedSetting(db, box, SETTING_TGBOT_WEBHOOK_SECRET_ENC, effSecret, now),
    setSetting(db, SETTING_TGBOT_CHAT_IDS, JSON.stringify(chatIds), now),
    setSetting(db, SETTING_REPORT_DAILY_ENABLED, String(dailyReportEnabled), now),
    setSetting(db, SETTING_REPORT_DAILY_HOUR, String(dailyHour), now),
    setSetting(db, SETTING_REPORT_DAILY_TIMEZONE, tz, now),
  ]);

  return loadTgBotConfig(db, box);
}

/* ---------- Telegram Bot HTTP API ---------- */

export interface TelegramApiCallOptions {
  fetchImpl?: typeof fetch;
  budget?: SubrequestBudget;
  timeoutMs?: number;
}

async function callTelegramApi<T = unknown>(
  botToken: string,
  method: string,
  body?: Record<string, unknown>,
  fetchImplOrOpts?: typeof fetch | TelegramApiCallOptions,
): Promise<{ ok: boolean; result?: T; description?: string }> {
  const opts: TelegramApiCallOptions =
    typeof fetchImplOrOpts === 'function'
      ? { fetchImpl: fetchImplOrOpts }
      : (fetchImplOrOpts ?? {});
  if (opts.budget) {
    opts.budget.consume(1);
  }
  const fetchImpl = opts.fetchImpl ?? getRuntimeFetch();
  const timeoutMs = opts.timeoutMs ?? TG_API_DEFAULT_TIMEOUT_MS;
  const base = getRuntimeTgApiBaseUrl().replace(/\/+$/, '');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const err = new Error(`Telegram API 请求超时 (${timeoutMs}ms)`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });
  timeoutPromise.catch(() => undefined);

  let resp: Response;
  let data: { ok?: boolean; result?: T; description?: string };
  try {
    resp = await Promise.race([
      fetchImpl(`${base}/bot${botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    data = (await Promise.race([
      resp.json().catch(() => ({})),
      timeoutPromise,
    ])) as { ok?: boolean; result?: T; description?: string };
  } catch (err) {
    throw new Error(scrubTgToken(err instanceof Error ? err.message : String(err), botToken));
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok || !data.ok) {
    throw new Error(scrubTgToken(data.description || `Telegram API HTTP ${resp.status}`, botToken));
  }
  return { ok: true, result: data.result, description: data.description };
}

export async function registerTelegramWebhook(
  db: D1Database,
  box: CryptoBox,
  origin: string,
  customWebhookUrl?: string,
  opts?: { confirmCrossHost?: boolean; budget?: SubrequestBudget },
): Promise<{ ok: boolean; webhookUrl: string; description?: string }> {
  const cfg = await loadTgBotConfig(db, box);
  if (!cfg.botToken) {
    throw new ApiHttpError(422, 'invalid_tgbot_config', '请先保存 Bot Token 再注册 Webhook');
  }
  const secret = cfg.webhookSecret || randomHex(24);
  if (!cfg.webhookSecret) {
    await setEncryptedSetting(db, box, SETTING_TGBOT_WEBHOOK_SECRET_ENC, secret);
  }
  const targetUrl =
    customWebhookUrl?.trim() || cfg.webhookUrl || `${origin.replace(/\/+$/, '')}/api/tgbot/webhook`;

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    throw new ApiHttpError(422, 'invalid_webhook_url', 'Webhook URL 格式无效');
  }
  if (parsedTarget.protocol !== 'https:') {
    throw new ApiHttpError(422, 'invalid_webhook_url', 'Telegram Webhook URL 必须使用 https:// 协议');
  }
  if (!parsedTarget.pathname.endsWith('/api/tgbot/webhook')) {
    throw new ApiHttpError(
      422,
      'invalid_webhook_url',
      'Webhook URL 路径必须以 /api/tgbot/webhook 结尾',
    );
  }
  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    originHost = '';
  }
  if (originHost && parsedTarget.host.toLowerCase() !== originHost && !opts?.confirmCrossHost) {
    throw new ApiHttpError(
      422,
      'cross_host_webhook_confirm_required',
      `目标 Webhook 主机 (${parsedTarget.host}) 与当前面板域名 (${originHost}) 不一致，请传入 confirmCrossHost: true 显式确认`,
    );
  }

  const res = await callTelegramApi(
    cfg.botToken,
    'setWebhook',
    {
      url: targetUrl,
      secret_token: secret,
      allowed_updates: ['message', 'callback_query'],
    },
    { budget: opts?.budget },
  );

  await setSetting(db, SETTING_TGBOT_WEBHOOK_URL, targetUrl);
  return { ok: true, webhookUrl: targetUrl, description: res.description };
}

export async function testTelegramBot(
  db: D1Database,
  box: CryptoBox,
  draft?: { botToken?: string; chatIds?: string[] },
): Promise<{ ok: boolean; sent: number; botUsername: string }> {
  const cfg = await loadTgBotConfig(db, box);
  const token = draft?.botToken?.trim() || cfg.botToken;
  const chatIds = draft?.chatIds && draft.chatIds.length > 0 ? normalizeChatIds(draft.chatIds) : cfg.chatIds;
  if (!token) {
    throw new ApiHttpError(422, 'invalid_tgbot_config', '缺少 Bot Token');
  }

  const me = await callTelegramApi<{ username?: string }>(token, 'getMe');
  const botUsername = me.result?.username ?? '';
  let sent = 0;
  for (const chatId of chatIds) {
    await callTelegramApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `✅ CFOCI Telegram Bot 连通性测试成功（@${botUsername || 'bot'}）`,
    });
    sent++;
  }
  return { ok: true, sent, botUsername };
}

export async function buildDailyReportText(db: D1Database): Promise<string> {
  const [accounts, instances, hunts] = await Promise.all([
    listAccounts(db),
    queryInstances(db),
    listHuntTasks(db),
  ]);
  const runningInst = instances.filter((i) => i.lifecycleState === 'RUNNING').length;
  const stoppedInst = instances.filter((i) => i.lifecycleState === 'STOPPED').length;
  const activeHunts = hunts.filter((h) => h.state === 'running').length;
  const okAccounts = accounts.filter((a) => a.status === 'ok').length;

  return [
    `📊 CFOCI 每日状态播报 (${new Date(runtimeNowMs()).toISOString().slice(0, 10)})`,
    `• 账号总数：${accounts.length}（正常 ${okAccounts}）`,
    `• 实例总数：${instances.length}（运行中 ${runningInst} / 已停机 ${stoppedInst}）`,
    `• 活跃抢机任务：${activeHunts}`,
  ].join('\n');
}

export async function sendTelegramDailyReport(
  db: D1Database,
  box: CryptoBox,
  budget?: SubrequestBudget,
): Promise<{ ok: boolean; sent: number; report: string }> {
  const cfg = await loadTgBotConfig(db, box);
  if (!cfg.botToken || cfg.chatIds.length === 0) {
    throw new ApiHttpError(422, 'invalid_tgbot_config', '尚未配置 Bot Token 或授权 Chat ID 白名单');
  }
  const report = await buildDailyReportText(db);
  let sent = 0;
  for (const chatId of cfg.chatIds) {
    if (budget && !budget.canSpend(1)) break;
    await callTelegramApi(
      cfg.botToken,
      'sendMessage',
      {
        chat_id: chatId,
        text: report,
      },
      { budget },
    );
    sent++;
  }
  return { ok: true, sent, report };
}

export async function maybeRunDailyReportCron(
  db: D1Database,
  box: CryptoBox,
  budget?: SubrequestBudget,
): Promise<boolean> {
  const cfg = await loadTgBotConfig(db, box);
  if (!cfg.dailyReportEnabled || !cfg.botToken || cfg.chatIds.length === 0) {
    return false;
  }

  const now = new Date(runtimeNowMs());
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: cfg.dailyReportTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const todayKey = `${year}-${month}-${day}`;

  if (hour !== cfg.dailyReportHour) return false;
  const lastDay = await getSetting(db, SETTING_REPORT_LAST_DAY);
  if (lastDay === todayKey) return false;

  await sendTelegramDailyReport(db, box, budget);
  await setSetting(db, SETTING_REPORT_LAST_DAY, todayKey);
  return true;
}

/* ---------- Webhook Verification & Command / Confirmation Handler ---------- */

export async function verifyWebhookRequest(
  db: D1Database,
  box: CryptoBox,
  providedSecret: string,
): Promise<{ active: boolean; valid: boolean; config: StoredTgBotConfig }> {
  const cfg = await loadTgBotConfig(db, box);
  if (!cfg.enabled || !cfg.botToken || !cfg.webhookSecret) {
    return { active: false, valid: false, config: cfg };
  }
  const valid =
    providedSecret.length > 0 && timingSafeEqualStrings(providedSecret, cfg.webhookSecret);
  return { active: true, valid, config: cfg };
}

export async function handleTelegramWebhookUpdate(
  env: Env,
  box: CryptoBox,
  cfg: StoredTgBotConfig,
  update: TgUpdate,
  ip: string,
): Promise<{ handled: boolean; reply?: string }> {
  const now = runtimeNowSec();
  await setSetting(env.DB, SETTING_TGBOT_LAST_UPDATE_AT, new Date(now * 1000).toISOString(), now);

  // 处理内联按钮二次确认回调（60s 防重放 + 发起人校验）
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = String(cq.message?.chat.id ?? cq.from.id);
    if (!cfg.chatIds.includes(chatId)) {
      return { handled: false };
    }
    const actorUserId = cq.from?.id !== undefined ? String(cq.from.id) : '';
    const data = (cq.data ?? '').trim();
    const reply = await handleConfirmationCallback(
      env,
      box,
      cfg,
      chatId,
      actorUserId,
      cq.id,
      data,
      ip,
    );
    return { handled: true, reply };
  }

  if (!update.message?.text) {
    return { handled: false };
  }

  const chatId = String(update.message.chat.id);
  if (!cfg.chatIds.includes(chatId)) {
    return { handled: false };
  }

  const text = update.message.text.trim();
  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = (rawCmd ?? '').split('@')[0]!.toLowerCase();

  if (cmd === '/start' || cmd === '/help') {
    const reply = [
      '🤖 CFOCI 控制机器人（Workers Webhook 模式）',
      '可用命令：',
      '/status — 查看账号、实例与任务总览',
      '/instances — 列出当前实例与公网 IP',
      '/hunt — 查看抢机任务状态',
      '/ip <实例名或ID> — 发起更换公网 IP（60秒内联确认）',
      '/stop <实例名或ID> — 发起停机（60秒内联确认）',
      '/startvm <实例名或ID> — 发起开机（60秒内联确认）',
    ].join('\n');
    await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: reply });
    return { handled: true, reply };
  }

  if (cmd === '/status') {
    const reply = await buildDailyReportText(env.DB);
    await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: reply });
    return { handled: true, reply };
  }

  if (cmd === '/instances') {
    const instances = await queryInstances(env.DB);
    const lines =
      instances.length === 0
        ? ['暂无缓存实例。']
        : instances.slice(0, 20).map(
            (i) => `• ${i.displayName} [${i.lifecycleState}] ${i.publicIp || i.privateIp || '-'} (${i.region})`,
          );
    const reply = `🖥 实例列表（共 ${instances.length} 台）：\n${lines.join('\n')}`;
    await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: reply });
    return { handled: true, reply };
  }

  if (cmd === '/hunt') {
    const hunts = await listHuntTasks(env.DB);
    const lines =
      hunts.length === 0
        ? ['暂无抢机任务。']
        : hunts.slice(0, 15).map((h) => `• ${h.name} [${h.state}] 尝试 ${h.attempts} 次 (${h.region})`);
    const reply = `🎯 抢机任务（共 ${hunts.length} 条）：\n${lines.join('\n')}`;
    await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: reply });
    return { handled: true, reply };
  }

  if (cmd === '/ip' || cmd === '/stop' || cmd === '/startvm') {
    const targetQuery = args.join(' ').trim();
    if (!targetQuery) {
      const reply = `用法：${cmd} <实例名或ID>`;
      await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: reply });
      return { handled: true, reply };
    }
    const instances = await queryInstances(env.DB, { search: targetQuery });
    const inst = instances[0];
    if (!inst) {
      const reply = `未找到匹配 "${targetQuery}" 的实例`;
      await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: reply });
      return { handled: true, reply };
    }

    const action = cmd === '/ip' ? 'change_ip' : cmd === '/stop' ? 'SOFTSTOP' : 'START';
    const token = randomHex(12);
    const expiresAt = now + TG_CONFIRM_TTL_SEC;
    const initiatorUserId = update.message.from?.id !== undefined ? String(update.message.from.id) : '';
    await env.DB.prepare(
      `INSERT INTO tgbot_confirmations (token, chat_id, user_id, action, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(
        token,
        chatId,
        initiatorUserId,
        action,
        JSON.stringify({ instanceId: inst.id, instanceName: inst.displayName }),
        expiresAt,
        now,
      )
      .run();

    const actionLabel = action === 'change_ip' ? '更换公网 IP' : action === 'SOFTSTOP' ? '软关机' : '开机';
    const reply = `⚠️ 请在 ${TG_CONFIRM_TTL_SEC} 秒内确认操作：\n目标实例：${inst.displayName}\n操作类型：${actionLabel}`;
    await callTelegramApi(cfg.botToken, 'sendMessage', {
      chat_id: chatId,
      text: reply,
      reply_markup: {
        inline_keyboard: [
          [
            { text: `✅ 确认${actionLabel}`, callback_data: `confirm:${token}` },
            { text: '❌ 取消', callback_data: `cancel:${token}` },
          ],
        ],
      },
    });
    return { handled: true, reply };
  }

  const fallback = '未知指令，请发送 /help 查看可用命令。';
  await callTelegramApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: fallback });
  return { handled: true, reply: fallback };
}

async function handleConfirmationCallback(
  env: Env,
  box: CryptoBox,
  cfg: StoredTgBotConfig,
  chatId: string,
  actorUserId: string,
  callbackQueryId: string,
  data: string,
  ip: string,
): Promise<string> {
  const [verb, token] = data.split(':');
  const now = runtimeNowSec();

  if (!token || (verb !== 'confirm' && verb !== 'cancel')) {
    await callTelegramApi(cfg.botToken, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: '无效操作',
    }).catch(() => undefined);
    return '无效操作';
  }

  if (verb === 'cancel') {
    await env.DB.prepare(
      `UPDATE tgbot_confirmations SET status = 'cancelled', resolved_at = ?
       WHERE token = ? AND chat_id = ? AND (user_id = '' OR user_id = ?) AND status = 'pending'`,
    )
      .bind(now, token, chatId, actorUserId)
      .run();
    await callTelegramApi(cfg.botToken, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: '已取消操作',
    }).catch(() => undefined);
    return '已取消操作';
  }

  // 原子单次消费：校验 chat_id、发起人 user_id、pending 态与未过期，防重放与群聊旁路点击
  const consume = await env.DB.prepare(
    `UPDATE tgbot_confirmations SET status = 'confirmed', resolved_at = ?
     WHERE token = ? AND chat_id = ? AND (user_id = '' OR user_id = ?) AND status = 'pending' AND expires_at > ?`,
  )
    .bind(now, token, chatId, actorUserId, now)
    .run();

  if ((consume.meta.changes ?? 0) !== 1) {
    const expiredText = '确认令牌无效、已过期、已被使用或非发起人操作';
    await callTelegramApi(cfg.botToken, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: expiredText,
    }).catch(() => undefined);
    return expiredText;
  }

  const row = await env.DB.prepare('SELECT action, payload_json FROM tgbot_confirmations WHERE token = ?')
    .bind(token)
    .first<{ action: string; payload_json: string }>();
  if (!row) return '确认记录不存在';

  const payload = JSON.parse(row.payload_json) as { instanceId: string; instanceName: string };
  const inst = await getInstanceRow(env.DB, payload.instanceId);
  if (!inst) return '实例不存在';
  const acc = await getAccountRow(env.DB, inst.account_id);
  if (!acc) return '账号不存在';

  const client = await buildOciClientForAccount(env, box, acc);
  let reply = '';
  try {
    if (row.action === 'change_ip') {
      const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;
      const res = await changeInstancePublicIp(client, inst.region, comp, inst.id);
      await env.DB.prepare('UPDATE instances SET public_ip = ?, synced_at = ? WHERE id = ?')
        .bind(res.newIp, now, inst.id)
        .run();
      await invalidateWorkspace(env.DB, acc.id);
      reply = `✅ 实例 ${payload.instanceName} 换 IP 成功：${res.oldIp || '-'} → ${res.newIp}`;
    } else {
      const updated = await instanceAction(
        client,
        inst.region,
        inst.id,
        row.action as 'START' | 'SOFTSTOP',
      );
      await env.DB.prepare('UPDATE instances SET lifecycle_state = ?, synced_at = ? WHERE id = ?')
        .bind(updated.lifecycleState || inst.lifecycle_state, now, inst.id)
        .run();
      await invalidateWorkspace(env.DB, acc.id);
      reply = `✅ 已对实例 ${payload.instanceName} 发送 ${row.action}（当前状态：${updated.lifecycleState}）`;
    }

    await writeAudit(env.DB, {
      actorKind: 'tgbot',
      action: `tgbot_${row.action.toLowerCase()}`,
      accountId: acc.id,
      target: payload.instanceName,
      detail: `chatId=${chatId} instanceId=${inst.id}`,
      ip,
      result: 'ok',
    });
  } catch (err) {
    reply = `❌ 执行失败：${err instanceof Error ? err.message : String(err)}`;
    await writeAudit(env.DB, {
      actorKind: 'tgbot',
      action: `tgbot_${row.action.toLowerCase()}`,
      accountId: acc.id,
      target: payload.instanceName,
      detail: reply,
      ip,
      result: 'fail',
    });
  }

  await callTelegramApi(cfg.botToken, 'answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text: reply.slice(0, 180),
  }).catch(() => undefined);
  await callTelegramApi(cfg.botToken, 'sendMessage', {
    chat_id: chatId,
    text: reply,
  }).catch(() => undefined);
  return reply;
}
