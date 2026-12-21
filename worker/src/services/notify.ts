import { hmacSha256Sign, newId } from '../crypto';
import { ensureSchema } from '../db';
import { ApiHttpError } from '../middleware/errors';
import { getRuntimeFetch, runtimeNowMs, runtimeNowSec } from './runtime';

export const NOTIFY_EVENTS = {
  accountAuthFail: 'account.auth',
  instanceCreated: 'instance.created',
  dangerOperation: 'danger.operation',
  huntSucceeded: 'hunt.succeeded',
  huntStopped: 'hunt.stopped',
  capacityChanged: 'capacity.changed',
  quotaExceeded: 'quota.exceeded',
  rotateSucceeded: 'ip_rotate.succeeded',
  rotateFailed: 'ip_rotate.failed',
  resizeSucceeded: 'resize.succeeded',
  resizeFailed: 'resize.failed',
} as const;

export const SECRET_CHANNEL_FIELDS = new Set(['token', 'password', 'secret', 'webhook', 'url', 'deviceKey']);

export interface ChannelKindField {
  key: string;
  label: string;
  required: boolean;
  secret: boolean;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface ChannelKindDef {
  kind: string;
  label: string;
  fields: ChannelKindField[];
}

export interface ChannelRow {
  id: string;
  kind: string;
  name: string;
  config: string;
  events: string;
  enabled: number;
  last_error: string;
  last_sent_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ChannelDTO {
  id: string;
  kind: string;
  name: string;
  config: Record<string, string>;
  events: string[];
  enabled: boolean;
  lastError: string;
  lastSentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NotifyMessage {
  event: string;
  title: string;
  body: string;
  fields?: Record<string, string>;
}

export function getChannelKinds(): ChannelKindDef[] {
  return [
    {
      kind: 'telegram',
      label: 'Telegram',
      fields: [
        { key: 'token', label: 'Bot Token', required: true, secret: true, hint: '向 @BotFather 申请' },
        { key: 'chatId', label: 'Chat ID', required: true, secret: false, hint: '目标用户或群组 ID' },
      ],
    },
    {
      kind: 'wecom',
      label: '企业微信',
      fields: [
        { key: 'webhook', label: '群机器人 Webhook', required: true, secret: true },
      ],
    },
    {
      kind: 'dingtalk',
      label: '钉钉',
      fields: [
        { key: 'webhook', label: '群机器人 Webhook', required: true, secret: true },
        { key: 'secret', label: '加签密钥', required: false, secret: true, hint: 'SEC 开头的加签密钥（可选）' },
      ],
    },
    {
      kind: 'feishu',
      label: '飞书',
      fields: [
        { key: 'webhook', label: '群机器人 Webhook', required: true, secret: true },
        { key: 'secret', label: '签名校验密钥', required: false, secret: true, hint: '可选签名校验密钥' },
      ],
    },
    {
      kind: 'bark',
      label: 'Bark',
      fields: [
        { key: 'url', label: '推送地址', required: true, secret: true, hint: '如 https://api.day.app/your-device-key' },
        { key: 'group', label: '消息分组', required: false, secret: false, hint: '默认 CF-OCI' },
      ],
    },
    {
      kind: 'webhook',
      label: '自定义 Webhook',
      fields: [
        { key: 'url', label: 'URL', required: true, secret: true },
        {
          key: 'method',
          label: 'HTTP 方法',
          required: false,
          secret: false,
          options: [
            { value: 'POST', label: 'POST' },
            { value: 'PUT', label: 'PUT' },
          ],
        },
      ],
    },
  ];
}

export function getNotifyEventDefs() {
  return [
    { key: NOTIFY_EVENTS.accountAuthFail, label: '账号认证失败', description: 'OCI API 密钥失效或签名被拒绝时触发' },
    { key: NOTIFY_EVENTS.instanceCreated, label: '实例创建完成', description: '手动创建实例进入 RUNNING 状态时触发' },
    { key: NOTIFY_EVENTS.dangerOperation, label: '危险操作已执行', description: '终止实例、自动救砖等高危操作完成时触发' },
    { key: NOTIFY_EVENTS.huntSucceeded, label: '守候抢机成功', description: '容量守候成功创建目标实例时触发' },
    { key: NOTIFY_EVENTS.huntStopped, label: '守候抢机停止', description: '守候任务到期、达上限或触发配额错误停止时触发' },
    { key: NOTIFY_EVENTS.rotateSucceeded, label: '换 IP 成功', description: '公网 IP 命中目标网段' },
    { key: NOTIFY_EVENTS.rotateFailed, label: '换 IP 失败', description: '已达尝试上限，任务停止' },
    { key: NOTIFY_EVENTS.resizeSucceeded, label: '升配完成', description: '升配达到目标次数' },
    { key: NOTIFY_EVENTS.resizeFailed, label: '升配失败', description: '升配发生不可重试错误' },
    { key: NOTIFY_EVENTS.quotaExceeded, label: '额度告警', description: '抢机因 OCI 配额不足停止' },
    { key: NOTIFY_EVENTS.capacityChanged, label: '容量状态变化', description: '容量监控项从无货变为有货（或反之）时触发' },
  ];
}

export function maskSecretValue(v: string): string {
  const chars = [...v];
  if (chars.length <= 8) return '••••••••';
  return `${chars.slice(0, 4).join('')}••••••••${chars.slice(-4).join('')}`;
}

export function isMaskedValue(v: string): boolean {
  return v.includes('••••');
}

export function scrubChannelError(errMsg: string, config: Record<string, string>): string {
  let out = errMsg;
  for (const [k, v] of Object.entries(config)) {
    if (SECRET_CHANNEL_FIELDS.has(k) && v) {
      out = out.split(v).join('[REDACTED]');
    }
  }
  return out.replace(/https?:\/\/[^\s"']+/g, '[REDACTED_URL]');
}

export function validateChannelConfig(kind: string, config: Record<string, string>): void {
  const def = getChannelKinds().find((k) => k.kind === kind);
  if (!def) {
    throw new ApiHttpError(400, 'invalid_config', `不支持的通知渠道类型: ${kind}`);
  }
  const missing: string[] = [];
  for (const field of def.fields) {
    const val = (config[field.key] ?? '').trim();
    if (field.required && !val) {
      missing.push(field.label);
    }
    if (field.options && val && !field.options.some((o) => o.value === val)) {
      throw new ApiHttpError(400, 'invalid_config', `${def.label} 的 ${field.label} 取值无效`);
    }
    if ((field.key === 'url' || field.key === 'webhook') && val) {
      let u: URL;
      try {
        u = new URL(val);
      } catch {
        throw new ApiHttpError(400, 'invalid_config', `${def.label} 的 ${field.label} 必须是合法的 HTTP(S) URL`);
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new ApiHttpError(400, 'invalid_config', `${def.label} 的 ${field.label} 必须以 http:// 或 https:// 开头`);
      }
    }
  }
  if (missing.length > 0) {
    throw new ApiHttpError(400, 'invalid_config', `${def.label} 缺少必填项：${missing.join('、')}`);
  }
}

function parseJsonRecord(raw: string): Record<string, string> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function parseJsonArray(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function rowToChannelDto(row: ChannelRow, mask = true): ChannelDTO {
  const rawConfig = parseJsonRecord(row.config);
  const config: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawConfig)) {
    config[k] = mask && SECRET_CHANNEL_FIELDS.has(k) && v ? maskSecretValue(v) : v;
  }
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    config,
    events: parseJsonArray(row.events),
    enabled: row.enabled !== 0,
    lastError: row.last_error ? scrubChannelError(row.last_error, rawConfig) : '',
    lastSentAt: row.last_sent_at ? new Date(row.last_sent_at * 1000).toISOString() : null,
    createdAt: new Date(row.created_at * 1000).toISOString(),
    updatedAt: new Date(row.updated_at * 1000).toISOString(),
  };
}

export async function listChannels(db: D1Database): Promise<ChannelRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare('SELECT * FROM notification_channels ORDER BY created_at ASC')
    .all<ChannelRow>();
  return res.results;
}

export async function getChannelRow(db: D1Database, id: string): Promise<ChannelRow | null> {
  await ensureSchema(db);
  return db
    .prepare('SELECT * FROM notification_channels WHERE id = ?')
    .bind(id)
    .first<ChannelRow>();
}

export async function createChannel(
  db: D1Database,
  input: { kind: string; name: string; config: Record<string, string>; events: string[] },
): Promise<ChannelRow> {
  await ensureSchema(db);
  const name = input.name.trim();
  if (!name) throw new ApiHttpError(400, 'invalid_config', '渠道名称不能为空');
  validateChannelConfig(input.kind, input.config);

  const id = newId();
  const now = runtimeNowSec();
  await db
    .prepare(
      `INSERT INTO notification_channels (id, kind, name, config, events, enabled, last_error, last_sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, '', NULL, ?, ?)`,
    )
    .bind(id, input.kind, name, JSON.stringify(input.config), JSON.stringify(input.events ?? []), now, now)
    .run();
  return (await getChannelRow(db, id))!;
}

export async function updateChannel(
  db: D1Database,
  id: string,
  patch: { name?: string; config?: Record<string, string>; events?: string[]; enabled?: boolean },
): Promise<ChannelRow> {
  const existing = await getChannelRow(db, id);
  if (!existing) throw new ApiHttpError(404, 'not_found', '通知渠道不存在');

  const curConfig = parseJsonRecord(existing.config);
  let nextConfig = curConfig;
  if (patch.config) {
    nextConfig = { ...curConfig };
    for (const [k, v] of Object.entries(patch.config)) {
      if (SECRET_CHANNEL_FIELDS.has(k) && isMaskedValue(v)) continue;
      nextConfig[k] = v;
    }
  }
  if (patch.config || patch.enabled) validateChannelConfig(existing.kind, nextConfig);

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (!nextName) throw new ApiHttpError(400, 'invalid_config', '渠道名称不能为空');
  const nextEvents = patch.events !== undefined ? patch.events : parseJsonArray(existing.events);
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  const now = runtimeNowSec();

  await db
    .prepare(
      `UPDATE notification_channels
       SET name = ?, config = ?, events = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(nextName, JSON.stringify(nextConfig), JSON.stringify(nextEvents), nextEnabled, now, id)
    .run();

  return (await getChannelRow(db, id))!;
}

export async function deleteChannel(db: D1Database, id: string): Promise<boolean> {
  await ensureSchema(db);
  const res = await db.prepare('DELETE FROM notification_channels WHERE id = ?').bind(id).run();
  return Number(res.meta.changes ?? 0) > 0;
}

function formatTextBody(msg: NotifyMessage): string {
  const lines = [msg.title];
  if (msg.body) lines.push('', msg.body);
  if (msg.fields) {
    const entries = Object.entries(msg.fields).filter(([, v]) => v);
    if (entries.length > 0) {
      lines.push('');
      for (const [k, v] of entries) {
        lines.push(`${k}: ${v}`);
      }
    }
  }
  return lines.join('\n');
}

export async function sendViaChannelConfig(
  kind: string,
  config: Record<string, string>,
  msg: NotifyMessage,
  fetchImpl = getRuntimeFetch(),
): Promise<void> {
  const text = formatTextBody(msg);

  if (kind === 'telegram') {
    const token = (config.token ?? '').trim();
    const chatId = (config.chatId ?? '').trim();
    const resp = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    });
    if (!resp.ok) {
      throw new Error(`Telegram 推送失败: HTTP ${resp.status}`);
    }
    return;
  }

  if (kind === 'wecom') {
    const resp = await fetchImpl(config.webhook!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    });
    if (!resp.ok) throw new Error(`企业微信推送失败: HTTP ${resp.status}`);
    return;
  }

  if (kind === 'dingtalk') {
    let target = config.webhook!;
    if (config.secret?.trim()) {
      const ts = String(runtimeNowMs());
      const sigB64Url = await hmacSha256Sign(config.secret.trim(), `${ts}\n${config.secret.trim()}`);
      const sigB64 = sigB64Url.replace(/-/g, '+').replace(/_/g, '/');
      const pad = sigB64.length % 4 === 0 ? '' : '='.repeat(4 - (sigB64.length % 4));
      const u = new URL(target);
      u.searchParams.set('timestamp', ts);
      u.searchParams.set('sign', `${sigB64}${pad}`);
      target = u.toString();
    }
    const resp = await fetchImpl(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    });
    if (!resp.ok) throw new Error(`钉钉推送失败: HTTP ${resp.status}`);
    return;
  }

  if (kind === 'feishu') {
    const payload: Record<string, unknown> = {
      msg_type: 'text',
      content: { text },
    };
    if (config.secret?.trim()) {
      const ts = String(runtimeNowSec());
      const sigB64Url = await hmacSha256Sign(`${ts}\n${config.secret.trim()}`, '');
      const sigB64 = sigB64Url.replace(/-/g, '+').replace(/_/g, '/');
      const pad = sigB64.length % 4 === 0 ? '' : '='.repeat(4 - (sigB64.length % 4));
      payload.timestamp = ts;
      payload.sign = `${sigB64}${pad}`;
    }
    const resp = await fetchImpl(config.webhook!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw new Error(`飞书推送失败: HTTP ${resp.status}`);
    return;
  }

  if (kind === 'bark') {
    const base = config.url!.replace(/\/+$/, '');
    const resp = await fetchImpl(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: msg.title,
        body: msg.body || text,
        group: config.group?.trim() || 'CF-OCI',
      }),
    });
    if (!resp.ok) throw new Error(`Bark 推送失败: HTTP ${resp.status}`);
    return;
  }

  if (kind === 'webhook') {
    const method = (config.method || 'POST').toUpperCase();
    const resp = await fetchImpl(config.url!, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: msg.event,
        title: msg.title,
        body: msg.body,
        fields: msg.fields ?? {},
        timestamp: new Date(runtimeNowMs()).toISOString(),
      }),
    });
    if (!resp.ok) throw new Error(`Webhook 推送失败: HTTP ${resp.status}`);
    return;
  }

  throw new Error(`不支持的通知渠道类型: ${kind}`);
}

export async function dispatchNotification(
  db: D1Database,
  msg: NotifyMessage,
  fetchImpl = getRuntimeFetch(),
): Promise<void> {
  const channels = await listChannels(db);
  const now = runtimeNowSec();

  for (const ch of channels) {
    if (ch.enabled === 0) continue;
    const events = parseJsonArray(ch.events);
    if (!events.includes(msg.event) && !events.includes('*')) continue;
    const config = parseJsonRecord(ch.config);
    try {
      await sendViaChannelConfig(ch.kind, config, msg, fetchImpl);
      await db
        .prepare('UPDATE notification_channels SET last_error = ?, last_sent_at = ?, updated_at = ? WHERE id = ?')
        .bind('', now, now, ch.id)
        .run();
    } catch (err) {
      const scrubbed = scrubChannelError(err instanceof Error ? err.message : String(err), config);
      await db
        .prepare('UPDATE notification_channels SET last_error = ?, updated_at = ? WHERE id = ?')
        .bind(scrubbed, now, ch.id)
        .run();
    }
  }
}
