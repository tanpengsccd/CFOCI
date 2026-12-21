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
      availabilityDomain,
    },
  });
  return resp.data;
}
