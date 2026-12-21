import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  OciClient,
  PERMISSION_CATALOG,
  checkPermissions,
  parsePolicyStatement,
} from '../src/oci';

function makeDummyClient(handler: (url: URL) => Response | Promise<Response>) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const fp = crypto.createHash('md5').update(spkiDer).digest('hex').match(/.{2}/g)!.join(':');

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    return handler(url);
  });

  const client = new OciClient(
    {
      tenancyOcid: 'ocid1.tenancy.oc1..exampletenancy',
      userOcid: 'ocid1.user.oc1..exampleuser',
      fingerprint: fp,
      region: 'ap-singapore-1',
      privateKeyPem: pkcs8Pem,
    },
    { fetchImpl: fetchMock as unknown as typeof fetch, maxRetries: 0 },
  );

  return { client, fetchMock };
}

describe('permsvc: 23-Item Permission Catalog, Policy Parser & Budget Control', () => {
  it('defines all 23 capabilities including nlb, monitoring, and identity_domains', () => {
    expect(PERMISSION_CATALOG).toHaveLength(23);
    const keys = new Set(PERMISSION_CATALOG.map((c) => c.key));
    expect(keys.has('nlb')).toBe(true);
    expect(keys.has('monitoring')).toBe(true);
    expect(keys.has('identity_domains')).toBe(true);
    expect(keys.has('capacity.report')).toBe(true);
    expect(keys.has('account.audit')).toBe(true);
  });

  it('parses official IAM policy syntax including quoted groups, permission sets, where, and deny', () => {
    const s1 = parsePolicyStatement("Allow group 'Ops to go' to manage instance-family in tenancy");
    expect(s1.ok).toBe(true);
    expect(s1.statement?.groups[0]?.name).toBe('Ops to go');
    expect(s1.statement?.resourceType).toBe('instance-family');

    const s2 = parsePolicyStatement('Allow any-user to {INSTANCE_READ, VCN_READ} in tenancy');
    expect(s2.ok).toBe(true);
    expect(s2.statement?.subject).toBe('any-user');
    expect(s2.statement?.perms).toEqual(['INSTANCE_READ', 'VCN_READ']);

    const s3 = parsePolicyStatement(
      "Allow group Admins to manage all-resources in tenancy where request.region = 'ap-singapore-1'",
    );
    expect(s3.ok).toBe(true);
    expect(s3.statement?.conditional).toBe(true);

    const s4 = parsePolicyStatement('Deny group Ops to manage instances in tenancy');
    expect(s4.ok).toBe(true);
    expect(s4.statement?.deny).toBe(true);

    const s5 = parsePolicyStatement('Deny group Ops to {INSTANCE_DELETE} in tenancy');
    expect(s5.ok).toBe(true);
    expect(s5.statement?.deny).toBe(true);
    expect(s5.statement?.perms).toEqual(['INSTANCE_DELETE']);
  });

  it('resolves all 23 capabilities as allowed from admin policy without wasting redundant probes', async () => {
    const { client, fetchMock } = makeDummyClient((url) => {
      if (url.pathname.endsWith('/userGroupMemberships')) {
        return Response.json([{ groupId: 'grp-admin', userId: 'u', lifecycleState: 'ACTIVE' }]);
      }
      if (url.pathname.endsWith('/groups')) {
        return Response.json([{ id: 'grp-admin', name: 'Administrators' }]);
      }
      if (url.pathname.endsWith('/policies')) {
        return Response.json([
          {
            id: 'pol-1',
            compartmentId: 'ocid1.tenancy.oc1..exampletenancy',
            name: 'Tenant Admin Policy',
            lifecycleState: 'ACTIVE',
            statements: ['Allow group Administrators to manage all-resources in tenancy'],
          },
        ]);
      }
      return new Response('unexpected probe', { status: 500 });
    });

    const report = await checkPermissions(client, { subrequestBudget: 30 });
    expect(report.policy).toBe('ok');
    expect(report.summary.allowed).toBe(23);
    expect(report.summary.denied).toBe(0);
    expect(report.summary.unknown).toBe(0);
    expect(report.summary.total).toBe(23);
    expect(report.missingPolicyStatements).toEqual([]);
    // Only spent 3 subrequests (memberships + groups + policies), skipped all 10 probes!
    expect(report.subrequestsUsed).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('produces tri-state results and deduplicated missing policy text when policies are unreadable', async () => {
    const { client } = makeDummyClient((url) => {
      // Policy endpoints denied
      if (
        url.pathname.endsWith('/userGroupMemberships') ||
        url.pathname.endsWith('/policies')
      ) {
        return Response.json(
          { code: 'NotAuthorizedOrNotFound', message: 'denied' },
          { status: 404 },
        );
      }
      // Allow instances, vcns, nlb, monitoring
      if (url.pathname.endsWith('/instances')) return Response.json([]);
      if (url.pathname.endsWith('/vcns')) return Response.json([]);
      if (url.pathname.endsWith('/networkLoadBalancers')) return Response.json({ items: [] });
      if (url.pathname.endsWith('/summarizeMetricsData')) return Response.json([]);
      // Deny usage, audit, volumes, limits, domains, capacity
      return Response.json(
        { code: 'NotAuthorizedOrNotFound', message: 'denied' },
        { status: 404 },
      );
    });

    const report = await checkPermissions(client, { subrequestBudget: 30 });
    expect(report.policy).toBe('unavailable');
    expect(report.summary.total).toBe(23);
    expect(report.subrequestsUsed).toBeLessThanOrEqual(30);

    const byKey = new Map(report.items.map((i) => [i.key, i]));
    // monitoring & account.metrics only need METRIC_READ, which probe confirmed -> allowed!
    expect(byKey.get('monitoring')?.status).toBe('allowed');
    expect(byKey.get('account.metrics')?.status).toBe('allowed');
    // nlb inspect allowed via probe, create/delete unknown without policy -> unknown
    expect(byKey.get('nlb')?.status).toBe('unknown');
    // storage.view / account.billing / account.audit / identity_domains denied via probes -> denied
    expect(byKey.get('storage.view')?.status).toBe('denied');
    expect(byKey.get('account.billing')?.status).toBe('denied');
    expect(byKey.get('account.audit')?.status).toBe('denied');
    expect(byKey.get('identity_domains')?.status).toBe('denied');

    expect(report.missingPolicyText).toContain('Allow group <group-name> to read usage-report in tenancy');
    expect(report.missingPolicyText).toContain('Allow group <group-name> to read audit-events in tenancy');
    expect(report.missingPolicyText).toContain('Allow group <group-name> to use domains in tenancy');
  });

  it('strictly respects tight subrequestBudget without exceeding limit or throwing', async () => {
    const { client, fetchMock } = makeDummyClient((url) => {
      if (
        url.pathname.endsWith('/userGroupMemberships') ||
        url.pathname.endsWith('/policies')
      ) {
        return Response.json({ code: 'NotAuthorizedOrNotFound', message: 'denied' }, { status: 404 });
      }
      return Response.json([]);
    });

    const report = await checkPermissions(client, { subrequestBudget: 5, probeBatchSize: 2 });
    expect(report.subrequestBudget).toBe(5);
    expect(report.subrequestsUsed).toBeLessThanOrEqual(5);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5);
    expect(report.items).toHaveLength(23);
    expect(report.policyNote.some((n) => n.includes('预算上限'))).toBe(true);
  });
});
