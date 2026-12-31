import type { BillingStatusDTO } from '@/api'

/**
 * 账单 / 本月出站流量接口的成功状态判断。
 *
 * 免费额度内账号（金额为 0）后端可能返回 `'free'`，产生费用或常规用量返回 `'ok'`；
 * 两者均代表查询成功，只有 `'no_permission'`、`'disabled'`、`'error'` 属于异常或不可用态。
 */
export function isBillingDataStatus(status: BillingStatusDTO | undefined): boolean {
  return status === 'ok' || status === 'free'
}
