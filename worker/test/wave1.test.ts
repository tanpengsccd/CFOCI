import { generateKeyPairSync } from 'node:crypto';
import { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CryptoBox, sha256Hex, utf8ToBase64 } from '../src/crypto';
import { runScheduledTick } from '../src/cron/scheduler';
import { ensureSchema } from '../src/db';
import { validateBootVolumeVpus, validateVpus } from '../src/oci';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import { clearWorkspaceSnapshot, WORKSPACE_SQL } from '../src/routes/workspace';
import { exportEncryptedBackup, restoreEncryptedBackup } from '../src/services/backupsvc';
import { accountKeyAad } from '../src/services/accountsvc';
import { getHuntTaskRow, type HuntTaskDTO } from '../src/services/huntsvc';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { Env } from '../src/types/env';

describe('多台抢机、全通规则与工作台聚合', () => {
  const app = createOpsApp();
  const headers = { Cookie: 'cfoci_session=demo_token_placeholder', 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
  const region = 'ap-tokyo-1';
  const config = {
    accountId: 'a', region, displayName: 'node', availabilityDomains: ['AD-1', 'AD-2'],
    shape: 'VM.Standard.A1.Flex', ocpus: 1, memoryGb: 6, bootVolumeGb: 50, vpu: 10,
    imageId: 'image', subnetId: 'subnet', intervalSeconds: 15, precheckCapacity: false,
    cloudInit: '#cloud-config\npackage_update: true\n', sshPublicKey: 'demo_token_placeholder',
    assignPublicIp: false, enableIpv6: true, maxAttempts: 10, expiresInHours: 2,
  };
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let now = Date.UTC(2026, 10, 12);
  const call = (path: string, method = 'GET', body?: unknown) =>
    app.request('/api/' + path, { method, headers, body: JSON.stringify(body) }, env);
  const create = async (body = {}, path = 'hunt') => {
    const res = await call(path, 'POST', path === 'hunt' ? { ...config, ...body } : body);
    const data = await res.json() as { task: HuntTaskDTO };
    expect(res.status, JSON.stringify(data)).toBe(201);
    return data.task;
  };
  const detail = async (id: string) =>
    (await (await call('hunt/' + id)).json() as { task: HuntTaskDTO }).task;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true, script: 'export default { fetch() { return new Response(); } }', d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
    env = { DB: db, ENCRYPTION_SECRET: 'demo_token_placeholder' } as Env;
    await ensureSchema(db);
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    await db.prepare("INSERT INTO users(id, username, password_hash, created_at, updated_at) VALUES ('u','demo','',0,0)").run();
    await db.prepare("INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES (?,'u',0,?)")
      .bind(await sha256Hex('demo_token_placeholder'), now / 1000 + 86400).run();
    const box = await CryptoBox.resolve(env, db);
    for (const id of ['a', 'b']) {
      await db.prepare(`INSERT INTO accounts
        (id,alias,code,color_index,tenancy_ocid,user_ocid,fingerprint,key_ciphertext,default_region,created_at,updated_at)
        VALUES (?,?,?,1,?,'demo','',?,?,1,1)`).bind(
        id, id, id, id, await box.encrypt(String(key), accountKeyAad(id)), region,
      ).run();
    }
  });
  beforeEach(async () => {
    await db.batch(['workspace_snapshots', 'hunt_launch_names', 'hunt_tasks', 'instances', 'audit_logs'].map(t => db.prepare('DELETE FROM ' + t)));
    await clearWorkspaceSnapshot(db);
    setOpsRuntimeOverrides({ nowMs: () => now, fetchImpl: async () => { throw new Error('不应请求 OCI'); } });
  });
  afterEach(resetOpsRuntimeOverrides);
  afterAll(async () => { await mf.dispose(); });

  function mockDualStackSubnetRead(input: RequestInfo | URL, method?: string): Response | null {
    if ((method ?? 'GET').toUpperCase() !== 'GET') return null;
    const url = String(input);
    if (url.includes('/subnets/')) {
      return Response.json({
        id: 'subnet',
        compartmentId: 'a',
        vcnId: 'vcn-1',
        displayName: 'dual-stack-subnet',
        cidrBlock: '10.0.0.0/24',
        ipv6CidrBlocks: ['2001:db8::/64'],
        routeTableId: 'rt-1',
        securityListIds: ['sl-1'],
        lifecycleState: 'AVAILABLE',
      });
    }
    if (url.includes('/vcns/')) {
      return Response.json({
        id: 'vcn-1',
        compartmentId: 'a',
        displayName: 'dual-stack-vcn',
        cidrBlock: '10.0.0.0/16',
        ipv6CidrBlocks: ['2001:db8::/56'],
        defaultRouteTableId: 'rt-1',
        defaultSecurityListId: 'sl-1',
        lifecycleState: 'AVAILABLE',
      });
    }
    if (url.includes('/internetGateways')) {
      return Response.json([{ id: 'igw-1', compartmentId: 'a', vcnId: 'vcn-1', isEnabled: true, lifecycleState: 'AVAILABLE' }]);
    }
    if (url.includes('/routeTables/')) {
      return Response.json({
        id: 'rt-1',
        compartmentId: 'a',
        vcnId: 'vcn-1',
        routeRules: [{ destination: '::/0', networkEntityId: 'igw-1' }],
        lifecycleState: 'AVAILABLE',
      });
    }
    if (url.includes('/securityLists/')) {
      return Response.json({
        id: 'sl-1',
        compartmentId: 'a',
        vcnId: 'vcn-1',
        ingressSecurityRules: [],
        egressSecurityRules: [{ protocol: 'all', destination: '::/0' }],
        lifecycleState: 'AVAILABLE',
      });
    }
    return null;
  }

  function launchMock() {
    const launches: Array<typeof config & { metadata: object }> = [];
    setOpsRuntimeOverrides({ nowMs: () => now, fetchImpl: async (input, init) => {
      const subRead = mockDualStackSubnetRead(input, init?.method);
      if (subRead) return subRead;
      if (String(input).includes('/shapes')) return Response.json([{ shape: config.shape }]);
      if (init?.method !== 'POST' || !String(input).endsWith('/instances')) return new Response(null, { status: 400 });
      const payload = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
      launches.push(payload);
      return Response.json({ ...payload, id: 'vm' + launches.length, lifecycleState: 'PROVISIONING' });
    } });
    return launches;
  }

  it('单任务每 60 秒抢一台，满三台停止，克隆完整复用配置并重新计数', async () => {
    const launches = launchMock();
    const task = await create({ targetCount: 3 });
    const path = 'hunt/' + task.id;
    expect(task).toMatchObject({ state: 'running', succeededCount: 0, targetCount: 3, intervalSeconds: 60 });
    for (let i = 1; i <= 3; i++) {
      const tick = await runScheduledTick(env);
      expect(tick.huntsProcessed).toBe(1);
      expect(await detail(task.id)).toMatchObject({
        state: i === 3 ? 'succeeded' : 'running', attempts: i, succeededCount: i, instanceId: 'vm' + i,
        nextAt: i === 3 ? '' : new Date(now + 60_000).toISOString(),
      });
      expect((await call(path + '/run', 'POST')).status).toBe(409);
      now += 59_000;
      expect((await runScheduledTick(env)).huntsProcessed).toBe(0);
      now += 1000;
    }
    expect(launches.map(l => l.displayName)).toEqual(['node', 'node-2', 'node-3']);
    expect(launches[0]).toMatchObject({
      shapeConfig: { ocpus: 1, memoryInGBs: 6 }, availabilityDomain: 'AD-1',
      metadata: { ssh_authorized_keys: config.sshPublicKey, user_data: utf8ToBase64(config.cloudInit) },
      sourceDetails: { bootVolumeSizeInGBs: 50, bootVolumeVpusPerGB: 10 },
      createVnicDetails: { subnetId: 'subnet', assignPublicIp: false, assignIpv6Ip: true },
    });
    expect((await detail(task.id)).createdInstanceIds).toEqual(launches.map((l, i) => ({
      id: 'vm' + (i + 1), displayName: l.displayName,
    })));
    expect(await db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='hunt_succeeded'").first('n')).toBe(3);
    expect((await app.request('/api/' + path + '/clone', { method: 'POST', headers: { 'X-OCI-Tools': '1' } }, env)).status).toBe(401);
    const clone = await create({}, path + '/clone');
    expect(clone.id).not.toBe(task.id);
    expect(clone).toMatchObject({ state: 'running', attempts: 0, targetCount: 1, succeededCount: 0, createdInstanceIds: [] });
    const old = (await getHuntTaskRow(db, task.id))!;
    const cloneRow = (await getHuntTaskRow(db, clone.id))!;
    expect(cloneRow).toMatchObject({
      spec: old.spec, ads: old.ads, region: old.region, interval_seconds: 60,
      max_attempts: 10, precheck_capacity: 0, instance_id: '',
    });
    // 克隆任务必须基于当前时间重算至少默认 168h TTL（不原样拷贝即将过期的旧 expires_at）
    expect(cloneRow.expires_at).toBeGreaterThanOrEqual(Math.floor(now / 1000) + 168 * 3600);
    const paused = await create({ targetCount: 20, displayName: 'alt', startImmediately: false }, path + '/clone');
    expect(paused).toMatchObject({ state: 'paused', name: 'alt', displayName: 'alt', targetCount: 20, bootVolumeGb: 50, vpu: 10 });
    expect(await db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='hunt_clone' AND user_id='u'").first('n')).toBe(2);
    expect((await runScheduledTick(env)).huntsProcessed).toBe(1);
    expect(launches[3].displayName).toBe('node-4');
    expect((await detail(task.id)).succeededCount).toBe(3);

    // 已完成或已过期终态不可再 pause/resume/PATCH；但克隆已过期历史任务会自动续期并可正常运行
    expect((await call(path + '/pause', 'POST')).status).toBe(409);
    expect((await call(path, 'PATCH', { state: 'running' })).status).toBe(409);
    now += 3 * 3600_000;
    const expiredClone = await create({ displayName: 'reborn' }, path + '/clone');
    expect(Date.parse(expiredClone.expiresAt)).toBeGreaterThan(now);
    expect((await runScheduledTick(env)).huntsProcessed).toBe(1);
    expect(await detail(expiredClone.id)).toMatchObject({ state: 'succeeded', succeededCount: 1, name: 'reborn' });
    expect(launches[4].displayName).toBe('reborn');
  });

  it('P2-01: 立即创建 POST /api/launch、抢机与引导卷更新均拦截 vpu=0（仅普通块卷允许 0），并准确透传 vpu=10/20', async () => {
    // 0. 校验函数拆分：普通块卷允许 0，引导卷最低 10
    expect(() => validateVpus(0)).not.toThrow();
    expect(() => validateVpus(10)).not.toThrow();
    expect(() => validateVpus(120)).not.toThrow();
    for (const bad of [-10, 5, 15, 130]) {
      expect(() => validateVpus(bad)).toThrow();
      expect(() => validateBootVolumeVpus(bad)).toThrow();
    }
    expect(() => validateBootVolumeVpus(0)).toThrow(/不支持 0/);
    expect(() => validateBootVolumeVpus(10)).not.toThrow();
    expect(() => validateBootVolumeVpus(20)).not.toThrow();

    const launches = launchMock();

    // 1. 立即创建：vpu=10 放行；vpu=20 属于付费高性能档，未传 allowPaid 返回 422，显式 allowPaid: true 后透传 20
    const res10 = await call('launch', 'POST', {
      accountId: 'a', region, availabilityDomain: 'AD-1', displayName: 'launch-vpu10',
      shape: 'VM.Standard.A1.Flex', ocpus: 1, memoryInGbs: 6, imageId: 'image', bootVolumeGb: 50, vpu: 10,
    });
    expect(res10.status).toBe(202);
    const res20Denied = await call('launch', 'POST', {
      accountId: 'a', region, availabilityDomain: 'AD-1', displayName: 'launch-vpu20',
      shape: 'VM.Standard.A1.Flex', ocpus: 1, memoryInGbs: 6, imageId: 'image', bootVolumeGb: 60, vpu: 20,
    });
    expect(res20Denied.status).toBe(422);
    const res20 = await call('launch', 'POST', {
      accountId: 'a', region, availabilityDomain: 'AD-1', displayName: 'launch-vpu20',
      shape: 'VM.Standard.A1.Flex', ocpus: 1, memoryInGbs: 6, imageId: 'image', bootVolumeGb: 60, vpu: 20, allowPaid: true,
    });
    expect(res20.status).toBe(202);
    // 引导卷不支持 vpu=0，与其余非法 VPU 统一拦截 422 invalid_vpu
    for (const badVpu of [0, -10, 5, 15, 130]) {
      const bad = await call('launch', 'POST', {
        accountId: 'a', region, availabilityDomain: 'AD-1', displayName: 'launch-bad',
        shape: 'VM.Standard.A1.Flex', ocpus: 1, memoryInGbs: 6, imageId: 'image', bootVolumeGb: 50, vpu: badVpu,
      });
      expect(bad.status).toBe(422);
      const errBody = await bad.json() as { code?: string };
      expect(errBody.code).toBe('invalid_vpu');
    }

    // 2. 抢机任务：拒绝 vpu=0；vpu=10 与 vpu=20 准确透传
    const hunt0Res = await call('hunt', 'POST', { ...config, displayName: 'hunt-vpu0', vpu: 0 });
    expect(hunt0Res.status).toBe(422);
    expect(((await hunt0Res.json()) as { code?: string }).code).toBe('invalid_vpu');

    const hunt10 = await create({ displayName: 'hunt-vpu10', vpu: 10 });
    const hunt20 = await create({ displayName: 'hunt-vpu20', vpu: 20 });
    expect((await call('hunt/' + hunt10.id + '/run', 'POST')).status).toBe(200);
    expect((await call('hunt/' + hunt20.id + '/run', 'POST')).status).toBe(200);

    // 历史库中残留的旧版 vpu=0 抢机任务：执行时自动省略 bootVolumeVpusPerGB（回落 OCI 10 Balanced），克隆时自动归正为 10
    const legacySpec = JSON.stringify({
      displayName: 'hunt-legacy0', shape: config.shape, ocpus: 1, memoryInGbs: 6,
      imageId: 'image', bootVolumeGb: 50, vpu: 0, subnetId: 'subnet', assignPublicIp: false,
    });
    await db.prepare(`INSERT INTO hunt_tasks
      (id, account_id, region, name, spec, ads, state, interval_seconds, precheck_capacity, next_at, max_attempts, expires_at, created_at, updated_at, target_count)
      VALUES ('legacy-vpu0', 'a', ?, 'hunt-legacy0', ?, 'AD-1', 'running', 60, 0, 0, 10, ?, 1, 1, 1)`).bind(
      region, legacySpec, Math.floor(now / 1000) + 7200,
    ).run();
    const clonedLegacy = await create({ displayName: 'hunt-legacy-clone', startImmediately: false }, 'hunt/legacy-vpu0/clone');
    expect(clonedLegacy.vpu).toBe(10);
    expect((await call('hunt/legacy-vpu0/run', 'POST')).status).toBe(200);

    const byName = new Map(launches.map((l) => [l.displayName, l as { sourceDetails?: { bootVolumeSizeInGBs?: number; bootVolumeVpusPerGB?: number } }]));
    expect(byName.get('launch-vpu10')?.sourceDetails?.bootVolumeVpusPerGB).toBe(10);
    expect(byName.get('launch-vpu20')?.sourceDetails?.bootVolumeVpusPerGB).toBe(20);
    expect(byName.get('hunt-vpu10')?.sourceDetails?.bootVolumeVpusPerGB).toBe(10);
    expect(byName.get('hunt-vpu20')?.sourceDetails?.bootVolumeVpusPerGB).toBe(20);
    expect(byName.get('hunt-legacy0')?.sourceDetails?.bootVolumeVpusPerGB).toBeUndefined();

    // 3. 存储路由：引导卷 PATCH 拦截 vpusPerGb=0，普通块存储卷 PATCH 保留允许 vpusPerGb=0
    const storageCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    setOpsRuntimeOverrides({
      nowMs: () => now,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const rawBody = init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : typeof init?.body === 'string'
            ? init.body
            : '';
        const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};
        storageCalls.push({ path: url.pathname, body });
        return Response.json({ id: url.pathname.split('/').pop(), sizeInGBs: 50, vpusPerGB: body.vpusPerGB ?? 10 });
      },
    });
    const bvZero = await call(`storage/boot-volumes/bv-1?accountId=a&region=${region}`, 'PATCH', { vpusPerGb: 0 });
    expect(bvZero.status).toBe(422);
    expect(((await bvZero.json()) as { code?: string }).code).toBe('invalid_volume_params');
    const bvTwenty = await call(`storage/boot-volumes/bv-1?accountId=a&region=${region}`, 'PATCH', { vpusPerGb: 20 });
    expect(bvTwenty.status).toBe(202);
    const volZero = await call(`storage/volumes/vol-1?accountId=a&region=${region}`, 'PATCH', { vpusPerGb: 0 });
    expect(volZero.status).toBe(202);
    expect(storageCalls.find((c) => c.path.endsWith('/bootVolumes/bv-1'))?.body.vpusPerGB).toBe(20);
    expect(storageCalls.find((c) => c.path.endsWith('/volumes/vol-1'))?.body.vpusPerGB).toBe(0);
  });

  it('同账号同配置批量与单条共存，手动并发只能认领一次，名称互斥', async () => {
    const launches = launchMock();
    const first = await create();
    const response = await call('hunt/batch', 'POST', { items: [config, { ...config, target_count: 2 }, { ...config, targetCount: 0 }] });
    const batch = await response.json() as { created: HuntTaskDTO[]; errors: object[] };
    expect(batch.created.map(i => i.targetCount)).toEqual([1, 2]);
    expect(batch.errors).toMatchObject([{ index: 2, code: 'invalid_target_count' }]);
    const path = 'hunt/' + first.id;
    expect((await call(path + '/pause', 'POST')).status).toBe(200);
    expect((await call(path + '/resume', 'POST')).status).toBe(200);
    const results = await Promise.all([first, first, ...batch.created].map(t => call('hunt/' + t.id + '/run', 'POST')));
    expect(results.map(r => r.status).sort()).toEqual([200, 200, 200, 409]);
    expect(launches.map(l => l.displayName).sort()).toEqual(['node', 'node-2', 'node-3']);
    expect((await (await call('hunt')).json() as { tasks: HuntTaskDTO[] }).tasks).toHaveLength(3);
  });

  it('建机响应丢失后沿用 AD、名称和重试令牌，恢复备份后从已成功台数继续', async () => {
    const attempts: Array<{ ad: string; name: string; token: string | null }> = [];
    setOpsRuntimeOverrides({ nowMs: () => now, fetchImpl: async (input, init) => {
      const subRead = mockDualStackSubnetRead(input, init?.method);
      if (subRead) return subRead;
      const req = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      attempts.push({ ad: req.availabilityDomain, name: req.displayName, token: new Headers(init?.headers).get('opc-retry-token') });
      if (attempts.length === 1) throw new Error('连接中断');
      return Response.json({ ...req, id: 'vm' + attempts.length, lifecycleState: 'RUNNING' });
    } });
    const task = await create({ targetCount: 2 });
    await runScheduledTick(env);
    expect(await detail(task.id)).toMatchObject({ state: 'running', lastClass: 'LaunchUncertain', succeededCount: 0 });
    now += 60_000;
    await runScheduledTick(env);
    expect(attempts[0].token).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    const box = await CryptoBox.resolve(env, db);
    const passphrase = 'demo_token_placeholder';
    const backup = await exportEncryptedBackup(db, box, { version: '2.0.0', passphrase, includeAuditLogs: false });
    await restoreEncryptedBackup(db, box, backup, passphrase, 'replace');
    expect(await detail(task.id)).toMatchObject({
      state: 'paused', succeededCount: 1, targetCount: 2, attempts: 2, createdInstanceIds: [{ id: 'vm2', displayName: 'node' }],
    });
    await call('hunt/' + task.id + '/resume', 'POST');
    now += 60_000;
    await runScheduledTick(env);
    expect(attempts[2].name).toBe('node-2');
    expect(attempts[2].token).not.toBe(attempts[1].token);
    expect((await detail(task.id)).state).toBe('succeeded');
  });

  it('明确无货失败轮换重试令牌并允许删除后释放未用名称，网络未知失败保留令牌', async () => {
    const tokens: string[] = [];
    let mode: 'ooc' | 'uncertain' | 'ok' = 'ooc';
    setOpsRuntimeOverrides({ nowMs: () => now, fetchImpl: async (input, init) => {
      const subRead = mockDualStackSubnetRead(input, init?.method);
      if (subRead) return subRead;
      const req = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      tokens.push(new Headers(init?.headers).get('opc-retry-token') ?? '');
      if (mode === 'ooc') return Response.json({ code: 'InternalError', message: 'Out of host capacity.' }, { status: 500 });
      if (mode === 'uncertain') throw new Error('网络中断');
      return Response.json({ ...req, id: 'vm-fresh', lifecycleState: 'RUNNING' });
    } });
    const first = await create({ displayName: 'ephemeral-node' });
    await runScheduledTick(env);
    expect(await detail(first.id)).toMatchObject({ state: 'running', lastClass: 'OutOfCapacity', succeededCount: 0 });
    now += 60_000;
    mode = 'uncertain';
    await runScheduledTick(env);
    expect(tokens[1]).not.toBe(tokens[0]);
    expect(await detail(first.id)).toMatchObject({ state: 'running', lastClass: 'LaunchUncertain', succeededCount: 0 });
    now += 60_000;
    await runScheduledTick(env);
    expect(tokens[2]).toBe(tokens[1]);

    // 明确无货后删除任务应释放未曾建机成功的占位名称
    const disposable = await create({ displayName: 'reusable-name' });
    mode = 'ooc';
    now += 60_000;
    await call('hunt/' + disposable.id + '/run', 'POST');
    expect((await call('hunt/' + disposable.id, 'DELETE')).status).toBe(200);
    const replacement = await create({ displayName: 'reusable-name' });
    mode = 'ok';
    const ran = await call('hunt/' + replacement.id + '/run', 'POST');
    expect(ran.status).toBe(200);
    expect((await ran.json() as { task: HuntTaskDTO }).task.createdInstanceIds).toEqual([
      { id: 'vm-fresh', displayName: 'reusable-name' },
    ]);
  });

  it('创建与克隆拒绝非法目标数和互相冲突的别名', async () => {
    const first = await create();
    for (const targetCount of [0, 21, 1.5, '2', null, false]) {
      expect((await call('hunt', 'POST', { ...config, targetCount })).status).toBe(422);
      expect((await call('hunt/' + first.id + '/clone', 'POST', { targetCount })).status).toBe(422);
    }
    expect((await call('hunt', 'POST', { ...config, targetCount: 3, target_count: 2 })).status).toBe(422);
  });

  it('全通预检、显式确认、幂等追加与 ETag 版本竞争，不覆盖出站和不同入站规则', async () => {
    const path = 'accounts/a/security-lists/list/rules';
    const rule = { protocol: 'all', source: '0.0.0.0/0', sourceType: 'CIDR_BLOCK', isStateless: false };
    const ingress = [
      { ...rule, isStateless: true },
      { protocol: '6', source: '192.0.2.0/24', tcpOptions: { destinationPortRange: { min: 443, max: 443 } } },
    ];
    const egress = [{ protocol: 'all', destination: '198.51.100.0/24' }];
    const list = { id: 'list', compartmentId: 'a', ingressSecurityRules: ingress, egressSecurityRules: egress };
    const writes: { body: object; match: string | null }[] = [];
    let race = false;
    let etag = 'v1';
    setOpsRuntimeOverrides({ nowMs: () => now, fetchImpl: async (_, init) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
        writes.push({ body, match: new Headers(init.headers).get('if-match') });
        if (race) return Response.json({ code: 'NoEtagMatch' }, { status: 412 });
        Object.assign(list, body);
        etag = 'v2';
      }
      return Response.json(list, { headers: { etag } });
    } });
    const body = { ingressRule: rule, confirm: true };
    expect(await (await call(path + '?dry_run=true', 'POST', body)).json()).toMatchObject({
      valid: true, expectedEtag: 'v1', ingressCount: 3, warnings: [{ code: 'public_allow_all' }],
    });
    // 非 dryRun 写入缺失任何版本锚点必须拒绝 422 version_required
    expect((await call(path, 'POST', body)).status).toBe(422);
    expect((await call(path, 'POST', { ingressRule: rule, confirm: 'false', expectedEtag: 'v1' })).status).toBe(400);
    expect((await call(path, 'POST', { ingressRule: { ...rule, tcpOptions: {} }, expectedEtag: 'v1' })).status).toBe(422);
    expect((await call(path, 'POST', { ...body, expectedEtag: 'old' })).status).toBe(409);
    expect(writes).toHaveLength(0);
    race = true;
    expect((await call(path, 'POST', { ...body, expectedEtag: 'v1' })).status).toBe(409);
    race = false;
    expect((await call(path, 'POST', { ...body, expectedEtag: 'v1' })).status).toBe(200);
    expect(writes[1]).toEqual({ match: 'v1', body: { ingressSecurityRules: [...ingress, rule], egressSecurityRules: egress } });
    expect(await (await call(path, 'POST', { ...body, expectedEtag: 'v2' })).json()).toMatchObject({ unchanged: true });
    expect(await (await call(path + '?dry_run=true', 'POST', body)).json()).toMatchObject({ unchanged: true, ingressCount: 3 });
    expect(await (await call(path + '?dry_run=true', 'POST', { preset: 'allow_all_in' })).json()).toMatchObject({
      valid: true, unchanged: true, ingressCount: 3, warnings: expect.arrayContaining([expect.objectContaining({ code: 'public_allow_all' })]),
    });
    expect((await call(path, 'POST', { preset: 'bad_preset', expectedEtag: 'v2' })).status).toBe(422);
    expect(writes).toHaveLength(2);
    expect((await call('network/security-lists/list?accountId=a', 'PUT', {
      ingress: [...ingress, rule, rule], confirm: true, expectedEtag: 'v2',
    })).status).toBe(200);
    expect(writes[2].body).toMatchObject({ egressSecurityRules: egress });
    expect(list.ingressSecurityRules).toHaveLength(3);
    const delRes = await call(path, 'DELETE', { direction: 'ingress', index: 2, expectedEtag: 'v2' });
    expect(delRes.status).toBe(200);
    expect((await delRes.json() as { rulesVersion?: string }).rulesVersion).toBeTruthy();
    expect(list.ingressSecurityRules).toHaveLength(2);
    // 用 preset 一键放行全部流量 + If-Match 头防护
    expect((await app.request('/api/' + path, {
      method: 'POST', headers: { ...headers, 'If-Match': 'stale' }, body: JSON.stringify({ preset: 'allow_all_in', confirm: true }),
    }, env)).status).toBe(409);
    const presetAdded = await app.request('/api/' + path, {
      method: 'POST', headers: { ...headers, 'If-Match': 'v2' }, body: JSON.stringify({ preset: 'allow_all_in', confirm: true }),
    }, env);
    expect(presetAdded.status).toBe(200);
    expect(await presetAdded.json()).toMatchObject({ unchanged: false, rulesVersion: expect.any(String) });
    expect(list.ingressSecurityRules).toHaveLength(3);
    etag = '';
    expect((await call(path, 'POST', { ...body, expectedEtag: 'v2' })).status).toBe(409);
    expect(writes).toHaveLength(5);
  });

  it('超时的账号无法阻塞其他账号，不误判账号异常，未收到的数据保留未知态', async () => {
    setOpsRuntimeOverrides({
      nowMs: () => now,
      workspaceTimeouts: { coreMs: 250, quotaMs: 250, monitoringMs: 250, regionStaggerMs: 0 },
      fetchImpl: async input => {
        if (new URL(String(input)).searchParams.get('compartmentId') === 'b') return new Promise<Response>(() => {});
        return Response.json([]);
      },
    });
    const data = await (await call('workspace/summary')).json() as { accounts: Array<{ id: string }> };
    expect(data.accounts.find(a => a.id === 'b')).toMatchObject({
      status: 'ok', lastError: '', syncState: 'partial', syncWarning: expect.stringContaining('超时'), monthlyEgressGb: null,
    });
    expect(data.accounts.find(a => a.id === 'a')).toMatchObject({ idleVolumeCount: 0, monthlyEgressGb: 0, lastError: '' });
  });

  it('工作台按区域批量合并卷、流量、配额、安全列表，账号 401 保留本地实例', async () => {
    await db.prepare("UPDATE accounts SET perm_summary = ? WHERE id = 'a'")
      .bind(JSON.stringify({ ok: 3, missing: 1, unknown: 0 })).run();
    for (const query of WORKSPACE_SQL) {
      const plan = await db.prepare('EXPLAIN QUERY PLAN ' + query).all<{ detail: string }>();
      expect(plan.results.map(r => r.detail).join(' ')).not.toMatch(/SCAN|AUTOMATIC/);
    }
    await create();
    await create();
    for (const id of ['one', 'two', 'other']) {
      await db.prepare(`INSERT INTO instances
        (id, account_id, region, display_name, shape, lifecycle_state, ocpus, memory_gb, vnic_id, subnet_id, public_ip)
        VALUES (?,?,?,?,'VM.Standard.A1.Flex','RUNNING',1,6,?,'subnet','192.0.2.1')`)
        .bind(id, id === 'other' ? 'b' : 'a', region, id, 'nic-' + id).run();
    }
    const calls: string[] = [];
    setOpsRuntimeOverrides({ nowMs: () => now, fetchImpl: async input => {
      const url = new URL(String(input));
      if (url.searchParams.get('compartmentId') === 'b') return Response.json({ code: 'NotAuthenticated' }, { status: 401 });
      const part = url.pathname.split('/').pop()!;
      calls.push(part);
      switch (part) {
        case 'bootVolumes': return Response.json([
          { id: 'boot', availabilityDomain: 'AD-1', lifecycleState: 'AVAILABLE', sizeInGBs: 50, vpusPerGB: 10 },
          { id: 'other-boot', availabilityDomain: 'AD-1', lifecycleState: 'AVAILABLE', sizeInGBs: 50, vpusPerGB: 20 },
          { id: 'idle-boot', availabilityDomain: 'AD-2', lifecycleState: 'AVAILABLE', sizeInGBs: 50, vpusPerGB: 10 },
        ]);
        case 'volumes': return Response.json([{ id: 'idle', lifecycleState: 'AVAILABLE', sizeInGBs: 30 }]);
        case 'bootVolumeAttachments': {
          const ad = url.searchParams.get('availabilityDomain');
          if (!ad) return new Response(null, { status: 400 });
          calls.push(ad);
          return Response.json(ad === 'AD-1' ? [
            { instanceId: 'one', bootVolumeId: 'boot', lifecycleState: 'ATTACHED' },
            { instanceId: 'two', bootVolumeId: 'other-boot', lifecycleState: 'ATTACHING' },
          ] : []);
        }
        case 'subnets': return Response.json([{ id: 'subnet', securityListIds: ['list'] }]);
        case 'securityLists': return Response.json([{
          id: 'list', displayName: 'shared',
          ingressSecurityRules: [{ protocol: '6', tcpOptions: { destinationPortRange: { min: 443, max: 443 } } }],
        }]);
        case 'summarizeMetricsData': return Response.json(['one', 'two'].map(id => ({
          dimensions: { resourceId: 'nic-' + id }, aggregatedDatapoints: [{ value: 1024 ** 3 }],
        })));
        case 'limitValues': return Response.json([{ name: url.searchParams.get('name'), scopeType: 'REGION', value: 500 }]);
        case 'resourceAvailability': return Response.json({ used: 0, available: url.pathname.includes('micro') ? 0 : 500 });
        default: return Response.json([]);
      }
    } });
    const path = 'workspace/summary';
    expect((await app.request('/api/' + path, {}, env)).status).toBe(401);
    const result = await call(path);
    expect(result.status).toBe(200);
    const json = await result.json() as { accounts: Array<{ id: string }>; instances: Array<{ id: string }> };
    expect(JSON.stringify(json)).not.toMatch(/key_ciphertext|key_nonce|privateKey/);
    expect(json.accounts.find(a => a.id === 'a')).toMatchObject({
      name: 'a', activeHuntCount: 2, permScore: 75, homeRegion: region, regions: [region],
      remainingArmOcpu: 498, remainingArmMemGb: 488, remainingAmdMicro: 0, remainingFreeDiskGb: 320,
      idleVolumeCount: 2, idleVolumeGb: 80, monthlyEgressGb: 2, monthlyEgressLimitGb: 10240,
    });
    expect(json.accounts.find(a => a.id === 'b')).toMatchObject({ status: 'error', lastError: expect.stringContaining('401'), idleVolumeGb: null });
    expect(json.instances).toHaveLength(3);
    expect(json.instances.find(i => i.id === 'one')).toMatchObject({
      accountName: 'a', memoryInGBs: 6, publicIp: '192.0.2.1', bootVolumeGb: 50, vpu: 10, openPorts: ['443'],
      monthlyEgressGb: 1, securityListId: 'list', securityListName: 'shared', sharedSubnetInstanceCount: 2,
    });
    // 第 2 次默认请求直接读 D1 缓存，0 次 OCI 请求
    const cachedRes = await (await call(path)).json() as { meta: { cached: boolean } };
    expect(cachedRes.meta.cached).toBe(true);
    for (const part of ['securityLists', 'subnets', 'AD-1', 'AD-2', 'summarizeMetricsData', 'vnicAttachments']) {
      expect(calls.filter(p => p === part)).toHaveLength(1);
    }
    // 45 秒冷却期内 ?refresh=true 被拦截，不重复调 OCI
    const blockedRes = await (await call(path + '?refresh=true')).json() as { meta: { cached: boolean; cooldownRemainingSec: number } };
    expect(blockedRes.meta.cached).toBe(true);
    expect(blockedRes.meta.cooldownRemainingSec).toBeGreaterThan(0);
    for (const part of ['securityLists', 'subnets', 'AD-1', 'AD-2', 'summarizeMetricsData', 'vnicAttachments']) {
      expect(calls.filter(p => p === part)).toHaveLength(1);
    }
    // 超过 45 秒冷却期后 ?refresh=true 正常再次拉取
    now += 46_000;
    await call(path + '?refresh=true');
    for (const part of ['securityLists', 'subnets', 'AD-1', 'AD-2', 'summarizeMetricsData', 'vnicAttachments']) {
      expect(calls.filter(p => p === part)).toHaveLength(2);
    }
  });
});
