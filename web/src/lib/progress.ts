import { computed, ref, watch } from 'vue'
import { pendingRoute, routeLoading } from '@/router/loading'

export interface OptimisticSubTab {
  path: string
  zh: string
  en: string
}

/** 统一全局顶部快闪进度条协调器：聚合路由分包、页内子标签/异步组件与前台 API 请求 */
export const activeChunkCount = ref(0)
export const activeApiCount = ref(0)
export const tabPulseActive = ref(false)
export const globalProgressFinishing = ref(false)
export const optimisticSubTab = ref<OptimisticSubTab | null>(null)

/** 任意一种前台加载激活时立刻为 true（0ms 响应） */
export const globalProgressActive = computed(() =>
  routeLoading.value ||
  activeChunkCount.value > 0 ||
  activeApiCount.value > 0 ||
  tabPulseActive.value
)

let tabPulseTimer: ReturnType<typeof setTimeout> | null = null
let finishTimer: ReturnType<typeof setTimeout> | null = null
let minHoldTimer: ReturnType<typeof setTimeout> | null = null
let activeStartedAt = 0

/** 静默后台探活与事件流端点，绝不触发顶部进度条 */
const SILENT_API_PREFIXES = [
  '/api/health',
  '/api/events',
  '/api/status'
]

export function shouldTrackApiPath(path: string, opts?: { silent?: boolean }): boolean {
  if (opts?.silent) return false
  const clean = path.split('?')[0] ?? path
  for (const prefix of SILENT_API_PREFIXES) {
    if (clean === prefix || clean.startsWith(`${prefix}/`)) return false
  }
  return true
}

function scheduleTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    return window.setTimeout(fn, ms) as unknown as ReturnType<typeof setTimeout>
  }
  return setTimeout(fn, ms)
}

function cancelTimeout(id: ReturnType<typeof setTimeout> | null): void {
  if (id === null) return
  if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
    window.clearTimeout(id as unknown as number)
    return
  }
  clearTimeout(id)
}

function clearTimers() {
  if (finishTimer !== null) {
    cancelTimeout(finishTimer)
    finishTimer = null
  }
  if (minHoldTimer !== null) {
    cancelTimeout(minHoldTimer)
    minHoldTimer = null
  }
}

watch(globalProgressActive, (active, prev) => {
  if (active) {
    clearTimers()
    globalProgressFinishing.value = false
    if (!prev) activeStartedAt = Date.now()
    return
  }
  if (!prev) return
  clearTimers()
  const elapsed = activeStartedAt > 0 ? Date.now() - activeStartedAt : 120
  const holdMs = elapsed < 120 ? 120 - elapsed : 0
  const startFinish = () => {
    minHoldTimer = null
    globalProgressFinishing.value = true
    finishTimer = scheduleTimeout(() => {
      finishTimer = null
      globalProgressFinishing.value = false
    }, 180)
  }
  if (holdMs > 0) {
    globalProgressFinishing.value = true
    minHoldTimer = scheduleTimeout(startFinish, holdMs)
  } else {
    startFinish()
  }
}, { flush: 'sync' })

export function beginChunkLoading(): () => void {
  activeChunkCount.value++
  let ended = false
  return () => {
    if (ended) return
    ended = true
    activeChunkCount.value = Math.max(0, activeChunkCount.value - 1)
  }
}

export function beginApiLoading(): () => void {
  activeApiCount.value++
  let ended = false
  return () => {
    if (ended) return
    ended = true
    activeApiCount.value = Math.max(0, activeApiCount.value - 1)
  }
}

/** 页内子标签切换即时快闪反馈（即便目标子组件已缓存或命中 L1 缓存） */
export function pulseTabSwitch(durationMs = 220): void {
  if (tabPulseTimer !== null) {
    cancelTimeout(tabPulseTimer)
    tabPulseTimer = null
  }
  tabPulseActive.value = true
  tabPulseTimer = scheduleTimeout(() => {
    tabPulseTimer = null
    tabPulseActive.value = false
  }, Math.max(120, durationMs))
}

export function setOptimisticSubTab(tab: OptimisticSubTab | null): void {
  optimisticSubTab.value = tab
}

export function resetGlobalProgressForTesting(): void {
  clearTimers()
  if (tabPulseTimer !== null) {
    cancelTimeout(tabPulseTimer)
    tabPulseTimer = null
  }
  routeLoading.value = false
  pendingRoute.value = null
  activeChunkCount.value = 0
  activeApiCount.value = 0
  tabPulseActive.value = false
  globalProgressFinishing.value = false
  optimisticSubTab.value = null
  activeStartedAt = 0
}
