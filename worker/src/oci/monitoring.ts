import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';

export const NAMESPACE_COMPUTE_AGENT = 'oci_computeagent';
export const NAMESPACE_VCN = 'oci_vcn';

export const METRIC_CPU_UTILIZATION = 'CpuUtilization';
export const METRIC_MEMORY_UTILIZATION = 'MemoryUtilization';
export const METRIC_NETWORK_BYTES_IN = 'NetworksBytesIn';
export const METRIC_NETWORK_BYTES_OUT = 'NetworksBytesOut';
export const METRIC_DISK_BYTES_READ = 'DiskBytesRead';
export const METRIC_DISK_BYTES_WRITTEN = 'DiskBytesWritten';

export const METRIC_VNIC_TO_NETWORK_BYTES = 'VnicToNetworkBytes';
export const METRIC_VNIC_FROM_NETWORK_BYTES = 'VnicFromNetworkBytes';

/** OCI Always Free 每月免费出站流量上限（10 TiB） */
export const FREE_EGRESS_QUOTA_BYTES = 10 * 1024 * 1024 * 1024 * 1024;

export type TrafficGranularity = '1m' | '5m' | '1h' | '1d';

export interface OciMetricDatapoint {
  timestamp: string;
  value: number;
  count?: number;
}

export interface OciMetricSeries {
  namespace: string;
  name: string;
  compartmentId: string;
  dimensions: Record<string, string>;
  resolution?: string;
  aggregatedDatapoints: OciMetricDatapoint[];
}

export interface SummarizeMetricsQuery {
  compartmentId?: string;
  region?: string;
  namespace: string;
  query: string;
  startTime: Date | string;
  endTime: Date | string;
  resolution?: TrafficGranularity | string;
  timeoutMs?: number;
}

const MQL_IDENT_RE = /^[a-zA-Z0-9_]{1,128}$/;

function sanitizeMqlIdent(input: string, fallback: string): string {
  const clean = input.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 128);
  return clean || fallback;
}

function sanitizeMqlResourceId(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 256);
}

export function defaultAggregationForMetric(metricName: string): string {
  switch (metricName) {
    case METRIC_NETWORK_BYTES_IN:
    case METRIC_NETWORK_BYTES_OUT:
    case METRIC_DISK_BYTES_READ:
    case METRIC_DISK_BYTES_WRITTEN:
      return 'rate';
    default:
      return 'mean';
  }
}

export function buildInstanceMetricQuery(
  metricName: string,
  instanceOcid: string,
  interval: TrafficGranularity = '1m',
  aggregation?: string,
): string {
  const metric = sanitizeMqlIdent(metricName, 'InvalidMetric');
  const win = sanitizeMqlIdent(interval, '1m');
  const agg = sanitizeMqlIdent(aggregation ?? defaultAggregationForMetric(metric), 'mean');
  const resId = sanitizeMqlResourceId(instanceOcid);
  return `${metric}[${win}]{resourceId = "${resId}"}.${agg}()`;
}

export function buildVnicMetricQuery(
  metricName: string,
  vnicOcid: string,
  interval: TrafficGranularity = '1m',
): string {
  const metric = sanitizeMqlIdent(metricName, 'InvalidMetric');
  const win = sanitizeMqlIdent(interval, '1m');
  const resId = sanitizeMqlResourceId(vnicOcid);
  return `${metric}[${win}]{resourceId = "${resId}"}.sum()`;
}

export function getTrafficGranularityStep(
  granularity: string,
): { mqlInterval: TrafficGranularity; stepSeconds: number } | null {
  switch (granularity.trim()) {
    case '1m':
      return { mqlInterval: '1m', stepSeconds: 60 };
    case '5m':
      return { mqlInterval: '5m', stepSeconds: 300 };
    case '1h':
      return { mqlInterval: '1h', stepSeconds: 3600 };
    case '1d':
      return { mqlInterval: '1d', stepSeconds: 86400 };
    default:
      return null;
  }
}

export async function summarizeMetrics(
  client: OciClient,
  q: SummarizeMetricsQuery,
): Promise<OciMetricSeries[]> {
  if (!MQL_IDENT_RE.test(q.namespace)) {
    throw new Error(`oci: 非法监控命名空间 "${q.namespace}"`);
  }
  if (q.resolution && !MQL_IDENT_RE.test(q.resolution)) {
    throw new Error(`oci: 非法监控采样粒度 "${q.resolution}"`);
  }
  if (/[\r\n\0]/.test(q.query)) {
    throw new Error('oci: 监控查询语句包含非法控制字符');
  }

  const start = q.startTime instanceof Date ? q.startTime : new Date(q.startTime);
  const end = q.endTime instanceof Date ? q.endTime : new Date(q.endTime);

  const body: Record<string, unknown> = {
    namespace: q.namespace,
    query: q.query,
    startTime: start.toISOString(),
    endTime: end.toISOString(),
  };
  if (q.resolution) {
    body.resolution = q.resolution;
  }

  const resp = await client.request<OciMetricSeries[]>({
    method: 'POST',
    service: OCI_SERVICES.monitoring,
    path: '/metrics/actions/summarizeMetricsData',
    region: q.region,
    query: {
      compartmentId: q.compartmentId || client.tenancyOcid,
    },
    body,
    ...(q.timeoutMs !== undefined ? { timeoutMs: q.timeoutMs } : {}),
  });
  return Array.isArray(resp.data) ? resp.data : [];
}
