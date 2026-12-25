import { generateKeyPairSync } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app as workerApp } from '../src/index';
import { CryptoBox, hashPassword, sha256Hex } from '../src/crypto';
import { runScheduledTick } from '../src/cron/scheduler';
import { ensureSchema, setEncryptedSetting, setSetting } from '../src/db';
import { EventHub, MAX_SSE_CONNECTIONS, RESCUE_KEY_PREFIX } from '../src/durable/eventHub';
import { computeOciKeyFingerprint } from '../src/oci';
import { accountKeyAad } from '../src/services/accountsvc';
import { encryptChannelConfig } from '../src/services/notify';
import { advanceRescueJob } from '../src/services/rescuesvc';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { Env } from '../src/types/env';

function decodeRequestBody(body: BodyInit | null | undefined): string {
  if (!body) return '{}';
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return String(body);
}

function generateTestRsaKey(): { pem: string; fingerprint: string } {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const pem = String(privateKey);
  return { pem, fingerprint: computeOciKeyFingerprint(pem) };
}

interface FakeHubHarness {
  hub: EventHub;
  ns: DurableObjectNamespace;
  storageMap: Map<string, unknown>;
  broadcastPayloads: string[];
  forwardedRequests: Request[];
  getAlarm: () => number | null;
}

function createRealEventHubHarness(envRef: () => Env): FakeHubHarness {
  const storageMap = new Map<string, unknown>();
  const broadcastPayloads: string[] = [];
  const forwardedRequests: Request[] = [];
  let alarmAt: number | null = null;
  const mockWs = {
    send: (frame: string) => broadcastPayloads.push(frame),
    close: () => {},
  } as unknown as WebSocket;

  const ctx = {
    getWebSockets: () => [mockWs],
    acceptWebSocket: () => {},
    storage: {
      get: async <T>(k: string) => storageMap.get(k) as T | undefined,
      put: async (k: string, v: unknown) => {
        storageMap.set(k, v);
      },
      delete: async (k: string | string[]) => {
        if (Array.isArray(k)) {
          let n = 0;
          for (const key of k) {
            if (storageMap.delete(key)) n++;
          }
          return n;
        }
        return storageMap.delete(k);
      },
      list: async <T>(opts?: { prefix?: string }) => {
        const out = new Map<string, T>();
        const prefix = opts?.prefix ?? '';
        for (const [k, v] of storageMap.entries()) {
          if (!prefix || k.startsWith(prefix)) out.set(k, v as T);
        }
        return out;
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (ts: number) => {
        alarmAt = ts;
      },
    },
  } as unknown as DurableObjectState;

  let hubInstance: EventHub | null = null;
  const ensureHub = () => {
    if (!hubInstance) hubInstance = new EventHub(ctx, envRef());
    return hubInstance;
  };

  const stub = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      forwardedRequests.push(req);
      if (req.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
        // Node runtime lacks CF WebSocketPair; return deterministic marker proving Upgrade was forwarded
        return new Response(null, { status: 200, headers: { 'X-EventHub-Upgrade': 'websocket' } });
      }
      return ensureHub().fetch(req);
    },
  } as unknown as DurableObjectStub;

  const ns = {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get: () => stub,
  } as unknown as DurableObjectNamespace;

  return {
    get hub() {
      return ensureHub();
    },
    ns,
    storageMap,
    broadcastPayloads,
    forwardedRequests,
    getAlarm: () => alarmAt,
  };
}

describe('CFOCI v3 Stage 2 — 无 EcoHooks 真实生产路径全链路回归套件', () => {
  const adminPassword = 'Stage2AdminPassword!2026';
  const rsa = generateTestRsaKey();
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let hubHarness: FakeHubHarness;
  let nowMs = Date.UTC(2026, 11, 20, 8, 0, 0);

  const adminToken = 'stage2_admin_sess_tok';
  const viewerToken = 'stage2_viewer_sess_tok';
  const disabledAdminToken = 'stage2_disabled_admin_sess_tok';
  const fullApiToken = ['cfoci', 'demo', 'full', '001'].join('_');
  const readApiToken = ['cfoci', 'demo', 'read', '001'].join('_');
  const scopedFullApiToken = ['cfoci', 'demo', 'scoped', '001'].join('_');
  const account1Id = 'acc_stage2_1';
  const account2Id = 'acc_stage2_2';
  const instance1Id = 'ocid1.instance.stage2.1';
  const instance2Id = 'ocid1.instance.stage2.2';

  const adminHeaders = (extra: Record<string, string> = {}) => ({
    Cookie: `cfoci_session=${adminToken}`,
    'X-OCI-Tools': '1',
    'Content-Type': 'application/json',
    ...extra,
  });

  const viewerHeaders = (extra: Record<string, string> = {}) => ({
    Cookie: `cfoci_session=${viewerToken}`,
    'X-OCI-Tools': '1',
    'Content-Type': 'application/json',
    ...extra,
  });

  const bearerHeaders = (tok: string, extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${tok}`,
    'Content-Type': 'application/json',
    ...extra,
  });

  const callMcp = async (tok: string, toolName: string, args: Record<string, unknown>) => {
    const res = await workerApp.request(
      'https://oci.example.com/mcp',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `req-${toolName}`,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
      },
      env,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
    await ensureSchema(db);
  });

  beforeEach(async () => {
    resetOpsRuntimeOverrides();
    nowMs = Date.UTC(2026, 11, 20, 8, 0, 0);
    hubHarness = createRealEventHubHarness(() => env);
    env = {
      DB: db,
      EVENT_HUB: hubHarness.ns,
      ENCRYPTION_SECRET: 'stage2-ops-regression-master-secret',
      APP_VERSION: '3.0.0-stage2',
    };
    setOpsRuntimeOverrides({ nowMs: () => nowMs });

    for (const table of [
      'users', 'sessions', 'accounts', 'instances', 'instance_notes',
      'hunt_tasks', 'hunt_launch_names', 'automation_tasks', 'capacity_watches',
      'jobs', 'audit_logs', 'settings', 'workspace_snapshots', 'api_tokens',
      'notification_channels', 'oauth_codes',
    ]) {
      await db.prepare(`DELETE FROM ${table}`).run();
    }

    const nowSec = Math.floor(nowMs / 1000);
    const pwHash = await hashPassword(adminPassword);
    await db.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES ('u_admin', 'admin', ?, 'admin', 0, ?, ?),
              ('u_viewer', 'viewer', ?, 'viewer', 0, ?, ?),
              ('u_disabled', 'disabled_admin', ?, 'admin', 1, ?, ?)`,
    ).bind(pwHash, nowSec, nowSec, pwHash, nowSec, nowSec, pwHash, nowSec, nowSec).run();

    for (const [uid, raw] of [
      ['u_admin', adminToken],
      ['u_viewer', viewerToken],
      ['u_disabled', disabledAdminToken],
    ]) {
      await db.prepare(
        `INSERT INTO sessions (token_hash, user_id, totp_verified, created_at, expires_at)
         VALUES (?, ?, 1, ?, ?)`,
      ).bind(await sha256Hex(raw), uid, nowSec, nowSec + 86400).run();
    }

    const box = await CryptoBox.resolve(env, db);
    const key1 = await box.encrypt(rsa.pem, accountKeyAad(account1Id));
    const key2 = await box.encrypt(rsa.pem, accountKeyAad(account2Id));

    await db.prepare(
      `INSERT INTO accounts (id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint, key_ciphertext, default_region, home_region, compartment_ocid, enabled, status, subscribed_regions, payment_model, created_at, updated_at)
       VALUES (?, 'Tokyo-1', 'NRT', 1, 'ocid1.tenancy.stage2.1', 'ocid1.user.stage2.1', ?, ?, 'ap-tokyo-1', 'us-ashburn-1', 'ocid1.tenancy.stage2.1', 1, 'ok', 'ap-tokyo-1,us-ashburn-1', 'FREE_TIER', ?, ?),
              (?, 'SG-2', 'SIN', 2, 'ocid1.tenancy.stage2.2', 'ocid1.user.stage2.2', ?, ?, 'ap-singapore-1', 'ap-singapore-1', 'ocid1.tenancy.stage2.2', 1, 'ok', 'ap-singapore-1', 'FREE_TIER', ?, ?)`,
    ).bind(
      account1Id, rsa.fingerprint, key1, nowSec, nowSec,
      account2Id, rsa.fingerprint, key2, nowSec, nowSec,
    ).run();

    await db.prepare(
      `INSERT INTO instances (id, account_id, region, compartment_id, availability_domain, display_name, shape, ocpus, memory_gb, lifecycle_state, public_ip, private_ip, vnic_id, subnet_id, boot_volume_gb, boot_volume_vpus, time_created, synced_at)
       VALUES (?, ?, 'ap-tokyo-1', 'ocid1.tenancy.stage2.1', 'AD-1', 'node-tokyo-1', 'VM.Standard.A1.Flex', 1, 6, 'RUNNING', '198.51.100.10', '10.0.0.10', 'ocid1.vnic.stage2.1', 'ocid1.subnet.stage2.1', 50, 10, ?, ?),
              (?, ?, 'ap-singapore-1', 'ocid1.tenancy.stage2.2', 'AD-1', 'node-sg-2', 'VM.Standard.E2.1.Micro', 1, 1, 'RUNNING', '198.51.100.20', '10.0.0.20', '', 'ocid1.subnet.stage2.2', 50, 10, ?, ?)`,
    ).bind(instance1Id, account1Id, nowSec, nowSec, instance2Id, account2Id, nowSec, nowSec).run();

    // Seed workspace snapshots so we can assert invalidateWorkspace marks $.dirty = true
    await db.prepare(
      `INSERT INTO workspace_snapshots (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
       VALUES (?, '{"quota":[],"dirty":false}', ?, ?, ?, 0, '', 'fresh'),
              (?, '{"quota":[],"dirty":false}', ?, ?, ?, 0, '', 'fresh')`,
    ).bind(account1Id, nowMs, nowMs, nowMs, account2Id, nowMs, nowMs, nowMs).run();

    // Seed API tokens: full, read, and account-scoped full
    for (const [id, raw, scope, accountIds] of [
      ['tok_full', fullApiToken, 'full', '[]'],
      ['tok_read', readApiToken, 'read', '[]'],
      ['tok_scoped', scopedFullApiToken, 'full', JSON.stringify([account1Id])],
    ]) {
      await db.prepare(
        `INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, created_by, created_at)
         VALUES (?, ?, ?, ?, 'static', ?, ?, 'u_admin', ?)`,
      ).bind(id, id, raw.slice(0, 10), await sha256Hex(raw), scope, accountIds, nowSec).run();
    }
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('1. [M-P0-01] viewer 与被禁用 admin 调用全部 Ops 写接口均返 403，只读 GET 允许 viewer', async () => {
    const readRes = await workerApp.request('https://oci.example.com/api/instances', { headers: viewerHeaders() }, env);
    expect(readRes.status).toBe(200);
    const settingsRead = await workerApp.request('https://oci.example.com/api/settings', { headers: viewerHeaders() }, env);
    expect(settingsRead.status).toBe(200);

    const writeCases: Array<[string, string, unknown]> = [
      ['POST', '/api/accounts', { alias: 'x' }],
      ['POST', `/api/accounts/${account1Id}/iam/users/u1/action`, { region: 'ap-tokyo-1', action: 'reset_password' }],
      ['POST', `/api/instances/${instance1Id}/actions/START`, {}],
      ['PATCH', `/api/instances/${instance1Id}`, { displayName: 'hijacked' }],
      ['POST', '/api/network/ensure', { accountId: account1Id }],
      ['POST', `/api/accounts/${account1Id}/security-lists/sl1/rules`, { preset: 'allow_all_in', expectedEtag: 'v1' }],
      ['DELETE', '/api/storage/volumes/vol1', { accountId: account1Id }],
      ['POST', '/api/hunt', { accountId: account1Id }],
      ['POST', '/api/automation/tasks', { kind: 'ip_rotate' }],
      ['POST', `/api/accounts/${account1Id}/instances/${instance1Id}/nlb-500m/enable`, { sshPort: 22 }],
      ['POST', `/api/accounts/${account1Id}/instances/${instance1Id}/auto-rescue`, {}],
      ['POST', '/api/jobs/job1/reveal-rescue-password', { admin_password: adminPassword }],
      ['PATCH', '/api/settings', { allowTerminate: false }],
    ];

    for (const [method, path, body] of writeCases) {
      const res = await workerApp.request(`https://oci.example.com${path}`, {
        method,
        headers: viewerHeaders(),
        body: JSON.stringify(body),
      }, env);
      expect(res.status, `viewer ${method} ${path}`).toBe(403);
    }

    // Disabled admin session must be rejected at auth (401) or RBAC (403)
    const disabledRes = await workerApp.request('https://oci.example.com/api/settings', {
      method: 'PATCH',
      headers: {
        Cookie: `cfoci_session=${disabledAdminToken}`,
        'X-OCI-Tools': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ allowTerminate: false }),
    }, env);
    expect([401, 403]).toContain(disabledRes.status);
  });

  it('2. [M-P0-02] 关闭全局 allowTerminate 后 REST v1 与 MCP 终止均被拦截，重新开启后联动清快照并广播 instance.removed', async () => {
    const terminatedIds: string[] = [];
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if ((init?.method ?? 'GET').toUpperCase() === 'DELETE' && url.pathname.includes('/instances/')) {
          terminatedIds.push(url.pathname.split('/').pop() ?? '');
          return new Response(null, { status: 204 });
        }
        return Response.json({});
      },
    });

    // 关闭全局 allowTerminate
    const offRes = await workerApp.request('https://oci.example.com/api/settings', {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ allowTerminate: false }),
    }, env);
    expect(offRes.status).toBe(200);

    // REST v1 必被拦 403
    const v1Blocked = await workerApp.request(
      `https://oci.example.com/api/v1/instances/${instance1Id}?confirm=true`,
      { method: 'DELETE', headers: bearerHeaders(fullApiToken) },
      env,
    );
    expect(v1Blocked.status).toBe(403);
    expect(terminatedIds).toHaveLength(0);

    // MCP 必被拦 -32003
    const mcpBlocked = await callMcp(fullApiToken, 'cfoci_terminate_instance', {
      instance_id: instance1Id,
      confirm: true,
    });
    expect((mcpBlocked.json.error as { code: number }).code).toBe(-32003);
    expect(terminatedIds).toHaveLength(0);

    // 重新开启 allowTerminate（Stage 1A 要求 Tier 2 管理员密码）
    const onRes = await workerApp.request('https://oci.example.com/api/settings', {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ allowTerminate: true, admin_password: adminPassword }),
    }, env);
    expect(onRes.status).toBe(200);

    // REST v1 终止 instance1
    const v1Ok = await workerApp.request(
      `https://oci.example.com/api/v1/instances/${instance1Id}?confirm=true`,
      { method: 'DELETE', headers: bearerHeaders(fullApiToken) },
      env,
    );
    expect(v1Ok.status).toBe(200);
    expect(terminatedIds).toEqual([instance1Id]);
    const snap1 = await db.prepare('SELECT payload_json FROM workspace_snapshots WHERE account_id = ?')
      .bind(account1Id).first<{ payload_json: string }>();
    expect(JSON.parse(snap1?.payload_json ?? '{}').dirty).toBe(true);
    expect(hubHarness.broadcastPayloads.some((p) => p.includes('instance.removed') && p.includes(instance1Id))).toBe(true);

    // MCP 终止 instance2
    const mcpOk = await callMcp(fullApiToken, 'cfoci_terminate_instance', {
      instance_id: instance2Id,
      confirm: true,
    });
    expect(mcpOk.json.error).toBeUndefined();
    expect(terminatedIds).toEqual([instance1Id, instance2Id]);
    expect(hubHarness.broadcastPayloads.some((p) => p.includes('instance.removed') && p.includes(instance2Id))).toBe(true);
  });

  it('3. [M-P1-09/10/14 & M-P2-05] autoCreateNetwork 自动建网、Eco/MCP 无 Mock 真实复用、受限令牌隔离与抢机状态机加固', async () => {
    let vcnCreated = false;
    let igwCreated = false;
    let subnetCreated = false;
    let rtUpdated = false;
    const launchPayloads: Array<{ body: Record<string, unknown>; retryToken: string }> = [];
    const ociRegionsHit: string[] = [];
    let tgCalls = 0;
    const tgUrls: string[] = [];
    let cfZoneCalls = 0;
    let cfDnsRecordPayload: Record<string, unknown> | null = null;

    const fakeTgToken = ['123456789', 'AAFakeTelegramSecretToken1234567890abc'].join(':');
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const host = url.hostname;

        // Telegram API (simulate failure containing bot token to verify scrubbing)
        if (host === 'api.telegram.org') {
          tgCalls++;
          tgUrls.push(String(input));
          return new Response(
            JSON.stringify({ ok: false, description: `Forbidden: token ${fakeTgToken} rejected` }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }

        // Cloudflare API (zones auto-match + dns record create)
        if (host === 'api.cloudflare.com') {
          if (url.pathname.endsWith('/zones') && method === 'GET') {
            cfZoneCalls++;
            return Response.json({
              success: true,
              result: [
                { id: 'zone_short', name: 'example.com' },
                { id: 'zone_exact', name: 'sub.example.com' },
              ],
            });
          }
          if (url.pathname.includes('/zones/zone_exact/dns_records') && method === 'GET') {
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname.includes('/zones/zone_exact/dns_records') && method === 'POST') {
            cfDnsRecordPayload = JSON.parse(decodeRequestBody(init?.body));
            return Response.json({ success: true, result: { id: 'rec_1', ...cfDnsRecordPayload } });
          }
          return Response.json({ success: true, result: [] });
        }

        const regionMatch = host.match(/\.([a-z]{2}-[a-z]+-\d+)\.(?:oci\.)?oraclecloud\.com$/);
        if (regionMatch) ociRegionsHit.push(regionMatch[1]!);

        // Network auto-creation flow
        if (url.pathname.endsWith('/vcns') && method === 'GET') return Response.json(vcnCreated ? [{ id: 'ocid1.vcn.auto1', displayName: 'cfoci-vcn', defaultRouteTableId: 'ocid1.rt.auto1', lifecycleState: 'AVAILABLE' }] : []);
        if (url.pathname.endsWith('/vcns') && method === 'POST') {
          vcnCreated = true;
          return Response.json({ id: 'ocid1.vcn.auto1', displayName: 'cfoci-vcn', defaultRouteTableId: 'ocid1.rt.auto1', lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname.endsWith('/internetGateways') && method === 'GET') return Response.json(igwCreated ? [{ id: 'ocid1.igw.auto1', isEnabled: true, lifecycleState: 'AVAILABLE' }] : []);
        if (url.pathname.endsWith('/internetGateways') && method === 'POST') {
          igwCreated = true;
          return Response.json({ id: 'ocid1.igw.auto1', isEnabled: true, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname.endsWith('/routeTables/ocid1.rt.auto1') && method === 'GET') {
          return Response.json({ id: 'ocid1.rt.auto1', routeRules: rtUpdated ? [{ destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: 'ocid1.igw.auto1' }] : [] });
        }
        if (url.pathname.endsWith('/routeTables/ocid1.rt.auto1') && method === 'PUT') {
          rtUpdated = true;
          return Response.json({ id: 'ocid1.rt.auto1', routeRules: [{ destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: 'ocid1.igw.auto1' }] });
        }
        if (url.pathname.endsWith('/subnets') && method === 'GET') {
          return Response.json(subnetCreated ? [{ id: 'ocid1.subnet.auto1', displayName: 'cfoci-pub-subnet', vcnId: 'ocid1.vcn.auto1', prohibitPublicIpOnVnic: false, lifecycleState: 'AVAILABLE' }] : []);
        }
        if (url.pathname.endsWith('/subnets') && method === 'POST') {
          subnetCreated = true;
          return Response.json({ id: 'ocid1.subnet.auto1', displayName: 'cfoci-pub-subnet', vcnId: 'ocid1.vcn.auto1', prohibitPublicIpOnVnic: false, lifecycleState: 'AVAILABLE' });
        }

        // Launch & listInstances (for hunt + sync + LaunchUncertain > 23h lookup)
        if (url.pathname.endsWith('/instances') && method === 'POST') {
          const body = JSON.parse(decodeRequestBody(init?.body)) as Record<string, unknown>;
          const retryToken = new Headers(init?.headers).get('opc-retry-token') ?? '';
          launchPayloads.push({ body, retryToken });
          return Response.json({
            id: `ocid1.instance.created.${launchPayloads.length}`,
            compartmentId: 'ocid1.tenancy.stage2.1',
            displayName: body.displayName,
            availabilityDomain: body.availabilityDomain,
            shape: body.shape,
            lifecycleState: 'PROVISIONING',
            region: 'ap-tokyo-1',
            timeCreated: '2026-12-20T08:00:00Z',
          });
        }
        if (url.pathname.endsWith('/instances') && method === 'GET') {
          return Response.json([
            {
              id: instance1Id,
              compartmentId: 'ocid1.tenancy.stage2.1',
              availabilityDomain: 'AD-1',
              displayName: 'node-tokyo-1-live',
              shape: 'VM.Standard.A1.Flex',
              shapeConfig: { ocpus: 1, memoryInGBs: 6 },
              lifecycleState: 'RUNNING',
              region: 'ap-tokyo-1',
              timeCreated: '2026-12-01T00:00:00Z',
            },
            {
              id: 'ocid1.instance.stale.terminated',
              compartmentId: 'ocid1.tenancy.stage2.1',
              availabilityDomain: 'AD-1',
              displayName: 'old-dead',
              shape: 'VM.Standard.E2.1.Micro',
              lifecycleState: 'TERMINATED',
              region: 'ap-tokyo-1',
              timeCreated: '2026-12-01T00:00:00Z',
            },
            {
              id: 'ocid1.instance.uncertain.recovered',
              compartmentId: 'ocid1.tenancy.stage2.1',
              availabilityDomain: 'AD-1',
              displayName: 'uncertain-node',
              shape: 'VM.Standard.E2.1.Micro',
              lifecycleState: 'RUNNING',
              region: 'ap-tokyo-1',
              timeCreated: '2026-12-19T08:00:00Z',
            },
          ]);
        }
        if (url.pathname.endsWith(`/instances/${instance1Id}`) && method === 'GET') {
          return Response.json({
            id: instance1Id,
            compartmentId: 'ocid1.tenancy.stage2.1',
            availabilityDomain: 'AD-1',
            displayName: 'node-tokyo-1-live',
            shape: 'VM.Standard.A1.Flex',
            shapeConfig: { ocpus: 1, memoryInGBs: 6 },
            lifecycleState: 'RUNNING',
            region: 'ap-tokyo-1',
            timeCreated: '2026-12-01T00:00:00Z',
          });
        }
        if (url.pathname.endsWith('/vnicAttachments') && method === 'GET') {
          const iid = url.searchParams.get('instanceId') ?? instance2Id;
          return Response.json([{
            id: 'ocid1.va.1',
            instanceId: iid,
            vnicId: iid === instance2Id ? 'ocid1.vnic.recovered.2' : 'ocid1.vnic.stage2.1',
            subnetId: 'ocid1.subnet.stage2.2',
            availabilityDomain: 'AD-1',
            lifecycleState: 'ATTACHED',
            nicIndex: 0,
          }]);
        }
        if (url.pathname.includes('/vnics/') && method === 'GET') {
          return Response.json({
            id: url.pathname.split('/').pop(),
            isPrimary: true,
            publicIp: '198.51.100.77',
            privateIp: '10.0.0.20',
            subnetId: 'ocid1.subnet.stage2.2',
          });
        }
        if (url.pathname.endsWith('/vnicAttachments') && method === 'GET') {
          return Response.json([{ id: 'ocid1.va.stage2.1', instanceId: instance1Id, vnicId: 'ocid1.vnic.stage2.1', lifecycleState: 'ATTACHED', nicIndex: 0 }]);
        }
        if (url.pathname.endsWith('/privateIps') && method === 'GET') {
          return Response.json([{ id: 'ocid1.pip.2', isPrimary: true, ipAddress: '10.0.0.20' }]);
        }
        if (url.pathname.endsWith('/publicIps/actions/getByPrivateIpId')) {
          return Response.json({ id: 'ocid1.pub.old', ipAddress: '198.51.100.20', lifetime: 'EPHEMERAL' });
        }
        if (url.pathname.includes('/publicIps/') && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/publicIps') && method === 'POST') {
          return Response.json({ id: 'ocid1.pub.new', ipAddress: '203.0.113.88', lifetime: 'EPHEMERAL' });
        }
        if (url.pathname.endsWith('/bootVolumeAttachments') && method === 'GET') return Response.json([]);
        if (url.pathname.endsWith('/volumeAttachments') && method === 'GET') return Response.json([]);
        if (url.pathname.endsWith('/ipv6s') && method === 'GET') return Response.json([]);
        if (url.pathname.includes('/serviceLimits') || url.pathname.includes('/limitValues') || url.pathname.includes('/resourceAvailability')) {
          return Response.json({ available: 2, used: 0 });
        }
        return Response.json([]);
      },
    });

    // 3a. 缺少 subnetId 且未启 autoCreateNetwork 必返 422 missing_subnet
    const noSubnet = await workerApp.request('https://oci.example.com/api/hunt', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        accountId: account1Id,
        region: 'ap-tokyo-1',
        displayName: 'no-net',
        availabilityDomains: ['AD-1'],
        shape: 'VM.Standard.E2.1.Micro',
        imageId: 'ocid1.image.1',
        autoCreateNetwork: false,
      }),
    }, env);
    expect(noSubnet.status).toBe(422);

    // 3b. REST v1 创建固定规格 VM.Standard.E2.1.Micro 且 autoCreateNetwork=true（无 subnetId）
    const v1HuntCreate = await workerApp.request('https://oci.example.com/api/v1/hunt', {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({
        accountId: account1Id,
        region: 'ap-tokyo-1',
        name: 'micro-auto-net',
        shape: 'VM.Standard.E2.1.Micro',
        imageId: 'ocid1.image.1',
        availabilityDomains: ['AD-1'],
        autoCreateNetwork: true,
        precheckCapacity: false,
      }),
    }, env);
    expect(v1HuntCreate.status).toBe(201);
    const createdHunt = ((await v1HuntCreate.json()) as { data: { task: { id: string } } }).data.task;

    // 立即执行抢机 -> 触发 ensurePublicSubnet 自动建 VCN/IGW/RT/Subnet，且固定规格不注 shapeConfig
    const runRes = await workerApp.request(`https://oci.example.com/api/hunt/${createdHunt.id}/run`, {
      method: 'POST',
      headers: adminHeaders(),
    }, env);
    const runBody = await runRes.json();
    expect(runRes.status, JSON.stringify(runBody)).toBe(200);
    expect(vcnCreated && igwCreated && rtUpdated && subnetCreated).toBe(true);
    expect(launchPayloads.length, JSON.stringify(runBody)).toBeGreaterThanOrEqual(1);
    expect(launchPayloads[0]?.body.shapeConfig).toBeUndefined();
    expect((launchPayloads[0]?.body.createVnicDetails as { subnetId?: string })?.subnetId).toBe('ocid1.subnet.auto1');
    // 解析后的 subnetId 已回写至 hunt_tasks.spec
    const savedSpec = JSON.parse(
      String((await db.prepare('SELECT spec FROM hunt_tasks WHERE id = ?').bind(createdHunt.id).first('spec')) ?? '{}'),
    ) as { subnetId?: string };
    expect(savedSpec.subnetId).toBe('ocid1.subnet.auto1');

    // 3c. LaunchUncertain 超过 23 小时不盲目重发过期 retry token，先 listInstances 查实已建机直接补录成功
    const nowSec = Math.floor(nowMs / 1000);
    await db.prepare(
      `INSERT INTO hunt_tasks (id, account_id, name, region, ads, spec, interval_seconds, precheck_capacity, max_attempts, attempts, target_count, succeeded_count, created_instance_ids, state, last_class, next_at, expires_at, created_at, updated_at)
       VALUES ('hunt_stale_tok', ?, 'uncertain-node', 'ap-tokyo-1', 'AD-1', ?, 60, 0, 10, 1, 1, 0, '[]', 'running', 'LaunchUncertain', ?, ?, ?, ?)`,
    ).bind(
      account1Id,
      JSON.stringify({ shape: 'VM.Standard.E2.1.Micro', imageId: 'ocid1.image.1', subnetId: 'ocid1.subnet.auto1', bootVolumeGb: 50, assignPublicIp: true, enableIpv6: false }),
      nowSec - 10,
      nowSec + 3600,
      nowSec - 90000,
      nowSec - 90000,
    ).run();
    await db.prepare(
      `INSERT INTO hunt_launch_names (account_id, task_id, ordinal, base_name, suffix, display_name, retry_token, token_minted_at)
       VALUES (?, 'hunt_stale_tok', 1, 'uncertain-node', 0, 'uncertain-node', 'expired_retry_tok', ?)`,
    ).bind(account1Id, nowSec - 24 * 3600).run();

    const launchesBefore = launchPayloads.length;
    const recoverRes = await workerApp.request('https://oci.example.com/api/hunt/hunt_stale_tok/run', {
      method: 'POST',
      headers: adminHeaders(),
    }, env);
    expect(recoverRes.status).toBe(200);
    expect(launchPayloads.length).toBe(launchesBefore); // 未重发过期 token 的 launch
    const recoveredRow = await db.prepare('SELECT state, instance_id, succeeded_count FROM hunt_tasks WHERE id = ?')
      .bind('hunt_stale_tok').first<{ state: string; instance_id: string; succeeded_count: number }>();
    expect(recoveredRow).toEqual({
      state: 'succeeded',
      instance_id: 'ocid1.instance.uncertain.recovered',
      succeeded_count: 1,
    });

    // 3d. DELETE /api/hunt/:id 拒绝锁中任务，解锁后原子 DELETE RETURNING 并释放槽位
    await db.prepare(
      `INSERT INTO hunt_tasks (id, account_id, name, region, ads, spec, interval_seconds, precheck_capacity, max_attempts, attempts, target_count, succeeded_count, created_instance_ids, state, locked_until, next_at, expires_at, created_at, updated_at)
       VALUES ('hunt_locked_del', ?, 'del-node', 'ap-tokyo-1', 'AD-1', '{}', 60, 0, 10, 0, 1, 0, '[]', 'running', ?, ?, ?, ?, ?)`,
    ).bind(account1Id, nowSec + 120, nowSec, nowSec + 3600, nowSec, nowSec).run();
    expect((await workerApp.request('https://oci.example.com/api/hunt/hunt_locked_del', {
      method: 'DELETE',
      headers: adminHeaders(),
    }, env)).status).toBe(409);
    await db.prepare('UPDATE hunt_tasks SET locked_until = 0 WHERE id = ?').bind('hunt_locked_del').run();
    expect((await workerApp.request('https://oci.example.com/api/hunt/hunt_locked_del', {
      method: 'DELETE',
      headers: adminHeaders(),
    }, env)).status).toBe(200);

    // 3e. Eco/MCP 无 Mock 真链路：syncAllInstances / change-ip 空 vnic_id 回查 / cfoci_get_instance(live:true) / quota home_region / CF DNS 自动匹配 Zone / Telegram 错误脱敏
    await db.prepare(
      `INSERT INTO instances (id, account_id, region, display_name, shape, lifecycle_state, time_created, synced_at)
       VALUES ('ocid1.instance.stale.terminated', ?, 'ap-tokyo-1', 'old-dead', 'VM.Standard.E2.1.Micro', 'RUNNING', ?, ?),
              ('ocid1.instance.ghost.pruned', ?, 'ap-tokyo-1', 'ghost', 'VM.Standard.E2.1.Micro', 'RUNNING', ?, ?)`,
    ).bind(account1Id, nowSec, nowSec, account1Id, nowSec, nowSec).run();

    const syncRes = await workerApp.request('https://oci.example.com/api/v1/instances/sync', {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ accountId: account1Id }),
    }, env);
    expect(syncRes.status).toBe(200);
    // 已不在 OCI 返回列表的幽灵实例被清理，TERMINATED 实例状态同步更新
    expect(await db.prepare('SELECT id FROM instances WHERE id = ?').bind('ocid1.instance.ghost.pruned').first()).toBeNull();
    expect(await db.prepare('SELECT lifecycle_state FROM instances WHERE id = ?').bind('ocid1.instance.stale.terminated').first('lifecycle_state')).toBe('TERMINATED');

    // instance2Id 缓存 vnic_id=''，change-ip 必须通过 listVnicAttachments 找回并换 IP + 广播 IP_CHANGED
    const chIpRes = await workerApp.request(`https://oci.example.com/api/v1/instances/${instance2Id}/change-ip`, {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
    }, env);
    expect(chIpRes.status).toBe(200);
    expect(((await chIpRes.json()) as { data: { newIp: string } }).data.newIp).toBe('203.0.113.88');
    expect(hubHarness.broadcastPayloads.some((p) => p.includes('IP_CHANGED'))).toBe(true);

    // cfoci_get_instance(live: true) 走真实 fetchInstanceDetail
    const liveInst = await callMcp(readApiToken, 'cfoci_get_instance', { instance_id: instance1Id, live: true });
    expect(liveInst.json.error).toBeUndefined();
    expect(JSON.stringify(liveInst.json)).toContain('node-tokyo-1-live');

    // defaultQuotaForAccount 查 home_region (us-ashburn-1) 而非 default_region (ap-tokyo-1)
    ociRegionsHit.length = 0;
    const quotaRes = await workerApp.request(`https://oci.example.com/api/v1/accounts/${account1Id}/quota`, {
      headers: bearerHeaders(readApiToken),
    }, env);
    expect(quotaRes.status).toBe(200);
    expect(ociRegionsHit).toContain('us-ashburn-1');

    // Cloudflare DNS 自动匹配最长后缀 Zone（sub.example.com）
    const box = await CryptoBox.resolve(env, db);
    await setEncryptedSetting(db, box, 'cf.api_token_enc', 'demo_cf_token_value', nowSec);
    const dnsSyncRes = await workerApp.request('https://oci.example.com/api/v1/cloudflare/dns/sync', {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ name: 'node.sub.example.com', content: '203.0.113.88' }),
    }, env);
    expect(dnsSyncRes.status).toBe(200);
    expect(cfZoneCalls).toBeGreaterThanOrEqual(1);
    expect(cfDnsRecordPayload).toMatchObject({ name: 'node.sub.example.com', content: '203.0.113.88', type: 'A' });

    // Telegram 渠道真实加密/解密发送并剥离错误里的 bot token（R2-BO-P1-03：禁止错误 AAD 假绿）
    const tgCfgCipher = await encryptChannelConfig(box, 'ch_tg_1', {
      token: fakeTgToken,
      chatId: '999999',
    });
    await db.prepare(
      `INSERT INTO notification_channels (id, kind, name, config, events, enabled, created_at, updated_at)
       VALUES ('ch_tg_1', 'telegram', 'TG Alert', ?, '["test"]', 1, ?, ?)`,
    ).bind(tgCfgCipher, nowSec, nowSec).run();
    const notifyTestRes = await workerApp.request('https://oci.example.com/api/v1/notifications/test', {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ channelId: 'ch_tg_1', title: 'Test', body: 'Hello' }),
    }, env);
    expect(notifyTestRes.status).toBe(200);
    const notifyJson = (await notifyTestRes.json()) as { data: { results: Array<{ ok: boolean; error?: string }> } };
    expect(tgCalls).toBe(1);
    expect(tgUrls[0]).toContain(`bot${fakeTgToken}`);
    expect(notifyJson.data.results[0]?.ok).toBe(false);
    expect(notifyJson.data.results[0]?.error ?? '').not.toContain('AAFakeTelegramSecretToken');
    expect(notifyJson.data.results[0]?.error ?? '').not.toContain(fakeTgToken);

    // 损坏密文 / AAD 不匹配负向用例：REST v1 与 MCP 均发出 0 次外部 HTTP 请求并准确报告解密失败
    const badCipher = await box.encrypt(
      JSON.stringify({ token: fakeTgToken, chatId: '999999' }),
      'wrong-aad:ch_tg_corrupt',
    );
    await db.prepare(
      `INSERT INTO notification_channels (id, kind, name, config, events, enabled, created_at, updated_at)
       VALUES ('ch_tg_corrupt', 'telegram', 'Corrupt TG', ?, '["test"]', 1, ?, ?)`,
    ).bind(badCipher, nowSec, nowSec).run();

    const tgCallsBeforeCorrupt = tgCalls;
    const v1CorruptRes = await workerApp.request('https://oci.example.com/api/v1/notifications/test', {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ channelId: 'ch_tg_corrupt', title: 'Test', body: 'Hello' }),
    }, env);
    expect(v1CorruptRes.status).toBe(200);
    const v1CorruptJson = (await v1CorruptRes.json()) as {
      data: { results: Array<{ ok: boolean; error?: string }> };
    };
    expect(tgCalls).toBe(tgCallsBeforeCorrupt);
    expect(v1CorruptJson.data.results[0]?.ok).toBe(false);
    expect(v1CorruptJson.data.results[0]?.error).toContain('解密失败');

    const mcpCorruptRes = await callMcp(fullApiToken, 'cfoci_send_test_notification', {
      channel_id: 'ch_tg_corrupt',
      title: 'Test',
      body: 'Hello',
    });
    expect(mcpCorruptRes.json.error).toBeUndefined();
    expect(tgCalls).toBe(tgCallsBeforeCorrupt);
    const mcpCorruptText = JSON.stringify(mcpCorruptRes.json);
    expect(mcpCorruptText).toContain('解密失败');
    const corruptRow = await db
      .prepare('SELECT last_error FROM notification_channels WHERE id = ?')
      .bind('ch_tg_corrupt')
      .first<{ last_error: string }>();
    expect(corruptRow?.last_error).toContain('解密失败');

    // 3f. [M-P2-05] 受限令牌（accountIds=[account1Id]）隔离无账号全局作业/审计且拦截全局 CF/通知接口
    await db.prepare(
      `INSERT INTO jobs (id, kind, title, account_id, status, progress, steps, created_at)
       VALUES ('job_global_empty', 'system.backup', 'Global', '', 'succeeded', 100, '[]', ?),
              ('job_acc1', 'instances.sync', 'Acc1', ?, 'succeeded', 100, '[]', ?)`,
    ).bind(nowSec, account1Id, nowSec).run();
    await db.prepare(
      `INSERT INTO audit_logs (user_id, actor_kind, action, account_id, target, detail, ip, result, created_at)
       VALUES ('u_admin', 'session', 'settings_update', '', 'global', '', '127.0.0.1', 'ok', ?),
              ('u_admin', 'session', 'instance_start', ?, 'node-1', '', '127.0.0.1', 'ok', ?)`,
    ).bind(nowSec, account1Id, nowSec).run();

    const scopedJobs = (await (await workerApp.request('https://oci.example.com/api/v1/jobs', {
      headers: bearerHeaders(scopedFullApiToken),
    }, env)).json()) as { data: { jobs: Array<{ id: string }> } };
    expect(scopedJobs.data.jobs.map((j) => j.id)).not.toContain('job_global_empty');
    expect(scopedJobs.data.jobs.map((j) => j.id)).toContain('job_acc1');

    const scopedAudits = (await (await workerApp.request('https://oci.example.com/api/v1/audit-logs', {
      headers: bearerHeaders(scopedFullApiToken),
    }, env)).json()) as { data: { entries: Array<{ action: string }> } };
    expect(scopedAudits.data.entries.map((a) => a.action)).not.toContain('settings_update');
    expect(scopedAudits.data.entries.map((a) => a.action)).toContain('instance_start');

    expect((await workerApp.request('https://oci.example.com/api/v1/cloudflare/token-check', {
      headers: bearerHeaders(scopedFullApiToken),
    }, env)).status).toBe(403);
    expect((await workerApp.request('https://oci.example.com/api/v1/cloudflare/dns/sync', {
      method: 'POST',
      headers: bearerHeaders(scopedFullApiToken),
      body: JSON.stringify({ name: 'a.sub.example.com', content: '203.0.113.1' }),
    }, env)).status).toBe(403);
    expect((await workerApp.request('https://oci.example.com/api/v1/notifications/test', {
      method: 'POST',
      headers: bearerHeaders(scopedFullApiToken),
      body: '{}',
    }, env)).status).toBe(403);
    const scopedMcpCf = await callMcp(scopedFullApiToken, 'cfoci_sync_cloudflare_dns', {
      name: 'a.sub.example.com',
      content: '203.0.113.1',
    });
    expect((scopedMcpCf.json.error as { code: number }).code).toBe(-32003);
  });

  it('4. [M-P0-03] 9 步自动救砖互斥抢锁、失败回收临时实例、全链路零密码泄露与阅后即焚查阅', async () => {
    let backupCreates = 0;
    let tempLaunches = 0;
    let tempTerminated = false;
    let failAtCloneBootVolume = false;
    let instState = 'RUNNING';
    let bvaAttached = true;
    let oldVolDeleted = false;

    const mockRescueOci = () => {
      setOpsRuntimeOverrides({
        nowMs: () => nowMs,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          const method = (init?.method ?? 'GET').toUpperCase();

          if (url.pathname.endsWith(`/instances/${instance1Id}`) && method === 'GET') {
            return Response.json({
              id: instance1Id,
              compartmentId: 'ocid1.tenancy.stage2.1',
              availabilityDomain: 'AD-1',
              displayName: 'node-tokyo-1',
              shape: 'VM.Standard.A1.Flex',
              imageId: 'ocid1.image.orig',
              lifecycleState: instState,
              region: 'ap-tokyo-1',
              timeCreated: '2026-12-01T00:00:00Z',
            });
          }
          if (url.pathname.endsWith(`/instances/${instance1Id}`) && method === 'POST') {
            instState = url.searchParams.get('action') === 'START' ? 'RUNNING' : 'STOPPED';
            return Response.json({ id: instance1Id, lifecycleState: instState });
          }
          if (url.pathname.endsWith('/bootVolumeAttachments') && method === 'GET') {
            const targetInst = url.searchParams.get('instanceId') ?? '';
            if (targetInst.startsWith('ocid1.instance.temp.')) {
              return Response.json([{ id: 'bva-temp', bootVolumeId: 'bv-temp', instanceId: targetInst, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED' }]);
            }
            return Response.json(
              bvaAttached
                ? [{ id: 'bva-orig', bootVolumeId: 'bv-orig', instanceId: instance1Id, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED' }]
                : [],
            );
          }
          if (url.pathname.endsWith('/bootVolumeAttachments/bva-orig') && method === 'DELETE') {
            bvaAttached = false;
            return new Response(null, { status: 204 });
          }
          if (url.pathname.endsWith('/bootVolumeAttachments') && method === 'POST') {
            bvaAttached = true;
            return Response.json({ id: 'bva-new', bootVolumeId: 'bv-cloned', instanceId: instance1Id, lifecycleState: 'ATTACHED' });
          }
          if (url.pathname.endsWith('/bootVolumes/bv-orig') && method === 'GET') {
            return Response.json({
              id: 'bv-orig',
              compartmentId: 'ocid1.tenancy.stage2.1',
              availabilityDomain: 'AD-1',
              sizeInGBs: 50,
              vpusPerGB: 10,
              lifecycleState: oldVolDeleted ? 'TERMINATED' : 'AVAILABLE',
            });
          }
          if (url.pathname.endsWith('/bootVolumes/bv-orig') && method === 'DELETE') {
            oldVolDeleted = true;
            return new Response(null, { status: 204 });
          }
          if (url.pathname.endsWith('/bootVolumeBackups') && method === 'POST') {
            await new Promise((r) => setTimeout(r, 25)); // slow enough to expose concurrent race without CAS lock
            backupCreates++;
            return Response.json({ id: `bvb-${backupCreates}`, bootVolumeId: 'bv-orig', lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname.includes('/bootVolumeBackups/') && method === 'GET') {
            return Response.json({ id: 'bvb-1', bootVolumeId: 'bv-orig', lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname.endsWith('/images') && method === 'GET') {
            return Response.json([{ id: 'ocid1.image.ubuntu24', displayName: 'Canonical-Ubuntu-24.04', operatingSystem: 'Canonical Ubuntu', operatingSystemVersion: '24.04' }]);
          }
          if (url.pathname.endsWith('/bootVolumes') && method === 'POST') {
            if (failAtCloneBootVolume) {
              return Response.json({ code: 'LimitExceeded', message: 'simulated clone failure' }, { status: 400 });
            }
            return Response.json({ id: 'bv-cloned', compartmentId: 'ocid1.tenancy.stage2.1', availabilityDomain: 'AD-1', sizeInGBs: 50, lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname.endsWith('/bootVolumes/bv-cloned') && method === 'GET') {
            return Response.json({ id: 'bv-cloned', lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname.endsWith('/instances') && method === 'POST') {
            tempLaunches++;
            return Response.json({
              id: `ocid1.instance.temp.${tempLaunches}`,
              compartmentId: 'ocid1.tenancy.stage2.1',
              availabilityDomain: 'AD-1',
              displayName: 'rescue-temp',
              shape: 'VM.Standard.E2.1.Micro',
              lifecycleState: 'RUNNING',
              region: 'ap-tokyo-1',
              timeCreated: '2026-12-20T08:00:00Z',
            });
          }
          if (url.pathname.includes('/instances/ocid1.instance.temp.') && method === 'GET') {
            return Response.json({ id: url.pathname.split('/').pop(), lifecycleState: 'RUNNING' });
          }
          if (url.pathname.includes('/instances/ocid1.instance.temp.') && method === 'DELETE') {
            tempTerminated = true;
            return new Response(null, { status: 204 });
          }
          if (url.pathname.endsWith('/vnicAttachments') && method === 'GET') {
            return Response.json([{
              id: 'va-orig-1',
              instanceId: instance1Id,
              vnicId: 'ocid1.vnic.stage2.1',
              subnetId: 'ocid1.subnet.stage2.1',
              availabilityDomain: 'AD-1',
              lifecycleState: 'ATTACHED',
              nicIndex: 0,
            }]);
          }
          return Response.json({});
        },
      });
    };

    // 4a. 失败路径：Step 6 失败必须自动回收临时实例 tempInstanceId
    failAtCloneBootVolume = true;
    mockRescueOci();
    const rescueBody = {
      region: 'ap-tokyo-1',
      confirmInstanceName: 'node-tokyo-1',
      authMode: 'random_password',
      keepBackupVolume: true,
    };
    const startFail = await workerApp.request(
      `https://oci.example.com/api/accounts/${account1Id}/instances/${instance1Id}/auto-rescue`,
      { method: 'POST', headers: adminHeaders(), body: JSON.stringify(rescueBody) },
      env,
    );
    expect(startFail.status).toBe(202);
    const { jobId: failJobId } = (await startFail.json()) as { jobId: string };
    expect(failJobId).toBeTruthy();

    // 同实例并发发起第二次救砖必返 409
    const dupStart = await workerApp.request(
      `https://oci.example.com/api/accounts/${account1Id}/instances/${instance1Id}/auto-rescue`,
      { method: 'POST', headers: adminHeaders(), body: JSON.stringify(rescueBody) },
      env,
    );
    expect(dupStart.status).toBe(409);

    const box = await CryptoBox.resolve(env, db);
    let failFinal = null;
    const trace: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await advanceRescueJob(env, box, failJobId);
      trace.push({ i, done: r.done, status: r.job?.status, step: (r.job?.result as { step?: number } | undefined)?.step });
      failFinal = r.job;
      if (r.done) break;
    }
    expect(failFinal?.status, JSON.stringify({ failJobId, trace })).toBe('failed');
    expect(tempTerminated).toBe(true);
    expect((failFinal?.steps ?? []).map((s) => s.text).join('\n')).toContain('已自动发起回收临时实例');

    // 4b. 成功路径 + 并发 advanceRescueJob CAS 抢锁 + 零泄露 + 阅后即焚
    failAtCloneBootVolume = false;
    backupCreates = 0;
    tempLaunches = 0;
    tempTerminated = false;
    instState = 'RUNNING';
    bvaAttached = true;
    oldVolDeleted = false;

    const startOk = await workerApp.request(
      `https://oci.example.com/api/accounts/${account1Id}/instances/${instance1Id}/auto-rescue`,
      { method: 'POST', headers: adminHeaders(), body: JSON.stringify(rescueBody) },
      env,
    );
    expect(startOk.status).toBe(202);
    const { jobId } = (await startOk.json()) as { jobId: string };

    // Advance Step 1 (stop) & Step 2 (wait stopped), then fire TWO concurrent advanceRescueJob calls on Step 3 (create backup)
    await advanceRescueJob(env, box, jobId);
    await advanceRescueJob(env, box, jobId);
    await Promise.all([
      advanceRescueJob(env, box, jobId),
      advanceRescueJob(env, box, jobId),
    ]);
    expect(backupCreates).toBe(1); // CAS lock prevented duplicate backup!

    let okFinal = null;
    for (let i = 0; i < 20; i++) {
      const r = await advanceRescueJob(env, box, jobId);
      okFinal = r.job;
      if (r.done) break;
    }
    expect(okFinal?.status).toBe('succeeded');
    expect(tempLaunches).toBe(1);

    // 全部读路径 & EventHub 广播严禁出现明文或密文密码
    const opsListJson = JSON.stringify(await (await workerApp.request('https://oci.example.com/api/jobs', { headers: viewerHeaders() }, env)).json());
    const opsDetailJson = JSON.stringify(await (await workerApp.request(`https://oci.example.com/api/jobs/${jobId}`, { headers: viewerHeaders() }, env)).json());
    const v1ListJson = JSON.stringify(await (await workerApp.request('https://oci.example.com/api/v1/jobs', { headers: bearerHeaders(readApiToken) }, env)).json());
    const mcpListJson = JSON.stringify((await callMcp(readApiToken, 'cfoci_list_jobs', {})).json);
    const hubAll = hubHarness.broadcastPayloads.join('\n');

    for (const payload of [opsListJson, opsDetailJson, v1ListJson, mcpListJson, hubAll]) {
      expect(payload).not.toContain('generatedPassword');
      expect(payload).not.toContain('encryptedPassword');
    }
    expect(opsDetailJson).toContain('"passwordClaimable":true');

    // 错误管理员密码被拒 403
    expect((await workerApp.request(`https://oci.example.com/api/jobs/${jobId}/reveal-rescue-password`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ admin_password: 'WrongPassword!' }),
    }, env)).status).toBe(403);

    // 管理员一次性查阅成功，且返回 20 位强密码
    const reveal1 = await workerApp.request(`https://oci.example.com/api/jobs/${jobId}/reveal-rescue-password`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ admin_password: adminPassword }),
    }, env);
    expect(reveal1.status).toBe(200);
    const { password } = (await reveal1.json()) as { password: string };
    expect(password.length).toBe(20);
    expect(hubAll).not.toContain(password);
    expect(v1ListJson).not.toContain(password);

    // 二次查阅阅后即焚返 410，且 passwordClaimable 变为 false
    const reveal2 = await workerApp.request(`https://oci.example.com/api/jobs/${jobId}/reveal-rescue-password`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ admin_password: adminPassword }),
    }, env);
    expect(reveal2.status).toBe(410);
    const afterDetail = (await (await workerApp.request(`https://oci.example.com/api/jobs/${jobId}`, { headers: adminHeaders() }, env)).json()) as {
      result?: { passwordClaimable?: boolean };
    };
    expect(afterDetail.result?.passwordClaimable).toBe(false);
  });

  it('5. [M-P1-15] EventHub DO WebSocket 透传、保留关闭码兜底、alarm() 并发不丢新救砖任务与 SSE 上限', async () => {
    // 5a. 未登录访问 /api/events 拒 401；已登录 Upgrade: websocket 透传到 EventHub
    expect((await workerApp.request('https://oci.example.com/api/events', { headers: { Upgrade: 'websocket' } }, env)).status).toBe(401);
    const wsRes = await workerApp.request('https://oci.example.com/api/events', {
      headers: { Cookie: `cfoci_session=${viewerToken}`, Upgrade: 'websocket' },
    }, env);
    expect(wsRes.status).toBe(200);
    expect(wsRes.headers.get('X-EventHub-Upgrade')).toBe('websocket');

    // 5b. webSocketClose 遇到保留关闭码 1005/1006/1015 兜底为 1000 且不抛错
    const closedCodes: number[] = [];
    const fakeWs = {
      close: (code: number) => {
        if (code === 1005 || code === 1006 || code === 1015) {
          throw new Error('InvalidAccessError: reserved close code');
        }
        closedCodes.push(code);
      },
    } as unknown as WebSocket;
    for (const code of [1005, 1006, 1015, 1000]) {
      expect(() => hubHarness.hub.webSocketClose(fakeWs, code, 'bye')).not.toThrow();
    }
    expect(closedCodes).toEqual([1000, 1000, 1000, 1000]);

    // 5c. 并发竞态测试：alarm() 处理 jobA 期间新注册 /schedule-rescue(jobB)，alarm() 结束后 jobB 键必须完好保留
    await hubHarness.hub.fetch(new Request('https://event-hub.internal/schedule-rescue', {
      method: 'POST',
      body: JSON.stringify({ jobId: 'jobA_missing', delayMs: 1000 }),
    }));
    expect(hubHarness.storageMap.has(`${RESCUE_KEY_PREFIX}jobA_missing`)).toBe(true);

    // Run alarm and concurrently schedule jobB
    await Promise.all([
      hubHarness.hub.alarm(),
      hubHarness.hub.fetch(new Request('https://event-hub.internal/schedule-rescue', {
        method: 'POST',
        body: JSON.stringify({ jobId: 'jobB_concurrent', delayMs: 5000 }),
      })),
    ]);
    expect(hubHarness.storageMap.has(`${RESCUE_KEY_PREFIX}jobA_missing`)).toBe(false);
    expect(hubHarness.storageMap.has(`${RESCUE_KEY_PREFIX}jobB_concurrent`)).toBe(true);

    // 5d. Broadcast 自动脱敏密码字段，且不存在 recentEvents 冗余缓存
    expect('recentEvents' in (hubHarness.hub as unknown as Record<string, unknown>)).toBe(false);
    await hubHarness.hub.fetch(new Request('https://event-hub.internal/broadcast', {
      method: 'POST',
      body: JSON.stringify({ type: 'job.updated', data: { result: { generatedPassword: 'LEAK', encryptedPassword: 'ENC', ok: true } } }),
    }));
    const lastFrame = hubHarness.broadcastPayloads[hubHarness.broadcastPayloads.length - 1] ?? '';
    expect(lastFrame).not.toContain('LEAK');
    expect(lastFrame).not.toContain('ENC');
    expect(MAX_SSE_CONNECTIONS).toBe(200);
  });

  it('6. [M-P1-11] 换 IP 自动化任务拒绝空 spec、并发 /run CAS 互斥、锁中禁改删、REST v1 & MCP 真调度', async () => {
    let publicIpCreates = 0;
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname.endsWith('/vnicAttachments') && method === 'GET') {
          return Response.json([{ id: 'ocid1.va.stage2.1', instanceId: instance1Id, vnicId: 'ocid1.vnic.stage2.1', lifecycleState: 'ATTACHED', nicIndex: 0 }]);
        }
        if (url.pathname.endsWith('/privateIps') && method === 'GET') {
          return Response.json([{ id: 'ocid1.pip.1', isPrimary: true, ipAddress: '10.0.0.10' }]);
        }
        if (url.pathname.endsWith('/publicIps/actions/getByPrivateIpId')) {
          return Response.json({ id: 'ocid1.pub.1', ipAddress: '198.51.100.10', lifetime: 'EPHEMERAL' });
        }
        if (url.pathname.includes('/publicIps/') && method === 'DELETE') {
          await new Promise((r) => setTimeout(r, 40)); // window to race concurrent /run
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/publicIps') && method === 'POST') {
          publicIpCreates++;
          return Response.json({ id: `ocid1.pub.new.${publicIpCreates}`, ipAddress: `203.0.113.${10 + publicIpCreates}`, lifetime: 'EPHEMERAL' });
        }
        return Response.json({});
      },
    });

    // 空 spec 在 Ops / REST v1 / MCP 均返 422 / -32602
    expect((await workerApp.request('https://oci.example.com/api/automation/tasks', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ kind: 'ip_rotate', accountId: account1Id, instanceId: instance1Id, spec: {} }),
    }, env)).status).toBe(422);
    expect((await workerApp.request('https://oci.example.com/api/v1/ip-tasks', {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ accountId: account1Id, instanceId: instance1Id, spec: {} }),
    }, env)).status).toBe(422);
    const badMcp = await callMcp(fullApiToken, 'cfoci_create_ip_rotate_task', {
      account_id: account1Id,
      instance_id: instance1Id,
      spec: {},
    });
    expect((badMcp.json.error as { code: number }).code).toBe(-32602);

    // 合法创建
    const created = await workerApp.request('https://oci.example.com/api/automation/tasks', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        kind: 'ip_rotate',
        accountId: account1Id,
        instanceId: instance1Id,
        intervalSec: 60,
        spec: { ipVersion: 'ipv4', cidrList: ['192.0.2.0/24'] },
      }),
    }, env);
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { item: { id: string } }).item.id;

    // 并发两次 /run -> 一成功一 409 task_locked；且执行期间 PATCH/DELETE 返回 409
    const p1 = workerApp.request(`https://oci.example.com/api/automation/tasks/${taskId}/run`, {
      method: 'POST',
      headers: adminHeaders(),
    }, env);
    const p2 = workerApp.request(`https://oci.example.com/api/automation/tasks/${taskId}/run`, {
      method: 'POST',
      headers: adminHeaders(),
    }, env);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect(publicIpCreates).toBe(1);

    // REST v1 /run 真正触发换 IP（而非假 attempts++）
    const v1Run = await workerApp.request(`https://oci.example.com/api/v1/ip-tasks/${taskId}/run`, {
      method: 'POST',
      headers: bearerHeaders(fullApiToken),
    }, env);
    expect(v1Run.status).toBe(200);
    expect(publicIpCreates).toBe(2);
    const rowAfterV1 = await db.prepare('SELECT last_ip, attempts FROM automation_tasks WHERE id = ?')
      .bind(taskId).first<{ last_ip: string; attempts: number }>();
    expect(rowAfterV1?.last_ip).toBe('203.0.113.12');
    expect(rowAfterV1?.attempts).toBe(2);

    // 锁中 PATCH/DELETE 返 409
    const nowSec = Math.floor(nowMs / 1000);
    await db.prepare('UPDATE automation_tasks SET locked_until = ? WHERE id = ?').bind(nowSec + 60, taskId).run();
    expect((await workerApp.request(`https://oci.example.com/api/automation/tasks/${taskId}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ state: 'paused' }),
    }, env)).status).toBe(409);
    expect((await workerApp.request(`https://oci.example.com/api/automation/tasks/${taskId}`, {
      method: 'DELETE',
      headers: adminHeaders(),
    }, env)).status).toBe(409);
  });

  it('7. [M-P0-04/P1-12/13/16/18/19/20/P2-06/11] 防火墙锚点与高危确认、8x 峰值带宽、删卷 5 护栏、launch 护栏与 Cron 20s 截止', async () => {
    let volAttachments: Array<{ id: string; volumeId: string; lifecycleState: string }> = [
      { id: 'va-attached', volumeId: 'ocid1.volume.1', lifecycleState: 'ATTACHED' },
    ];
    let volDeleted = false;
    let secList = {
      id: 'ocid1.seclist.1',
      compartmentId: 'ocid1.tenancy.stage2.1',
      vcnId: 'ocid1.vcn.1',
      displayName: 'sl-main',
      lifecycleState: 'AVAILABLE',
      ingressSecurityRules: [
        { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } } },
      ],
      egressSecurityRules: [
        { protocol: 'all', destination: '0.0.0.0/0' },
      ],
    };

    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();

        if (url.pathname.endsWith('/securityLists/ocid1.seclist.1') && method === 'GET') {
          return Response.json(secList, { headers: { etag: 'etag-sl-1' } });
        }
        if (url.pathname.endsWith('/securityLists/ocid1.seclist.1') && method === 'PUT') {
          const body = JSON.parse(decodeRequestBody(init?.body)) as typeof secList;
          secList = { ...secList, ...body };
          return Response.json(secList, { headers: { etag: 'etag-sl-2' } });
        }
        if (url.pathname.endsWith('/volumes/ocid1.volume.1') && method === 'GET') {
          return Response.json(
            { id: 'ocid1.volume.1', compartmentId: 'ocid1.tenancy.stage2.1', displayName: 'data-disk-1', sizeInGBs: 100, vpusPerGB: 10, lifecycleState: 'AVAILABLE' },
            { headers: { etag: 'vol-etag-1' } },
          );
        }
        if (url.pathname.endsWith('/volumes/ocid1.volume.foreign') && method === 'GET') {
          return Response.json(
            { id: 'ocid1.volume.foreign', compartmentId: 'ocid1.tenancy.OTHER', displayName: 'foreign-disk', sizeInGBs: 100, vpusPerGB: 10, lifecycleState: 'AVAILABLE' },
            { headers: { etag: 'vol-etag-f' } },
          );
        }
        if (url.pathname.endsWith('/volumeAttachments') && method === 'GET') {
          return Response.json(volAttachments);
        }
        if (url.pathname.endsWith('/volumes/ocid1.volume.1') && method === 'DELETE') {
          if (new Headers(init?.headers).get('if-match') !== 'vol-etag-1') {
            return Response.json({ code: 'NoEtagMatch' }, { status: 412 });
          }
          volDeleted = true;
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith(`/instances/${instance1Id}`) && method === 'POST') {
          return Response.json({ id: instance1Id, compartmentId: 'ocid1.tenancy.stage2.1', displayName: 'node-tokyo-1', shape: 'VM.Standard.A1.Flex', lifecycleState: 'STOPPING', region: 'ap-tokyo-1', timeCreated: '2026-12-01T00:00:00Z' });
        }
        if (url.pathname.endsWith('/metrics/actions/summarizeMetricsData') && method === 'POST') {
          const reqBody = JSON.parse(decodeRequestBody(init?.body)) as { query?: string };
          const ts = new Date(nowMs - 120_000).toISOString();
          const isIn = (reqBody.query ?? '').includes('VnicFromNetworkBytes');
          return Response.json([
            {
              namespace: 'oci_vcn',
              name: isIn ? 'VnicFromNetworkBytes' : 'VnicToNetworkBytes',
              aggregatedDatapoints: [{ timestamp: ts, value: isIn ? 60_000_000 : 30_000_000 }],
            },
          ]);
        }
        if (url.pathname.endsWith('/instances') && method === 'POST') {
          return Response.json({ id: 'ocid1.instance.paid1', compartmentId: 'ocid1.tenancy.stage2.1', availabilityDomain: 'AD-1', displayName: 'paid-ok', shape: 'VM.Standard.E4.Flex', lifecycleState: 'PROVISIONING', region: 'ap-tokyo-1', timeCreated: '2026-12-20T08:00:00Z' });
        }
        return Response.json({});
      },
    });

    // 7a. 防火墙：缺锚点 422、preset+custom 冲突 422、前导零 CIDR 422、超长 description 422
    const slPath = `/api/accounts/${account1Id}/security-lists/ocid1.seclist.1/rules`;
    expect((await workerApp.request(`https://oci.example.com${slPath}`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ preset: 'allow_all_in', confirm: true }),
    }, env)).status).toBe(422);
    expect((await workerApp.request(`https://oci.example.com${slPath}`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ preset: 'allow_all_in', ingressRule: { protocol: '6', source: '10.0.0.0/24' }, expectedEtag: 'etag-sl-1', confirm: true }),
    }, env)).status).toBe(422);
    expect((await workerApp.request(`https://oci.example.com${slPath}`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ ingressRule: { protocol: '6', source: '010.0.0.0/24' }, expectedEtag: 'etag-sl-1' }),
    }, env)).status).toBe(422);
    expect((await workerApp.request(`https://oci.example.com${slPath}`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ ingressRule: { protocol: '6', source: '10.0.0.0/08' }, expectedEtag: 'etag-sl-1' }),
    }, env)).status).toBe(422);
    expect((await workerApp.request(`https://oci.example.com${slPath}`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ ingressRule: { protocol: '6', source: '10.0.0.0/24', description: 'a'.repeat(256) }, expectedEtag: 'etag-sl-1' }),
    }, env)).status).toBe(422);

    // 7b. DELETE 规则通过 query 传 expectedRulesVersion，删除末条 SSH-22 入站规则缺 confirm 必拦 400
    const dryRes = await workerApp.request(`https://oci.example.com${slPath}?dry_run=true`, {
      method: 'DELETE',
      headers: adminHeaders(),
      body: JSON.stringify({ direction: 'ingress', index: 0 }),
    }, env);
    const { rulesVersion } = (await dryRes.json()) as { rulesVersion: string };
    expect(rulesVersion).toBeTruthy();
    expect((await workerApp.request(
      `https://oci.example.com${slPath}?direction=ingress&index=0&expectedRulesVersion=${encodeURIComponent(rulesVersion)}`,
      { method: 'DELETE', headers: adminHeaders() },
      env,
    )).status).toBe(400);
    expect((await workerApp.request(
      `https://oci.example.com${slPath}?direction=ingress&index=0&expectedRulesVersion=${encodeURIComponent(rulesVersion)}&confirm=true`,
      { method: 'DELETE', headers: adminHeaders() },
      env,
    )).status).toBe(200);

    // 7c. REST v1 安全列表写：未订阅区域 422、清空出站无 confirm 400
    expect((await workerApp.request('https://oci.example.com/api/v1/network/security-lists/ocid1.seclist.1', {
      method: 'PUT',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ accountId: account1Id, region: 'eu-frankfurt-1', ingress: [], egress: [], expectedEtag: 'etag-sl-1', confirm: true }),
    }, env)).status).toBe(422);
    expect((await workerApp.request('https://oci.example.com/api/v1/network/security-lists/ocid1.seclist.1', {
      method: 'PUT',
      headers: bearerHeaders(fullApiToken),
      body: JSON.stringify({ accountId: account1Id, ingress: [], egress: [], expectedEtag: 'etag-sl-1' }),
    }, env)).status).toBe(400);

    // 7d. [M-P1-18] 流量监控峰值带宽严格乘 8（bytes -> bits/s）
    const trafficSeries = (await (await workerApp.request(
      `https://oci.example.com/api/traffic/series?accountId=${account1Id}&granularity=1m&window=1h`,
      { headers: viewerHeaders() },
      env,
    )).json()) as { peakInBps: number; peakOutBps: number };
    expect(trafficSeries.peakInBps).toBe(8_000_000);
    expect(trafficSeries.peakOutBps).toBe(4_000_000);

    // 7e. [M-P1-13] DELETE /api/storage/volumes/:id 五重护栏 + PATCH 非法 VPU/缩容返 422
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ vpusPerGb: 15 }),
    }, env)).status).toBe(422);
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ sizeInGbs: 80 }),
    }, env)).status).toBe(422);
    // 1) 未订阅区域 -> 422
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}&region=eu-frankfurt-1`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'vol-etag-1' }),
      body: JSON.stringify({ confirm: 'data-disk-1' }),
    }, env)).status).toBe(422);
    // 2) 跨租户 -> 409 (assertOwned -> scopeMismatch)
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.foreign?accountId=${account1Id}`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'vol-etag-f' }),
      body: JSON.stringify({ confirm: 'foreign-disk' }),
    }, env)).status).toBe(409);
    // 3) 挂载中 -> 409
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'vol-etag-1' }),
      body: JSON.stringify({ confirm: 'data-disk-1' }),
    }, env)).status).toBe(409);
    // 4) 卸载后缺少 confirm -> 400；卷名不符 -> 409
    volAttachments = [];
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'vol-etag-1' }),
      body: JSON.stringify({}),
    }, env)).status).toBe(400);
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'vol-etag-1' }),
      body: JSON.stringify({ confirm: 'wrong-name' }),
    }, env)).status).toBe(409);
    // 5) 陈旧 If-Match -> 409
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'stale-etag' }),
      body: JSON.stringify({ confirm: 'data-disk-1' }),
    }, env)).status).toBe(409);
    // 全部通过 -> 200 且记录审计
    expect((await workerApp.request(`https://oci.example.com/api/storage/volumes/ocid1.volume.1?accountId=${account1Id}`, {
      method: 'DELETE',
      headers: adminHeaders({ 'If-Match': 'vol-etag-1' }),
      body: JSON.stringify({ confirm: 'data-disk-1' }),
    }, env)).status).toBe(200);
    expect(volDeleted).toBe(true);
    expect(await db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action = 'volume_delete'").first('n')).toBe(1);

    // 7f. [M-P1-13] POST /api/launch 校验 bootVolumeGb & 非免费规格需 allowPaid: true
    expect((await workerApp.request('https://oci.example.com/api/launch', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ accountId: account1Id, displayName: 'bad-gb', shape: 'VM.Standard.A1.Flex', imageId: 'img1', availabilityDomain: 'AD-1', bootVolumeGb: 49 }),
    }, env)).status).toBe(422);
    expect((await workerApp.request('https://oci.example.com/api/launch', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ accountId: account1Id, displayName: 'paid-no-flag', shape: 'VM.Standard.E4.Flex', ocpus: 1, memoryInGbs: 8, imageId: 'img1', availabilityDomain: 'AD-1', bootVolumeGb: 50 }),
    }, env)).status).toBe(422);
    expect((await workerApp.request('https://oci.example.com/api/launch', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ accountId: account1Id, displayName: 'paid-ok', shape: 'VM.Standard.E4.Flex', ocpus: 1, memoryInGbs: 8, imageId: 'img1', availabilityDomain: 'AD-1', bootVolumeGb: 50, allowPaid: true }),
    }, env)).status).toBe(202);

    // 7g. [M-P1-19 & M-P2-08] bulkHandler 失效工作台快照 + 凭据 401 同步更新工作台 authError 不违例 CHECK 约束
    const nowSec = Math.floor(nowMs / 1000);
    await db.prepare(`UPDATE workspace_snapshots SET payload_json = '{"quota":[],"dirty":false}' WHERE account_id = ?`).bind(account1Id).run();
    const bulkRes = await workerApp.request('https://oci.example.com/api/instances/bulk', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ action: 'SOFTSTOP', instanceIds: [instance1Id] }),
    }, env);
    expect(bulkRes.status).toBe(202);
    const snapAfterBulk = await db.prepare('SELECT payload_json FROM workspace_snapshots WHERE account_id = ?')
      .bind(account1Id).first<{ payload_json: string }>();
    expect(JSON.parse(snapAfterBulk?.payload_json ?? '{}').dirty).toBe(true);

    // 账号 401 体检同步写 workspace_snapshots.payload_json.authError 且 sync_state 仍合规
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async () => Response.json({ code: 'NotAuthenticated', message: '401 invalid signature' }, { status: 401 }),
    });
    const check401 = await workerApp.request(`https://oci.example.com/api/accounts/${account1Id}/check`, {
      method: 'POST',
      headers: adminHeaders(),
    }, env);
    expect(check401.status).toBe(200);
    const snap401 = await db.prepare('SELECT sync_state, payload_json FROM workspace_snapshots WHERE account_id = ?')
      .bind(account1Id).first<{ sync_state: string; payload_json: string }>();
    expect(snap401?.sync_state).toBe('cached');
    expect(JSON.parse(snap401?.payload_json ?? '{}').authError).toBeTruthy();

    // 7h. [M-P1-16 & M-P2-06] Cron 20s deadlineMs 守卫 + 过期 oauth_codes & security.danger_elev:* 清理
    await db.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, user_id, used, expires_at, created_at, resource)
       VALUES ('code_exp', 'c1', 'https://example.com/cb', 'mcp:read', 'ch', 'u_admin', 0, ?, ?, 'https://oci.example.com/mcp'),
              ('code_live', 'c1', 'https://example.com/cb', 'mcp:read', 'ch', 'u_admin', 0, ?, ?, 'https://oci.example.com/mcp')`,
    ).bind(nowSec - 60, nowSec - 120, nowSec + 600, nowSec).run();
    await setSetting(db, 'security.danger_elev:expired', String(nowSec - 10), nowSec - 100);
    await setSetting(db, 'security.danger_elev:active', String(nowSec + 300), nowSec);

    const cronSummary = await runScheduledTick(env, { deadlineMs: 0 });
    expect(cronSummary.deadlineReached).toBe(true);
    expect(await db.prepare("SELECT code_hash FROM oauth_codes WHERE code_hash = 'code_exp'").first()).toBeNull();
    expect(await db.prepare("SELECT code_hash FROM oauth_codes WHERE code_hash = 'code_live'").first()).not.toBeNull();
    expect(await db.prepare("SELECT key FROM settings WHERE key = 'security.danger_elev:expired'").first()).toBeNull();
    expect(await db.prepare("SELECT key FROM settings WHERE key = 'security.danger_elev:active'").first()).not.toBeNull();
  });
});
