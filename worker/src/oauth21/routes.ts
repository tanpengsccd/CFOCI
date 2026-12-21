import type { Hono } from 'hono';
import type { EcoHonoEnv } from '../eco/sessionAuth';
import {
  applyOAuthCorsHeaders,
  handleAuthServerMetadata,
  handleOAuthAuthorizeGet,
  handleOAuthAuthorizePost,
  handleOAuthRegister,
  handleOAuthRevoke,
  handleOAuthToken,
  handleProtectedResourceMetadata,
} from './server';

export function registerOAuth21Routes(app: Hono<EcoHonoEnv>): void {
  const optionsHandler = (c: Parameters<typeof applyOAuthCorsHeaders>[0]) => {
    applyOAuthCorsHeaders(c);
    return c.body(null, 204);
  };

  // RFC 9728 受保护资源元数据
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource/api/mcp',
  ]) {
    app.get(path, handleProtectedResourceMetadata);
    app.options(path, optionsHandler);
  }

  // RFC 8414 / OpenID 授权服务器元数据
  for (const path of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/mcp',
    '/.well-known/openid-configuration',
    '/.well-known/openid-configuration/mcp',
  ]) {
    app.get(path, handleAuthServerMetadata);
    app.options(path, optionsHandler);
  }

  // RFC 7591 动态客户端注册
  app.post('/oauth/register', handleOAuthRegister);
  app.options('/oauth/register', optionsHandler);

  // OAuth 2.1 授权确认页与批准提交
  app.get('/oauth/authorize', handleOAuthAuthorizeGet);
  app.post('/oauth/authorize', handleOAuthAuthorizePost);

  // OAuth 2.1 令牌签发与刷新轮换
  app.post('/oauth/token', handleOAuthToken);
  app.options('/oauth/token', optionsHandler);

  // RFC 7009 令牌吊销
  app.post('/oauth/revoke', handleOAuthRevoke);
  app.options('/oauth/revoke', optionsHandler);
}
