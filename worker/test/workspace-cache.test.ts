import { generateKeyPairSync } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CryptoBox, sha256Hex } from '../src/crypto';
import { ensureSchema } from '../src/db';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import {
  WORKSPACE_CORE_TIMEOUT_MS,
  WORKSPACE_MONITORING_TIMEOUT_MS,
  WORKSPACE_NORMAL_COOLDOWN_MS,
  WORKSPACE_OCI_CONCURRENCY,
  WORKSPACE_QUOTA_TIMEOUT_MS,
  WORKSPACE_RATE_LIMIT_COOLDOWN_MS,
  WORKSPACE_RATE_LIMIT_MAX_COOLDOWN_MS,
  WORKSPACE_REGION_STAGGER_MS,
  WORKSPACE_SQL,
  clearWorkspaceSnapshot,
  invalidateWorkspace,
  resetWorkspaceMemoryForTesting,
} from '../src/routes/workspace';
import { accountKeyAad } from '../src/services/accountsvc';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { Env } from '../src/types/env';

interface SummaryAccount {
  id: string;
  status: string;
  lastError: string;
  accountMayBeInvalid?: boolean;
  syncState: string;
  syncWarning: string;
  syncedAt: number | null;
  quotaSyncedAt: number | null;
  cooldownUntil: number | null;
  cooldownRemainingSec: number;
  rateLimited: boolean;
  remainingArmOcpu: number | null;
  remainingArmMemGb: number | null;
  remainingAmdMicro: number | null;
  remainingFreeDiskGb: number | null;
  idleVolumeGb: number | null;
  idleVolumeCount: number | null;
  monthlyEgressGb: number | null;
}

interface SummaryResponse {
  accounts: SummaryAccount[];
  instances: Array<{ id: string; openPorts: string[]; monthlyEgressGb: number | null }>;
  meta: {
    cached: boolean;
    syncedAt: number | null;
    cooldownRemainingSec: number;
    rateLimited: boolean;
    warnings: string[];
    refreshedAccountId?: string;
  };
}

describe('CFOCI v3 工作台 L2 D1 快照缓存、OCI 节流冷却、429 退避与超时不误判账号异常', () => {
  const app = createOpsApp();
  const headers = { Cookie: 'cfoci_session=demo_token_placeholder', 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
  const osaka = 'ap-osaka-1';
  const tokyo = 'ap-tokyo-1';

  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let now = Date.UTC(2026, 11, 20, 8, 0, 0);

  const call = (path: string, method = 'GET') =>
    app.request('/api/' + path, { method, headers }, env);

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response(); } }',
      d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
    env = { DB: db, ENCRYPTION_SECRET: 'demo_token_placeholder' } as Env;
    await ensureSchema(db);

    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    await db.prepare("INSERT INTO users(id, username, password_hash, created_at, updated_at) VALUES ('u','demo','',0,0)").run();
    await db
      .prepare("INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES (?,'u',0,?)")
      .bind(await sha256Hex('demo_token_placeholder'), Math.floor(now / 1000) + 86400 * 30)
      .run();

    const box = await CryptoBox.resolve(env, db);
    const encKeyA = await box.encrypt(String(key), accountKeyAad('osa'));
    const encKeyB = await box.encrypt(String(key), accountKeyAad('tyo'));

    await db
      .prepare(`INSERT INTO accounts
        (id,alias,code,color_index,tenancy_ocid,user_ocid,fingerprint,key_ciphertext,default_region,home_region,subscribed_regions,status,created_at,updated_at)
        VALUES ('osa','Osaka Prod','OSA',1,'tenancy-osa','user-osa','',?,'ap-osaka-1','ap-osaka-1','ap-osaka-1','ok',1,1)`)
      .bind(encKeyA)
      .run();
    await db
      .prepare(`INSERT INTO accounts
        (id,alias,code,color_index,tenancy_ocid,user_ocid,fingerprint,key_ciphertext,default_region,home_region,subscribed_regions,status,created_at,updated_at)
        VALUES ('tyo','Tokyo Prod','TYO',2,'tenancy-tyo','user-tyo','',?,'ap-tokyo-1','ap-tokyo-1','ap-tokyo-1','ok',2,2)`)
      .bind(encKeyB)
      .run();
  });

  beforeEach(async () => {
    now = Date.UTC(2026, 11, 20, 8, 0, 0);
    await db.batch([
      db.prepare('DELETE FROM workspace_snapshots'),
      db.prepare('DELETE FROM instances'),
      db.prepare("UPDATE accounts SET subscribed_regions = default_region, status = 'ok', status_message = ''"),
    ]);
    await clearWorkspaceSnapshot(db);
    await db
      .prepare(`INSERT INTO instances
        (id, account_id, region, display_name, shape, lifecycle_state, ocpus, memory_gb, vnic_id, subnet_id, public_ip)
        VALUES ('inst-osa-1','osa','ap-osaka-1','osa-arm-1','VM.Standard.A1.Flex','RUNNING',1,6,'nic-osa-1','sub-osa-1','198.51.100.11'),
               ('inst-tyo-1','tyo','ap-tokyo-1','tyo-arm-1','VM.Standard.A1.Flex','RUNNING',1,6,'nic-tyo-1','sub-tyo-1','203.0.113.22')`)
      .run();
  });

  afterEach(resetOpsRuntimeOverrides);
  afterAll(async () => {
    await mf.dispose();
  });

  function installHealthyOciMock(opts: {
    onCall?: (url: URL, comp: string, part: string) => Response | Promise<Response> | undefined;
    delayMs?: number;
  } = {}) {
    const calls: Array<{ comp: string; part: string; region: string }> = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    const byCompInFlight = new Map<string, number>();
    const byCompMax = new Map<string, number>();

    setOpsRuntimeOverrides({
      nowMs: () => now,
      workspaceTimeouts: { coreMs: 200, quotaMs: 180, monitoringMs: 180, regionStaggerMs: 10 },
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const comp = url.searchParams.get('compartmentId') ?? '';
        const part = url.pathname.split('/').pop() ?? '';
        const hostMatch = url.hostname.match(/\.([a-z]{2}-[a-z]+-\d+)\.oraclecloud\.com/);
        const region = hostMatch?.[1] ?? '';

        calls.push({ comp, part, region });
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        const curComp = (byCompInFlight.get(comp) ?? 0) + 1;
        byCompInFlight.set(comp, curComp);
        byCompMax.set(comp, Math.max(byCompMax.get(comp) ?? 0, curComp));

        try {
          if (opts.delayMs) {
            await new Promise((r) => setTimeout(r, opts.delayMs));
          }
          const custom = opts.onCall?.(url, comp, part);
          if (custom !== undefined) {
            return await custom;
          }
          const isOsa = comp === 'tenancy-osa';
          switch (part) {
            case 'bootVolumes':
              return Response.json([
                {
                  id: isOsa ? 'boot-osa-1' : 'boot-tyo-1',
                  availabilityDomain: 'AD-1',
                  lifecycleState: 'AVAILABLE',
                  sizeInGBs: 50,
                  vpusPerGB: 10,
                },
              ]);
            case 'volumes':
              return Response.json([]);
            case 'bootVolumeAttachments':
              return Response.json([
                {
                  instanceId: isOsa ? 'inst-osa-1' : 'inst-tyo-1',
                  bootVolumeId: isOsa ? 'boot-osa-1' : 'boot-tyo-1',
                  lifecycleState: 'ATTACHED',
                },
              ]);
            case 'volumeAttachments':
              return Response.json([]);
            case 'subnets':
              return Response.json([
                { id: isOsa ? 'sub-osa-1' : 'sub-tyo-1', securityListIds: [isOsa ? 'sl-osa-1' : 'sl-tyo-1'] },
              ]);
            case 'securityLists':
              return Response.json([
                {
                  id: isOsa ? 'sl-osa-1' : 'sl-tyo-1',
                  displayName: 'Default SL',
                  ingressSecurityRules: [
                    { protocol: '6', tcpOptions: { destinationPortRange: { min: 443, max: 443 } } },
                  ],
                },
              ]);
            case 'vnicAttachments':
              return Response.json([
                {
                  instanceId: isOsa ? 'inst-osa-1' : 'inst-tyo-1',
                  vnicId: isOsa ? 'nic-osa-1' : 'nic-tyo-1',
                  subnetId: isOsa ? 'sub-osa-1' : 'sub-tyo-1',
                  nicIndex: 0,
                  lifecycleState: 'ATTACHED',
                },
              ]);
            case 'summarizeMetricsData':
              return Response.json([
                {
                  dimensions: { resourceId: isOsa ? 'nic-osa-1' : 'nic-tyo-1' },
                  aggregatedDatapoints: [{ value: 2 * 1024 ** 3 }],
                },
              ]);
            case 'limitValues':
              return Response.json([
                { name: url.searchParams.get('name'), scopeType: 'REGION', value: 200 },
              ]);
            case 'resourceAvailability': {
              if (url.pathname.includes('micro')) {
                return Response.json({ used: 0, available: 2 });
              }
              if (url.pathname.includes('storage')) {
                return Response.json({ used: 50, available: 150 });
              }
              if (url.pathname.includes('core')) {
                return Response.json({ used: 1, available: 3 });
              }
              if (url.pathname.includes('memory')) {
                return Response.json({ used: 6, available: 18 });
              }
              return Response.json({ used: 0, available: 200 });
            }
            default:
              return Response.json([]);
          }
        } finally {
          inFlight--;
          byCompInFlight.set(comp, Math.max(0, (byCompInFlight.get(comp) ?? 1) - 1));
        }
      },
    });

    return { calls, getMaxConcurrent: () => maxConcurrent, byCompMax };
  }

  it('固化限流/超时/冷却生产默认常数，并确保所有 D1 核心查询 EXPLAIN 零全表扫', async () => {
    expect(WORKSPACE_NORMAL_COOLDOWN_MS).toBe(45_000);
    expect(WORKSPACE_RATE_LIMIT_COOLDOWN_MS).toBe(120_000);
    expect(WORKSPACE_RATE_LIMIT_MAX_COOLDOWN_MS).toBe(300_000);
    expect(WORKSPACE_OCI_CONCURRENCY).toBe(2);
    expect(WORKSPACE_REGION_STAGGER_MS).toBe(200);
    expect(WORKSPACE_CORE_TIMEOUT_MS).toBe(8_000);
    expect(WORKSPACE_QUOTA_TIMEOUT_MS).toBe(7_000);
    expect(WORKSPACE_MONITORING_TIMEOUT_MS).toBe(7_000);

    for (const query of [
      ...WORKSPACE_SQL,
      'SELECT * FROM workspace_snapshots WHERE account_id = ?',
    ]) {
      const stmt = query.includes('?') ? db.prepare('EXPLAIN QUERY PLAN ' + query).bind('osa') : db.prepare('EXPLAIN QUERY PLAN ' + query);
      const plan = await stmt.all<{ detail: string }>();
      const text = plan.results.map((r) => r.detail).join(' | ');
      expect(text, `Query should avoid full table scan: ${query}`).not.toMatch(/SCAN|AUTOMATIC/);
    }
  });

  it('默认读取 D1 持久化快照：模拟 Workers 冷启动清空内存后第 2 次请求执行 0 次 OCI 调用且保留完整数据', async () => {
    const mock = installHealthyOciMock();

    const first = (await (await call('workspace/summary')).json()) as SummaryResponse;
    expect(first.meta.cached).toBe(false);
    expect(first.meta.cooldownRemainingSec).toBe(45);
    const osa1 = first.accounts.find((a) => a.id === 'osa')!;
    expect(osa1).toMatchObject({
      status: 'ok',
      syncState: 'fresh',
      syncWarning: '',
      remainingArmOcpu: 1,
      remainingArmMemGb: 6,
      remainingAmdMicro: 2,
      remainingFreeDiskGb: 150,
      monthlyEgressGb: 2,
    });
    const firstCalls = mock.calls.length;
    expect(firstCalls).toBeGreaterThan(0);

    // 模拟全新 Cloudflare Workers Isolate 冷启动（清空进程内存，且将 fetchImpl 设为禁止任何外部请求）
    resetWorkspaceMemoryForTesting(db);
    setOpsRuntimeOverrides({
      nowMs: () => now + 5_000,
      fetchImpl: async () => {
        throw new Error('D1 缓存命中时严禁发起 OCI 请求');
      },
    });

    const second = (await (await call('workspace/summary')).json()) as SummaryResponse;
    expect(second.meta.cached).toBe(true);
    expect(second.meta.cooldownRemainingSec).toBe(40);
    expect(second.accounts.find((a) => a.id === 'osa')).toMatchObject({
      status: 'ok',
      syncState: 'cached',
      remainingArmOcpu: 1,
      remainingArmMemGb: 6,
      remainingAmdMicro: 2,
      remainingFreeDiskGb: 150,
      monthlyEgressGb: 2,
    });
    expect(second.instances.find((i) => i.id === 'inst-osa-1')).toMatchObject({
      openPorts: ['443'],
      monthlyEgressGb: 2,
    });

    // /api/quota 默认也直接命中 D1 快照，执行 0 次 OCI 请求
    const quotaRes = (await (await call('quota')).json()) as {
      quotas: Array<{ accountId: string; cached?: boolean; items: Array<{ key: string; known: boolean }> | null }>;
    };
    expect(quotaRes.quotas.find((q) => q.accountId === 'osa')?.cached).toBe(true);
    expect(quotaRes.quotas.find((q) => q.accountId === 'osa')?.items?.every((it) => it.known)).toBe(true);
  });

  it('45 秒冷却拦截防连点刷爆 + 并发单飞去重 + 单账号并发 <= 2 节流控制', async () => {
    // 为 osa 绑定两个区域验证多区域串行错峰且单账号在途并发不超过 2
    await db
      .prepare("UPDATE accounts SET subscribed_regions = 'ap-osaka-1,ap-tokyo-1' WHERE id = 'osa'")
      .run();

    const mock = installHealthyOciMock({ delayMs: 8 });
    await call('workspace/summary');
    expect(mock.byCompMax.get('tenancy-osa') ?? 0).toBeLessThanOrEqual(WORKSPACE_OCI_CONCURRENCY);
    expect(mock.byCompMax.get('tenancy-tyo') ?? 0).toBeLessThanOrEqual(WORKSPACE_OCI_CONCURRENCY);
    const countAfterFirst = mock.calls.length;

    // 10 秒后主动点 ?refresh=true → 触发 45 秒 D1 冷却保护，0 次新 OCI 请求
    now += 10_000;
    const cooled = (await (await call('workspace/summary?refresh=true')).json()) as SummaryResponse;
    expect(mock.calls.length).toBe(countAfterFirst);
    expect(cooled.meta.cached).toBe(true);
    expect(cooled.meta.cooldownRemainingSec).toBe(35);
    expect(cooled.accounts.find((a) => a.id === 'osa')).toMatchObject({
      status: 'ok',
      syncState: 'cooldown',
      syncWarning: expect.stringContaining('35s'),
    });

    // 冷却期满后并发发出 3 个 ?refresh=true → 进程内单飞合并为 1 次远端探测
    now += 40_000;
    const beforeFlight = mock.calls.length;
    const [r1, r2, r3] = await Promise.all([
      call('workspace/summary?refresh=true&accountId=osa'),
      call('workspace/summary?refresh=true&accountId=osa'),
      call('workspace/summary?refresh=true&accountId=osa'),
    ]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    const callsDuringFlight = mock.calls.slice(beforeFlight);
    // 单账号精准刷新绝不触碰 tyo
    expect(callsDuringFlight.filter((c) => c.comp === 'tenancy-tyo')).toHaveLength(0);
    // 2 个区域各查 1 次 bootVolumes（单飞去重，绝非 3 倍！）
    expect(callsDuringFlight.filter((c) => c.comp === 'tenancy-osa' && c.part === 'bootVolumes')).toHaveLength(2);
  });

  it('OCI 429 / LimitExceeded 自动中止剩余探测并触发 120s -> 300s 指数退避，且绝不标红账号异常', async () => {
    const mock = installHealthyOciMock();
    await call('workspace/summary');

    // 第 1 次触发 429 TooManyRequests → 立即中止剩余探测，冷却推至 120 秒，保留上次缓存数据
    now += 50_000;
    const rlMock1 = installHealthyOciMock({
      onCall: (_url, comp, part) => {
        if (comp === 'tenancy-osa' && part === 'volumes') {
          return Response.json({ code: 'TooManyRequests', message: 'Rate limit exceeded' }, { status: 429 });
        }
        return undefined;
      },
    });
    const res1 = (await (await call('workspace/summary?refresh=true&accountId=osa')).json()) as SummaryResponse;
    const osa1 = res1.accounts.find((a) => a.id === 'osa')!;
    expect(osa1.status).toBe('ok');
    expect(osa1.lastError).toBe('');
    expect(osa1.syncState).toBe('cooldown');
    expect(osa1.rateLimited).toBe(true);
    expect(osa1.syncWarning).toContain('限流');
    expect(osa1.cooldownRemainingSec).toBe(120);
    expect(res1.meta.rateLimited).toBe(true);
    expect(res1.meta.cooldownRemainingSec).toBe(120);
    // 保留第 1 轮快照中的配额与月流量数据
    expect(osa1.remainingArmOcpu).toBe(1);
    expect(osa1.remainingFreeDiskGb).toBe(150);
    expect(osa1.monthlyEgressGb).toBe(2);
    // 遇到 429 后立即短路，绝不继续请求配额 limitValues
    expect(rlMock1.calls.filter((c) => c.comp === 'tenancy-osa' && c.part === 'limitValues')).toHaveLength(0);

    // 100 秒内仍在 120s 冷却期 → 0 次 OCI 调用
    now += 100_000;
    const callsBeforeStillCooled = rlMock1.calls.length;
    const resStillCooled = (await (await call('workspace/summary?refresh=true&accountId=osa')).json()) as SummaryResponse;
    expect(rlMock1.calls.length).toBe(callsBeforeStillCooled);
    expect(resStillCooled.meta.cooldownRemainingSec).toBe(20);

    // 120s 结束后再次撞上限流（LimitExceeded）→ 指数退避升级到 300 秒
    now += 25_000;
    installHealthyOciMock({
      onCall: (_url, comp, part) => {
        if (comp === 'tenancy-osa' && part === 'bootVolumes') {
          return Response.json({ code: 'LimitExceeded', message: 'Request limit exceeded' }, { status: 429 });
        }
        return undefined;
      },
    });
    const res2 = (await (await call('workspace/summary?refresh=true&accountId=osa')).json()) as SummaryResponse;
    const osa2 = res2.accounts.find((a) => a.id === 'osa')!;
    expect(osa2.status).toBe('ok');
    expect(osa2.cooldownRemainingSec).toBe(300);
    expect(osa2.remainingArmOcpu).toBe(1);
    expect(osa2.remainingFreeDiskGb).toBe(150);

    // 300s 冷却恢复后成功同步 → 退避计数归零，冷却恢复正常 45s
    now += 305_000;
    installHealthyOciMock();
    const res3 = (await (await call('workspace/summary?refresh=true&accountId=osa')).json()) as SummaryResponse;
    expect(res3.accounts.find((a) => a.id === 'osa')).toMatchObject({
      status: 'ok',
      syncState: 'fresh',
      syncWarning: '',
      rateLimited: false,
      cooldownRemainingSec: 45,
    });
    expect(mock.calls.length).toBeGreaterThan(0);
  });

  it('核心回归：ap-osaka-1 配额查询超时绝不标红账号异常并完整保留上次 D1 配额缓存；401 仍正确标红 error', async () => {
    // 1. 先跑一轮健康同步，让 D1 写入完整配额与流量快照
    installHealthyOciMock();
    const init = (await (await call('workspace/summary')).json()) as SummaryResponse;
    expect(init.accounts.find((a) => a.id === 'osa')).toMatchObject({
      status: 'ok',
      remainingArmOcpu: 1,
      remainingArmMemGb: 6,
      remainingAmdMicro: 2,
      remainingFreeDiskGb: 150,
      monthlyEgressGb: 2,
    });

    // 2. 冷却后刷新：模拟 ap-osaka-1 配额查询 AbortError 超时，同时模拟 tyo 返回 401 NotAuthenticated
    now += 50_000;
    installHealthyOciMock({
      onCall: (_url, comp, part) => {
        if (comp === 'tenancy-osa' && (part === 'limitValues' || part === 'resourceAvailability')) {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          return Promise.reject(abortErr);
        }
        if (comp === 'tenancy-tyo') {
          return Response.json({ code: 'NotAuthenticated', message: 'Invalid credentials' }, { status: 401 });
        }
        return undefined;
      },
    });

    const refreshed = (await (await call('workspace/summary?refresh=true')).json()) as SummaryResponse;
    const osa = refreshed.accounts.find((a) => a.id === 'osa')!;
    const tyo = refreshed.accounts.find((a) => a.id === 'tyo')!;

    // ap-osaka-1 配额查询超时：绝不标为 error，保留上次 D1 快照的所有配额值，给出温和 syncWarning
    expect(osa.status).toBe('ok');
    expect(osa.lastError).toBe('');
    expect(osa.syncState).toBe('partial');
    expect(osa.syncWarning).toContain(`${osaka} 配额查询超时`);
    expect(osa.syncWarning).toContain('已沿用上次缓存');
    expect(osa.remainingArmOcpu).toBe(1);
    expect(osa.remainingArmMemGb).toBe(6);
    expect(osa.remainingAmdMicro).toBe(2);
    expect(osa.remainingFreeDiskGb).toBe(150);
    expect(osa.monthlyEgressGb).toBe(2);

    // 真正 401 NotAuthenticated 的账号 tyo：正确标红为 error 且标记可能失效
    expect(tyo.status).toBe('error');
    expect(tyo.accountMayBeInvalid).toBe(true);
    expect(tyo.lastError).toContain('401');

    // 模拟冷启动再次默认读取：仍保留 osa 的上次配额值、status='ok' 和温和提示，0 次 OCI 请求
    resetWorkspaceMemoryForTesting(db);
    setOpsRuntimeOverrides({
      nowMs: () => now + 5_000,
      fetchImpl: async () => {
        throw new Error('不应再次请求 OCI');
      },
    });
    const afterCold = (await (await call('workspace/summary')).json()) as SummaryResponse;
    expect(afterCold.accounts.find((a) => a.id === 'osa')).toMatchObject({
      status: 'ok',
      lastError: '',
      syncState: 'partial',
      remainingArmOcpu: 1,
      remainingArmMemGb: 6,
      remainingAmdMicro: 2,
      remainingFreeDiskGb: 150,
    });
    expect(afterCold.accounts.find((a) => a.id === 'tyo')).toMatchObject({
      status: 'error',
      accountMayBeInvalid: true,
    });
  });

  it('精准局部失效：invalidateWorkspace(db, accountId) 仅刷新受影响单个账号而不动其他账号缓存', async () => {
    installHealthyOciMock();
    await call('workspace/summary');

    // 仅使 osa 失效（如安全组变更/新建实例/删闲置卷），tyo 保持干净缓存
    await invalidateWorkspace(db, 'osa');

    now += 5_000;
    const mock2 = installHealthyOciMock();
    const res = (await (await call('workspace/summary')).json()) as SummaryResponse;
    expect(res.accounts.find((a) => a.id === 'osa')?.syncState).toBe('fresh');
    expect(res.accounts.find((a) => a.id === 'tyo')?.syncState).toBe('cached');
    // 只有 osa 发起了远端探测，tyo 0 次 OCI 请求
    expect(mock2.calls.some((c) => c.comp === 'tenancy-osa')).toBe(true);
    expect(mock2.calls.filter((c) => c.comp === 'tenancy-tyo')).toHaveLength(0);
    expect(tokyo).toBe('ap-tokyo-1');
  });
});
