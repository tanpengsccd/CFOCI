import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { ensureSchema, getWorkspaceSnapshot, saveWorkspaceSnapshot } from '../src/db';
import { CryptoBox } from '../src/crypto';
import { OciClient, PERMISSION_CATALOG, SubrequestBudget, computeOciKeyFingerprint } from '../src/oci';
import { runScheduledTick } from '../src/cron/scheduler';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import { claimAutomationTaskForRun, runAutomationTaskOnce } from '../src/services/autosvc';
import { createHuntTaskRow, runHuntTaskOnce } from '../src/services/huntsvc';
import { fetchInstanceDetail, getInstanceRow } from '../src/services/instancesvc';
import { getAccountRow } from '../src/services/accountsvc';
import {
  IPV6_ASSIGN_SUBREQUEST_BUDGET,
  Ipv6ProvisionError,
  assignInstanceIpv6,
  deriveAvailableSubnetIpv6Cidr,
  ensurePublicSubnet,
  formatBigIntToIpv6,
  parseIpv6Cidr,
  parseIpv6ToBigInt,
  sameIpv6Address,
} from '../src/services/networksvc';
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

function decodeBody(init?: RequestInit): Record<string, unknown> {
  if (!init?.body) return {};
  if (typeof init.body === 'string') return JSON.parse(init.body) as Record<string, unknown>;
  if (init.body instanceof Uint8Array) {
    return JSON.parse(new TextDecoder().decode(init.body)) as Record<string, unknown>;
  }
  return {};
}

describe('128-bit IPv6 CIDR Derivation & RFC 5952 Arithmetic', () => {
  it('derives collision-free /64 CIDRs from Japan /56 prefixes across all :: compression forms', () => {
    // 1. 标准 4 组零压缩：2603:c023:4000:aa00::/56，避开 aa00~aa02 -> 选 aa03
    expect(
      deriveAvailableSubnetIpv6Cidr(
        ['2603:c023:4000:aa00::/56'],
        [
          '2603:c023:4000:aa00::/64',
          '2603:C023:4000:AA01:0:0:0:0/64',
          '2603:c023:4000:aa02::/64',
        ],
      ),
    ).toBe('2603:c023:4000:aa03::/64');

    // 2. 3 组零压缩：2603:c022:100::/56，避开 0~2 -> 选 2603:c022:100:3::/64
    expect(
      deriveAvailableSubnetIpv6Cidr(
        ['2603:c022:100::/56'],
        [
          '2603:c022:100::/64',
          '2603:c022:0100:0001::/64',
          '2603:c022:100:2::/64',
        ],
      ),
    ).toBe('2603:c022:100:3::/64');

    // 3. 中间含单 0 组：2603:c023:0:100::/56（RFC 5952 §4.2.2 单个 0 不得压缩）
    expect(
      deriveAvailableSubnetIpv6Cidr(
        ['2603:c023:0:100::/56'],
        [
          '2603:c023:0:100::/64',
          '2603:c023:0:101::/64',
          '2603:c023:0:102::/64',
        ],
      ),
    ).toBe('2603:c023:0:103::/64');

    // 4. 2 组极短零压缩：2603:c023::/56，避开 0~2 -> 选 2603:c023:0:3::/64
    expect(
      deriveAvailableSubnetIpv6Cidr(
        ['2603:c023::/56'],
        ['2603:c023::/64', '2603:c023:0:1::/64', '2603:c023:0:2::/64'],
      ),
    ).toBe('2603:c023:0:3::/64');

    // 空已占列表直接选第 0 个 /64
    expect(deriveAvailableSubnetIpv6Cidr(['2603:c022:100::/56'], [])).toBe('2603:c022:100::/64');
  });

  it('prefers GUA over ULA, detects full /56 exhaustion, and normalizes RFC 5952 addresses', () => {
    expect(
      deriveAvailableSubnetIpv6Cidr(['fc00:1234:5600::/56', '2603:c023:4000:aa00::/56'], []),
    ).toBe('2603:c023:4000:aa00::/64');

    // 256 个 /64 全部占满返回 null
    const all256 = Array.from({ length: 256 }, (_, i) => `2603:c023:4000:aa${i.toString(16).padStart(2, '0')}::/64`);
    expect(deriveAvailableSubnetIpv6Cidr(['2603:c023:4000:aa00::/56'], all256)).toBeNull();

    // 等长零段优先压缩最左侧
    const tied = parseIpv6ToBigInt('2603:c023:0:0:1:0:0:1');
    expect(tied).not.toBeNull();
    expect(formatBigIntToIpv6(tied!)).toBe('2603:c023::1:0:0:1');

    // 同地址不同表示法语义相等
    expect(sameIpv6Address('2603:C023:4000:AA03:0000:0000:0000:000A', '2603:c023:4000:aa03::a')).toBe(true);
    expect(parseIpv6Cidr('2603:c023:4000:aa03::1234/64')?.canonical).toBe('2603:c023:4000:aa03::/64');
    expect(parseIpv6ToBigInt('2603:::1')).toBeNull();
    expect(parseIpv6ToBigInt(':2603::1')).toBeNull();
  });
});

describe('Pure-IPv4 Japan Instance IPv6 Cold-Start, Cross-Compartment, Errors & Budget', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let cookie: string;
  let accountId: string;
  const app = createOpsApp();
  const rsa = generateTestRsaKey();

  const rootComp = 'ocid1.tenancy.oc1..jp_root_comp';
  const subComp = 'ocid1.compartment.oc1..jp_sub_comp';
  const instId = 'ocid1.instance.oc1.ap-tokyo-1.jp_pure_v4_1';
  const primaryVnicId = 'ocid1.vnic.oc1.ap-tokyo-1.primary_vnic';
  const secondaryVnicId = 'ocid1.vnic.oc1.ap-tokyo-1.secondary_vnic';
  const subnetId = 'ocid1.subnet.oc1.ap-tokyo-1.target_subnet';
  const vcnId = 'ocid1.vcn.oc1.ap-tokyo-1.pure_v4_vcn';
  const igwId = 'ocid1.internetgateway.oc1.ap-tokyo-1.igw_1';
  const rtId = 'ocid1.routetable.oc1.ap-tokyo-1.rt_1';
  const slId = 'ocid1.securitylist.oc1.ap-tokyo-1.sl_1';

  const authHeaders = () => ({
    Cookie: cookie,
    'X-OCI-Tools': '1',
    'Content-Type': 'application/json',
  });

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
      ENCRYPTION_SECRET: 'test-master-secret-ipv6-assign-suite',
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

    const createAccResp = await app.request(
      '/api/accounts',
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          alias: 'Japan-NRT',
          code: 'NRT',
          tenancyOcid: rootComp,
          userOcid: 'ocid1.user.oc1..jp_user',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'ap-tokyo-1',
          compartmentOcid: subComp,
          skipCheck: true,
        }),
      },
      env,
    );
    expect(createAccResp.status).toBe(201);
    const createdAcc = (await createAccResp.json()) as { account: { id: string } };
    accountId = createdAcc.account.id;
  });

  beforeEach(async () => {
    await db.batch([
      db.prepare('DELETE FROM instances'),
      db.prepare('DELETE FROM jobs'),
      db.prepare('DELETE FROM automation_tasks'),
      db.prepare('DELETE FROM workspace_snapshots'),
      db.prepare('DELETE FROM audit_logs'),
    ]);

    // 插入一台日本东京纯 IPv4 老实例（实例在子区间 subComp，本地尚无 vnic_id / ipv6）
    await db
      .prepare(
        `INSERT INTO instances (
          id, account_id, region, compartment_id, display_name, availability_domain, fault_domain,
          shape, ocpus, memory_gb, baseline_ocpu, lifecycle_state, image_id, image_os,
          public_ip, private_ip, ipv6, secondary_ipv4, secondary_ipv6, vnic_id, subnet_id,
          boot_volume_id, boot_volume_gb, boot_volume_vpus, time_created, running_since, synced_at, last_error
        ) VALUES (?, ?, 'ap-tokyo-1', ?, 'tokyo-v4-vm', 'AD-1', 'FD-1',
          'VM.Standard.A1.Flex', 2, 12, '', 'RUNNING', 'ocid1.image.1', 'Ubuntu',
          '198.51.100.10', '10.0.0.10', '', '', '', '', '', '', 50, 10, 1700000000, 1700000000, 1700000000, '')`,
      )
      .bind(instId, accountId, subComp)
      .run();

    // 预置干净的工作台缓存快照，用于验证分配/删除 IPv6 后正确触发 invalidateWorkspace
    await saveWorkspaceSnapshot(db, {
      account_id: accountId,
      payload_json: JSON.stringify({
        v: 1,
        compartmentOcid: subComp,
        homeRegion: 'ap-tokyo-1',
        month: 0,
        regions: {},
        dirty: false,
      }),
      synced_at: Date.now(),
      quota_synced_at: Date.now(),
      last_attempt_at: Date.now(),
      cooldown_until: Date.now() + 60_000,
      sync_warning: '',
      sync_state: 'fresh',
    });
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('completes full Japan pure-IPv4 cold start across compartments, preserves rules, avoids /64 collisions, and syncs cache', async () => {
    const calls: Array<{ method: string; pathname: string; search: string; body: Record<string, unknown> }> = [];
    let vcnIpv6Added = false;
    let vcnGetAfterAdd = 0;
    let subnetIpv6Added = '';
    let updatedRouteRules: Array<Record<string, unknown>> | null = null;
    let updatedSlBody: Record<string, unknown> | null = null;
    let createIpv6Payload: Record<string, unknown> | null = null;

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);
        calls.push({ method, pathname: url.pathname, search: url.search, body });

        // 1. listVnicAttachments（故意把 nicIndex=1 辅助网卡排在前面，验证必选 nicIndex=0 主网卡）
        if (url.pathname === '/20160918/vnicAttachments' && method === 'GET') {
          expect(url.searchParams.get('compartmentId')).toBe(subComp);
          return Response.json([
            { id: 'va-sec', instanceId: instId, vnicId: secondaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 1 },
            { id: 'va-det', instanceId: instId, vnicId: 'ocid1.vnic.detached', subnetId, availabilityDomain: 'AD-1', lifecycleState: 'DETACHED', nicIndex: 0 },
            { id: 'va-pri', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }

        // 2. getVnic
        if (url.pathname === `/20160918/vnics/${primaryVnicId}` && method === 'GET') {
          return Response.json({
            id: primaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'primary-vnic',
            privateIp: '10.0.0.10',
            publicIp: '198.51.100.10',
            isPrimary: true,
            lifecycleState: 'AVAILABLE',
            ipv6Addresses: [],
          });
        }

        // 3. getSubnet（初始纯 IPv4，所在区间是 rootComp 而非实例的 subComp！）
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'public-subnet-tokyo',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlock: null,
            ipv6CidrBlocks: subnetIpv6Added ? [subnetIpv6Added] : [],
            routeTableId: '', // 故意为空以验证回退 vcn.defaultRouteTableId
            securityListIds: [slId],
            prohibitPublicIpOnVnic: false,
            prohibitInternetIngress: false,
            lifecycleState: 'AVAILABLE',
          });
        }

        // 4. getVcn（在 rootComp，初始无 ipv6CidrBlocks；addIpv6Cidr 后第 1 次轮询仍未生效、第 2 次生效）
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          if (vcnIpv6Added) vcnGetAfterAdd++;
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-tokyo-legacy',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: vcnGetAfterAdd >= 2 ? ['2603:c023:4000:aa00::/56'] : [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }

        // 5. POST /20160918/vcns/{vcnId}/actions/addIpv6Cidr
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          expect(body).toEqual({ isOracleGuaAllocationEnabled: true });
          vcnIpv6Added = true;
          return new Response(null, { status: 204 });
        }

        // 6. listSubnets：跨区间验证必须使用 vcn.compartmentId (rootComp)，绝不能用实例的 subComp！
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          expect(url.searchParams.get('compartmentId')).toBe(rootComp);
          expect(url.searchParams.get('vcnId')).toBe(vcnId);
          return Response.json([
            // 兄弟子网 0：旧字段 ipv6CidrBlock
            { id: 'sub-0', compartmentId: rootComp, vcnId, displayName: 's0', cidrBlock: '10.0.1.0/24', ipv6CidrBlock: '2603:c023:4000:aa00::/64', lifecycleState: 'AVAILABLE' },
            // 兄弟子网 1：新版多前缀仅填 ipv6CidrBlocks（ipv6CidrBlock=null）
            { id: 'sub-1', compartmentId: rootComp, vcnId, displayName: 's1', cidrBlock: '10.0.2.0/24', ipv6CidrBlock: null, ipv6CidrBlocks: ['2603:c023:4000:aa01::/64'], lifecycleState: 'AVAILABLE' },
            // 兄弟子网 2：大写未压缩形态
            { id: 'sub-2', compartmentId: rootComp, vcnId, displayName: 's2', cidrBlock: '10.0.3.0/24', ipv6CidrBlocks: ['2603:C023:4000:AA02:0:0:0:0/64'], lifecycleState: 'AVAILABLE' },
            // 目标子网自身（尚未开启 IPv6）
            { id: subnetId, compartmentId: rootComp, vcnId, displayName: 'public-subnet-tokyo', cidrBlock: '10.0.0.0/24', ipv6CidrBlock: null, ipv6CidrBlocks: [], lifecycleState: 'AVAILABLE' },
          ]);
        }

        // 7. POST /20160918/subnets/{subnetId}/actions/addIpv6Cidr
        if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
          expect(body).toEqual({ ipv6CidrBlock: '2603:c023:4000:aa03::/64' });
          subnetIpv6Added = String(body.ipv6CidrBlock);
          return new Response(null, { status: 204 });
        }

        // 8. listInternetGateways：跨区间验证必须使用 vcn.compartmentId (rootComp)！
        if (url.pathname === '/20160918/internetGateways' && method === 'GET') {
          expect(url.searchParams.get('compartmentId')).toBe(rootComp);
          expect(url.searchParams.get('vcnId')).toBe(vcnId);
          return Response.json([
            { id: igwId, compartmentId: rootComp, vcnId, displayName: 'igw-tokyo', isEnabled: true, lifecycleState: 'AVAILABLE' },
          ]);
        }

        // 9. getRouteTable & updateRouteTable（带旧版 cidrBlock 字段验证清洗并完整保留既有规则）
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'GET') {
          return Response.json(
            {
              id: rtId,
              compartmentId: rootComp,
              vcnId,
              displayName: 'default-rt',
              lifecycleState: 'AVAILABLE',
              routeRules: [
                {
                  cidrBlock: '0.0.0.0/0',
                  destination: '0.0.0.0/0',
                  destinationType: 'CIDR_BLOCK',
                  networkEntityId: igwId,
                  description: 'IPv4 default',
                },
                {
                  destination: 'all-nrt-services-in-oracle-services-network',
                  destinationType: 'SERVICE_CIDR_BLOCK',
                  networkEntityId: 'ocid1.servicegateway.1',
                },
              ],
            },
            { headers: { etag: 'rt-etag-1' } },
          );
        }
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'PUT') {
          expect(new Headers(init?.headers).get('if-match')).toBe('rt-etag-1');
          updatedRouteRules = body.routeRules as Array<Record<string, unknown>>;
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, displayName: 'default-rt', routeRules: updatedRouteRules, lifecycleState: 'AVAILABLE' });
        }

        // 10. getSecurityList & updateSecurityList（完整保留既有入/出站规则，追加 ::/0 出站）
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'GET') {
          return Response.json(
            {
              id: slId,
              compartmentId: rootComp,
              vcnId,
              displayName: 'default-sl',
              lifecycleState: 'AVAILABLE',
              ingressSecurityRules: [
                { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } } },
              ],
              egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK' }],
            },
            { headers: { etag: 'sl-etag-1' } },
          );
        }
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'PUT') {
          expect(new Headers(init?.headers).get('if-match')).toBe('sl-etag-1');
          updatedSlBody = body;
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, displayName: 'default-sl', ...body, lifecycleState: 'AVAILABLE' });
        }

        // 11. POST /20160918/ipv6（严格单数路径、仅传 vnicId + ipv6SubnetCidr、严禁混传 subnetId！）
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          createIpv6Payload = body;
          return Response.json({
            id: 'ocid1.ipv6.oc1.ap-tokyo-1.new_v6',
            vnicId: primaryVnicId,
            subnetId,
            ipAddress: '2603:c023:4000:aa03::abcd',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }

        return Response.json({ code: 'NotFound', message: `Unhandled ${method} ${url.pathname}` }, { status: 404 });
      },
    });

    const resp = await app.request(
      `/api/instances/${instId}/enable-ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(resp.status).toBe(202);
    const data = (await resp.json()) as {
      job: {
        status: string;
        summary: string;
        result: {
          address: string;
          vnicId: string;
          vcnIpv6Cidr: string;
          subnetIpv6Cidr: string;
          osHint: string;
          steps: string[];
          subrequestsUsed: number;
        };
      };
    };

    expect(data.job.status).toBe('succeeded');
    expect(data.job.result.address).toBe('2603:c023:4000:aa03::abcd');
    expect(data.job.result.vnicId).toBe(primaryVnicId);
    expect(data.job.result.vcnIpv6Cidr).toBe('2603:c023:4000:aa00::/56');
    expect(data.job.result.subnetIpv6Cidr).toBe('2603:c023:4000:aa03::/64');
    expect(data.job.result.osHint).toContain('2603:c023:4000:aa03::abcd');
    expect(data.job.result.osHint).toContain('dhclient -6');
    expect(data.job.summary).toContain('dhclient -6');
    expect(data.job.result.subrequestsUsed).toBeLessThanOrEqual(IPV6_ASSIGN_SUBREQUEST_BUDGET);

    // 验证路由表清洗掉弃用 cidrBlock、完整保留 2 条旧规则并追加 ::/0 -> IGW
    expect(updatedRouteRules).toHaveLength(3);
    expect(updatedRouteRules![0]).not.toHaveProperty('cidrBlock');
    expect(updatedRouteRules![0]).toMatchObject({ destination: '0.0.0.0/0', networkEntityId: igwId });
    expect(updatedRouteRules![1]).toMatchObject({
      destination: 'all-nrt-services-in-oracle-services-network',
      destinationType: 'SERVICE_CIDR_BLOCK',
    });
    expect(updatedRouteRules![2]).toMatchObject({
      destination: '::/0',
      destinationType: 'CIDR_BLOCK',
      networkEntityId: igwId,
    });

    // 验证安全列表完整保留原入站 22 端口与原出站 0.0.0.0/0，仅追加 IPv6 出站 ::/0
    expect(updatedSlBody).not.toBeNull();
    expect(updatedSlBody!.ingressSecurityRules).toHaveLength(1);
    expect(updatedSlBody!.egressSecurityRules).toHaveLength(2);
    expect((updatedSlBody!.egressSecurityRules as Array<Record<string, unknown>>)[1]).toMatchObject({
      protocol: 'all',
      destination: '::/0',
      destinationType: 'CIDR_BLOCK',
    });

    // 验证 CreateIpv6 请求体严守 OCI 官方契约：单数 /ipv6、单前缀子网不强塞 ipv6SubnetCidr、不含 subnetId
    expect(createIpv6Payload).toEqual({
      vnicId: primaryVnicId,
    });
    expect(createIpv6Payload).not.toHaveProperty('subnetId');
    expect(calls.some((c) => c.pathname.includes('/ipv6s'))).toBe(false);

    // 验证 D1 实例表已立即同步新 IPv6 与主网卡信息，且工作台缓存已标记 dirty（invalidateWorkspace）
    const instRow = await db
      .prepare('SELECT ipv6, vnic_id, subnet_id FROM instances WHERE id = ?')
      .bind(instId)
      .first<{ ipv6: string; vnic_id: string; subnet_id: string }>();
    expect(instRow).toEqual({
      ipv6: '2603:c023:4000:aa03::abcd',
      vnic_id: primaryVnicId,
      subnet_id: subnetId,
    });

    const snap = await getWorkspaceSnapshot(db, accountId);
    expect(snap?.cooldown_until).toBe(0);
    expect(JSON.parse(snap!.payload_json).dirty).toBe(true);
  });

  it('recognizes subnet.ipv6CidrBlocks array when ipv6CidrBlock is null and is idempotent on already-enabled dual-stack networks', async () => {
    const writeMethods: string[] = [];
    let createPayload: Record<string, unknown> | null = null;

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);
        if (method !== 'GET') writeMethods.push(`${method} ${url.pathname}`);

        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({
            id: primaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'primary',
            privateIp: '10.0.0.10',
            isPrimary: true,
            lifecycleState: 'AVAILABLE',
            ipv6Addresses: ['2603:c022:100:5::1'],
          });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}`) {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'dual-stack-sub',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlock: null,
            ipv6CidrBlocks: ['fc00:100:200:5::/64', '2603:c022:100:5::/64'],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([
            {
              id: subnetId,
              compartmentId: rootComp,
              vcnId,
              displayName: 'dual-stack-sub',
              cidrBlock: '10.0.0.0/24',
              ipv6CidrBlock: null,
              ipv6CidrBlocks: ['2603:c022:100:5::/64'],
              lifecycleState: 'AVAILABLE',
            },
          ]);
        }
        if (url.pathname === `/20160918/vcns/${vcnId}`) {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'dual-stack-vcn',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: ['2603:c022:100::/56'],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, displayName: 'igw', isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({
            id: rtId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'rt',
            lifecycleState: 'AVAILABLE',
            routeRules: [
              { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: igwId },
              { destination: '::/0', destinationType: 'CIDR_BLOCK', networkEntityId: igwId },
            ],
          });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({
            id: slId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'sl',
            lifecycleState: 'AVAILABLE',
            ingressSecurityRules: [],
            egressSecurityRules: [
              { protocol: 'all', destination: '0.0.0.0/0' },
              { protocol: 'all', destination: '::/0' },
            ],
          });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          createPayload = body;
          return Response.json({
            id: 'ocid1.ipv6.2',
            vnicId: primaryVnicId,
            subnetId,
            ipAddress: '2603:c022:100:5::2',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    // 验证 /api/network/subnets 同步归一化 ipv6CidrBlock
    const subListResp = await app.request(
      `/api/network/subnets?accountId=${accountId}&region=ap-tokyo-1`,
      { headers: authHeaders() },
      env,
    );
    expect(subListResp.status).toBe(200);
    const subList = (await subListResp.json()) as { subnets: Array<{ ipv6CidrBlock: string; ipv6CidrBlocks: string[] }> };
    expect(subList.subnets[0]!.ipv6CidrBlock).toBe('2603:c022:100:5::/64');
    expect(subList.subnets[0]!.ipv6CidrBlocks).toEqual(['2603:c022:100:5::/64']);

    // 幂等再分配：除 POST /20160918/ipv6 外不应有任何写请求
    const addResp = await app.request(
      `/api/instances/${instId}/vnics/${primaryVnicId}/ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(addResp.status).toBe(202);
    expect(writeMethods).toEqual(['POST /20160918/ipv6']);
    // 多前缀子网优先选中 GUA 前缀并显式下发 ipv6SubnetCidr（不含 subnetId）
    expect(createPayload).toEqual({
      vnicId: primaryVnicId,
      ipv6SubnetCidr: '2603:c022:100:5::/64',
    });

    // 验证 D1 中原有与新增两个 IPv6 合并存储
    const row = await db.prepare('SELECT ipv6 FROM instances WHERE id = ?').bind(instId).first<{ ipv6: string }>();
    expect(row?.ipv6).toBe('2603:c022:100:5::1,2603:c022:100:5::2');
  });

  it('degrades gracefully on private subnet, missing IGW, and 403 SecurityList without failing IPv6 assignment', async () => {
    let routeTableUpdated = false;

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();

        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({
            id: primaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'priv-vnic',
            privateIp: '10.0.10.5',
            isPrimary: true,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}`) {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'private-subnet',
            cidrBlock: '10.0.10.0/24',
            ipv6CidrBlocks: ['2603:c023:0:100::/64'],
            routeTableId: rtId,
            securityListIds: [slId],
            prohibitInternetIngress: true,
            prohibitPublicIpOnVnic: true,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}`) {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-priv',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: ['2603:c023:0:100::/56'],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'PUT') {
          routeTableUpdated = true;
          return Response.json({});
        }
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'GET') {
          return Response.json({
            id: slId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'restricted-sl',
            ingressSecurityRules: [],
            egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'PUT') {
          return Response.json(
            { code: 'NotAuthorized', message: 'IAM policy denies SECURITY_LIST_UPDATE' },
            { status: 403 },
          );
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          return Response.json({
            id: 'ocid1.ipv6.priv1',
            vnicId: primaryVnicId,
            subnetId,
            ipAddress: '2603:c023:0:100::12',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    const resp = await app.request(
      `/api/instances/${instId}/vnics/${primaryVnicId}/ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(resp.status).toBe(202);
    const body = (await resp.json()) as {
      job: { status: string; result: { address: string; warnings: string[] } };
    };
    expect(body.job.status).toBe('succeeded');
    expect(body.job.result.address).toBe('2603:c023:0:100::12');
    expect(routeTableUpdated).toBe(false);
    expect(body.job.result.warnings.some((w) => w.includes('私有子网'))).toBe(true);
    expect(body.job.result.warnings.some((w) => w.includes('安全列表') && w.includes('NotAuthorized'))).toBe(true);
  });

  it('surfaces structured Chinese step errors on OCI 400/403/404/409 and never leaves zombie running jobs', async () => {
    const scenarios = [
      {
        name: 'OCI 403 on enable_vcn_ipv6',
        failAt: 'add_vcn_ipv6',
        ociStatus: 403,
        ociCode: 'NotAuthorized',
        ociMsg: 'User is not authorized to perform VCN_UPDATE',
        expectHttp: 403,
        expectStep: 'enable_vcn_ipv6',
        expectHintKeyword: 'manage vcns',
      },
      {
        name: 'OCI 404 on load_vcn',
        failAt: 'get_vcn',
        ociStatus: 404,
        ociCode: 'NotAuthorizedOrNotFound',
        ociMsg: 'Vcn not found or unauthorized',
        expectHttp: 404,
        expectStep: 'load_vcn',
        expectHintKeyword: 'read subnets / vcns',
      },
      {
        name: 'OCI 400 on enable_subnet_ipv6',
        failAt: 'add_subnet_ipv6',
        ociStatus: 400,
        ociCode: 'InvalidParameter',
        ociMsg: 'Subnet cannot accept this IPv6 CIDR block',
        expectHttp: 400,
        expectStep: 'enable_subnet_ipv6',
        expectHintKeyword: 'VCN IPv6',
      },
      {
        name: 'OCI 409 on create_ipv6',
        failAt: 'create_ipv6',
        ociStatus: 409,
        ociCode: 'IncorrectState',
        ociMsg: 'VNIC is currently provisioning',
        expectHttp: 409,
        expectStep: 'create_ipv6',
        expectHintKeyword: '状态同步',
      },
    ] as const;

    for (const sc of scenarios) {
      let vcnHasV6 = sc.failAt === 'create_ipv6';
      let subHasV6 = sc.failAt === 'create_ipv6';

      setOpsRuntimeOverrides({
        ipv6PollDelayMs: 0,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          const method = (init?.method ?? 'GET').toUpperCase();

          if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
            return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'v', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/subnets/${subnetId}`) {
            return Response.json({
              id: subnetId,
              compartmentId: rootComp,
              vcnId,
              displayName: 's',
              cidrBlock: '10.0.0.0/24',
              ipv6CidrBlocks: subHasV6 ? ['2603:c023:4000:aa00::/64'] : [],
              routeTableId: rtId,
              securityListIds: [slId],
              lifecycleState: 'AVAILABLE',
            });
          }
          if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
            if (sc.failAt === 'get_vcn') {
              return Response.json({ code: sc.ociCode, message: sc.ociMsg }, { status: sc.ociStatus });
            }
            return Response.json({
              id: vcnId,
              compartmentId: rootComp,
              displayName: 'vcn',
              cidrBlock: '10.0.0.0/16',
              ipv6CidrBlocks: vcnHasV6 ? ['2603:c023:4000:aa00::/56'] : [],
              defaultRouteTableId: rtId,
              defaultSecurityListId: slId,
              lifecycleState: 'AVAILABLE',
            });
          }
          if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
            if (sc.failAt === 'add_vcn_ipv6') {
              return Response.json({ code: sc.ociCode, message: sc.ociMsg }, { status: sc.ociStatus });
            }
            vcnHasV6 = true;
            return new Response(null, { status: 204 });
          }
          if (url.pathname === '/20160918/subnets' && method === 'GET') {
            return Response.json([]);
          }
          if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
            if (sc.failAt === 'add_subnet_ipv6') {
              return Response.json({ code: sc.ociCode, message: sc.ociMsg }, { status: sc.ociStatus });
            }
            subHasV6 = true;
            return new Response(null, { status: 204 });
          }
          if (url.pathname === '/20160918/internetGateways') {
            return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, isEnabled: true, lifecycleState: 'AVAILABLE' }]);
          }
          if (url.pathname === `/20160918/routeTables/${rtId}`) {
            return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/securityLists/${slId}`) {
            return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === '/20160918/ipv6' && method === 'POST') {
            return Response.json({ code: sc.ociCode, message: sc.ociMsg }, { status: sc.ociStatus });
          }
          return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
        },
      });

      const resp = await app.request(
        `/api/instances/${instId}/vnics/${primaryVnicId}/ipv6`,
        { method: 'POST', headers: authHeaders() },
        env,
      );
      expect(resp.status, sc.name).toBe(sc.expectHttp);
      const errBody = (await resp.json()) as {
        code: string;
        message: string;
        error: string;
        step: string;
        ociCode: string;
        ociMessage: string;
        hint: string;
        advice: string;
        jobId: string;
        partialProgress: { vcnIpv6Cidr?: string; completedSteps: string[] };
      };
      expect(errBody.step, sc.name).toBe(sc.expectStep);
      expect(errBody.ociCode, sc.name).toBe(sc.ociCode);
      expect(errBody.ociMessage, sc.name).toBe(sc.ociMsg);
      expect(errBody.error, sc.name).toContain(sc.ociCode);
      expect(errBody.error, sc.name).toContain(sc.ociMsg);
      expect(errBody.message, sc.name).toBe(errBody.error);
      expect(errBody.hint, sc.name).toContain(sc.expectHintKeyword);
      expect(errBody.advice, sc.name).toBe(errBody.hint);
      expect(errBody.jobId, sc.name).toBeTruthy();

      if (sc.failAt === 'add_subnet_ipv6') {
        expect(errBody.partialProgress.vcnIpv6Cidr).toBe('2603:c023:4000:aa00::/56');
      }

      // 关键断言：绝不能留下僵尸 running job！
      const jobRow = await db
        .prepare('SELECT status, error FROM jobs WHERE id = ?')
        .bind(errBody.jobId)
        .first<{ status: string; error: string }>();
      expect(jobRow?.status, sc.name).toBe('failed');
      expect(jobRow?.error, sc.name).toContain(sc.ociCode);
    }
  });

  it('strictly enforces SubrequestBudget ceiling and reports partialProgress when exhausted', async () => {
    let fetchCount = 0;
    const tightBudget = new SubrequestBudget(4);
    const client = new OciClient(
      {
        tenancyOcid: rootComp,
        userOcid: 'ocid1.user.oc1..jp_user',
        fingerprint: rsa.fingerprint,
        region: 'ap-tokyo-1',
        privateKeyPem: rsa.pem,
      },
      {
        subrequestBudget: tightBudget,
        maxConcurrency: 2,
        maxRetries: 0,
        fetchImpl: async (input, init) => {
          fetchCount++;
          const url = new URL(String(input));
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
            return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'v', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/subnets/${subnetId}`) {
            return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 's', cidrBlock: '10.0.0.0/24', ipv6CidrBlocks: [], lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
            return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'vcn', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: [], lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
            return new Response(null, { status: 204 });
          }
          return Response.json([]);
        },
      },
    );

    let caught: unknown;
    try {
      await assignInstanceIpv6({
        client,
        region: 'ap-tokyo-1',
        instanceId: instId,
        compartmentId: subComp,
        vnicId: primaryVnicId,
        budget: tightBudget,
        pollDelayMs: 0,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Ipv6ProvisionError);
    expect(fetchCount).toBeLessThanOrEqual(4);
    expect(tightBudget.consumed).toBeLessThanOrEqual(4);
    const provErr = caught as Ipv6ProvisionError;
    expect(provErr.partialProgress.mutatedCloudState).toBe(true);
    expect(provErr.step).toBe('poll_vcn_ipv6');
  });

  it('supports DELETE /api/instances/:id/ipv6 with canonical IPv6 matching, D1 sync, and ensurePublicSubnet(enableIpv6=true)', async () => {
    await db
      .prepare('UPDATE instances SET ipv6 = ?, vnic_id = ?, subnet_id = ? WHERE id = ?')
      .bind('2603:c023:4000:aa03::abcd,2603:c023:4000:aa03::2', primaryVnicId, subnetId, instId)
      .run();

    let deletedId = '';
    let ensureAddSubnetBody: Record<string, unknown> | null = null;
    let ensureUpdatedRtRules: Array<Record<string, unknown>> = [];
    let vcnAdded = false;
    let subAdded = '';

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);

        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([{ id: 'va-1', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 }]);
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          return Response.json([
            { id: 'ocid1.ipv6.del1', vnicId: primaryVnicId, subnetId, ipAddress: '2603:c023:4000:aa03::abcd', compartmentId: subComp, lifecycleState: 'AVAILABLE' },
          ]);
        }
        if (url.pathname === '/20160918/ipv6/ocid1.ipv6.del1' && method === 'DELETE') {
          deletedId = 'ocid1.ipv6.del1';
          return new Response(null, { status: 204 });
        }

        // ensurePublicSubnet(enableIpv6=true) mock
        if (url.pathname === '/20160918/vcns' && method === 'GET') {
          return Response.json([{ id: vcnId, compartmentId: rootComp, displayName: 'vcn-jp', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: [], defaultRouteTableId: rtId, defaultSecurityListId: slId, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          vcnAdded = true;
          return new Response(null, { status: 204 });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'vcn-jp', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: vcnAdded ? ['2603:c023::/56'] : [], defaultRouteTableId: rtId, defaultSecurityListId: slId, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/internetGateways' && method === 'GET') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, displayName: 'igw', isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'GET') {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'PUT') {
          ensureUpdatedRtRules = body.routeRules as Array<Record<string, unknown>>;
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: ensureUpdatedRtRules, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([{ id: subnetId, compartmentId: rootComp, vcnId, displayName: 'pub-sub', cidrBlock: '10.0.0.0/24', ipv6CidrBlocks: subAdded ? [subAdded] : [], routeTableId: rtId, securityListIds: [slId], prohibitPublicIpOnVnic: false, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
          ensureAddSubnetBody = body;
          subAdded = String(body.ipv6CidrBlock ?? '');
          return new Response(null, { status: 204 });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 'pub-sub', cidrBlock: '10.0.0.0/24', ipv6CidrBlocks: subAdded ? [subAdded] : [], routeTableId: rtId, securityListIds: [slId], prohibitPublicIpOnVnic: false, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'GET') {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }

        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    // 1. 删除 IPv6（使用未压缩大写写法验证 128-bit 语义匹配）
    const delResp = await app.request(
      `/api/instances/${instId}/ipv6?address=${encodeURIComponent('2603:C023:4000:AA03:0:0:0:ABCD')}&confirm=true`,
      { method: 'DELETE', headers: authHeaders() },
      env,
    );
    expect(delResp.status).toBe(200);
    expect(deletedId).toBe('ocid1.ipv6.del1');

    const instAfterDel = await db.prepare('SELECT ipv6 FROM instances WHERE id = ?').bind(instId).first<{ ipv6: string }>();
    expect(instAfterDel?.ipv6).toBe('2603:c023:4000:aa03::2');

    // 2. 验证 ensurePublicSubnet(..., enableIpv6=true) 不再发送空 {} 且正确补齐 ::/0
    const ociClient = new OciClient(
      {
        tenancyOcid: rootComp,
        userOcid: 'ocid1.user.oc1..jp_user',
        fingerprint: rsa.fingerprint,
        region: 'ap-tokyo-1',
        privateKeyPem: rsa.pem,
      },
      { fetchImpl: (await import('../src/services/runtime')).getRuntimeFetch(), maxRetries: 0 },
    );
    const ensured = await ensurePublicSubnet(ociClient, 'ap-tokyo-1', subComp, true);
    expect(ensureAddSubnetBody).toEqual({ ipv6CidrBlock: '2603:c023::/64' });
    expect(ensured.vcnIpv6Cidr).toBe('2603:c023::/56');
    expect(ensured.subnetIpv6Cidr).toBe('2603:c023::/64');
    expect(ensureUpdatedRtRules.some((r) => r.destination === '::/0')).toBe(true);
  });

  it('auto-recovers from transient 409 CIDR overlap race and stale cached vnic_id', async () => {
    // 预置一个已失效的非空缓存 vnic_id（404）与陈旧非空 subnet_id，验证自动回源并无条件覆盖自愈
    await db
      .prepare('UPDATE instances SET vnic_id = ?, subnet_id = ? WHERE id = ?')
      .bind('ocid1.vnic.stale_deleted', 'ocid1.subnet.stale_deleted', instId)
      .run();

    const triedSubCidrs: string[] = [];
    let subnetCidrActive = '';
    let createAttempts = 0;

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);

        if (url.pathname === '/20160918/vnics/ocid1.vnic.stale_deleted') {
          return Response.json({ code: 'NotFound', message: 'VNIC not found' }, { status: 404 });
        }
        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([
            { id: 'va-pri', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }
        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'v', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 's',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: subnetCidrActive ? [subnetCidrActive] : [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: ['2603:c023:0:100::/56'],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
          const cidr = String(body.ipv6CidrBlock ?? '');
          triedSubCidrs.push(cidr);
          // 模拟第 1 个候选 /64 与跨区间未见子网并发冲突，返回 400 overlaps，系统应自动切下一个 /64
          if (triedSubCidrs.length === 1) {
            return Response.json(
              { code: 'InvalidParameter', message: `CIDR ${cidr} overlaps with existing subnet` },
              { status: 400 },
            );
          }
          subnetCidrActive = cidr;
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          createAttempts++;
          // 模拟子网刚落定瞬态 409，自动短退避重试一次即成功
          if (createAttempts === 1) {
            return Response.json({ code: 'Conflict', message: 'Subnet is updating' }, { status: 409 });
          }
          return Response.json({
            id: 'ocid1.ipv6.recovered',
            vnicId: primaryVnicId,
            subnetId,
            ipAddress: '2603:c023:0:101::99',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    const resp = await app.request(
      `/api/instances/${instId}/enable-ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(resp.status).toBe(202);
    const body = (await resp.json()) as {
      job: { status: string; result: { address: string; subnetIpv6Cidr: string; vnicId: string } };
    };
    expect(body.job.status).toBe('succeeded');
    expect(body.job.result.vnicId).toBe(primaryVnicId);
    expect(triedSubCidrs).toEqual(['2603:c023:0:100::/64', '2603:c023:0:101::/64']);
    expect(body.job.result.subnetIpv6Cidr).toBe('2603:c023:0:101::/64');
    expect(body.job.result.address).toBe('2603:c023:0:101::99');
    expect(createAttempts).toBe(2);

    // P2-1 回归断言：非空陈旧 vnic_id / subnet_id 必须被最新主网卡/子网 OCID 覆盖自愈
    const healedRow = await db
      .prepare('SELECT vnic_id, subnet_id, ipv6 FROM instances WHERE id = ?')
      .bind(instId)
      .first<{ vnic_id: string; subnet_id: string; ipv6: string }>();
    expect(healedRow).toEqual({
      vnic_id: primaryVnicId,
      subnet_id: subnetId,
      ipv6: '2603:c023:0:101::99',
    });
  });

  it('handles missing IGW warning on public subnet and shares single-source pure-IPv4 IPv6 setup with autosvc ip_rotate', async () => {
    let vcnHasV6 = false;
    let subHasV6 = '';
    let createPayload: Record<string, unknown> | null = null;

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);

        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([
            { id: 'va-pri', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'v', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'pub-no-igw',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: subHasV6 ? [subHasV6] : [],
            routeTableId: rtId,
            securityListIds: [slId],
            prohibitPublicIpOnVnic: false,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-no-igw',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: vcnHasV6 ? ['2603:c023:4000:bb00::/56'] : [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          vcnHasV6 = true;
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
          subHasV6 = String(body.ipv6CidrBlock ?? '');
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/20160918/internetGateways' && method === 'GET') {
          // 模拟 VCN 缺少互联网网关
          return Response.json([]);
        }
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'GET') {
          return Response.json({
            id: slId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'sl',
            ingressSecurityRules: [],
            egressSecurityRules: [{ protocol: 'all', destination: '::/0' }],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          createPayload = body;
          return Response.json({
            id: 'ocid1.ipv6.auto1',
            vnicId: primaryVnicId,
            subnetId,
            ipAddress: '2603:c023:4000:bb00::55',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    // 1. 直接调用 /enable-ipv6 验证缺 IGW 时给出明确中文告警且不阻断 IPv6 分配
    const resp = await app.request(
      `/api/instances/${instId}/enable-ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(resp.status).toBe(202);
    const data = (await resp.json()) as {
      job: { status: string; result: { address: string; warnings: string[] } };
    };
    expect(data.job.status).toBe('succeeded');
    expect(data.job.result.address).toBe('2603:c023:4000:bb00::55');
    expect(data.job.result.warnings.some((w) => w.includes('缺少互联网网关'))).toBe(true);
    expect(createPayload).toEqual({
      vnicId: primaryVnicId,
    });

    // 2. 验证 autosvc ip_rotate(ipVersion='ipv6') 同源复用（供 REST v1 / MCP / Cron 共享）
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        `INSERT INTO automation_tasks (
          id, kind, account_id, region, instance_id, instance_name, state, spec_json,
          interval_sec, next_run_at, attempts, last_ip, last_message, last_error, locked_until, created_at, updated_at
        ) VALUES ('auto-v6-1', 'ip_rotate', ?, 'ap-tokyo-1', ?, 'tokyo-v4-vm', 'running', ?, 60, ?, 0, '', '', '', 0, ?, ?)`,
      )
      .bind(
        accountId,
        instId,
        JSON.stringify({ ipVersion: 'ipv6', cidrList: ['2603:c023:4000:bb00::/64'] }),
        nowSec,
        nowSec,
        nowSec,
      )
      .run();

    const claimed = await claimAutomationTaskForRun(db, 'auto-v6-1');
    const box = await CryptoBox.resolve(env, db);
    const updatedTask = await runAutomationTaskOnce(env, box, claimed);
    expect(updatedTask.state).toBe('succeeded');
    expect(updatedTask.last_ip).toBe('2603:c023:4000:bb00::55');
  });

  it('P1-4: triggers OCI 429 exponential backoff (120s -> 240s) when autosvc IPv6 rotation hits TooManyRequests', async () => {
    const baseSec = 1_700_100_000;
    let currentSec = baseSec;
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      nowMs: () => currentSec * 1000,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([
            { id: 'va-pri', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'v', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}`) {
          return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 's', cidrBlock: '10.0.0.0/24', ipv6CidrBlocks: ['2603:c023:4000:aa00::/64'], routeTableId: rtId, securityListIds: [slId], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}`) {
          return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'vcn', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: ['2603:c023:4000:aa00::/56'], defaultRouteTableId: rtId, defaultSecurityListId: slId, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          return Response.json(
            { code: 'TooManyRequests', message: 'Rate limit exceeded for CreateIpv6' },
            { status: 429 },
          );
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    await db
      .prepare(
        `INSERT INTO automation_tasks (
          id, kind, account_id, region, instance_id, instance_name, state, spec_json,
          interval_sec, next_run_at, attempts, last_ip, last_message, last_error, locked_until, created_at, updated_at
        ) VALUES ('auto-v6-429', 'ip_rotate', ?, 'ap-tokyo-1', ?, 'tokyo-v4-vm', 'running', ?, 60, ?, 0, '', '', '', 0, ?, ?)`,
      )
      .bind(
        accountId,
        instId,
        JSON.stringify({ ipVersion: 'ipv6', cidrList: ['2603:c023:4000:aa00::/64'] }),
        baseSec,
        baseSec,
        baseSec,
      )
      .run();

    const box = await CryptoBox.resolve(env, db);
    const claimed1 = await claimAutomationTaskForRun(db, 'auto-v6-429');
    const after1 = await runAutomationTaskOnce(env, box, claimed1);
    expect(after1.state).toBe('running');
    expect((JSON.parse(after1.spec_json) as { consecutive429Count?: number }).consecutive429Count).toBe(1);
    expect(after1.next_run_at).toBe(baseSec + 120);
    expect(after1.last_message).toContain('429');
    expect(after1.last_message).toContain('120');

    // 第二次连续 429 升级至 240s 指数退避
    const tick2Sec = baseSec + 120;
    currentSec = tick2Sec;
    const claimed2 = await claimAutomationTaskForRun(db, 'auto-v6-429');
    const after2 = await runAutomationTaskOnce(env, box, claimed2);
    expect((JSON.parse(after2.spec_json) as { consecutive429Count?: number }).consecutive429Count).toBe(2);
    expect(after2.next_run_at).toBe(tick2Sec + 240);
  });

  it('P2-2: autosvc IPv6 rotation updates primary vs secondary_ipv6 separately and merges remaining addresses with 128-bit dedup', async () => {
    const baseSec = 1_700_200_000;
    await db
      .prepare('UPDATE instances SET ipv6 = ?, secondary_ipv6 = ?, vnic_id = ?, subnet_id = ? WHERE id = ?')
      .bind(
        '2603:C023:4000:AA03:0:0:0:1,2603:c023:4000:aa03::2',
        '2603:c023:4000:aa03::10,2603:c023:4000:aa03::20',
        primaryVnicId,
        subnetId,
        instId,
      )
      .run();

    const deletedIds: string[] = [];
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      nowMs: () => baseSec * 1000,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);

        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({
            id: primaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'primary',
            privateIp: '10.0.0.10',
            isPrimary: true,
            ipv6Addresses: ['2603:c023:4000:aa03::1', '2603:c023:4000:aa03::2'],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vnics/${secondaryVnicId}`) {
          return Response.json({
            id: secondaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'secondary',
            privateIp: '10.0.0.20',
            isPrimary: false,
            ipv6Addresses: ['2603:c023:4000:aa03::10'],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          const qVnic = url.searchParams.get('vnicId');
          if (qVnic === primaryVnicId) {
            return Response.json([
              { id: 'v6-pri-1', vnicId: primaryVnicId, subnetId, ipAddress: '2603:c023:4000:aa03::1', compartmentId: subComp, lifecycleState: 'AVAILABLE' },
              { id: 'v6-pri-2', vnicId: primaryVnicId, subnetId, ipAddress: '2603:c023:4000:aa03::2', compartmentId: subComp, lifecycleState: 'AVAILABLE' },
            ]);
          }
          return Response.json([
            { id: 'v6-sec-10', vnicId: secondaryVnicId, subnetId, ipAddress: '2603:c023:4000:aa03::10', compartmentId: subComp, lifecycleState: 'AVAILABLE' },
          ]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}`) {
          return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 's', cidrBlock: '10.0.0.0/24', ipv6CidrBlocks: ['2603:c023:4000:aa03::/64'], routeTableId: rtId, securityListIds: [slId], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}`) {
          return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'vcn', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: ['2603:c023:4000:aa00::/56'], defaultRouteTableId: rtId, defaultSecurityListId: slId, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          const isSec = body.vnicId === secondaryVnicId;
          return Response.json({
            id: isSec ? 'v6-sec-11' : 'v6-pri-3',
            vnicId: String(body.vnicId),
            subnetId,
            ipAddress: isSec ? '2603:c023:4000:aa03::11' : '2603:c023:4000:aa03::3',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname.startsWith('/20160918/ipv6/') && method === 'DELETE') {
          deletedIds.push(url.pathname.split('/').pop()!);
          return new Response(null, { status: 204 });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    const box = await CryptoBox.resolve(env, db);

    // 1. 辅助网卡轮换：仅更新 secondary_ipv6（保留另一条 ::20、删 ::10、加 ::11），绝不污染主网卡 ipv6
    await db
      .prepare(
        `INSERT INTO automation_tasks (
          id, kind, account_id, region, instance_id, instance_name, state, spec_json,
          interval_sec, next_run_at, attempts, last_ip, last_message, last_error, locked_until, created_at, updated_at
        ) VALUES ('auto-v6-sec', 'ip_rotate', ?, 'ap-tokyo-1', ?, 'tokyo-v4-vm', 'running', ?, 60, ?, 0, '', '', '', 0, ?, ?)`,
      )
      .bind(
        accountId,
        instId,
        JSON.stringify({ ipVersion: 'ipv6', vnicId: secondaryVnicId, cidrList: ['2603:c023:4000:aa03::/64'] }),
        baseSec,
        baseSec,
        baseSec,
      )
      .run();

    const claimedSec = await claimAutomationTaskForRun(db, 'auto-v6-sec');
    const secDone = await runAutomationTaskOnce(env, box, claimedSec);
    expect(secDone.state).toBe('succeeded');
    expect(deletedIds).toEqual(['v6-sec-10']);

    const afterSec = await db
      .prepare('SELECT ipv6, secondary_ipv6 FROM instances WHERE id = ?')
      .bind(instId)
      .first<{ ipv6: string; secondary_ipv6: string }>();
    expect(afterSec).toEqual({
      ipv6: '2603:C023:4000:AA03:0:0:0:1,2603:c023:4000:aa03::2',
      secondary_ipv6: '2603:c023:4000:aa03::20,2603:c023:4000:aa03::11',
    });

    // 2. 主网卡多 IPv6 轮换：按 128-bit 语义删除旧 ::1（大写全展开形态也精准命中），保留 ::2 并追加 ::3
    await db
      .prepare(
        `INSERT INTO automation_tasks (
          id, kind, account_id, region, instance_id, instance_name, state, spec_json,
          interval_sec, next_run_at, attempts, last_ip, last_message, last_error, locked_until, created_at, updated_at
        ) VALUES ('auto-v6-pri', 'ip_rotate', ?, 'ap-tokyo-1', ?, 'tokyo-v4-vm', 'running', ?, 60, ?, 0, '', '', '', 0, ?, ?)`,
      )
      .bind(
        accountId,
        instId,
        JSON.stringify({ ipVersion: 'ipv6', vnicId: primaryVnicId, cidrList: ['2603:c023:4000:aa03::/64'] }),
        baseSec,
        baseSec,
        baseSec,
      )
      .run();

    const claimedPri = await claimAutomationTaskForRun(db, 'auto-v6-pri');
    const priDone = await runAutomationTaskOnce(env, box, claimedPri);
    expect(priDone.state).toBe('succeeded');
    expect(deletedIds).toEqual(['v6-sec-10', 'v6-pri-1']);

    const afterPri = await db
      .prepare('SELECT ipv6, secondary_ipv6 FROM instances WHERE id = ?')
      .bind(instId)
      .first<{ ipv6: string; secondary_ipv6: string }>();
    expect(afterPri).toEqual({
      ipv6: '2603:c023:4000:aa03::2,2603:c023:4000:aa03::3',
      secondary_ipv6: '2603:c023:4000:aa03::20,2603:c023:4000:aa03::11',
    });
  });

  it('P2-3 & P3-2 & P3-3: enforces network/ensure & DELETE /ipv6 budgets, skips duplicate IGW/RT reads, propagates Cron deadline AbortSignal, and emits IPV6_REMOVED', async () => {
    // P3-3: 权限体检 network.ipv6 说明需提示存量纯 IPv4 首次开通需要 manage vcns / manage subnets
    const ipv6Perm = PERMISSION_CATALOG.find((c) => c.key === 'network.ipv6');
    expect(ipv6Perm?.description).toContain('manage vcns');
    expect(ipv6Perm?.description).toContain('manage subnets');

    // P2-3(a): POST /api/network/ensure 新建公网子网（enableIpv6=true）跳过重复 IGW/RT 探测
    let igwCalls = 0;
    let rtGetCalls = 0;
    let subnetCreated = false;
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = decodeBody(init);
        if (url.pathname === '/20160918/vcns' && method === 'GET') {
          return Response.json([{ id: vcnId, compartmentId: rootComp, displayName: 'vcn-newsub', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: ['2603:c023::/56'], defaultRouteTableId: rtId, defaultSecurityListId: slId, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === '/20160918/internetGateways' && method === 'GET') {
          igwCalls++;
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, displayName: 'igw', isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'GET') {
          rtGetCalls++;
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '0.0.0.0/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/routeTables/${rtId}` && method === 'PUT') {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: body.routeRules, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === '/20160918/subnets' && method === 'POST') {
          subnetCreated = true;
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'cfoci-public-subnet',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: [String(body.ipv6CidrBlock)],
            routeTableId: rtId,
            securityListIds: [slId],
            prohibitPublicIpOnVnic: false,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/securityLists/${slId}` && method === 'GET') {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    const ensureResp = await app.request(
      `/api/network/ensure?accountId=${accountId}&region=ap-tokyo-1&ipv6=true`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(ensureResp.status).toBe(202);
    expect(subnetCreated).toBe(true);
    expect(igwCalls).toBe(1);
    expect(rtGetCalls).toBe(1);

    // P3-2: DELETE /ipv6 缺 nicIndex 且本地 vnic_id='' 时同步清理 ipv6 & secondary_ipv6，并广播 instance.network (IPV6_REMOVED)
    await db
      .prepare('UPDATE instances SET ipv6 = ?, secondary_ipv6 = ?, vnic_id = ? WHERE id = ?')
      .bind('2603:c023::aa,2603:c023::bb', '2603:c023::cc', '', instId)
      .run();

    const broadcastedEvents: Array<Record<string, unknown>> = [];
    const mockEventHub = {
      idFromName: () => 'global',
      get: () => ({
        fetch: async (_u: string, init?: RequestInit) => {
          broadcastedEvents.push(decodeBody(init));
          return new Response('ok');
        },
      }),
    } as unknown as DurableObjectNamespace;
    const envWithHub: Env = { ...env, EVENT_HUB: mockEventHub };

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/20160918/vnicAttachments') {
          // 故意不返回 nicIndex，验证不再误判 matchedPrimary=false
          return Response.json([
            { id: 'va-no-idx', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED' },
          ]);
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          return Response.json([
            { id: 'v6-del-aa', vnicId: primaryVnicId, subnetId, ipAddress: '2603:c023::aa', compartmentId: subComp, lifecycleState: 'AVAILABLE' },
          ]);
        }
        if (url.pathname === '/20160918/ipv6/v6-del-aa' && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    const delResp = await app.request(
      `/api/instances/${instId}/ipv6?address=${encodeURIComponent('2603:c023::aa')}&confirm=true`,
      { method: 'DELETE', headers: authHeaders() },
      envWithHub,
    );
    expect(delResp.status).toBe(200);
    const afterDel = await db
      .prepare('SELECT ipv6, secondary_ipv6 FROM instances WHERE id = ?')
      .bind(instId)
      .first<{ ipv6: string; secondary_ipv6: string }>();
    expect(afterDel).toEqual({ ipv6: '2603:c023::bb', secondary_ipv6: '2603:c023::cc' });
    expect(
      broadcastedEvents.some(
        (ev) =>
          ev.type === 'instance.network' &&
          ev.state === 'IPV6_REMOVED' &&
          ev.instanceId === instId &&
          (ev.data as { address?: string })?.address === '2603:c023::aa',
      ),
    ).toBe(true);

    // P2-3(b): DELETE /ipv6 多网卡预算守卫 canSpend(3) — 25 张网卡不击穿 24 预算且不产生僵尸任务
    let delFetchCount = 0;
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input) => {
        delFetchCount++;
        const url = new URL(String(input));
        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json(
            Array.from({ length: 25 }, (_, i) => ({
              id: `va-${i}`,
              instanceId: instId,
              vnicId: `ocid1.vnic.many_${i}`,
              subnetId,
              availabilityDomain: 'AD-1',
              lifecycleState: 'ATTACHED',
              nicIndex: i,
            })),
          );
        }
        return Response.json([]);
      },
    });
    const overBudgetDel = await app.request(
      `/api/instances/${instId}/ipv6?address=${encodeURIComponent('2603:c023::ff')}&confirm=true`,
      { method: 'DELETE', headers: authHeaders() },
      env,
    );
    expect(overBudgetDel.status).toBe(503);
    // 1 (listVnicAttachments) + 21 (listIpv6s, 留 2 余量后 canSpend(3) 停止) = 22 <= 24
    expect(delFetchCount).toBe(22);

    // P2-3(c): Cron runScheduledTick 向 runAutomationTaskOnce -> assignInstanceIpv6 透传剩余 deadlineMs AbortSignal
    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        `INSERT INTO automation_tasks (
          id, kind, account_id, region, instance_id, instance_name, state, spec_json,
          interval_sec, next_run_at, attempts, last_ip, last_message, last_error, locked_until, created_at, updated_at
        ) VALUES ('auto-v6-abort', 'ip_rotate', ?, 'ap-tokyo-1', ?, 'tokyo-v4-vm', 'running', ?, 60, ?, 0, '', '', '', 0, ?, ?)`,
      )
      .bind(
        accountId,
        instId,
        JSON.stringify({ ipVersion: 'ipv6', vnicId: primaryVnicId, cidrList: ['2603:c023::/64'] }),
        nowSec - 5,
        nowSec - 10,
        nowSec - 10,
      )
      .run();

    let enteredSlowFetch = false;
    let sawAbortSignal = false;
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/20160918/ipv6') {
          return Response.json([]);
        }
        enteredSlowFetch = true;
        // 模拟极慢 OCI 响应，等待 Cron 截止信号触发取消
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          if (sig?.aborted) {
            sawAbortSignal = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          sig?.addEventListener(
            'abort',
            () => {
              sawAbortSignal = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    const t0 = Date.now();
    // 400ms 远小于单步 8000ms 超时，确保由 Cron deadline AbortSignal 提前中止且避免慢机签名抖动
    const tickSummary = await runScheduledTick(env, { deadlineMs: 400 });
    const elapsedMs = Date.now() - t0;
    expect(tickSummary.automationsProcessed).toBe(1);
    if (enteredSlowFetch) {
      expect(sawAbortSignal).toBe(true);
    }
    expect(elapsedMs).toBeLessThan(3_000);
    const abortedRow = await db
      .prepare('SELECT state, locked_until, last_error FROM automation_tasks WHERE id = ?')
      .bind('auto-v6-abort')
      .first<{ state: string; locked_until: number; last_error: string }>();
    expect(abortedRow?.state).toBe('running');
    expect(abortedRow?.locked_until).toBe(0);
    expect(abortedRow?.last_error).toMatch(/aborted|超时|截止/i);
  });

  it('Wave A P0-3: fetchInstanceDetail falls back to vnic.ipv6Addresses + D1 ipv6 on listIpv6s 429/timeout without silent empty wipe, and syncs live IPv6 to D1 on success', async () => {
    const box = await CryptoBox.fromSecret(env.ENCRYPTION_SECRET!);
    await db
      .prepare('UPDATE instances SET ipv6 = ?, secondary_ipv6 = ?, vnic_id = ?, subnet_id = ? WHERE id = ?')
      .bind('2001:db8:4000:aa01::9', '2001:db8:4000:bb01::8', primaryVnicId, subnetId, instId)
      .run();

    const instRow = (await getInstanceRow(db, instId))!;
    const accRow = (await getAccountRow(db, accountId))!;

    // 1. listIpv6s 返回 429 TooManyRequests：必须回退 vnic.ipv6Addresses + D1 落库值，标记 ipv6Degraded 且绝不清空 D1
    const throttledClient = new OciClient(
      {
        tenancyOcid: rootComp,
        userOcid: 'ocid1.user.oc1..jp_user',
        fingerprint: rsa.fingerprint,
        region: 'ap-tokyo-1',
        privateKeyPem: rsa.pem,
      },
      {
        maxRetries: 0,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.pathname === `/20160918/instances/${instId}` && method === 'GET') {
            return Response.json({
              id: instId,
              compartmentId: subComp,
              displayName: 'tokyo-v4-vm',
              availabilityDomain: 'AD-1',
              shape: 'VM.Standard.A1.Flex',
              lifecycleState: 'RUNNING',
              region: 'ap-tokyo-1',
            });
          }
          if (url.pathname === '/20160918/vnicAttachments') {
            return Response.json([
              { id: 'va-pri', instanceId: instId, vnicId: primaryVnicId, subnetId, lifecycleState: 'ATTACHED', nicIndex: 0 },
              { id: 'va-sec', instanceId: instId, vnicId: secondaryVnicId, subnetId, lifecycleState: 'ATTACHED', nicIndex: 1 },
            ]);
          }
          if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
            return Response.json({
              id: primaryVnicId,
              compartmentId: subComp,
              subnetId,
              displayName: 'primary',
              privateIp: '10.0.0.10',
              publicIp: '198.51.100.10',
              isPrimary: true,
              lifecycleState: 'AVAILABLE',
              ipv6Addresses: ['2001:db8:4000:aa01::1'],
            });
          }
          if (url.pathname === `/20160918/vnics/${secondaryVnicId}`) {
            return Response.json({
              id: secondaryVnicId,
              compartmentId: subComp,
              subnetId,
              displayName: 'secondary',
              privateIp: '10.0.0.11',
              isPrimary: false,
              lifecycleState: 'AVAILABLE',
              ipv6Addresses: [],
            });
          }
          if (url.pathname === '/20160918/ipv6') {
            return Response.json(
              { code: 'TooManyRequests', message: 'Rate limit exceeded' },
              { status: 429 },
            );
          }
          if (url.pathname === '/20160918/privateIps') return Response.json([]);
          if (url.pathname === `/20160918/subnets/${subnetId}`) {
            return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 'pub-sub', cidrBlock: '10.0.0.0/24', lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/vcns/${vcnId}`) {
            return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'pub-vcn', cidrBlock: '10.0.0.0/16', lifecycleState: 'AVAILABLE' });
          }
          return Response.json([]);
        },
      },
    );

    const degradedDetail = await fetchInstanceDetail(env, box, instRow, accRow, throttledClient);
    expect(degradedDetail.ipv6Degraded).toBe(true);
    expect(String(degradedDetail.ipv6FetchError ?? '')).toContain('TooManyRequests');
    const degradedVnics = degradedDetail.vnics as Array<{
      vnicId: string;
      ipv6: string[];
      ipv6Degraded?: boolean;
      ipv6FetchError?: string;
    }>;
    const priVnic = degradedVnics.find((v) => v.vnicId === primaryVnicId)!;
    const secVnic = degradedVnics.find((v) => v.vnicId === secondaryVnicId)!;
    expect(priVnic.ipv6Degraded).toBe(true);
    expect(priVnic.ipv6).toEqual(['2001:db8:4000:aa01::1', '2001:db8:4000:aa01::9']);
    expect(secVnic.ipv6Degraded).toBe(true);
    expect(secVnic.ipv6).toEqual(['2001:db8:4000:bb01::8']);
    expect((degradedDetail.warnings as string[]).some((w) => w.includes('回退'))).toBe(true);

    // D1 不得在降级态被覆写清空
    const rowAfterDegraded = await getInstanceRow(db, instId);
    expect(rowAfterDegraded?.ipv6).toBe('2001:db8:4000:aa01::9');
    expect(rowAfterDegraded?.secondary_ipv6).toBe('2001:db8:4000:bb01::8');

    // 2. listIpv6s 恢复正常：直接返回实查列表并自动回写 D1 instances.ipv6
    const healthyClient = new OciClient(
      {
        tenancyOcid: rootComp,
        userOcid: 'ocid1.user.oc1..jp_user',
        fingerprint: rsa.fingerprint,
        region: 'ap-tokyo-1',
        privateKeyPem: rsa.pem,
      },
      {
        maxRetries: 0,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          const method = (init?.method ?? 'GET').toUpperCase();
          if (url.pathname === `/20160918/instances/${instId}` && method === 'GET') {
            return Response.json({
              id: instId,
              compartmentId: subComp,
              displayName: 'tokyo-v4-vm',
              availabilityDomain: 'AD-1',
              shape: 'VM.Standard.A1.Flex',
              lifecycleState: 'RUNNING',
              region: 'ap-tokyo-1',
            });
          }
          if (url.pathname === '/20160918/vnicAttachments') {
            return Response.json([
              { id: 'va-pri', instanceId: instId, vnicId: primaryVnicId, subnetId, lifecycleState: 'ATTACHED', nicIndex: 0 },
            ]);
          }
          if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
            return Response.json({
              id: primaryVnicId,
              compartmentId: subComp,
              subnetId,
              displayName: 'primary',
              privateIp: '10.0.0.10',
              publicIp: '198.51.100.10',
              isPrimary: true,
              lifecycleState: 'AVAILABLE',
              ipv6Addresses: ['2001:db8:4000:aa01::77'],
            });
          }
          if (url.pathname === '/20160918/ipv6') {
            return Response.json([
              { id: 'v6-live-77', vnicId: primaryVnicId, subnetId, ipAddress: '2001:db8:4000:aa01::77', compartmentId: subComp, lifecycleState: 'AVAILABLE' },
            ]);
          }
          if (url.pathname === '/20160918/privateIps') return Response.json([]);
          if (url.pathname === `/20160918/subnets/${subnetId}`) {
            return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 'pub-sub', cidrBlock: '10.0.0.0/24', lifecycleState: 'AVAILABLE' });
          }
          if (url.pathname === `/20160918/vcns/${vcnId}`) {
            return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'pub-vcn', cidrBlock: '10.0.0.0/16', lifecycleState: 'AVAILABLE' });
          }
          return Response.json([]);
        },
      },
    );
    const liveDetail = await fetchInstanceDetail(env, box, instRow, accRow, healthyClient);
    expect(liveDetail.ipv6Degraded).toBeUndefined();
    const rowAfterLive = await getInstanceRow(db, instId);
    expect(rowAfterLive?.ipv6).toBe('2001:db8:4000:aa01::77');
  });

  it('Wave A P1-1 & P1-3 & P2-1: extends VCN(6)/Subnet(5) polling windows, tracks opc-work-request-id, tolerates whitespace-only bodies, populates jobs.steps, and targets single-account cache invalidation', async () => {
    // 1. 插入第二个真实账号的缓存快照，验证单账号定向失效绝不影响无关账号
    const otherAccResp = await app.request(
      '/api/accounts',
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          alias: 'US-SJC-Keep',
          code: 'SJC',
          tenancyOcid: 'ocid1.tenancy.oc1..us_sjc_keep',
          userOcid: 'ocid1.user.oc1..us_sjc_user',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'us-sanjose-1',
          skipCheck: true,
        }),
      },
      env,
    );
    expect(otherAccResp.status).toBe(201);
    const otherAccId = ((await otherAccResp.json()) as { account: { id: string } }).account.id;
    await saveWorkspaceSnapshot(db, {
      account_id: otherAccId,
      payload_json: JSON.stringify({ v: 1, dirty: false }),
      synced_at: 1000,
      quota_synced_at: 1000,
      last_attempt_at: 1000,
      cooldown_until: 9999999999,
      sync_warning: '',
      sync_state: 'cached',
    });
    await saveWorkspaceSnapshot(db, {
      account_id: accountId,
      payload_json: JSON.stringify({ v: 1, dirty: false }),
      synced_at: 1000,
      quota_synced_at: 1000,
      last_attempt_at: 1000,
      cooldown_until: 9999999999,
      sync_warning: '',
      sync_state: 'cached',
    });

    // 2. VCN 第 6 次轮询才生效，子网第 5 次轮询才生效，且 addIpv6Cidr 返回纯空白体 "\r\n  " + opc-work-request-id
    let vcnGetCount = 0;
    let subnetGetCount = 0;
    let vcnAdded = false;
    let subnetAdded = false;

    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'pri', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          subnetGetCount++;
          // 初次读为 1；addSubnetIpv6Cidr 后第 5 次轮询（总第 6 次）才返回 ipv6CidrBlocks
          const ready = subnetAdded && subnetGetCount >= 6;
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'slow-sub',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: ready ? ['2001:db8:4000:aa00::/64'] : [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          vcnGetCount++;
          // 初次读为 1；addVcnIpv6Cidr 后第 6 次轮询（总第 7 次）才返回 ipv6CidrBlocks
          const ready = vcnAdded && vcnGetCount >= 7;
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'slow-vcn',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: ready ? ['2001:db8:4000:aa00::/56'] : [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          vcnAdded = true;
          return new Response('   \r\n  ', {
            status: 202,
            headers: { 'opc-work-request-id': 'wr-vcn-jp-001' },
          });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
          subnetAdded = true;
          return new Response('\n\t ', {
            status: 202,
            headers: { 'opc-work-request-id': 'wr-sub-jp-002' },
          });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, displayName: 'igw', isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          return Response.json({
            id: 'v6-slow-ok',
            vnicId: primaryVnicId,
            subnetId,
            ipAddress: '2001:db8:4000:aa00::88',
            compartmentId: subComp,
            lifecycleState: 'AVAILABLE',
          });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });

    const resp = await app.request(
      `/api/instances/${instId}/vnics/${primaryVnicId}/ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(resp.status).toBe(202);
    const body = (await resp.json()) as {
      job: {
        status: string;
        steps: Array<{ at: string; text: string }>;
        result: {
          address: string;
          vcnWorkRequestId?: string;
          subnetWorkRequestId?: string;
          subrequestsUsed: number;
        };
      };
    };
    expect(body.job.status).toBe('succeeded');
    expect(body.job.result.address).toBe('2001:db8:4000:aa00::88');
    expect(body.job.result.vcnWorkRequestId).toBe('wr-vcn-jp-001');
    expect(body.job.result.subnetWorkRequestId).toBe('wr-sub-jp-002');
    expect(body.job.result.subrequestsUsed).toBeLessThanOrEqual(IPV6_ASSIGN_SUBREQUEST_BUDGET);
    expect(body.job.steps.length).toBeGreaterThanOrEqual(3);
    expect(body.job.steps.some((s) => s.text.includes('wr-vcn-jp-001'))).toBe(true);
    expect(body.job.steps.some((s) => s.text.includes('wr-sub-jp-002'))).toBe(true);

    // 验证仅目标账号快照被置脏，无关账号快照完好保留
    const targetSnap = await getWorkspaceSnapshot(db, accountId);
    const otherSnap = await getWorkspaceSnapshot(db, otherAccId);
    expect(targetSnap?.cooldown_until).toBe(0);
    expect(JSON.parse(targetSnap!.payload_json).dirty).toBe(true);
    expect(otherSnap?.cooldown_until).toBe(9999999999);
    expect(JSON.parse(otherSnap!.payload_json).dirty).toBe(false);
  });

  it('Wave A P1-2: wires ensureExistingSubnetIpv6Ready into attachVnic, launch, and hunt on pure-IPv4 existing subnets, plus single-prefix 400 fallback', async () => {
    const box = await CryptoBox.fromSecret(env.ENCRYPTION_SECRET!);

    // A. 单前缀 400 双向兼容：首次省略 ipv6SubnetCidr 遇 400 后自动补传 ipv6SubnetCidr 成功；
    //    以及显式传入 ipv6SubnetCidr 遇 400 后自动省略重试成功
    const createPayloads: Array<Record<string, unknown>> = [];
    let attemptCount = 0;
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const reqBody = decodeBody(init);
        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({ id: primaryVnicId, compartmentId: subComp, subnetId, displayName: 'pri', privateIp: '10.0.0.10', isPrimary: true, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/subnets/${subnetId}`) {
          return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 'single-sub', cidrBlock: '10.0.0.0/24', ipv6CidrBlock: '2001:db8:5000:1::/64', routeTableId: rtId, securityListIds: [slId], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}`) {
          return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'vcn', cidrBlock: '10.0.0.0/16', ipv6CidrBlocks: ['2001:db8:5000::/56'], defaultRouteTableId: rtId, defaultSecurityListId: slId, lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'POST') {
          attemptCount++;
          createPayloads.push(reqBody);
          if (attemptCount === 1) {
            return Response.json({ code: 'InvalidParameter', message: 'ipv6SubnetCidr is required' }, { status: 400 });
          }
          return Response.json({ id: 'v6-fb-1', vnicId: primaryVnicId, subnetId, ipAddress: '2001:db8:5000:1::42', compartmentId: subComp, lifecycleState: 'AVAILABLE' });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });
    const fbResp = await app.request(
      `/api/instances/${instId}/vnics/${primaryVnicId}/ipv6`,
      { method: 'POST', headers: authHeaders() },
      env,
    );
    expect(fbResp.status).toBe(202);
    expect(createPayloads).toEqual([
      { vnicId: primaryVnicId },
      { vnicId: primaryVnicId, ipv6SubnetCidr: '2001:db8:5000:1::/64' },
    ]);

    // B. 3 处次级入口验证（复用纯 IPv4 已有子网）
    const makePureV4ExistingSubnetMock = (opts: { failAttach?: boolean } = {}) => {
      let vcnReady = false;
      let subReady = false;
      let vcnAddCalls = 0;
      let subAddCalls = 0;
      let attachCalls = 0;
      let launchCalls = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const reqBody = decodeBody(init);
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'existing-v4-sub',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: subReady ? ['2001:db8:6000:1::/64'] : [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'existing-v4-vcn',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: vcnReady ? ['2001:db8:6000::/56'] : [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          vcnAddCalls++;
          vcnReady = true;
          return new Response(null, { status: 202, headers: { 'opc-work-request-id': 'wr-vcn-entry' } });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}/actions/addIpv6Cidr` && method === 'POST') {
          subAddCalls++;
          subReady = true;
          return new Response(null, { status: 202, headers: { 'opc-work-request-id': 'wr-sub-entry' } });
        }
        if (url.pathname === '/20160918/internetGateways') {
          return Response.json([{ id: igwId, compartmentId: rootComp, vcnId, isEnabled: true, lifecycleState: 'AVAILABLE' }]);
        }
        if (url.pathname === `/20160918/routeTables/${rtId}`) {
          return Response.json({ id: rtId, compartmentId: rootComp, vcnId, routeRules: [{ destination: '::/0', networkEntityId: igwId }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/securityLists/${slId}`) {
          return Response.json({ id: slId, compartmentId: rootComp, vcnId, ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '::/0' }], lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === '/20160918/vnicAttachments' && method === 'POST') {
          attachCalls++;
          if (opts.failAttach) {
            return Response.json({ code: 'LimitExceeded', message: 'Max VNICs reached' }, { status: 400 });
          }
          expect(subReady).toBe(true);
          expect((reqBody.createVnicDetails as { assignIpv6Ip?: boolean })?.assignIpv6Ip).toBe(true);
          return Response.json({
            id: 'att-sec-new',
            instanceId: instId,
            vnicId: secondaryVnicId,
            subnetId,
            lifecycleState: 'ATTACHED',
          });
        }
        if (url.pathname === `/20160918/vnics/${secondaryVnicId}` && method === 'GET') {
          return Response.json({
            id: secondaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'sec-vnic',
            privateIp: '10.0.0.22',
            isPrimary: false,
            lifecycleState: 'AVAILABLE',
            ipv6Addresses: ['2001:db8:6000:1::22'],
          });
        }
        if (url.pathname === '/20160918/availabilityDomains' && method === 'GET') {
          return Response.json([{ id: 'ad-1', name: 'JP:AP-TOKYO-1-AD-1', compartmentId: subComp }]);
        }
        if (url.pathname === '/20160918/instances' && method === 'POST') {
          launchCalls++;
          expect(subReady).toBe(true);
          expect((reqBody.createVnicDetails as { assignIpv6Ip?: boolean })?.assignIpv6Ip).toBe(true);
          return Response.json({
            id: `ocid1.instance.oc1.ap-tokyo-1.launched_${launchCalls}`,
            compartmentId: subComp,
            displayName: String(reqBody.displayName || 'launched'),
            availabilityDomain: 'JP:AP-TOKYO-1-AD-1',
            shape: String(reqBody.shape || 'VM.Standard.E2.1.Micro'),
            lifecycleState: 'PROVISIONING',
            region: 'ap-tokyo-1',
          });
        }
        return Response.json({ code: 'NotFound', message: `${method} ${url.pathname}` }, { status: 404 });
      };
      return {
        fetchImpl,
        counts: () => ({ vcnAddCalls, subAddCalls, attachCalls, launchCalls }),
      };
    };

    // 入口 1：POST /api/instances/:id/vnics（附加辅助网卡勾选 assignIpv6）
    const mockAttach = makePureV4ExistingSubnetMock();
    setOpsRuntimeOverrides({ ipv6PollDelayMs: 0, fetchImpl: mockAttach.fetchImpl });
    const attachResp = await app.request(
      `/api/instances/${instId}/vnics`,
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ subnetId, displayName: 'sec-v6', assignPublicIp: true, assignIpv6: true }),
      },
      env,
    );
    expect(attachResp.status).toBe(202);
    expect(mockAttach.counts()).toEqual({ vcnAddCalls: 1, subAddCalls: 1, attachCalls: 1, launchCalls: 0 });
    const instAfterAttach = await getInstanceRow(db, instId);
    expect(instAfterAttach?.secondary_ipv6).toContain('2001:db8:6000:1::22');

    // 入口 1 失败兜底：attachVnic 报错不得残留 running 僵尸任务
    const mockAttachFail = makePureV4ExistingSubnetMock({ failAttach: true });
    setOpsRuntimeOverrides({ ipv6PollDelayMs: 0, fetchImpl: mockAttachFail.fetchImpl });
    const attachFailResp = await app.request(
      `/api/instances/${instId}/vnics`,
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ subnetId, displayName: 'sec-fail', assignPublicIp: false, assignIpv6: true }),
      },
      env,
    );
    expect(attachFailResp.status).toBeGreaterThanOrEqual(400);
    const zombieJobs = await db
      .prepare("SELECT id FROM jobs WHERE kind = 'instance.attach_vnic' AND status = 'running'")
      .all<{ id: string }>();
    expect(zombieJobs.results).toHaveLength(0);

    // 入口 2：POST /api/launch（选已有纯 IPv4 子网 + enableIpv6: true）
    const mockLaunch = makePureV4ExistingSubnetMock();
    setOpsRuntimeOverrides({ ipv6PollDelayMs: 0, fetchImpl: mockLaunch.fetchImpl });
    const launchResp = await app.request(
      '/api/launch',
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          accountId,
          region: 'ap-tokyo-1',
          availabilityDomain: 'JP:AP-TOKYO-1-AD-1',
          displayName: 'launch-v6-vm',
          shape: 'VM.Standard.E2.1.Micro',
          imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
          subnetId,
          assignPublicIp: true,
          enableIpv6: true,
          allowPaid: true,
        }),
      },
      env,
    );
    expect(launchResp.status).toBe(202);
    expect(mockLaunch.counts()).toEqual({ vcnAddCalls: 1, subAddCalls: 1, attachCalls: 0, launchCalls: 1 });

    // 入口 3：huntsvc（选已有纯 IPv4 子网 + enableIpv6: true，且标记已就绪防后续重复探测）
    const mockHunt = makePureV4ExistingSubnetMock();
    setOpsRuntimeOverrides({ ipv6PollDelayMs: 0, fetchImpl: mockHunt.fetchImpl });
    const huntRow = await createHuntTaskRow(db, {
      accountId,
      region: 'ap-tokyo-1',
      name: 'hunt-v6-existing-sub',
      spec: {
        displayName: 'hunt-v6-vm',
        shape: 'VM.Standard.E2.1.Micro',
        ocpus: 1,
        memoryInGbs: 1,
        imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
        subnetId,
        assignPublicIp: true,
        enableIpv6: true,
      },
      ads: ['JP:AP-TOKYO-1-AD-1'],
      intervalSeconds: 60,
      precheckCapacity: false,
      maxAttempts: 5,
    });
    const hunted = await runHuntTaskOnce(env, box, huntRow);
    expect(hunted.state).toBe('succeeded');
    expect(mockHunt.counts()).toEqual({ vcnAddCalls: 1, subAddCalls: 1, attachCalls: 0, launchCalls: 1 });
    expect(JSON.parse(hunted.spec).ipv6PreparedSubnetId).toBe(subnetId);
  });

  it('T1-P1-1: huntsvc classifies Ipv6ProvisionError (429 backoff >=120s, 401/422 terminal, 409 pending retryable non-LaunchUncertain)', async () => {
    const box = await CryptoBox.fromSecret(env.ENCRYPTION_SECRET!);

    // 1) OCI 429 TooManyRequests -> last_class = 'Throttled', next_at >= last_try_at + 120s
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'pub-v4',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-v4',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          return Response.json(
            { code: 'TooManyRequests', message: 'Rate limit exceeded' },
            { status: 429 },
          );
        }
        return Response.json({ code: 'NotFound', message: `${method} ${url.pathname}` }, { status: 404 });
      },
    });
    const hunt429 = await createHuntTaskRow(db, {
      accountId,
      region: 'ap-tokyo-1',
      name: 'hunt-v6-429',
      spec: {
        displayName: 'hunt-429-vm',
        shape: 'VM.Standard.E2.1.Micro',
        ocpus: 1,
        memoryInGbs: 1,
        imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
        subnetId,
        assignPublicIp: true,
        enableIpv6: true,
      },
      ads: ['JP:AP-TOKYO-1-AD-1'],
      intervalSeconds: 60,
      precheckCapacity: false,
      maxAttempts: 0,
    });
    const res429 = await runHuntTaskOnce(env, box, hunt429);
    expect(res429.state).toBe('running');
    expect(res429.last_class).toBe('Throttled');
    expect(res429.next_at - res429.last_try_at).toBeGreaterThanOrEqual(120);
    expect(res429.locked_until).toBe(0);

    // 2) OCI 401 NotAuthenticated -> 终态 AuthFailed 停止，即使 maxAttempts = 0 也不无限重试
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async () =>
        Response.json({ code: 'NotAuthenticated', message: 'Invalid signature' }, { status: 401 }),
    });
    const hunt401 = await createHuntTaskRow(db, {
      accountId,
      region: 'ap-tokyo-1',
      name: 'hunt-v6-401',
      spec: {
        displayName: 'hunt-401-vm',
        shape: 'VM.Standard.E2.1.Micro',
        ocpus: 1,
        memoryInGbs: 1,
        imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
        subnetId,
        assignPublicIp: true,
        enableIpv6: true,
      },
      ads: ['JP:AP-TOKYO-1-AD-1'],
      intervalSeconds: 60,
      precheckCapacity: false,
      maxAttempts: 0,
    });
    const res401 = await runHuntTaskOnce(env, box, hunt401);
    expect(res401.state).toBe('failed');
    expect(res401.last_class).toBe('AuthFailed');
    expect(res401.next_at).toBe(0);
    expect(res401.locked_until).toBe(0);

    // 3) 422 ipv6_cidr_exhausted -> 终态 BadRequest 停止，不无限循环消耗 Cron 预算
    const fullSiblings = Array.from({ length: 256 }, (_, idx) => ({
      id: `ocid1.subnet.used_${idx}`,
      compartmentId: rootComp,
      vcnId,
      displayName: `sub-${idx}`,
      cidrBlock: `10.1.${idx}.0/24`,
      ipv6CidrBlocks: [`2001:db8:4000:${(0xaa00 + idx).toString(16)}::/64`],
      lifecycleState: 'AVAILABLE',
    }));
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'pub-v4',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-full',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: ['2001:db8:4000:aa00::/56'],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === '/20160918/subnets' && method === 'GET') {
          return Response.json(fullSiblings);
        }
        return Response.json({ code: 'NotFound', message: `${method} ${url.pathname}` }, { status: 404 });
      },
    });
    const hunt422 = await createHuntTaskRow(db, {
      accountId,
      region: 'ap-tokyo-1',
      name: 'hunt-v6-422-exhausted',
      spec: {
        displayName: 'hunt-422-vm',
        shape: 'VM.Standard.E2.1.Micro',
        ocpus: 1,
        memoryInGbs: 1,
        imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
        subnetId,
        assignPublicIp: true,
        enableIpv6: true,
      },
      ads: ['JP:AP-TOKYO-1-AD-1'],
      intervalSeconds: 60,
      precheckCapacity: false,
      maxAttempts: 0,
    });
    const res422 = await runHuntTaskOnce(env, box, hunt422);
    expect(res422.state).toBe('failed');
    expect(res422.last_class).toBe('BadRequest');
    expect(res422.next_at).toBe(0);

    // 4) 409 ipv6_vcn_cidr_pending（即使历史 last_class 为 LaunchUncertain）-> 保持可重试且不触发 LaunchUncertain
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'pub-v4',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-pending',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          return new Response(null, { status: 204, headers: { 'opc-work-request-id': 'wr-hunt-pending-1' } });
        }
        return Response.json({ code: 'NotFound', message: `${method} ${url.pathname}` }, { status: 404 });
      },
    });
    const huntPending = await createHuntTaskRow(db, {
      accountId,
      region: 'ap-tokyo-1',
      name: 'hunt-v6-pending',
      spec: {
        displayName: 'hunt-pending-vm',
        shape: 'VM.Standard.E2.1.Micro',
        ocpus: 1,
        memoryInGbs: 1,
        imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
        subnetId,
        assignPublicIp: true,
        enableIpv6: true,
      },
      ads: ['JP:AP-TOKYO-1-AD-1'],
      intervalSeconds: 60,
      precheckCapacity: false,
      maxAttempts: 5,
    });
    // 人为将历史 last_class 置为 LaunchUncertain，验证 Ipv6ProvisionError 绝不会沿袭/触发 LaunchUncertain
    await db
      .prepare("UPDATE hunt_tasks SET last_class = 'LaunchUncertain', last_ad = 'JP:AP-TOKYO-1-AD-1' WHERE id = ?")
      .bind(huntPending.id)
      .run();
    const pendingFresh = (await db.prepare('SELECT * FROM hunt_tasks WHERE id = ?').bind(huntPending.id).first()) as typeof huntPending;
    const resPending = await runHuntTaskOnce(env, box, pendingFresh);
    expect(resPending.state).toBe('running');
    expect(resPending.last_class).toBe('Transient');
    expect(resPending.last_class).not.toBe('LaunchUncertain');
    expect(resPending.next_at).toBeGreaterThan(resPending.last_try_at);
    expect(resPending.locked_until).toBe(0);
  });

  it('T1-P1-2: hunt-v6-abort — Cron runScheduledTick forwards CRON_DEADLINE_MS AbortSignal to runClaimedHunt and aborts IPv6 polling promptly', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const huntRow = await createHuntTaskRow(db, {
      accountId,
      region: 'ap-tokyo-1',
      name: 'hunt-v6-abort',
      spec: {
        displayName: 'hunt-abort-vm',
        shape: 'VM.Standard.E2.1.Micro',
        ocpus: 1,
        memoryInGbs: 1,
        imageId: 'ocid1.image.oc1.ap-tokyo-1.ubuntu24',
        subnetId,
        assignPublicIp: true,
        enableIpv6: true,
      },
      ads: ['JP:AP-TOKYO-1-AD-1'],
      intervalSeconds: 60,
      precheckCapacity: false,
      maxAttempts: 5,
    });
    await db
      .prepare('UPDATE hunt_tasks SET next_at = ? WHERE id = ?')
      .bind(nowSec - 5, huntRow.id)
      .run();

    let vcnPolls = 0;
    setOpsRuntimeOverrides({
      // 6 次轮询若无 AbortSignal 需 (1+2+2+3+3+4)*500ms = 7500ms；350ms 截止信号必须立即截断
      ipv6PollDelayMs: 500,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/20160918/subnets/${subnetId}` && method === 'GET') {
          return Response.json({
            id: subnetId,
            compartmentId: rootComp,
            vcnId,
            displayName: 'pub-v4',
            cidrBlock: '10.0.0.0/24',
            ipv6CidrBlocks: [],
            routeTableId: rtId,
            securityListIds: [slId],
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}` && method === 'GET') {
          vcnPolls++;
          return Response.json({
            id: vcnId,
            compartmentId: rootComp,
            displayName: 'vcn-slow-poll',
            cidrBlock: '10.0.0.0/16',
            ipv6CidrBlocks: [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: 'AVAILABLE',
          });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}/actions/addIpv6Cidr` && method === 'POST') {
          return new Response(null, { status: 204, headers: { 'opc-work-request-id': 'wr-hunt-abort-1' } });
        }
        return Response.json({ code: 'NotFound', message: `${method} ${url.pathname}` }, { status: 404 });
      },
    });

    const t0 = Date.now();
    const tickSummary = await runScheduledTick(env, { deadlineMs: 350, maxHuntsPerTick: 1, maxAutosPerTick: 0 });
    const elapsedMs = Date.now() - t0;

    expect(tickSummary.huntsProcessed).toBe(1);
    expect(elapsedMs).toBeLessThan(2_500);
    expect(vcnPolls).toBeLessThanOrEqual(2);

    const afterAbort = await db
      .prepare('SELECT state, locked_until, last_class, last_error FROM hunt_tasks WHERE id = ?')
      .bind(huntRow.id)
      .first<{ state: string; locked_until: number; last_class: string; last_error: string }>();
    expect(afterAbort?.state).toBe('running');
    expect(afterAbort?.locked_until).toBe(0);
    expect(afterAbort?.last_class).not.toBe('LaunchUncertain');
    expect(afterAbort?.last_error).toMatch(/aborted|超时|截止|取消/i);
  });

  it('T1-P2-1 / T1-P2-2 / T1-P3-1: DELETE /ipv6 surfaces 429/403 instead of 404; fetchInstanceDetail runs maxRetries=0 on 429; GET /network exposes top-level ipv6Degraded', async () => {
    await db
      .prepare('UPDATE instances SET ipv6 = ?, vnic_id = ?, subnet_id = ? WHERE id = ?')
      .bind('2001:db8:4000:aa09::9', primaryVnicId, subnetId, instId)
      .run();

    // T1-P2-1(a): DELETE /ipv6 遇 listIpv6s 429 必须透传 429，不得误报 404
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([
            { id: 'va-1', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          return Response.json({ code: 'TooManyRequests', message: 'Throttled on ipv6 list' }, { status: 429 });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });
    const del429 = await app.request(
      `/api/instances/${instId}/ipv6?address=${encodeURIComponent('2001:db8:4000:aa09::9')}&confirm=true`,
      { method: 'DELETE', headers: authHeaders() },
      env,
    );
    expect(del429.status).toBe(429);

    // T1-P2-1(b): DELETE /ipv6 遇 listIpv6s 403 必须透传 403，不得误报 404
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([
            { id: 'va-1', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          return Response.json({ code: 'NotAuthorizedOrNotFound', message: 'Missing IPV6_READ' }, { status: 403 });
        }
        return Response.json({ code: 'NotFound', message: url.pathname }, { status: 404 });
      },
    });
    const del403 = await app.request(
      `/api/instances/${instId}/ipv6?address=${encodeURIComponent('2001:db8:4000:aa09::9')}&confirm=true`,
      { method: 'DELETE', headers: authHeaders() },
      env,
    );
    expect(del403.status).toBe(403);

    // T1-P2-2 + T1-P3-1: GET /api/instances/:id/network（真实路由无 clientOverride）遇 listIpv6s 429 零重试放大，即时降级并在顶层透传 ipv6Degraded/ipv6FetchError
    let listIpv6sCalls = 0;
    setOpsRuntimeOverrides({
      ipv6PollDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/20160918/instances/${instId}` && method === 'GET') {
          return Response.json({
            id: instId,
            compartmentId: subComp,
            displayName: 'tokyo-v4-vm',
            availabilityDomain: 'AD-1',
            shape: 'VM.Standard.A1.Flex',
            lifecycleState: 'RUNNING',
            region: 'ap-tokyo-1',
          });
        }
        if (url.pathname === '/20160918/vnicAttachments') {
          return Response.json([
            { id: 'va-1', instanceId: instId, vnicId: primaryVnicId, subnetId, availabilityDomain: 'AD-1', lifecycleState: 'ATTACHED', nicIndex: 0 },
          ]);
        }
        if (url.pathname === `/20160918/vnics/${primaryVnicId}`) {
          return Response.json({
            id: primaryVnicId,
            compartmentId: subComp,
            subnetId,
            displayName: 'pri',
            privateIp: '10.0.0.10',
            publicIp: '198.51.100.10',
            isPrimary: true,
            lifecycleState: 'AVAILABLE',
            ipv6Addresses: ['2001:db8:4000:aa09::9'],
          });
        }
        if (url.pathname === '/20160918/ipv6' && method === 'GET') {
          listIpv6sCalls++;
          return Response.json({ code: 'TooManyRequests', message: 'Throttled' }, { status: 429 });
        }
        if (url.pathname === '/20160918/privateIps' || url.pathname === '/20160918/bootVolumeAttachments' || url.pathname === '/20160918/volumeAttachments') {
          return Response.json([]);
        }
        if (url.pathname === `/20160918/subnets/${subnetId}`) {
          return Response.json({ id: subnetId, compartmentId: rootComp, vcnId, displayName: 'pub-sub', cidrBlock: '10.0.0.0/24', lifecycleState: 'AVAILABLE' });
        }
        if (url.pathname === `/20160918/vcns/${vcnId}`) {
          return Response.json({ id: vcnId, compartmentId: rootComp, displayName: 'vcn-jp', cidrBlock: '10.0.0.0/16', lifecycleState: 'AVAILABLE' });
        }
        return Response.json([], { status: 200 });
      },
    });
    const t0 = Date.now();
    const netResp = await app.request(
      `/api/instances/${instId}/network`,
      { method: 'GET', headers: authHeaders() },
      env,
    );
    const elapsedMs = Date.now() - t0;
    expect(netResp.status).toBe(200);
    // 严格 1 次 listIpv6s 调用（maxRetries: 0），零 3x 退避放大
    expect(listIpv6sCalls).toBe(1);
    expect(elapsedMs).toBeLessThan(2_000);
    const netBody = (await netResp.json()) as {
      ipv6Degraded?: boolean;
      ipv6FetchError?: string;
      vnics: Array<{ ipv6?: string[]; ipv6Degraded?: boolean }>;
    };
    expect(netBody.ipv6Degraded).toBe(true);
    expect(netBody.ipv6FetchError).toMatch(/429|TooManyRequests/i);
    expect(netBody.vnics[0]?.ipv6Degraded).toBe(true);
    expect(netBody.vnics[0]?.ipv6).toContain('2001:db8:4000:aa09::9');
  });
});
