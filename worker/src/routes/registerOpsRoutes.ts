import { Hono } from 'hono';
import { matchedRoutes } from 'hono/route';
import {
  csrfGuard,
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
 * 统一装配 CFOCI v2 全量面板业务路由（/api/*），与 W2-Eco 路由完全隔离，无路径冲突。
 */
export function registerOpsRoutes(ops: Hono<OpsAppEnv>): void {

  ops.onError((err, c) => renderError(c, err));
  ops.use('/api/*', (c, next) => {
    // 未匹配具体业务路由时交给统一 JSON 404。
    if (!matchedRoutes(c).some(route => route.method !== 'ALL')) return next();
    return csrfGuard(c, next);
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
