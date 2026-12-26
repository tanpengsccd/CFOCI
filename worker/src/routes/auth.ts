import type { Hono } from 'hono';
import {
  buildTotpUri,
  generateTotpSecret,
  hashPassword,
  newId,
  timingSafeEqualStrings,
  verifyPassword,
  verifyTotpCode,
} from '../crypto';
import { checkRateLimit, ensureSchema, writeAudit } from '../db';
import {
  ApiHttpError,
  DANGER_TOTP_ELEVATION_TTL_SEC,
  DEFAULT_SESSION_TTL_SEC,
  MIN_PASSWORD_LEN,
  TOTP_PENDING_TTL_SEC,
  clearSessionCookie,
  consumeTotpCounter,
  createSessionRecord,
  decryptUserTotpSecret,
  encryptUserTotpSecret,
  extractInlineAdminPassword,
  getClientIp,
  loadSession,
  parseJsonBody,
  requireAuth,
  requireSelfDangerTotp,
  requireSession,
  requireTier2AdminPassword,
  resolveCryptoBox,
  setSessionCookie,
  verifyAndElevateAdminPassword,
  type OpsAppEnv,
  type OpsContext,
  type UserRow,
} from '../middleware';
import { resolveBuildInfo } from '../lib/buildInfo';
import { runtimeNowMs, runtimeNowSec } from '../services/runtime';
import { SETTING_KEYS } from '../services/settings';

const TOTP_ISSUER = 'CFOCI';

async function handleStatus(c: OpsContext) {
  await ensureSchema(c.env.DB);
  const countRow = await c.env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first<{ cnt: number }>();
  const setupRequired = (countRow?.cnt ?? 0) === 0;
  const setupTokenRequired = setupRequired && Boolean(c.env.SETUP_TOKEN?.trim());

  const build = resolveBuildInfo(c.env);
  const resp: Record<string, unknown> = {
    setupRequired,
    setupTokenRequired,
    authenticated: false,
    totpRequired: false,
    totpEnabled: false,
    version: build.version,
    channel: build.channel,
    ...(build.commit ? { commit: build.commit } : {}),
  };

  const loaded = await loadSession(c);
  if (loaded) {
    const totpEnabled = loaded.user.totp_enabled === 1;
    const totpRequired = totpEnabled && loaded.session.totp_verified !== 1;
    resp.username = loaded.user.username;
    resp.totpEnabled = totpEnabled;
    resp.totpRequired = totpRequired;
    resp.authenticated = !totpRequired;
  }

  return c.json(resp);
}

async function handleSetup(c: OpsContext) {
  await ensureSchema(c.env.DB);
  const countRow = await c.env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first<{ cnt: number }>();
  if ((countRow?.cnt ?? 0) > 0) {
    throw new ApiHttpError(409, 'already_initialized', '系统已完成初始化，不能重复创建初始管理员');
  }

  const body = await parseJsonBody<{
    username?: string;
    password?: string;
    setupToken?: string;
  }>(c);

  const expectedToken = c.env.SETUP_TOKEN?.trim() ?? '';
  if (expectedToken) {
    const ip = getClientIp(c);
    const rl = await checkRateLimit(c.env.DB, `setup:${ip}`, 5, 15 * 60, runtimeNowSec());
    if (!rl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '初始化尝试过于频繁，请稍后再试');
    }
    const provided = (body.setupToken ?? c.req.header('X-Setup-Token') ?? '').trim();
    if (!provided || !timingSafeEqualStrings(provided, expectedToken)) {
      throw new ApiHttpError(403, 'invalid_setup_token', '首次初始化引导令牌无效或缺失');
    }
  }

  const username = (body.username ?? '').trim();
  const password = body.password ?? '';
  if (!username) {
    throw new ApiHttpError(400, 'invalid_username', '用户名不能为空');
  }
  if ([...password].length < MIN_PASSWORD_LEN) {
    throw new ApiHttpError(400, 'weak_password', `口令长度不能少于 ${MIN_PASSWORD_LEN} 位`);
  }

  const passwordHash = await hashPassword(password);
  const userId = newId();
  const now = runtimeNowSec();

  // 原子守卫零用户前提，防并发抢注
  const insertRes = await c.env.DB.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     SELECT ?, ?, ?, 'admin', 0, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM users)`,
  )
    .bind(userId, username, passwordHash, now, now)
    .run();

  if (Number(insertRes.meta.changes ?? 0) !== 1) {
    throw new ApiHttpError(409, 'already_initialized', '系统已完成初始化，不能重复创建初始管理员');
  }

  await writeAudit(c.env.DB, {
    userId,
    actorKind: 'session',
    action: 'setup',
    target: username,
    ip: getClientIp(c),
    result: 'ok',
  });

  return c.json({ username, nextStep: 'enroll_totp' }, 201);
}

export function registerAuthRoutes(app: Hono<OpsAppEnv>): void {
  // 健康探针（同时兼容 /api/health 与 /api/healthz）
  const healthHandler = async (c: OpsContext) => {
    if (c.env?.DB) await ensureSchema(c.env.DB);
    const build = resolveBuildInfo(c.env);
    return c.json({
      ok: true,
      runtime: 'cloudflare-workers',
      version: build.version,
      channel: build.channel,
      ...(build.commit ? { commit: build.commit } : {}),
    });
  };
  app.get('/api/health', healthHandler);
  app.get('/api/healthz', healthHandler);

  // 状态与首次初始化（同时兼容 /api/status /api/setup 与 /api/auth/status /api/auth/setup）
  app.get('/api/status', handleStatus);
  app.get('/api/auth/status', handleStatus);
  app.post('/api/setup', handleSetup);
  app.post('/api/auth/setup', handleSetup);

  // 登录
  app.post('/api/auth/login', async (c) => {
    await ensureSchema(c.env.DB);
    const ip = getClientIp(c);
    const now = runtimeNowSec();
    const rl = await checkRateLimit(c.env.DB, `login:${ip}`, 5, 15 * 60, now);
    if (!rl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '登录失败次数过多，请 15 分钟后再试');
    }

    const body = await parseJsonBody<{ username?: string; password?: string }>(c);
    const username = (body.username ?? '').trim();
    const password = body.password ?? '';

    const userRl = username
      ? await checkRateLimit(c.env.DB, `login-user:${username.toLowerCase()}`, 5, 15 * 60, now)
      : null;
    if (userRl && !userRl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '登录失败次数过多，请 15 分钟后再试');
    }
    const remainingTries = userRl ? Math.min(rl.remaining, userRl.remaining) : rl.remaining;

    const user = await c.env.DB.prepare(
      `SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at
       FROM users WHERE username = ?`,
    )
      .bind(username)
      .first<UserRow>();

    if (!user) {
      await writeAudit(c.env.DB, {
        actorKind: 'session',
        action: 'login',
        target: username.slice(0, 128),
        ip,
        result: 'fail',
      });
      throw new ApiHttpError(401, 'invalid_credentials', `用户名或密码错误（剩余 ${remainingTries} 次机会）`);
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'login',
        target: user.username,
        ip,
        result: 'fail',
      });
      throw new ApiHttpError(401, 'invalid_credentials', `用户名或密码错误（剩余 ${remainingTries} 次机会）`);
    }

    if (user.disabled !== 0) {
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'login',
        target: user.username,
        detail: 'disabled',
        ip,
        result: 'fail',
      });
      throw new ApiHttpError(403, 'account_disabled', '该管理员账号已被禁用');
    }

    const totpEnabled = user.totp_enabled === 1;
    const ttl = totpEnabled ? TOTP_PENDING_TTL_SEC : DEFAULT_SESSION_TTL_SEC;
    const sess = await createSessionRecord(c.env.DB, user.id, {
      totpVerified: !totpEnabled,
      ip,
      userAgent: c.req.header('User-Agent') ?? '',
      ttlSec: ttl,
    });

    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`login:${ip}`),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(
        `login-user:${username.toLowerCase()}`,
      ),
    ]);

    setSessionCookie(c, sess.token, ttl);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'login',
      target: user.username,
      ip,
      result: 'ok',
    });

    return c.json({
      totpRequired: totpEnabled,
      totpEnabled,
    });
  });

  // 半登录即可调用：TOTP 验证与登出
  app.post('/api/auth/totp/verify', requireSession, async (c) => {
    const user = c.get('user')!;
    const session = c.get('session')!;
    const token = c.get('sessionToken')!;
    const ip = getClientIp(c);
    const now = runtimeNowSec();

    if (user.totp_enabled !== 1) {
      throw new ApiHttpError(400, 'totp_not_enabled', '当前账号尚未启用两步验证');
    }

    const ipRl = await checkRateLimit(c.env.DB, `totp:${ip}`, 5, 15 * 60, now);
    const userRl = await checkRateLimit(c.env.DB, `totp-user:${user.id}`, 5, 15 * 60, now);
    if (!ipRl.allowed || !userRl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '验证码尝试过于频繁，请稍后再试');
    }

    const body = await parseJsonBody<{ code?: string }>(c);
    const box = await resolveCryptoBox(c.env);
    const plainTotpSecret = await decryptUserTotpSecret(box, user.id, user.totp_secret);
    const check = await verifyTotpCode(plainTotpSecret, body.code ?? '', { nowMs: runtimeNowMs() });
    if (!check.valid) {
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'totp_verify',
        ip,
        result: 'fail',
      });
      throw new ApiHttpError(401, 'invalid_code', '两步验证码无效');
    }

    const fresh = await consumeTotpCounter(c.env.DB, user.id, check.counter);
    if (!fresh) {
      throw new ApiHttpError(401, 'code_reused', '该验证码已使用过，请等待下一组动态码');
    }

    const nextExpires = now + DEFAULT_SESSION_TTL_SEC;
    await c.env.DB.prepare(
      'UPDATE sessions SET totp_verified = 1, expires_at = ? WHERE token_hash = ?',
    )
      .bind(nextExpires, session.token_hash)
      .run();

    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp:${ip}`),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp-user:${user.id}`),
    ]);

    setSessionCookie(c, token, DEFAULT_SESSION_TTL_SEC);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'totp_verify',
      ip,
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', requireSession, async (c) => {
    const user = c.get('user')!;
    const session = c.get('session')!;
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.token_hash),
      c.env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(`security.danger_elev:${session.token_hash}`),
    ]);
    clearSessionCookie(c);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'logout',
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  // 完整会话接口
  app.get('/api/auth/me', requireAuth, (c) => {
    const user = c.get('user')!;
    const session = c.get('session')!;
    const now = runtimeNowSec();
    const verifiedUntil = session.password_verified_until > now ? session.password_verified_until : 0;
    return c.json({
      id: user.id,
      username: user.username,
      role: user.role,
      disabled: user.disabled !== 0,
      totpEnabled: user.totp_enabled === 1,
      ...(verifiedUntil > 0 ? { passwordVerifiedUntil: verifiedUntil } : {}),
      createdAt: new Date(user.created_at * 1000).toISOString(),
    });
  });

  app.post('/api/auth/verify-password', requireAuth, async (c) => {
    const body = await parseJsonBody<{ password?: string }>(c);
    const res = await verifyAndElevateAdminPassword(c, body.password ?? '', 'endpoint');
    return c.json({
      ok: true,
      verified_until: res.verifiedUntil,
      ttl_seconds: res.ttlSeconds,
    });
  });

  app.post('/api/auth/password', requireAuth, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      current?: string;
      new?: string;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    const ip = getClientIp(c);
    const now = runtimeNowSec();
    if (body.current) {
      const rl = await checkRateLimit(c.env.DB, `pwchange:${user.id}`, 5, 15 * 60, now);
      if (!rl.allowed) {
        throw new ApiHttpError(429, 'rate_limited', '操作过于频繁，请稍后再试');
      }
      const ok = await verifyPassword(body.current, user.password_hash);
      if (!ok) {
        throw new ApiHttpError(401, 'invalid_credentials', '当前密码不正确');
      }
      await c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?')
        .bind(`pwchange:${user.id}`)
        .run();
    } else {
      await requireTier2AdminPassword(c, extractInlineAdminPassword(body));
    }

    const nextPwd = body.new ?? '';
    if ([...nextPwd].length < MIN_PASSWORD_LEN) {
      throw new ApiHttpError(400, 'weak_password', `新密码长度不能少于 ${MIN_PASSWORD_LEN} 位`);
    }

    const nextHash = await hashPassword(nextPwd);
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').bind(
        nextHash,
        now,
        user.id,
      ),
      c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    ]);
    clearSessionCookie(c);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'change_password',
      ip,
      result: 'ok',
    });
    return c.json({ ok: true, message: '密码已更新，请使用新密码重新登录' });
  });

  app.post('/api/auth/sessions/revoke-all', requireAuth, requireSelfDangerTotp, async (c) => {
    const user = c.get('user')!;
    await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
    clearSessionCookie(c);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'sessions_revoke_all',
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, message: '全部会话已强制下线' });
  });

  // TOTP 管理
  app.post('/api/auth/totp/setup', requireAuth, async (c) => {
    const user = c.get('user')!;
    if (user.totp_enabled === 1) {
      throw new ApiHttpError(409, 'already_enabled', '两步验证已开启，如需更换请先关闭');
    }
    const secret = generateTotpSecret();
    const box = await resolveCryptoBox(c.env);
    const sealedSecret = await encryptUserTotpSecret(box, user.id, secret);
    await c.env.DB.prepare('UPDATE users SET totp_secret = ?, updated_at = ? WHERE id = ?')
      .bind(sealedSecret, runtimeNowSec(), user.id)
      .run();
    return c.json({
      secret,
      uri: buildTotpUri({ secret, accountName: user.username, issuer: TOTP_ISSUER }),
    });
  });

  app.post('/api/auth/totp/enable', requireAuth, async (c) => {
    const user = c.get('user')!;
    if (user.totp_enabled === 1) {
      throw new ApiHttpError(409, 'already_enabled', '两步验证已处于开启状态');
    }
    if (!user.totp_secret) {
      throw new ApiHttpError(400, 'no_secret', '请先调用 TOTP 初始化生成密钥');
    }
    const ip = getClientIp(c);
    const now = runtimeNowSec();
    const ipRl = await checkRateLimit(c.env.DB, `totp:${ip}`, 5, 15 * 60, now);
    const userRl = await checkRateLimit(c.env.DB, `totp-user:${user.id}`, 5, 15 * 60, now);
    if (!ipRl.allowed || !userRl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '验证码尝试过于频繁，请稍后再试');
    }

    const body = await parseJsonBody<{ code?: string }>(c);
    const box = await resolveCryptoBox(c.env);
    const plainTotpSecret = await decryptUserTotpSecret(box, user.id, user.totp_secret);
    const check = await verifyTotpCode(plainTotpSecret, body.code ?? '', { nowMs: runtimeNowMs() });
    if (!check.valid) {
      throw new ApiHttpError(400, 'invalid_code', '验证码无效，请检查设备时钟同步');
    }

    await c.env.DB.batch([
      c.env.DB.prepare(
        'UPDATE users SET totp_enabled = 1, totp_last_counter = ?, updated_at = ? WHERE id = ?',
      ).bind(check.counter, now, user.id),
      c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp:${ip}`),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp-user:${user.id}`),
    ]);

    const sess = await createSessionRecord(c.env.DB, user.id, {
      totpVerified: true,
      ip,
      userAgent: c.req.header('User-Agent') ?? '',
    });
    setSessionCookie(c, sess.token, DEFAULT_SESSION_TTL_SEC);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'totp_enable',
      ip,
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  app.post('/api/auth/totp/disable', requireAuth, async (c) => {
    const user = c.get('user')!;
    if (user.totp_enabled !== 1) {
      throw new ApiHttpError(400, 'totp_not_enabled', '当前账号未开启两步验证');
    }
    const ip = getClientIp(c);
    const now = runtimeNowSec();
    const ipRl = await checkRateLimit(c.env.DB, `totp:${ip}`, 5, 15 * 60, now);
    const userRl = await checkRateLimit(c.env.DB, `totp-user:${user.id}`, 5, 15 * 60, now);
    if (!ipRl.allowed || !userRl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '操作过于频繁，请稍后再试');
    }

    const body = await parseJsonBody<{ password?: string; code?: string }>(c);
    const pwdOk = await verifyPassword(body.password ?? '', user.password_hash);
    if (!pwdOk) {
      throw new ApiHttpError(401, 'invalid_credentials', '密码不正确');
    }

    const box = await resolveCryptoBox(c.env);
    const plainTotpSecret = await decryptUserTotpSecret(box, user.id, user.totp_secret);
    const check = await verifyTotpCode(plainTotpSecret, body.code ?? '', { nowMs: runtimeNowMs() });
    if (!check.valid) {
      throw new ApiHttpError(401, 'invalid_code', '两步验证码无效');
    }
    const fresh = await consumeTotpCounter(c.env.DB, user.id, check.counter);
    if (!fresh) {
      throw new ApiHttpError(401, 'code_reused', '该验证码已使用过，请等待下一组动态码');
    }

    const disableStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        "UPDATE users SET totp_enabled = 0, totp_secret = '', updated_at = ? WHERE id = ?",
      ).bind(now, user.id),
      c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp:${ip}`),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp-user:${user.id}`),
    ];

    // 严禁非管理员修改全局 policy.require_totp_for_danger；仅当管理员关闭且不存在其他已启用 TOTP 的活跃管理员时才安全回退全局开关
    if (user.role === 'admin') {
      disableStmts.push(
        c.env.DB.prepare(
          `INSERT INTO settings (key, value, updated_at)
           SELECT ?, 'false', ?
           WHERE NOT EXISTS (
             SELECT 1 FROM users WHERE role = 'admin' AND disabled = 0 AND totp_enabled = 1 AND id != ?
           )
           ON CONFLICT(key) DO UPDATE SET value = 'false', updated_at = excluded.updated_at`,
        ).bind(SETTING_KEYS.requireTotpForDanger, now, user.id),
      );
    }

    await c.env.DB.batch(disableStmts);

    const sess = await createSessionRecord(c.env.DB, user.id, {
      totpVerified: true,
      ip,
      userAgent: c.req.header('User-Agent') ?? '',
    });
    setSessionCookie(c, sess.token, DEFAULT_SESSION_TTL_SEC);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'totp_disable',
      ip,
      result: 'ok',
    });
    return c.json({ ok: true, message: '两步验证已关闭' });
  });

  // 危险操作 TOTP 显式提权接口
  app.post('/api/auth/danger-elevate', requireAuth, async (c) => {
    const user = c.get('user')!;
    const session = c.get('session')!;
    if (user.totp_enabled !== 1) {
      throw new ApiHttpError(400, 'totp_not_enabled', '当前账号未开启两步验证');
    }
    const ip = getClientIp(c);
    const now = runtimeNowSec();
    const ipRl = await checkRateLimit(c.env.DB, `totp:${ip}`, 5, 15 * 60, now);
    const userRl = await checkRateLimit(c.env.DB, `totp-user:${user.id}`, 5, 15 * 60, now);
    if (!ipRl.allowed || !userRl.allowed) {
      throw new ApiHttpError(429, 'rate_limited', '验证码尝试过于频繁，请稍后再试');
    }

    const body = await parseJsonBody<{ code?: string }>(c);
    const box = await resolveCryptoBox(c.env);
    const plainTotpSecret = await decryptUserTotpSecret(box, user.id, user.totp_secret);
    const check = await verifyTotpCode(plainTotpSecret, body.code ?? '', { nowMs: runtimeNowMs() });
    if (!check.valid) {
      throw new ApiHttpError(403, 'danger_totp_invalid', '两步验证码无效');
    }
    const fresh = await consumeTotpCounter(c.env.DB, user.id, check.counter);
    if (!fresh) {
      throw new ApiHttpError(403, 'danger_totp_reused', '该验证码已使用过，请等待下一组动态码');
    }
    const until = now + DANGER_TOTP_ELEVATION_TTL_SEC;
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(`security.danger_elev:${session.token_hash}`, String(until), now),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp:${ip}`),
      c.env.DB.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`totp-user:${user.id}`),
    ]);
    return c.json({ ok: true, elevatedUntil: until, ttlSeconds: DANGER_TOTP_ELEVATION_TTL_SEC });
  });
}
