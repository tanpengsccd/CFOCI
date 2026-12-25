import { generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { Miniflare } from 'miniflare';
import { CryptoBox } from '../src/crypto/cryptobox';
import { hashPassword } from '../src/crypto/password';
import { newId, randomBase64Url, sha256Base64Url } from '../src/crypto/tokens';
import { generateTotpCode, generateTotpSecret } from '../src/crypto/totp';
import { ensureSchema, nowUnixSec } from '../src/db';
import { registerEcoRoutes, type EcoHonoEnv, type EcoHooks } from '../src/eco/registerEcoRoutes';
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  SESSION_COOKIE_NAME,
  createSession,
} from '../src/eco/sessionAuth';
import { OAUTH_CSRF_COOKIE_NAME } from '../src/oauth21/server';
import { accountKeyAad } from '../src/services/accountsvc';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { OciClient } from '../src/oci';
import type { Env } from '../src/types/env';

function extractCookieValue(setCookieHeader: string | null, name: string): string {
  if (!setCookieHeader) return '';
  const match = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return match ? match[1]! : '';
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`);
  const match = html.match(re);
  return match ? match[1]! : '';
}

describe('W2-Eco: OAuth 2.1 (PKCE S256) + Streamable HTTP /mcp (24 Tools / 5 Resources / 3 Prompts) + mcp-stdio-bridge E2E', () => {
  let mf: Miniflare;
  let db: D1Database;
  let app: Hono<EcoHonoEnv>;
  let env: Env;
  let sessionCookie: string;
  const adminPassword = 'OAuthMcpPassword!2026';
  const totpSecret = generateTotpSecret();
  const accountId = 'acc_mcp_01';
  const instanceId = 'ocid1.instance.oc1.ap-tokyo-1.mcpdemo1';

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
    await ensureSchema(db);

    env = {
      DB: db,
      EVENT_HUB: {} as DurableObjectNamespace,
      ENCRYPTION_SECRET: 'test-master-secret-key-for-oauth-mcp',
      APP_VERSION: '2.0.0-test',
    };

    const fakeOci = {
      tenancyOcid: 'ocid1.tenancy.oc1..mcp1',
      userOcid: 'ocid1.user.oc1..mcp1',
      defaultRegion: 'ap-tokyo-1',
      resolveRegion: (r?: string) => r || 'ap-tokyo-1',
      async listPages() {
        return [{ id: 'ocid1.vcn.demo', displayName: 'vcn-mcp' }];
      },
      async request() {
        return { data: {}, status: 200, opcRequestId: 'opc', opcWorkRequestId: '', nextPage: '', etag: '' };
      },
    } as unknown as OciClient;

    const hooks: EcoHooks = {
      ociForAccount: async () => fakeOci,
      checkAccount: async () => ({ ok: true }),
      quotaForAccount: async (_e, acc) => ({ accountId: acc.id, items: [] }),
      syncInstances: async () => ({ accounts: 1, instances: 1 }),
      instanceAction: async (_e, _acc, inst, action) => ({ id: inst.id, action, lifecycleState: 'STARTING' }),
      changeInstanceIp: async () => ({ oldIp: '198.51.100.1', newIp: '198.51.100.2' }),
      toggleNlb500m: async (_e, _acc, _inst, enable) => ({ enabled: enable }),
      terminateInstance: async () => {},
      trafficForInstance: async (_e, _acc, inst) => ({ instanceId: inst.id, outBytes: 2048, inBytes: 1024 }),
      billingSummary: async (_e, accs) => accs.map((a) => ({ accountId: a.id, totalAmount: 0 })),
      checkCloudflareToken: async () => ({ configured: true, valid: true }),
      syncCloudflareDns: async (_e, req) => ({ action: 'updated', record: { name: req.recordName, content: req.ip } }),
      sendTestNotification: async () => {},
    };

    app = new Hono<EcoHonoEnv>();
    registerEcoRoutes(app, { hooks });

    const now = nowUnixSec();
    const adminId = newId();
    const pwHash = await hashPassword(adminPassword);
    await db
      .prepare(
        `INSERT INTO users (id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled, created_at, updated_at)
         VALUES (?, 'admin', ?, ?, 1, 0, 'admin', 0, ?, ?)`,
      )
      .bind(adminId, pwHash, totpSecret, now, now)
      .run();

    const sess = await createSession(db, { userId: adminId, totpVerified: true });
    sessionCookie = `${SESSION_COOKIE_NAME}=${sess.rawToken}`;

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const box = await CryptoBox.resolve(env, db);
    const sealedKey = await box.encrypt(String(privateKey), accountKeyAad(accountId));
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname.endsWith('/privateIps') && method === 'GET') {
          return Response.json([{ id: 'ocid1.privateip.mcp1', isPrimary: true, ipAddress: '10.0.0.50' }]);
        }
        if (url.pathname.endsWith('/publicIps/actions/getByPrivateIpId')) {
          return Response.json({ id: 'ocid1.publicip.mcp1', ipAddress: '198.51.100.50', lifetime: 'EPHEMERAL' });
        }
        if (url.pathname.includes('/publicIps/') && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/publicIps') && method === 'POST') {
          return Response.json({ id: 'ocid1.publicip.mcp2', ipAddress: '198.51.100.51', lifetime: 'EPHEMERAL' });
        }
        return Response.json({});
      },
    });

    await db
      .prepare(
        `INSERT INTO accounts (id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint, key_ciphertext, default_region, enabled, status, subscribed_regions, created_at, updated_at)
         VALUES (?, 'MCP Tokyo', 'NRT', 1, 'ocid1.tenancy.oc1..mcp1', 'ocid1.user.oc1..mcp1', 'aa:bb', ?, 'ap-tokyo-1', 1, 'ok', 'ap-tokyo-1', ?, ?)`,
      )
      .bind(accountId, sealedKey, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO instances (id, account_id, region, display_name, shape, ocpus, memory_gb, lifecycle_state, public_ip, private_ip, vnic_id, time_created, synced_at)
         VALUES (?, ?, 'ap-tokyo-1', 'mcp-node-1', 'VM.Standard.A1.Flex', 4, 24, 'RUNNING', '198.51.100.50', '10.0.0.50', 'ocid1.vnic.mcp1', ?, ?)`,
      )
      .bind(instanceId, accountId, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO notification_channels (id, kind, name, config, events, enabled, created_at, updated_at)
         VALUES ('ch_mcp_1', 'webhook', 'MCP Hook', '{"url":"https://hooks.example.com/mcp"}', '["test"]', 1, ?, ?)`,
      )
      .bind(now, now)
      .run();
  });

  afterAll(async () => {
    resetOpsRuntimeOverrides();
    await mf.dispose();
  });

  it('completes OAuth 2.1 Discovery, DCR, PKCE S256 Authorize (with TOTP), Token, Replay Block, Refresh Rotation & Revoke', async () => {
    const origin = 'https://oci.example.com';

    // 1. Discovery endpoints (RFC 9728 / RFC 8414 / OpenID)
    for (const p of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const res = await app.request(`${origin}${p}`, { method: 'GET' }, env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { resource: string; authorization_servers: string[] };
      expect(body.resource).toBe(`${origin}/mcp`);
      expect(body.authorization_servers).toEqual([origin]);
    }

    for (const p of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/openid-configuration',
    ]) {
      const res = await app.request(`${origin}${p}`, { method: 'GET' }, env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        issuer: string;
        code_challenge_methods_supported: string[];
      };
      expect(body.issuer).toBe(origin);
      expect(body.code_challenge_methods_supported).toEqual(['S256']);
    }

    // 2. Stateless Dynamic Client Registration (RFC 7591)
    const dcrRes = await app.request(
      `${origin}/oauth/register`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude Web MCP',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          token_endpoint_auth_method: 'none',
        }),
      },
      env,
    );
    expect(dcrRes.status).toBe(201);
    const dcr = (await dcrRes.json()) as { client_id: string };
    expect(dcr.client_id.startsWith('cfoci_cid.')).toBe(true);

    // 3. PKCE S256 Authorize GET (reject non-S256 first)
    const verifier = randomBase64Url(48);
    const challenge = await sha256Base64Url(verifier);
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';

    const badMethodRes = await app.request(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=plain`,
      { method: 'GET' },
      env,
    );
    expect(badMethodRes.status).toBe(400);

    const authzGet = await app.request(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=mcp:full&state=st123&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { method: 'GET' },
      env,
    );
    expect(authzGet.status).toBe(200);
    const csrfCookie = extractCookieValue(authzGet.headers.get('set-cookie'), OAUTH_CSRF_COOKIE_NAME);
    const html = await authzGet.text();
    const csrfToken = extractHiddenInput(html, 'csrf_token');
    expect(csrfCookie).toBe(csrfToken);

    // 4. POST /oauth/authorize with password + valid TOTP
    const totpCode = await generateTotpCode(totpSecret);
    const form = new URLSearchParams({
      csrf_token: csrfToken,
      response_type: 'code',
      client_id: dcr.client_id,
      redirect_uri: redirectUri,
      scope: 'mcp:full',
      granted_scope: 'mcp:full',
      state: 'st123',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      username: 'admin',
      password: adminPassword,
      totp_code: totpCode,
      decision: 'approve',
    });
    const authzPost = await app.request(
      `${origin}/oauth/authorize`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${OAUTH_CSRF_COOKIE_NAME}=${csrfCookie}`,
        },
        body: form.toString(),
      },
      env,
    );
    expect(authzPost.status).toBe(302);
    const location = new URL(authzPost.headers.get('location')!);
    const authCode = location.searchParams.get('code')!;
    expect(authCode.startsWith('cfoci_code.')).toBe(true);
    expect(location.searchParams.get('state')).toBe('st123');

    // 5. Exchange authorization_code with WRONG code_verifier -> must fail AND consume code (anti-replay)
    // First test valid exchange on a fresh code, and verify replay fails:
    const tokenRes = await app.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          redirect_uri: redirectUri,
          client_id: dcr.client_id,
          code_verifier: verifier,
        }).toString(),
      },
      env,
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      scope: string;
    };
    expect(tokens.access_token.startsWith('cfoci_oat.')).toBe(true);
    expect(tokens.refresh_token.startsWith('cfoci_ort.')).toBe(true);
    expect(tokens.scope).toBe('mcp:full');

    // Replaying the same authorization code must be strictly rejected
    const replayCodeRes = await app.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          redirect_uri: redirectUri,
          client_id: dcr.client_id,
          code_verifier: verifier,
        }).toString(),
      },
      env,
    );
    expect(replayCodeRes.status).toBe(400);
    expect(((await replayCodeRes.json()) as { error: string }).error).toBe('invalid_grant');

    // 6. Refresh token MUST be rejected as Bearer on /mcp and /api/v1/me
    const rtAsBearer = await app.request(
      `${origin}/mcp`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens.refresh_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      },
      env,
    );
    expect(rtAsBearer.status).toBe(401);
    expect(((await rtAsBearer.json()) as { code: string }).code).toBe('invalid_token_type');

    // 7. Refresh token rotation (downgrade to mcp:read and verify old refresh token is revoked)
    const refreshRes = await app.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: dcr.client_id,
          scope: 'mcp:read',
        }).toString(),
      },
      env,
    );
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(rotated.scope).toBe('mcp:read');
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    // Reusing old refresh token fails
    const oldRefreshReuse = await app.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: dcr.client_id,
        }).toString(),
      },
      env,
    );
    expect(oldRefreshReuse.status).toBe(400);

    // Escalating read -> full via refresh token must fail
    const escalateRes = await app.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: rotated.refresh_token,
          client_id: dcr.client_id,
          scope: 'mcp:full',
        }).toString(),
      },
      env,
    );
    expect(escalateRes.status).toBe(400);
    expect(((await escalateRes.json()) as { error: string }).error).toBe('invalid_scope');

    // List OAuth clients via console route /api/api-mcp/oauth-clients
    const oauthListRes = await app.request(
      `${origin}/api/api-mcp/oauth-clients`,
      { method: 'GET', headers: { Cookie: sessionCookie } },
      env,
    );
    expect(oauthListRes.status).toBe(200);
    const oauthListBody = (await oauthListRes.json()) as {
      items: Array<{ id: string; active: boolean }>;
    };
    expect(oauthListBody.items.length).toBeGreaterThanOrEqual(2);
    const activeOauthItem = oauthListBody.items.find((i) => i.active);
    expect(activeOauthItem).toBeDefined();

    // 8. RFC 7009 Revoke rotated access token -> subsequent /mcp call returns 401
    const revokeRes = await app.request(
      `${origin}/oauth/revoke`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rotated.access_token }).toString(),
      },
      env,
    );
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await app.request(
      `${origin}/mcp`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rotated.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      },
      env,
    );
    expect(afterRevoke.status).toBe(401);

    // 9. Console Tier 2 DELETE /api/api-mcp/oauth-clients/:id
    const consoleRevoke = await app.request(
      `${origin}/api/api-mcp/oauth-clients/${activeOauthItem!.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_password: adminPassword }),
      },
      env,
    );
    expect(consoleRevoke.status).toBe(200);

    // 10. PKCE S256 mismatch rejects exchange
    const badVerifier = randomBase64Url(48);
    const wrongAuthzGet = await app.request(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=mcp:read&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { method: 'GET' },
      env,
    );
    const csrfCookie2 = extractCookieValue(wrongAuthzGet.headers.get('set-cookie'), OAUTH_CSRF_COOKIE_NAME);
    const csrfTok2 = extractHiddenInput(await wrongAuthzGet.text(), 'csrf_token');
    const totpCode2 = await generateTotpCode(totpSecret, Date.now() + 30_000);
    const wrongAuthzPost = await app.request(
      `${origin}/oauth/authorize`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${OAUTH_CSRF_COOKIE_NAME}=${csrfCookie2}`,
        },
        body: new URLSearchParams({
          csrf_token: csrfTok2,
          response_type: 'code',
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          scope: 'mcp:read',
          granted_scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          username: 'admin',
          password: adminPassword,
          totp_code: totpCode2,
          decision: 'approve',
        }).toString(),
      },
      env,
    );
    expect(wrongAuthzPost.status).toBe(302);
    const badCode = new URL(wrongAuthzPost.headers.get('location')!).searchParams.get('code')!;
    const pkceMismatch = await app.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: badCode,
          redirect_uri: redirectUri,
          client_id: dcr.client_id,
          code_verifier: badVerifier,
        }).toString(),
      },
      env,
    );
    expect(pkceMismatch.status).toBe(400);
    expect(((await pkceMismatch.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('exercises Streamable HTTP /mcp 401 WWW-Authenticate, all 24 tools, 5 resources, 3 prompts, audit logs & mcp-stdio-bridge.mjs E2E', async () => {
    const origin = 'https://oci.example.com';

    // Unauthenticated -> 401 + WWW-Authenticate with resource_metadata
    const unauthRes = await app.request(
      `${origin}/mcp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      },
      env,
    );
    expect(unauthRes.status).toBe(401);
    const wwwAuth = unauthRes.headers.get('www-authenticate') ?? '';
    expect(wwwAuth).toContain('Bearer');
    expect(wwwAuth).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource"`);

    // Issue read + full static tokens for MCP test
    const issue = async (name: string, scope: 'read' | 'full') => {
      const r = await app.request(
        `${origin}/api/api-mcp/tokens`,
        {
          method: 'POST',
          headers: {
            Cookie: sessionCookie,
            [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name, scope, admin_password: adminPassword }),
        },
        env,
      );
      return ((await r.json()) as { token: string }).token;
    };
    const readTok = await issue('MCP Read', 'read');
    const fullTok = await issue('MCP Full', 'full');

    const callRpc = async (token: string, body: unknown) => {
      const res = await app.request(
        `${origin}/mcp`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, json: res.status === 202 ? null : await res.json() };
    };

    // Notification without id -> 202 Accepted
    const notifRes = await callRpc(fullTok, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifRes.status).toBe(202);

    // Initialize + Ping
    const initRes = await callRpc(fullTok, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    expect(initRes.status).toBe(200);
    expect((initRes.json as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-06-18');

    // Verify 24 tools, 5 resources, 3 prompts
    const toolsRes = await callRpc(fullTok, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (toolsRes.json as { result: { tools: Array<{ name: string; scope: string }> } }).result.tools;
    expect(tools).toHaveLength(24);
    expect(tools.filter((t) => t.scope === 'mcp:read')).toHaveLength(12);
    expect(tools.filter((t) => t.scope === 'mcp:full')).toHaveLength(12);

    const resourcesRes = await callRpc(fullTok, { jsonrpc: '2.0', id: 3, method: 'resources/list' });
    expect((resourcesRes.json as { result: { resources: unknown[] } }).result.resources).toHaveLength(5);

    const templatesRes = await callRpc(fullTok, { jsonrpc: '2.0', id: 4, method: 'resources/templates/list' });
    expect((templatesRes.json as { result: { resourceTemplates: Array<{ uriTemplate: string }> } }).result.resourceTemplates[0]!.uriTemplate).toBe('cfoci://instances/{id}');

    const promptsRes = await callRpc(fullTok, { jsonrpc: '2.0', id: 5, method: 'prompts/list' });
    expect((promptsRes.json as { result: { prompts: unknown[] } }).result.prompts).toHaveLength(3);

    // Read all 5 resources
    for (const uri of [
      'cfoci://overview',
      'cfoci://accounts',
      'cfoci://instances',
      'cfoci://audit-logs',
      `cfoci://instances/${instanceId}`,
    ]) {
      const r = await callRpc(readTok, { jsonrpc: '2.0', id: uri, method: 'resources/read', params: { uri } });
      expect((r.json as { result?: { contents: unknown[] } }).result?.contents).toHaveLength(1);
    }

    // Get all 3 prompts
    for (const [name, args] of [
      ['oci-fleet-health-audit', {}],
      ['oci-free-tier-quota-review', { account_id: accountId }],
      ['oci-network-exposure-audit', { account_id: accountId, region: 'ap-tokyo-1' }],
    ] as const) {
      const r = await callRpc(readTok, { jsonrpc: '2.0', id: name, method: 'prompts/get', params: { name, arguments: args } });
      expect((r.json as { result?: { messages: unknown[] } }).result?.messages).toHaveLength(1);
    }

    // Read token denied on write tool
    const denyTool = await callRpc(readTok, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'cfoci_sync_instances', arguments: {} },
    });
    expect((denyTool.json as { error: { code: number } }).error.code).toBe(-32003);

    // Execute all 12 read tools
    const readToolCalls: Array<[string, Record<string, unknown>]> = [
      ['cfoci_get_overview', {}],
      ['cfoci_list_accounts', {}],
      ['cfoci_check_account_permissions', { account_id: accountId }],
      ['cfoci_list_instances', { region: 'ap-tokyo-1' }],
      ['cfoci_get_instance', { instance_id: instanceId }],
      ['cfoci_get_instance_traffic', { instance_id: instanceId }],
      ['cfoci_get_billing_summary', {}],
      ['cfoci_get_quota', { account_id: accountId }],
      ['cfoci_list_network_resources', { account_id: accountId, kind: 'vcns' }],
      ['cfoci_list_automation_tasks', { kind: 'all' }],
      ['cfoci_list_jobs', { limit: 10 }],
      ['cfoci_list_audit_logs', { limit: 10 }],
    ];
    for (const [toolName, args] of readToolCalls) {
      const r = await callRpc(readTok, {
        jsonrpc: '2.0',
        id: toolName,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      });
      expect((r.json as { error?: unknown }).error, toolName).toBeUndefined();
    }

    // Execute all 12 write tools
    let huntId = '';
    for (const seconds of [30, 59, 60]) {
      const huntRes = await callRpc(fullTok, {
        jsonrpc: '2.0',
        id: 'w-hunt',
        method: 'tools/call',
        params: {
          name: 'cfoci_create_hunt_task',
          arguments: { interval_seconds: seconds, account_id: accountId, shape: 'VM.Standard.A1.Flex', image_id: 'image-demo', target_count: 3 },
        },
      });
      huntId = (huntRes.json as { result: { structuredContent: { task: { id: string } } } }).result.structuredContent.task.id;
      expect(await db.prepare('SELECT interval_seconds FROM hunt_tasks WHERE id = ?')
        .bind(huntId).first('interval_seconds')).toBe(60);
      expect(huntRes.json).toMatchObject({ result: { structuredContent: { task: {
        targetCount: 3, target_count: 3, succeededCount: 0, createdInstanceIds: [],
      } } } });
    }

    let ipTaskId = '';
    for (const seconds of [30, 59, 60]) {
      const ipTaskRes = await callRpc(fullTok, {
        jsonrpc: '2.0',
        id: 'w-ip',
        method: 'tools/call',
        params: {
          name: 'cfoci_create_ip_rotate_task',
          arguments: { interval_sec: seconds, account_id: accountId, instance_id: instanceId, spec: { ipVersion: 'ipv4', cidrList: [] } },
        },
      });
      ipTaskId = (ipTaskRes.json as { result: { structuredContent: { task: { id: string } } } }).result.structuredContent.task.id;
      expect(await db.prepare('SELECT interval_sec FROM automation_tasks WHERE id = ?')
        .bind(ipTaskId).first('interval_sec')).toBe(60);
    }

    // Terminate without confirm: true must fail
    const termDenied = await callRpc(fullTok, {
      jsonrpc: '2.0',
      id: 'w-term-no',
      method: 'tools/call',
      params: { name: 'cfoci_terminate_instance', arguments: { instance_id: instanceId, confirm: false } },
    });
    expect((termDenied.json as { error: { code: number } }).error.code).toBe(-32602);

    const writeToolCalls: Array<[string, Record<string, unknown>]> = [
      ['cfoci_sync_instances', { account_id: accountId }],
      ['cfoci_instance_power_action', { instance_id: instanceId, action: 'SOFTRESET' }],
      ['cfoci_change_instance_ip', { instance_id: instanceId }],
      ['cfoci_toggle_amd_500m', { instance_id: instanceId, enable: true }],
      ['cfoci_toggle_hunt_task', { task_id: huntId, action: 'pause' }],
      ['cfoci_toggle_ip_rotate_task', { task_id: ipTaskId, action: 'pause' }],
      ['cfoci_toggle_ip_rotate_task', { task_id: ipTaskId, action: 'resume' }],
      ['cfoci_toggle_ip_rotate_task', { task_id: ipTaskId, action: 'run' }],
      ['cfoci_sync_cloudflare_dns', { name: 'mcp.example.com', content: '198.51.100.2' }],
      ['cfoci_check_cloudflare_token', {}],
      ['cfoci_send_test_notification', { title: 'MCP Test', body: 'Hello' }],
      ['cfoci_terminate_instance', { instance_id: instanceId, confirm: true }],
    ];
    for (const [toolName, args] of writeToolCalls) {
      const r = await callRpc(fullTok, {
        jsonrpc: '2.0',
        id: `${toolName}-${JSON.stringify(args)}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      });
      expect((r.json as { error?: unknown }).error, toolName).toBeUndefined();
    }

    // Verify all 12 mcp_* audit actions are recorded with actor_kind = 'api_token'
    const auditActionsRes = await db
      .prepare(`SELECT DISTINCT action FROM audit_logs WHERE actor_kind = 'api_token' AND action LIKE 'mcp_%'`)
      .all<{ action: string }>();
    const recorded = new Set(auditActionsRes.results.map((r) => r.action));
    for (const expectedAction of [
      'mcp_sync_instances',
      'mcp_instance_power',
      'mcp_change_ip',
      'mcp_toggle_amd_500m',
      'mcp_create_hunt',
      'mcp_toggle_hunt',
      'mcp_create_ip_rotate',
      'mcp_toggle_ip_rotate',
      'mcp_cf_dns_sync',
      'mcp_cf_token_check',
      'mcp_terminate_instance',
      'mcp_notification_test',
    ]) {
      expect(recorded.has(expectedAction), `missing audit ${expectedAction}`).toBe(true);
    }

    // ---- End-to-End real HTTP + stdio child process test with scripts/mcp-stdio-bridge.mjs ----
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyBuf = Buffer.concat(chunks);
      const url = `http://localhost:${(server.address() as { port: number }).port}${req.url || '/'}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const webReq = new Request(url, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
      });
      const webResp = await app.fetch(webReq, env);
      res.statusCode = webResp.status;
      webResp.headers.forEach((v, k) => res.setHeader(k, v));
      const respBuf = Buffer.from(await webResp.arrayBuffer());
      res.end(respBuf);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const bridgeScript = path.resolve(process.cwd(), 'scripts/mcp-stdio-bridge.mjs');
      const responses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const child = spawn(process.execPath, [bridgeScript], {
          env: {
            ...process.env,
            CFOCI_URL: `http://127.0.0.1:${port}`,
            CFOCI_TOKEN: readTok,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) {
            reject(new Error(`bridge exited ${code}: ${stderr}`));
            return;
          }
          const lines = stdout
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>);
          resolve(lines);
        });

        const requests = [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cfoci_get_overview', arguments: {} } },
          { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'cfoci://accounts' } },
          { jsonrpc: '2.0', id: 5, method: 'prompts/list' },
        ];
        for (const r of requests) {
          child.stdin.write(`${JSON.stringify(r)}\n`);
        }
        child.stdin.end();
      });

      expect(responses).toHaveLength(5); // notification yields no stdout line
      const byId = new Map(responses.map((r) => [r.id, r]));
      expect((byId.get(1) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('cfoci-mcp-bridge');
      expect((byId.get(2) as { result: { tools: unknown[] } }).result.tools).toHaveLength(24);
      expect(
        (byId.get(3) as { result: { structuredContent: { accounts: { total: number } } } }).result.structuredContent.accounts.total,
      ).toBe(1);
      expect((byId.get(4) as { result: { contents: unknown[] } }).result.contents).toHaveLength(1);
      expect((byId.get(5) as { result: { prompts: unknown[] } }).result.prompts).toHaveLength(3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
