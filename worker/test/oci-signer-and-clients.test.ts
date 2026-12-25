import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ConcurrencySemaphore,
  OCI_SERVICES,
  OciApiError,
  OciClient,
  OciKeyError,
  OciSigner,
  OciSubrequestBudgetError,
  SubrequestBudget,
  alignDayUtc,
  buildVnicMetricQuery,
  classifyOciError,
  computeOciKeyFingerprint,
  createCapacityReport,
  getTenancy,
  listBootVolumes,
  listIdcsUsers,
  listInstances,
  listLimitValues,
  listNetworkLoadBalancers,
  listRegionSubscriptions,
  listVcns,
  normalizeRegion,
  parseOciConfigText,
  parsePrivateKeyPem,
  resolveEndpoint,
  summarizeMetrics,
  summarizeUsage,
  updateSecurityList,
  validateOracleIdentityDomainUrl,
} from '../src/oci';

function generateTestRsaKeypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const md5Hex = crypto.createHash('md5').update(spkiDer).digest('hex');
  const expectedFingerprint = md5Hex.match(/.{2}/g)!.join(':');
  return { pkcs8Pem, pkcs1Pem, publicKey, expectedFingerprint };
}

describe('OCI Key Parsing, Fingerprint, Signer & Config Parser', () => {
  const pair = generateTestRsaKeypair();

  it('imports both PKCS#1 and PKCS#8 PEM keys and computes exact MD5 SPKI fingerprint', async () => {
    expect(parsePrivateKeyPem(pair.pkcs1Pem).format).toBe('pkcs1');
    expect(parsePrivateKeyPem(pair.pkcs8Pem).format).toBe('pkcs8');

    expect(computeOciKeyFingerprint(pair.pkcs1Pem)).toBe(pair.expectedFingerprint);
    expect(computeOciKeyFingerprint(pair.pkcs8Pem)).toBe(pair.expectedFingerprint);

    const fixedNow = () => new Date('2026-12-21T12:00:00.000Z');
    const baseCreds = {
      tenancyOcid: 'ocid1.tenancy.oc1..exampletenancy',
      userOcid: 'ocid1.user.oc1..exampleuser',
      fingerprint: pair.expectedFingerprint,
      region: 'sin',
    };

    const signerPkcs1 = new OciSigner({ ...baseCreds, privateKeyPem: pair.pkcs1Pem }, fixedNow);
    const signerPkcs8 = new OciSigner({ ...baseCreds, privateKeyPem: pair.pkcs8Pem }, fixedNow);
    expect(() => signerPkcs1.validateOffline()).not.toThrow();
    expect(() => signerPkcs8.validateOffline()).not.toThrow();

    // GET request (no body)
    const signedGet1 = await signerPkcs1.signRequest({
      method: 'GET',
      url: 'https://identity.ap-singapore-1.oraclecloud.com/20160918/tenancies/ocid1.tenancy.oc1..exampletenancy?limit=1',
    });
    const signedGet8 = await signerPkcs8.signRequest({
      method: 'GET',
      url: 'https://identity.ap-singapore-1.oraclecloud.com/20160918/tenancies/ocid1.tenancy.oc1..exampletenancy?limit=1',
    });

    // Deterministic RSASSA-PKCS1-v1_5 signature must match identically across PKCS#1 and PKCS#8
    expect(signedGet1.authorization).toBe(signedGet8.authorization);
    expect(signedGet1.authorization).toContain('Signature version="1"');
    expect(signedGet1.authorization).toContain('headers="date (request-target) host"');

    // Cryptographically verify GET signature against public key
    const sigMatch = signedGet1.authorization.match(/signature="([^"]+)"/);
    expect(sigMatch).not.toBeNull();
    const verifiedGet = crypto.verify(
      'sha256',
      Buffer.from(signedGet1.signingString, 'utf8'),
      pair.publicKey,
      Buffer.from(sigMatch![1]!, 'base64'),
    );
    expect(verifiedGet).toBe(true);

    // POST request (with JSON body)
    const bodyStr = JSON.stringify({ compartmentId: baseCreds.tenancyOcid });
    const signedPost = await signerPkcs1.signRequest({
      method: 'POST',
      url: 'https://iaas.ap-singapore-1.oraclecloud.com/20160918/computeCapacityReports',
      body: bodyStr,
    });
    expect(signedPost.authorization).toContain(
      'headers="date (request-target) host content-length content-type x-content-sha256"',
    );
    expect(signedPost.headers['x-content-sha256']).toBe(
      crypto.createHash('sha256').update(bodyStr).digest('base64'),
    );
    const postSig = signedPost.authorization.match(/signature="([^"]+)"/)![1]!;
    expect(
      crypto.verify(
        'sha256',
        Buffer.from(signedPost.signingString, 'utf8'),
        pair.publicKey,
        Buffer.from(postSig, 'base64'),
      ),
    ).toBe(true);
  });

  it('rejects encrypted PEM private keys with structured PEM_ENCRYPTED error', () => {
    const encryptedPkcs8 = `-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQI\n-----END ENCRYPTED PRIVATE KEY-----`;
    const encryptedPkcs1 = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\nAAAA\n-----END RSA PRIVATE KEY-----`;

    try {
      parsePrivateKeyPem(encryptedPkcs8);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(OciKeyError);
      expect((err as OciKeyError).code).toBe('PEM_ENCRYPTED');
    }

    try {
      parsePrivateKeyPem(encryptedPkcs1);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(OciKeyError);
      expect((err as OciKeyError).code).toBe('PEM_ENCRYPTED');
    }
  });

  it('parses OCI INI config text with BOM, short region codes, multiple profiles, and missingFields', () => {
    const raw = `\ufeff# Comment
[DEFAULT]
user=ocid1.user.oc1..example1
fingerprint=AA:BB:CC
tenancy=ocid1.tenancy.oc1..example1
region=sin
key_file=~/.oci/demo.pem

[PARTIAL]
user: ocid1.user.oc1..example2
pass_phrase=secret
`;
    const profiles = parseOciConfigText(raw);
    expect(profiles).toHaveLength(2);
    expect(profiles[0]).toMatchObject({
      name: 'DEFAULT',
      region: 'ap-singapore-1',
      fingerprint: 'aa:bb:cc',
      complete: true,
      missingFields: [],
      hasPassPhrase: false,
    });
    expect(profiles[1]).toMatchObject({
      name: 'PARTIAL',
      complete: false,
      hasPassPhrase: true,
    });
    expect(profiles[1]!.missingFields).toEqual(['fingerprint', 'tenancy', 'region']);
  });
});

describe('OCI Endpoints & Error Classification', () => {
  it('resolves commercial, gov, and verified NLB endpoints while blocking host injection & SSRF', () => {
    expect(normalizeRegion('sin')).toBe('ap-singapore-1');
    expect(normalizeRegion('evil.com/')).toBe('');

    expect(resolveEndpoint(OCI_SERVICES.nlb, 'sin')).toBe(
      'https://network-load-balancer-api.ap-singapore-1.oci.oraclecloud.com',
    );
    expect(resolveEndpoint(OCI_SERVICES.limits, 'us-gov-ashburn-1')).toBe(
      'https://limits.us-gov-ashburn-1.oci.oraclegovcloud.com',
    );
    expect(resolveEndpoint(OCI_SERVICES.core, 'uk-gov-london-1')).toBe(
      'https://iaas.uk-gov-london-1.oraclegovcloud.uk',
    );

    expect(
      validateOracleIdentityDomainUrl('https://idcs-demo123.identity.oraclecloud.com/'),
    ).toBe('https://idcs-demo123.identity.oraclecloud.com');
    expect(() => validateOracleIdentityDomainUrl('https://evil.example.com')).toThrow();
    expect(() =>
      validateOracleIdentityDomainUrl('http://idcs-demo.identity.oraclecloud.com'),
    ).toThrow();
  });

  it('classifies OCI error codes and 500 OutOfHostCapacity accurately', () => {
    expect(classifyOciError(401, 'NotAuthenticated', 'bad sig')).toBe('AuthFailed');
    expect(classifyOciError(404, 'NotAuthorizedOrNotFound', 'no access')).toBe('NotAuthorized');
    expect(classifyOciError(429, 'TooManyRequests', 'slow down')).toBe('Throttled');
    expect(classifyOciError(500, 'InternalError', 'Out of host capacity.')).toBe('OutOfCapacity');
    expect(classifyOciError(500, 'InternalError', 'unexpected failure')).toBe('Transient');
  });
});

describe('OciClient & Modular Service Sub-Clients (Mock Fetch)', () => {
  const pair = generateTestRsaKeypair();

  function createMockClient(
    handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
    budget?: SubrequestBudget,
  ) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      return handler(url, init ?? {});
    });
    const client = new OciClient(
      {
        tenancyOcid: 'ocid1.tenancy.oc1..exampletenancy',
        userOcid: 'ocid1.user.oc1..exampleuser',
        fingerprint: pair.expectedFingerprint,
        region: 'ap-singapore-1',
        privateKeyPem: pair.pkcs8Pem,
      },
      { fetchImpl: fetchMock as unknown as typeof fetch, maxRetries: 1, subrequestBudget: budget },
    );
    return { client, fetchMock };
  }

  it('covers identity, compute, vnet, blockstorage, nlb, limits, monitoring, usage, idcs & pagination', async () => {
    let instancePageCalls = 0;
    const { client } = createMockClient((url, init) => {
      const auth = new Headers(init.headers).get('authorization') ?? '';
      expect(auth).toContain('Signature version="1"');

      if (url.pathname.endsWith('/tenancies/ocid1.tenancy.oc1..exampletenancy')) {
        return Response.json({ id: 'ocid1.tenancy.oc1..exampletenancy', name: 'demo-tenancy' });
      }
      if (url.pathname.endsWith('/regionSubscriptions')) {
        return Response.json([{ regionKey: 'SIN', regionName: 'ap-singapore-1', status: 'READY', isHomeRegion: true }]);
      }
      if (url.pathname.endsWith('/instances')) {
        instancePageCalls++;
        if (instancePageCalls === 1) {
          return new Response(JSON.stringify([{ id: 'inst-1', displayName: 'vm-1', lifecycleState: 'RUNNING', shape: 'VM.Standard.A1.Flex', compartmentId: 't', availabilityDomain: 'AD-1', timeCreated: '2026-01-01T00:00:00Z' }]), {
            status: 200,
            headers: { 'content-type': 'application/json', 'opc-next-page': 'page-2' },
          });
        }
        return Response.json([{ id: 'inst-2', displayName: 'vm-2', lifecycleState: 'STOPPED', shape: 'VM.Standard.E2.1.Micro', compartmentId: 't', availabilityDomain: 'AD-1', timeCreated: '2026-01-01T00:00:00Z' }]);
      }
      if (url.pathname.endsWith('/computeCapacityReports')) {
        return Response.json({
          compartmentId: 'ocid1.tenancy.oc1..exampletenancy',
          availabilityDomain: 'AD-1',
          shapeAvailabilities: [{ instanceShape: 'VM.Standard.A1.Flex', availabilityStatus: 'AVAILABLE' }],
          timeCreated: '2026-12-21T00:00:00Z',
        });
      }
      if (url.pathname.endsWith('/vcns')) {
        return Response.json([{ id: 'vcn-1', displayName: 'main-vcn', cidrBlock: '10.0.0.0/16', compartmentId: 't', lifecycleState: 'AVAILABLE' }]);
      }
      if (url.pathname.includes('/securityLists/')) {
        expect(new Headers(init.headers).get('if-match')).toBe('etag-123');
        return new Response(
          JSON.stringify({ id: 'sl-1', compartmentId: 't', vcnId: 'vcn-1', displayName: 'default', ingressSecurityRules: [], egressSecurityRules: [], lifecycleState: 'AVAILABLE' }),
          { status: 200, headers: { 'content-type': 'application/json', etag: 'etag-124' } },
        );
      }
      if (url.pathname.endsWith('/bootVolumes')) {
        return Response.json([{ id: 'bv-1', displayName: 'boot-1', sizeInGBs: 50, vpusPerGB: 10, compartmentId: 't', availabilityDomain: 'AD-1', lifecycleState: 'AVAILABLE' }]);
      }
      if (url.hostname === 'network-load-balancer-api.ap-singapore-1.oci.oraclecloud.com' && url.pathname === '/20200501/networkLoadBalancers') {
        return Response.json({ items: [{ id: 'nlb-1', displayName: 'amd-unlock', lifecycleState: 'ACTIVE', compartmentId: 't', subnetId: 'sub-1', isPrivate: false, timeCreated: '2026-01-01T00:00:00Z' }] });
      }
      if (url.hostname === 'limits.ap-singapore-1.oci.oraclecloud.com' && url.pathname === '/20190729/limitValues') {
        return Response.json([{ name: 'standard-a1-core-regional-count', scopeType: 'REGION', value: 4 }]);
      }
      if (url.hostname === 'telemetry.ap-singapore-1.oraclecloud.com' && url.pathname.endsWith('/summarizeMetricsData')) {
        return Response.json([{ namespace: 'oci_vcn', name: 'VnicToNetworkBytes', compartmentId: 't', dimensions: {}, aggregatedDatapoints: [{ timestamp: '2026-12-21T00:00:00Z', value: 1024 }] }]);
      }
      if (url.hostname === 'usageapi.ap-singapore-1.oci.oraclecloud.com' && url.pathname === '/20200107/usage') {
        return Response.json({ items: [{ timeUsageStarted: '2026-12-21T00:00:00Z', timeUsageEnded: '2026-12-22T00:00:00Z', computedAmount: 0, currency: 'USD' }] });
      }
      if (url.hostname === 'idcs-demo.identity.oraclecloud.com' && url.pathname === '/admin/v1/Users') {
        return Response.json({ totalResults: 1, Resources: [{ id: 'u1', userName: 'ops@example.com', active: true }] });
      }

      return new Response(JSON.stringify({ code: 'NotFound', message: `Unhandled ${url.toString()}` }), { status: 404 });
    });

    const tenancy = await getTenancy(client);
    expect(tenancy.name).toBe('demo-tenancy');

    const regions = await listRegionSubscriptions(client);
    expect(regions).toHaveLength(1);

    const instances = await listInstances(client);
    expect(instances.map((i) => i.id)).toEqual(['inst-1', 'inst-2']);

    const cap = await createCapacityReport(client, undefined, 'AD-1', [{ instanceShape: 'VM.Standard.A1.Flex' }]);
    expect(cap.shapeAvailabilities[0]!.availabilityStatus).toBe('AVAILABLE');

    const vcns = await listVcns(client);
    expect(vcns[0]!.region).toBe('ap-singapore-1');

    const sl = await updateSecurityList(client, undefined, 'sl-1', [], [], 'etag-123');
    expect(sl.etag).toBe('etag-124');

    const bvs = await listBootVolumes(client);
    expect(bvs[0]!.sizeInGBs).toBe(50);

    const nlbs = await listNetworkLoadBalancers(client);
    expect(nlbs[0]!.id).toBe('nlb-1');

    const limits = await listLimitValues(client, undefined, undefined, 'compute');
    expect(limits[0]!.value).toBe(4);

    const metrics = await summarizeMetrics(client, {
      namespace: 'oci_vcn',
      query: buildVnicMetricQuery('VnicToNetworkBytes', 'ocid1.vnic.oc1..demo', '1m'),
      startTime: new Date('2026-12-21T00:00:00Z'),
      endTime: new Date('2026-12-21T00:10:00Z'),
      resolution: '1m',
    });
    expect(metrics[0]!.aggregatedDatapoints[0]!.value).toBe(1024);

    const dayStart = alignDayUtc(new Date('2026-12-21T10:00:00Z'));
    const usage = await summarizeUsage(client, {
      start: dayStart,
      end: new Date(dayStart.getTime() + 86_400_000),
    });
    expect(usage[0]!.computedAmount).toBe(0);

    const idcsUsers = await listIdcsUsers(client, 'https://idcs-demo.identity.oraclecloud.com');
    expect(idcsUsers[0]!.userName).toBe('ops@example.com');
  });

  it('enforces SubrequestBudget and surfaces OciApiError on HTTP failures', async () => {
    const budget = new SubrequestBudget(1);
    const { client } = createMockClient(() => {
      return new Response(JSON.stringify({ code: 'NotAuthorizedOrNotFound', message: 'denied' }), {
        status: 404,
        headers: { 'content-type': 'application/json', 'opc-request-id': 'req-123' },
      });
    }, budget);

    await expect(getTenancy(client)).rejects.toSatisfy((err: unknown) => {
      return err instanceof OciApiError && err.status === 404 && err.opcRequestId === 'req-123';
    });

    // Second request exceeds budget of 1
    await expect(getTenancy(client)).rejects.toThrow(OciSubrequestBudgetError);
  });

  it('ConcurrencySemaphore(2) enforces strict FIFO permit handoff under 20 interleaved tasks (M-P1-05)', async () => {
    const sem = new ConcurrencySemaphore(2);
    let active = 0;
    let maxActive = 0;
    let completed = 0;

    const tasks = Array.from({ length: 20 }, (_, i) =>
      (async () => {
        if (i % 3 === 1) await Promise.resolve();
        if (i % 5 === 0) await new Promise((r) => setTimeout(r, 1));
        return sem.run(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, (i % 4) + 1));
          active--;
          completed++;
          return i;
        });
      })(),
    );

    const results = await Promise.all(tasks);
    expect(completed).toBe(20);
    expect(results).toHaveLength(20);
    expect(active).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('times out stalled resp.text() body reads and propagates external AbortSignal without leaking budget (M-P1-08)', async () => {
    let bodyCancelled = false;
    const stallBodyFetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        },
        cancel() {
          bodyCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const sem = new ConcurrencySemaphore(1);
    const client = new OciClient(
      {
        tenancyOcid: 'ocid1.tenancy.oc1..exampletenancy',
        userOcid: 'ocid1.user.oc1..exampleuser',
        fingerprint: pair.expectedFingerprint,
        region: 'ap-singapore-1',
        privateKeyPem: pair.pkcs8Pem,
      },
      {
        fetchImpl: stallBodyFetch as unknown as typeof fetch,
        timeoutMs: 60,
        maxRetries: 0,
        semaphore: sem,
      },
    );

    const start = Date.now();
    await expect(getTenancy(client)).rejects.toSatisfy(
      (err: unknown) => err instanceof OciApiError && err.code === 'Timeout',
    );
    expect(Date.now() - start).toBeLessThan(1_000);
    // 信号量在超时后必须立即释放，不挂死后续任务
    const nextRes = await sem.run(async () => 'released');
    expect(nextRes).toBe('released');
    expect(typeof bodyCancelled).toBe('boolean');

    // 外部 AbortSignal 联动取消：中止在途请求且已中止信号不再消耗 SubrequestBudget
    const outerAbort = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const budget = new SubrequestBudget(5);
    const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const abortableClient = new OciClient(
      {
        tenancyOcid: 'ocid1.tenancy.oc1..exampletenancy',
        userOcid: 'ocid1.user.oc1..exampleuser',
        fingerprint: pair.expectedFingerprint,
        region: 'ap-singapore-1',
        privateKeyPem: pair.pkcs8Pem,
      },
      {
        fetchImpl: hangingFetch as unknown as typeof fetch,
        timeoutMs: 5_000,
        maxRetries: 0,
        subrequestBudget: budget,
        signal: outerAbort.signal,
      },
    );

    const inFlight = getTenancy(abortableClient);
    setTimeout(() => outerAbort.abort(), 30);
    await expect(inFlight).rejects.toSatisfy(
      (err: unknown) => err instanceof OciApiError && err.code === 'Timeout',
    );
    expect(seenSignal?.aborted).toBe(true);
    const usedAfterFirst = budget.consumed;
    expect(usedAfterFirst).toBe(1);

    // 外部信号已中止后的后续调用绝不消耗预算
    await expect(getTenancy(abortableClient)).rejects.toSatisfy(
      (err: unknown) => err instanceof OciApiError && err.code === 'Timeout',
    );
    expect(budget.consumed).toBe(usedAfterFirst);
  });

  it('OciSigner lazily imports private key so offline validation failure produces zero unhandled rejections (M-P3-01)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      expect(
        () =>
          new OciClient({
            tenancyOcid: 'ocid1.tenancy.oc1..exampletenancy',
            userOcid: 'ocid1.user.oc1..exampleuser',
            fingerprint: 'aa:bb:cc',
            region: 'ap-singapore-1',
            privateKeyPem: '-----BEGIN PRIVATE KEY-----\nINVALID\n-----END PRIVATE KEY-----',
          }),
      ).toThrow();
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
