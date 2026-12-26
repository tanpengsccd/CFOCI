import { locale, t } from '@/i18n'
import { beginApiLoading, shouldTrackApiPath } from '@/lib/progress'

/**
 * HTTP 客户端。所有后端调用都走这里。
 *
 * 三件事集中在这一层处理，业务代码不必重复：
 *  1. 写操作自动带 CSRF 头（后端要求，见 docs/API.md）
 *  2. 错误统一成 ApiError，保留原始 OCI 错误码与处理建议
 *  3. 401 广播一次全局事件，由路由层决定跳登录还是弹两步验证
 *  4. 危险操作要求复核时（403 danger_totp_*）向用户要验证码，带上后重发
 */

/** 后端约定的 CSRF 请求头。浏览器不允许跨源请求携带自定义头。 */
const CSRF_HEADER = 'X-OCI-Tools'
const CSRF_VALUE = '1'

/**
 * 界面语言。后端据此决定错误信息、任务步骤等文案用哪种语言写——
 * 那些文字是后端生成的，前端拿到的已经是成品。
 */
const LANG_HEADER = 'Accept-Language'

/** 401 会话未认证时广播的事件名。 */
export const AUTH_REQUIRED_EVENT = 'oci:auth-required'

/**
 * 代表当前会话本身未登录、已过期或尚未完成登录态二步验证的 401 错误码。
 * 业务内凭据复核失败（如修改口令、关闭 2FA 时输错口令或验证码返回的
 * invalid_credentials / invalid_code / code_reused）会话本身依然有效，
 * 不能广播会话失效事件把已登录用户踢回登录页。
 */
const SESSION_AUTH_CODES = new Set(['unauthenticated', 'session_expired', 'totp_required'])

export function isSessionAuthCode(code?: string): boolean {
  return SESSION_AUTH_CODES.has(code || 'unauthenticated')
}

/** 危险操作附带验证码的请求头，与后端 dangerCodeHeader 一致。 */
const DANGER_CODE_HEADER = 'X-OCI-TOTP-Code'

/** 后端要求（或拒绝了）危险操作验证码时的错误码。 */
const DANGER_CODES = new Set(['danger_totp_required', 'danger_totp_invalid', 'danger_totp_reused'])

/**
 * 向用户索取验证码。返回 null 表示用户取消。
 *
 * 由 store 注册：HTTP 层不该知道弹窗长什么样。没注册时直接把错误抛出去。
 */
type DangerCodeProvider = (message: string) => Promise<string | null>
let dangerCodeProvider: DangerCodeProvider | null = null

export function setDangerCodeProvider(fn: DangerCodeProvider): void {
  dangerCodeProvider = fn
}

export interface ApiErrorPartialProgress {
  completedSteps?: string[]
  warnings?: string[]
  vnicId?: string
  subnetId?: string
  vcnId?: string
  vcnIpv6Cidr?: string
  subnetIpv6Cidr?: string
  vcnWorkRequestId?: string
  subnetWorkRequestId?: string
  mutatedCloudState?: boolean
}

export interface ApiErrorNested {
  code?: string
  message?: string
  ociCode?: string
  ociStatus?: number
  ociMessage?: string
  advice?: string
  step?: string
  stepLabel?: string
  hint?: string
  partialProgress?: ApiErrorPartialProgress
}

export interface ApiErrorBody {
  code?: string
  message?: string
  error?: string | ApiErrorNested
  ociCode?: string
  ociStatus?: number
  ociMessage?: string
  advice?: string
  step?: string
  stepLabel?: string
  hint?: string
  partialProgress?: ApiErrorPartialProgress
  jobId?: string
}

/** Tier 0 / Tier 2 后端安全错误码的精准本地化提示 */
export function resolveSecurityErrorMessage(code?: string, fallback?: string): string | null {
  const isEn = locale.value === 'en'
  if (code === 'self_lockout_blocked') {
    return isEn
      ? 'Action blocked (Tier 0): You cannot disable, delete, or demote your own admin account.'
      : '操作已拦截（Tier 0 防自锁死）：严禁封禁、删除或降权当前登录的管理员自身账号。'
  }
  if (code === 'last_admin_protected') {
    return isEn
      ? 'Action blocked (Tier 0): The last active administrator account is protected and cannot be removed or disabled.'
      : '操作已拦截（Tier 0 最后管理员保护）：系统中仅剩最后一个活跃管理员，不可封禁、删除或降权。'
  }
  if (code === 'invalid_admin_password') {
    return isEn
      ? 'Administrator password is incorrect. Please try again.'
      : '管理员密码校验失败，请重新输入当前登录密码。'
  }
  if (code === 'nlb_free_quota_exceeded') {
    return isEn
      ? 'Free Network Load Balancer quota in this region is already exhausted. Confirm paid fallback explicitly if you still want to create one.'
      : '当前区域的免费网络负载均衡器（NLB）配额已用尽，继续创建可能产生费用；如需强行创建请显式勾选并二次确认。'
  }
  if (code === 'credential_modification_forbidden') {
    return isEn
      ? 'Action blocked (403): API and OAuth tokens cannot modify admin passwords, Passkeys, tokens, or restore system backups.'
      : '操作已硬拦截（403）：API / OAuth 令牌禁止修改管理员密码、管理 Passkey/Token 或执行系统恢复。'
  }
  return fallback || null
}

/**
 * ApiError 保留后端给的全部错误信息。
 *
 * ociCode 是 Oracle 的原始错误码，UI 上必须原样展示且可复制——
 * 用户排障时要拿它去搜索。advice 是可直接显示的建议，已按界面语言写好。
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly ociCode?: string
  readonly ociStatus?: number
  readonly ociMessage?: string
  readonly advice?: string
  readonly step?: string
  readonly stepLabel?: string
  readonly hint?: string
  readonly partialProgress?: ApiErrorPartialProgress
  readonly jobId?: string

  constructor(status: number, body: ApiErrorBody) {
    const nested = typeof body?.error === 'object' && body.error !== null ? body.error : undefined
    const resolvedCode = body?.code || nested?.code
    const rawMsg =
      (typeof body?.message === 'string' && body.message) ||
      (typeof body?.error === 'string' && body.error) ||
      (typeof nested?.message === 'string' && nested.message) ||
      undefined
    const secMsg = resolveSecurityErrorMessage(resolvedCode, rawMsg)
    super(secMsg || rawMsg || t.http.failed(status))
    this.name = 'ApiError'
    this.status = status
    this.code = resolvedCode || 'unknown'
    this.ociCode = body?.ociCode || nested?.ociCode
    this.ociStatus = body?.ociStatus ?? nested?.ociStatus
    this.ociMessage = body?.ociMessage || nested?.ociMessage
    this.step = body?.step || nested?.step
    this.stepLabel = body?.stepLabel || nested?.stepLabel
    this.hint = body?.hint || nested?.hint
    this.advice = body?.advice || nested?.advice || this.hint
    this.partialProgress = body?.partialProgress || nested?.partialProgress
    this.jobId = body?.jobId
  }

  /** 供 Toast 直接显示的一行说明（保留阶段步骤与 OCI 原始错误码，绝不截断）。 */
  get display(): string {
    const parts: string[] = []
    if (this.step) parts.push(`[${this.step}]`)
    if (this.ociCode) parts.push(this.ociCode)
    parts.push(this.message)
    return parts.join(' · ')
  }

  /** 需要用户完成两步验证。 */
  get needsTotp(): boolean {
    return this.code === 'totp_required'
  }

  /** 该操作缺少确认参数，前端应弹确认框后重试。 */
  get needsConfirm(): boolean {
    return this.code === 'confirm_required'
  }
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

interface RequestOptions {
  /** 查询参数。undefined / null / '' 的项会被丢弃。 */
  query?: Record<string, string | number | boolean | undefined | null>
  body?: unknown
  headers?: Record<string, string>
  signal?: AbortSignal
  /** 显式标记为静默后台轮询/心跳请求，不触发全局顶部快闪进度条 */
  silent?: boolean
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const qs = params.toString()
  return qs ? `${path}?${qs}` : path
}

/**
 * 危险操作被要求复核时，在这里补上验证码重发——业务代码不必知道这件事。
 *
 * 验证码错误或已被使用时后端会再次拒绝，带着原因重新问一次，直到成功或用户取消。
 */
async function request<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
  let code: string | undefined
  for (;;) {
    try {
      return await send<T>(method, path, opts, code)
    } catch (err) {
      if (!(err instanceof ApiError) || !DANGER_CODES.has(err.code) || !dangerCodeProvider) throw err
      const next = await dangerCodeProvider(err.message)
      if (next === null) throw err
      code = next
    }
  }
}

async function send<T>(method: Method, path: string, opts: RequestOptions, dangerCode?: string): Promise<T> {
  const endProgress = shouldTrackApiPath(path, opts) ? beginApiLoading() : null
  try {
    // 演示站（GitHub Pages）没有后端，所有请求交给浏览器里的模拟实现。
    // VITE_DEMO 在构建时就被替换成常量，正常构建里这个分支连同 demo 模块一起被摇掉。
    if (import.meta.env.VITE_DEMO === 'true') {
      const { demoSend } = await import('@/demo/server')
      return await demoSend<T>(method, path, opts.query, opts.body)
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      [LANG_HEADER]: locale.value,
      ...opts.headers
    }
    if (dangerCode) headers[DANGER_CODE_HEADER] = dangerCode

    // 读操作不需要 CSRF 头，带上也无害，但保持与后端约定一致更清楚。
    const isFormData = typeof FormData !== 'undefined' && opts.body instanceof FormData
    if (method !== 'GET') {
      headers[CSRF_HEADER] = CSRF_VALUE
      if (opts.body !== undefined && !isFormData) headers['Content-Type'] = 'application/json'
    }

    let response: Response
    try {
      response = await fetch(buildUrl(path, opts.query), {
        method,
        headers,
        credentials: 'same-origin',
        body: opts.body === undefined
          ? undefined
          : isFormData
            ? (opts.body as FormData)
            : JSON.stringify(opts.body),
        signal: opts.signal
      })
    } catch (err) {
      // 网络层失败没有状态码。用 0 表示，让上层能与业务错误区分开。
      if ((err as Error)?.name === 'AbortError') throw err
      throw new ApiError(0, { code: 'network', message: t.http.network })
    }

    if (response.status === 204) return undefined as T

    const text = await response.text()
    let payload: unknown = undefined
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = undefined
      }
    }

    if (!response.ok) {
      const body = (payload ?? {}) as ApiErrorBody
      const nestedErr = typeof body.error === 'object' && body.error !== null ? body.error : undefined
      if (response.status === 401) {
        const authCode = body.code ?? nestedErr?.code ?? 'unauthenticated'
        if (isSessionAuthCode(authCode)) {
          // 广播而不是直接跳转：路由不该被 HTTP 层硬编码。
          window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT, {
            detail: { code: authCode }
          }))
        }
      }
      throw new ApiError(response.status, body)
    }

    return payload as T
  } finally {
    endProgress?.()
  }
}

export const http = {
  get: <T>(path: string, opts?: RequestOptions) => request<T>('GET', path, opts),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>('POST', path, { ...opts, body }),
  patch: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>('PATCH', path, { ...opts, body }),
  put: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    request<T>('PUT', path, { ...opts, body }),
  del: <T>(path: string, opts?: RequestOptions) => request<T>('DELETE', path, opts)
}

/** 把任意异常转成可显示的一行文本。 */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.display
  if (err instanceof Error) return err.message
  return String(err)
}

/** 取出错误里的处理建议（兼容 hint / advice），没有则返回空串。 */
export function errorAdvice(err: unknown): string {
  return err instanceof ApiError && (err.hint || err.advice) ? (err.hint || err.advice || '') : ''
}

export interface DetailedErrorInfo {
  message: string
  step?: string
  stepLabel?: string
  ociCode?: string
  ociStatus?: number
  ociMessage?: string
  hint?: string
  partialProgress?: ApiErrorPartialProgress
}

/** 完整提取结构化错误（步骤、OCI 原始错误码、中文原因与排障建议），严禁截断为笼统「操作失败」。 */
export function formatDetailedError(err: unknown): DetailedErrorInfo {
  if (err instanceof ApiError) {
    return {
      message: err.message,
      step: err.step,
      stepLabel: err.stepLabel,
      ociCode: err.ociCode,
      ociStatus: err.ociStatus,
      ociMessage: err.ociMessage,
      hint: err.hint || err.advice,
      partialProgress: err.partialProgress
    }
  }
  if (err instanceof Error) {
    return { message: err.message }
  }
  return { message: String(err) }
}

/** 将结构化错误格式化为完整多行展示文本（保留 step / ociCode / message / hint，绝不截断）。 */
export function formatDetailedErrorText(err: unknown): string {
  const info = formatDetailedError(err)
  const head = [
    info.step ? `[${info.step}]` : '',
    info.ociCode || '',
    info.message
  ].filter(Boolean).join(' · ')
  return info.hint && !head.includes(info.hint) ? `${head}\n${info.hint}` : head
}
