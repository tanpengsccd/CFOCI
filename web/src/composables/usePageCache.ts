/**
 * 前端 L1 页面缓存（内存 Map + sessionStorage 双层）：
 * - 切菜单（如工作台 ↔ 任务队列 ↔ API/MCP ↔ 系统设置）或刷新浏览器时 0ms 瞬时渲染缓存；
 * - 缓存年龄 < 60s（默认）直接复用不发重复请求；超过 60s 仅静默拉取 D1 缓存快照（0 OCI 调用）；
 * - 按当前浏览器会话隔离，登出或 401 会话失效时通过 clearAllPageCaches() 彻底清空，绝不跨会话泄露。
 */

export const PAGE_CACHE_PREFIX = 'cfoci:l1cache:v1:'
export const DEFAULT_PAGE_CACHE_TTL_MS = 60_000

export const PAGE_CACHE_KEYS = {
  workspaceSummary: 'workspace:summary',
  huntList: 'hunt:list'
} as const

export const WORKSPACE_DIRTY_EVENT = 'cfoci:workspace-dirty'
export const HUNT_DIRTY_EVENT = 'cfoci:hunt-dirty'

function dispatchWindowEvent(type: string, detail?: Record<string, unknown>): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  const ev = typeof CustomEvent === 'function'
    ? new CustomEvent(type, detail ? { detail } : undefined)
    : ({ type, detail } as unknown as Event)
  window.dispatchEvent(ev)
}

/**
 * 统一工作台写后标脏入口：
 * 始终先同步清空前端 L1 workspaceSummary 缓存（确保工作台未挂载时切回也不读旧缓存），
 * 再派发窗口事件通知当前已挂载的工作台静默刷新。
 */
export function markWorkspaceDirty(accountId?: string): void {
  invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
  dispatchWindowEvent(WORKSPACE_DIRTY_EVENT, accountId ? { accountId } : undefined)
}

/**
 * 统一抢机任务写后标脏入口：
 * 同步清空 huntList 与 workspaceSummary L1 缓存，并通知任务队列与工作台即时刷新。
 */
export function markHuntDirty(accountId?: string): void {
  invalidatePageCache(PAGE_CACHE_KEYS.huntList)
  markWorkspaceDirty(accountId)
  dispatchWindowEvent(HUNT_DIRTY_EVENT, accountId ? { accountId } : undefined)
}

export interface PageCacheEntry<T> {
  data: T
  storedAt: number
}

const memoryCache = new Map<string, PageCacheEntry<unknown>>()

function getSessionStore(): Storage | null {
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage) {
      return sessionStorage
    }
  } catch {
    // 隐私模式或受限环境可能禁用 sessionStorage
  }
  return null
}

export function getPageCache<T>(key: string): PageCacheEntry<T> | null {
  const mem = memoryCache.get(key)
  if (mem) {
    return mem as PageCacheEntry<T>
  }
  const store = getSessionStore()
  if (!store) return null
  try {
    const raw = store.getItem(`${PAGE_CACHE_PREFIX}${key}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PageCacheEntry<T>>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.storedAt !== 'number' || !('data' in parsed)) {
      return null
    }
    const entry: PageCacheEntry<T> = {
      data: parsed.data as T,
      storedAt: parsed.storedAt
    }
    memoryCache.set(key, entry)
    return entry
  } catch {
    return null
  }
}

export function isPageCacheFresh(
  entry: PageCacheEntry<unknown> | null,
  ttlMs = DEFAULT_PAGE_CACHE_TTL_MS,
  nowMs = Date.now()
): boolean {
  if (!entry) return false
  return nowMs - entry.storedAt < ttlMs
}

export function setPageCache<T>(
  key: string,
  data: T,
  nowMs = Date.now()
): PageCacheEntry<T> {
  const entry: PageCacheEntry<T> = { data, storedAt: nowMs }
  memoryCache.set(key, entry)
  const store = getSessionStore()
  if (store) {
    try {
      store.setItem(`${PAGE_CACHE_PREFIX}${key}`, JSON.stringify(entry))
    } catch {
      // 超出配额或只读时优雅退化为纯内存缓存
    }
  }
  return entry
}

export function invalidatePageCache(key?: string): void {
  const store = getSessionStore()
  if (key) {
    memoryCache.delete(key)
    if (store) {
      try {
        store.removeItem(`${PAGE_CACHE_PREFIX}${key}`)
      } catch {
        // ignore
      }
    }
    return
  }

  memoryCache.clear()
  if (store) {
    try {
      const toRemove: string[] = []
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i)
        if (k && k.startsWith(PAGE_CACHE_PREFIX)) toRemove.push(k)
      }
      for (const k of toRemove) store.removeItem(k)
    } catch {
      // ignore
    }
  }
}

export function clearAllPageCaches(): void {
  invalidatePageCache()
}

/** 仅用于单元测试模拟浏览器 F5 刷新（清空内存 Map，保留 sessionStorage）。 */
export function resetPageCacheMemoryForTesting(): void {
  memoryCache.clear()
}
