<script setup lang="ts">
import NotificationStatus from '@/components/cfsmx/NotificationStatus.vue'
/**
 * CFOCI v3 容量守候 / 任务队列（抢机 + 同配置连抢多台 + 一键克隆再抢 + 升配队列）。
 */
import { Icon } from '@iconify/vue'
import { locale, t } from '@/i18n'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { defineTrackedAsyncView } from '@/lib/asyncView'
import { useStore } from '@/store'
import { acctColor } from '@/lib/format'
import { shortAd } from '@/lib/adapt'
import { targetLabel } from '@/lib/confirmation'
import { useSecondTicker } from '@/lib/clock'
import { hunt as huntApi, errorText, type HuntTaskDTO, type HuntLimitsDTO } from '@/api'
import {
  DEFAULT_PAGE_CACHE_TTL_MS,
  HUNT_DIRTY_EVENT,
  PAGE_CACHE_KEYS,
  getPageCache,
  invalidatePageCache,
  isPageCacheFresh,
  markWorkspaceDirty,
  setPageCache
} from '@/composables/usePageCache'
import SectionCard from '@/components/SectionCard.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import CheckList from '@/components/CheckList.vue'
import AccountChip from '@/components/AccountChip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import { useRoute } from 'vue-router'

const BatchHuntDrawer = defineTrackedAsyncView(() => import('@/features/automation/BatchHuntDrawer.vue'), { compact: true })
const ResizeQueuePanel = defineTrackedAsyncView(() => import('@/features/automation/ResizeQueuePanel.vue'), { compact: true })

const { state, accountById, matchesGlobalFilters, openDrawer, ask, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')
const validAccounts = computed(() => state.accounts.filter(a => a.status === 'ok'))
const hasValidAccounts = computed(() => validAccounts.value.length > 0)
const secNow = useSecondTicker()

const route = useRoute()
const activeQueue = computed(() => route.query.tab === 'resize' ? 'resize' : 'hunt')
const batchOpen = ref(false)
const resizeRef = ref<{ refresh: () => Promise<void>; openCreate: () => void } | null>(null)
const resizeStats = ref({ total: 0, running: 0 })

const pageTitle = computed(() =>
  activeQueue.value === 'resize'
    ? (isEn.value ? 'Scheduled Resize Queue' : '定时升配队列')
    : (isEn.value ? 'Capacity Hunt & Task Queue' : '抢机与任务队列')
)

const pageSubtitle = computed(() => {
  if (activeQueue.value === 'resize') {
    return isEn.value
      ? `Scheduled flexible instance reshape queue · ${resizeStats.value.total} tasks (${resizeStats.value.running} queued)`
      : `周期尝试对既有弹性实例执行升配 · 共 ${resizeStats.value.total} 个任务（排队中 ${resizeStats.value.running}）`
  }
  return t.overviewHunt.hunt.subtitle(visibleTasks.value.length, running.value)
})

interface HuntListCache {
  tasks: HuntTaskDTO[]
  limits: HuntLimitsDTO | null
}
const initialHuntCache = getPageCache<HuntListCache>(PAGE_CACHE_KEYS.huntList)
const tasks = ref<HuntTaskDTO[]>(initialHuntCache?.data.tasks ?? [])
const limits = ref<HuntLimitsDTO | null>(initialHuntCache?.data.limits ?? null)
const loading = ref(false)
const loadError = ref('')
type HuntRowAction = 'clone' | 'run' | 'toggle'
const busyTaskAction = ref<{ id: string; action: HuntRowAction } | null>(null)
const isTaskBusy = (id: string) => busyTaskAction.value?.id === id
const isTaskAction = (id: string, action: HuntRowAction) =>
  busyTaskAction.value?.id === id && busyTaskAction.value?.action === action

const refreshing = ref(false)
async function refresh() {
  refreshing.value = true
  try {
    if (activeQueue.value === 'resize') {
      await resizeRef.value?.refresh()
    } else {
      await load(true)
    }
  } finally {
    refreshing.value = false
  }
}

async function load(force = false, silent = false) {
  if (!force) {
    const cached = getPageCache<HuntListCache>(PAGE_CACHE_KEYS.huntList)
    if (cached) {
      tasks.value = cached.data.tasks
      limits.value = cached.data.limits
      state.activeHuntCount = cached.data.tasks.filter(tk => tk.state === 'running').length
      if (isPageCacheFresh(cached, DEFAULT_PAGE_CACHE_TTL_MS)) return
    }
  }
  if (!silent) loading.value = true
  loadError.value = ''
  try {
    const res = await huntApi.list(silent ? { silent: true } : undefined)
    tasks.value = res.tasks
    limits.value = res.limits
    setPageCache<HuntListCache>(PAGE_CACHE_KEYS.huntList, { tasks: res.tasks, limits: res.limits })
    state.activeHuntCount = res.tasks.filter(tk => tk.state === 'running').length
  } catch (err) {
    if (!silent) loadError.value = errorText(err)
  } finally {
    if (!silent) loading.value = false
  }
}

const hasActiveHuntTasks = computed(() =>
  tasks.value.some(tk => tk.state === 'running' || tk.state === 'pending')
)
let timer = 0

function syncPolling() {
  if (timer) {
    window.clearInterval(timer)
    timer = 0
  }
  if (!hasActiveHuntTasks.value) return
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  timer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && hasActiveHuntTasks.value) {
      void load(true, true)
    }
  }, 15_000)
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'visible') syncPolling()
  else if (timer) {
    window.clearInterval(timer)
    timer = 0
  }
}

watch(hasActiveHuntTasks, () => syncPolling())

function onHuntDirty() {
  void load(true)
}
onMounted(() => {
  void load(false)
  window.addEventListener(HUNT_DIRTY_EVENT, onHuntDirty)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  syncPolling()
})
onUnmounted(() => {
  if (timer) window.clearInterval(timer)
  window.removeEventListener(HUNT_DIRTY_EVENT, onHuntDirty)
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
})

watch(tasks, (list) => {
  state.activeHuntCount = list.filter(tk => tk.state === 'running').length
  setPageCache<HuntListCache>(PAGE_CACHE_KEYS.huntList, { tasks: list, limits: limits.value })
}, { deep: true })

/* ---------- 展示 ---------- */

const STATE_TONE: Record<string, string> = {
  running: 'var(--primary)',
  paused: 'var(--warning)',
  succeeded: 'var(--success)',
  failed: 'var(--destructive)',
  pending: 'var(--text-tertiary)'
}

const classLabel = (c: string) => t.overviewHunt.hunt.cls[c] ?? c

function countdown(task: HuntTaskDTO): string {
  if (task.state !== 'running') return '—'
  const ms = new Date(task.nextAt).getTime() - secNow.value
  if (Number.isNaN(ms)) return '—'
  if (ms <= 0) return t.overviewHunt.hunt.soon
  const s = Math.round(ms / 1000)
  if (s < 60) return t.overviewHunt.hunt.inSec(s)
  const m = Math.floor(s / 60)
  return m < 60 ? t.overviewHunt.hunt.inMinSec(m, s % 60) : t.overviewHunt.hunt.inHourMin(Math.floor(m / 60), m % 60)
}

function expiryText(task: HuntTaskDTO): string {
  const ms = new Date(task.expiresAt).getTime() - secNow.value
  if (Number.isNaN(ms) || ms <= 0) return t.overviewHunt.hunt.expired
  const h = Math.round(ms / 3_600_000)
  return h < 24 ? t.overviewHunt.hunt.expiresHours(h) : t.overviewHunt.hunt.expiresDays(Math.round(h / 24))
}

const shapeText = (tk: HuntTaskDTO) =>
  tk.ocpus > 0 ? `${tk.shape} · ${tk.ocpus} OCPU / ${tk.memoryGb} GB` : tk.shape

function targetCountOf(tk: HuntTaskDTO): number {
  return Math.max(1, Number(tk.targetCount) || 1)
}

function succeededCountOf(tk: HuntTaskDTO): number {
  if (typeof tk.succeededCount === 'number' && Number.isFinite(tk.succeededCount)) {
    return Math.max(0, tk.succeededCount)
  }
  return tk.state === 'succeeded' || tk.instanceId ? 1 : 0
}

function createdInstancesOf(tk: HuntTaskDTO) {
  if (tk.createdInstanceIds && tk.createdInstanceIds.length > 0) return tk.createdInstanceIds
  if (tk.instanceId) return [{ id: tk.instanceId, displayName: tk.displayName || tk.name }]
  return []
}

const visibleTasks = computed(() =>
  tasks.value.filter(tk => matchesGlobalFilters(tk.accountId, tk.region))
)
const running = computed(() => visibleTasks.value.filter(t => t.state === 'running').length)

/* ---------- 操作 ---------- */

function onResizeStats(s: { total: number; running: number }) {
  resizeStats.value = s
}

async function toggle(task: HuntTaskDTO) {
  if (isTaskBusy(task.id)) return
  busyTaskAction.value = { id: task.id, action: 'toggle' }
  try {
    const res = task.state === 'running'
      ? await huntApi.pause(task.id)
      : await huntApi.resume(task.id)
    const i = tasks.value.findIndex(t => t.id === task.id)
    if (i >= 0) tasks.value[i] = res.task
    invalidatePageCache(PAGE_CACHE_KEYS.huntList)
    markWorkspaceDirty(task.accountId)
  } catch (err) {
    toastError(t.overviewHunt.hunt.actionFailed, err)
  } finally {
    busyTaskAction.value = null
  }
}

async function cloneOneMore(task: HuntTaskDTO) {
  if (isTaskBusy(task.id)) return
  busyTaskAction.value = { id: task.id, action: 'clone' }
  try {
    const res = await huntApi.clone(task.id, { targetCount: 1, startImmediately: true })
    if (res.task) {
      tasks.value = [res.task, ...tasks.value]
    } else {
      await load(true)
    }
    invalidatePageCache(PAGE_CACHE_KEYS.huntList)
    markWorkspaceDirty(task.accountId)
    toast({
      tone: 'success',
      title: isEn.value
        ? `Cloned & started hunt: ${res.task?.name || task.name}`
        : `已克隆同配置并启动新抢机任务：${res.task?.name || task.name}`
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to clone hunt task' : '克隆抢机任务失败', err)
  } finally {
    busyTaskAction.value = null
  }
}

async function runNow(task: HuntTaskDTO) {
  if (isTaskBusy(task.id)) return
  busyTaskAction.value = { id: task.id, action: 'run' }
  try {
    const res = await huntApi.runNow(task.id)
    const i = tasks.value.findIndex(t => t.id === task.id)
    if (i >= 0 && res.task) tasks.value[i] = res.task
    invalidatePageCache(PAGE_CACHE_KEYS.huntList)
    markWorkspaceDirty(task.accountId)
    toast({ tone: 'info', title: isEn.value ? 'Triggered immediate hunt attempt' : '已触发立即执行一次抢机探测' })
  } catch (err) {
    toastError(isEn.value ? 'Immediate run failed' : '立即执行失败', err)
  } finally {
    busyTaskAction.value = null
  }
}

function remove(task: HuntTaskDTO) {
  const acc = accountById(task.accountId)
  ask({
    level: 2,
    target: targetLabel(acc.code, task.region, task.name),
    title: t.overviewHunt.hunt.deleteTitle(task.name),
    body: t.overviewHunt.hunt.deleteBody,
    okLabel: t.overviewHunt.hunt.deleteTask,
    onConfirm: async () => {
      try {
        const res = await huntApi.remove(task.id)
        tasks.value = tasks.value.filter(t => t.id !== task.id)
        invalidatePageCache(PAGE_CACHE_KEYS.huntList)
        markWorkspaceDirty(task.accountId)
        toast({ tone: 'success', title: t.overviewHunt.hunt.deleted, body: res.notice })
      } catch (err) {
        toastError(t.overviewHunt.hunt.deleteFailed, err)
      }
    }
  })
}

function openInstance(id: string) {
  openDrawer({ kind: 'instance', id, tab: 'overview' })
}
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1 class="page-title">{{ pageTitle }}</h1>
        <p class="page-sub">{{ pageSubtitle }}</p>
      </div>
      <div class="head-actions">
        <button class="btn" :disabled="refreshing" @click="refresh()">
          <span v-if="refreshing" class="btn-spin" aria-hidden="true" />{{ t.common.refresh }}
        </button>
        <template v-if="activeQueue === 'hunt'">
          <LockedControlGuard
            :locked="!hasValidAccounts"
            :block="false"
            :visible-reason="false"
            :reason="isEn ? 'Add at least one verified OCI account first to create batch hunt tasks.' : '请先接入至少一个可用 OCI 账号后再创建批量抢机任务。'"
            :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
            :action="() => openDrawer({ kind: 'add-account' })"
          >
            <button class="btn" @click="batchOpen = true">
              <Icon icon="tabler:layers-intersect" width="16" height="16" />
              <span>{{ isEn ? 'Batch Hunt' : '批量跨账号抢机' }}</span>
            </button>
          </LockedControlGuard>
          <LockedControlGuard
            data-hunt-new-guard
            :locked="!hasValidAccounts"
            :block="false"
            :visible-reason="false"
            :reason="isEn ? 'Add at least one verified OCI account first to create a hunt task.' : '请先接入至少一个可用 OCI 账号后再新建抢机任务。'"
            :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
            :action="() => openDrawer({ kind: 'add-account' })"
          >
            <button class="btn btn--primary" @click="openDrawer({ kind: 'create-instance', defaultMode: 'hunt' })">
              {{ t.overviewHunt.hunt.newTask }}
            </button>
          </LockedControlGuard>
        </template>
        <LockedControlGuard
          v-else
          :locked="!hasValidAccounts"
          :block="false"
          :visible-reason="false"
          :reason="isEn ? 'Add at least one OCI account first to schedule resize tasks.' : '请先接入至少一个 OCI 账号后再新建定时升配任务。'"
          :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
          :action="() => openDrawer({ kind: 'add-account' })"
        >
          <button class="btn btn--primary" @click="resizeRef?.openCreate()">
            <Icon icon="tabler:arrows-maximize" width="16" height="16" />
            <span>{{ isEn ? 'New Resize Task' : '新建升配任务' }}</span>
          </button>
        </LockedControlGuard>
      </div>
    </header>
    <NotificationStatus :event="activeQueue === 'hunt' ? 'hunt.succeeded' : 'resize.succeeded'" />
    <LoadingBar :active="refreshing" />

    <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
      <p class="field-help m-0">
        {{ isEn
          ? 'Cron Floor: ≥60s — Supports repeatable multi-target hunting (1–20 instances per task) & 1-click same-config cloning.'
          : '调度粒度下限：≥ 60 秒 · 支持同配置连抢多台（1–20 台/任务）与一键「再抢一台同配置」克隆。' }}
      </p>
    </div>

    <ResizeQueuePanel
      v-if="activeQueue === 'resize'"
      ref="resizeRef"
      @stats="onResizeStats"
    />

    <template v-else>
      <p v-if="loadError" class="load-err">{{ loadError }}</p>

      <CheckList class="warn-box" :items="[
        { tone: 'warn', text: t.overviewHunt.hunt.noteThrottle(Math.max(60, limits?.minIntervalSeconds ?? 60)) },
        { tone: 'info', text: t.overviewHunt.hunt.noteWindow },
        { tone: 'info', text: isEn ? 'Same-config tasks can be repeated or cloned freely; multiple succeeded instances receive automatic numbered suffixes.' : '同一配置可重复提交或一键克隆继续抢；单任务连抢多台时系统会自动追加递增后缀避免重名。' }
      ]" />

      <SectionCard
        :title="t.overviewHunt.hunt.tasks"
        :note="t.overviewHunt.hunt.autoRefresh"
        class="stale-able"
        :class="{ 'is-stale': refreshing && tasks.length > 0 }"
      >
        <SkeletonRows v-if="loading && tasks.length === 0" :rows="3" />

        <EmptyState
          v-else-if="visibleTasks.length === 0 && !hasValidAccounts"
          :title="isEn ? 'Add an OCI account before creating hunt tasks' : '请先接入 OCI 账号后再创建抢机任务'"
          :sub="isEn ? 'Capacity hunt requires at least one verified OCI account to poll availability domains.' : '容量守候需要至少一个已通过认证的 OCI 账号，接入后即可一键新建抢机任务。'"
          :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
          @action="openDrawer({ kind: 'add-account' })"
        />

        <EmptyState
          v-else-if="visibleTasks.length === 0"
          :title="t.overviewHunt.hunt.emptyTitle"
          :sub="t.overviewHunt.hunt.emptyBody"
          :action-label="t.overviewHunt.hunt.newTask"
          @action="openDrawer({ kind: 'create-instance', defaultMode: 'hunt' })"
        />

        <div
          v-for="(tk, n) in visibleTasks"
          v-else
          :key="tk.id"
          class="task reveal"
          :style="{ '--i': Math.min(n, 8) }"
          :data-hunt-task-id="tk.id"
        >
          <span class="task__bar" :style="{ background: acctColor(accountById(tk.accountId).colorIndex) }" />

          <div class="task__main">
            <div class="task__line1">
              <span class="task__state" :style="{ color: STATE_TONE[tk.state] }">
                <span class="task__dot" :style="{ background: STATE_TONE[tk.state] }" aria-hidden="true" />
                <span>{{ t.overviewHunt.hunt.state[tk.state] ?? tk.state }}</span>
              </span>
              <span class="task__name">{{ tk.name }}</span>
              <!-- 同配置多次抢机进度芯片 -->
              <span
                class="task__progress mono tabular-nums"
                :class="{ 'is-done': succeededCountOf(tk) >= targetCountOf(tk) }"
                data-hunt-progress
              >
                {{ isEn
                  ? `Succeeded ${succeededCountOf(tk)} / ${targetCountOf(tk)}`
                  : `已成功 ${succeededCountOf(tk)} / ${targetCountOf(tk)} 台` }}
              </span>
              <AccountChip :account="accountById(tk.accountId)" />
              <span class="mono t-2xs dim-3">{{ shapeText(tk) }}</span>
              <span class="mono t-2xs dim-3">{{ tk.region }}</span>
            </div>

            <div class="task__line2">
              <span class="mono t-2xs dim-3">{{ t.overviewHunt.hunt.attempts(tk.attempts) }}</span>
              <span v-if="tk.lastAd" class="mono t-2xs dim-3">{{ t.overviewHunt.hunt.current(shortAd(tk.lastAd)) }}</span>
              <span class="mono t-2xs dim-3">{{ t.overviewHunt.hunt.every(tk.intervalSeconds) }}</span>
              <span
                class="mono t-2xs"
                :style="{ color: tk.precheckCapacity ? 'var(--success)' : 'var(--warning)' }"
                :title="tk.precheckCapacity ? t.overviewHunt.hunt.precheckOn : t.overviewHunt.hunt.precheckOff"
              >
                {{ tk.precheckCapacity ? t.overviewHunt.hunt.precheck : t.overviewHunt.hunt.noPrecheck }}
              </span>
              <span v-if="tk.state === 'running'" class="mono t-2xs dim-3">{{ expiryText(tk) }}</span>
            </div>

            <!-- 已成功创建的实例芯片列表 -->
            <div v-if="createdInstancesOf(tk).length > 0" class="task__created" data-hunt-created-list>
              <span class="t-2xs dim">{{ isEn ? 'Created:' : '已抢得实例：' }}</span>
              <button
                v-for="inst in createdInstancesOf(tk)"
                :key="inst.id"
                type="button"
                class="task__inst-chip mono"
                @click="openInstance(inst.id)"
              >
                <Icon icon="tabler:server" width="12" height="12" />
                <span>{{ inst.displayName || inst.id }}</span>
              </button>
            </div>

            <div v-if="tk.lastError" class="task__err" :title="tk.lastClass">
              <span class="t-2xs" :style="{ color: tk.state === 'failed' ? 'var(--destructive)' : 'var(--text-tertiary)' }">
                {{ classLabel(tk.lastClass) }}
              </span>
              <span class="mono t-2xs dim-3 task__errmsg">{{ tk.lastError }}</span>
            </div>
          </div>

          <div class="task__right">
            <span v-if="tk.state === 'running'" class="mono t-2xs dim tabular-nums">{{ countdown(tk) }}</span>

            <button
              type="button"
              class="btn btn--xs whitespace-nowrap"
              data-hunt-clone
              :disabled="isTaskBusy(tk.id)"
              @click="cloneOneMore(tk)"
            >
              <span v-if="isTaskAction(tk.id, 'clone')" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:copy-plus" width="13" height="13" />
              <span>{{ isTaskAction(tk.id, 'clone')
                ? (isEn ? 'Cloning…' : '克隆中…')
                : (isEn ? 'Hunt Another' : '再抢一台同配置') }}</span>
            </button>

            <button
              v-if="tk.state === 'running'"
              type="button"
              class="btn btn--xs whitespace-nowrap"
              data-hunt-run-now
              :disabled="isTaskBusy(tk.id)"
              @click="runNow(tk)"
            >
              <span v-if="isTaskAction(tk.id, 'run')" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:player-play" width="13" height="13" />
              <span>{{ isTaskAction(tk.id, 'run')
                ? (isEn ? 'Running…' : '执行中…')
                : (isEn ? 'Run Now' : '立即执行') }}</span>
            </button>

            <button
              v-if="tk.state === 'running' || tk.state === 'paused'"
              type="button"
              class="btn btn--xs whitespace-nowrap"
              data-hunt-toggle
              :disabled="isTaskBusy(tk.id)"
              @click="toggle(tk)"
            >
              <span v-if="isTaskAction(tk.id, 'toggle')" class="btn-spin" aria-hidden="true" />
              <span>{{ isTaskAction(tk.id, 'toggle')
                ? (tk.state === 'running' ? (isEn ? 'Pausing…' : '暂停中…') : (isEn ? 'Resuming…' : '继续中…'))
                : (tk.state === 'running' ? t.overviewHunt.hunt.pause : t.overviewHunt.hunt.resume) }}</span>
            </button>

            <button type="button" class="btn btn--xs btn--warning whitespace-nowrap" @click="remove(tk)">
              {{ t.common.delete }}
            </button>
          </div>
        </div>
      </SectionCard>
    </template>

    <BatchHuntDrawer v-if="batchOpen" :existing-names="tasks.map(tk => tk.name)" @close="batchOpen = false" @created="load(true)" />
  </div>
</template>

<style scoped>
.head-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.warn-box { margin-bottom: 14px; }

.task {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 14px 12px 17px;
  border-bottom: 1px solid var(--border-subtle);
}
.task:last-child { border-bottom: none; }

.task__bar { position: absolute; left: 0; top: 0; bottom: 0; width: 3px; }

.task__main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }

.task__line1 { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.task__line2 { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }

.task__state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.task__dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.task__name { font-size: 13px; font-weight: 600; }

.task__progress {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 600;
  background: var(--primary-soft);
  color: var(--primary);
  border: 1px solid color-mix(in srgb, var(--primary) 28%, var(--border));
  white-space: nowrap;
}
.task__progress.is-done {
  background: var(--success-soft);
  color: var(--success);
  border-color: color-mix(in srgb, var(--success) 32%, var(--border));
}

.task__created {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.task__inst-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-control);
  background: var(--bg-inset);
  color: var(--foreground);
  font-size: 12px;
  cursor: pointer;
}
.task__inst-chip:hover {
  border-color: var(--primary);
  color: var(--primary);
  background: var(--primary-soft);
}

.task__err { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.task__errmsg { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.task__right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
  padding-top: 2px;
}

@media (max-width: 767px) {
  .task { flex-direction: column; align-items: stretch; gap: 10px; padding: 12px 14px 12px 17px; }
  .task__errmsg { white-space: normal; word-break: break-word; }
  .task__right {
    justify-content: flex-end; flex-wrap: wrap;
    padding-top: 8px; border-top: 1px solid var(--border-subtle);
  }
  .task__right > .mono { margin-right: auto; }
}
</style>
