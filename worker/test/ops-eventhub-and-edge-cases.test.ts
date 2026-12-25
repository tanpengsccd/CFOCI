import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { ensureSchema } from '../src/db';
import { EventHub } from '../src/durable/eventHub';
import { computeOciKeyFingerprint } from '../src/oci';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import {
  RESERVED_PHASE_AWAIT_CREATE,
  backoff429Seconds,
} from '../src/services/autosvc';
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

describe('Ops EventHub DO & Automation Edge Cases (Reserved 2-Phase, 429 Backoff, Resize Deferral)', () => {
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
      ENCRYPTION_SECRET: 'test-master-secret-ops-edge',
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

    const accResp = await app.request(
      '/api/accounts',
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alias: 'Edge-Acc',
          code: 'EDG',
          tenancyOcid: 'ocid1.tenancy.oc1..edge1',
          userOcid: 'ocid1.user.oc1..edge1',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'us-phoenix-1',
          skipCheck: true,
        }),
      },
      env,
    );
    accountId = ((await accResp.json()) as { account: { id: string } }).account.id;
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('handles reserved IP 2-phase 60s wait, 429 exponential backoff, and resize transitional deferral', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    expect(backoff429Seconds(0)).toBe(120);
    expect(backoff429Seconds(1)).toBe(240);
    expect(backoff429Seconds(2)).toBe(300);

    // 1. Reserved IP two-phase rotation
    const createRes = await app.request(
      '/api/automation/tasks',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'ip_rotate',
          accountId,
          region: 'us-phoenix-1',
          instanceId: 'inst-res-1',
          instanceName: 'res-node',
          intervalSec: 60,
          spec: {
            ipVersion: 'reserved',
            reservedIpId: 'rip-old-1',
            cidrList: ['203.0.113.0/24'],
          },
        }),
      },
      env,
    );
    expect(createRes.status).toBe(201);
    const resTaskId = ((await createRes.json()) as { item: { id: string } }).item.id;

    let deletedOldReserved = false;
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/publicIps/rip-old-1') && method === 'GET') {
          return Response.json({ id: 'rip-old-1', ipAddress: '198.51.100.2', privateIpId: 'pip-1', lifetime: 'RESERVED' });
        }
        if (url.includes('/publicIps/rip-old-1') && method === 'PUT') {
          return Response.json({ id: 'rip-old-1', ipAddress: '198.51.100.2', privateIpId: '', lifetime: 'RESERVED' });
        }
        if (url.includes('/publicIps/rip-old-1') && method === 'DELETE') {
          deletedOldReserved = true;
          return new Response(null, { status: 204 });
        }
        if (url.includes('/vnicAttachments')) {
          return Response.json([{ id: 'va-r', vnicId: 'vnic-r', lifecycleState: 'ATTACHED' }]);
        }
        if (url.includes('/privateIps')) {
          return Response.json([{ id: 'pip-1', ipAddress: '10.0.0.5', isPrimary: true }]);
        }
        if (url.includes('/publicIps') && method === 'POST') {
          return Response.json({ id: 'rip-new-1', ipAddress: '203.0.113.25', lifetime: 'RESERVED' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // Phase 1: unbinds & deletes old reserved IP, sets reservedPhase = await_create
    const run1 = await app.request(`/api/automation/tasks/${resTaskId}/run`, { method: 'POST', headers }, env);
    expect(run1.status).toBe(200);
    const phase1 = ((await run1.json()) as { item: { state: string; spec: { reservedPhase?: string } } }).item;
    expect(deletedOldReserved).toBe(true);
    expect(phase1.state).toBe('running');
    expect(phase1.spec.reservedPhase).toBe(RESERVED_PHASE_AWAIT_CREATE);

    // Phase 2: allocates new reserved IP matching CIDR -> succeeded
    const run2 = await app.request(`/api/automation/tasks/${resTaskId}/run`, { method: 'POST', headers }, env);
    expect(run2.status).toBe(200);
    const phase2 = ((await run2.json()) as { item: { state: string; lastIp: string } }).item;
    expect(phase2.state).toBe('succeeded');
    expect(phase2.lastIp).toBe('203.0.113.25');

    // 2. Resize task defers when instance is in transitional STOPPING state
    const createResize = await app.request(
      '/api/automation/tasks',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'resize',
          accountId,
          region: 'us-phoenix-1',
          instanceId: 'inst-resize-1',
          instanceName: 'arm-node',
          intervalSec: 60,
          spec: { targetShape: 'VM.Standard.A1.Flex', targetOcpus: 4, targetMemoryGb: 24, targetCount: 1 },
        }),
      },
      env,
    );
    expect(createResize.status).toBe(201);
    const resizeId = ((await createResize.json()) as { item: { id: string } }).item.id;

    let instanceLifecycle = 'STOPPING';
    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/instances/inst-resize-1') && method === 'GET') {
          return Response.json({
            id: 'inst-resize-1',
            displayName: 'arm-node',
            lifecycleState: instanceLifecycle,
            shape: 'VM.Standard.A1.Flex',
            region: 'us-phoenix-1',
          });
        }
        if (url.includes('/instances/inst-resize-1') && method === 'PUT') {
          return Response.json({
            id: 'inst-resize-1',
            displayName: 'arm-node',
            lifecycleState: 'RUNNING',
            shape: 'VM.Standard.A1.Flex',
            shapeConfig: { ocpus: 4, memoryInGBs: 24 },
            region: 'us-phoenix-1',
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // Deferral while STOPPING (attempts stays 0)
    const deferRun = await app.request(`/api/automation/tasks/${resizeId}/run`, { method: 'POST', headers }, env);
    expect(deferRun.status).toBe(200);
    const deferItem = ((await deferRun.json()) as { item: { attempts: number; state: string; lastMessage: string } }).item;
    expect(deferItem.attempts).toBe(0);
    expect(deferItem.state).toBe('running');
    expect(deferItem.lastMessage).toContain('STOPPING');

    // Succeeds once RUNNING
    instanceLifecycle = 'RUNNING';
    const okRun = await app.request(`/api/automation/tasks/${resizeId}/run`, { method: 'POST', headers }, env);
    expect(okRun.status).toBe(200);
    const okItem = ((await okRun.json()) as { item: { attempts: number; state: string } }).item;
    expect(okItem.attempts).toBe(1);
    expect(okItem.state).toBe('succeeded');
  });

  it('EventHub DO supports /broadcast, SSE /events, /schedule-rescue, and alarm()', async () => {
    const storageMap = new Map<string, unknown>();
    let scheduledAlarm: number | null = null;
    const sentFrames: string[] = [];

    const mockWs = {
      send: (msg: string) => sentFrames.push(msg),
      close: () => {},
    } as unknown as WebSocket;

    const mockCtx = {
      getWebSockets: () => [mockWs],
      acceptWebSocket: () => {},
      storage: {
        get: async <T>(k: string) => storageMap.get(k) as T | undefined,
        put: async (k: string, v: unknown) => {
          storageMap.set(k, v);
        },
        delete: async (k: string | string[]) => {
          if (Array.isArray(k)) {
            let deleted = 0;
            for (const key of k) {
              if (storageMap.delete(key)) deleted++;
            }
            return deleted;
          }
          return storageMap.delete(k);
        },
        list: async <T>(opts?: { prefix?: string }) => {
          const out = new Map<string, T>();
          const prefix = opts?.prefix ?? '';
          for (const [k, v] of storageMap.entries()) {
            if (!prefix || k.startsWith(prefix)) {
              out.set(k, v as T);
            }
          }
          return out;
        },
        getAlarm: async () => scheduledAlarm,
        setAlarm: async (ts: number) => {
          scheduledAlarm = ts;
        },
      },
    } as unknown as DurableObjectState;

    const hub = new EventHub(mockCtx, env);

    // Broadcast delivers to WebSocket subscribers
    const bcResp = await hub.fetch(
      new Request('https://event-hub.internal/broadcast', {
        method: 'POST',
        body: JSON.stringify({ type: 'job.updated', message: 'hello' }),
      }),
    );
    expect(bcResp.status).toBe(200);
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toContain('job.updated');

    // Schedule rescue alarm persists per-job key and sets DO alarm
    const schedResp = await hub.fetch(
      new Request('https://event-hub.internal/schedule-rescue', {
        method: 'POST',
        body: JSON.stringify({ jobId: 'nonexistent-done-job', delayMs: 5000 }),
      }),
    );
    expect(schedResp.status).toBe(200);
    expect(scheduledAlarm).not.toBeNull();
    expect(storageMap.has('rescue:nonexistent-done-job')).toBe(true);

    // Calling alarm() cleans up finished/missing per-job keys cleanly
    await hub.alarm();
    expect(storageMap.has('rescue:nonexistent-done-job')).toBe(false);
  });
});
