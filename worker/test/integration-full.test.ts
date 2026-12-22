import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import worker, { app } from '../src/index';
import type { Env } from '../src/types/env';

let mf: Miniflare;
let env: Env;
beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
  env = {
    DB: await mf.getD1Database('DB'),
    ASSETS: { fetch: () => new Response('<html>SPA</html>') },
  } as unknown as Env;
});
afterAll(() => mf.dispose());

it('隔离静态资源、协议预检和未知 API 路由', async () => {
  expect(await (await app.request('/dashboard', {}, env)).text()).toContain('SPA');
  for (const path of ['/api/unknown', '/api/v1/unknown', '/oauth/unknown', '/.well-known/unknown']) {
    for (const method of ['GET', 'POST']) {
      const res = await app.request(path, { method }, env);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'not_found' });
    }
  }
  for (const path of ['/api/v1/me', '/mcp', '/api/mcp', '/oauth/token']) {
    const res = await app.request(path, { method: 'OPTIONS' }, env);
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  }
});

it('从面板登录、Tier 2 验密到双作用域 REST、MCP 和定时调度', async () => {
  const credentials = { username: 'admin', password: crypto.randomUUID() };
  let cookie = '';
  const send = (path: string, body?: unknown, method = 'POST') => app.request(path, {
    method, headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env);
  expect((await send('/api/setup', credentials)).status).toBe(201);
  const login = await send('/api/auth/login', credentials);
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  expect(cookie).toMatch(/^cfoci_session=.+/);
  for (const path of ['/api/auth/me', '/api/settings', '/api/overview', '/api/accounts', '/api/instances',
    '/api/cloudflare/status', '/api/tgbot/config', '/api/api-mcp/info', '/api/passkeys', '/api/auth/passkey/status']) {
    expect((await send(path, undefined, 'GET')).status, path).toBe(200);
  }
  const tokens = '/api/api-mcp/tokens';
  expect((await send(tokens, { name: 'pending' })).status).toBe(403);
  const verify = await send('/api/auth/verify-password', { password: credentials.password });
  expect(await verify.json()).toMatchObject({ verified_until: expect.any(Number), ttl_seconds: 300 });
  const patch = await send('/api/settings', { admin_action_delay_secs: 12 }, 'PATCH');
  expect(await patch.json()).toMatchObject({ settings: { admin_action_delay_secs: 12 } });
  expect((await app.request(tokens, { method: 'POST', headers: { Cookie: cookie } }, env)).status).toBe(403);
  for (const scope of ['read', 'full']) {
    const created = await send(tokens, { name: scope, scope });
    expect(created.status).toBe(201);
    const { token } = await created.json() as { token: string };
    const headers = { Authorization: 'Bearer ' + token };
    const get = (path: string) => app.request('/api/v1/' + path, { headers }, env);
    expect(await (await get('me')).json()).toMatchObject({ ok: true, data: { scope } });
    expect(await (await get('openapi.json')).json()).toMatchObject({ openapi: expect.stringMatching(/^3\.1/) });
    const instances = await get('instances');
    expect(instances.status).toBe(200);
    const etag = instances.headers.get('ETag')!;
    expect(etag).toMatch(/^W\//);
    expect((await app.request('/api/v1/instances', {
      headers: { ...headers, 'If-None-Match': etag },
    }, env)).status).toBe(304);
    const rpc = async (method: string, params = {}) => {
      const res = await app.request('/mcp', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }, env);
      expect(res.status).toBe(200);
      const json = await res.json() as { result: { tools: unknown[] }; error?: unknown };
      expect(json.error).toBeUndefined();
      return json.result;
    };
    expect(await rpc('initialize')).toHaveProperty('protocolVersion');
    expect((await rpc('tools/list')).tools).toHaveLength(24);
    expect(await rpc('tools/call', { name: 'cfoci_get_overview', arguments: {} })).toHaveProperty('content');

    for (const path of ['/api/auth/password', '/api/passkeys/register/options', tokens, '/api/backup/import']) {
      const res = await app.request(path, {
        method: 'POST', headers: { ...headers, Cookie: cookie, 'X-OCI-Tools': '1' },
      }, env);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'credential_modification_forbidden' });
    }
  }
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({ cron: '* * * * *', scheduledTime: Date.now() } as ScheduledController, env, {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  } as unknown as ExecutionContext);
  expect(pending).toHaveLength(1);
  await Promise.all(pending);
});
