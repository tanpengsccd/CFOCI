import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';

export interface OciBootVolume {
  id: string;
  etag?: string;
  compartmentId: string;
  displayName: string;
  availabilityDomain: string;
  sizeInGBs: number;
  vpusPerGB: number;
  lifecycleState: string;
  imageId?: string;
  isHydrated?: boolean;
  timeCreated?: string;
  region?: string;
}

export interface OciBootVolumeAttachment {
  id: string;
  instanceId: string;
  bootVolumeId: string;
  availabilityDomain: string;
  compartmentId: string;
  displayName?: string;
  lifecycleState: string;
  timeCreated?: string;
}

export interface OciBootVolumeBackup {
  id: string;
  bootVolumeId: string;
  compartmentId: string;
  displayName: string;
  lifecycleState: string;
  type: string;
  timeCreated?: string;
}

export interface OciVolume {
  id: string;
  etag?: string;
  compartmentId: string;
  displayName: string;
  availabilityDomain: string;
  sizeInGBs: number;
  vpusPerGB: number;
  lifecycleState: string;
  timeCreated?: string;
  region?: string;
}

export interface OciVolumeAttachment {
  id: string;
  instanceId: string;
  volumeId: string;
  availabilityDomain: string;
  compartmentId: string;
  displayName?: string;
  attachmentType: string;
  lifecycleState: string;
  device?: string;
  isReadOnly?: boolean;
  iqn?: string;
  ipv4?: string;
  port?: number;
  timeCreated?: string;
}

/* ---- Boot Volumes ---- */

export async function listBootVolumes(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  availabilityDomain?: string,
): Promise<OciBootVolume[]> {
  const resolvedRegion = client.resolveRegion(region);
  const all = await client.listPages<OciBootVolume>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/bootVolumes',
      region: resolvedRegion,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        availabilityDomain,
      },
    },
    { maxPages: 20 },
  );
  return all.map((v) => ({ ...v, region: resolvedRegion }));
}

export async function getBootVolume(
  client: OciClient,
  region: string | undefined,
  bootVolumeId: string,
): Promise<OciBootVolume> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciBootVolume>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/bootVolumes/${encodeURIComponent(bootVolumeId)}`,
    region: resolvedRegion,
  });
  return { ...resp.data, etag: resp.etag, region: resolvedRegion };
}

export async function createBootVolume(
  client: OciClient,
  region: string | undefined,
  req: {
    compartmentId?: string;
    availabilityDomain: string;
    displayName?: string;
    sizeInGBs?: number;
    sourceDetails: { type: 'bootVolume' | 'bootVolumeBackup'; id: string };
  },
): Promise<OciBootVolume> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciBootVolume>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/bootVolumes',
    region: resolvedRegion,
    body: {
      ...req,
      compartmentId: req.compartmentId || client.tenancyOcid,
    },
  });
  return { ...resp.data, region: resolvedRegion };
}

export async function updateBootVolume(
  client: OciClient,
  region: string | undefined,
  bootVolumeId: string,
  req: { displayName?: string; sizeInGBs?: number; vpusPerGB?: number },
): Promise<OciBootVolume> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciBootVolume>({
    method: 'PUT',
    service: OCI_SERVICES.core,
    path: `/bootVolumes/${encodeURIComponent(bootVolumeId)}`,
    region: resolvedRegion,
    body: req,
  });
  return { ...resp.data, region: resolvedRegion };
}

export async function deleteBootVolume(
  client: OciClient,
  region: string | undefined,
  bootVolumeId: string,
  ifMatch?: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/bootVolumes/${encodeURIComponent(bootVolumeId)}`,
    region,
    noConflictRetry: Boolean(ifMatch),
    headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
  });
}

export async function listBootVolumeAttachments(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  availabilityDomain?: string,
  instanceId?: string,
  bootVolumeId?: string,
): Promise<OciBootVolumeAttachment[]> {
  return client.listPages<OciBootVolumeAttachment>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/bootVolumeAttachments',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        availabilityDomain,
        instanceId,
        bootVolumeId,
      },
    },
    { maxPages: 20 },
  );
}

export async function attachBootVolume(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
  bootVolumeId: string,
  displayName?: string,
): Promise<OciBootVolumeAttachment> {
  const body: Record<string, unknown> = { instanceId, bootVolumeId };
  if (displayName) body.displayName = displayName;
  const resp = await client.request<OciBootVolumeAttachment>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/bootVolumeAttachments',
    region,
    body,
  });
  return resp.data;
}

export async function detachBootVolume(
  client: OciClient,
  region: string | undefined,
  attachmentId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/bootVolumeAttachments/${encodeURIComponent(attachmentId)}`,
    region,
  });
}

/* ---- Boot Volume Backups ---- */

export async function listBootVolumeBackups(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  bootVolumeId?: string,
): Promise<OciBootVolumeBackup[]> {
  return client.listPages<OciBootVolumeBackup>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/bootVolumeBackups',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        bootVolumeId,
      },
    },
    { maxPages: 20 },
  );
}

export async function createBootVolumeBackup(
  client: OciClient,
  region: string | undefined,
  req: { bootVolumeId: string; displayName?: string; type?: 'FULL' | 'INCREMENTAL' },
): Promise<OciBootVolumeBackup> {
  const resp = await client.request<OciBootVolumeBackup>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/bootVolumeBackups',
    region,
    body: { ...req, type: req.type ?? 'FULL' },
  });
  return resp.data;
}

export async function getBootVolumeBackup(
  client: OciClient,
  region: string | undefined,
  backupId: string,
): Promise<OciBootVolumeBackup> {
  const resp = await client.request<OciBootVolumeBackup>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/bootVolumeBackups/${encodeURIComponent(backupId)}`,
    region,
  });
  return resp.data;
}

export async function deleteBootVolumeBackup(
  client: OciClient,
  region: string | undefined,
  backupId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/bootVolumeBackups/${encodeURIComponent(backupId)}`,
    region,
  });
}

/* ---- Block Volumes & Attachments ---- */

export async function listVolumes(
  client: OciClient,
  region?: string,
  compartmentId?: string,
): Promise<OciVolume[]> {
  const resolvedRegion = client.resolveRegion(region);
  const all = await client.listPages<OciVolume>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/volumes',
      region: resolvedRegion,
      query: { compartmentId: compartmentId || client.tenancyOcid, limit: 100 },
    },
    { maxPages: 20 },
  );
  return all.map((v) => ({ ...v, region: resolvedRegion }));
}

export async function listVolumesLimit(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  limit = 1,
): Promise<OciVolume[]> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciVolume[]>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: '/volumes',
    region: resolvedRegion,
    query: { compartmentId: compartmentId || client.tenancyOcid, limit: Math.max(1, limit) },
  });
  const list = Array.isArray(resp.data) ? resp.data : [];
  return list.map((v) => ({ ...v, region: resolvedRegion }));
}

export async function getVolume(
  client: OciClient,
  region: string | undefined,
  volumeId: string,
): Promise<OciVolume> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciVolume>({
    method: 'GET',
    service: OCI_SERVICES.core,
    path: `/volumes/${encodeURIComponent(volumeId)}`,
    region: resolvedRegion,
  });
  return { ...resp.data, etag: resp.etag, region: resolvedRegion };
}

export async function updateVolume(
  client: OciClient,
  region: string | undefined,
  volumeId: string,
  req: { displayName?: string; sizeInGBs?: number; vpusPerGB?: number },
): Promise<OciVolume> {
  const resolvedRegion = client.resolveRegion(region);
  const resp = await client.request<OciVolume>({
    method: 'PUT',
    service: OCI_SERVICES.core,
    path: `/volumes/${encodeURIComponent(volumeId)}`,
    region: resolvedRegion,
    body: req,
  });
  return { ...resp.data, region: resolvedRegion };
}

export async function deleteVolume(
  client: OciClient,
  region: string | undefined,
  volumeId: string,
  ifMatch?: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/volumes/${encodeURIComponent(volumeId)}`,
    region,
    noConflictRetry: Boolean(ifMatch),
    headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
  });
}

export async function listVolumeAttachments(
  client: OciClient,
  region?: string,
  compartmentId?: string,
  instanceId?: string,
  volumeId?: string,
): Promise<OciVolumeAttachment[]> {
  return client.listPages<OciVolumeAttachment>(
    {
      method: 'GET',
      service: OCI_SERVICES.core,
      path: '/volumeAttachments',
      region,
      query: {
        compartmentId: compartmentId || client.tenancyOcid,
        limit: 100,
        instanceId,
        volumeId,
      },
    },
    { maxPages: 20 },
  );
}

export async function attachVolume(
  client: OciClient,
  region: string | undefined,
  instanceId: string,
  volumeId: string,
  displayName?: string,
  attachmentType: 'paravirtualized' | 'iscsi' = 'paravirtualized',
): Promise<OciVolumeAttachment> {
  const body: Record<string, unknown> = {
    type: attachmentType,
    instanceId,
    volumeId,
  };
  if (displayName) body.displayName = displayName;
  const resp = await client.request<OciVolumeAttachment>({
    method: 'POST',
    service: OCI_SERVICES.core,
    path: '/volumeAttachments',
    region,
    body,
  });
  return resp.data;
}

export async function detachVolume(
  client: OciClient,
  region: string | undefined,
  attachmentId: string,
): Promise<void> {
  await client.request<void>({
    method: 'DELETE',
    service: OCI_SERVICES.core,
    path: `/volumeAttachments/${encodeURIComponent(attachmentId)}`,
    region,
  });
}

export function validateVolumeResize(currentGBs: number, targetGBs: number): void {
  if (targetGBs < currentGBs) {
    throw new Error(`oci: 云盘仅支持扩容不支持缩容（当前 ${currentGBs} GB，目标 ${targetGBs} GB）`);
  }
  if (targetGBs === currentGBs) {
    throw new Error(`oci: 目标容量与当前容量相同（${currentGBs} GB）`);
  }
  if (targetGBs < 50 || targetGBs > 32768) {
    throw new Error(`oci: 云盘容量必须在 50 GB 到 32768 GB 之间（实际 ${targetGBs} GB）`);
  }
}

/** 校验普通块存储卷 VPU：OCI 支持 0（低成本档）及 10–120 之间 10 的整数倍。 */
export function validateVpus(vpus: number): void {
  if (vpus === 0) return;
  if (!Number.isInteger(vpus) || vpus < 10 || vpus > 120 || vpus % 10 !== 0) {
    throw new Error(`oci: VPU 必须为 0 或 10–120 之间 10 的整数倍（实际 ${vpus}）`);
  }
}

/** 校验引导卷 VPU：OCI 引导卷不支持 0（低成本档仅普通块存储卷可用），最低 10（平衡），步长 10，上限 120。 */
export function validateBootVolumeVpus(vpus: number): void {
  if (!Number.isInteger(vpus) || vpus < 10 || vpus > 120 || vpus % 10 !== 0) {
    throw new Error(`oci: 引导卷 VPU 必须为 10–120 之间 10 的整数倍（不支持 0，实际 ${vpus}）`);
  }
}
