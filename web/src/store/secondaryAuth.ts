import { reactive } from 'vue'
import { auth } from '@/api'

export interface SecondaryAuthRequest {
  title: string
  description: string
  resolve: (result: { verified: boolean; password?: string }) => void
}

/**
 * Tier 2 二次验密状态：
 * 仅保留会话级提权截止时间戳 verifiedUntil，严禁在堆内存中长驻保存明文管理员密码。
 * 若个别接口需单次透传 admin_password，由 SecondaryPasswordModal 验证后单次递交调用方、用完即焚。
 */
export const secondaryAuthState = reactive({
  request: null as SecondaryAuthRequest | null,
  verifiedUntil: 0
})

export function isSecondaryAuthFresh(): boolean {
  return secondaryAuthState.verifiedUntil > Date.now()
}

export function clearSecondaryAuth(): void {
  secondaryAuthState.verifiedUntil = 0
  if (secondaryAuthState.request) {
    secondaryAuthState.request.resolve({ verified: false })
    secondaryAuthState.request = null
  }
}

/**
 * Tier 2 极高特权二次验密入口：
 * 弹出 SecondaryPasswordModal 校验当前管理员登录密码（POST /api/auth/verify-password）。
 * - 若未传 force 且未要求内联 password，且服务端会话提权窗口仍有效，则直接放行（不触碰明文密码）。
 * - 否则弹窗校验并单次返回 `{ verified: true, password }`，绝不留存于模块堆内存。
 */
export function requestSecondaryPassword(opts?: {
  title?: string
  description?: string
  force?: boolean
  requirePassword?: boolean
}): Promise<{ verified: boolean; password?: string }> {
  if (!opts?.force && !opts?.requirePassword && isSecondaryAuthFresh()) {
    return Promise.resolve({ verified: true })
  }

  secondaryAuthState.request?.resolve({ verified: false })
  return new Promise((resolve) => {
    secondaryAuthState.request = {
      title: opts?.title || '管理员二次密码验证',
      description: opts?.description || '此操作涉及安全凭据或系统级变更，请输入当前管理员登录密码以继续。',
      resolve: (result) => {
        secondaryAuthState.request = null
        resolve(result)
      }
    }
  })
}

export async function submitSecondaryPassword(password: string): Promise<{ ok: boolean; verifiedUntil?: number }> {
  const res = await auth.verifyPassword(password)
  if (!res.ok) return { ok: false }
  const untilMs = res.verified_until
    ? res.verified_until * 1000
    : Date.now() + (res.ttl_seconds ?? 300) * 1000
  secondaryAuthState.verifiedUntil = Number.isNaN(untilMs) ? Date.now() + 300_000 : untilMs
  return { ok: true, verifiedUntil: secondaryAuthState.verifiedUntil }
}
