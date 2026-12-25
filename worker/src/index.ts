import { Hono } from 'hono';
import { runScheduled } from './cron/scheduler';
import { registerEcoRoutes, type EcoHonoEnv } from './eco/registerEcoRoutes';
import { securityHeadersMiddleware } from './middleware';
import { registerOpsRoutes } from './routes/registerOpsRoutes';
import type { Env } from './types/env';

export { EventHub } from './durable/eventHub';

export const app = new Hono<EcoHonoEnv>();
app.use('/api/*', securityHeadersMiddleware);
app.use('/oauth/*', securityHeadersMiddleware);
// 令牌凭据隔离必须先于面板会话和 CSRF 判断，协议路由自行处理预检。
registerEcoRoutes(app);
registerOpsRoutes(app);

app.notFound((c) => {
  if (/^\/(?:api|mcp|\.well-known|oauth)(?:\/|$)/.test(c.req.path) || !c.env.ASSETS) {
    return c.json({ code: 'not_found', message: '未找到该接口' }, 404);
  }
  return c.env.ASSETS.fetch(c.req.raw);
});

export function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
  return runScheduled(controller, env, ctx);
}

export default { fetch: app.fetch, scheduled } satisfies ExportedHandler<Env>;
