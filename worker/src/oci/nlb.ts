import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';

export interface OciNlbIpAddress {
  ipAddress: string;
  isPublic: boolean;
  ipVersion?: string;
}

export interface OciNlbHealthChecker {
  protocol: string;
  port: number;
  intervalInMillis?: number;
  timeoutInMillis?: number;
  retries?: number;
}

export interface OciNlbBackend {
  name?: string;
  targetId?: string;
  ipAddress?: string;
  port: number;
  weight?: number;
  isBackup?: boolean;
  isDrain?: boolean;
  isOffline?: boolean;
}

export interface OciNlbBackendSet {
  name?: string;
  policy: string;
  isPreserveSource: boolean;
  isFailOpen: boolean;
  healthChecker?: OciNlbHealthChecker;
  backends?: OciNlbBackend[];
}

export interface OciNlbListener {
  name: string;
  defaultBackendSetName: string;
  protocol: string;
  port: number;
  ipVersion?: string;
}

export interface OciNetworkLoadBalancerSummary {
  id: string;
  compartmentId: string;
  displayName: string;
  lifecycleState: string;
  subnetId: string;
  isPrivate: boolean;
  ipAddresses?: OciNlbIpAddress[];
  listeners?: Record<string, OciNlbListener>;
  backendSets?: Record<string, OciNlbBackendSet>;
  timeCreated: string;
}

export interface OciNetworkLoadBalancer extends OciNetworkLoadBalancerSummary {
  lifecycleDetails?: string;
  isPreserveSourceDestination?: boolean;
}

export interface CreateNetworkLoadBalancerRequest {
  compartmentId?: string;
  displayName: string;
  subnetId: string;
  isPrivate: boolean;
  isPreserveSourceDestination?: boolean;
  listeners?: Record<string, OciNlbListener>;
  backendSets?: Record<string, OciNlbBackendSet>;
}

export interface OciNlbWorkRequest {
  id: string;
  operationType: string;
  status: string;
  compartmentId: string;
  percentComplete: number;
  resources?: Array<{
    entityType: string;
    actionType: string;
    identifier: string;
    entityUri?: string;
  }>;
}

export async function listNetworkLoadBalancers(
  client: OciClient,
  region?: string,
  compartmentId?: string,
): Promise<OciNetworkLoadBalancerSummary[]> {
  return client.listPages<OciNetworkLoadBalancerSummary>(
    {
      method: 'GET',
      service: OCI_SERVICES.nlb,
      path: '/networkLoadBalancers',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
      },
    },
    { maxPages: 20 },
  );
}

export async function listNetworkLoadBalancersLimit(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  limit = 1,
): Promise<OciNetworkLoadBalancerSummary[]> {
  const resp = await client.request<{ items?: OciNetworkLoadBalancerSummary[] }>({
    method: 'GET',
    service: OCI_SERVICES.nlb,
    path: '/networkLoadBalancers',
    region,
    query: {
      compartmentId: compartmentId || client.tenancyOcid,
      limit: Math.max(1, limit),
    },
  });
  return Array.isArray(resp.data?.items) ? resp.data.items : [];
}

export async function getNetworkLoadBalancer(
  client: OciClient,
  region: string | undefined,
  nlbId: string,
): Promise<OciNetworkLoadBalancer> {
  const resp = await client.request<OciNetworkLoadBalancer>({
    method: 'GET',
    service: OCI_SERVICES.nlb,
    path: `/networkLoadBalancers/${encodeURIComponent(nlbId)}`,
    region,
  });
  return resp.data;
}

export async function createNetworkLoadBalancer(
  client: OciClient,
  region: string | undefined,
  req: CreateNetworkLoadBalancerRequest,
): Promise<{ nlb: OciNetworkLoadBalancer; workRequestId: string }> {
  const resp = await client.request<OciNetworkLoadBalancer>({
    method: 'POST',
    service: OCI_SERVICES.nlb,
    path: '/networkLoadBalancers',
    region,
    body: {
      ...req,
      compartmentId: req.compartmentId || client.tenancyOcid,
    },
  });
  return {
    nlb: resp.data,
    workRequestId: resp.opcWorkRequestId,
  };
}

export async function deleteNetworkLoadBalancer(
  client: OciClient,
  region: string | undefined,
  nlbId: string,
): Promise<{ workRequestId: string }> {
  const resp = await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.nlb,
    path: `/networkLoadBalancers/${encodeURIComponent(nlbId)}`,
    region,
  });
  return { workRequestId: resp.opcWorkRequestId };
}

export async function getNlbWorkRequest(
  client: OciClient,
  region: string | undefined,
  workRequestId: string,
): Promise<OciNlbWorkRequest> {
  const resp = await client.request<OciNlbWorkRequest>({
    method: 'GET',
    service: OCI_SERVICES.nlb,
    path: `/workRequests/${encodeURIComponent(workRequestId)}`,
    region,
  });
  return resp.data;
}
