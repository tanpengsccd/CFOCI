import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';
import { isOciApiError } from './errors';

export const PUBLIC_IP_EPHEMERAL = 'EPHEMERAL';
export const PUBLIC_IP_RESERVED = 'RESERVED';

export interface OciVcn {
  id: string;
  compartmentId: string;
  displayName: string;
  cidrBlock: string;
  cidrBlocks?: string[];
  ipv6CidrBlocks?: string[];
  defaultRouteTableId?: string;
  defaultSecurityListId?: string;
  defaultDhcpOptionsId?: string;
  dnsLabel?: string;
  lifecycleState: string;
  timeCreated?: string;
  region?: string;
}

export interface OciSubnet {
  id: string;
  compartmentId: string;
  vcnId: string;
  displayName: string;
  cidrBlock: string;
  ipv6CidrBlock?: string;
  ipv6CidrBlocks?: string[];
  availabilityDomain?: string;
  routeTableId?: string;
  securityListIds?: string[];
  prohibitPublicIpOnVnic?: boolean;
  dnsLabel?: string;
  lifecycleState: string;
  timeCreated?: string;
}

export interface OciInternetGateway {
  id: string;
  compartmentId: string;
  vcnId: string;
  displayName: string;
  isEnabled: boolean;
  lifecycleState: string;
}

export interface OciRouteRule {
  destination: string;
  destinationType?: string;
  networkEntityId: string;
  description?: string;
  routeType?: string;
}

export interface OciRouteTable {
  id: string;
  compartmentId: string;
  vcnId: string;
  displayName: string;
  routeRules: OciRouteRule[];
  lifecycleState: string;
  etag?: string;
}

export interface OciPortRange {
  min: number;
  max: number;
}

export interface OciProtocolPortOptions {
  destinationPortRange?: OciPortRange;
  sourcePortRange?: OciPortRange;
}

export interface OciIcmpOptions {
  type: number;
  code?: number;
}

export interface OciIngressSecurityRule {
  protocol: string;
  source: string;
  sourceType?: string;
  isStateless?: boolean;
  tcpOptions?: OciProtocolPortOptions;
  udpOptions?: OciProtocolPortOptions;
  icmpOptions?: OciIcmpOptions;
  description?: string;
}

export interface OciEgressSecurityRule {
  protocol: string;
  destination: string;
  destinationType?: string;
  isStateless?: boolean;
  tcpOptions?: OciProtocolPortOptions;
  udpOptions?: OciProtocolPortOptions;
  icmpOptions?: OciIcmpOptions;
  description?: string;
}

export interface OciSecurityList {
  id: string;
  compartmentId: string;
  vcnId: string;
  displayName: string;
  ingressSecurityRules: OciIngressSecurityRule[];
  egressSecurityRules: OciEgressSecurityRule[];
  lifecycleState: string;
  etag?: string;
}

export interface OciVnic {
  id: string;
  compartmentId: string;
  subnetId: string;
  displayName: string;
  privateIp: string;
  publicIp?: string;
  hostnameLabel?: string;
  isPrimary: boolean;
  macAddress?: string;
  lifecycleState: string;
  nsgIds?: string[];
  ipv6Addresses?: string[];
}

export interface OciPrivateIp {
  id: string;
  vnicId: string;
  subnetId: string;
  displayName?: string;
  hostnameLabel?: string;
  ipAddress: string;
  isPrimary: boolean;
  compartmentId: string;
}

export interface OciPublicIp {
  id: string;
  etag?: string;
  compartmentId: string;
  displayName?: string;
  ipAddress: string;
  lifetime: string;
  scope: string;
  privateIpId?: string;
  lifecycleState: string;
  assignedEntityId?: string;
}

export interface OciIpv6 {
  id: string;
  vnicId: string;
  subnetId: string;
  ipAddress: string;
  compartmentId: string;
  lifecycleState: string;
  timeCreated?: string;
}

/* ---- VCN ---- */

export async function listVcns(
  client: OciClient,
  region?: string,
  compartmentId?: string,
): Promise<OciVcn[]> {
  const resolvedRegion = client.resolveRegion(region);
  const all = await client.listPages<OciVcn>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/vcns',
      region: resolvedRegion,
      query: { compartmentId: compartmentId || client.tenancyOcid, limit: 100 },
    },
    { maxPages: 20 },
  );
  return all.map((v) => ({ ...v, region: resolvedRegion }));
}

export async function listVcnsLimit(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  limit = 1,
): Promise<OciVcn[]> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciVcn[]>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: '/vcns',
    region: resolvedRegion,
    query: { compartmentId: compartmentId || client.tenancyOcid, limit: Math.max(1, limit) },
  });
  const list = Array.isArray(resp.data) ? resp.data : [];
  return list.map((v) => ({ ...v, region: resolvedRegion }));
}

export async function getVcn(
  client: OciClient,
  region: string | undefined,
  vcnId: string,
): Promise<OciVcn> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciVcn>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/vcns/${encodeURIComponent(vcnId)}`,
    region: resolvedRegion,
  });
  return { ...resp.data, region: resolvedRegion };
}

export async function createVcn(
  client: OciClient,
  region: string | undefined,
  req: {
    compartmentId?: string;
    cidrBlock: string;
    displayName?: string;
    dnsLabel?: string;
    isIpv6Enabled?: boolean;
  },
): Promise<OciVcn> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciVcn>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/vcns',
    region: resolvedRegion,
    body: { ...req, compartmentId: req.compartmentId || client.tenancyOcid },
  });
  return { ...resp.data, region: resolvedRegion };
}

export async function deleteVcn(
  client: OciClient,
  region: string | undefined,
  vcnId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/vcns/${encodeURIComponent(vcnId)}`,
    region,
  });
}

export async function addVcnIpv6Cidr(
  client: OciClient,
  region: string | undefined,
  vcnId: string,
): Promise<void> {
  await client.request<void>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: `/vcns/${encodeURIComponent(vcnId)}/actions/addIpv6Cidr`,
    region,
    body: { isOracleGuaAllocationEnabled: true },
  });
}

/* ---- Subnets ---- */

export async function listSubnets(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  vcnId?: string,
): Promise<OciSubnet[]> {
  return client.listPages<OciSubnet>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/subnets',
      region,
      query: { compartmentId: compartmentId || client.tenancyOcid, limit: 100, vcnId },
    },
    { maxPages: 20 },
  );
}

export async function getSubnet(
  client: OciClient,
  region: string | undefined,
  subnetId: string,
): Promise<OciSubnet> {
  const resp = await client.request<OciSubnet>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/subnets/${encodeURIComponent(subnetId)}`,
    region,
  });
  return resp.data;
}

export async function createSubnet(
  client: OciClient,
  region: string | undefined,
  req: {
    compartmentId?: string;
    vcnId: string;
    cidrBlock: string;
    displayName?: string;
    dnsLabel?: string;
    availabilityDomain?: string;
    routeTableId?: string;
    securityListIds?: string[];
    prohibitPublicIpOnVnic?: boolean;
  },
): Promise<OciSubnet> {
  const resp = await client.request<OciSubnet>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/subnets',
    region,
    body: { ...req, compartmentId: req.compartmentId || client.tenancyOcid },
  });
  return resp.data;
}

export async function deleteSubnet(
  client: OciClient,
  region: string | undefined,
  subnetId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/subnets/${encodeURIComponent(subnetId)}`,
    region,
  });
}

export async function addSubnetIpv6Cidr(
  client: OciClient,
  region: string | undefined,
  subnetId: string,
  ipv6CidrBlock?: string,
): Promise<void> {
  await client.request<void>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: `/subnets/${encodeURIComponent(subnetId)}/actions/addIpv6Cidr`,
    region,
    body: ipv6CidrBlock ? { ipv6CidrBlock } : {},
  });
}

/* ---- Gateways & Route Tables ---- */

export async function listInternetGateways(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  vcnId?: string,
): Promise<OciInternetGateway[]> {
  return client.listPages<OciInternetGateway>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/internetGateways',
      region,
      query: { compartmentId: compartmentId || client.tenancyOcid, limit: 100, vcnId },
    },
    { maxPages: 20 },
  );
}

export async function createInternetGateway(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  vcnId: string,
  displayName?: string,
): Promise<OciInternetGateway> {
  const resp = await client.request<OciInternetGateway>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/internetGateways',
    region,
    body: {
      compartmentId: compartmentId || client.tenancyOcid,
      vcnId,
      isEnabled: true,
      ...(displayName ? { displayName } : {}),
    },
  });
  return resp.data;
}

export async function getRouteTable(
  client: OciClient,
  region: string | undefined,
  routeTableId: string,
): Promise<OciRouteTable> {
  const resp = await client.request<OciRouteTable>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/routeTables/${encodeURIComponent(routeTableId)}`,
    region,
  });
  return { ...resp.data, etag: resp.etag };
}

export async function updateRouteTable(
  client: OciClient,
  region: string | undefined,
  routeTableId: string,
  routeRules: OciRouteRule[],
  ifMatch?: string,
): Promise<OciRouteTable> {
  const headers = ifMatch?.trim() ? { 'If-Match': ifMatch.trim() } : undefined;
  const resp = await client.request<OciRouteTable>({
    method: 'PUT',
    service: OCI_SERVICES.core,
    path: `/routeTables/${encodeURIComponent(routeTableId)}`,
    region,
    headers,
    body: { routeRules: routeRules ?? [] },
    noConflictRetry: Boolean(headers),
  });
  return { ...resp.data, etag: resp.etag };
}

/* ---- Security Lists ---- */

export async function listSecurityLists(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  vcnId?: string,
): Promise<OciSecurityList[]> {
  return client.listPages<OciSecurityList>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/securityLists',
      region,
      query: { compartmentId: compartmentId || client.tenancyOcid, limit: 100, vcnId },
    },
    { maxPages: 20 },
  );
}

export async function getSecurityList(
  client: OciClient,
  region: string | undefined,
  securityListId: string,
): Promise<OciSecurityList> {
  const resp = await client.request<OciSecurityList>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/securityLists/${encodeURIComponent(securityListId)}`,
    region,
  });
  return { ...resp.data, etag: resp.etag };
}

export async function updateSecurityList(
  client: OciClient,
  region: string | undefined,
  securityListId: string,
  ingressSecurityRules: OciIngressSecurityRule[],
  egressSecurityRules: OciEgressSecurityRule[],
  ifMatch?: string,
): Promise<OciSecurityList> {
  const headers = ifMatch?.trim() ? { 'If-Match': ifMatch.trim() } : undefined;
  const resp = await client.request<OciSecurityList>({
    method: 'PUT',
    service: OCI_SERVICES.core,
    path: `/securityLists/${encodeURIComponent(securityListId)}`,
    region,
    headers,
    body: {
      ingressSecurityRules: ingressSecurityRules ?? [],
      egressSecurityRules: egressSecurityRules ?? [],
    },
    noConflictRetry: Boolean(headers),
  });
  return { ...resp.data, etag: resp.etag };
}

/* ---- VNIC, Private IPs, Public IPs & IPv6 ---- */

export async function getVnic(
  client: OciClient,
  region: string | undefined,
  vnicId: string,
): Promise<OciVnic> {
  const resp = await client.request<OciVnic>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/vnics/${encodeURIComponent(vnicId)}`,
    region,
  });
  return resp.data;
}

export async function getPrivateIp(
  client: OciClient,
  region: string | undefined,
  privateIpId: string,
): Promise<OciPrivateIp> {
  const resp = await client.request<OciPrivateIp>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/privateIps/${encodeURIComponent(privateIpId)}`,
    region,
  });
  return resp.data;
}

export async function listPrivateIps(
  client: OciClient,
  region: string | undefined,
  vnicId: string,
): Promise<OciPrivateIp[]> {
  return client.listPages<OciPrivateIp>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/privateIps',
      region,
      query: { vnicId, limit: 100 },
    },
    { maxPages: 20 },
  );
}

export async function createPrivateIp(
  client: OciClient,
  region: string | undefined,
  req: {
    vnicId: string;
    displayName?: string;
    hostnameLabel?: string;
    ipAddress?: string;
  },
): Promise<OciPrivateIp> {
  const resp = await client.request<OciPrivateIp>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/privateIps',
    region,
    body: req,
    noConflictRetry: true,
  });
  return resp.data;
}

export async function deletePrivateIp(
  client: OciClient,
  region: string | undefined,
  privateIpId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/privateIps/${encodeURIComponent(privateIpId)}`,
    region,
    noConflictRetry: true,
  });
}

export async function getPublicIpByPrivateIp(
  client: OciClient,
  region: string | undefined,
  privateIpId: string,
): Promise<OciPublicIp | null> {
  try {
    const resp = await client.request<OciPublicIp>({
      method: 'POST',
      service: OCI_SERVICES.core,
      path: '/publicIps/actions/getByPrivateIpId',
      region,
      body: { privateIpId },
    });
    return resp.data;
  } catch (err) {
    if (isOciApiError(err) && err.status === 404) {
      return null;
    }
    throw err;
  }
}

export async function listPublicIps(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  scope: 'REGION' | 'AVAILABILITY_DOMAIN',
  availabilityDomain?: string,
): Promise<OciPublicIp[]> {
  return client.listPages<OciPublicIp>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/publicIps',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        scope,
        limit: 100,
        availabilityDomain,
      },
    },
    { maxPages: 20 },
  );
}

export async function getPublicIp(
  client: OciClient,
  region: string | undefined,
  publicIpId: string,
): Promise<OciPublicIp> {
  const resp = await client.request<OciPublicIp>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/publicIps/${encodeURIComponent(publicIpId)}`,
    region,
  });
  return { ...resp.data, etag: resp.etag };
}

export async function createPublicIp(
  client: OciClient,
  region: string | undefined,
  req: {
    compartmentId?: string;
    lifetime: 'EPHEMERAL' | 'RESERVED';
    privateIpId?: string;
    displayName?: string;
  },
): Promise<OciPublicIp> {
  const body: Record<string, unknown> = {
    compartmentId: req.compartmentId || client.tenancyOcid,
    lifetime: req.lifetime,
  };
  if (req.privateIpId) body.privateIpId = req.privateIpId;
  if (req.displayName) body.displayName = req.displayName;
  const resp = await client.request<OciPublicIp>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/publicIps',
    region,
    body,
    noConflictRetry: true,
  });
  return resp.data;
}

export async function updatePublicIp(
  client: OciClient,
  region: string | undefined,
  publicIpId: string,
  req: { displayName?: string; privateIpId?: string },
): Promise<OciPublicIp> {
  const resp = await client.request<OciPublicIp>({
    method: 'PUT',
    service: OCI_SERVICES.core,
    path: `/publicIps/${encodeURIComponent(publicIpId)}`,
    region,
    body: req,
    noConflictRetry: true,
  });
  return resp.data;
}

export async function deletePublicIp(
  client: OciClient,
  region: string | undefined,
  publicIpId: string,
  ifMatch?: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/publicIps/${encodeURIComponent(publicIpId)}`,
    region,
    headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
    noConflictRetry: true,
  });
}

export async function listIpv6s(
  client: OciClient,
  region: string | undefined,
  vnicId: string,
): Promise<OciIpv6[]> {
  return client.listPages<OciIpv6>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/ipv6',
      region,
      query: { vnicId, limit: 100 },
    },
    { maxPages: 20 },
  );
}

export async function createIpv6(
  client: OciClient,
  region: string | undefined,
  vnicId: string,
): Promise<OciIpv6> {
  const resp = await client.request<OciIpv6>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/ipv6',
    region,
    body: { vnicId },
  });
  return resp.data;
}

export async function deleteIpv6(
  client: OciClient,
  region: string | undefined,
  ipv6Id: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/ipv6/${encodeURIComponent(ipv6Id)}`,
    region,
  });
}
