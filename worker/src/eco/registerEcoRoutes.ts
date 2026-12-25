import type { Hono } from 'hono';
import {
  CREDENTIAL_MODIFICATION_FORBIDDEN_BODY,
  HEADER_TOKEN_SCOPE,
  authenticateApiToken,
  extractRawApiToken,
  isCredentialModificationPath,
} from '../apiv1/auth';
import { registerApiV1Routes } from '../apiv1/routes';
import { registerMcpRoutes } from '../mcp/routes';
import { registerOAuth21Routes } from '../oauth21/routes';
import { registerPasskeyRoutes } from '../passkey/routes';
import { registerApiMcpRoutes } from '../routes/apiMcp';
import type { EcoHooks } from './helpers';
import { extractClientIp, type EcoHonoEnv } from './sessionAuth';

export interface RegisterEcoRoutesOptions {
  hooks?: EcoHooks;
}

/**
 * 统一挂载 Wave W2-Eco 全部生态与安全协议路由：
 * 1. 全局凭据硬隔离中间件（拦截任何携带 API / OAuth 令牌访问密码、Passkey、Token、用户、私钥导出与系统恢复路径）
 * 2. WebAuthn Passkey (/api/auth/passkey/*, /api/passkeys*)
 * 3. API/MCP 控制台接口 (/api/api-mcp/*, /api/tokens*)
 * 4. REST API v1 + OpenAPI 3.1 (/api/v1/*)
 * 5. OAuth 2.1 Discovery / DCR / Authorize / Token / Revoke (/.well-known/*, /oauth/*)
 * 6. Streamable HTTP MCP (/mcp, /api/mcp)
 */
export function registerEcoRoutes(
  app: Hono<EcoHonoEnv>,
  options: RegisterEcoRoutesOptions = {},
): void {
  // 全局 API / OAuth Token 凭据硬隔离守卫（覆盖 /api/* 下所有敏感路径，即使 scope=full 也一律返回 403）
  app.use('/api/*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (isCredentialModificationPath(pathname)) {
      const rawToken = extractRawApiToken(c.req.raw);
      if (rawToken) {
        try {
          const p = await authenticateApiToken(
            c.env.DB,
            rawToken,
            extractClientIp(c.req.raw, c.env),
            undefined,
            { env: c.env },
          );
          c.header(HEADER_TOKEN_SCOPE, p.scope);
        } catch {
          // 即使令牌失效或为 refresh token，对凭据路径也直接硬拦截 403
        }
        return c.json(CREDENTIAL_MODIFICATION_FORBIDDEN_BODY, 403);
      }
    }
    await next();
  });

  registerPasskeyRoutes(app);
  registerApiMcpRoutes(app);
  registerApiV1Routes(app, options.hooks);
  registerOAuth21Routes(app);
  registerMcpRoutes(app, options.hooks);
}

export { type EcoHooks } from './helpers';
export { type EcoHonoEnv } from './sessionAuth';
