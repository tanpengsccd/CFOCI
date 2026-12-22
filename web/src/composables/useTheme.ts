import { computed, ref } from 'vue'

export type ThemeMode = 'system' | 'light' | 'dark'

export const THEME_STORAGE_KEY = 'cfoci-theme'

export function normalizeThemeMode(value: unknown, fallback: ThemeMode = 'system'): ThemeMode {
  const v = String(value ?? '').trim().toLowerCase()
  if (v === 'system' || v === 'auto') return 'system'
  if (v === 'light') return 'light'
  if (v === 'dark') return 'dark'
  return fallback
}

export function resolveDarkState(mode: ThemeMode, systemDark: boolean): boolean {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  return systemDark
}

export function readStoredThemeMode(storage?: Pick<Storage, 'getItem'> | null): ThemeMode {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return 'system'
    const raw = store.getItem(THEME_STORAGE_KEY) ?? store.getItem('cfoci.theme') ??
      store.getItem('cf-oci-theme') ?? store.getItem('cf_oci_theme') ?? store.getItem('oci.theme')
    return normalizeThemeMode(raw, 'system')
  } catch {
    return 'system'
  }
}

function getSystemDark(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

/**
 * Dark Reader 官方协议按需加锁：
 * - 深色解析态：<head> 中严格保留恰好 1 份 <meta name="darkreader-lock"> 且 color-scheme="dark"
 * - 浅色解析态：彻底移除全部 <meta name="darkreader-lock">（0 份）且 color-scheme="light"
 */
export function syncDarkReaderMeta(dark: boolean, doc: Document | null = typeof document !== 'undefined' ? document : null): void {
  if (!doc) return
  const resolved = dark ? 'dark' : 'light'
  if (doc.documentElement) {
    if (doc.documentElement.style) {
      doc.documentElement.style.colorScheme = resolved
    }
    if (doc.documentElement.classList) {
      doc.documentElement.classList.toggle('dark', dark)
    }
    if (doc.documentElement.dataset) {
      doc.documentElement.dataset.theme = resolved
    }
  }
  if (doc.body?.classList) {
    doc.body.classList.toggle('dark', dark)
    doc.body.classList.toggle('light', !dark)
  }

  const head = doc.head
  if (!head) return

  let cs = head.querySelector('meta[name="color-scheme"]')
  if (!cs) {
    cs = doc.createElement('meta')
    cs.setAttribute('name', 'color-scheme')
    head.appendChild(cs)
  }
  cs.setAttribute('content', resolved)

  const locks = Array.from(head.querySelectorAll('meta[name="darkreader-lock"]'))
  if (dark) {
    for (const extra of locks.slice(1)) {
      extra.remove()
    }
    if (locks.length === 0) {
      const lock = doc.createElement('meta')
      lock.setAttribute('name', 'darkreader-lock')
      head.appendChild(lock)
    }
  } else {
    for (const el of locks) {
      el.remove()
    }
  }
}

const themeMode = ref<ThemeMode>(readStoredThemeMode())
const systemDark = ref<boolean>(getSystemDark())
const isDark = computed(() => resolveDarkState(themeMode.value, systemDark.value))

export function syncDomTheme(): void {
  syncDarkReaderMeta(isDark.value)
}

export function setThemeMode(next: ThemeMode | string): void {
  const normalized = normalizeThemeMode(next, 'system')
  themeMode.value = normalized
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(THEME_STORAGE_KEY, normalized)
    }
  } catch {
    // 无痕或禁用存储模式下静默降级
  }
  syncDomTheme()
}

export function cycleThemeMode(): ThemeMode {
  const order: ThemeMode[] = ['system', 'light', 'dark']
  const idx = order.indexOf(themeMode.value)
  const next = order[(idx + 1) % order.length] ?? 'system'
  setThemeMode(next)
  return next
}

let listenersBound = false
function ensureListeners(): void {
  if (listenersBound || typeof window === 'undefined') return
  listenersBound = true
  try {
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const onChange = (e: MediaQueryListEvent) => {
        systemDark.value = Boolean(e.matches)
        syncDomTheme()
      }
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange)
      else if (typeof mq.addListener === 'function') mq.addListener(onChange)
    }
  } catch {
    // ignore in minimal shims
  }
  window.addEventListener('storage', (ev: StorageEvent) => {
    if (ev.key === THEME_STORAGE_KEY) {
      themeMode.value = normalizeThemeMode(ev.newValue, 'system')
      syncDomTheme()
    }
  })
}

export function useTheme() {
  ensureListeners()
  syncDomTheme()
  return {
    themeMode,
    isDark,
    systemDark,
    setThemeMode,
    cycleThemeMode
  }
}
