import crypto from 'node:crypto';
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CryptoBox,
  generateTotpCode,
  hashPassword,
  sha256Hex,
} from '../src/crypto';
import { ensureSchema, getWorkspaceSnapshot, setSetting } from '../src/db';
import { EventHub, MAX_SSE_LIFETIME_MS, RESCUE_KEY_PREFIX } from '../src/durable/eventHub';
import { app as workerApp } from '../src/index';
import {
  SubrequestBudget,
  computeOciKeyFingerprint,
} from '../src/oci';
import {
  WORKSPACE_PROBE_OVERALL_TIMEOUT_MS,
  WORKSPACE_SYNCING_LEASE_MS,
  estimateAccountProbeBudget,
  invalidateWorkspace,
} from '../src/routes/workspace';
import { accountKeyAad, getAccountRow } from '../src/services/accountsvc';
import {
  RESCUE_MAX_TRANSIENT_RETRIES,
  advanceRescueJob,
  startAutoRescueJob,
} from '../src/services/rescuesvc';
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

describe('CFOCI v3 Round 2 后端专项清零回归测试（R2-BC-P1-01~04, R2-BO-P1-01~03 & P2/P3）', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let box: CryptoBox;
  const rsa = generateTestRsaKey();

  const adminToken = 'r2_admin_session_token';
  const viewerToken = 'r2_viewer_session_token';
  const viewerTotpToken = 'r2_viewer_totp_session_token';
  const fullApiToken = 'cfoci_demo_token_placeholder_full';
  const nowSec = Math.floor(Date.UTC(2026, 11, 26, 5, 0, 0) / 1000);
  const nowMs = nowSec * 1000;

  const adminHeaders = (extra: Record<string, string> = {}) => ({
    Cookie: `cfoci_session=${adminToken}`,
    'X-OCI-Tools': '1',
    'Content-Type': 'application/json',
    ...extra,
  });
  const viewerHeaders = (tok = viewerToken, extra: Record<string, string> = {}) => ({
    Cookie: `cfoci_session=${tok}`,
    'X-OCI-Tools': '1',
    'Content-Type': 'application/json',
    ...extra,
  });

  async function seedAccount(id: string, code: string, region = 'ap-tokyo-1') {
    const encKey = await box.encrypt(rsa.pem, accountKeyAad(id));
    await db
      .prepare(
        `INSERT OR REPLACE INTO accounts
         (id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint, key_ciphertext, default_region, home_region, subscribed_regions, enabled, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 1, 'ok', ?, ?)`,
      )
      .bind(
        id,
        `Acc-${code}`,
        code,
        `ocid1.tenancy.oc1..${id}`,
        `ocid1.user.oc1..${id}`,
        rsa.fingerprint,
        encKey,
        region,
        region,
        region,
        nowSec,
        nowSec,
      )
      .run();
  }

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
      ENCRYPTION_SECRET: 'demo_token_placeholder_r2_backend',
      APP_VERSION: '3.0.0-r2',
      PUBLIC_ORIGIN: 'https://public.example.com',
    };
    box = await CryptoBox.resolve(env, db);

    const pwdHash = await hashPassword('Round2AdminPass!2026');
    await db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
         VALUES ('u_r2_admin', 'r2admin', ?, 'admin', 0, ?, ?),
                ('u_r2_viewer', 'r2viewer', ?, 'viewer', 0, ?, ?),
                ('u_r2_viewer_totp', 'r2viewertotp', ?, 'viewer', 0, ?, ?)`,
      )
      .bind(pwdHash, nowSec, nowSec, pwdHash, nowSec, nowSec, pwdHash, nowSec, nowSec)
      .run();

    // 避免固定历史基准时间导致依赖真实 Date.now()（如 TOTP 校验）的用例在次日之后会话过期
    const sessionBaseSec = Math.max(nowSec, Math.floor(Date.now() / 1000));
    for (const [uid, tok] of [
      ['u_r2_admin', adminToken],
      ['u_r2_viewer', viewerToken],
      ['u_r2_viewer_totp', viewerTotpToken],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, totp_verified, password_verified_until, created_at, expires_at)
           VALUES (?, ?, 1, ?, ?, ?)`,
        )
        .bind(await sha256Hex(tok), uid, sessionBaseSec + 3600, nowSec, sessionBaseSec + 86400)
        .run();
    }

    await db
      .prepare(
        `INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, created_by, created_at)
         VALUES ('tok_r2_full', 'R2 Full', 'cfoci_r2', ?, 'static', 'full', '[]', 'u_r2_admin', ?)`,
      )
      .bind(await sha256Hex(fullApiToken), nowSec)
      .run();

    await seedAccount('acc_r2_1', 'R2A', 'ap-tokyo-1');
    await db
      .prepare(
        `INSERT INTO instances (id, account_id, region, display_name, shape, lifecycle_state, ocpus, memory_gb, time_created, synced_at)
         VALUES ('inst_r2_1', 'acc_r2_1', 'ap-tokyo-1', 'r2-node-1', 'VM.Standard.A1.Flex', 'RUNNING', 2, 12, ?, ?)`,
      )
      .bind(nowSec, nowSec)
      .run();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('R2-BC-P1-01 + R2-BC-P2-01 + R2-BO-P2-04: /api/accounts/:id/resources 并发 <= 2、子请求受预算保护、引导卷逐 AD 查挂载不误报闲置，删预留 IP 失效工作台缓存', async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    let totalCalls = 0;
    const bootAttAds: string[] = [];

    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        totalCalls++;
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 8));
          if (url.pathname.endsWith('/bootVolumes') && method === 'GET') {
            return Response.json([
              { id: 'bv-1', displayName: 'boot-1', availabilityDomain: 'AD-1', sizeInGBs: 50, vpusPerGB: 10, lifecycleState: 'AVAILABLE' },
              { id: 'bv-2', displayName: 'boot-2', availabilityDomain: 'AD-2', sizeInGBs: 50, vpusPerGB: 10, lifecycleState: 'AVAILABLE' },
            ]);
          }
          if (url.pathname.endsWith('/bootVolumeAttachments') && method === 'GET') {
            const ad = url.searchParams.get('availabilityDomain');
            if (!ad) {
              return Response.json({ code: 'InvalidParameter', message: 'availabilityDomain is required' }, { status: 400 });
            }
            bootAttAds.push(ad);
            if (ad === 'AD-1') {
              return Response.json([{ id: 'bva-1', instanceId: 'inst_r2_1', bootVolumeId: 'bv-1', lifecycleState: 'ATTACHED' }]);
            }
            return Response.json([]);
          }
          if (url.pathname.endsWith('/limitValues')) {
            return Response.json([{ name: url.searchParams.get('name'), scopeType: 'REGION', value: 200 }]);
          }
          if (url.pathname.includes('/resourceAvailability')) {
            return Response.json({ used: 1, available: 3 });
          }
          if (url.pathname.endsWith('/publicIps/ocid1.publicip.oc1..res1') && method === 'GET') {
            return Response.json(
              {
                id: 'ocid1.publicip.oc1..res1',
                compartmentId: 'ocid1.tenancy.oc1..acc_r2_1',
                ipAddress: '203.0.113.99',
                lifetime: 'RESERVED',
                lifecycleState: 'AVAILABLE',
              },
              { headers: { etag: 'etag-ip-1' } },
            );
          }
          if (url.pathname.endsWith('/publicIps/ocid1.publicip.oc1..res1') && method === 'DELETE') {
            return new Response(null, { status: 204 });
          }
          return Response.json([]);
        } finally {
          inFlight--;
        }
      },
    });

    const res = await workerApp.request(
      'https://oci.example.com/api/accounts/acc_r2_1/resources',
      { headers: adminHeaders() },
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      volumes: Array<{ id: string; attachedTo: Array<{ instanceId: string }> }>;
      errors?: Array<{ part: string }>;
    };
    expect(maxConcurrent).toBeLessThanOrEqual(2);
    expect(totalCalls).toBeLessThanOrEqual(36);
    expect(bootAttAds.sort()).toEqual(['AD-1', 'AD-2']);
    expect(data.volumes.find((v) => v.id === 'bv-1')?.attachedTo).toEqual([
      { instanceId: 'inst_r2_1', name: 'r2-node-1' },
    ]);
    expect(data.volumes.find((v) => v.id === 'bv-2')?.attachedTo).toEqual([]);

    // 预置干净工作台快照后释放预留 IP -> 必须失效快照（R2-BO-P2-04）
    await db
      .prepare(
        `INSERT OR REPLACE INTO workspace_snapshots
         (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
         VALUES ('acc_r2_1', '{"v":1,"dirty":false}', ?, ?, ?, ?, '', 'fresh')`,
      )
      .bind(nowMs, nowMs, nowMs, nowMs + 45_000)
      .run();
    const delIp = await workerApp.request(
      'https://oci.example.com/api/accounts/acc_r2_1/resources/public-ips/ocid1.publicip.oc1..res1?region=ap-tokyo-1&confirm=203.0.113.99',
      { method: 'DELETE', headers: adminHeaders() },
      env,
    );
    expect(delIp.status).toBe(200);
    const snapAfter = await getWorkspaceSnapshot(db, 'acc_r2_1');
    expect(snapAfter?.cooldown_until).toBe(0);
    expect(JSON.parse(snapAfter!.payload_json).dirty).toBe(true);
  });

  it('R2-BC-P1-02: /api/quota?refresh=true、/api/hunt/batch、/api/instances/:id/metrics、/api/instances/bulk、/api/billing 全部受并发与预算硬闸门保护', async () => {
    // 1. 准备 6 个启用账号测试 /api/quota?refresh=true & /api/billing
    const extraIds = ['acc_q_2', 'acc_q_3', 'acc_q_4', 'acc_q_5', 'acc_q_6'];
    for (let i = 0; i < extraIds.length; i++) {
      await seedAccount(extraIds[i]!, `Q0${i + 2}`, 'ap-tokyo-1');
    }
    await db.prepare('DELETE FROM workspace_snapshots').run();

    try {
      let inFlight = 0;
      let maxConcurrent = 0;
      let ociCalls = 0;
      setOpsRuntimeOverrides({
        nowMs: () => nowMs,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          ociCalls++;
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          try {
            await new Promise((r) => setTimeout(r, 4));
            if (url.pathname.endsWith('/limitValues')) {
              return Response.json([{ name: url.searchParams.get('name'), scopeType: 'REGION', value: 200 }]);
            }
            if (url.pathname.includes('/resourceAvailability')) {
              return Response.json({ used: 1, available: 3 });
            }
            if (url.pathname.endsWith('/usage')) {
              // 模拟每账号带 8 页翻页，但 summarizeUsage 强制 maxPages: 5
              const curPage = Number(url.searchParams.get('page') ?? '0');
              return Response.json(
                { items: [{ timeUsageStarted: new Date(nowMs).toISOString(), computedAmount: 1, currency: 'USD' }] },
                { headers: curPage < 7 ? { 'opc-next-page': String(curPage + 1) } : {} },
              );
            }
            return Response.json([]);
          } finally {
            inFlight--;
          }
        },
      });

      // 1a. GET /api/quota?refresh=true：总并发 <= 4、子请求 <= 36、超预算账号返 pendingRefresh=true、已刷新账号回写快照
      const qRes = await workerApp.request(
        'https://oci.example.com/api/quota?refresh=true',
        { headers: adminHeaders() },
        env,
      );
      expect(qRes.status).toBe(200);
      const qData = (await qRes.json()) as {
        quotas: Array<{ accountId: string; cached?: boolean; pendingRefresh?: boolean; cooldownRemainingSec?: number }>;
      };
      expect(maxConcurrent).toBeLessThanOrEqual(4);
      expect(ociCalls).toBeLessThanOrEqual(36);
      const refreshedList = qData.quotas.filter((q) => q.cached === false);
      const deferredList = qData.quotas.filter((q) => q.pendingRefresh === true);
      expect(refreshedList.length).toBeGreaterThanOrEqual(2);
      expect(deferredList.length).toBeGreaterThanOrEqual(1);

      // 验证已刷新账号回写 workspace_snapshots 且紧接再次 refresh=true 遵守冷却 0 次请求
      const firstRefreshedId = refreshedList[0]!.accountId;
      const snap = await getWorkspaceSnapshot(db, firstRefreshedId);
      expect(snap?.cooldown_until).toBe(nowMs + 45_000);
      const callsBeforeCooldown = ociCalls;
      const qCoolRes = await workerApp.request(
        `https://oci.example.com/api/quota?refresh=true&accountId=${firstRefreshedId}`,
        { headers: adminHeaders() },
        env,
      );
      expect(qCoolRes.status).toBe(200);
      expect(ociCalls).toBe(callsBeforeCooldown);
      const qCoolData = (await qCoolRes.json()) as { quotas: Array<{ cached?: boolean; cooldownRemainingSec?: number }> };
      expect(qCoolData.quotas[0]?.cached).toBe(true);
      expect(qCoolData.quotas[0]?.cooldownRemainingSec).toBe(45);

      // 1b. GET /api/billing & /api/v1/billing：每账号最多 5 页 + 总预算 36 + 超预算账号 status='budget_skipped'
      // 6 账号 × 每账号 5 页 = 30，再加 3 个账号确保超过 36
      await seedAccount('acc_q_7', 'Q07', 'ap-tokyo-1');
      await seedAccount('acc_q_8', 'Q08', 'ap-tokyo-1');
      await seedAccount('acc_q_9', 'Q09', 'ap-tokyo-1');
      ociCalls = 0;
      const billRes = await workerApp.request(
        'https://oci.example.com/api/billing',
        { headers: adminHeaders() },
        env,
      );
      expect(billRes.status).toBe(200);
      expect(ociCalls).toBeLessThanOrEqual(36);
      const billData = (await billRes.json()) as { summaries: Array<{ status: string }> };
      expect(billData.summaries.some((s) => s.status === 'budget_skipped')).toBe(true);

      ociCalls = 0;
      const v1BillRes = await workerApp.request(
        'https://oci.example.com/api/v1/billing',
        { headers: { Authorization: `Bearer ${fullApiToken}` } },
        env,
      );
      expect(v1BillRes.status).toBe(200);
      expect(ociCalls).toBeLessThanOrEqual(36);
      const v1BillData = (await v1BillRes.json()) as { data: { summaries: Array<{ status?: string }> } };
      expect(v1BillData.data.summaries.some((s) => s.status === 'budget_skipped')).toBe(true);
    } finally {
      await db.prepare("DELETE FROM accounts WHERE id LIKE 'acc_q_%'").run();
      await db.prepare('DELETE FROM workspace_snapshots').run();
    }

    // 2. POST /api/hunt/batch：同 (accountId, region, ad, shape) 请求内去重缓存 + 超预算隔离返 budget_exceeded
    let huntOciCalls = 0;
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        huntOciCalls++;
        if (url.pathname.endsWith('/availabilityDomains')) {
          return Response.json([{ name: 'AD-1' }]);
        }
        if (url.pathname.endsWith('/shapes')) {
          return Response.json([{ shape: 'VM.Standard.A1.Flex' }, { shape: 'VM.Standard.E2.1.Micro' }]);
        }
        if (url.pathname.endsWith('/images')) {
          return Response.json(
            [{ id: 'ocid1.image.ubuntu24', displayName: 'Canonical-Ubuntu-24.04' }],
            { headers: { 'opc-next-page': 'page-2-ignored' } },
          );
        }
        return Response.json([]);
      },
    });
    const dedupBatch = Array.from({ length: 10 }, (_, idx) => ({
      accountId: 'acc_r2_1',
      region: 'ap-tokyo-1',
      shape: 'VM.Standard.A1.Flex',
      displayName: `batch-dedup-${idx}`,
      autoCreateNetwork: true,
    }));
    const batchRes1 = await workerApp.request(
      'https://oci.example.com/api/hunt/batch',
      { method: 'POST', headers: adminHeaders(), body: JSON.stringify({ items: dedupBatch }) },
      env,
    );
    expect(batchRes1.status).toBe(200);
    const batchData1 = (await batchRes1.json()) as { created: unknown[]; errors: unknown[] };
    expect(batchData1.created).toHaveLength(10);
    expect(batchData1.errors).toHaveLength(0);
    // 10 条同区同规格仅消耗 3 次 OCI 请求（1 AD + 1 shapes + 1 images[maxPages=1]）
    expect(huntOciCalls).toBe(3);

    // 15 个不同区域 × 3 次 OCI = 45 > 36：前 12 条成功，剩余返回 budget_exceeded 而不崩溃
    huntOciCalls = 0;
    const distinctRegions = [
      'ap-tokyo-1', 'ap-osaka-1', 'ap-singapore-1', 'ap-seoul-1', 'ap-chuncheon-1',
      'us-ashburn-1', 'us-phoenix-1', 'us-sanjose-1', 'eu-frankfurt-1', 'eu-amsterdam-1',
      'uk-london-1', 'ca-toronto-1', 'ap-sydney-1', 'ap-melbourne-1', 'ap-mumbai-1',
    ];
    const multiRegionBatch = distinctRegions.map((region, idx) => ({
      accountId: 'acc_r2_1',
      region,
      shape: 'VM.Standard.A1.Flex',
      displayName: `batch-reg-${idx}`,
      autoCreateNetwork: true,
    }));
    const batchRes2 = await workerApp.request(
      'https://oci.example.com/api/hunt/batch',
      { method: 'POST', headers: adminHeaders(), body: JSON.stringify({ items: multiRegionBatch }) },
      env,
    );
    expect(batchRes2.status).toBe(200);
    expect(huntOciCalls).toBeLessThanOrEqual(36);
    const batchData2 = (await batchRes2.json()) as {
      created: unknown[];
      errors: Array<{ code: string }>;
    };
    expect(batchData2.created.length).toBe(12);
    expect(batchData2.errors.length).toBe(3);
    expect(batchData2.errors.every((e) => e.code === 'budget_exceeded')).toBe(true);
    await db.prepare('DELETE FROM hunt_tasks').run();

    // 3. GET /api/instances/:id/metrics：白名单校验 + 上限 8 + 并发 <= 3
    expect(
      (
        await workerApp.request(
          'https://oci.example.com/api/instances/inst_r2_1/metrics?metrics=CpuUtilization,EvilMetric',
          { headers: adminHeaders() },
          env,
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await workerApp.request(
          'https://oci.example.com/api/instances/inst_r2_1/metrics?metrics=CpuUtilization,MemoryUtilization,NetworksBytesIn,NetworksBytesOut,DiskBytesRead,DiskBytesWritten,LoadAverage,DiskIopsRead,DiskIopsWritten',
          { headers: adminHeaders() },
          env,
        )
      ).status,
    ).toBe(422);

    let metricsInFlight = 0;
    let metricsMaxConcurrent = 0;
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async () => {
        metricsInFlight++;
        metricsMaxConcurrent = Math.max(metricsMaxConcurrent, metricsInFlight);
        try {
          await new Promise((r) => setTimeout(r, 8));
          return Response.json([]);
        } finally {
          metricsInFlight--;
        }
      },
    });
    const mRes = await workerApp.request(
      'https://oci.example.com/api/instances/inst_r2_1/metrics?metrics=CpuUtilization,CpuUtilization,MemoryUtilization,NetworksBytesIn,NetworksBytesOut,DiskBytesRead,DiskBytesWritten',
      { headers: adminHeaders() },
      env,
    );
    expect(mRes.status).toBe(200);
    expect(metricsMaxConcurrent).toBeLessThanOrEqual(3);
    const mJson = (await mRes.json()) as { series: Array<{ metric: string }> };
    expect(mJson.series).toHaveLength(6);

    // 4. POST /api/instances/bulk：> 20 台拒绝 422 too_many_instances
    await setSetting(db, 'policy.allow_bulk_actions', 'true');
    const tooManyRes = await workerApp.request(
      'https://oci.example.com/api/instances/bulk',
      {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          action: 'START',
          instanceIds: Array.from({ length: 21 }, (_, i) => `inst-${i}`),
        }),
      },
      env,
    );
    expect(tooManyRes.status).toBe(422);
    expect(((await tooManyRes.json()) as { code: string }).code).toBe('too_many_instances');
  });

  it('R2-BC-P1-03: /api/workspace/summary 45s 租约 > 35s 总超时中止 + 动态预算预留实时核减防止第 3 号误锁 45s 冷却', async () => {
    expect(WORKSPACE_SYNCING_LEASE_MS).toBe(45_000);
    expect(WORKSPACE_PROBE_OVERALL_TIMEOUT_MS).toBe(35_000);
    expect(WORKSPACE_PROBE_OVERALL_TIMEOUT_MS).toBeLessThan(WORKSPACE_SYNCING_LEASE_MS);
    expect(estimateAccountProbeBudget(1)).toBe(18);
    expect(estimateAccountProbeBudget(2)).toBe(27);
    expect(estimateAccountProbeBudget(3)).toBe(36);
    expect(estimateAccountProbeBudget(5)).toBe(36);

    // 1. 整体 AbortController 超时中止慢探测，绝不活过租约且不标红账号
    await db.prepare('DELETE FROM workspace_snapshots').run();
    const seenSignals: AbortSignal[] = [];
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      workspaceTimeouts: { coreMs: 500, quotaMs: 500, monitoringMs: 500, regionStaggerMs: 0, overallMs: 40 },
      fetchImpl: async (_input, init) => {
        if (init?.signal) seenSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted by overall timeout');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    });
    const slowRes = await workerApp.request(
      'https://oci.example.com/api/workspace/summary?accountId=acc_r2_1',
      { headers: adminHeaders() },
      env,
    );
    expect(slowRes.status).toBe(200);
    const slowJson = (await slowRes.json()) as {
      accounts: Array<{ id: string; status: string; syncState: string }>;
    };
    expect(slowJson.accounts.find((a) => a.id === 'acc_r2_1')?.status).toBe('ok');
    expect(slowJson.accounts.find((a) => a.id === 'acc_r2_1')?.syncState).toBe('partial');
    expect(seenSignals.length).toBeGreaterThan(0);
    expect(seenSignals.every((s) => s.aborted)).toBe(true);

    // 2. 3 号并发预算预留核减：Acc1 速完（耗 16 次），Acc2 仍在途仅耗 1 次（剩余预留 17 次）；此时 remaining=23，23 - 17 = 6 < 18 -> Acc3 绝不占槽锁 45s 冷却
    await seedAccount('acc_ws_2', 'WS2', 'ap-tokyo-1');
    await seedAccount('acc_ws_3', 'WS3', 'ap-tokyo-1');
    await db.prepare('DELETE FROM workspace_snapshots').run();
    try {
      let releaseAcc2!: () => void;
      const acc2Gate = new Promise<void>((r) => {
        releaseAcc2 = r;
      });
      setOpsRuntimeOverrides({
        nowMs: () => nowMs,
        workspaceTimeouts: { coreMs: 500, quotaMs: 500, monitoringMs: 500, regionStaggerMs: 0, overallMs: 5_000 },
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          const comp = url.searchParams.get('compartmentId') ?? '';
          const part = url.pathname.split('/').pop() ?? '';
          if (comp.includes('acc_ws_2') && part === 'bootVolumes') {
            await acc2Gate;
          }
          if (part === 'bootVolumes') {
            return Response.json([{ id: 'b1', availabilityDomain: 'AD-1', lifecycleState: 'AVAILABLE', sizeInGBs: 50, vpusPerGB: 10 }]);
          }
          if (part === 'limitValues') {
            return Response.json([{ name: url.searchParams.get('name'), scopeType: 'REGION', value: 200 }]);
          }
          if (part === 'resourceAvailability') {
            return Response.json({ used: 0, available: 2 });
          }
          return Response.json([]);
        },
      });

      const summaryPromise = workerApp.request(
        'https://oci.example.com/api/workspace/summary',
        { headers: adminHeaders() },
        env,
      );
      // 等待 Acc1 完成并让 Worker 1 评估 Acc3 时 Acc2 仍处于在途状态
      await new Promise((r) => setTimeout(r, 40));
      releaseAcc2();
      const wsRes = await summaryPromise;
      expect(wsRes.status).toBe(200);
      const wsData = (await wsRes.json()) as {
        accounts: Array<{ id: string; pendingRefresh?: boolean; cooldownRemainingSec: number; cooldownUntil: number | null }>;
      };
      const acc3 = wsData.accounts.find((a) => a.id === 'acc_ws_3')!;
      expect(acc3.pendingRefresh).toBe(true);
      expect(acc3.cooldownRemainingSec).toBe(0);
      expect(acc3.cooldownUntil).toBeNull();
      // D1 中绝未为 Acc3 写入 45s 冷却槽
      expect(await getWorkspaceSnapshot(db, 'acc_ws_3')).toBeNull();
    } finally {
      await db.prepare("DELETE FROM accounts WHERE id IN ('acc_ws_2', 'acc_ws_3')").run();
      await db.prepare('DELETE FROM workspace_snapshots').run();
    }
  });

  it('R2-BO-P1-01 + R2-BO-P2-01 + R2-BO-P1-02: 救砖 maxPages=1、Step 3 等 DETACHED、瞬态重试、独立清理预算、EventHub.alarm 本地广播零自重入与 SSE rollover 帧', async () => {
    const acc = (await getAccountRow(db, 'acc_r2_1'))!;
    let instState = 'RUNNING';
    let bvaState: 'ATTACHED' | 'DETACHING' | 'DETACHED' = 'ATTACHED';
    let oldVolDeleted = false;
    let imageCalls = 0;
    let transient503Left = 2;
    let tempTerminated = false;
    let failStep6Hard = false;

    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname.endsWith('/instances/inst_r2_1') && method === 'GET') {
          return Response.json({
            id: 'inst_r2_1',
            compartmentId: acc.tenancy_ocid,
            displayName: 'r2-node-1',
            availabilityDomain: 'AD-1',
            lifecycleState: instState,
          });
        }
        if (url.pathname.endsWith('/instances/inst_r2_1') && method === 'POST') {
          instState = url.searchParams.get('action') === 'START' ? 'RUNNING' : 'STOPPED';
          return Response.json({ id: 'inst_r2_1', lifecycleState: instState });
        }
        if (url.pathname.endsWith('/vnicAttachments') && method === 'GET') {
          return Response.json([{ id: 'va-1', subnetId: 'sub-1', lifecycleState: 'ATTACHED' }]);
        }
        if (url.pathname.endsWith('/bootVolumeAttachments') && method === 'GET') {
          if (url.searchParams.get('instanceId') === 'tmp-inst-r2') {
            return Response.json([{ id: 'bva-tmp', bootVolumeId: 'bv-tmp', lifecycleState: 'ATTACHED' }]);
          }
          return Response.json([{ id: 'bva-old-r2', bootVolumeId: 'bv-old-r2', lifecycleState: bvaState }]);
        }
        if (url.pathname.endsWith('/bootVolumeAttachments/bva-old-r2') && method === 'DELETE') {
          bvaState = 'DETACHING';
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/bootVolumeAttachments') && method === 'POST') {
          return Response.json({ id: 'bva-new-r2', bootVolumeId: 'bv-new-r2', lifecycleState: 'ATTACHED' });
        }
        if (url.pathname.endsWith('/bootVolumeBackups') && method === 'POST') {
          return Response.json({ id: 'bk-r2-1', bootVolumeId: 'bv-old-r2', lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname.endsWith('/bootVolumeBackups/bk-r2-1') && method === 'GET') {
          return Response.json({ id: 'bk-r2-1', bootVolumeId: 'bv-old-r2', lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname.endsWith('/bootVolumes/bv-old-r2') && method === 'DELETE') {
          oldVolDeleted = true;
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/bootVolumes/bv-old-r2') && method === 'GET') {
          return Response.json({ id: 'bv-old-r2', lifecycleState: oldVolDeleted ? 'TERMINATED' : 'AVAILABLE' });
        }
        if (url.pathname.endsWith('/images') && method === 'GET') {
          imageCalls++;
          if (transient503Left > 0) {
            transient503Left--;
            return Response.json({ code: 'InternalError', message: 'transient 503' }, { status: 503 });
          }
          // 返回 opc-next-page 模拟 20+ 页历史镜像；maxPages: 1 必须只发 1 次请求且不抛分页上限异常
          return Response.json(
            [{ id: 'img-ubuntu-latest', displayName: 'Canonical-Ubuntu-24.04' }],
            { headers: { 'opc-next-page': 'next-page-token-should-not-follow' } },
          );
        }
        if (url.pathname.endsWith('/instances') && method === 'POST') {
          return Response.json({ id: 'tmp-inst-r2', lifecycleState: 'RUNNING', availabilityDomain: 'AD-1' });
        }
        if (url.pathname.endsWith('/instances/tmp-inst-r2') && method === 'GET') {
          return Response.json({ id: 'tmp-inst-r2', lifecycleState: 'RUNNING' });
        }
        if (url.pathname.endsWith('/instances/tmp-inst-r2') && method === 'DELETE') {
          tempTerminated = true;
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith('/bootVolumes') && method === 'POST') {
          if (failStep6Hard) {
            return Response.json({ code: 'InvalidParameter', message: 'hard failure' }, { status: 400 });
          }
          return Response.json({ id: 'bv-new-r2', lifecycleState: 'AVAILABLE', sizeInGBs: 47 });
        }
        if (url.pathname.endsWith('/bootVolumes/bv-new-r2') && method === 'GET') {
          return Response.json({ id: 'bv-new-r2', lifecycleState: 'AVAILABLE', sizeInGBs: 47 });
        }
        return Response.json([]);
      },
    });

    // 1. 原子建单 + 同实例并发建单触发唯一索引 409
    const started = await startAutoRescueJob(env, box, acc, 'ap-tokyo-1', 'inst_r2_1', {
      authMode: 'random_password',
      confirmInstanceName: 'r2-node-1',
    });
    const rawInserted = await db
      .prepare('SELECT result FROM jobs WHERE id = ?')
      .bind(started.jobId)
      .first<{ result: string }>();
    expect(JSON.parse(rawInserted!.result).encryptedPassword).toMatch(/^v2\./);
    await expect(
      startAutoRescueJob(env, box, acc, 'ap-tokyo-1', 'inst_r2_1', {
        authMode: 'random_password',
        confirmInstanceName: 'r2-node-1',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'rescue_already_running' });

    // 2. 通过真实 EventHub.alarm() 推进：验证零 self stub.fetch('/broadcast') 且本地 WS 收到广播
    const wsFrames: string[] = [];
    let selfBroadcastFetches = 0;
    const storageMap = new Map<string, unknown>([
      [`${RESCUE_KEY_PREFIX}${started.jobId}`, { jobId: started.jobId, scheduledAt: nowMs }],
    ]);
    let alarmAt: number | null = null;
    const mockWs = { send: (msg: string) => wsFrames.push(msg), close: () => {} } as unknown as WebSocket;
    const hubEnv: Env = {
      ...env,
      EVENT_HUB: {
        idFromName: () => ({ toString: () => 'global' }) as DurableObjectId,
        get: () =>
          ({
            fetch: async (input: RequestInfo | URL) => {
              if (String(input).includes('/broadcast')) selfBroadcastFetches++;
              return Response.json({ ok: true });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const mockCtx = {
      getWebSockets: () => [mockWs],
      acceptWebSocket: () => {},
      storage: {
        get: async <T>(k: string) => storageMap.get(k) as T | undefined,
        put: async (k: string, v: unknown) => {
          storageMap.set(k, v);
        },
        delete: async (k: string) => storageMap.delete(k),
        list: async <T>(opts?: { prefix?: string }) => {
          const out = new Map<string, T>();
          for (const [k, v] of storageMap.entries()) {
            if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, v as T);
          }
          return out;
        },
        getAlarm: async () => alarmAt,
        setAlarm: async (ts: number) => {
          alarmAt = ts;
        },
      },
    } as unknown as DurableObjectState;
    const hub = new EventHub(mockCtx, hubEnv);

    // 推进至 Step 3 waiting：此时 bvaState === 'DETACHING'，绝不可删除原引导卷！
    for (let i = 0; i < 6; i++) {
      await hub.alarm();
    }
    expect(oldVolDeleted).toBe(false);
    expect(selfBroadcastFetches).toBe(0);
    expect(wsFrames.length).toBeGreaterThan(0);

    // 分离完成后继续推进：穿过 Step 5（2 次 503 瞬态重试恢复 + maxPages=1 仅 1 次成功拉取镜像）直至完成
    bvaState = 'DETACHED';
    for (let i = 0; i < 16; i++) {
      if (!storageMap.has(`${RESCUE_KEY_PREFIX}${started.jobId}`)) break;
      await hub.alarm();
    }
    expect(oldVolDeleted).toBe(true);
    // 2 次 503 重试 + 1 次成功（带 opc-next-page 未翻第 2 页）= 3
    expect(imageCalls).toBe(3);
    expect(selfBroadcastFetches).toBe(0);
    expect(storageMap.has(`${RESCUE_KEY_PREFIX}${started.jobId}`)).toBe(false);
    const completed = await db
      .prepare('SELECT status FROM jobs WHERE id = ?')
      .bind(started.jobId)
      .first<{ status: string }>();
    expect(completed?.status).toBe('succeeded');

    // 3. 验证主预算耗尽时 failStep 仍能用独立 SubrequestBudget(2) 回收 tempInstanceId
    failStep6Hard = true;
    tempTerminated = false;
    instState = 'RUNNING';
    bvaState = 'ATTACHED';
    oldVolDeleted = false;
    transient503Left = 0;
    const job2 = await startAutoRescueJob(env, box, acc, 'ap-tokyo-1', 'inst_r2_1', {
      authMode: 'random_password',
      confirmInstanceName: 'r2-node-1',
    });
    // 推进到 Step 6
    for (let i = 0; i < 12; i++) {
      const row = await db.prepare('SELECT result FROM jobs WHERE id = ?').bind(job2.jobId).first<{ result: string }>();
      const st = JSON.parse(row!.result) as { step: number; substep?: string };
      if (st.step === 3 && st.substep === 'waiting') bvaState = 'DETACHED';
      if (st.step === 6) break;
      await advanceRescueJob(env, box, job2.jobId);
    }
    // 仅给 2 个子请求预算：listBootVolumeAttachments(1) + createBootVolume 400(1) 耗尽主预算至 0；failStep 必须靠独立清理预算回收临时实例！
    const tightBudget = new SubrequestBudget(2);
    const failRes = await advanceRescueJob(env, box, job2.jobId, tightBudget);
    expect(tightBudget.remaining).toBe(0);
    expect(failRes.done).toBe(true);
    expect(failRes.job?.status).toBe('failed');
    expect(tempTerminated).toBe(true);
    expect(RESCUE_MAX_TRANSIENT_RETRIES).toBe(5);

    // 4. 验证 EventHub SSE 达到 MAX_SSE_LIFETIME_MS 关闭前先发 rollover 语义事件帧
    vi.useFakeTimers();
    const sseResp = await hub.fetch(new Request('https://event-hub.internal/events', { method: 'GET' }));
    expect(sseResp.status).toBe(200);
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    const firstChunk = await reader.read();
    chunks.push(decoder.decode(firstChunk.value));
    vi.advanceTimersByTime(MAX_SSE_LIFETIME_MS + 10);
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(decoder.decode(next.value));
    }
    const allSse = chunks.join('');
    expect(allSse).toContain('event: rollover\ndata: {"reason":"lifecycle"}\n\n');
    vi.useRealTimers();
  });

  it('R2-BC-P2-03 + R2-BC-P2-04 + R2-BO-P2-03 + R2-BC-P3-01: OAuth /oauth/token 双维限频、viewer 读隔离、viewer 自撤销会话、OpenAPI PUBLIC_ORIGIN', async () => {
    // 1. R2-BC-P3-01: OpenAPI servers[0].url 尊重 PUBLIC_ORIGIN
    const oaRes = await workerApp.request('http://127.0.0.1:8080/api/v1/openapi.json', {}, env);
    expect(oaRes.status).toBe(200);
    const oaJson = (await oaRes.json()) as { servers: Array<{ url: string }> };
    expect(oaJson.servers[0]?.url).toContain('https://public.example.com');

    // 2. R2-BC-P2-04: viewer 访问敏感只读端点统一返回 403 admin_required
    for (const path of [
      '/api/audit',
      '/api/audit/export',
      '/api/audit-logs',
      '/api/audit-logs/export',
      '/api/accounts/acc_r2_1/cloud-audit',
      '/api/accounts/acc_r2_1/iam/users',
      '/api/accounts/acc_r2_1/iam/settings',
      '/api/cloudflare/zones',
      '/api/cloudflare/zones/z1/records',
    ]) {
      const r = await workerApp.request(`https://oci.example.com${path}`, { headers: viewerHeaders() }, env);
      expect(r.status, `viewer GET ${path}`).toBe(403);
      expect(((await r.json()) as { code: string }).code).toBe('admin_required');
    }

    // 3. R2-BO-P2-03: 开启全局 requireTotpForDanger 后，viewer 可自撤销会话（无 TOTP 直通；有 TOTP 验 TOTP 后通过，绝不误报 403 admin_required）
    await setSetting(db, 'policy.require_totp_for_danger', 'true');
    const revokeNoTotp = await workerApp.request(
      'https://oci.example.com/api/auth/sessions/revoke-all',
      { method: 'POST', headers: viewerHeaders(viewerToken) },
      env,
    );
    expect(revokeNoTotp.status).toBe(200);

    // 绑定 TOTP 的 viewer
    const setupTotp = await workerApp.request(
      'https://oci.example.com/api/auth/totp/setup',
      { method: 'POST', headers: viewerHeaders(viewerTotpToken) },
      env,
    );
    const { secret } = (await setupTotp.json()) as { secret: string };
    const enableTotp = await workerApp.request(
      'https://oci.example.com/api/auth/totp/enable',
      {
        method: 'POST',
        headers: viewerHeaders(viewerTotpToken),
        body: JSON.stringify({ code: await generateTotpCode(secret) }),
      },
      env,
    );
    expect(enableTotp.status).toBe(200);
    const newCookie = (enableTotp.headers.get('Set-Cookie') ?? '').match(/cfoci_session=[^;]+/)![0];

    // 未带 TOTP 码应报 403 danger_totp_required（绝非 admin_required）
    const revokeNeedCode = await workerApp.request(
      'https://oci.example.com/api/auth/sessions/revoke-all',
      { method: 'POST', headers: { Cookie: newCookie, 'X-OCI-Tools': '1' } },
      env,
    );
    expect(revokeNeedCode.status).toBe(403);
    expect(((await revokeNeedCode.json()) as { code: string }).code).toBe('danger_totp_required');

    // 带合法 TOTP 码成功撤销自身会话
    const revokeOk = await workerApp.request(
      'https://oci.example.com/api/auth/sessions/revoke-all',
      {
        method: 'POST',
        headers: {
          Cookie: newCookie,
          'X-OCI-Tools': '1',
          'X-OCI-TOTP-Code': await generateTotpCode(secret, Date.now() + 30_000),
        },
      },
      env,
    );
    expect(revokeOk.status).toBe(200);

    // 4. R2-BC-P2-03: POST /oauth/token 失败路径 clientId 15次/5分 + IP 30次/5分限频
    for (let i = 0; i < 15; i++) {
      const r = await workerApp.request(
        'https://public.example.com/oauth/token',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': `198.51.100.${i + 1}`,
          },
          body: 'grant_type=authorization_code&client_id=cid_brute_1&code=bad&redirect_uri=https://a.example.com/cb&code_verifier=abc',
        },
        env,
      );
      expect(r.status).toBe(401);
    }
    const clientLimited = await workerApp.request(
      'https://public.example.com/oauth/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '198.51.100.99',
        },
        body: 'grant_type=authorization_code&client_id=cid_brute_1&code=bad&redirect_uri=https://a.example.com/cb&code_verifier=abc',
      },
      env,
    );
    expect(clientLimited.status).toBe(429);
    expect(((await clientLimited.json()) as { error: string }).error).toBe('rate_limited');

    // 单 IP 30 次后第 31 次返回 429 rate_limited
    for (let i = 0; i < 30; i++) {
      const r = await workerApp.request(
        'https://public.example.com/oauth/token',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': '203.0.113.55',
          },
          body: `grant_type=unsupported_grant`,
        },
        env,
      );
      expect(r.status).toBe(400);
    }
    const ipLimited = await workerApp.request(
      'https://public.example.com/oauth/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '203.0.113.55',
        },
        body: 'grant_type=unsupported_grant',
      },
      env,
    );
    expect(ipLimited.status).toBe(429);
    expect(((await ipLimited.json()) as { error: string }).error).toBe('rate_limited');
  });

  it('R3-P2-01 + R3-P2-02: /api/quota?refresh=true 租约锁/乐观围栏/3-AD 中途撞预算不误锁 45s；/accounts/:id/images 与 /quota 免费额度护栏', async () => {
    // 1. R3-P2-01a: 3-AD 多号中途撞预算不误锁 45s 冷却
    // 构造 3 个无缓存 AD 账号：Acc1 耗 11（1 个 3-AD 指标 + 3 个 REGION 指标），Acc2 耗 13（2 个 3-AD + 2 个 REGION），
    // 合计耗 24、剩余 12 刚好通过无缓存 AD 门控（12），Acc3 为全 3-AD（需 17 次 > 12），中途撞 OciSubrequestBudgetError / skipped_stopped，
    // 断言 Acc3 返回 pendingRefresh=true 且绝不被锁入 45s 冷却（cooldown_until === 0）
    await seedAccount('acc_r3_2', 'R32', 'ap-tokyo-1');
    await seedAccount('acc_r3_3', 'R33', 'ap-tokyo-1');
    await db.prepare('DELETE FROM workspace_snapshots').run();
    try {
      let totalQuotaCalls = 0;
      setOpsRuntimeOverrides({
        nowMs: () => nowMs,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          const comp = url.searchParams.get('compartmentId') ?? '';
          const name = url.searchParams.get('name') ?? '';
          totalQuotaCalls++;
          if (url.pathname.endsWith('/availabilityDomains')) {
            return Response.json([{ name: 'AD-1' }, { name: 'AD-2' }, { name: 'AD-3' }]);
          }
          if (url.pathname.endsWith('/limitValues')) {
            if (comp.includes('acc_r2_1')) {
              return Response.json([{ name, scopeType: name.includes('micro') ? 'AD' : 'REGION', value: 2 }]);
            }
            if (comp.includes('acc_r3_2')) {
              const isAd = name.includes('micro') || name.includes('core');
              return Response.json([{ name, scopeType: isAd ? 'AD' : 'REGION', value: 2 }]);
            }
            // acc_r3_3：全部 4 项均为 AD 级（1 AD 列表 + 4 limitValues + 12 resourceAvailability = 17 > 12）
            return Response.json([{ name, scopeType: 'AD', value: 2 }]);
          }
          if (url.pathname.includes('/resourceAvailability')) {
            return Response.json({ used: 0, available: 2 });
          }
          return Response.json([]);
        },
      });

      const r3QuotaRes = await workerApp.request(
        'https://oci.example.com/api/quota?refresh=true',
        { headers: adminHeaders() },
        env,
      );
      expect(r3QuotaRes.status).toBe(200);
      expect(totalQuotaCalls).toBeLessThanOrEqual(36);
      const r3QuotaJson = (await r3QuotaRes.json()) as {
        quotas: Array<{ accountId: string; pendingRefresh?: boolean; cached?: boolean }>;
      };
      const q3 = r3QuotaJson.quotas.find((q) => q.accountId === 'acc_r3_3')!;
      expect(q3.pendingRefresh).toBe(true);
      const snap3 = await getWorkspaceSnapshot(db, 'acc_r3_3');
      // 绝不误锁 45s 冷却（未写库或 cooldown_until === 0）
      expect(snap3?.cooldown_until ?? 0).toBe(0);

      // 2. R3-P2-01b: 并发 /api/quota?refresh=true 租约互斥（返回 syncing=true，不双打 OCI）+ 乐观围栏防覆写 invalidateWorkspace
      await db.prepare('DELETE FROM workspace_snapshots').run();
      let releaseFirstQuota!: () => void;
      let markQuotaInFlight!: () => void;
      const quotaGate = new Promise<void>((r) => {
        releaseFirstQuota = r;
      });
      const quotaEntered = new Promise<void>((r) => {
        markQuotaInFlight = r;
      });
      let quotaProbeCalls = 0;

      setOpsRuntimeOverrides({
        nowMs: () => nowMs,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          quotaProbeCalls++;
          if (url.pathname.endsWith('/limitValues')) {
            markQuotaInFlight();
            await quotaGate;
            return Response.json([{ name: url.searchParams.get('name'), scopeType: 'REGION', value: 200 }]);
          }
          if (url.pathname.includes('/resourceAvailability')) {
            return Response.json({ used: 1, available: 3 });
          }
          return Response.json([]);
        },
      });

      const p1 = workerApp.request(
        'https://oci.example.com/api/quota?refresh=true&accountId=acc_r2_1',
        { headers: adminHeaders() },
        env,
      );
      await quotaEntered;

      // 并发第二个请求命中同步租约，直接返 syncing=true 且绝不重复打 OCI
      const concurrentRes = await workerApp.request(
        'https://oci.example.com/api/quota?refresh=true&accountId=acc_r2_1',
        { headers: adminHeaders() },
        env,
      );
      expect(concurrentRes.status).toBe(200);
      const concurrentJson = (await concurrentRes.json()) as {
        quotas: Array<{ accountId: string; cached?: boolean; syncing?: boolean }>;
      };
      expect(concurrentJson.quotas[0]?.cached).toBe(true);
      expect(concurrentJson.quotas[0]?.syncing).toBe(true);

      // 在途期间触发写操作 invalidateWorkspace -> 乐观围栏必须阻断旧探测覆写 dirty=true 与 cooldown_until=0
      await invalidateWorkspace(db, 'acc_r2_1');
      releaseFirstQuota();
      expect((await p1).status).toBe(200);
      // 并发双请求仅执行单号 1 轮配额查询（8 次），绝非双打（16 次）
      expect(quotaProbeCalls).toBe(8);
      const fencedSnap = await getWorkspaceSnapshot(db, 'acc_r2_1');
      expect(fencedSnap?.cooldown_until).toBe(0);
      expect(JSON.parse(fencedSnap!.payload_json).dirty).toBe(true);
    } finally {
      await db.prepare("DELETE FROM accounts WHERE id IN ('acc_r3_2', 'acc_r3_3')").run();
      await db.prepare('DELETE FROM workspace_snapshots').run();
    }

    // 3. R3-P2-02: GET /api/accounts/:id/images 强制 maxPages=3、limit=50、maxRetries=0
    let imgPagesFetched = 0;
    let imgLimitSeen = '';
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        imgPagesFetched++;
        imgLimitSeen = url.searchParams.get('limit') ?? '';
        return Response.json(
          [{ id: `img-p-${imgPagesFetched}`, displayName: `Ubuntu-${imgPagesFetched}` }],
          { headers: { 'opc-next-page': `page-${imgPagesFetched + 1}` } },
        );
      },
    });
    const imgRes = await workerApp.request(
      'https://oci.example.com/api/accounts/acc_r2_1/images',
      { headers: adminHeaders() },
      env,
    );
    expect(imgRes.status).toBe(200);
    expect(imgPagesFetched).toBe(3);
    expect(imgLimitSeen).toBe('50');
    const imgJson = (await imgRes.json()) as { images: Array<{ id: string }> };
    expect(imgJson.images).toHaveLength(3);

    // 验证 /images 遇 503 时 maxRetries=0（仅 1 次请求，不重试 3 次）
    let img503Calls = 0;
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async () => {
        img503Calls++;
        return Response.json({ code: 'InternalError', message: 'boom' }, { status: 503 });
      },
    });
    const imgFailRes = await workerApp.request(
      'https://oci.example.com/api/accounts/acc_r2_1/images',
      { headers: adminHeaders() },
      env,
    );
    expect(imgFailRes.status).toBeGreaterThanOrEqual(500);
    expect(img503Calls).toBe(1);

    // 4. R3-P2-02: GET /api/accounts/:id/quota 强制 maxConcurrency=2、SubrequestBudget(24)、maxRetries=0
    let accQuotaInFlight = 0;
    let accQuotaMaxConc = 0;
    let accQuotaCalls = 0;
    setOpsRuntimeOverrides({
      nowMs: () => nowMs,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        accQuotaCalls++;
        accQuotaInFlight++;
        accQuotaMaxConc = Math.max(accQuotaMaxConc, accQuotaInFlight);
        try {
          await new Promise((r) => setTimeout(r, 8));
          if (url.pathname.endsWith('/availabilityDomains')) {
            return Response.json([{ name: 'AD-1' }, { name: 'AD-2' }, { name: 'AD-3' }]);
          }
          if (url.pathname.endsWith('/limitValues')) {
            return Response.json([{ name: url.searchParams.get('name'), scopeType: 'AD', value: 2 }]);
          }
          if (url.pathname.includes('/resourceAvailability')) {
            return Response.json({ used: 0, available: 2 });
          }
          return Response.json([]);
        } finally {
          accQuotaInFlight--;
        }
      },
    });
    const accQuotaRes = await workerApp.request(
      'https://oci.example.com/api/accounts/acc_r2_1/quota',
      { headers: adminHeaders() },
      env,
    );
    expect(accQuotaRes.status).toBe(200);
    expect(accQuotaMaxConc).toBeLessThanOrEqual(2);
    expect(accQuotaCalls).toBeLessThanOrEqual(24);
  });
});
