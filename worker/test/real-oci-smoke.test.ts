import { fetchAccountQuotaItems } from '../src/routes/accounts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NAMESPACE_VCN,
  OciClient,
  checkPermissions,
  getTenancy,
  listInstances,
  listNetworkLoadBalancers,
  listRegionSubscriptions,
  parseOciConfigText,
  summarizeMetrics,
} from '../src/oci';

const ENABLED = process.env.REAL_OCI_SMOKE === '1';

function expandHome(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

describe.skipIf(!ENABLED)('Real OCI Read-Only Smoke Test (REAL_OCI_SMOKE=1)', () => {
  it(
    'verifies pure WebCrypto OCI signing against real account (read-only, sanitized output)',
    async () => {
      const cfgPath = expandHome(process.env.REAL_OCI_CONFIG || '~/.oci/config');
      const targetProfile = (process.env.REAL_OCI_PROFILE || 'DEFAULT').trim();
      const rawCfg = fs.readFileSync(cfgPath, 'utf8');
      const profiles = parseOciConfigText(rawCfg);

      const chosen =
        profiles.find(
          (p) => p.name.toLowerCase() === targetProfile.toLowerCase() && p.complete,
        ) ?? profiles.find((p) => p.complete);

      expect(chosen, 'no complete profile found in local OCI config').toBeDefined();
      expect(chosen!.keyFile, 'profile missing key_file').toBeTruthy();

      const keyPath = path.isAbsolute(expandHome(chosen!.keyFile))
        ? expandHome(chosen!.keyFile)
        : path.resolve(path.dirname(cfgPath), expandHome(chosen!.keyFile));
      const privateKeyPem = fs.readFileSync(keyPath, 'utf8');

      const client = new OciClient({
        tenancyOcid: chosen!.tenancy,
        userOcid: chosen!.user,
        fingerprint: chosen!.fingerprint,
        region: chosen!.region,
        privateKeyPem,
      });

      const quota = await fetchAccountQuotaItems(client, {
        tenancy_ocid: client.tenancyOcid, compartment_ocid: '',
      }, 'ap-singapore-1');
      expect(quota.map(q => q.key)).toEqual(['ocpu', 'memory', 'micro', 'block']);
      for (const item of quota) {
        expect(item.known && Number.isFinite(item.used) && Number.isFinite(item.limit), item.key).toBe(true);
      }
      console.info('Singapore quota', quota.map(q => q.key + '=' + q.used + '/' + q.limit).join(' '));

      // 1. Tenancy (read-only)
      const tenancy = await getTenancy(client);
      expect(Boolean(tenancy?.id)).toBe(true);

      // 2. Region Subscriptions (read-only)
      const regions = await listRegionSubscriptions(client);
      expect(regions.length).toBeGreaterThanOrEqual(1);

      // 3. Instances (read-only)
      const instances = await listInstances(client, { limit: 50 });
      expect(Array.isArray(instances)).toBe(true);

      // 4. NLB list via verified network-load-balancer-api.{region}.oci.oraclecloud.com (read-only)
      const nlbs = await listNetworkLoadBalancers(client);
      expect(Array.isArray(nlbs)).toBe(true);

      // 5. Monitoring 1m & 5m VCN traffic (read-only)
      const now = new Date();
      const metrics1m = await summarizeMetrics(client, {
        namespace: NAMESPACE_VCN,
        query: 'VnicToNetworkBytes[1m].sum()',
        startTime: new Date(now.getTime() - 10 * 60 * 1000),
        endTime: now,
        resolution: '1m',
      });
      const metrics5m = await summarizeMetrics(client, {
        namespace: NAMESPACE_VCN,
        query: 'VnicToNetworkBytes[5m].sum()',
        startTime: new Date(now.getTime() - 30 * 60 * 1000),
        endTime: now,
        resolution: '5m',
      });
      expect(Array.isArray(metrics1m)).toBe(true);
      expect(Array.isArray(metrics5m)).toBe(true);

      // 6. 23-item permsvc check with subrequestBudget <= 30 (read-only)
      const permReport = await checkPermissions(client, { subrequestBudget: 30 });
      expect(permReport.items).toHaveLength(23);
      expect(permReport.subrequestsUsed).toBeLessThanOrEqual(30);

      const statusOf = (key: string) =>
        permReport.items.find((i) => i.key === key)?.status ?? 'missing';

      // Strictly sanitized summary log (no OCIDs, names, IPs, emails, or key paths)
      console.info(
        `[REAL_OCI_SMOKE PASS] region=${chosen!.region} regions=${regions.length} instances=${instances.length} nlbs=${nlbs.length} metrics1mSeries=${metrics1m.length} metrics5mSeries=${metrics5m.length} perms=${permReport.summary.allowed}/${permReport.summary.total} (denied=${permReport.summary.denied}, unknown=${permReport.summary.unknown}, policy=${permReport.policy}, subrequests=${permReport.subrequestsUsed}/${permReport.subrequestBudget}, nlb=${statusOf('nlb')}, monitoring=${statusOf('monitoring')}, identity_domains=${statusOf('identity_domains')})`,
      );
    },
    60_000,
  );
});
