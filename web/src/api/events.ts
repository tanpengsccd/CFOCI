import { locale } from '@/i18n'
import { AUTH_REQUIRED_EVENT } from './http'
import type { StatusDTO } from './types'

/**
 * 实时事件流客户端（优先 Cloudflare DO WebSocket Hibernation，自动降级 SSE）：
 * - WebSocket 通道空闲 0 GB-s 计费，无 55s 强断流；
 * - 仅当反代未透传 Upgrade 或运行环境不支持 WebSocket 时优雅降级为 EventSource SSE；
 * - SSE 收到后端例行 `event: rollover` 帧时静默平滑续连，不闪红、不触发全量刷新风暴；
 * - 监听 document.visibilitychange：切后台超 60s 主动优雅断开，切回前台平滑重连；
 * - 真实建连失败主动关闭旧实例并按 3s → 6s → 12s → 30s → 60s 带抖动指数退避重连。
 */

export type ServerEventType =
  | 'instance.updated'
  | 'instance.removed'
  | 'instance.error'
  | 'instance.network'
  | 'account.status'
  | 'sync.started'
  | 'sync.finished'
  | 'job.updated'

export interface ServerEvent {
  type: ServerEventType
  at: string
  instanceId?: string
  accountId?: string
  state?: string
  message?: string
  data?: unknown
}

export type EventTransport = 'ws' | 'sse'
export type EventOpenReason = 'initial' | 'reconnect' | 'rollover' | 'visibility'

export interface EventOpenMeta {
  reason: EventOpenReason
  transport: EventTransport
  hiddenDurationMs?: number
}

export interface EventHandlers {
  onEvent?: (event: ServerEvent) => void
  /** 连接建立时触发。routine rollover 传 reconnected=false 且 meta.reason='rollover'。 */
  onOpen?: (reconnected: boolean, meta?: EventOpenMeta) => void
  onError?: () => void
}

export interface ConnectEventsOptions {
  /** 页面切入后台超过该毫秒数后优雅挂起连接，默认 60_000ms */
  backgroundSuspendMs?: number
  /** 退避阶梯，默认 [3000, 6000, 12000, 30000, 60000] */
  backoffStepsMs?: readonly number[]
  /** 随机数函数（单测可注入固定值消除抖动不确定性） */
  random?: () => number
  /** 时钟函数（单测可注入） */
  now?: () => number
}

export const EVENT_BACKOFF_STEPS_MS = [3_000, 6_000, 12_000, 30_000, 60_000] as const
export const BACKGROUND_SUSPEND_DELAY_MS = 60_000

const ALL_TYPES: ServerEventType[] = [
  'instance.updated', 'instance.removed', 'instance.error', 'instance.network',
  'account.status', 'sync.started', 'sync.finished', 'job.updated'
]

function buildWsUrl(lang: string): string | null {
  if (typeof window === 'undefined' || !window.location?.host) return null
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${window.location.host}/api/events?lang=${encodeURIComponent(lang)}`
}

export function computeBackoffDelayMs(
  attempt: number,
  steps: readonly number[] = EVENT_BACKOFF_STEPS_MS,
  random: () => number = Math.random
): number {
  const safeSteps = steps.length > 0 ? steps : EVENT_BACKOFF_STEPS_MS
  const idx = Math.max(0, Math.min(attempt, safeSteps.length - 1))
  const base = safeSteps[idx] ?? 60_000
  return Math.round(base * (0.85 + random() * 0.3))
}

/**
 * 建立实时事件流连接，返回断开函数。
 *
 * 只在整个应用生命周期内连一条，优先走 WebSocket Hibernation，不可用时自动降级 SSE。
 */
export function connectEvents(handlers: EventHandlers, options: ConnectEventsOptions = {}): () => void {
  // 演示站：事件来自浏览器里的模拟后端，见 @/demo/server。
  if (import.meta.env.VITE_DEMO === 'true') {
    let stop = () => {}
    let closed = false
    void import('@/demo/server').then(m => { if (!closed) stop = m.demoConnect(handlers) })
    return () => { closed = true; stop() }
  }

  const backgroundSuspendMs = options.backgroundSuspendMs ?? BACKGROUND_SUSPEND_DELAY_MS
  const backoffStepsMs = options.backoffStepsMs ?? EVENT_BACKOFF_STEPS_MS
  const random = options.random ?? Math.random
  const now = options.now ?? Date.now

  let socket: WebSocket | null = null
  let source: EventSource | null = null
  let openedOnce = false
  let closed = false
  let wsDisabledForProxy = false
  let retryAttempt = 0
  let retryTimer = 0
  let rolloverTimer = 0
  let hiddenSuspendTimer = 0
  let hiddenAt = 0
  let lastHiddenDurationMs = 0
  let suspendedByVisibility = false
  let pendingRollover = false
  let pendingVisibilityResume = false
  let probing = false

  const clearRetry = () => {
    if (retryTimer) {
      window.clearTimeout(retryTimer)
      retryTimer = 0
    }
  }

  const clearRolloverTimer = () => {
    if (rolloverTimer) {
      window.clearTimeout(rolloverTimer)
      rolloverTimer = 0
    }
  }

  const clearHiddenSuspendTimer = () => {
    if (hiddenSuspendTimer) {
      window.clearTimeout(hiddenSuspendTimer)
      hiddenSuspendTimer = 0
    }
  }

  const closeActiveTransport = (reason = 'client_close') => {
    if (socket) {
      const ws = socket
      socket = null
      try { ws.close(1000, reason) } catch { /* ignore */ }
    }
    if (source) {
      const es = source
      source = null
      try { es.close() } catch { /* ignore */ }
    }
  }

  const emitOpen = (transport: EventTransport) => {
    retryAttempt = 0
    let reason: EventOpenReason = 'initial'
    let reconnected = false
    let hiddenDurationMs: number | undefined

    if (pendingRollover) {
      reason = 'rollover'
      reconnected = false
      pendingRollover = false
    } else if (pendingVisibilityResume) {
      reason = 'visibility'
      reconnected = openedOnce
      hiddenDurationMs = lastHiddenDurationMs
      pendingVisibilityResume = false
    } else if (openedOnce) {
      reason = 'reconnect'
      reconnected = true
    }

    openedOnce = true
    handlers.onOpen?.(reconnected, { reason, transport, hiddenDurationMs })
  }

  const scheduleReconnect = () => {
    if (closed || suspendedByVisibility || retryTimer) return
    const delay = computeBackoffDelayMs(retryAttempt, backoffStepsMs, random)
    retryAttempt++
    retryTimer = window.setTimeout(() => {
      retryTimer = 0
      if (!closed && !suspendedByVisibility) open()
    }, delay)
  }

  const scheduleRolloverReconnect = () => {
    if (closed || suspendedByVisibility || rolloverTimer) return
    rolloverTimer = window.setTimeout(() => {
      rolloverTimer = 0
      if (!closed && !suspendedByVisibility) open()
    }, 50)
  }

  const probeSessionOrReconnect = async () => {
    if (closed || suspendedByVisibility || probing) return
    probing = true
    try {
      const resp = await fetch('/api/status', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin'
      })
      if (closed || suspendedByVisibility) return
      if (resp.ok) {
        const status = (await resp.json().catch(() => null)) as StatusDTO | null
        if (status && !status.authenticated) {
          window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT, {
            detail: { code: status.totpRequired ? 'totp_required' : 'unauthenticated' }
          }))
          return
        }
      }
    } catch {
      // 网络中断或后端正在重启（502/503）：交给指数退避重连继续尝试。
    } finally {
      probing = false
    }
    scheduleReconnect()
  }

  const openSse = (fromWsHandshakeFallback = false) => {
    if (closed || suspendedByVisibility) return
    if (typeof EventSource !== 'function') {
      handlers.onError?.()
      void probeSessionOrReconnect()
      return
    }
    clearRetry()
    clearRolloverTimer()
    closeActiveTransport('switch_sse')

    let es: EventSource
    try {
      es = new EventSource(`/api/events?lang=${encodeURIComponent(locale.value)}`, { withCredentials: true })
    } catch {
      if (fromWsHandshakeFallback) wsDisabledForProxy = false
      handlers.onError?.()
      void probeSessionOrReconnect()
      return
    }
    source = es
    let sseOpenedThisAttempt = false

    es.onopen = () => {
      if (closed || source !== es) return
      sseOpenedThisAttempt = true
      if (fromWsHandshakeFallback) {
        // SSE 成功而 WS 握手失败：说明上游反代未透传 Upgrade，本会话直接走 SSE
        wsDisabledForProxy = true
      }
      emitOpen('sse')
    }

    // 后端 55s 例行滚转帧：静默平滑续连，不闪红、不触发全量刷新风暴
    es.addEventListener('rollover', () => {
      if (closed || source !== es) return
      pendingRollover = true
      source = null
      try { es.close() } catch { /* ignore */ }
      scheduleRolloverReconnect()
    })

    es.onerror = () => {
      if (closed || source !== es) return
      // 若已收到例行 rollover 帧，忽略紧随其后的流结束 error
      if (pendingRollover) {
        source = null
        try { es.close() } catch { /* ignore */ }
        scheduleRolloverReconnect()
        return
      }
      // 无论 readyState 是 CLOSED 还是 CONNECTING，一律主动关闭旧实例并切入指数退避，
      // 彻底杜绝浏览器 EventSource 3s 死循环重连风暴。
      source = null
      try { es.close() } catch { /* ignore */ }
      if (!sseOpenedThisAttempt && fromWsHandshakeFallback) {
        // WS 与 SSE 同时建连失败说明是网络/后端故障而非反代限制，恢复后仍优先尝试 WS
        wsDisabledForProxy = false
      }
      handlers.onError?.()
      void probeSessionOrReconnect()
    }

    for (const type of ALL_TYPES) {
      es.addEventListener(type, (raw) => {
        if (closed || source !== es) return
        try {
          const event = JSON.parse((raw as MessageEvent).data) as ServerEvent
          handlers.onEvent?.(event)
        } catch {
          // 忽略损坏帧
        }
      })
    }
  }

  const openWs = (): boolean => {
    if (closed || suspendedByVisibility) return false
    if (wsDisabledForProxy || typeof WebSocket !== 'function') return false
    const wsUrl = buildWsUrl(locale.value)
    if (!wsUrl) return false

    clearRetry()
    clearRolloverTimer()
    closeActiveTransport('switch_ws')

    let ws: WebSocket
    try {
      ws = new WebSocket(wsUrl)
    } catch {
      return false
    }
    socket = ws
    let wsOpenedThisAttempt = false
    let handledFailure = false

    ws.onopen = () => {
      if (closed || socket !== ws) return
      wsOpenedThisAttempt = true
      emitOpen('ws')
    }

    ws.onmessage = (ev: MessageEvent) => {
      if (closed || socket !== ws) return
      const raw = typeof ev.data === 'string' ? ev.data : ''
      if (!raw || raw === 'pong') return
      try {
        const parsed = JSON.parse(raw) as (ServerEvent | { type?: string })
        if (!parsed || typeof parsed !== 'object') return
        if (parsed.type === 'rollover') {
          pendingRollover = true
          socket = null
          try { ws.close(1000, 'rollover') } catch { /* ignore */ }
          scheduleRolloverReconnect()
          return
        }
        if (typeof parsed.type === 'string' && ALL_TYPES.includes(parsed.type as ServerEventType)) {
          handlers.onEvent?.(parsed as ServerEvent)
        }
      } catch {
        // 忽略非 JSON 控制帧
      }
    }

    const fallbackOrReconnect = (isCleanRollover: boolean) => {
      if (closed || socket !== ws || handledFailure) return
      handledFailure = true
      socket = null
      if (suspendedByVisibility) return
      if (isCleanRollover || pendingRollover) {
        pendingRollover = true
        scheduleRolloverReconnect()
        return
      }
      if (!wsOpenedThisAttempt) {
        // 握手阶段立即失败（如反代未透传 Upgrade 或 E2E 仅拦 HTTP）：无声降级到 SSE
        try { ws.close() } catch { /* ignore */ }
        openSse(true)
        return
      }
      handlers.onError?.()
      void probeSessionOrReconnect()
    }

    ws.onerror = () => {
      if (!wsOpenedThisAttempt) {
        fallbackOrReconnect(false)
      }
    }

    ws.onclose = (ev: CloseEvent) => {
      const cleanRollover = ev?.code === 1000 && ev?.reason === 'rollover'
      fallbackOrReconnect(cleanRollover)
    }

    return true
  }

  const open = () => {
    if (closed || suspendedByVisibility) return
    if (!openWs()) {
      openSse(false)
    }
  }

  const onVisibilityChange = () => {
    if (closed || typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
      if (!hiddenAt) hiddenAt = now()
      if (!hiddenSuspendTimer && !suspendedByVisibility) {
        hiddenSuspendTimer = window.setTimeout(() => {
          hiddenSuspendTimer = 0
          if (closed || document.visibilityState !== 'hidden') return
          suspendedByVisibility = true
          clearRetry()
          clearRolloverTimer()
          closeActiveTransport('background')
        }, backgroundSuspendMs)
      }
      return
    }

    // 切回前台 visible
    clearHiddenSuspendTimer()
    lastHiddenDurationMs = hiddenAt ? Math.max(0, now() - hiddenAt) : 0
    hiddenAt = 0
    if (suspendedByVisibility) {
      suspendedByVisibility = false
      pendingVisibilityResume = true
      retryAttempt = 0
      open()
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
    if (document.visibilityState === 'hidden') {
      onVisibilityChange()
    }
  }

  open()

  return () => {
    closed = true
    clearRetry()
    clearRolloverTimer()
    clearHiddenSuspendTimer()
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    closeActiveTransport('disconnect')
  }
}
