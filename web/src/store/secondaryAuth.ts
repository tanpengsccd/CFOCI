import { reactive } from 'vue'
import { auth } from '@/api'

export interface SecondaryAuthRequest {
  title: string
  description: string
  resolve: (result: { verified: boolean; password?: string }) => void
}

export const secondaryAuthState = reactive({
  request: null as SecondaryAuthRequest | null,
  verifiedUntil: 0,
  lastPassword: ''
})

export function isSecondaryAuthFresh(): boolean {
  return secondaryAuthState.verifiedUntil > Date.now()
}

export function clearSecondaryAuth(): void {
  secondaryAuthState.verifiedUntil = 0
  secondaryAuthState.lastPassword = ''
  if (secondaryAuthState.request) {
    secondaryAuthState.request.resolve({ verified: false })
    secondaryAuthState.request = null
  }
}

/**
 * Tier 2 极高特权二次验密入口：
 * 弹出 SecondaryPasswordModal 校验当前管理员登录密码（POST /api/auth/verify-password）。
 * 返回 `{ verified: true, password }` 以便调用方按需在特权写请求中附带 `admin_password`。
 */
export function requestSecondaryPassword(opts?: {
  title?: string
  description?: string
  force?: boolean
}): Promise<{ verified: boolean; password?: string }> {
  if (!opts?.force && isSecondaryAuthFresh() && secondaryAuthState.lastPassword) {
    return Promise.resolve({ verified: true, password: secondaryAuthState.lastPassword })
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
    ? new Date(res.verified_until).getTime()
    : Date.now() + (res.ttl_seconds ?? 300) * 1000
  secondaryAuthState.verifiedUntil = Number.isNaN(untilMs) ? Date.now() + 300_000 : untilMs
  secondaryAuthState.lastPassword = password
  return { ok: true, verifiedUntil: secondaryAuthState.verifiedUntil }
}
