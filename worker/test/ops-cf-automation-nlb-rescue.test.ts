import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { CryptoBox } from '../src/crypto';
import { runScheduledTick } from '../src/cron/scheduler';
import { ensureSchema } from '../src/db';
import { computeOciKeyFingerprint } from '../src/oci';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import { advanceRescueJob } from '../src/services/rescuesvc';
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

describe('Ops Cloudflare 4D Check, CIDR/IP-Rotate, Hunt/Resize Cron, 500M NLB Quota & 9-Step Rescue', () => {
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
      ENCRYPTION_SECRET: 'test-master-secret-ops-w2',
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
          alias: 'Prod-SIN',
          code: 'PSN',
          tenancyOcid: 'ocid1.tenancy.oc1..prod1',
          userOcid: 'ocid1.user.oc1..prod1',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'ap-singapore-1',
          skipCheck: true,
        }),
      },
      env,
    );
    accountId = ((await accResp.json()) as { account: { id: string } }).account.id;

    // Seed a cached instance
    await db
      .prepare(
        `INSERT INTO instances (id, account_id, region, compartment_id, display_name, availability_domain, shape, lifecycle_state, public_ip, private_ip, vnic_id, subnet_id, time_created, synced_at)
         VALUES ('ocid1.instance.oc1..inst1', ?, 'ap-singapore-1', 'ocid1.tenancy.oc1..prod1', 'web-node-1', 'AD-1', 'VM.Standard.E2.1.Micro', 'RUNNING', '198.51.100.10', '10.0.0.10', 'vnic-1', 'subnet-1', 1760000000, 1760000000)`,
      )
      .bind(accountId)
      .run();
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('runs Cloudflare 4-dimension read-only check (mapping 400 code 6003/6111 to missing) and DNS sync', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    let writeCalls = 0;

    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method !== 'GET') writeCalls++;
        const auth = new Headers(init?.headers).get('Authorization') ?? '';

        if (auth.includes('bad_6003_token')) {
          return Response.json(
            { success: false, errors: [{ code: 6003, message: 'Invalid request headers' }] },
            { status: 400 },
          );
        }

        if (url.endsWith('/user/tokens/verify')) {
          return Response.json({ success: true, result: { id: 'tok1', status: 'active' } });
        }
        if (url.includes('/zones?')) {
          return Response.json({
            success: true,
            result: [{ id: 'zone-1', name: 'example.com', status: 'active' }],
            result_info: { page: 1, total_pages: 1 },
          });
        }
        if (url.includes('/zones/zone-1/dns_records') && method === 'GET') {
          return Response.json({ success: true, result: [], result_info: { page: 1, total_pages: 1 } });
        }
        if (url.includes('/zones/zone-1/dns_records') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return Response.json({
            success: true,
            result: { id: 'rec-1', zone_id: 'zone-1', ...body },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 1. 400 code 6003 maps to 'missing' (zero write calls)
    const badCheck = await app.request(
      '/api/cloudflare/check',
      { method: 'POST', headers, body: JSON.stringify({ apiToken: 'bad_6003_token' }) },
      env,
    );
    expect(badCheck.status).toBe(200);
    const badStatus = (await badCheck.json()) as {
      permissions: { tokenVerify: { status: string }; zonesRead: { status: string } };
      missing: string[];
    };
    expect(badStatus.permissions.tokenVerify.status).toBe('missing');
    expect(badStatus.permissions.zonesRead.status).toBe('missing');
    expect(badStatus.missing).toContain('tokenVerify');
    expect(writeCalls).toBe(0);

    // 2. PUT /api/cloudflare/config with Tier 2 admin_password saves encrypted token
    const saveCf = await app.request(
      '/api/cloudflare/config',
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          apiToken: 'cf_demo_token_placeholder_1234',
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(saveCf.status).toBe(200);
    const savedStatus = (await saveCf.json()) as {
      configured: boolean;
      permissions: { tokenVerify: { status: string }; zonesRead: { status: string }; dnsRead: { status: string } };
    };
    expect(savedStatus.configured).toBe(true);
    expect(savedStatus.permissions.tokenVerify.status).toBe('ok');
    expect(savedStatus.permissions.zonesRead.status).toBe('ok');
    expect(savedStatus.permissions.dnsRead.status).toBe('ok');
    expect(writeCalls).toBe(0);

    // 3. DNS sync creates A record matched by longest suffix
    const syncResp = await app.request(
      '/api/cloudflare/dns/sync',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ recordName: 'node1.example.com', ip: '203.0.113.42', ipVersion: 'ipv4' }),
      },
      env,
    );
    expect(syncResp.status).toBe(200);
    const syncData = (await syncResp.json()) as { ok: boolean; action: string; zoneId: string };
    expect(syncData.ok).toBe(true);
    expect(syncData.action).toBe('created');
    expect(syncData.zoneId).toBe('zone-1');
  });

  it('caches OCI CIDRs in D1, enforces >=60s automation interval, and runs CIDR ip_rotate + hunt via Cron', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    let cidrFetchCount = 0;

    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('public_ip_ranges.json')) {
          cidrFetchCount++;
          return Response.json({
            regions: [
              {
                region: 'ap-singapore-1',
                cidrs: [{ cidr: '203.0.113.0/24', tags: ['OCI'] }],
              },
            ],
          });
        }
        if (url.includes('/availabilityDomains')) {
          return Response.json([{ id: 'ad-1', name: 'AD-1', compartmentId: 'ocid1.tenancy.oc1..prod1' }]);
        }
        if (url.includes('/shapes')) {
          return Response.json([{ shape: 'VM.Standard.A1.Flex', ocpus: 4, memoryInGBs: 24, isFlexible: true }]);
        }
        if (url.includes('/images')) {
          return Response.json([
            { id: 'ocid1.image.oc1..ubuntu24', displayName: 'Canonical-Ubuntu-24.04-aarch64', operatingSystem: 'Canonical Ubuntu' },
          ]);
        }
        if (url.includes('/computeCapacityReports')) {
          return Response.json({
            shapeAvailabilities: [{ instanceShape: 'VM.Standard.A1.Flex', availabilityStatus: 'AVAILABLE' }],
          });
        }
        if (url.includes('/instances') && method === 'POST') {
          return Response.json({
            id: 'ocid1.instance.oc1..hunted1',
            compartmentId: 'ocid1.tenancy.oc1..prod1',
            displayName: 'arm-box',
            availabilityDomain: 'AD-1',
            shape: 'VM.Standard.A1.Flex',
            lifecycleState: 'PROVISIONING',
            region: 'ap-singapore-1',
            timeCreated: new Date().toISOString(),
          });
        }
        if (url.includes('/vnicAttachments')) {
          return Response.json([{ id: 'va-1', vnicId: 'vnic-1', lifecycleState: 'ATTACHED', subnetId: 'subnet-1' }]);
        }
        if (url.includes('/privateIps')) {
          return Response.json([{ id: 'pip-1', ipAddress: '10.0.0.10', isPrimary: true, vnicId: 'vnic-1' }]);
        }
        if (url.includes('/publicIps/actions/getByPrivateIpId')) {
          return Response.json({ id: 'pub-old', ipAddress: '198.51.100.10', lifetime: 'EPHEMERAL' });
        }
        if (url.includes('/publicIps/pub-old') && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url.includes('/publicIps') && method === 'POST') {
          return Response.json({ id: 'pub-new', ipAddress: '203.0.113.88', lifetime: 'EPHEMERAL' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 1. OCI CIDRs fetched once and served from D1 cache on second call
    const c1 = await app.request('/api/oci-cidrs?region=ap-singapore-1', { headers: { Cookie: cookie } }, env);
    expect(c1.status).toBe(200);
    expect(((await c1.json()) as { cidrs: string[] }).cidrs).toContain('203.0.113.0/24');
    const c2 = await app.request('/api/oci-cidrs?region=ap-singapore-1', { headers: { Cookie: cookie } }, env);
    expect(c2.status).toBe(200);
    expect(cidrFetchCount).toBe(1);

    // 2. Interval < 60s is rejected 422
    const badInterval = await app.request(
      '/api/automation/tasks',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'ip_rotate',
          accountId,
          region: 'ap-singapore-1',
          instanceId: 'ocid1.instance.oc1..inst1',
          instanceName: 'web-node-1',
          intervalSec: 30,
          spec: { ipVersion: 'ipv4', cidrList: ['203.0.113.0/24'] },
        }),
      },
      env,
    );
    expect(badInterval.status).toBe(422);

    // 3. Create valid ip_rotate task + batch hunt with empty imageId (auto-resolves Ubuntu)
    const createAuto = await app.request(
      '/api/automation/tasks',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'ip_rotate',
          accountId,
          region: 'ap-singapore-1',
          instanceId: 'ocid1.instance.oc1..inst1',
          instanceName: 'web-node-1',
          intervalSec: 60,
          spec: { ipVersion: 'ipv4', cidrList: ['203.0.113.0/24'], maxAttempts: 5 },
        }),
      },
      env,
    );
    expect(createAuto.status).toBe(201);
    const autoId = ((await createAuto.json()) as { item: { id: string } }).item.id;

    const batchHunt = await app.request(
      '/api/hunt/batch',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          items: [
            {
              accountId,
              region: 'ap-singapore-1',
              displayName: 'arm-box',
              shape: 'VM.Standard.A1.Flex',
              ocpus: 4,
              memoryInGbs: 24,
              imageId: '',
              subnetId: 'subnet-1',
              intervalSeconds: 60,
            },
          ],
        }),
      },
      env,
    );
    expect(batchHunt.status).toBe(200);
    const batchData = (await batchHunt.json()) as { created: Array<{ id: string }>; errors: unknown[] };
    expect(batchData.created).toHaveLength(1);
    expect(batchData.errors).toHaveLength(0);

    // 4. Cron tick advances both hunt and ip_rotate to succeeded within subrequest budget <= 35
    const tick = await runScheduledTick(env);
    expect(tick.huntsProcessed).toBe(1);
    expect(tick.automationsProcessed).toBe(1);
    expect(tick.subrequestsUsed).toBeLessThanOrEqual(35);

    const autoRow = await db
      .prepare('SELECT state, last_ip FROM automation_tasks WHERE id = ?')
      .bind(autoId)
      .first<{ state: string; last_ip: string }>();
    expect(autoRow?.state).toBe('succeeded');
    expect(autoRow?.last_ip).toBe('203.0.113.88');

    const huntRow = await db
      .prepare('SELECT state, instance_id FROM hunt_tasks WHERE id = ?')
      .bind(batchData.created[0]!.id)
      .first<{ state: string; instance_id: string }>();
    expect(huntRow?.state).toBe('succeeded');
    expect(huntRow?.instance_id).toBe('ocid1.instance.oc1..hunted1');
  });

  it('enforces AMD 500M NLB free quota 422 gate and steps 9-step auto-rescue state machine cleanly', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    let existingNlbCount = 1;

    // Track rescue mock state transitions
    let instState = 'RUNNING';
    let oldBootDetached = false;
    let oldVolDeleted = false;
    let backupCreated = false;
    let tempLaunched = false;

    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();

        // NLB endpoints
        if (url.includes('/networkLoadBalancers') && method === 'GET') {
          const items =
            existingNlbCount > 0
              ? [{ id: 'nlb-other', displayName: 'other', lifecycleState: 'ACTIVE', backendSets: {} }]
              : [];
          return Response.json({ items });
        }
        if (url.includes('/networkLoadBalancers/nlb-other') && method === 'GET') {
          return Response.json({ id: 'nlb-other', displayName: 'other', lifecycleState: 'ACTIVE', backendSets: {} });
        }
        if (url.includes('/networkLoadBalancers') && method === 'POST') {
          return Response.json(
            {
              id: 'nlb-new',
              displayName: 'nlb-500m-web-node-1',
              lifecycleState: 'ACTIVE',
              ipAddresses: [{ ipAddress: '198.51.100.55', isPublic: true }],
            },
            { headers: { 'opc-work-request-id': 'wr-nlb-1' } },
          );
        }
        if (url.includes('/subnets/subnet-1')) {
          return Response.json({ id: 'subnet-1', securityListIds: ['sl-1'] });
        }
        if (url.includes('/securityLists/sl-1') && method === 'GET') {
          return Response.json({
            id: 'sl-1',
            ingressSecurityRules: [{ protocol: 'all', source: '0.0.0.0/0' }],
            egressSecurityRules: [],
          });
        }

        // VNIC & Instance endpoints
        if (url.includes('/vnicAttachments')) {
          return Response.json([{ id: 'va-1', vnicId: 'vnic-1', subnetId: 'subnet-1', lifecycleState: 'ATTACHED' }]);
        }
        if (url.includes('/vnics/vnic-1')) {
          return Response.json({ id: 'vnic-1', isPrimary: true, privateIp: '10.0.0.10', subnetId: 'subnet-1' });
        }
        if (url.includes('/instances/ocid1.instance.oc1..inst1?action=STOP') && method === 'POST') {
          instState = 'STOPPED';
          return Response.json({ id: 'ocid1.instance.oc1..inst1', displayName: 'web-node-1', lifecycleState: instState });
        }
        if (url.includes('/instances/ocid1.instance.oc1..inst1?action=START') && method === 'POST') {
          instState = 'RUNNING';
          return Response.json({ id: 'ocid1.instance.oc1..inst1', displayName: 'web-node-1', lifecycleState: instState });
        }
        if (url.includes('/instances/ocid1.instance.oc1..inst1') && method === 'GET') {
          return Response.json({
            id: 'ocid1.instance.oc1..inst1',
            compartmentId: 'ocid1.tenancy.oc1..prod1',
            displayName: 'web-node-1',
            availabilityDomain: 'AD-1',
            lifecycleState: instState,
          });
        }
        if (url.includes('/instances/temp-inst-1') && method === 'GET') {
          return Response.json({ id: 'temp-inst-1', lifecycleState: 'RUNNING', availabilityDomain: 'AD-1' });
        }
        if (url.includes('/instances/temp-inst-1') && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url.includes('/instances') && method === 'POST') {
          tempLaunched = true;
          return Response.json({ id: 'temp-inst-1', lifecycleState: 'PROVISIONING', availabilityDomain: 'AD-1' });
        }
        if (url.includes('/images')) {
          return Response.json([{ id: 'img-ubuntu', displayName: 'Canonical Ubuntu 24.04', operatingSystem: 'Canonical Ubuntu' }]);
        }
        if (url.includes('/bootVolumeAttachments') && method === 'GET') {
          if (url.includes('temp-inst-1')) {
            return Response.json([{ id: 'bva-tmp', bootVolumeId: 'bv-tmp', lifecycleState: 'ATTACHED' }]);
          }
          return Response.json([
            {
              id: 'bva-old',
              bootVolumeId: 'bv-old',
              lifecycleState: oldBootDetached ? 'DETACHED' : 'ATTACHED',
            },
          ]);
        }
        if (url.includes('/bootVolumeAttachments/bva-old') && method === 'DELETE') {
          oldBootDetached = true;
          return new Response(null, { status: 204 });
        }
        if (url.includes('/bootVolumeAttachments') && method === 'POST') {
          return Response.json({ id: 'bva-new', bootVolumeId: 'bv-cloned', lifecycleState: 'ATTACHED' });
        }
        if (url.includes('/bootVolumeBackups') && method === 'POST') {
          backupCreated = true;
          return Response.json({ id: 'bk-old-1', bootVolumeId: 'bv-old', lifecycleState: 'CREATING' });
        }
        if (url.includes('/bootVolumeBackups/bk-old-1') && method === 'GET') {
          return Response.json({ id: 'bk-old-1', bootVolumeId: 'bv-old', lifecycleState: 'AVAILABLE' });
        }
        if (url.includes('/bootVolumes/bv-old') && method === 'DELETE') {
          oldVolDeleted = true;
          return new Response(null, { status: 204 });
        }
        if (url.includes('/bootVolumes/bv-old') && method === 'GET') {
          return Response.json({ id: 'bv-old', lifecycleState: oldVolDeleted ? 'TERMINATED' : 'AVAILABLE' });
        }
        if (url.includes('/bootVolumes') && method === 'POST') {
          return Response.json({ id: 'bv-cloned', lifecycleState: 'PROVISIONING', sizeInGBs: 47 });
        }
        if (url.includes('/bootVolumes/bv-cloned') && method === 'GET') {
          return Response.json({ id: 'bv-cloned', lifecycleState: 'AVAILABLE', sizeInGBs: 47 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 1. NLB enable blocked with 422 when free quota (1) is exhausted and allowPaidFallback=false
    const blockedNlb = await app.request(
      `/api/accounts/${accountId}/instances/ocid1.instance.oc1..inst1/nlb-500m/enable`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ region: 'ap-singapore-1', sshPort: 22, allowPaidFallback: false }),
      },
      env,
    );
    expect(blockedNlb.status).toBe(422);
    expect(((await blockedNlb.json()) as { code: string }).code).toBe('nlb_free_quota_exceeded');

    // 2. When quota available, NLB enable returns 202 with jobId
    existingNlbCount = 0;
    const okNlb = await app.request(
      `/api/accounts/${accountId}/instances/ocid1.instance.oc1..inst1/nlb-500m/enable`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ region: 'ap-singapore-1', sshPort: 22 }),
      },
      env,
    );
    expect(okNlb.status).toBe(202);
    const nlbData = (await okNlb.json()) as { jobId: string; job: { status: string } };
    expect(nlbData.jobId).toBeTruthy();
    expect(nlbData.job.status).toBe('succeeded');

    // 3. Auto-rescue rejects mismatched confirmInstanceName with 422 confirm_phrase_mismatch
    const badRescue = await app.request(
      `/api/accounts/${accountId}/instances/ocid1.instance.oc1..inst1/auto-rescue`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          region: 'ap-singapore-1',
          targetBootSizeGb: 47,
          authMode: 'random_password',
          confirmInstanceName: 'wrong-name',
        }),
      },
      env,
    );
    expect(badRescue.status).toBe(422);
    expect(((await badRescue.json()) as { code: string }).code).toBe('confirm_phrase_mismatch');

    // 4. Start 9-step auto-rescue (random_password, default keepBackupVolume = true)
    const startRescue = await app.request(
      `/api/accounts/${accountId}/instances/ocid1.instance.oc1..inst1/auto-rescue`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          region: 'ap-singapore-1',
          targetBootSizeGb: 47,
          authMode: 'random_password',
          confirmInstanceName: 'web-node-1',
        }),
      },
      env,
    );
    expect(startRescue.status).toBe(202);
    const { jobId } = (await startRescue.json()) as { jobId: string };

    // Step state machine through all 9 steps (1-2 OCI calls per step)
    const box = await CryptoBox.resolve(env, db);
    let finalJob = null;
    for (let i = 0; i < 20; i++) {
      const stepRes = await advanceRescueJob(env, box, jobId);
      finalJob = stepRes.job;
      if (stepRes.done) break;
    }

    expect(backupCreated).toBe(true);
    expect(oldVolDeleted).toBe(true);
    expect(tempLaunched).toBe(true);
    expect(finalJob?.status).toBe('succeeded');
    expect(finalJob?.progress).toBe(100);

    const resObj = finalJob?.result as {
      backupKept: boolean;
      newBootVolumeId: string;
      passwordClaimable?: boolean;
      generatedPassword?: string;
      encryptedPassword?: string;
    };
    expect(resObj.backupKept).toBe(true);
    expect(resObj.newBootVolumeId).toBe('bv-cloned');
    // Security redline (M-P0-03): plaintext/ciphertext password must NEVER leak in job result
    expect(resObj.generatedPassword).toBeUndefined();
    expect(resObj.encryptedPassword).toBeUndefined();
    expect(resObj.passwordClaimable).toBe(true);

    // Admin claims the one-time password via Tier 2 reveal endpoint, then it is burned
    const revealResp = await app.request(
      `/api/jobs/${jobId}/reveal-rescue-password`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_password: 'AdminPassword123!' }),
      },
      env,
    );
    expect(revealResp.status).toBe(200);
    const { password: revealedPassword } = (await revealResp.json()) as { password: string };
    expect(revealedPassword).toBeTruthy();
    expect(revealedPassword.length).toBe(20);

    // Second reveal must return 410 (burn-after-read)
    const revealAgain = await app.request(
      `/api/jobs/${jobId}/reveal-rescue-password`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_password: 'AdminPassword123!' }),
      },
      env,
    );
    expect(revealAgain.status).toBe(410);

    // Security redline: generated password must NEVER appear in step logs or audit_logs
    const stepTextAll = (finalJob?.steps ?? []).map((s) => s.text).join('\n');
    expect(stepTextAll).not.toContain(revealedPassword);
    const audits = await db
      .prepare('SELECT detail FROM audit_logs')
      .all<{ detail: string }>();
    for (const a of audits.results) {
      expect(a.detail).not.toContain(revealedPassword);
    }
  });
});
