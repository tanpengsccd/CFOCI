/**
 * 高频新建表单「上次成功参数安全模板复用」工具（web-ux-engineering-standards §7 五条安全边界）：
 * 1. 禁止同名碰撞：名称类字段清空或自动去重，绝不原样复用旧名称；
 * 2. 敏感字段强制置空且零持久化：密码、私钥、Passphrase、Token、Secret、OTP、Webhook Secret 等绝不写入 localStorage；
 * 3. 上下文自适应：账号 / 区域 / 列表选项变化时自动校验并安全回退，绝不卡死在失效 ID；
 * 4. 显式重置入口：配套 FormTemplateBanner 提供一键「恢复默认空白」；
 * 5. 安全默认开关重置：高风险或拓扑敏感开关复位为安全默认值。
 */

export const FORM_TEMPLATE_PREFIX = 'cfoci_tpl_v1:'

export type FormTemplateKey =
  | 'create_instance'
  | 'batch_hunt'
  | 'ip_rotate'
  | 'ssh_connection'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface StoredFormTemplate<T extends Record<string, unknown>> {
  v: 1
  savedAt: number
  data: Partial<T>
}

const SENSITIVE_KEY_PATTERN =
  /pass(word|wd|phrase)?|secret|token|private[_-]?key|ssh[_-]?(private|public)?[_-]?key|sshkey|otp|totp|webhook[_-]?secret|api[_-]?key|credential|auth[_-]?header|authorization|cookie|cloud[_-]?init|pem/i

function resolveStorage(custom?: StorageLike): StorageLike | null {
  if (custom) return custom
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    // 隐私模式或禁用存储时优雅降级
  }
  return null
}

export function templateStorageKey(key: FormTemplateKey): string {
  return `${FORM_TEMPLATE_PREFIX}${key}`
}

/** 判定键名是否属于敏感凭据/密钥字段（强制禁持久化、加载置空）。 */
export function isSensitiveFieldKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key)
}

function sanitizeValue(value: unknown, excludeSet: Set<string>): unknown {
  if (Array.isArray(value)) {
    return value.map(item => sanitizeValue(item, excludeSet))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (excludeSet.has(k) || isSensitiveFieldKey(k)) continue
      if (v === undefined || typeof v === 'function') continue
      out[k] = sanitizeValue(v, excludeSet)
    }
    return out
  }
  return value
}

/** 深度剥离敏感字段与显式排除字段，确保零凭据落入 localStorage。 */
export function stripSensitiveFields<T extends Record<string, unknown>>(
  raw: T,
  excludeKeys: readonly string[] = []
): Record<string, unknown> {
  const excludeSet = new Set(excludeKeys)
  return sanitizeValue(raw, excludeSet) as Record<string, unknown>
}

/**
 * 边界 ①：禁止同名碰撞。
 * - mode === 'clear'：直接返回空串（适用于实例名、SSH 档案名、DNS FQDN）
 * - mode === 'suffix'：自动递增去重后缀，绝不原样返回旧名称，且避开已有名称集合
 */
export function dedupeTemplateName(
  baseName: string,
  existingNames: readonly string[] = [],
  options: { mode?: 'clear' | 'suffix'; fallbackPrefix?: string } = {}
): string {
  const mode = options.mode ?? 'clear'
  if (mode === 'clear') return ''

  const trimmed = baseName.trim() || (options.fallbackPrefix ?? 'task')
  const match = trimmed.match(/^(.*?)-(\d+)$/)
  const stem = (match?.[1] || trimmed).trim() || 'task'
  const startNum = match ? Number(match[2]) + 1 : 2

  const taken = new Set(
    [trimmed, ...existingNames].map(s => s.trim().toLowerCase()).filter(Boolean)
  )

  let n = Math.max(2, Number.isFinite(startNum) ? startNum : 2)
  let candidate = `${stem}-${n}`
  while (taken.has(candidate.toLowerCase())) {
    n += 1
    candidate = `${stem}-${n}`
  }
  return candidate
}

/**
 * 边界 ③：单选上下文自适应（账号 / 区域 / 实例 / Zone）。
 * 当缓存值不在当前有效选项中时，自动安全回退到 fallback 或首项，绝不卡死在失效 ID。
 */
export function adaptContextOption<T extends string>(
  candidate: string | undefined | null,
  validValues: readonly T[],
  fallback: T
): T {
  const clean = typeof candidate === 'string' ? candidate.trim() : ''
  if (clean && validValues.includes(clean as T)) {
    return clean as T
  }
  if (fallback && (validValues.length === 0 || validValues.includes(fallback))) {
    return fallback
  }
  return (validValues[0] ?? fallback) as T
}

/**
 * 边界 ③：多选上下文自适应（如批量抢机的目标账号列表）。
 * 自动剔除已失效/已禁用 ID；若全部失效则回退到 fallback。
 */
export function adaptContextSelection(
  candidates: readonly string[] | undefined | null,
  validValues: readonly string[],
  fallback: readonly string[] = validValues
): string[] {
  const validSet = new Set(validValues)
  const kept = Array.isArray(candidates)
    ? [...new Set(candidates.filter(id => typeof id === 'string' && validSet.has(id)))]
    : []
  return kept.length > 0 ? kept : [...fallback]
}

export function saveFormTemplate<T extends Record<string, unknown>>(
  key: FormTemplateKey,
  data: T,
  options: {
    storage?: StorageLike
    excludeKeys?: readonly string[]
    now?: number
  } = {}
): boolean {
  const store = resolveStorage(options.storage)
  if (!store) return false
  try {
    const sanitized = stripSensitiveFields(data, options.excludeKeys)
    const payload: StoredFormTemplate<T> = {
      v: 1,
      savedAt: options.now ?? Date.now(),
      data: sanitized as Partial<T>
    }
    store.setItem(templateStorageKey(key), JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

export function loadFormTemplate<T extends Record<string, unknown>>(
  key: FormTemplateKey,
  options: { storage?: StorageLike } = {}
): StoredFormTemplate<T> | null {
  const store = resolveStorage(options.storage)
  if (!store) return null
  try {
    const raw = store.getItem(templateStorageKey(key))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredFormTemplate<T>>
    if (!parsed || parsed.v !== 1 || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return null
    }
    // 读取时二次剥离敏感字段，纵深防御被篡改的本地缓存
    const sanitized = stripSensitiveFields(parsed.data as Record<string, unknown>)
    return {
      v: 1,
      savedAt: typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0,
      data: sanitized as Partial<T>
    }
  } catch {
    return null
  }
}

export function clearFormTemplate(
  key: FormTemplateKey,
  options: { storage?: StorageLike } = {}
): void {
  const store = resolveStorage(options.storage)
  if (!store) return
  try {
    store.removeItem(templateStorageKey(key))
  } catch {
    // ignore
  }
}

/**
 * 统一套用安全表单模板（一次落地 5 条边界中的 ①②③⑤）。
 */
export function applySafeFormTemplate<T extends Record<string, unknown>>(params: {
  defaults: T
  saved: Partial<T> | null | undefined
  clearNameKeys?: readonly (keyof T)[]
  forceEmptyKeys?: readonly (keyof T)[]
  safeSwitchDefaults?: Partial<T>
  adaptContext?: (merged: T, saved: Partial<T>) => Partial<T>
}): { values: T; applied: boolean } {
  const base: T = { ...params.defaults }
  if (!params.saved || Object.keys(params.saved).length === 0) {
    return { values: base, applied: false }
  }

  const cleanSaved = stripSensitiveFields(params.saved as Record<string, unknown>) as Partial<T>
  const merged: T = { ...base }
  for (const [k, v] of Object.entries(cleanSaved)) {
    if (k in base && v !== undefined) {
      ;(merged as Record<string, unknown>)[k] = v
    }
  }

  // 边界 ①：清空名称字段防碰撞
  for (const key of params.clearNameKeys ?? []) {
    ;(merged as Record<string, unknown>)[String(key)] = ''
  }

  // 边界 ②：敏感字段强制置空
  for (const key of params.forceEmptyKeys ?? []) {
    ;(merged as Record<string, unknown>)[String(key)] = ''
  }

  // 边界 ③：上下文自适应
  if (params.adaptContext) {
    const adapted = params.adaptContext(merged, cleanSaved)
    Object.assign(merged, adapted)
  }

  // 边界 ⑤：高风险或拓扑敏感开关复位为安全默认值
  if (params.safeSwitchDefaults) {
    Object.assign(merged, params.safeSwitchDefaults)
  }

  return { values: merged, applied: true }
}
