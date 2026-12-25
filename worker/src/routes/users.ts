import type { Hono } from 'hono';
import { hashPassword, newId } from '../crypto';
import { ensureSchema, writeAudit } from '../db';
import {
  ApiHttpError,
  MIN_PASSWORD_LEN,
  deleteUserAdminSafe,
  extractInlineAdminPassword,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAuth,
  requireTier2AdminPassword,
  updateUserAdminSafe,
  type OpsAppEnv,
  type UserRow,
} from '../middleware';
import { runtimeNowSec } from '../services/runtime';

function buildUserViews(users: UserRow[], selfId: string) {
  const activeAdmins = users.filter((u) => u.role === 'admin' && u.disabled === 0).length;
  return users.map((u) => ({
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: u.disabled !== 0,
    totpEnabled: u.totp_enabled === 1,
    isSelf: u.id === selfId,
    isLastAdmin: u.role === 'admin' && u.disabled === 0 && activeAdmins <= 1,
    createdAt: new Date(u.created_at * 1000).toISOString(),
    updatedAt: new Date(u.updated_at * 1000).toISOString(),
  }));
}

async function listAllUsers(db: D1Database): Promise<UserRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      `SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at
       FROM users WHERE created_at >= 0 ORDER BY created_at ASC`,
    )
    .all<UserRow>();
  return res.results;
}

export function registerUserRoutes(app: Hono<OpsAppEnv>): void {
  app.get('/api/users', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const users = await listAllUsers(c.env.DB);
    return c.json({ users: buildUserViews(users, actor.id) });
  });

  app.post('/api/users', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const body = await parseJsonBody<{
      username?: string;
      password?: string;
      role?: string;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    const username = (body.username ?? '').trim();
    const password = body.password ?? '';
    const role = (body.role ?? 'admin').trim();

    if (!username) {
      throw new ApiHttpError(400, 'invalid_username', '用户名不能为空');
    }
    if ([...password].length < MIN_PASSWORD_LEN) {
      throw new ApiHttpError(400, 'weak_password', `口令长度不能少于 ${MIN_PASSWORD_LEN} 位`);
    }
    if (role !== 'admin' && role !== 'viewer') {
      throw new ApiHttpError(422, 'invalid_role', '无效的用户角色（仅支持 admin / viewer）');
    }

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const hash = await hashPassword(password);
    const id = newId();
    const now = runtimeNowSec();
    await c.env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
      .bind(id, username, hash, role, now, now)
      .run();

    await writeAudit(c.env.DB, {
      userId: actor.id,
      actorKind: 'session',
      action: 'user_create',
      target: username,
      detail: `role=${role}`,
      ip: getClientIp(c),
      result: 'ok',
    });

    const views = buildUserViews(await listAllUsers(c.env.DB), actor.id);
    const createdView = views.find((v) => v.id === id);
    return c.json({ user: createdView }, 201);
  });

  app.patch('/api/users/:id', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const targetId = c.req.param('id').trim();
    const body = await parseJsonBody<{
      role?: string;
      disabled?: boolean;
      admin_password?: string;
      adminPassword?: string;
    }>(c);

    if (body.role === undefined && body.disabled === undefined) {
      throw new ApiHttpError(400, 'invalid_input', '未提供可更新的字段');
    }
    let role: 'admin' | 'viewer' | undefined;
    if (body.role !== undefined) {
      const r = body.role.trim();
      if (r !== 'admin' && r !== 'viewer') {
        throw new ApiHttpError(422, 'invalid_role', '无效的用户角色');
      }
      role = r;
    }

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const detailParts: string[] = [];
    if (role !== undefined) detailParts.push(`role=${role}`);
    if (body.disabled !== undefined) detailParts.push(`disabled=${body.disabled}`);

    const updated = await updateUserAdminSafe(
      c.env.DB,
      actor.id,
      targetId,
      { role, disabled: body.disabled },
      { ip: getClientIp(c), detail: detailParts.join(',') },
    );

    const views = buildUserViews(await listAllUsers(c.env.DB), actor.id);
    return c.json({ user: views.find((v) => v.id === updated.id) });
  });

  app.delete('/api/users/:id', requireAuth, requireAdmin, async (c) => {
    const actor = c.get('user')!;
    const targetId = c.req.param('id').trim();
    const body = await parseJsonBody<{
      admin_password?: string;
      adminPassword?: string;
    }>(c, true);

    await requireTier2AdminPassword(c, extractInlineAdminPassword(body));

    const deleted = await deleteUserAdminSafe(c.env.DB, actor.id, targetId, {
      ip: getClientIp(c),
    });

    return c.json({ ok: true, id: deleted.id, username: deleted.username });
  });
}
