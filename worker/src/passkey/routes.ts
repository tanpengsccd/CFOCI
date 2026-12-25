import type { Hono } from 'hono';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  checkRateLimit,
  ensureSchema,
  nowUnixSec,
  writeAudit,
  type AuditActorKind,
} from '../db';
import { parseJsonBodySafe, unixSecToIsoRequired } from '../eco/helpers';
import {
  DEFAULT_SESSION_TTL_SEC,
  TOTP_PENDING_TTL_SEC,
} from '../middleware';
import {
  createSession,
  extractClientIp,
  extractInlineAdminPassword,
  requireAdminSession,
  setSessionCookie,
  verifyTier2AdminPassword,
  type EcoHonoEnv,
} from '../eco/sessionAuth';
import {
  PasskeyServiceError,
  beginPasskeyLogin,
  beginPasskeyRegistration,
  finishPasskeyLogin,
  finishPasskeyRegistration,
  inspectWebAuthnHost,
  toPasskeyDTO,
  type PasskeyRow,
} from './service';

function handlePasskeyError(err: unknown): { status: 400 | 401 | 404 | 500; body: Record<string, unknown> } {
  if (err instanceof PasskeyServiceError) {
    const status = (err.status === 400 || err.status === 401 || err.status === 404 ? err.status : 400) as
      | 400
      | 401
      | 404;
    return {
      status,
      body: {
        ok: false,
        code: err.code,
        error: err.message,
        message: err.message,
      },
    };
  }
  return {
    status: 500,
    body: {
      ok: false,
      code: 'internal',
      error: err instanceof Error ? err.message : 'WebAuthn 内部错误',
      message: err instanceof Error ? err.message : 'WebAuthn 内部错误',
    },
  };
}

export function registerPasskeyRoutes(app: Hono<EcoHonoEnv>): void {
  // GET /api/auth/passkey/status（公开）
  app.get('/api/auth/passkey/status', async (c) => {
    const db = c.env.DB;
    await ensureSchema(db);
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM passkey_credentials p
         JOIN users u ON u.id = p.user_id
         WHERE u.disabled = 0`,
      )
      .first<{ cnt: number }>();

    const count = Number(row?.cnt ?? 0);
    const rp = inspectWebAuthnHost(c.req.raw, c.env);

    return c.json({
      available: count > 0 && rp.supported,
      enabled: count > 0,
      count,
      rpSupported: rp.supported,
      rpId: rp.supported ? rp.rpId : null,
      host: rp.host,
      bareIpBlocked: rp.bareIp,
      ...(rp.reason ? { reason: rp.reason } : {}),
    });
  });

  // POST /api/auth/passkey/login/options（公开）
  app.post('/api/auth/passkey/login/options', async (c) => {
    const db = c.env.DB;
    await ensureSchema(db);
    const ip = extractClientIp(c.req.raw, c.env);
    const rate = await checkRateLimit(db, `passkey-opt:${ip}`, 20, 300);
    if (!rate.allowed) {
      return c.json({ ok: false, code: 'rate_limited', error: '请求过于频繁，请稍后重试' }, 429);
    }

    const activeCreds = await db
      .prepare(
        `SELECT p.*
         FROM passkey_credentials p
         JOIN users u ON u.id = p.user_id
         WHERE u.disabled = 0
         ORDER BY p.created_at DESC`,
      )
      .all<PasskeyRow>();

    try {
      const res = await beginPasskeyLogin(db, c.req.raw, activeCreds.results, c.env);
      return c.json(res, 200);
    } catch (err) {
      const mapped = handlePasskeyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  // POST /api/auth/passkey/login/verify（公开）
  app.post('/api/auth/passkey/login/verify', async (c) => {
    const db = c.env.DB;
    await ensureSchema(db);
    const ip = extractClientIp(c.req.raw, c.env);
    const rate = await checkRateLimit(db, `passkey-login:${ip}`, 15, 300);
    if (!rate.allowed) {
      return c.json({ ok: false, code: 'rate_limited', error: '尝试过于频繁，请稍后重试' }, 429);
    }

    const parsed = await parseJsonBodySafe<{
      challengeId?: string;
      credential?: AuthenticationResponseJSON;
    }>(c);
    if (!parsed.ok) {
      return c.json({ ok: false, code: 'invalid_input', error: parsed.error }, 400);
    }

    const challengeId = parsed.data.challengeId?.trim() ?? '';
    if (!challengeId || !parsed.data.credential) {
      return c.json(
        { ok: false, code: 'invalid_input', error: '缺少 challengeId 或 credential' },
        400,
      );
    }

    try {
      const verified = await finishPasskeyLogin(db, {
        challengeId,
        credential: parsed.data.credential,
      });

      const totpSatisfied = !verified.user.totpEnabled || verified.userVerified;
      const ttlSec = totpSatisfied ? DEFAULT_SESSION_TTL_SEC : TOTP_PENDING_TTL_SEC;
      const sess = await createSession(db, {
        userId: verified.user.id,
        totpVerified: totpSatisfied,
        ttlSec,
        ip,
        userAgent: c.req.header('user-agent') ?? '',
      });
      setSessionCookie(c, sess.rawToken, ttlSec);

      // 明确记录 actor_kind = 'passkey' 审计日志
      await writeAudit(db, {
        userId: verified.user.id,
        actorKind: 'passkey' as AuditActorKind,
        action: 'passkey_login',
        target: verified.user.username,
        detail: `passkey_id=${verified.credential.id} uv=${verified.userVerified ? 1 : 0}`,
        ip,
        result: 'ok',
      });

      return c.json({
        ok: true,
        totpRequired: !totpSatisfied,
        user: {
          id: verified.user.id,
          username: verified.user.username,
          role: verified.user.role,
          disabled: verified.user.disabled,
          totpEnabled: verified.user.totpEnabled,
          createdAt: unixSecToIsoRequired(verified.user.createdAt),
        },
      });
    } catch (err) {
      await writeAudit(db, {
        actorKind: 'passkey' as AuditActorKind,
        action: 'passkey_login',
        detail: err instanceof Error ? err.message : String(err),
        ip,
        result: 'fail',
      });
      const mapped = handlePasskeyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  // GET /api/passkeys（需管理员会话）
  app.get('/api/passkeys', ...requireAdminSession, async (c) => {
    const user = c.get('user')!;
    const rows = await c.env.DB.prepare(
      'SELECT * FROM passkey_credentials WHERE user_id = ? ORDER BY created_at DESC',
    )
      .bind(user.id)
      .all<PasskeyRow>();

    return c.json({
      items: rows.results.map(toPasskeyDTO),
    });
  });

  // POST /api/passkeys/register/options（需管理员会话 + CSRF + Tier 2）
  app.post('/api/passkeys/register/options', ...requireAdminSession, async (c) => {
    const parsed = await parseJsonBodySafe<Record<string, unknown>>(c, true);
    if (!parsed.ok) {
      return c.json({ ok: false, code: 'invalid_input', error: parsed.error }, 400);
    }

    const tier2 = await verifyTier2AdminPassword(c, extractInlineAdminPassword(parsed.data));
    if (!tier2.ok && tier2.response) {
      return tier2.response;
    }

    const user = c.get('user')!;
    const existing = await c.env.DB.prepare(
      'SELECT * FROM passkey_credentials WHERE user_id = ? ORDER BY created_at DESC',
    )
      .bind(user.id)
      .all<PasskeyRow>();

    try {
      const res = await beginPasskeyRegistration(
        c.env.DB,
        c.req.raw,
        user,
        existing.results,
        c.env,
      );
      return c.json(res, 200);
    } catch (err) {
      const mapped = handlePasskeyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  // POST /api/passkeys/register/verify（需管理员会话 + CSRF + Tier 2）
  app.post('/api/passkeys/register/verify', ...requireAdminSession, async (c) => {
    const parsed = await parseJsonBodySafe<{
      challengeId?: string;
      name?: string;
      credential?: RegistrationResponseJSON;
      admin_password?: string;
      adminPassword?: string;
    }>(c);
    if (!parsed.ok) {
      return c.json({ ok: false, code: 'invalid_input', error: parsed.error }, 400);
    }

    const tier2 = await verifyTier2AdminPassword(
      c,
      extractInlineAdminPassword(parsed.data as Record<string, unknown>),
    );
    if (!tier2.ok && tier2.response) {
      return tier2.response;
    }

    const challengeId = parsed.data.challengeId?.trim() ?? '';
    if (!challengeId || !parsed.data.credential) {
      return c.json(
        { ok: false, code: 'invalid_input', error: '缺少 challengeId 或 credential' },
        400,
      );
    }

    const user = c.get('user')!;
    const ip = extractClientIp(c.req.raw, c.env);
    try {
      const saved = await finishPasskeyRegistration(c.env.DB, {
        userId: user.id,
        challengeId,
        name: parsed.data.name ?? 'Passkey',
        credential: parsed.data.credential,
      });

      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'passkey_register',
        target: saved.name,
        detail: `passkey_id=${saved.id}`,
        ip,
        result: 'ok',
        createdAt: nowUnixSec(),
      });

      return c.json({ item: toPasskeyDTO(saved) }, 201);
    } catch (err) {
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'passkey_register',
        target: parsed.data.name?.trim() ?? '',
        detail: err instanceof Error ? err.message : String(err),
        ip,
        result: 'fail',
      });
      const mapped = handlePasskeyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  // PATCH /api/passkeys/:id（重命名）
  app.patch('/api/passkeys/:id', ...requireAdminSession, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id')?.trim() ?? '';
    if (!id) {
      return c.json({ ok: false, code: 'invalid_input', error: '缺少 Passkey ID' }, 400);
    }

    const parsed = await parseJsonBodySafe<{ name?: string }>(c);
    if (!parsed.ok) {
      return c.json({ ok: false, code: 'invalid_input', error: parsed.error }, 400);
    }

    const name = parsed.data.name?.trim() ?? '';
    if (!name || Array.from(name).length > 80) {
      return c.json(
        { ok: false, code: 'invalid_input', error: 'Passkey 名称不能为空且不超过 80 个字符' },
        400,
      );
    }

    const res = await c.env.DB.prepare(
      'UPDATE passkey_credentials SET name = ? WHERE id = ? AND user_id = ?',
    )
      .bind(name, id, user.id)
      .run();
    if ((res.meta.changes ?? 0) === 0) {
      return c.json({ ok: false, code: 'not_found', error: 'Passkey 不存在' }, 404);
    }

    const updated = await c.env.DB.prepare('SELECT * FROM passkey_credentials WHERE id = ?')
      .bind(id)
      .first<PasskeyRow>();

    return c.json({ item: toPasskeyDTO(updated!) });
  });

  // DELETE /api/passkeys/:id（需管理员会话 + CSRF + Tier 2）
  app.delete('/api/passkeys/:id', ...requireAdminSession, async (c) => {
    const user = c.get('user')!;
    const id = c.req.param('id')?.trim() ?? '';
    if (!id) {
      return c.json({ ok: false, code: 'invalid_input', error: '缺少 Passkey ID' }, 400);
    }

    const parsed = await parseJsonBodySafe<Record<string, unknown>>(c, true);
    if (!parsed.ok) {
      return c.json({ ok: false, code: 'invalid_input', error: parsed.error }, 400);
    }

    const tier2 = await verifyTier2AdminPassword(c, extractInlineAdminPassword(parsed.data));
    if (!tier2.ok && tier2.response) {
      return tier2.response;
    }

    const existing = await c.env.DB.prepare(
      'SELECT * FROM passkey_credentials WHERE id = ? AND user_id = ?',
    )
      .bind(id, user.id)
      .first<PasskeyRow>();
    if (!existing) {
      return c.json({ ok: false, code: 'not_found', error: 'Passkey 不存在' }, 404);
    }

    await c.env.DB.prepare('DELETE FROM passkey_credentials WHERE id = ? AND user_id = ?')
      .bind(id, user.id)
      .run();

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'passkey_delete',
      target: existing.name,
      detail: `passkey_id=${existing.id}`,
      ip: extractClientIp(c.req.raw, c.env),
      result: 'ok',
    });

    return c.json({ ok: true });
  });
}
