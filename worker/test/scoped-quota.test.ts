import { describe, expect, it, vi } from 'vitest';
import { getScopedQuota, OciApiError, type OciClient } from '../src/oci';
import { runCredentialCheck } from '../src/services/accountsvc';

describe('区域限额', () => {
  for (const [scope, region, domains] of [
    ['REGION', 'ap-singapore-1', []],
    ['GLOBAL', 'ap-singapore-1', []],
    ['AD', 'sa-santiago-1', ['demo-a']],
    ['AD', 'us-ashburn-1', ['demo-a', 'demo-b']],
  ] as const) {
    it(scope + region, async () => {
      const seen: unknown[] = [];
      const client = {
        listPages: async () => [{ name: 'micro', scopeType: scope }],
        request: async (req: { region: string; path: string; query: Record<string, unknown> }) => {
          expect(req.region).toBe(region);
          if (req.path === '/availabilityDomains') return { data: domains.map(name => ({ name })) };
          seen.push(req.query.availabilityDomain);
          return { data: { used: 1, available: 2 } };
        },
      } as unknown as OciClient;
      const count = domains.length || 1;
      expect(await getScopedQuota(client, region, 'root', 'compute', 'micro'))
        .toEqual({ used: count, limit: count * 3 });
      expect(seen).toEqual(domains.length ? domains : [undefined]);
    });
  }
  it('重新发现作用域后仅重试一次', async () => {
    const listPages = vi.fn().mockResolvedValueOnce([{ name: 'micro', scopeType: 'REGION' }])
      .mockResolvedValue([{ name: 'micro', scopeType: 'AD' }]);
    const request = vi.fn().mockRejectedValueOnce(new OciApiError({
      status: 400, code: 'InvalidParameter', message: 'Invalid parameter availabilityDomain',
    })).mockResolvedValueOnce({ data: [{ name: 'demo-a' }] })
      .mockResolvedValueOnce({ data: { used: 1, available: 1 } });
    const client = { listPages, request } as unknown as OciClient;
    expect(await getScopedQuota(client, 'sa-santiago-1', 'root', 'compute', 'micro')).toEqual({ used: 1, limit: 2 });
    expect(request.mock.calls[2][0].query.availabilityDomain).toBe('demo-a');
    expect(listPages).toHaveBeenCalledTimes(2);
  });
});

it('指纹一致后的 IAM 401 提示账号失效并保留摘要', async () => {
  const client = {
    signer: { validateOffline() {} },
    request: async () => { throw new OciApiError({ status: 401, code: 'NotAuthenticated', message: 'denied' }); },
  } as unknown as OciClient;
  const result = await runCredentialCheck(client, 'ap-singapore-1');
  expect(result.accountMayBeInvalid).toBe(true);
  expect(result.advice).toContain('账号可能已失效');
  expect(result.errorText).toContain('401 AuthFailed');
});
