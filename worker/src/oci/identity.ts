import type { OciClient } from './client';
import { OCI_SERVICES, normalizeRegion } from './endpoints';

export interface OciUser {
  id: string;
  compartmentId: string;
  name: string;
  description?: string;
  email?: string;
  lifecycleState: string;
  timeCreated: string;
}

export interface OciTenancy {
  id: string;
  name: string;
  description?: string;
  homeRegionKey?: string;
  upiIdcsCompatibilityLayerEndpoint?: string;
}

export interface OciRegionSubscription {
  regionKey: string;
  regionName: string;
  status: string;
  isHomeRegion: boolean;
}

export interface OciCompartment {
  id: string;
  compartmentId: string;
  name: string;
  description?: string;
  lifecycleState: string;
  timeCreated: string;
}

export interface OciAvailabilityDomain {
  id: string;
  name: string;
  compartmentId: string;
}

export interface OciPolicy {
  id: string;
  compartmentId: string;
  name: string;
  statements: string[];
  lifecycleState: string;
}

export interface OciGroup {
  id: string;
  name: string;
}

export interface OciUserGroupMembership {
  groupId: string;
  userId: string;
  lifecycleState?: string;
}

export interface OciDomain {
  id: string;
  displayName: string;
  description?: string;
  url: string;
  homeRegionUrl?: string;
  homeRegion?: string;
  type?: string;
  licenseType?: string;
  lifecycleState: string;
}

export interface OciSubscription {
  id: string;
  name?: string;
  serviceName?: string;
  classicSubscriptionId?: string;
  paymentModel?: string | null;
  lifecycleState: string;
  timeCreated?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}

export interface OciAuditEvent {
  eventType: string;
  cloudEventsVersion: string;
  eventTypeVersion: string;
  source: string;
  eventId: string;
  eventTime: string;
  contentType: string;
  data: Record<string, unknown>;
}

export interface ListAuditEventsOptions {
  region?: string;
  compartmentId?: string;
  startTime: Date | string;
  endTime: Date | string;
  page?: string;
}

export interface AuditEventsPage {
  events: OciAuditEvent[];
  nextPage: string;
  opcRequestId: string;
}

export function getDomainEndpoint(domain: OciDomain): string {
  return domain.url || domain.homeRegionUrl || '';
}

export async function getUser(client: OciClient, userOcid: string): Promise<OciUser> {
  const resp = await client.request<OciUser>({
    method: 'GET',
    service: OCI_SERVICES.identity,
    path: `/users/${encodeURIComponent(userOcid)}`,
  });
  return resp.data;
}

export async function getCurrentUser(client: OciClient): Promise<OciUser> {
  return getUser(client, client.userOcid);
}

export async function getTenancy(client: OciClient): Promise<OciTenancy> {
  const resp = await client.request<OciTenancy>({
    method: 'GET',
    service: OCI_SERVICES.identity,
    path: `/tenancies/${encodeURIComponent(client.tenancyOcid)}`,
  });
  return resp.data;
}

export async function listRegionSubscriptions(
  client: OciClient,
): Promise<OciRegionSubscription[]> {
  const resp = await client.request<OciRegionSubscription[]>({
    method: 'GET',
    service: OCI_SERVICES.identity,
    path: `/tenancies/${encodeURIComponent(client.tenancyOcid)}/regionSubscriptions`,
  });
  return Array.isArray(resp.data) ? resp.data : [];
}

async function listCompartmentsInternal(
  client: OciClient,
  compartmentOcid: string | undefined,
  subtree: boolean,
): Promise<OciCompartment[]> {
  const compId = compartmentOcid || client.tenancyOcid;
  return client.listPages<OciCompartment>(
    {
      method: 'GET',
      service: OCI_SERVICES.identity,
      path: '/compartments',
      query: {
        compartmentId: compId,
        limit: 100,
        lifecycleState: 'ACTIVE',
        ...(subtree ? { compartmentIdInSubtree: 'true', accessLevel: 'ANY' } : {}),
      },
    },
    { maxPages: 50 },
  );
}

/** 仅返回直接子分区（permsvc 依赖该语义判断是否为根分区直接下级） */
export async function listCompartments(
  client: OciClient,
  compartmentOcid?: string,
): Promise<OciCompartment[]> {
  return listCompartmentsInternal(client, compartmentOcid, false);
}

/** 递归返回指定分区下的全部活跃子分区 */
export async function listAllCompartments(
  client: OciClient,
  compartmentOcid?: string,
): Promise<OciCompartment[]> {
  return listCompartmentsInternal(client, compartmentOcid, true);
}

export async function listAvailabilityDomains(
  client: OciClient,
  region?: string,
  compartmentOcid?: string,
): Promise<OciAvailabilityDomain[]> {
  const resp = await client.request<OciAvailabilityDomain[]>({
    method: 'GET',
    service: OCI_SERVICES.identity,
    path: '/availabilityDomains',
    region,
    query: {
      compartmentId: compartmentOcid || client.tenancyOcid,
    },
  });
  return Array.isArray(resp.data) ? resp.data : [];
}

export async function listPolicies(
  client: OciClient,
  compartmentId?: string,
): Promise<OciPolicy[]> {
  return client.listPages<OciPolicy>(
    {
      method: 'GET',
      service: OCI_SERVICES.identity,
      path: '/policies',
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
      },
    },
    { maxPages: 20 },
  );
}

export async function listUserGroupMemberships(
  client: OciClient,
): Promise<OciUserGroupMembership[]> {
  return client.listPages<OciUserGroupMembership>(
    {
      method: 'GET',
      service: OCI_SERVICES.identity,
      path: '/userGroupMemberships',
      query: {
        compartmentId: client.tenancyOcid,
        userId: client.userOcid,
        limit: 100,
      },
    },
    { maxPages: 10 },
  );
}

export async function listGroups(client: OciClient): Promise<OciGroup[]> {
  return client.listPages<OciGroup>(
    {
      method: 'GET',
      service: OCI_SERVICES.identity,
      path: '/groups',
      query: {
        compartmentId: client.tenancyOcid,
        limit: 100,
      },
    },
    { maxPages: 20 },
  );
}

export async function listDomains(
  client: OciClient,
  region?: string,
  compartmentId?: string,
): Promise<OciDomain[]> {
  return client.listPages<OciDomain>(
    {
      method: 'GET',
      service: OCI_SERVICES.identity,
      path: '/domains',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        lifecycleState: 'ACTIVE',
        limit: 100,
      },
    },
    { maxPages: 20 },
  );
}

export async function listDomainsLimit(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  limit = 1,
): Promise<OciDomain[]> {
  const resp = await client.request<OciDomain[]>({
    method: 'GET',
    service: OCI_SERVICES.identity,
    path: '/domains',
    region,
    query: {
      compartmentId: compartmentId || client.tenancyOcid,
      lifecycleState: 'ACTIVE',
      limit: Math.max(1, limit),
    },
  });
  return Array.isArray(resp.data) ? resp.data : [];
}

export async function listSubscriptions(
  client: OciClient,
  region?: string,
): Promise<OciSubscription[]> {
  const resp = await client.request<{ items?: OciSubscription[] }>({
    method: 'GET',
    service: OCI_SERVICES.organizations,
    path: '/subscriptions',
    region,
    query: {
      compartmentId: client.tenancyOcid,
    },
  });
  return Array.isArray(resp.data?.items) ? resp.data.items : [];
}

export function pickPrimarySubscription(subs: OciSubscription[]): OciSubscription | null {
  if (subs.length === 0) {
    return null;
  }
  const rank = (s: OciSubscription): number => {
    if (s.lifecycleState !== 'ACTIVE') return 0;
    if (!s.paymentModel) return 1;
    if (s.serviceName === 'CLOUDCM') return 3;
    return 2;
  };
  let best = subs[0]!;
  for (let i = 1; i < subs.length; i++) {
    if (rank(subs[i]!) > rank(best)) {
      best = subs[i]!;
    }
  }
  return best;
}

export async function listAuditEvents(
  client: OciClient,
  opts: ListAuditEventsOptions,
): Promise<AuditEventsPage> {
  const start = opts.startTime instanceof Date ? opts.startTime : new Date(opts.startTime);
  const end = opts.endTime instanceof Date ? opts.endTime : new Date(opts.endTime);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw new Error('oci: 审计查询时间范围无效');
  }
  const maxSpanMs = 31 * 24 * 60 * 60 * 1000;
  if (end.getTime() - start.getTime() > maxSpanMs) {
    throw new Error('oci: 单次审计日志查询时间跨度不能超过 31 天');
  }
  let region = opts.region?.trim() || '';
  if (region) {
    const norm = normalizeRegion(region);
    if (!norm) {
      throw new Error(`oci: 非法区域 "${opts.region}"`);
    }
    region = norm;
  }

  const resp = await client.request<OciAuditEvent[]>({
    method: 'GET',
    service: OCI_SERVICES.audit,
    path: '/auditEvents',
    region: region || undefined,
    query: {
      compartmentId: opts.compartmentId || client.tenancyOcid,
      startTime: start.toISOString(),
      endTime: end.toISOString(),
      ...(opts.page ? { page: opts.page.trim() } : {}),
    },
  });
  return {
    events: Array.isArray(resp.data) ? resp.data : [],
    nextPage: resp.nextPage,
    opcRequestId: resp.opcRequestId,
  };
}
