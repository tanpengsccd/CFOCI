import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { Miniflare } from 'miniflare';
import { CryptoBox } from '../src/crypto/cryptobox';
import { hashPassword } from '../src/crypto/password';
import { newId } from '../src/crypto/tokens';
import { ensureSchema, nowUnixSec } from '../src/db';
import { HEADER_TOKEN_SCOPE } from '../src/apiv1/auth';
import { registerEcoRoutes, type EcoHonoEnv, type EcoHooks } from '../src/eco/registerEcoRoutes';
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  SESSION_COOKIE_NAME,
  createSession,
} from '../src/eco/sessionAuth';
import { accountKeyAad } from '../src/services/accountsvc';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { OciClient } from '../src/oci';
import type { Env } from '../src/types/env';

function createMockOciClient(): OciClient {
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/vcns')) {
      return new Response(
        JSON.stringify([{ id: 'ocid1.vcn.oc1.ap-tokyo-1.demo', displayName: 'vcn-demo', cidrBlock: '10.0.0.0/16', lifecycleState: 'AVAILABLE' }]),
        { status: 200 },
      );
    }
    if (url.includes('/publicIps')) {
      return new Response(
        JSON.stringify([{ id: 'ocid1.publicip.oc1.ap-tokyo-1.demo', ipAddress: '198.51.100.20', lifetime: 'EPHEMERAL', scope: 'REGION', lifecycleState: 'ASSIGNED' }]),
        { status: 200 },
      );
    }
    if (url.includes('/securityLists') && method === 'PUT') {
      return new Response(
        JSON.stringify({ id: 'ocid1.securitylist.oc1.ap-tokyo-1.demo', displayName: 'sl-demo', ingressSecurityRules: [], egressSecurityRules: [], lifecycleState: 'AVAILABLE' }),
        { status: 200 },
      );
    }
    if (url.includes('/securityLists')) {
      return new Response(
        JSON.stringify([{ id: 'ocid1.securitylist.oc1.ap-tokyo-1.demo', displayName: 'sl-demo', ingressSecurityRules: [], egressSecurityRules: [], lifecycleState: 'AVAILABLE' }]),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  // Minimal OciClient-compatible fake for network endpoint unit testing
  return {
    tenancyOcid: 'ocid1.tenancy.oc1..demo1',
    userOcid: 'ocid1.user.oc1..demo1',
    defaultRegion: 'ap-tokyo-1',
    resolveRegion: (r?: string) => r || 'ap-tokyo-1',
    async request(req: { method: string; path: string }) {
      if (req.method === 'GET' && req.path.startsWith('/securityLists/')) {
        return { etag: 'current', data: {
          id: req.path.split('/').pop(), compartmentId: (this as OciClient).tenancyOcid, ingressSecurityRules: [], egressSecurityRules: [],
        } };
      }
      const resp = await mockFetch(`https://iaas.ap-tokyo-1.oraclecloud.com/20160918${req.path}`, {
        method: req.method,
      });
      return {
        data: await resp.json(),
        status: resp.status,
        opcRequestId: 'opc-demo',
        opcWorkRequestId: '',
        nextPage: '',
        etag: '',
      };
    },
    async listPages(req: { method: string; path: string }) {
      const resp = await mockFetch(`https://iaas.ap-tokyo-1.oraclecloud.com/20160918${req.path}`, {
        method: req.method,
      });
      return (await resp.json()) as unknown[];
    },
  } as unknown as OciClient;
}

describe('W2-Eco: API Tokens, REST API v1, OpenAPI 3.1, Weak ETag, uTools CORS & Credential Isolation', () => {
  let mf: Miniflare;
  let db: D1Database;
  let app: Hono<EcoHonoEnv>;
  let env: Env;
  let sessionCookie: string;
  const adminPassword = 'ApiV1AdminPassword!2026';
  const account1Id = 'acc_tokyo_01';
  const account2Id = 'acc_singapore_02';
  const instance1Id = 'ocid1.instance.oc1.ap-tokyo-1.demo001';
  const instance2Id = 'ocid1.instance.oc1.ap-singapore-1.demo002';

  let readToken = '';
  let fullToken = '';
  let fullTokenId = '';
  let scopedToken = '';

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
      ENCRYPTION_SECRET: 'test-master-secret-key-for-eco-apiv1',
      APP_VERSION: '2.0.0-test',
    };

    const hooks: EcoHooks = {
      ociForAccount: async () => createMockOciClient(),
      checkAccount: async (_e, acc) => ({ ok: true, accountId: acc.id, tenancyName: acc.tenancy_name }),
      quotaForAccount: async (_e, acc) => ({
        accountId: acc.id,
        region: acc.default_region,
        items: [{ key: 'ocpu', used: 2, limit: 4, known: true }],
      }),
      syncInstances: async (_e, ids) => ({ synced: true, accountIds: ids ?? 'all', instances: 2 }),
      instanceAction: async (_e, _acc, inst, action) => ({ id: inst.id, lifecycleState: action === 'START' ? 'STARTING' : 'STOPPING' }),
      changeInstanceIp: async (_e, _acc, inst) => ({ oldIp: inst.public_ip, newIp: '198.51.100.99' }),
      toggleNlb500m: async (_e, _acc, _inst, enable) => ({ enabled: enable, nlbId: 'ocid1.nlb.demo' }),
      terminateInstance: async () => {},
      trafficForInstance: async (_e, _acc, inst) => ({ instanceId: inst.id, month: '2026-12', outBytes: 1024, inBytes: 512 }),
      billingSummary: async (_e, accounts) => accounts.map((a) => ({ accountId: a.id, totalAmount: 0, currency: 'USD' })),
      checkCloudflareToken: async () => ({ configured: true, valid: true, status: 'active' }),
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
        `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
         VALUES (?, 'admin', ?, 'admin', 0, ?, ?)`,
      )
      .bind(adminId, pwHash, now, now)
      .run();

    const sess = await createSession(db, { userId: adminId, totpVerified: true });
    sessionCookie = `${SESSION_COOKIE_NAME}=${sess.rawToken}`;

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const box = await CryptoBox.resolve(env, db);
    const sealedKey1 = await box.encrypt(String(privateKey), accountKeyAad(account1Id));
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname.endsWith('/privateIps') && method === 'GET') {
          return Response.json([{ id: 'ocid1.privateip.demo1', isPrimary: true, ipAddress: '10.0.0.11' }]);
        }
        if (url.pathname.endsWith('/publicIps/actions/getByPrivateIpId')) {
          return Response.json({ id: 'ocid1.publicip.demo1', ipAddress: '198.51.100.11', lifetime: 'EPHEMERAL' });
        }
        if (url.pathname.includes('/publicIps/') && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/publicIps') && method === 'POST') {
          return Response.json({ id: 'ocid1.publicip.demo2', ipAddress: '198.51.100.99', lifetime: 'EPHEMERAL' });
        }
        return Response.json({});
      },
    });

    // Seed two accounts, two instances, one job, one notification channel
    await db
      .prepare(
        `INSERT INTO accounts (id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint, key_ciphertext, default_region, enabled, status, subscribed_regions, tenancy_name, created_at, updated_at)
         VALUES (?, 'Tokyo Prod', 'NRT', 1, 'ocid1.tenancy.oc1..demo1', 'ocid1.user.oc1..demo1', 'aa:bb', ?, 'ap-tokyo-1', 1, 'ok', 'ap-tokyo-1,ap-osaka-1', 'DemoTenancy1', ?, ?)`,
      )
      .bind(account1Id, sealedKey1, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO accounts (id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint, key_ciphertext, default_region, enabled, status, subscribed_regions, tenancy_name, created_at, updated_at)
         VALUES (?, 'Singapore Lab', 'SIN', 2, 'ocid1.tenancy.oc1..demo2', 'ocid1.user.oc1..demo2', 'cc:dd', 'v2.sealed_secret_2', 'ap-singapore-1', 1, 'ok', 'ap-singapore-1', 'DemoTenancy2', ?, ?)`,
      )
      .bind(account2Id, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO instances (id, account_id, region, display_name, shape, ocpus, memory_gb, lifecycle_state, public_ip, private_ip, vnic_id, time_created, synced_at)
         VALUES (?, ?, 'ap-tokyo-1', 'web-tokyo-1', 'VM.Standard.A1.Flex', 4, 24, 'RUNNING', '198.51.100.11', '10.0.0.11', 'ocid1.vnic.demo1', ?, ?)`,
      )
      .bind(instance1Id, account1Id, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO instances (id, account_id, region, display_name, shape, ocpus, memory_gb, lifecycle_state, public_ip, private_ip, vnic_id, time_created, synced_at)
         VALUES (?, ?, 'ap-singapore-1', 'db-sg-2', 'VM.Standard.E2.1.Micro', 1, 1, 'STOPPED', '198.51.100.22', '10.0.0.22', 'ocid1.vnic.demo2', ?, ?)`,
      )
      .bind(instance2Id, account2Id, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO jobs (id, kind, title, account_id, status, progress, steps, created_at)
         VALUES ('job_demo_1', 'instances.sync', 'Sync', ?, 'succeeded', 100, '[]', ?)`,
      )
      .bind(account1Id, now)
      .run();

    await db
      .prepare(
        `INSERT INTO notification_channels (id, kind, name, config, events, enabled, created_at, updated_at)
         VALUES ('ch_demo_1', 'webhook', 'Test Hook', '{"url":"https://hooks.example.com/test"}', '["test"]', 1, ?, ?)`,
      )
      .bind(now, now)
      .run();
  });

  afterAll(async () => {
    resetOpsRuntimeOverrides();
    await mf.dispose();
  });

  it('issues static tokens via /api/api-mcp/tokens & /api/tokens with Tier 2, and exposes /api/api-mcp/info', async () => {
    // Issue read token via /api/api-mcp/tokens
    const r1 = await app.request(
      'https://oci.example.com/api/api-mcp/tokens',
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'uTools Read Only',
          scope: 'read',
          expiresInDays: 30,
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(r1.status).toBe(201);
    const b1 = (await r1.json()) as { item: { id: string; scope: string; tokenPrefix: string }; token: string };
    expect(b1.token.startsWith('cfoci_')).toBe(true);
    expect(b1.item.scope).toBe('read');
    readToken = b1.token;

    // Issue full token via /api/tokens (frontend ApiMcpView.vue route)
    const r2 = await app.request(
      'https://oci.example.com/api/tokens',
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Ops Automation Full',
          scope: 'full',
          expiresInDays: 0,
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(r2.status).toBe(201);
    const b2 = (await r2.json()) as { item: { id: string; scope: string }; token: string };
    fullToken = b2.token;
    fullTokenId = b2.item.id;

    // Issue account-scoped token limited to account1Id only
    const r3 = await app.request(
      'https://oci.example.com/api/api-mcp/tokens',
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Tokyo Scoped',
          scope: 'full',
          accountIds: [account1Id],
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(r3.status).toBe(201);
    scopedToken = ((await r3.json()) as { token: string }).token;

    // Inspect /api/api-mcp/info
    const infoRes = await app.request(
      'https://oci.example.com/api/api-mcp/info',
      { method: 'GET', headers: { Cookie: sessionCookie } },
      env,
    );
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as {
      toolCount: number;
      resourceCount: number;
      promptCount: number;
      staticTokenCount: number;
      mcpEndpoint: string;
      openapiUrl: string;
    };
    expect(info.toolCount).toBe(24);
    expect(info.resourceCount).toBe(5);
    expect(info.promptCount).toBe(3);
    expect(info.staticTokenCount).toBe(3);
    expect(info.mcpEndpoint).toBe('https://oci.example.com/mcp');
    expect(info.openapiUrl).toBe('https://oci.example.com/api/v1/openapi.json');
  });

  it('serves public OpenAPI 3.1, uTools CORS preflight, X-CFOCI-Token-Scope, dual-header auth, and Weak ETag 304', async () => {
    // Public OpenAPI 3.1
    const oaRes = await app.request('https://oci.example.com/api/v1/openapi.json', { method: 'GET' }, env);
    expect(oaRes.status).toBe(200);
    const oa = (await oaRes.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(oa.openapi).toBe('3.1.0');
    expect(oa.paths['/api/v1/instances']).toBeDefined();
    expect(oa.paths['/api/v1/ip-tasks/{id}/{action}']).toBeDefined();

    // uTools CORS preflight
    const optRes = await app.request('https://oci.example.com/api/v1/me', { method: 'OPTIONS' }, env);
    expect(optRes.status).toBe(204);
    const exposed = optRes.headers.get('access-control-expose-headers') ?? '';
    expect(exposed).toContain('X-CFOCI-Token-Scope');
    expect(exposed).toContain('ETag');
    expect(exposed).toContain('X-Request-Id');

    // Auth via X-API-Key
    const meRes = await app.request(
      'https://oci.example.com/api/v1/me',
      { method: 'GET', headers: { 'X-API-Key': readToken } },
      env,
    );
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get(HEADER_TOKEN_SCOPE)).toBe('read');
    expect(meRes.headers.get('x-request-id')).toBeTruthy();

    // Weak ETag + 304 Not Modified on /api/v1/instances
    const list1 = await app.request(
      'https://oci.example.com/api/v1/instances?region=ap-tokyo-1&state=RUNNING',
      { method: 'GET', headers: { Authorization: `Bearer ${readToken}` } },
      env,
    );
    expect(list1.status).toBe(200);
    const etag = list1.headers.get('etag') ?? '';
    expect(etag.startsWith('W/"')).toBe(true);
    const list1Body = (await list1.json()) as { ok: boolean; data: { instances: Array<{ id: string }> } };
    expect(list1Body.ok).toBe(true);
    expect(list1Body.data.instances).toHaveLength(1);
    expect(list1Body.data.instances[0]!.id).toBe(instance1Id);

    const list304 = await app.request(
      'https://oci.example.com/api/v1/instances?region=ap-tokyo-1&state=RUNNING',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${readToken}`,
          'If-None-Match': etag,
        },
      },
      env,
    );
    expect(list304.status).toBe(304);

    // Plural filters also work
    const listPlural = await app.request(
      'https://oci.example.com/api/v1/instances?regions=ap-tokyo-1,ap-singapore-1&states=STOPPED',
      { method: 'GET', headers: { Authorization: `Bearer ${readToken}` } },
      env,
    );
    expect(listPlural.status).toBe(200);
    const pluralBody = (await listPlural.json()) as { data: { instances: Array<{ id: string }> } };
    expect(pluralBody.data.instances).toHaveLength(1);
    expect(pluralBody.data.instances[0]!.id).toBe(instance2Id);

    // Accounts never leak private keys / key_ciphertext
    const accRes = await app.request(
      'https://oci.example.com/api/v1/accounts',
      { method: 'GET', headers: { Authorization: `Bearer ${readToken}` } },
      env,
    );
    const accText = await accRes.text();
    expect(accText).not.toContain('key_ciphertext');
    expect(accText).not.toContain('sealed_secret');
  });

  it('hard-blocks credential modification paths with 403 credential_modification_forbidden even for full scope tokens', async () => {
    const forbiddenPaths = [
      { method: 'POST', path: '/api/auth/password' },
      { method: 'GET', path: '/api/passkeys' },
      { method: 'POST', path: '/api/tokens' },
      { method: 'POST', path: '/api/api-mcp/tokens' },
      { method: 'DELETE', path: '/api/api-mcp/oauth-clients/tok_1' },
      { method: 'POST', path: '/api/backup/import' },
      { method: 'POST', path: '/api/v1/tokens' },
      { method: 'GET', path: '/api/v1/passkeys' },
      { method: 'POST', path: '/api/v1/backup/restore' },
      { method: 'GET', path: `/api/v1/accounts/${account1Id}/private-key` },
    ];

    for (const tc of forbiddenPaths) {
      const res = await app.request(
        `https://oci.example.com${tc.path}`,
        {
          method: tc.method,
          headers: { Authorization: `Bearer ${fullToken}`, 'Content-Type': 'application/json' },
          body: tc.method === 'GET' ? undefined : '{}',
        },
        env,
      );
      expect(res.status, `${tc.method} ${tc.path}`).toBe(403);
      const body = (await res.json()) as { ok: boolean; code: string };
      expect(body.ok).toBe(false);
      expect(body.code).toBe('credential_modification_forbidden');
    }
  });

  it('enforces scope isolation, account whitelist, confirm=true on terminate, and executes full REST v1 workflow', async () => {
    // Read token denied on write endpoint
    const denyWrite = await app.request(
      `https://oci.example.com/api/v1/instances/${instance1Id}/action`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'SOFTRESET' }),
      },
      env,
    );
    expect(denyWrite.status).toBe(403);
    expect(((await denyWrite.json()) as { code: string }).code).toBe('insufficient_scope');

    // Account-scoped token cannot access account2Id
    const denyAccount = await app.request(
      `https://oci.example.com/api/v1/accounts/${account2Id}`,
      { method: 'GET', headers: { Authorization: `Bearer ${scopedToken}` } },
      env,
    );
    expect(denyAccount.status).toBe(403);
    expect(((await denyAccount.json()) as { code: string }).code).toBe('account_not_allowed');

    // Full token exercises write & read endpoints
    const authHeaders = {
      Authorization: `Bearer ${fullToken}`,
      'Content-Type': 'application/json',
    };

    expect(
      (await app.request('https://oci.example.com/api/v1/overview', { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/accounts/${account1Id}/check`, { method: 'POST', headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/accounts/${account1Id}/permissions`, { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/accounts/${account1Id}/quota`, { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('https://oci.example.com/api/v1/instances/sync', { method: 'POST', headers: authHeaders, body: '{}' }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/instances/${instance1Id}/action`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'SOFTRESET' }) }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/instances/${instance1Id}/change-ip`, { method: 'POST', headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/instances/${instance1Id}/nlb-500m`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'enable' }) }, env)).status,
    ).toBe(200);

    // Network & Cloudflare
    expect(
      (await app.request(`https://oci.example.com/api/v1/network/vcns?accountId=${account1Id}`, { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/network/public-ips?accountId=${account1Id}`, { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/network/security-lists?accountId=${account1Id}`, { headers: authHeaders }, env)).status,
    ).toBe(200);
    // Missing version anchor must return 422; empty egress without confirm must return 400
    expect(
      (await app.request('https://oci.example.com/api/v1/network/security-lists/ocid1.securitylist.oc1.ap-tokyo-1.demo', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ accountId: account1Id, ingress: [], egress: [] }),
      }, env)).status,
    ).toBe(422);
    expect(
      (await app.request('https://oci.example.com/api/v1/network/security-lists/ocid1.securitylist.oc1.ap-tokyo-1.demo', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ accountId: account1Id, ingress: [], egress: [], expectedEtag: 'current' }),
      }, env)).status,
    ).toBe(400);
    expect(
      (await app.request('https://oci.example.com/api/v1/network/security-lists/ocid1.securitylist.oc1.ap-tokyo-1.demo', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ accountId: account1Id, ingress: [], egress: [], expectedEtag: 'current', confirm: true }),
      }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('https://oci.example.com/api/v1/cloudflare/token-check', { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('https://oci.example.com/api/v1/cloudflare/dns/sync', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'node.example.com', content: '198.51.100.99' }),
      }, env)).status,
    ).toBe(200);

    // Hunt create + pause + resume
    let huntId = '';
    for (const seconds of [30, 59, 60]) {
      const huntCreate = await app.request('https://oci.example.com/api/v1/hunt', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ intervalSeconds: seconds, accountId: account1Id, shape: 'VM.Standard.A1.Flex', imageId: 'image-demo', targetCount: 3 }),
      }, env);
      expect(huntCreate.status).toBe(201);
      huntId = ((await huntCreate.json()) as { data: { task: { id: string } } }).data.task.id;
      expect(await db.prepare('SELECT interval_seconds FROM hunt_tasks WHERE id = ?')
        .bind(huntId).first('interval_seconds')).toBe(60);
      const detail = await app.request(`/api/v1/hunt/${huntId}`, { headers: authHeaders }, env);
      expect(await detail.json()).toMatchObject({ data: { task: {
        targetCount: 3, target_count: 3, succeededCount: 0, createdInstanceIds: [],
      } } });
    }
    expect(
      (await app.request(`https://oci.example.com/api/v1/hunt/${huntId}/pause`, { method: 'POST', headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/hunt/${huntId}/resume`, { method: 'POST', headers: authHeaders }, env)).status,
    ).toBe(200);
    const huntClone = await app.request(`https://oci.example.com/api/v1/hunt/${huntId}/clone`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target_count: 2, displayName: 'v1-cloned', startImmediately: false }),
    }, env);
    expect(huntClone.status).toBe(201);
    expect(await huntClone.json()).toMatchObject({
      data: { task: { state: 'paused', name: 'v1-cloned', displayName: 'v1-cloned', targetCount: 2, target_count: 2, succeededCount: 0 } },
    });

    // IP Tasks create + pause + resume + start + run
    let ipTaskId = '';
    for (const seconds of [30, 59, 60]) {
      const ipCreate = await app.request('https://oci.example.com/api/v1/ip-tasks', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ intervalSec: seconds, accountId: account1Id, instanceId: instance1Id, spec: { ipVersion: 'ipv4', cidrList: ['198.51.100.0/24'] } }),
      }, env);
      expect(ipCreate.status).toBe(201);
      ipTaskId = ((await ipCreate.json()) as { data: { task: { id: string } } }).data.task.id;
      expect(await db.prepare('SELECT interval_sec FROM automation_tasks WHERE id = ?')
        .bind(ipTaskId).first('interval_sec')).toBe(60);
    }
    for (const act of ['pause', 'resume', 'start', 'run']) {
      expect(
        (await app.request(`https://oci.example.com/api/v1/ip-tasks/${ipTaskId}/${act}`, { method: 'POST', headers: authHeaders }, env)).status,
      ).toBe(200);
    }

    // Capacity, Jobs, Traffic, Billing, Audit, Notifications
    expect(
      (await app.request('https://oci.example.com/api/v1/capacity', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ accountId: account1Id, availabilityDomain: 'AD-1', shape: 'VM.Standard.A1.Flex', ocpus: 4, memoryGb: 24 }),
      }, env)).status,
    ).toBe(201);
    expect(
      (await app.request('https://oci.example.com/api/v1/jobs', { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request(`https://oci.example.com/api/v1/instances/${instance1Id}/traffic`, { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('https://oci.example.com/api/v1/billing', { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('https://oci.example.com/api/v1/audit-logs', { headers: authHeaders }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('https://oci.example.com/api/v1/notifications/test', { method: 'POST', headers: authHeaders, body: '{}' }, env)).status,
    ).toBe(200);

    // Terminate requires confirm=true
    const termNoConfirm = await app.request(
      `https://oci.example.com/api/v1/instances/${instance2Id}`,
      { method: 'DELETE', headers: authHeaders },
      env,
    );
    expect(termNoConfirm.status).toBe(422);
    expect(((await termNoConfirm.json()) as { code: string }).code).toBe('confirm_required');

    const termOk = await app.request(
      `https://oci.example.com/api/v1/instances/${instance2Id}?confirm=true`,
      { method: 'DELETE', headers: authHeaders },
      env,
    );
    expect(termOk.status).toBe(200);

    // Immediate revocation of fullToken takes effect immediately
    const revokeRes = await app.request(
      `https://oci.example.com/api/api-mcp/tokens/${fullTokenId}`,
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
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await app.request(
      'https://oci.example.com/api/v1/me',
      { method: 'GET', headers: { Authorization: `Bearer ${fullToken}` } },
      env,
    );
    expect(afterRevoke.status).toBe(401);
  });
});
