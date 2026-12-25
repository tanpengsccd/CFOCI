/**
 * 全站单源 Always Free 兜底额度常量与剩余可开额度计算模块。
 *
 * 规则：
 * 1. 当 OCI Limits API 返回真实有效的 `item.limit`（无论 2C/12G 新号、4C/24G 老号还是 PAYG 升级号）时，
 *    严格以真实 `item.limit` 为准，绝不把 PAYG 或 4C/24G 老号错误截断为 2C/12G；
 * 2. 仅对 Always Free（非 PAY_AS_YOU_GO）且远端 `item.limit` 缺失/无效时，才使用 `ALWAYS_FREE_LIMITS` 兜底估算；
 * 3. 对 PAYG 升级账号，若远端 `item.limit` 缺失/未知则保留上次快照或返回 `null`（未知），绝不按 2C/12G 封顶。
 */

export const ALWAYS_FREE_LIMITS = {
  armOcpus: 2,
  armMemoryGb: 12,
  amdMicroCount: 2,
  blockStorageGb: 200,
} as const;

export interface QuotaMetricLike {
  key: string;
  used: number;
  limit: number;
  known: boolean;
  unlimited?: boolean;
}

export interface RemainingQuotaFallback {
  remainingArmOcpu?: number | null;
  remainingArmMemGb?: number | null;
  remainingAmdMicro?: number | null;
  remainingFreeDiskGb?: number | null;
}

export interface AccountRemainingQuota {
  ocpu: number | null;
  memory: number | null;
  micro: number | null;
  disk: number | null;
}

export function isPaygPaymentModel(paymentModel?: string | null): boolean {
  const norm = (paymentModel ?? '').trim().toUpperCase();
  return (
    norm === 'PAY_AS_YOU_GO' ||
    norm === 'PAYG' ||
    norm === 'ANNUAL_FLEX' ||
    norm === 'MONTHLY_FLEX'
  );
}

const FALLBACK_BY_KEY = {
  ocpu: ALWAYS_FREE_LIMITS.armOcpus,
  memory: ALWAYS_FREE_LIMITS.armMemoryGb,
  micro: ALWAYS_FREE_LIMITS.amdMicroCount,
  block: ALWAYS_FREE_LIMITS.blockStorageGb,
} as const;

export function computeAccountRemainingQuota(params: {
  quota?: readonly QuotaMetricLike[];
  homeInstances: ReadonlyArray<{ shape: string; ocpus: number; memoryGb: number }>;
  homeStorage: number | null;
  paymentModel?: string | null;
  prev?: RemainingQuotaFallback | null;
}): AccountRemainingQuota {
  const { quota, homeInstances, homeStorage, paymentModel, prev } = params;
  const isPayg = isPaygPaymentModel(paymentModel);
  const arm = homeInstances.filter((i) => i.shape === 'VM.Standard.A1.Flex');
  const hasLocalInstances = homeInstances.length > 0;

  const calc = (
    key: keyof typeof FALLBACK_BY_KEY,
    localUsed: number | null,
    prevFallback?: number | null,
  ): number | null => {
    const item = quota?.find((q) => q.key === key && q.known);
    const hasRemoteLimit =
      Boolean(item) &&
      typeof item!.limit === 'number' &&
      Number.isFinite(item!.limit) &&
      item!.limit >= 0;

    if (hasRemoteLimit) {
      const effectiveUsed = Math.max(localUsed ?? 0, item!.used ?? 0);
      return Math.max(0, item!.limit - effectiveUsed);
    }

    if (localUsed === null) {
      return prevFallback ?? null;
    }

    if (isPayg) {
      // PAYG 账号远端配额未知时不误用 Always Free 2C/12G 封顶
      return prevFallback ?? null;
    }

    return Math.max(0, FALLBACK_BY_KEY[key] - localUsed);
  };

  const ocpu = calc(
    'ocpu',
    hasLocalInstances ? arm.reduce((sum, inst) => sum + inst.ocpus, 0) : null,
    prev?.remainingArmOcpu,
  );
  const memory = calc(
    'memory',
    hasLocalInstances ? arm.reduce((sum, inst) => sum + inst.memoryGb, 0) : null,
    prev?.remainingArmMemGb,
  );
  const micro = calc(
    'micro',
    hasLocalInstances
      ? homeInstances.filter((inst) => inst.shape === 'VM.Standard.E2.1.Micro').length
      : null,
    prev?.remainingAmdMicro,
  );
  const disk = calc('block', homeStorage, prev?.remainingFreeDiskGb);

  return { ocpu, memory, micro, disk };
}
