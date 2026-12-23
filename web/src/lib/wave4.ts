/**
 * Wave 4 纯逻辑模块：WebAuthn Passkey 工具、API Token / OAuth 2.1 表单校验与分组、
 * 以及严格脱敏的 MCP / IDE / uTools / OpenAPI 配置片段生成器。
 */
import type {
  ApiTokenDTO,
  ApiTokenScope,
  PasskeyStatusDTO,
  McpToolInfoDTO
} from '@/api/types'
import { ApiError } from '@/api/http'

export type Wave4Lang = 'zh-CN' | 'en'

export const DEFAULT_EXAMPLE_ORIGIN = 'https://oci.example.com'
export const DEMO_TOKEN_PLACEHOLDER = 'cfoci_demo_token_placeholder'
export const TOKEN_EXPIRY_PRESETS = [30, 90, 365, 0] as const

/* ---------- WebAuthn Passkey ---------- */

export function defaultEnrollMethod(supported: boolean) {
  return supported ? 'passkey' : 'totp'
}

export function passkeyLoginState(status: PasskeyStatusDTO | null, supported: boolean) {
  if (!status) return 'unknown'
  if (status.count === 0) return 'unbound'
  if (status.count > 0) {
    if (!supported || status.rpSupported === false) return 'restricted'
    if (status.available) return 'ready'
  }
  return 'unknown'
}

export interface PasskeySupportEnv {
  isSecureContext?: boolean
  hostname?: string
  port?: string
  PublicKeyCredential?: unknown
  credentials?: {
    create?: unknown
    get?: unknown
  } | null
}

export interface PasskeySupportCheck {
  supported: boolean
  reason: string
  code?: 'ok' | 'insecure_context' | 'bare_ip' | 'unsupported'
}

/**
 * 检测主机名是否为裸 IPv4 / IPv6 字面量（如 127.0.0.1、::1、[fe80::1]、198.51.100.10）。
 * WebAuthn 规范要求 RP ID 必须为有效域名或 localhost，裸 IP 访问必然触发浏览器 SecurityError。
 */
export function isBareIpHostname(hostname?: string | null): boolean {
  const raw = (hostname || '').trim().replace(/^\[|\]$/g, '')
  if (!raw) return false
  // IPv6 字面量必含冒号，合法 DNS 域名不含冒号
  if (raw.includes(':')) return true
  // 点分十进制 IPv4
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(raw)) {
    return raw.split('.').every(part => {
      const n = Number(part)
      return Number.isInteger(n) && n >= 0 && n <= 255
    })
  }
  // 纯整数或十六进制 IPv4 表示（如 2130706433 / 0x7f000001）
  if (/^\d+$/.test(raw) || /^0x[0-9a-f]+$/i.test(raw)) return true
  return false
}

/**
 * 检查当前浏览器与上下文是否支持 WebAuthn Passkey（需 HTTPS 或 localhost 域名上下文 + PublicKeyCredential）。
 */
export function isPasskeySupported(
  env?: PasskeySupportEnv,
  lang: Wave4Lang = 'zh-CN'
): PasskeySupportCheck {
  const isEn = lang === 'en'
  const secure = env
    ? env.isSecureContext !== false
    : (typeof window !== 'undefined' ? window.isSecureContext !== false : false)
  const hostname = env
    ? (env.hostname ?? '')
    : (typeof window !== 'undefined' ? (window.location?.hostname ?? '') : '')
  const port = env
    ? (env.port ?? '')
    : (typeof window !== 'undefined' ? (window.location?.port ?? '') : '')
  const pkc = env
    ? env.PublicKeyCredential
    : (typeof window !== 'undefined' ? (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential : undefined)
  const creds = env
    ? env.credentials
    : (typeof navigator !== 'undefined' ? navigator.credentials : undefined)

  if (isBareIpHostname(hostname)) {
    const localHint = port ? `http://localhost:${port}` : 'http://localhost:<端口>'
    const localHintEn = port ? `http://localhost:${port}` : 'http://localhost:<port>'
    return {
      supported: false,
      code: 'bare_ip',
      reason: isEn
        ? `WebAuthn requires a domain name or localhost (bare IP "${hostname}" cannot be used as an RP ID). Please switch to ${localHintEn} or an HTTPS domain before binding a Passkey.`
        : `WebAuthn 要求域名或 localhost（裸 IP「${hostname}」无法作为 RP ID）：请改用 ${localHint} 或 HTTPS 域名访问后再绑定 Passkey。`
    }
  }
  if (!secure) {
    return {
      supported: false,
      code: 'insecure_context',
      reason: isEn
        ? 'WebAuthn Passkeys require a secure context (HTTPS or localhost).'
        : 'WebAuthn Passkey 仅在安全上下文（HTTPS 或 localhost）下可用。'
    }
  }
  if (typeof pkc !== 'function' && typeof pkc !== 'object') {
    return {
      supported: false,
      code: 'unsupported',
      reason: isEn
        ? 'This browser does not support WebAuthn Passkeys (PublicKeyCredential unavailable).'
        : '当前浏览器不支持 WebAuthn Passkey（缺少 PublicKeyCredential 接口）。'
    }
  }
  if (!pkc || !creds || typeof creds.create !== 'function' || typeof creds.get !== 'function') {
    return {
      supported: false,
      code: 'unsupported',
      reason: isEn
        ? 'Browser WebAuthn credentials API is unavailable in this environment.'
        : '当前环境未启用浏览器 WebAuthn 凭据接口，无法调用通行密钥。'
    }
  }
  return { supported: true, reason: '', code: 'ok' }
}

export interface PasskeySectionGate {
  /** 当环境不支持 WebAuthn 且尚无历史已绑定 Passkey 时，直接阻断折叠区展开（§2.1 铁律 2 折叠门禁） */
  sectionLocked: boolean
  sectionLockReason: string
  /** 即使允许展开（已有历史绑定用于查看/吊销防自锁），新增绑定区仍保持真锁定 */
  enrollLocked: boolean
  enrollLockReason: string
}

/**
 * 评估 Passkey 设置折叠区的门禁态：
 * - 环境不支持（如裸 IP 127.0.0.1 / 非安全上下文 / 浏览器不支持）且无历史绑定：阻断整个 CollapsibleSection 展开；
 * - 环境不支持但已有历史绑定：允许展开查看和移除历史密钥（防自锁），仅用 LockedControlGuard 锁定新增绑定区；
 * - 环境就绪：完全解锁。
 */
export function evaluatePasskeySectionGate(
  support: PasskeySupportCheck,
  existingCount: number
): PasskeySectionGate {
  if (support.supported) {
    return {
      sectionLocked: false,
      sectionLockReason: '',
      enrollLocked: false,
      enrollLockReason: ''
    }
  }
  const hasExisting = existingCount > 0
  return {
    sectionLocked: !hasExisting,
    sectionLockReason: !hasExisting ? support.reason : '',
    enrollLocked: true,
    enrollLockReason: support.reason
  }
}

/**
 * 兼容后端返回 `{ publicKey: ... }` 或直接返回 `PublicKeyCredential*OptionsJSON` 的自动解包。
 */
export function unwrapWebAuthnOptions<T extends Record<string, unknown> = Record<string, unknown>>(raw: unknown): T {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid WebAuthn challenge options')
  }
  const obj = raw as Record<string, unknown>
  if (obj.publicKey && typeof obj.publicKey === 'object' && !Array.isArray(obj.publicKey)) {
    return obj.publicKey as T
  }
  return obj as T
}

export interface MappedPasskeyError {
  message: string
  cancelled: boolean
}

/**
 * 将 WebAuthn 浏览器异常与后端错误映射为友好文案；用户主动取消（NotAllowedError/AbortError）不堆叠刺眼报错。
 */
export function mapPasskeyError(
  err: unknown,
  stage: 'options' | 'ceremony' | 'verify',
  lang: Wave4Lang = 'zh-CN',
  operation: 'login' | 'register' = 'register'
): MappedPasskeyError {
  const isEn = lang === 'en'

  const e = err as { name?: string; code?: string; message?: string; cause?: { name?: string } } | null
  const name = e?.cause?.name || e?.name || ''
  const code = e?.code || ''

  const recovery = isEn
    ? 'If the domain changed or the database was rebuilt, sign in with your password and register a new Passkey.'
    : '若更换了域名或重建了数据库，请先用口令登录，再重新绑定 Passkey。'
  const noCredential = stage === 'ceremony' && name !== 'NotAllowedError' && (
    name === 'NotFoundError' || e?.message === 'Authentication was not completed' ||
    /no (?:matching |available )?(?:credentials?|passkeys?)/i.test(e?.message ?? '')
  )
  if (code === 'passkey_unknown_credential' || noCredential) {
    return { cancelled: false, message: (isEn ? 'No matching Passkey. ' : '未找到匹配的 Passkey。') + recovery }
  }
  if (err instanceof ApiError) return { message: err.display, cancelled: false }
  if (operation === 'login' && name === 'NotAllowedError') {
    return {
      cancelled: true,
      message: (isEn ? 'Sign-in cancelled, timed out or no matching Passkey found. ' : '已取消、超时或没有匹配的 Passkey。') + recovery
    }
  }
  if (
    name === 'NotAllowedError' ||
    name === 'AbortError' ||
    code === 'ERROR_CEREMONY_ABORTED'
  ) {
    return {
      cancelled: true,
      message: isEn
        ? 'Passkey verification was cancelled or timed out. You can try again anytime.'
        : '已取消 Passkey 验证或操作超时，可随时重试。'
    }
  }

  if (name === 'InvalidStateError' || code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return {
      cancelled: false,
      message: isEn
        ? 'This authenticator is already registered for your account.'
        : '该生物识别设备或安全密钥已绑定到当前账号，无需重复添加。'
    }
  }

  if (name === 'NotSupportedError' || name === 'ConstraintError' || code === 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT') {
    return {
      cancelled: false,
      message: isEn
        ? 'Your device or authenticator does not support the required Passkey verification.'
        : '当前设备或安全密钥不支持所需的 Passkey 生物识别/PIN 校验。'
    }
  }

  if (name === 'SecurityError' || code === 'ERROR_INVALID_RP_ID' || code === 'ERROR_INVALID_DOMAIN') {
    return {
      cancelled: false,
      message: isEn
        ? 'Passkey origin mismatch. Please access the panel via HTTPS or localhost matching the configured domain.'
        : '站点域名与 WebAuthn 依赖方（RP ID）不匹配，请通过正确的 HTTPS 域名或 localhost 访问。'
    }
  }

  if (stage === 'options') {
    return {
      cancelled: false,
      message: isEn ? 'Failed to start Passkey challenge.' : '获取 Passkey 挑战参数失败，请稍后重试。'
    }
  }
  if (stage === 'verify') {
    return {
      cancelled: false,
      message: isEn ? 'Passkey verification failed on the server.' : '服务端校验 Passkey 凭据未通过，请重试。'
    }
  }
  return {
    cancelled: false,
    message: isEn
      ? 'Could not complete Passkey authentication on this device.'
      : '未能在本机完成 Passkey 验证，请确认设备已解锁并重试。'
  }
}

export function formatPasskeyTransport(transport: string, lang: Wave4Lang = 'zh-CN'): string {
  const isEn = lang === 'en'
  const key = transport.trim().toLowerCase()
  const map: Record<string, { zh: string; en: string }> = {
    internal: { zh: '本机生物识别', en: 'Built-in' },
    hybrid: { zh: '跨设备 Passkey', en: 'Hybrid' },
    usb: { zh: 'USB 安全密钥', en: 'USB Key' },
    nfc: { zh: 'NFC', en: 'NFC' },
    ble: { zh: '蓝牙', en: 'Bluetooth' },
    'smart-card': { zh: '智能卡', en: 'Smart Card' }
  }
  const hit = map[key]
  return hit ? (isEn ? hit.en : hit.zh) : transport
}

/* ---------- API Token & OAuth 2.1 ---------- */

/**
 * 将超长 OAuth 2.1 client_id（如 RFC 7591 动态注册生成的 HMAC 签名 ID）缩略为首尾可读形式，
 * 避免在列表中横向溢出或撞击右侧时间戳。超过 maxLen（默认 34）时格式化为「前18位…后8位」。
 */
export function formatOAuthClientId(
  clientId?: string | null,
  maxLen = 34,
  head = 18,
  tail = 8
): string {
  const raw = (clientId || '').trim()
  if (!raw) return ''
  if (raw.length <= maxLen) return raw
  const safeHead = Math.max(1, head)
  const safeTail = Math.max(1, tail)
  if (safeHead + safeTail + 1 >= raw.length) return raw
  return `${raw.slice(0, safeHead)}…${raw.slice(-safeTail)}`
}

export interface TokenPartitionResult {
  staticTokens: ApiTokenDTO[]
  oauthTokens: ApiTokenDTO[]
  activeStaticCount: number
  activeOauthCount: number
  activeTotalCount: number
}

export function isTokenActive(item: ApiTokenDTO, nowMs = Date.now()): boolean {
  if (item.revokedAt) return false
  if (item.expiresAt) {
    const exp = new Date(item.expiresAt).getTime()
    if (!Number.isNaN(exp) && exp <= nowMs) return false
  }
  return item.active !== false
}

export function formatTokenStatus(
  item: ApiTokenDTO,
  lang: Wave4Lang = 'zh-CN',
  nowMs = Date.now()
): { key: 'active' | 'revoked' | 'expired'; label: string; tone: 'success' | 'danger' | 'warning' } {
  const isEn = lang === 'en'
  if (item.revokedAt) {
    return { key: 'revoked', label: isEn ? 'Revoked' : '已吊销', tone: 'danger' }
  }
  if (item.expiresAt) {
    const exp = new Date(item.expiresAt).getTime()
    if (!Number.isNaN(exp) && exp <= nowMs) {
      return { key: 'expired', label: isEn ? 'Expired' : '已过期', tone: 'warning' }
    }
  }
  if (item.active === false) {
    return { key: 'revoked', label: isEn ? 'Inactive' : '已失效', tone: 'danger' }
  }
  return { key: 'active', label: isEn ? 'Active' : '生效中', tone: 'success' }
}

/**
 * 将 `/api/tokens` 返回的令牌列表拆分为静态令牌（`static`）与 OAuth 2.1 授权（`oauth`）。
 */
export function partitionTokens(items: ApiTokenDTO[], nowMs = Date.now()): TokenPartitionResult {
  const staticTokens: ApiTokenDTO[] = []
  const oauthTokens: ApiTokenDTO[] = []
  let activeStaticCount = 0
  let activeOauthCount = 0

  for (const item of items) {
    const active = isTokenActive(item, nowMs)
    if (item.kind === 'oauth') {
      oauthTokens.push(item)
      if (active) activeOauthCount++
    } else {
      staticTokens.push(item)
      if (active) activeStaticCount++
    }
  }

  return {
    staticTokens,
    oauthTokens,
    activeStaticCount,
    activeOauthCount,
    activeTotalCount: activeStaticCount + activeOauthCount
  }
}

export interface IssueTokenFormInput {
  name: string
  scope: ApiTokenScope
  accountIds: string[]
  expiresInDays: number
}

export interface IssueTokenValidationResult {
  valid: boolean
  error: string
  payload?: {
    name: string
    scope: ApiTokenScope
    accountIds?: string[]
    expiresInDays?: number
  }
}

export function validateIssueTokenForm(
  input: IssueTokenFormInput,
  lang: Wave4Lang = 'zh-CN'
): IssueTokenValidationResult {
  const isEn = lang === 'en'
  const name = input.name.trim()
  if (!name) {
    return {
      valid: false,
      error: isEn ? 'Please enter a descriptive token name.' : '请填写令牌名称（如 Cursor IDE、uTools 助手）。'
    }
  }
  if (name.length > 64) {
    return {
      valid: false,
      error: isEn ? 'Token name must be 64 characters or fewer.' : '令牌名称不能超过 64 个字符。'
    }
  }
  if (input.scope !== 'read' && input.scope !== 'full') {
    return {
      valid: false,
      error: isEn ? 'Token scope must be read or full.' : '权限作用域仅支持只读（read）或完整运维（full）。'
    }
  }
  const days = Number(input.expiresInDays)
  if (!Number.isFinite(days) || days < 0 || days > 3650 || !Number.isInteger(days)) {
    return {
      valid: false,
      error: isEn ? 'Expiration days must be an integer between 0 (never) and 3650.' : '有效期须为 0（永不过期）至 3650 之间的整数天。'
    }
  }

  const dedupedAccounts = Array.from(new Set(input.accountIds.map(id => id.trim()).filter(Boolean)))
  return {
    valid: true,
    error: '',
    payload: {
      name,
      scope: input.scope,
      ...(dedupedAccounts.length > 0 ? { accountIds: dedupedAccounts } : {}),
      ...(days > 0 ? { expiresInDays: days } : { expiresInDays: 0 })
    }
  }
}

/* ---------- 脱敏 MCP / IDE / uTools / OpenAPI 配置片段生成器 ---------- */

/**
 * 规范化示例/面板地址：默认始终使用严格脱敏的 `https://oci.example.com`。
 */
export function normalizeOriginForSnippet(raw?: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '')
  if (!trimmed) return DEFAULT_EXAMPLE_ORIGIN
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.protocol}//${parsed.host}`
    }
  } catch {
    // ignore invalid URL
  }
  return DEFAULT_EXAMPLE_ORIGIN
}

export function buildMcpHttpSnippet(
  origin = DEFAULT_EXAMPLE_ORIGIN,
  tokenPlaceholder = DEMO_TOKEN_PLACEHOLDER
): string {
  const base = normalizeOriginForSnippet(origin)
  return JSON.stringify({
    mcpServers: {
      'cfoci': {
        url: `${base}/mcp`,
        headers: {
          Authorization: `Bearer ${tokenPlaceholder}`
        }
      }
    }
  }, null, 2)
}

export function buildMcpStdioSingleSnippet(
  origin = DEFAULT_EXAMPLE_ORIGIN,
  tokenPlaceholder = DEMO_TOKEN_PLACEHOLDER
): string {
  const base = normalizeOriginForSnippet(origin)
  return JSON.stringify({
    mcpServers: {
      'cfoci': {
        command: 'node',
        args: ['scripts/mcp-stdio-bridge.mjs'],
        env: {
          CFOCI_URL: base,
          CFOCI_API_TOKEN: tokenPlaceholder
        }
      }
    }
  }, null, 2)
}

export function buildMcpStdioMultiSnippet(
  primaryOrigin = DEFAULT_EXAMPLE_ORIGIN,
  secondaryOrigin = 'https://oci-lab.example.com'
): string {
  const primary = normalizeOriginForSnippet(primaryOrigin)
  const secondary = normalizeOriginForSnippet(secondaryOrigin)
  const sites = JSON.stringify([
    { alias: 'prod', url: primary, token: DEMO_TOKEN_PLACEHOLDER },
    { alias: 'lab', url: secondary, token: DEMO_TOKEN_PLACEHOLDER }
  ])
  return JSON.stringify({
    mcpServers: {
      'cfoci': {
        command: 'node',
        args: ['scripts/mcp-stdio-bridge.mjs'],
        env: {
          CFOCI_SITES: sites
        }
      }
    }
  }, null, 2)
}

export function buildOpenApiCurlSnippet(
  origin = DEFAULT_EXAMPLE_ORIGIN,
  tokenPlaceholder = DEMO_TOKEN_PLACEHOLDER
): string {
  const base = normalizeOriginForSnippet(origin)
  return [
    `# 1. 验证当前令牌作用域与能力（uTools / 脚本自检）`,
    `curl -sS -H "Authorization: Bearer ${tokenPlaceholder}" "${base}/api/v1/me"`,
    ``,
    `# 2. 获取实时 OpenAPI 3.1 规范（公开可读）`,
    `curl -sS "${base}/api/v1/openapi.json"`,
    ``,
    `# 3. 带弱 ETag 条件拉取实例列表（未变化返回 304）`,
    `curl -i -H "X-API-Key: ${tokenPlaceholder}" "${base}/api/v1/instances"`
  ].join('\n')
}

export function buildUtoolsConfigSnippet(
  origin = DEFAULT_EXAMPLE_ORIGIN,
  tokenPlaceholder = DEMO_TOKEN_PLACEHOLDER
): string {
  const base = normalizeOriginForSnippet(origin)
  return JSON.stringify({
    baseUrl: base,
    healthEndpoint: `${base}/api/v1/me`,
    authHeaders: [
      `Authorization: Bearer ${tokenPlaceholder}`,
      `X-API-Key: ${tokenPlaceholder}`
    ],
    exposedCorsHeaders: ['X-CFOCI-Token-Scope', 'ETag', 'X-Request-Id']
  }, null, 2)
}

export function groupMcpTools(tools: McpToolInfoDTO[]): {
  readTools: McpToolInfoDTO[]
  fullTools: McpToolInfoDTO[]
} {
  const readTools: McpToolInfoDTO[] = []
  const fullTools: McpToolInfoDTO[] = []
  for (const tool of tools) {
    if (tool.scope === 'mcp:full' || tool.scope === 'full') {
      fullTools.push(tool)
    } else {
      readTools.push(tool)
    }
  }
  return { readTools, fullTools }
}
