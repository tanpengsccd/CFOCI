import type { OciClient } from './client';
import { OCI_SERVICES } from './endpoints';

export type UsageGranularity = 'DAILY' | 'MONTHLY' | 'TOTAL';
export type UsageQueryType = 'COST' | 'USAGE';

export interface SummarizeUsageQuery {
  tenantId?: string;
  start: Date | string;
  end: Date | string;
  granularity?: UsageGranularity;
  queryType?: UsageQueryType;
  groupBy?: string[];
  region?: string;
  maxPages?: number;
}

export interface OciUsageItem {
  timeUsageStarted: string;
  timeUsageEnded: string;
  computedAmount?: number | null;
  computedQuantity?: number | null;
  currency?: string;
  service?: string;
  region?: string;
  skuName?: string;
  skuPartNumber?: string;
  unit?: string;
  shape?: string;
}

export function alignDayUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

export function alignMonthUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
}

export async function summarizeUsage(
  client: OciClient,
  q: SummarizeUsageQuery,
): Promise<OciUsageItem[]> {
  const start = q.start instanceof Date ? q.start : new Date(q.start);
  const end = q.end instanceof Date ? q.end : new Date(q.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw new Error('oci: 用量查询时间区间无效（end 必须晚于 start）');
  }

  const body: Record<string, unknown> = {
    tenantId: q.tenantId || client.tenancyOcid,
    timeUsageStarted: start.toISOString(),
    timeUsageEnded: end.toISOString(),
    granularity: q.granularity ?? 'DAILY',
    queryType: q.queryType ?? 'COST',
    isAggregateByTime: false,
  };
  if (q.groupBy && q.groupBy.length > 0) {
    body.groupBy = q.groupBy;
  }

  const maxPages = Math.max(1, Math.trunc(q.maxPages ?? 5));
  const all: OciUsageItem[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const resp = await client.request<{ items?: OciUsageItem[] }>({
      method: 'POST',
      service: OCI_SERVICES.usage,
      path: '/usage',
      region: q.region,
      query: pageToken ? { page: pageToken } : undefined,
      body,
    });
    if (Array.isArray(resp.data?.items)) {
      all.push(...resp.data.items);
    }
    if (!resp.nextPage) {
      break;
    }
    pageToken = resp.nextPage;
  }
  return all;
}
