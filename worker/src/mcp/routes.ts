import type { Context, Hono } from 'hono';
import {
  HEADER_TOKEN_SCOPE,
  TokenAuthError,
  authenticateApiToken,
  extractRawApiToken,
} from '../apiv1/auth';
import type { EcoHooks } from '../eco/helpers';
import {
  deriveCanonicalOrigin,
  ensureRequestId,
  extractClientIp,
  type EcoHonoEnv,
} from '../eco/sessionAuth';
import { buildWwwAuthenticateHeader } from '../oauth21/server';
import {
  RPC_PARSE_ERROR,
  dispatchMcpRpc,
  type RpcRequest,
  type RpcResponse,
} from './handlers';

function applyMcpCors(c: Context<EcoHonoEnv>): void {
  ensureRequestId(c);
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  const reqHdr =
    c.req.header('access-control-request-headers') ||
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, X-API-Key';
  c.header('Access-Control-Allow-Headers', reqHdr);
  c.header(
    'Access-Control-Expose-Headers',
    `WWW-Authenticate, Mcp-Session-Id, ${HEADER_TOKEN_SCOPE}, X-Request-Id`,
  );
  c.header('Access-Control-Max-Age', '86400');
}

export function registerMcpRoutes(app: Hono<EcoHonoEnv>, hooks?: EcoHooks): void {
  for (const path of ['/mcp', '/api/mcp']) {
    app.options(path, (c) => {
      applyMcpCors(c);
      return c.body(null, 204);
    });

    app.get(path, (c) => {
      applyMcpCors(c);
      c.header('Allow', 'POST, OPTIONS');
      return c.text('Method Not Allowed: stateless Streamable HTTP MCP requires POST\n', 405);
    });

    app.post(path, async (c) => {
      applyMcpCors(c);

      const rawToken = extractRawApiToken(c.req.raw);
      if (!rawToken) {
        c.header('WWW-Authenticate', buildWwwAuthenticateHeader(c.req.raw, '', '', c.env));
        return c.json(
          {
            ok: false,
            code: 'unauthorized',
            error: '缺少访问令牌，请通过 OAuth 2.1 授权或提供静态 API Token',
          },
          401,
        );
      }

      const clientIp = extractClientIp(c.req.raw, c.env);
      const origin = deriveCanonicalOrigin(c.req.raw, c.env);
      let principal;
      try {
        principal = await authenticateApiToken(c.env.DB, rawToken, clientIp, undefined, {
          env: c.env,
          expectedResources: [origin, `${origin}/mcp`, `${origin}/api/mcp`],
        });
      } catch (err) {
        const errCode =
          err instanceof TokenAuthError && err.code === 'invalid_token_type'
            ? 'invalid_token_type'
            : 'invalid_token';
        const errDesc =
          err instanceof TokenAuthError
            ? err.message
            : '访问令牌无效、已过期或已吊销';
        const headerDesc =
          errCode === 'invalid_token_type'
            ? 'Refresh token cannot be used as a Bearer access token'
            : 'Access token is invalid, expired, or revoked';
        c.header(
          'WWW-Authenticate',
          buildWwwAuthenticateHeader(c.req.raw, errCode, headerDesc, c.env),
        );
        return c.json({ ok: false, code: errCode, error: errDesc }, 401);
      }

      c.header(HEADER_TOKEN_SCOPE, principal.scope);

      const rawBody = (await c.req.text()).trim();
      if (!rawBody) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: RPC_PARSE_ERROR, message: '请求体为空' },
          },
          400,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: RPC_PARSE_ERROR, message: 'JSON-RPC 解析失败' },
          },
          400,
        );
      }

      const execCtx = { env: c.env, principal, clientIp, hooks };

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          return c.json(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: RPC_PARSE_ERROR, message: 'JSON-RPC 批量请求格式无效' },
            },
            400,
          );
        }
        const results: RpcResponse[] = [];
        for (const item of parsed) {
          const resp = await dispatchMcpRpc(execCtx, item as RpcRequest);
          if (resp !== null) {
            results.push(resp);
          }
        }
        if (results.length === 0) {
          return c.body(null, 202);
        }
        return c.json(results, 200);
      }

      const resp = await dispatchMcpRpc(execCtx, parsed as RpcRequest);
      if (resp === null) {
        return c.body(null, 202);
      }
      return c.json(resp, 200);
    });
  }
}
