import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';

export type InstanceActionType = 'START' | 'STOP' | 'SOFTSTOP' | 'RESET' | 'SOFTRESET';

export const CAPACITY_AVAILABLE = 'AVAILABLE';
export const CAPACITY_OUT_OF_HOST = 'OUT_OF_HOST_CAPACITY';
export const CAPACITY_HARDWARE_NOT_SUPPORTED = 'HARDWARE_NOT_SUPPORTED';

export interface OciShapeConfig {
  ocpus?: number;
  memoryInGBs?: number;
  baselineOcpuUtilization?: string;
  processorDescription?: string;
  networkingBandwidthInGbps?: number;
  maxVnicAttachments?: number;
}

export interface OciSourceDetails {
  sourceType: string;
  imageId?: string;
  bootVolumeId?: string;
  bootVolumeSizeInGBs?: number;
  bootVolumeVpusPerGB?: number;
  isPreserveBootVolumeEnabled?: boolean;
}

export interface OciInstance {
  id: string;
  compartmentId: string;
  displayName: string;
  availabilityDomain: string;
  faultDomain?: string;
  shape: string;
  shapeConfig?: OciShapeConfig;
  lifecycleState: string;
  region: string;
  imageId?: string;
  timeCreated: string;
  metadata?: Record<string, string>;
  freeformTags?: Record<string, string>;
  sourceDetails?: OciSourceDetails;
}

export interface OciShape {
  shape: string;
  processorDescription?: string;
  ocpus: number;
  memoryInGBs: number;
  networkingBandwidthInGbps?: number;
  maxVnicAttachments?: number;
  isFlexible?: boolean;
  ocpuOptions?: { min: number; max: number };
  memoryOptions?: {
    minInGBs: number;
    maxInGBs: number;
    minPerOcpuInGBs: number;
    maxPerOcpuInGBs: number;
    defaultPerOcpuInGBs: number;
  };
  billingType?: string;
  baselineOcpuUtilizations?: string[];
}

export interface OciImage {
  id: string;
  compartmentId: string;
  displayName: string;
  operatingSystem: string;
  operatingSystemVersion: string;
  lifecycleState: string;
  timeCreated: string;
  sizeInMBs?: number;
}

export interface OciVnicAttachment {
  id: string;
  instanceId: string;
  vnicId: string;
  subnetId: string;
  availabilityDomain: string;
  lifecycleState: string;
  nicIndex: number;
  displayName?: string;
}

export interface OciCreateVnicDetails {
  subnetId: string;
  assignPublicIp?: boolean;
  assignIpv6Ip?: boolean;
  displayName?: string;
  hostnameLabel?: string;
  privateIp?: string;
}

export interface OciInstanceConsoleConnection {
  id: string;
  instanceId: string;
  compartmentId: string;
  lifecycleState: string;
  connectionString?: string;
  vncConnectionString?: string;
  serviceHostKeyFingerprint?: string;
  fingerprint?: string;
  freeformTags?: Record<string, string>;
}

export interface OciCapacityShapeRequest {
  instanceShape: string;
  instanceShapeConfig?: OciShapeConfig;
  faultDomain?: string;
}

export interface OciCapacityShapeAvailability {
  instanceShape: string;
  instanceShapeConfig?: OciShapeConfig;
  faultDomain?: string;
  availabilityStatus: string;
  availableCount?: number;
}

export interface OciCapacityReport {
  compartmentId: string;
  availabilityDomain: string;
  shapeAvailabilities: OciCapacityShapeAvailability[];
  timeCreated: string;
}

export interface ListInstancesOptions {
  compartmentId?: string;
  region?: string;
  availabilityDomain?: string;
  lifecycleState?: string;
  limit?: number;
  /** 若设置，仅拉取单页（例如权限探测 limit=1） */
  singlePage?: boolean;
}

export async function listInstances(
  client: OciClient,
  opts: ListInstancesOptions = {},
): Promise<OciInstance[]> {
  const region = client.resolveRegion(opts.region);
  const query = {
    compartmentId: opts.compartmentId || client.tenancyOcid,
    limit: opts.limit && opts.limit > 0 ? opts.limit : 100,
    availabilityDomain: opts.availabilityDomain,
    lifecycleState: opts.lifecycleState,
  };

  if (opts.singlePage) {
    const resp = await client.request<OciInstance[]>({
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/instances',
      region,
      query,
    });
    const list = Array.isArray(resp.data) ? resp.data : [];
    return list.map((inst) => ({ ...inst, region: inst.region || region }));
  }

  const all = await client.listPages<OciInstance>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/instances',
      region,
      query,
    },
    { maxPages: 50 },
  );
  return all.map((inst) => ({ ...inst, region: inst.region || region }));
}

export async function getInstance(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
): Promise<OciInstance> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciInstance>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/instances/${encodeURIComponent(instanceId)}`,
    region: resolvedRegion,
  });
  return { ...resp.data, region: resp.data.region || resolvedRegion };
}

export async function instanceAction(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
  action: InstanceActionType,
): Promise<OciInstance> {
  const validActions: InstanceActionType[] = ['START', 'STOP', 'SOFTSTOP', 'RESET', 'SOFTRESET'];
  if (!validActions.includes(action)) {
    throw new Error(`oci: 不支持的实例电源操作 "${action}"`);
  }
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciInstance>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: `/instances/${encodeURIComponent(instanceId)}`,
    region: resolvedRegion,
    query: { action },
  });
  return { ...resp.data, region: resp.data.region || resolvedRegion };
}

export interface UpdateInstanceRequest {
  displayName?: string;
  shapeConfig?: OciShapeConfig;
  shape?: string;
  freeformTags?: Record<string, string>;
  sourceDetails?: OciSourceDetails;
  metadata?: Record<string, string>;
}

export async function updateInstance(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
  req: UpdateInstanceRequest,
): Promise<OciInstance> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciInstance>({
    method: 'PUT',
    service: OCI_SERVICES.core,
    path: `/instances/${encodeURIComponent(instanceId)}`,
    region: resolvedRegion,
    body: req,
  });
  return { ...resp.data, region: resp.data.region || resolvedRegion };
}

export interface LaunchInstanceRequest {
  compartmentId?: string;
  availabilityDomain: string;
  displayName?: string;
  shape: string;
  shapeConfig?: OciShapeConfig;
  sourceDetails?: OciSourceDetails;
  createVnicDetails?: OciCreateVnicDetails;
  metadata?: Record<string, string>;
  freeformTags?: Record<string, string>;
  faultDomain?: string;
}

export async function launchInstance(
  client: OciClient,
  region: string | undefined,
  req: LaunchInstanceRequest,
  retryToken?: string,
): Promise<OciInstance> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciInstance>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/instances',
    region: resolvedRegion,
    retryToken,
    body: {
      ...req,
      compartmentId: req.compartmentId || client.tenancyOcid,
    },
  });
  return { ...resp.data, region: resp.data.region || resolvedRegion };
}

export async function terminateInstance(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
  preserveBootVolume = false,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/instances/${encodeURIComponent(instanceId)}`,
    region,
    query: { preserveBootVolume: String(preserveBootVolume) },
  });
}

export async function listShapes(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  availabilityDomain?: string,
): Promise<OciShape[]> {
  return client.listPages<OciShape>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/shapes',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        availabilityDomain,
      },
    },
    { maxPages: 20 },
  );
}

export interface ListImagesOptions {
  compartmentId?: string;
  region?: string;
  operatingSystem?: string;
  operatingSystemVersion?: string;
  shape?: string;
  limit?: number;
  maxPages?: number;
}

export async function listImages(
  client: OciClient,
  opts: ListImagesOptions = {},
): Promise<OciImage[]> {
  const maxPages =
    opts.maxPages !== undefined ? Math.max(1, Math.trunc(opts.maxPages)) : 20;
  return client.listPages<OciImage>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/images',
      region: opts.region,
      query: {
        compartmentId: opts.compartmentId || client.tenancyOcid,
        limit: opts.limit && opts.limit > 0 ? opts.limit : 100,
        lifecycleState: 'AVAILABLE',
        sortBy: 'TIMECREATED',
        sortOrder: 'DESC',
        operatingSystem: opts.operatingSystem,
        operatingSystemVersion: opts.operatingSystemVersion,
        shape: opts.shape,
      },
    },
    { maxPages, throwOnMaxPages: opts.maxPages === undefined },
  );
}

export async function getImage(
  client: OciClient,
  region: string | undefined,
  imageId: string,
): Promise<OciImage> {
  const resp = await client.request<OciImage>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/images/${encodeURIComponent(imageId)}`,
    region,
  });
  return resp.data;
}

export async function listVnicAttachments(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  instanceId?: string,
): Promise<OciVnicAttachment[]> {
  return client.listPages<OciVnicAttachment>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/vnicAttachments',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        instanceId,
      },
    },
    { maxPages: 20 },
  );
}

export async function attachVnic(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
  createVnicDetails: OciCreateVnicDetails,
  displayName?: string,
): Promise<OciVnicAttachment> {
  const body: Record<string, unknown> = { instanceId, createVnicDetails };
  if (displayName) {
    body.displayName = displayName;
  }
  const resp = await client.request<OciVnicAttachment>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/vnicAttachments',
    region,
    body,
  });
  return resp.data;
}

export async function getVnicAttachment(
  client: OciClient,
  region: string | undefined,
  attachmentId: string,
): Promise<OciVnicAttachment> {
  const resp = await client.request<OciVnicAttachment>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/vnicAttachments/${encodeURIComponent(attachmentId)}`,
    region,
  });
  return resp.data;
}

export async function detachVnic(
  client: OciClient,
  region: string | undefined,
  attachmentId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/vnicAttachments/${encodeURIComponent(attachmentId)}`,
    region,
  });
}

export async function listConsoleConnections(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  instanceId?: string,
): Promise<OciInstanceConsoleConnection[]> {
  return client.listPages<OciInstanceConsoleConnection>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/instanceConsoleConnections',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        instanceId,
      },
    },
    { maxPages: 20 },
  );
}

export async function createConsoleConnection(
  client: OciClient,
  region: string | undefined,
  compartmentId: string | undefined,
  instanceId: string,
  publicKey: string,
): Promise<OciInstanceConsoleConnection> {
  const resp = await client.request<OciInstanceConsoleConnection>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/instanceConsoleConnections',
    region,
    body: {
      instanceId,
      compartmentId: compartmentId || client.tenancyOcid,
      publicKey,
    },
  });
  return resp.data;
}

export async function getConsoleConnection(
  client: OciClient,
  region: string,
  connectionId: string,
): Promise<OciInstanceConsoleConnection & { etag: string }> {
  const resp = await client.request<OciInstanceConsoleConnection>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/instanceConsoleConnections/${encodeURIComponent(connectionId)}`,
    region,
  });
  return { ...resp.data, etag: resp.etag };
}

export async function deleteConsoleConnection(
  client: OciClient,
  region: string | undefined,
  connectionId: string,
  ifMatch?: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/instanceConsoleConnections/${encodeURIComponent(connectionId)}`,
    region,
    noConflictRetry: Boolean(ifMatch),
    headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
  });
}

/**
 * 查询某个可用域的算力库存报告（只读接口，compartmentId 必须为租户根 OCID）。
 */
export async function createCapacityReport(
  client: OciClient,
  region: string | undefined,
  availabilityDomain: string,
  shapes: OciCapacityShapeRequest[],
): Promise<OciCapacityReport> {
  const resp = await client.request<OciCapacityReport>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/computeCapacityReports',
    region,
    body: {
      compartmentId: client.tenancyOcid,
      availabilityDomain,
      shapeAvailabilities: shapes,
    },
  });
  return resp.data;
}
