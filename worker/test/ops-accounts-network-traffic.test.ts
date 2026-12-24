import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { ensureSchema } from '../src/db';
import { computeOciKeyFingerprint } from '../src/oci';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { Env } from '../src/types/env';

function generateTestRsaKey(): { pem: string; fingerprint: string } {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const pem = String(privateKey);
  return { pem, fingerprint: computeOciKeyFingerprint(pem) };
}

function extractCookie(resp: Response): string {
  const setCookie = resp.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(/cfoci_session=[^;]+/);
  return match ? match[0] : '';
}

describe('Ops Accounts, Security List dry_run, Traffic Aggregation & Console Connections', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let cookie: string;
  let accountId: string;
  const app = createOpsApp();
  const rsa = generateTestRsaKey();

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
      EVENT_HUB: undefined as unknown as DurableObjectNamespace,
      ENCRYPTION_SECRET: 'test-master-secret-for-ops-accounts',
    };

    await app.request(
      '/api/setup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    const loginResp = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    cookie = extractCookie(loginResp);
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('parses OCI config, creates account with encrypted key, and passes credential check', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };

    const parseResp = await app.request(
      '/api/accounts/parse',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: `[DEFAULT]\nuser=ocid1.user.oc1..demo1\nfingerprint=${rsa.fingerprint}\ntenancy=ocid1.tenancy.oc1..demo1\nregion=sin\n`,
        }),
      },
      env,
    );
    expect(parseResp.status).toBe(200);
    const parsed = (await parseResp.json()) as { profiles: Array<{ region: string; complete: boolean }> };
    expect(parsed.profiles[0]!.region).toBe('ap-singapore-1');
    expect(parsed.profiles[0]!.complete).toBe(true);

    for (const [n, expected] of ['OSA', 'OSA2', 'OSA3'].entries()) {
      const createResp = await app.request(
        '/api/accounts',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            alias: 'Demo-OSA',
            code: n === 0 ? undefined : '  ',
            tenancyOcid: `ocid1.tenancy.oc1..demoosa${n}`,
            userOcid: 'ocid1.user.oc1..demo1',
            fingerprint: rsa.fingerprint,
            privateKeyPem: rsa.pem,
            defaultRegion: 'ap-osaka-1',
            skipCheck: true,
          }),
        },
        env,
      );
      expect(createResp.status).toBe(201);
      expect(await createResp.json()).toMatchObject({ account: { code: expected } });
    }

    const createResp = await app.request(
      '/api/accounts',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          alias: 'Demo-SIN',
          code: 'SIN',
          tenancyOcid: 'ocid1.tenancy.oc1..demo1',
          userOcid: 'ocid1.user.oc1..demo1',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'ap-singapore-1',
          skipCheck: true,
        }),
      },
      env,
    );
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as { account: { id: string; alias: string } };
    accountId = created.account.id;
    expect(created.account.alias).toBe('Demo-SIN');

    // Verify private key is stored encrypted (v2.*)
    const rawRow = await db
      .prepare('SELECT key_ciphertext FROM accounts WHERE id = ?')
      .bind(accountId)
      .first<{ key_ciphertext: string }>();
    expect(rawRow?.key_ciphertext.startsWith('v2.')).toBe(true);
    expect(rawRow?.key_ciphertext).not.toContain('BEGIN PRIVATE KEY');

    // Mock OCI Identity endpoints for /check
    setOpsRuntimeOverrides({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/users/')) {
          return Response.json({ id: 'ocid1.user.oc1..demo1', name: 'demo-user', email: 'demo@example.com' });
        }
        if (url.includes('/regionSubscriptions')) {
          return Response.json([{ regionName: 'ap-singapore-1', isHomeRegion: true, status: 'READY' }]);
        }
        if (url.includes('/tenancies/')) {
          return Response.json({ id: 'ocid1.tenancy.oc1..demo1', name: 'demo-tenancy' });
        }
        if (url.includes('/subscriptions')) {
          return Response.json({ items: [] });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const checkResp = await app.request(
      `/api/accounts/${accountId}/check`,
      { method: 'POST', headers },
      env,
    );
    expect(checkResp.status).toBe(200);
    const checkData = (await checkResp.json()) as { ok: boolean; tenancyName: string };
    expect(checkData.ok).toBe(true);
    expect(checkData.tenancyName).toBe('demo-tenancy');
  });

  it('安全列表拒绝跨区间、旧指纹、旧 ETag 和读写间的版本竞争', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    const list = {
      id: 'demo-list', compartmentId: 'ocid1.tenancy.oc1..demo1', displayName: 'demo',
      ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '192.0.2.0/24' }],
    };
    const writes: (string | null)[] = [];
    let race = false;
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        if (String(input).includes('/securityLists?')) return Response.json([list]);
        if (init?.method === 'PUT') {
          writes.push(new Headers(init.headers).get('if-match'));
          if (race) return Response.json({ code: 'NoEtagMatch' }, { status: 412 });
        }
        return Response.json(list, { headers: { etag: 'latest' } });
      },
    });
    const path = '/api/network/security-lists';
    const query = `?accountId=${accountId}&region=sin`;
    const read = await app.request(path + query, { headers }, env);
    const { securityLists } = await read.json() as { securityLists: { rulesVersion: string }[] };
    const expectedRulesVersion = securityLists[0].rulesVersion;
    expect(expectedRulesVersion).toBeTruthy();
    const write = (version: object) => app.request(path + '/demo-list' + query, {
      method: 'PUT', headers, body: JSON.stringify({ ...version, ingress: [], egress: list.egressSecurityRules }),
    }, env);
    expect((await write({ expectedEtag: 'old' })).status).toBe(409);
    list.egressSecurityRules[0].destination = '198.51.100.0/24';
    expect((await write({ expectedRulesVersion })).status).toBe(409);
    list.compartmentId = 'other';
    expect(await (await write({ expectedEtag: 'latest' })).json()).toMatchObject({ code: 'resource_scope_mismatch' });
    expect(writes).toEqual([]);
    list.compartmentId = 'ocid1.tenancy.oc1..demo1';
    race = true;
    expect((await write({ expectedEtag: 'latest' })).status).toBe(409);
    race = false;
    expect((await write({ expectedEtag: 'latest' })).status).toBe(200);
    expect(writes).toEqual(['latest', 'latest']);
  });

  it('闲置清理复核账号、区域、确认词和最新挂载状态，拒绝时不向 OCI 发送删除', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1' };
    const writes: (string | null)[] = [];
    let compartmentId = 'other';
    let attached = true;
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        if (init?.method === 'DELETE') {
          writes.push(new Headers(init.headers).get('if-match'));
          return new Response(null, { status: 204 });
        }
        if (String(input).includes('Attachments?')) {
          return Response.json(attached ? [{ volumeId: 'demo', bootVolumeId: 'demo', lifecycleState: 'ATTACHING' }] : []);
        }
        return Response.json({
          id: 'demo', compartmentId, lifecycleState: 'AVAILABLE', displayName: 'demo',
          ipAddress: '192.0.2.1', lifetime: 'RESERVED', privateIpId: attached ? 'in-use' : '',
        }, { headers: { etag: 'latest' } });
      },
    });
    const remove = (kind: string, region = 'sin') => app.request(
      `/api/accounts/${accountId}/resources/${kind}&region=${region}`, { method: 'DELETE', headers }, env);
    const volume = 'volumes/demo?kind=block&confirm=demo';
    const boot = 'volumes/demo?kind=boot&confirm=demo';
    const ip = 'public-ips/demo?confirm=192.0.2.1';
    const consoleConn = 'console-connections/demo?confirm=true';
    for (const path of [volume, boot, ip, consoleConn]) {
      expect((await remove(path, 'ap-tokyo-1')).status).toBe(422);
      expect(await (await remove(path)).json()).toMatchObject({ code: 'resource_scope_mismatch' });
    }
    compartmentId = 'ocid1.tenancy.oc1..demo1';
    expect(await (await remove(volume + '-old')).json()).toMatchObject({ code: 'volume_name_mismatch' });
    for (const path of [volume, boot]) {
      expect(await (await remove(path)).json()).toMatchObject({ code: 'volume_in_use' });
    }
    expect(await (await remove(ip)).json()).toMatchObject({ code: 'ip_not_idle' });
    expect(writes).toEqual([]);
    attached = false;
    for (const path of [volume, boot, ip, consoleConn]) expect((await remove(path)).status).toBe(200);
    expect(writes).toEqual(Array(4).fill('latest'));
  });

  it('supports zero-side-effect security list dry_run and warns on SSH-22 / last-rule deletion', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    let putCalled = 0;

    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PUT') putCalled++;
        const url = String(input);
        if (url.includes('/securityLists/sl-1')) {
          return Response.json(
            {
              id: 'sl-1',
              vcnId: 'vcn-1',
              compartmentId: 'ocid1.tenancy.oc1..demo1',
              displayName: 'Default Security List',
              lifecycleState: 'AVAILABLE',
              ingressSecurityRules: [
                {
                  protocol: '6',
                  source: '0.0.0.0/0',
                  tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
                },
              ],
              egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }],
            },
            { headers: { etag: 'etag-sl-1' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 1. Add public allow-all rule with ?dry_run=true -> warnings include public_allow_all, NO PUT sent
    const addDry = await app.request(
      `/api/accounts/${accountId}/security-lists/sl-1/rules?dry_run=true`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          region: 'ap-singapore-1',
          direction: 'ingress',
          ingressRule: { protocol: 'all', source: '0.0.0.0/0' },
        }),
      },
      env,
    );
    expect(addDry.status).toBe(200);
    const addDryData = (await addDry.json()) as {
      dryRun: boolean;
      valid: boolean;
      warnings: Array<{ code: string }>;
    };
    expect(addDryData.dryRun).toBe(true);
    expect(addDryData.valid).toBe(true);
    expect(addDryData.warnings.some((w) => w.code === 'public_allow_all')).toBe(true);
    expect(putCalled).toBe(0);

    // 2. Invalid CIDR returns 422
    const badCidr = await app.request(
      `/api/accounts/${accountId}/security-lists/sl-1/rules?dry_run=true`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          region: 'ap-singapore-1',
          direction: 'ingress',
          ingressRule: { protocol: '6', source: '999.999.999.999/32' },
        }),
      },
      env,
    );
    expect(badCidr.status).toBe(422);
    expect(((await badCidr.json()) as { code: string }).code).toBe('invalid_cidr');

    // 3. Delete SSH-22 (also last ingress rule) with dryRun: true -> warns delete_ssh_rule + last_ingress_rule
    const delDry = await app.request(
      `/api/accounts/${accountId}/security-lists/sl-1/rules`,
      {
        method: 'DELETE',
        headers,
        body: JSON.stringify({
          region: 'ap-singapore-1',
          direction: 'ingress',
          index: 0,
          dryRun: true,
        }),
      },
      env,
    );
    expect(delDry.status).toBe(200);
    const delDryData = (await delDry.json()) as {
      dryRun: boolean;
      warnings: Array<{ code: string }>;
    };
    expect(delDryData.warnings.map((w) => w.code)).toContain('delete_ssh_rule');
    expect(delDryData.warnings.map((w) => w.code)).toContain('last_ingress_rule');
    expect(putCalled).toBe(0);
  });

  it('流量曲线与汇总均支持顶栏多选，错误账号不得退回全量', async () => {
    const rows = await db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 2').all<{ id: string }>();
    const ids = rows.results.map(row => row.id).join(',');
    for (const api of ['summary', 'series']) {
      const url = `/api/traffic/${api}?accountIds=${ids}`;
      const headers = { Cookie: cookie };
      expect((await app.request(url, { headers }, env)).status).toBe(200);
      expect((await app.request(url + ',unknown', { headers }, env)).status).toBe(404);
    }
  });

  it('returns 200 empty series on empty traffic table and supports console-connections CRUD', async () => {
    const emptySeries = await app.request(
      '/api/traffic/series?granularity=5m&window=24h',
      { headers: { Cookie: cookie } },
      env,
    );
    expect(emptySeries.status).toBe(200);
    const emptyData = (await emptySeries.json()) as { points: unknown[]; totalOutBytes: number };
    expect(emptyData.points).toEqual([]);
    expect(emptyData.totalOutBytes).toBe(0);

    // Mock console connections
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/instanceConsoleConnections') && method === 'GET') {
          return Response.json([
            {
              id: 'cc-1',
              instanceId: 'inst-1',
              compartmentId: 'ocid1.tenancy.oc1..demo1',
              lifecycleState: 'ACTIVE',
              connectionString: 'ssh -o ProxyCommand=... demo@example.com',
            },
          ]);
        }
        return new Response('ok', { status: 200 });
      },
    });

    const ccResp = await app.request(
      `/api/accounts/${accountId}/instances/inst-1/console-connections?region=ap-singapore-1`,
      { headers: { Cookie: cookie } },
      env,
    );
    expect(ccResp.status).toBe(200);
    const ccData = (await ccResp.json()) as { items: Array<{ id: string }>; cloudShellUrl: string };
    expect(ccData.items).toHaveLength(1);
    expect(ccData.cloudShellUrl).toContain('cloud.oracle.com');
  });
});
