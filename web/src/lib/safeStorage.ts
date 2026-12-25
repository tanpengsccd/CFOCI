/**
 * 安全的 localStorage 读写包装：
 * 在 Safari 无痕模式、禁用第三方存储、iframe 沙箱或配额超限时静默降级，
 * 避免顶层或初始化阶段抛出 SecurityError / QuotaExceededError 导致整页白屏。
 */
function resolveStorage(): Storage | null {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
      return null
    }
    const storage = globalThis.localStorage
    return storage && typeof storage.getItem === 'function' ? storage : null
  } catch {
    return null
  }
}

export function safeStorageGet(key: string, fallback = ''): string {
  const storage = resolveStorage()
  if (!storage) return fallback
  try {
    const val = storage.getItem(key)
    return val === null ? fallback : val
  } catch {
    return fallback
  }
}

export function safeStorageGetNullable(key: string): string | null {
  const storage = resolveStorage()
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

export function safeStorageSet(key: string, value: string): boolean {
  const storage = resolveStorage()
  if (!storage) return false
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export function safeStorageRemove(key: string): boolean {
  const storage = resolveStorage()
  if (!storage) return false
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}
