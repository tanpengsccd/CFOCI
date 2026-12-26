import { watch } from 'vue'
import type { Instance, LifecycleState } from '@/types'
import { getLifecycleMeta, isTransitional } from '@/lib/lifecycle'
import { auth as authApi } from '@/api'
import type { JobDTO } from '@/api/types'
import { connectEvents, type EventOpenMeta, type ServerEvent } from '@/api/events'
import { clearAllPageCaches, invalidatePageCache, PAGE_CACHE_KEYS } from '@/composables/usePageCache'
import { locale, t } from '@/i18n'
import { state } from './state'
import { toast } from './ui'
import { clearAllUndoTasks } from './bottomStack'
import { clearSecondaryAuth } from './secondaryAuth'
import {
  buildReadyToast,
  loadAccounts,
  loadAll,
  loadJobs,
  loadStatus,
  refreshInstances,
  setPendingReadyToast
} from './data'
import { clearJobCallbacks, finishJob, isJobDone, upsertJob } from './jobs'

/** 异常断线重连 / 后台切回前台触发补偿同步的最小间隔（30s），杜绝全量刷新风暴 */
export const RECONNECT_SYNC_THROTTLE_MS = 30_000

let disconnect: (() => void) | null = null
let refreshSoonTimer = 0
let lastSyncAt = 0

export function markLiveSyncedAt(ts = Date.now()): void {
  lastSyncAt = ts
}

export function resetLiveSyncThrottleForTesting(): void {
  lastSyncAt = 0
}

function refreshInstancesSoon(): void {
  window.clearTimeout(refreshSoonTimer)
  refreshSoonTimer = window.setTimeout(() => void refreshInstances(), 300)
}

function announceSettled(inst: Instance, from: LifecycleState, to: LifecycleState): void {
  if (from === 'PROVISIONING' && to === 'RUNNING') {
    const hasIp = !!inst.publicIp && inst.publicIp !== '—'
    setPendingReadyToast(hasIp ? null : inst.id)
    toast(buildReadyToast(inst), hasIp ? 12000 : 8000)
    return
  }
  toast({
    tone: to === 'RUNNING' ? 'success' : 'info',
    title: t.store.settled(inst.name, getLifecycleMeta(to).label)
  })
}

export function applyEvent(event: ServerEvent): void {
  switch (event.type) {
    case 'job.updated': {
      const job = event.data as JobDTO | undefined
      if (!job?.id) break
      const prev = upsertJob(job)
      if (isJobDone(job) && prev && !isJobDone(prev)) finishJob(job)
      break
    }

    case 'sync.started':
      state.syncing = true
      break

    case 'sync.finished':
      state.syncing = false
      state.lastSync = event.at
      lastSyncAt = Date.now()
      invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
      void refreshInstances()
      break

    case 'account.status':
      invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
      void loadAccounts({ silent: true }).catch(() => undefined)
      if (event.message) {
        const acct = state.accounts.find(a => a.id === event.accountId)
        toast({
          tone: 'danger',
          title: t.store.credentialFailed(acct?.alias ?? ''),
          body: event.message
        }, 9000)
      }
      break

    case 'instance.removed': {
      invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
      if (event.instanceId) state.selection.delete(event.instanceId)
      const idx = state.instances.findIndex(i => i.id === event.instanceId)
      if (idx >= 0) {
        const [gone] = state.instances.splice(idx, 1)
        if (gone) toast({ tone: 'info', title: t.store.terminated(gone.name) })
      }
      break
    }

    case 'instance.error': {
      const inst = state.instances.find(i => i.id === event.instanceId)
      if (inst) {
        inst.busy = false
        inst.anomaly = true
        inst.lastError = event.message
        toast({ tone: 'danger', title: t.store.actionFailed(inst.name), body: event.message }, 9000)
      }
      break
    }

    case 'instance.network': {
      invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
      void refreshInstances()
      state.networkChanged = { id: event.instanceId ?? '', at: Date.now() }
      const inst = state.instances.find(i => i.id === event.instanceId)
      const name = inst?.name ?? t.store.instanceFallback
      if (event.state === 'ATTACHED') toast({ tone: 'success', title: t.store.vnicAttached(name) })
      else if (event.state === 'DETACHED') toast({ tone: 'info', title: t.store.vnicDetached(name) })
      else if (event.state === 'FAILED' || Boolean(event.message)) {
        toast({ tone: 'danger', title: t.store.vnicFailed(name), body: event.message || t.store.vnicFailedBody }, 9000)
      }
      break
    }

    case 'instance.updated': {
      invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
      const inst = state.instances.find(i => i.id === event.instanceId)
      if (!inst) {
        void refreshInstances()
        return
      }
      const previous = inst.state
      const next = (event.state as LifecycleState) || inst.state
      inst.state = next
      inst.busy = false

      if (isTransitional(previous) && !isTransitional(next)) {
        inst.anomaly = false
        inst.lastError = undefined
        inst.settledAt = Date.now()
        const id = inst.id
        window.setTimeout(() => {
          const cur = state.instances.find(i => i.id === id)
          if (cur) cur.settledAt = undefined
        }, 1200)
        announceSettled(inst, previous, next)
        void refreshInstances()
      } else if (previous === next) {
        refreshInstancesSoon()
      }
      break
    }
  }
}

export function handleLiveOpen(reconnected: boolean, meta?: EventOpenMeta): void {
  state.live = true
  // 例行滚转（如 SSE 55s 生命周期切换）：严禁触发全量重拉风暴
  if (meta?.reason === 'rollover') return
  const now = Date.now()
  if (!reconnected && meta?.reason !== 'visibility') {
    if (!lastSyncAt) lastSyncAt = now
    return
  }
  // 真实异常重连或后台长时间挂起切回前台：施加 visible 门禁 + >= 30s 节流
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  if (lastSyncAt > 0 && now - lastSyncAt < RECONNECT_SYNC_THROTTLE_MS) return
  lastSyncAt = now
  void refreshInstances({ silent: true })
  void loadJobs({ silent: true })
}

export function startLiveUpdates(): void {
  if (disconnect) return
  if (!lastSyncAt) lastSyncAt = Date.now()
  disconnect = connectEvents({
    onEvent: applyEvent,
    onOpen: handleLiveOpen,
    onError: () => { state.live = false }
  })
}

export function stopLiveUpdates(): void {
  disconnect?.()
  disconnect = null
  state.live = false
}

watch(locale, () => {
  if (!state.authed) return
  if (disconnect) {
    stopLiveUpdates()
    startLiveUpdates()
  }
  void loadJobs({ silent: true })
  void refreshInstances({ silent: true })
})

export function resetSessionState(): void {
  clearAllUndoTasks()
  clearSecondaryAuth()
  clearAllPageCaches()
  stopLiveUpdates()
  lastSyncAt = 0
  window.clearTimeout(refreshSoonTimer)
  refreshSoonTimer = 0
  setPendingReadyToast(null)
  clearJobCallbacks()
  state.dangerPrompt?.resolve(null)
  state.dangerPrompt = null
  state.confirm = null
  state.drawer = null
  state.paletteOpen = false
  state.toast = null
  state.authed = false
  state.totpRequired = false
  state.username = ''
  state.accounts = []
  state.instances = []
  state.jobs = []
  state.jobsLoaded = false
  state.accountFilter.clear()
  state.regionFilter.clear()
  state.selection.clear()
  state.stateFilter = 'all'
}

export async function afterLogin(): Promise<void> {
  state.authed = true
  await loadStatus()
  await loadAll()
  lastSyncAt = Date.now()
  startLiveUpdates()
}

export async function logout(): Promise<void> {
  stopLiveUpdates()
  await authApi.logout().catch(() => undefined)
  resetSessionState()
  await loadStatus()
}

export function onSessionLost(): void {
  resetSessionState()
}
