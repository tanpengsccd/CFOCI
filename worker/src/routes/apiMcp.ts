import type { Context, Hono } from 'hono';
import { newId } from '../crypto/tokens';
import { ensureSchema, nowUnixSec, writeAudit } from '../db';
import {
  generateStaticApiToken,
  isApiTokenRowActive,
  isValidTokenScope,
  parseAccountIdsJson,
  type ApiTokenRow,
} from '../apiv1/auth';
import { parseJsonBodySafe, unixSecToIso, unixSecToIsoRequired } from '../eco/helpers';
import {
  deriveCanonicalOrigin,
  extractClientIp,
  extractInlineAdminPassword,
  requireAdminSession,
  verifyTier2AdminPassword,
  type EcoHonoEnv,
} from '../eco/sessionAuth';
import { resolveBuildInfo } from '../lib/buildInfo';
import { MCP_PROMPTS, MCP_RESOURCES, MCP_TOOLS } from '../mcp/catalog';

export interface ApiTokenDTO {
  id: string;
  name: string;
  tokenPrefix: string;
  kind: 'static' | 'oauth';
  scope: 'read' | 'full';
  accountIds: string[];
  clientId: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string;
  createdBy: string;
  createdAt: string;
  active: boolean;
}

export function toApiTokenDTO(row: ApiTokenRow, nowSec = nowUnixSec()): ApiTokenDTO {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    kind: row.kind,
    scope: row.scope,
    accountIds: parseAccountIdsJson(row.account_ids),
    clientId: row.client_id,
    expiresAt: unixSecToIso(row.expires_at),
    revokedAt: unixSecToIso(row.revoked_at),
    lastUsedAt: unixSecToIso(row.last_used_at),
    lastUsedIp: row.last_used_ip,
    createdBy: row.created_by,
    createdAt: unixSecToIsoRequired(row.created_at),
    active: isApiTokenRowActive(row, nowSec),
  };
}

async function listTokensByKind(
  db: D1Database,
  kind?: 'static' | 'oauth',
): Promise<ApiTokenDTO[]> {
  await ensureSchema(db);
  const now = nowUnixSec();
  const res = kind
    ? await db
        .prepare('SELECT * FROM api_tokens WHERE kind = ? ORDER BY created_at DESC')
        .bind(kind)
        .all<ApiTokenRow>()
    : await db
        .prepare('SELECT * FROM api_tokens WHERE created_at >= 0 ORDER BY created_at DESC')
        .all<ApiTokenRow>();
  return res.results.map((r) => toApiTokenDTO(r, now));
}

async function handleCreateStaticToken(c: Context<EcoHonoEnv>): Promise<Response> {
  const parsed = await parseJsonBodySafe<{
    name?: string;
    scope?: string;
    accountIds?: unknown;
    expiresInDays?: number | null;
    admin_password?: string;
    adminPassword?: string;
  }>(c, false);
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

  const name = (parsed.data.name ?? '').trim();
  if (!name || Array.from(name).length > 80) {
    return c.json(
      { ok: false, code: 'invalid_input', error: '令牌名称不能为空且不超过 80 个字符' },
      400,
    );
  }

  const rawScope = (parsed.data.scope ?? 'read').trim();
  if (!isValidTokenScope(rawScope)) {
    return c.json({ ok: false, code: 'invalid_scope', error: 'scope 仅支持 read 或 full' }, 422);
  }

  const now = nowUnixSec();
  let expiresAt: number | null = null;
  if (parsed.data.expiresInDays !== undefined && parsed.data.expiresInDays !== null) {
    const days = Number(parsed.data.expiresInDays);
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      return c.json(
        {
          ok: false,
          code: 'invalid_expiry',
          error: 'expiresInDays 必须在 0–3650 之间（0 表示永不过期）',
        },
        422,
      );
    }
    if (days > 0) {
      expiresAt = now + days * 24 * 3600;
    }
  }

  const accountIds = Array.isArray(parsed.data.accountIds)
    ? Array.from(
        new Set(
          parsed.data.accountIds
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      )
    : [];

  const { raw, prefix, hash } = await generateStaticApiToken();
  const id = newId();
  const user = c.get('user')!;

  await ensureSchema(c.env.DB);
  await c.env.DB.prepare(
    `INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, client_id, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, 'static', ?, ?, '', ?, ?, ?)`,
  )
    .bind(id, name, prefix, hash, rawScope, JSON.stringify(accountIds), expiresAt, user.id, now)
    .run();

  const created = await c.env.DB.prepare('SELECT * FROM api_tokens WHERE id = ?')
    .bind(id)
    .first<ApiTokenRow>();

  await writeAudit(c.env.DB, {
    userId: user.id,
    actorKind: 'session',
    tokenId: id,
    action: 'api_token_create',
    target: name,
    detail: `scope=${rawScope} accounts=${accountIds.length}`,
    ip: extractClientIp(c.req.raw, c.env),
    result: 'ok',
    createdAt: now,
  });

  return c.json(
    {
      item: toApiTokenDTO(created!, now),
      token: raw,
    },
    201,
  );
}

async function handleRevokeToken(
  c: Context<EcoHonoEnv>,
  expectedKind?: 'static' | 'oauth',
): Promise<Response> {
  const id = c.req.param('id')?.trim() ?? '';
  if (!id) {
    return c.json({ ok: false, code: 'invalid_input', error: '缺少令牌 ID' }, 400);
  }

  const parsed = await parseJsonBodySafe<Record<string, unknown>>(c, true);
  if (!parsed.ok) {
    return c.json({ ok: false, code: 'invalid_input', error: parsed.error }, 400);
  }

  const tier2 = await verifyTier2AdminPassword(c, extractInlineAdminPassword(parsed.data));
  if (!tier2.ok && tier2.response) {
    return tier2.response;
  }

  await ensureSchema(c.env.DB);
  const existing = await c.env.DB.prepare('SELECT * FROM api_tokens WHERE id = ?')
    .bind(id)
    .first<ApiTokenRow>();
  if (!existing || (expectedKind && existing.kind !== expectedKind)) {
    return c.json({ ok: false, code: 'not_found', error: '令牌不存在' }, 404);
  }

  const now = nowUnixSec();
  await c.env.DB.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
    .bind(now, id)
    .run();

  const user = c.get('user')!;
  await writeAudit(c.env.DB, {
    userId: user.id,
    actorKind: 'session',
    tokenId: existing.id,
    action: 'api_token_revoke',
    target: existing.name,
    detail: `kind=${existing.kind}`,
    ip: extractClientIp(c.req.raw, c.env),
    result: 'ok',
    createdAt: now,
  });

  return c.json({ ok: true });
}

export function registerApiMcpRoutes(app: Hono<EcoHonoEnv>): void {
  // GET /api/api-mcp/info（需管理员会话）
  app.get('/api/api-mcp/info', ...requireAdminSession, async (c) => {
    const db = c.env.DB;
    await ensureSchema(db);
    const now = nowUnixSec();
    const origin = deriveCanonicalOrigin(c.req.raw, c.env);

    const rows = await db
      .prepare('SELECT * FROM api_tokens WHERE created_at >= 0')
      .all<ApiTokenRow>();
    let staticTokenCount = 0;
    let activeStaticTokenCount = 0;
    let oauthClientCount = 0;
    let activeOauthClientCount = 0;
    for (const row of rows.results) {
      const active = isApiTokenRowActive(row, now);
      if (row.kind === 'oauth') {
        oauthClientCount++;
        if (active) activeOauthClientCount++;
      } else {
        staticTokenCount++;
        if (active) activeStaticTokenCount++;
      }
    }

    const tools = MCP_TOOLS.map((t) => ({
      name: t.name,
      scope: t.scope,
      description: t.description,
    }));
    const resources = MCP_RESOURCES.map((r) => ({
      uri: r.uri,
      name: r.name,
      description: r.description,
    }));
    const prompts = MCP_PROMPTS.map((pr) => ({
      name: pr.name,
      description: pr.description,
    }));

    const build = resolveBuildInfo(c.env);
    return c.json({
      version: build.version,
      channel: build.channel,
      ...(build.commit ? { commit: build.commit } : {}),
      restV1BaseUrl: `${origin}/api/v1`,
      mcpEndpoint: `${origin}/mcp`,
      openapiUrl: `${origin}/api/v1/openapi.json`,
      oauthProtectedResourceUrl: `${origin}/.well-known/oauth-protected-resource`,
      oauthAuthServerUrl: `${origin}/.well-known/oauth-authorization-server`,
      toolCount: tools.length,
      resourceCount: resources.length,
      promptCount: prompts.length,
      staticTokenCount,
      activeStaticTokenCount,
      oauthClientCount,
      activeOauthClientCount,
      tools,
      resources,
      prompts,
    });
  });

  // 前端 ApiMcpView.vue 使用的 /api/tokens 路由（返回静态 + OAuth 全量，由前端 partitionTokens 分组）
  app.get('/api/tokens', ...requireAdminSession, async (c) => {
    const items = await listTokensByKind(c.env.DB);
    return c.json({ items });
  });
  app.post('/api/tokens', ...requireAdminSession, handleCreateStaticToken);
  app.delete('/api/tokens/:id', ...requireAdminSession, (c) => handleRevokeToken(c));

  // /api/api-mcp/tokens 与 /api/api-mcp/oauth-clients 专用分组管理接口
  app.get('/api/api-mcp/tokens', ...requireAdminSession, async (c) => {
    const kindParam = c.req.query('kind')?.trim();
    const items =
      kindParam === 'all'
        ? await listTokensByKind(c.env.DB)
        : await listTokensByKind(c.env.DB, 'static');
    return c.json({ items });
  });
  app.post('/api/api-mcp/tokens', ...requireAdminSession, handleCreateStaticToken);
  app.delete('/api/api-mcp/tokens/:id', ...requireAdminSession, (c) =>
    handleRevokeToken(c, 'static'),
  );

  app.get('/api/api-mcp/oauth-clients', ...requireAdminSession, async (c) => {
    const items = await listTokensByKind(c.env.DB, 'oauth');
    return c.json({ items });
  });
  app.delete('/api/api-mcp/oauth-clients/:id', ...requireAdminSession, (c) =>
    handleRevokeToken(c, 'oauth'),
  );
}
