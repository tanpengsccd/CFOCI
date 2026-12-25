import { Hono } from 'hono';
import { matchedRoutes } from 'hono/route';
import {
  csrfGuard,
  jsonError,
  loadSession,
  renderError,
  securityHeadersMiddleware,
  type OpsAppEnv,
} from '../middleware';
import { registerAccountRoutes } from './accounts';
import { registerAuthRoutes } from './auth';
import { registerAutomationAndHuntRoutes } from './automation';
import { registerBackupRoutes } from './backup';
import { registerCloudflareRoutes } from './cloudflare';
import { registerInstanceAndJobRoutes } from './instances';
import { registerNetworkRoutes } from './network';
import { registerNlbRoutes } from './nlb';
import { registerNotificationRoutes } from './notifications';
import { registerRescueRoutes } from './rescue';
import { registerSettingsAndOverviewRoutes } from './settings';
import { registerStorageTrafficBillingRoutes } from './storage';
import { registerTgBotRoutes } from './tgbot';
import { registerWorkspaceRoutes } from './workspace';
import { registerUserRoutes } from './users';

/**
 * 允许未登录、半登录或普通只读用户（viewer）执行自身认证/账户操作的非安全方法路径白名单。
 * 除下列路径外，全站所有 `/api/*` 面板写操作（POST/PUT/PATCH/DELETE）统一施加管理员角色硬兜底门禁。
 */
const OPS_SELF_OR_PUBLIC_MUTATION_PATHS = new Set<string>([
  '/api/setup',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/totp/verify',
  '/api/auth/password',
  '/api/auth/totp/setup',
  '/api/auth/totp/enable',
  '/api/auth/totp/disable',
  '/api/auth/sessions/revoke-all',
  '/api/auth/passkey/login/options',
  '/api/auth/passkey/login/verify',
  '/api/tgbot/webhook',
]);

/**
 * 统一装配 CFOCI v2 全量面板业务路由（/api/*），与 W2-Eco 路由完全隔离，无路径冲突。
 */
export function registerOpsRoutes(ops: Hono<OpsAppEnv>): void {

  ops.onError((err, c) => renderError(c, err));
  ops.use('/api/*', async (c, next) => {
    // 未匹配具体业务路由时交给统一 JSON 404。
    if (!matchedRoutes(c).some(route => route.method !== 'ALL')) return next();
    return csrfGuard(c, next);
  });
  ops.use('/api/*', async (c, next) => {
    if (!matchedRoutes(c).some(route => route.method !== 'ALL')) return next();
    const method = c.req.method.toUpperCase();
    const pathname = new URL(c.req.url).pathname;
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS' &&
      !pathname.startsWith('/api/v1/') &&
      pathname !== '/api/mcp' &&
      !OPS_SELF_OR_PUBLIC_MUTATION_PATHS.has(pathname)
    ) {
      const loaded = await loadSession(c);
      if (loaded && (loaded.user.role !== 'admin' || loaded.user.disabled !== 0)) {
        return jsonError(c, 403, 'admin_required', '需要活跃管理员权限');
      }
    }
    return next();
  });

  registerAuthRoutes(ops);
  registerUserRoutes(ops);
  registerSettingsAndOverviewRoutes(ops);
  registerAccountRoutes(ops);
  registerWorkspaceRoutes(ops);
  registerInstanceAndJobRoutes(ops);
  registerNetworkRoutes(ops);
  registerStorageTrafficBillingRoutes(ops);
  registerCloudflareRoutes(ops);
  registerAutomationAndHuntRoutes(ops);
  registerNlbRoutes(ops);
  registerRescueRoutes(ops);
  registerNotificationRoutes(ops);
  registerTgBotRoutes(ops);
  registerBackupRoutes(ops);
}

/**
 * 创建仅包含 Ops 全量路由的独立 Hono 应用（供单元与集成测试直接挂载）。
 */
export function createOpsApp(): Hono<OpsAppEnv> {
  const app = new Hono<OpsAppEnv>();
  app.use('/api/*', securityHeadersMiddleware);
  registerOpsRoutes(app);
  return app;
}
