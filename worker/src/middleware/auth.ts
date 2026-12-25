import type { Context, MiddlewareHandler } from 'hono';
import {
  CryptoBox,
  randomBase64Url,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
} from '../crypto';
import { checkRateLimit, ensureSchema, writeAudit } from '../db';
import { runtimeNowMs, runtimeNowSec } from '../services/runtime';
import { getAppSettings } from '../services/settings';
import type { Env } from '../types/env';
import { ApiHttpError, getClientIp, isSecureRequest, jsonError } from './errors';

export const SESSION_COOKIE = 'cfoci_session';
const SESSION_NAMES = [SESSION_COOKIE, 'oci_session', 'cf_oci_session', 'cf-oci-session'];
export const CSRF_HEADER = 'X-OCI-Tools';
export const CSRF_VALUE = '1';
export const DANGER_CODE_HEADER = 'X-OCI-TOTP-Code';

export const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 3600; // 7 days
export const TOTP_PENDING_TTL_SEC = 5 * 60; // 5 min
export const ADMIN_PASSWORD_ELEVATION_TTL_SEC = 5 * 60; // 5 min
export const DANGER_TOTP_ELEVATION_TTL_SEC = 5 * 60; // 5 min
export const MIN_PASSWORD_LEN = 10;

export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  totp_secret: string;
  totp_enabled: number;
  totp_last_counter: number;
  role: 'admin' | 'viewer';
  disabled: number;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  token_hash: string;
  user_id: string;
  totp_verified: number;
  password_verified_until: number;
  ip: string;
  user_agent: string;
  created_at: number;
  expires_at: number;
}

export interface OpsVariables {
  requestId?: string;
  user?: UserRow;
  session?: SessionRow;
  sessionToken?: string;
}

export type OpsAppEnv = {
  Bindings: Env;
  Variables: OpsVariables;
};

export type OpsContext = Context<OpsAppEnv>;

export function parseCookie(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return '';
      }
    }
  }
  return '';
}

export function setSessionCookie(c: Context, token: string, maxAgeSec = DEFAULT_SESSION_TTL_SEC): void {
  const secure = isSecureRequest(c) ? '; Secure' : '';
  c.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}${secure}`,
    { append: true },
  );
}

export function clearSessionCookie(c: Context): void {
  const secure = isSecureRequest(c) ? '; Secure' : '';
  for (const name of SESSION_NAMES) c.header(
    'Set-Cookie',
    `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
    { append: true },
  );
}

export async function loadSession(
  c: OpsContext,
): Promise<{ session: SessionRow; user: UserRow; token: string } | null> {
  const token = SESSION_NAMES.map(name => parseCookie(c.req.header('Cookie'), name)).find(Boolean);
  if (!token) return null;

  await ensureSchema(c.env.DB);
  const tokenHash = await sha256Hex(token);
  const now = runtimeNowSec();

  const session = await c.env.DB.prepare(
    `SELECT token_hash, user_id, totp_verified, password_verified_until, ip, user_agent, created_at, expires_at
     FROM sessions WHERE token_hash = ? AND expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first<SessionRow>();

  if (!session) return null;

  const user = await c.env.DB.prepare(
    `SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at
     FROM users WHERE id = ?`,
  )
    .bind(session.user_id)
    .first<UserRow>();

  if (!user || user.disabled !== 0) return null;

  return { session, user, token };
}

export async function createSessionRecord(
  db: D1Database,
  userId: string,
  opts: {
    totpVerified: boolean;
    ip: string;
    userAgent: string;
    ttlSec?: number;
    passwordVerifiedUntil?: number;
  },
): Promise<{ token: string; tokenHash: string; expiresAt: number }> {
  await ensureSchema(db);
  const token = randomBase64Url(32);
  const tokenHash = await sha256Hex(token);
  const now = runtimeNowSec();
  const ttl = opts.ttlSec ?? DEFAULT_SESSION_TTL_SEC;
  const expiresAt = now + ttl;

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, totp_verified, password_verified_until, ip, user_agent, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      tokenHash,
      userId,
      opts.totpVerified ? 1 : 0,
      opts.passwordVerifiedUntil ?? 0,
      opts.ip,
      opts.userAgent.slice(0, 256),
      now,
      expiresAt,
    )
    .run();

  return { token, tokenHash, expiresAt };
}

export async function resolveCryptoBox(env: Env): Promise<CryptoBox> {
  await ensureSchema(env.DB);
  return CryptoBox.resolve(env, env.DB);
}

export function userTotpSecretAad(userId: string): string {
  return `user:${userId}:totp_secret`;
}

export async function encryptUserTotpSecret(
  box: CryptoBox,
  userId: string,
  plainSecret: string,
): Promise<string> {
  const trimmed = plainSecret.trim();
  if (!trimmed) return '';
  return box.encrypt(trimmed, userTotpSecretAad(userId));
}

export async function decryptUserTotpSecret(
  box: CryptoBox,
  userId: string,
  storedSecret: string,
): Promise<string> {
  const trimmed = storedSecret.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('v2.')) {
    return box.decrypt(trimmed, userTotpSecretAad(userId));
  }
  // 透明兼容历史明文 Base32 TOTP 密钥
  return trimmed;
}

const CSRF_EXEMPT_PATHS = new Set<string>([
  '/api/setup',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/tgbot/webhook',
]);

/**
 * CSRF 防护中间件：非安全方法强制要求 `X-OCI-Tools: 1`（排除公开登录 / Setup / TG Webhook）。
 */
export const csrfGuard: MiddlewareHandler<OpsAppEnv> = async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    await next();
    return;
  }
  const path = new URL(c.req.url).pathname;
  if (CSRF_EXEMPT_PATHS.has(path)) {
    await next();
    return;
  }
  if (c.req.header(CSRF_HEADER) !== CSRF_VALUE) {
    return jsonError(c, 403, 'csrf', `缺少或无效的 CSRF 请求头 (${CSRF_HEADER})`);
  }
  await next();
};

/**
 * 仅要求存在未过期会话（允许尚未完成 TOTP 第二因子的半登录会话）。
 */
export const requireSession: MiddlewareHandler<OpsAppEnv> = async (c, next) => {
  const loaded = await loadSession(c);
  if (!loaded) {
    clearSessionCookie(c);
    return jsonError(c, 401, 'unauthenticated', '请先登录');
  }
  c.set('session', loaded.session);
  c.set('user', loaded.user);
  c.set('sessionToken', loaded.token);
  await next();
};

/**
 * 要求完整已认证会话，并在剩余有效期不足 3/4 时自动滑动续期。
 */
export const requireAuth: MiddlewareHandler<OpsAppEnv> = async (c, next) => {
  const loaded = await loadSession(c);
  if (!loaded) {
    clearSessionCookie(c);
    return jsonError(c, 401, 'unauthenticated', '请先登录');
  }
  if (loaded.user.totp_enabled === 1 && loaded.session.totp_verified !== 1) {
    return jsonError(c, 401, 'totp_required', '请先完成两步验证');
  }

  const now = runtimeNowSec();
  const remaining = loaded.session.expires_at - now;
  if (remaining < (DEFAULT_SESSION_TTL_SEC * 3) / 4) {
    const nextExpires = now + DEFAULT_SESSION_TTL_SEC;
    await c.env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
      .bind(nextExpires, loaded.session.token_hash)
      .run();
    loaded.session.expires_at = nextExpires;
    setSessionCookie(c, loaded.token, DEFAULT_SESSION_TTL_SEC);
  }

  c.set('session', loaded.session);
  c.set('user', loaded.user);
  c.set('sessionToken', loaded.token);
  await next();
};

/**
 * Tier 0：要求活跃管理员角色。
 */
export const requireAdmin: MiddlewareHandler<OpsAppEnv> = async (c, next) => {
  const user = c.get('user');
  if (!user || user.disabled !== 0 || user.role !== 'admin') {
    return jsonError(c, 403, 'admin_required', '需要活跃管理员权限');
  }
  await next();
};

/**
 * 便捷组合中间件：完整认证会话 + 活跃管理员角色（供所有写/敏感 Ops 路由复用）。
 */
export const requireAdminWrite = [requireAuth, requireAdmin] as const;

/**
 * 在 D1 中原子消费 TOTP counter 防止同一 30 秒验证码重放。
 */
export async function consumeTotpCounter(
  db: D1Database,
  userId: string,
  counter: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE users SET totp_last_counter = ?, updated_at = ?
       WHERE id = ? AND totp_last_counter < ?`,
    )
    .bind(counter, runtimeNowSec(), userId, counter)
    .run();
  return Number(res.meta.changes ?? 0) === 1;
}

async function verifyDangerTotpForUser(
  c: OpsContext,
  user: UserRow,
  session: SessionRow,
): Promise<boolean> {
  // 检查会话 5 分钟危险操作提权态（存储在 settings 临时键中，避免跨 Isolate 丢失）
  const now = runtimeNowSec();
  const elevKey = `security.danger_elev:${session.token_hash}`;
  const elevRow = await c.env.DB.prepare('SELECT value FROM settings WHERE key = ?')
    .bind(elevKey)
    .first<{ value: string }>();
  if (elevRow && Number(elevRow.value) > now) {
    return true;
  }

  const code = (c.req.header(DANGER_CODE_HEADER) ?? '').trim();
  if (!code) {
    throw new ApiHttpError(403, 'danger_totp_required', '此危险操作需要输入两步验证码');
  }

  const ip = getClientIp(c);
  const ipRl = await checkRateLimit(c.env.DB, `totp:${ip}`, 5, 15 * 60, now);
  if (!ipRl.allowed) {
    throw new ApiHttpError(429, 'rate_limited', '验证码尝试过于频繁，请稍后再试');
  }
  const userRl = await checkRateLimit(c.env.DB, `totp-user:${user.id}`, 5, 15 * 60, now);
  if (!userRl.allowed) {
    throw new ApiHttpError(429, 'rate_limited', '验证码尝试过于频繁，请稍后再试');
  }

  const box = await resolveCryptoBox(c.env);
  const plainTotpSecret = await decryptUserTotpSecret(box, user.id, user.totp_secret);
  const check = await verifyTotpCode(plainTotpSecret, code, { nowMs: runtimeNowMs() });
  if (!check.valid) {
    throw new ApiHttpError(403, 'danger_totp_invalid', '两步验证码无效');
  }
  const fresh = await consumeTotpCounter(c.env.DB, user.id, check.counter);
  if (!fresh) {
    throw new ApiHttpError(403, 'danger_totp_reused', '该验证码已使用过，请等待下一组动态码');
  }

  const elevUntil = now + DANGER_TOTP_ELEVATION_TTL_SEC;
  await c.env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(elevKey, String(elevUntil), now)
    .run();

  return true;
}

/**
 * Tier 1（管理员专属高危操作）：当 requireTotpForDanger 开启时，校验活跃管理员身份与 X-OCI-TOTP-Code / 5 分钟提权态。
 */
export async function ensureDangerTotp(c: OpsContext): Promise<boolean> {
  const settings = await getAppSettings(c.env.DB);
  if (!settings.requireTotpForDanger) {
    return true;
  }
  const user = c.get('user');
  const session = c.get('session');
  if (!user || !session) {
    throw new ApiHttpError(401, 'unauthenticated', '请先登录');
  }
  if (user.role !== 'admin' || user.disabled !== 0) {
    throw new ApiHttpError(403, 'admin_required', '需要活跃管理员权限');
  }
  if (user.totp_enabled !== 1) {
    throw new ApiHttpError(403, 'danger_totp_not_enrolled', '已开启危险操作复核，但尚未绑定两步验证');
  }
  return verifyDangerTotpForUser(c, user, session);
}

/**
 * Tier 1（自身账户安全操作，如撤销自身全部会话）：
 * 允许活跃 viewer / admin 操作自身会话；若已绑定两步验证且全局开启 requireTotpForDanger 则复核 TOTP，未绑定时直接放行避免无法应急下线。
 */
export async function ensureSelfDangerTotp(c: OpsContext): Promise<boolean> {
  const settings = await getAppSettings(c.env.DB);
  if (!settings.requireTotpForDanger) {
    return true;
  }
  const user = c.get('user');
  const session = c.get('session');
  if (!user || !session) {
    throw new ApiHttpError(401, 'unauthenticated', '请先登录');
  }
  if (user.disabled !== 0) {
    throw new ApiHttpError(403, 'account_disabled', '当前账号已被停用');
  }
  if (user.totp_enabled !== 1) {
    return true;
  }
  return verifyDangerTotpForUser(c, user, session);
}

export const requireDangerTotp: MiddlewareHandler<OpsAppEnv> = async (c, next) => {
  await ensureDangerTotp(c);
  await next();
};

export const requireSelfDangerTotp: MiddlewareHandler<OpsAppEnv> = async (c, next) => {
  await ensureSelfDangerTotp(c);
  await next();
};

/**
 * Tier 2：校验当前管理员登录密码，支持：
 * 1) 5 分钟内有效的 sessions.password_verified_until 提权态；
 * 2) 请求体内联传入的 admin_password / adminPassword 直验。
 * 校验时实施 IP + 用户双维防爆破限频并写入不可变审计日志。
 */
export async function verifyAndElevateAdminPassword(
  c: OpsContext,
  password: string,
  via: 'endpoint' | 'inline',
): Promise<{ verifiedUntil: number; ttlSeconds: number }> {
  const user = c.get('user');
  const session = c.get('session');
  if (!user || !session) {
    throw new ApiHttpError(401, 'unauthenticated', '请先登录');
  }
  if (user.role !== 'admin' || user.disabled !== 0) {
    throw new ApiHttpError(403, 'admin_required', '需要活跃管理员权限');
  }

  const ip = getClientIp(c);
  const now = runtimeNowSec();

  const ipRl = await checkRateLimit(c.env.DB, `verify-pw:${ip}`, 5, 15 * 60, now);
  if (!ipRl.allowed) {
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'admin_password_verify',
      target: user.username,
      detail: 'rate_limited',
      ip,
      result: 'fail',
    });
    throw new ApiHttpError(429, 'rate_limited', '密码校验过于频繁，请 15 分钟后再试');
  }
  const userRl = await checkRateLimit(c.env.DB, `verify-pw-user:${user.id}`, 5, 15 * 60, now);
  if (!userRl.allowed) {
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'admin_password_verify',
      target: user.username,
      detail: 'rate_limited',
      ip,
      result: 'fail',
    });
    throw new ApiHttpError(429, 'rate_limited', '密码校验过于频繁，请 15 分钟后再试');
  }

  if (!password) {
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'admin_password_verify',
      target: user.username,
      detail: via,
      ip,
      result: 'fail',
    });
    throw new ApiHttpError(403, 'invalid_admin_password', '管理员密码校验失败');
  }

  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'admin_password_verify',
      target: user.username,
      detail: via,
      ip,
      result: 'fail',
    });
    throw new ApiHttpError(403, 'invalid_admin_password', '管理员密码校验失败');
  }

  // 重置限频桶
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`verify-pw:${ip}`),
    c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`verify-pw-user:${user.id}`),
  ]);

  const until = now + ADMIN_PASSWORD_ELEVATION_TTL_SEC;
  await c.env.DB.prepare('UPDATE sessions SET password_verified_until = ? WHERE token_hash = ?')
    .bind(until, session.token_hash)
    .run();
  session.password_verified_until = until;

  await writeAudit(c.env.DB, {
    userId: user.id,
    actorKind: 'session',
    action: 'admin_password_verify',
    target: user.username,
    detail: via,
    ip,
    result: 'ok',
  });

  return { verifiedUntil: until, ttlSeconds: ADMIN_PASSWORD_ELEVATION_TTL_SEC };
}

export async function requireTier2AdminPassword(
  c: OpsContext,
  inlinePassword?: string,
): Promise<void> {
  const user = c.get('user');
  const session = c.get('session');
  if (!user || !session) {
    throw new ApiHttpError(401, 'unauthenticated', '请先登录');
  }
  if (user.role !== 'admin' || user.disabled !== 0) {
    throw new ApiHttpError(403, 'admin_required', '需要活跃管理员权限');
  }
  const now = runtimeNowSec();
  if (session.password_verified_until > now) {
    return;
  }
  const pwd = (inlinePassword ?? '').trim();
  if (!pwd) {
    throw new ApiHttpError(403, 'admin_password_required', '此高危操作需先完成管理员密码二次验证');
  }
  await verifyAndElevateAdminPassword(c, pwd, 'inline');
}

export function extractInlineAdminPassword(
  body: { admin_password?: unknown; adminPassword?: unknown } | undefined,
): string {
  if (!body) return '';
  if (typeof body.admin_password === 'string' && body.admin_password) return body.admin_password;
  if (typeof body.adminPassword === 'string' && body.adminPassword) return body.adminPassword;
  return '';
}

/* ---------- Tier 0: Atomic User Admin Guard ---------- */

export async function updateUserAdminSafe(
  db: D1Database,
  actorId: string,
  targetId: string,
  patch: { role?: 'admin' | 'viewer'; disabled?: boolean },
  audit: { ip: string; detail: string },
): Promise<UserRow> {
  await ensureSchema(db);
  const now = runtimeNowSec();

  const target = await db
    .prepare(
      `SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at
       FROM users WHERE id = ?`,
    )
    .bind(targetId)
    .first<UserRow>();
  if (!target) {
    throw new ApiHttpError(404, 'not_found', '目标用户不存在');
  }

  const nextRole = patch.role ?? target.role;
  const nextDisabled = patch.disabled !== undefined ? (patch.disabled ? 1 : 0) : target.disabled;
  const isDemoting = target.role === 'admin' && nextRole !== 'admin';
  const isDisabling = target.disabled === 0 && nextDisabled === 1;

  // Tier 0 规则 1：严禁封禁或降权当前登录管理员自身
  if (actorId === targetId && (isDisabling || isDemoting)) {
    throw new ApiHttpError(422, 'self_lockout_blocked', '不能禁用、删除或降权当前登录管理员自身');
  }

  // Tier 0 规则 2：严禁令系统失去最后一个活跃管理员
  const wasActiveAdmin = target.role === 'admin' && target.disabled === 0;
  const staysActiveAdmin = nextRole === 'admin' && nextDisabled === 0;
  if (wasActiveAdmin && !staysActiveAdmin) {
    const others = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?`,
      )
      .bind(targetId)
      .first<{ cnt: number }>();
    if ((others?.cnt ?? 0) < 1) {
      throw new ApiHttpError(
        422,
        'last_admin_protected',
        '系统至少需保留一名活跃管理员，操作已拦截',
      );
    }
  }

  // D1 batch 原子提交：首条条件更新失败（changes = 0）时，后续审计/会话/令牌清理均由条件 SQL 门控，绝不误伤最后管理员。
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE users SET role = ?, disabled = ?, updated_at = ?
         WHERE id = ?
           AND (
             (? = 'admin' AND ? = 0)
             OR (SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?) >= 1
           )`,
      )
      .bind(nextRole, nextDisabled, now, targetId, nextRole, nextDisabled, targetId),
    db
      .prepare(
        `INSERT INTO audit_logs (user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at)
         SELECT ?, 'session', '', 'user_update', '', ?, ?, ?, 'ok', ?
         WHERE changes() = 1
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = ? AND disabled = ?)`,
      )
      .bind(actorId, target.username, audit.detail, audit.ip, now, targetId, nextRole, nextDisabled),
  ];

  if (nextDisabled === 1 || isDemoting) {
    stmts.push(
      db
        .prepare(
          `DELETE FROM sessions
           WHERE user_id = ?
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND (disabled = 1 OR role != 'admin'))`,
        )
        .bind(targetId, targetId),
      db
        .prepare(
          `UPDATE api_tokens SET revoked_at = ?
           WHERE created_by = ? AND revoked_at IS NULL
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND (disabled = 1 OR role != 'admin'))`,
        )
        .bind(now, targetId, targetId),
    );
  }

  const results = await db.batch(stmts);
  if ((results[0]?.meta.changes ?? 0) !== 1) {
    throw new ApiHttpError(
      422,
      'last_admin_protected',
      '系统至少需保留一名活跃管理员，操作已拦截',
    );
  }

  return {
    ...target,
    role: nextRole,
    disabled: nextDisabled,
    updated_at: now,
  };
}

export async function deleteUserAdminSafe(
  db: D1Database,
  actorId: string,
  targetId: string,
  audit: { ip: string },
): Promise<UserRow> {
  await ensureSchema(db);
  const now = runtimeNowSec();

  const target = await db
    .prepare(
      `SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at
       FROM users WHERE id = ?`,
    )
    .bind(targetId)
    .first<UserRow>();
  if (!target) {
    throw new ApiHttpError(404, 'not_found', '目标用户不存在');
  }

  // Tier 0 规则 1：严禁删除自身
  if (actorId === targetId) {
    throw new ApiHttpError(422, 'self_lockout_blocked', '不能禁用、删除或降权当前登录管理员自身');
  }

  // Tier 0 规则 2：严禁删除最后一个活跃管理员
  if (target.role === 'admin' && target.disabled === 0) {
    const others = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?`,
      )
      .bind(targetId)
      .first<{ cnt: number }>();
    if ((others?.cnt ?? 0) < 1) {
      throw new ApiHttpError(
        422,
        'last_admin_protected',
        '系统至少需保留一名活跃管理员，操作已拦截',
      );
    }
  }

  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM users WHERE id = ?
         AND (
           role != 'admin' OR disabled = 1
           OR (SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?) >= 1
         )`,
      )
      .bind(targetId, targetId),
    db
      .prepare(
        `INSERT INTO audit_logs (user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at)
         SELECT ?, 'session', '', 'user_delete', '', ?, 'deleted', ?, 'ok', ?
         WHERE changes() = 1
           AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      )
      .bind(actorId, target.username, audit.ip, now, targetId),
    db
      .prepare(
        `DELETE FROM sessions
         WHERE user_id = ?
           AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      )
      .bind(targetId, targetId),
    db
      .prepare(
        `UPDATE api_tokens SET revoked_at = ?
         WHERE created_by = ? AND revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      )
      .bind(now, targetId, targetId),
  ]);

  if ((results[0]?.meta.changes ?? 0) !== 1) {
    throw new ApiHttpError(
      422,
      'last_admin_protected',
      '系统至少需保留一名活跃管理员，操作已拦截',
    );
  }

  return target;
}
