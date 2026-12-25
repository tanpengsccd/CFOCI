import { listAvailabilityDomains } from './identity';
import { isOciApiError } from './errors';
import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';

export const LIMIT_SERVICE_COMPUTE = 'compute';
export const LIMIT_SERVICE_BLOCK_STORAGE = 'block-storage';
export const LIMIT_SERVICE_VCN = 'vcn';

export const LIMIT_ARM_CORES = 'standard-a1-core-regional-count';
export const LIMIT_ARM_MEMORY = 'standard-a1-memory-regional-count';
export const LIMIT_E2_MICRO_VMS = 'vm-standard-e2-1-micro-count';
export const LIMIT_STORAGE_GB = 'total-free-storage-gb-regional';
export const LIMIT_VCN_COUNT = 'vcn-count';

export interface OciLimitValue {
  name: string;
  scopeType: 'GLOBAL' | 'REGION' | 'AD' | string;
  availabilityDomain?: string;
  value: number;
}

export interface OciLimitDefinition {
  name: string;
  serviceName: string;
  description?: string;
  scopeType: string;
  areQuotasSupported?: boolean;
  isResourceAvailabilitySupported?: boolean;
}

export interface OciResourceAvailability {
  used?: number | null;
  available?: number | null;
  fractionalUsage?: number | null;
  fractionalAvailability?: number | null;
  effectiveQuotaValue?: number | null;
}

export async function listLimitValues(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  serviceName: string,
  limitName?: string,
): Promise<OciLimitValue[]> {
  return client.listPages<OciLimitValue>(
    {
      method: 'GET',
      service: OCI_SERVICES.limits,
      path: '/limitValues',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        serviceName,
        name: limitName,
        limit: 100,
      },
    },
    { maxPages: 20 },
  );
}

export async function listLimitValuesLimit(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  serviceName: string,
  limitName?: string,
  limit = 1,
): Promise<OciLimitValue[]> {
  const resp = await client.request<OciLimitValue[]>({
    method: 'GET',
    service: OCI_SERVICES.limits,
    path: '/limitValues',
    region,
    query: {
      compartmentId: compartmentId || client.tenancyOcid,
      serviceName,
      name: limitName,
      limit: Math.max(1, limit),
    },
  });
  return Array.isArray(resp.data) ? resp.data : [];
}

export async function listLimitDefinitions(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  serviceName: string,
): Promise<OciLimitDefinition[]> {
  return client.listPages<OciLimitDefinition>(
    {
      method: 'GET',
      service: OCI_SERVICES.limits,
      path: '/limitDefinitions',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        serviceName,
        limit: 100,
      },
    },
    { maxPages: 20 },
  );
}

export async function getResourceAvailability(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  serviceName: string,
  limitName: string,
  availabilityDomain?: string,
): Promise<OciResourceAvailability> {
  const resp = await client.request<OciResourceAvailability>({
    method: 'GET',
    service: OCI_SERVICES.limits,
    path: `/services/${encodeURIComponent(serviceName)}/limits/${encodeURIComponent(limitName)}/resourceAvailability`,
    region,
    query: {
      compartmentId: compartmentId || client.tenancyOcid,
      ...(availabilityDomain ? { availabilityDomain } : {}),
    },
  });
  return resp.data;
}

export interface ScopedQuotaOptions {
  /** 可选复用当前区域已发现的可用域列表，避免同一探测轮次重复调用 listAvailabilityDomains */
  availabilityDomains?: string[];
  /** 可选由调用方提供的区域可用域惰性解析器（便于多指标共享同一查询结果） */
  resolveAvailabilityDomains?: () => Promise<string[]>;
}

// 每次区域盘点独立发现作用域，禁止跨区域复用 AD 名称。
export async function getScopedQuota(
  client: OciClient,
  region: string,
  compartment: string,
  service: string,
  name: string,
  opts?: ScopedQuotaOptions,
) {
  async function read() {
    const values = (await listLimitValues(client, region, compartment, service, name))
      .filter(row => row.name === name);
    const scope = values[0]?.scopeType;
    if (!scope || !['AD', 'GLOBAL', 'REGION'].includes(scope) || values.some(v => v.scopeType !== scope)) {
      throw new Error('OCI 未返回一致的限额作用域');
    }
    let domains: Array<string | undefined>;
    if (scope === 'AD') {
      const provided = (opts?.availabilityDomains ?? []).map(ad => ad.trim()).filter(Boolean);
      const rawDomains = provided.length > 0
        ? provided
        : opts?.resolveAvailabilityDomains
          ? await opts.resolveAvailabilityDomains()
          : (await listAvailabilityDomains(client, region, client.tenancyOcid)).map(ad => ad.name?.trim()).filter(Boolean);
      domains = [...new Set(rawDomains.map(ad => ad.trim()).filter(Boolean))];
    } else {
      domains = [undefined];
    }
    if (!domains.length) throw new Error('OCI 未返回可用域');
    const parts = await Promise.all(domains.map(async domain => {
      const av = await getResourceAvailability(client, region, compartment, service, name, domain);
      const used = av.used ?? av.fractionalUsage;
      const available = av.available ?? av.fractionalAvailability;
      const limit = av.effectiveQuotaValue ?? (used != null && available != null
        ? used + available : values.find(v => !domain || v.availabilityDomain === domain)?.value);
      if (used == null || limit == null) throw new Error('OCI 未返回完整用量');
      return { used, limit };
    }));
    return parts.reduce((a, b) => ({ used: a.used + b.used, limit: a.limit + b.limit }));
  }
  try {
    return await read();
  } catch (err) {
    if (!isOciApiError(err) || err.status !== 400 || err.code !== 'InvalidParameter' ||
        !/availabilityDomain/i.test(err.message)) throw err;
    return read();
  }
}
