import type { Context, Hono } from 'hono';
import type { EcoHooks } from '../eco/helpers';
import { extractClientIp, type EcoHonoEnv } from '../eco/sessionAuth';
import {
  CREDENTIAL_MODIFICATION_FORBIDDEN_BODY,
  HEADER_TOKEN_SCOPE,
  authenticateApiToken,
  extractRawApiToken,
  isCredentialModificationPath,
  type TokenPrincipal,
} from './auth';
import { ApiV1Handlers, applyV1CorsHeaders, authenticateV1 } from './handlers';

export function registerApiV1Routes(app: Hono<EcoHonoEnv>, hooks?: EcoHooks): void {
  const h = new ApiV1Handlers(hooks);

  // 预检 CORS + 凭据硬隔离中间件（覆盖整个 /api/v1/*）
  app.use('/api/v1/*', async (c, next) => {
    applyV1CorsHeaders(c);
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    const pathname = new URL(c.req.url).pathname;
    if (isCredentialModificationPath(pathname)) {
      const raw = extractRawApiToken(c.req.raw);
      if (raw) {
        try {
          const p = await authenticateApiToken(c.env.DB, raw, extractClientIp(c.req.raw, c.env), undefined, {
            env: c.env,
          });
          c.header(HEADER_TOKEN_SCOPE, p.scope);
        } catch {
          // 即使令牌失效也绝不放行凭据修改路径
        }
      }
      return c.json(CREDENTIAL_MODIFICATION_FORBIDDEN_BODY, 403);
    }
    await next();
  });

  const read =
    (fn: (c: Context<EcoHonoEnv>, p: TokenPrincipal) => Promise<Response>) =>
    async (c: Context<EcoHonoEnv>) => {
      const authRes = await authenticateV1(c, false);
      if (!authRes.ok) return authRes.response;
      return fn(c, authRes.principal);
    };

  const full =
    (fn: (c: Context<EcoHonoEnv>, p: TokenPrincipal) => Promise<Response>) =>
    async (c: Context<EcoHonoEnv>) => {
      const authRes = await authenticateV1(c, true);
      if (!authRes.ok) return authRes.response;
      return fn(c, authRes.principal);
    };

  // 公开：OpenAPI 3.1 实时规范
  app.get('/api/v1/openapi.json', (c) => h.handleOpenApi(c));

  // 元信息与总览
  app.get('/api/v1/me', read((c, p) => h.handleMe(c, p)));
  app.get('/api/v1/overview', read((c, p) => h.handleOverview(c, p)));

  // 账号与权限
  app.get('/api/v1/accounts', read((c, p) => h.handleListAccounts(c, p)));
  app.get('/api/v1/accounts/:id', read((c, p) => h.handleGetAccount(c, p)));
  app.post('/api/v1/accounts/:id/check', full((c, p) => h.handleCheckAccount(c, p)));
  app.get('/api/v1/accounts/:id/permissions', read((c, p) => h.handleGetAccountPermissions(c, p)));
  app.get('/api/v1/accounts/:id/quota', read((c, p) => h.handleGetAccountQuota(c, p)));

  // 实例生命周期（注意 /sync 静态路由在 /:id 动态路由之前注册）
  app.get('/api/v1/instances', read((c, p) => h.handleListInstances(c, p)));
  app.post('/api/v1/instances/sync', full((c, p) => h.handleSyncInstances(c, p)));
  app.get('/api/v1/instances/:id', read((c, p) => h.handleGetInstance(c, p)));
  app.post('/api/v1/instances/:id/action', full((c, p) => h.handleInstanceAction(c, p)));
  app.post('/api/v1/instances/:id/change-ip', full((c, p) => h.handleChangeInstanceIp(c, p)));
  app.post('/api/v1/instances/:id/nlb-500m', full((c, p) => h.handleNlb500m(c, p)));
  app.delete('/api/v1/instances/:id', full((c, p) => h.handleTerminateInstance(c, p)));
  app.get('/api/v1/instances/:id/traffic', read((c, p) => h.handleInstanceTraffic(c, p)));

  // 网络与 Cloudflare
  app.get('/api/v1/network/vcns', read((c, p) => h.handleListVcns(c, p)));
  app.get('/api/v1/network/public-ips', read((c, p) => h.handleListPublicIps(c, p)));
  app.get('/api/v1/network/security-lists', read((c, p) => h.handleListSecurityLists(c, p)));
  app.put('/api/v1/network/security-lists/:id', full((c, p) => h.handleUpdateSecurityList(c, p)));
  app.get('/api/v1/cloudflare/token-check', read((c, p) => h.handleCfTokenCheck(c, p)));
  app.post('/api/v1/cloudflare/dns/sync', full((c, p) => h.handleCfDnsSync(c, p)));

  // 自动化任务与后台作业
  app.get('/api/v1/hunt', read((c, p) => h.handleListHunt(c, p)));
  app.get('/api/v1/hunt/:id', read((c, p) => h.handleGetHunt(c, p)));
  app.post('/api/v1/hunt', full((c, p) => h.handleCreateHunt(c, p)));
  app.post('/api/v1/hunt/:id/clone', full((c, p) => h.handleCloneHunt(c, p)));
  app.post('/api/v1/hunt/:id/:action', full((c, p) => h.handleToggleHunt(c, p)));
  app.get('/api/v1/ip-tasks', read((c, p) => h.handleListIpTasks(c, p)));
  app.post('/api/v1/ip-tasks', full((c, p) => h.handleCreateIpTask(c, p)));
  app.post('/api/v1/ip-tasks/:id/:action', full((c, p) => h.handleToggleIpTask(c, p)));
  app.get('/api/v1/capacity', read((c, p) => h.handleListCapacity(c, p)));
  app.post('/api/v1/capacity', full((c, p) => h.handleCreateCapacity(c, p)));
  app.get('/api/v1/jobs', read((c, p) => h.handleListJobs(c, p)));

  // 账单、审计与通知测试
  app.get('/api/v1/billing', read((c, p) => h.handleBilling(c, p)));
  app.get('/api/v1/audit-logs', read((c, p) => h.handleAuditLogs(c, p)));
  app.post('/api/v1/notifications/test', full((c, p) => h.handleTestNotification(c, p)));
}
