<script setup lang="ts">
import NotificationStatus from '@/components/cfsmx/NotificationStatus.vue'
/**
 * 容量守候（抢机）。
 *
 * 这个页面必须把"为什么还没抢到"讲清楚。任务在后台跑，用户唯一的信息来源
 * 就是这张表——不显示尝试次数、上次的错误和下次的时间，它就是个黑盒，
 * 用户只能反复问"到底在不在跑"，然后去点重启。
 */
import { Icon } from '@iconify/vue'
import { locale, t } from '@/i18n'
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import { useStore } from '@/store'
import { acctColor } from '@/lib/format'
import { shortAd } from '@/lib/adapt'
import { useSecondTicker } from '@/lib/clock'
import { hunt as huntApi, errorText, type HuntTaskDTO, type HuntLimitsDTO } from '@/api'
import SectionCard from '@/components/SectionCard.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import CheckList from '@/components/CheckList.vue'
import AccountChip from '@/components/AccountChip.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import { useRoute } from 'vue-router'

const BatchHuntDrawer = defineAsyncComponent(() => import('@/features/automation/BatchHuntDrawer.vue'))
const ResizeQueuePanel = defineAsyncComponent(() => import('@/features/automation/ResizeQueuePanel.vue'))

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
    : (isEn.value ? 'Capacity Hunt & Resize Queue' : '抢机与升配队列')
)

const pageSubtitle = computed(() => {
  if (activeQueue.value === 'resize') {
    return isEn.value
      ? `Scheduled flexible instance reshape queue · ${resizeStats.value.total} tasks (${resizeStats.value.running} queued)`
      : `周期尝试对既有弹性实例执行升配 · 共 ${resizeStats.value.total} 个任务（排队中 ${resizeStats.value.running}）`
  }
  return t.overviewHunt.hunt.subtitle(visibleTasks.value.length, running.value)
})

const tasks = ref<HuntTaskDTO[]>([])
const limits = ref<HuntLimitsDTO | null>(null)
const loading = ref(false)
const loadError = ref('')

/**
 * 手动刷新。只有点「刷新」才调暗列表、走进度条；定时轮询和操作后的重拉
 * 保持安静，否则每隔十几秒整页闪一下。
 */
const refreshing = ref(false)
async function refresh() {
  refreshing.value = true
  try {
    if (activeQueue.value === 'resize') {
      await resizeRef.value?.refresh()
    } else {
      await load()
    }
  } finally {
    refreshing.value = false
  }
}

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const res = await huntApi.list()
    tasks.value = res.tasks
    limits.value = res.limits
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

// 任务在后台推进，页面不刷新就永远停在打开那一刻的数字。
// 15 秒一轮：调度器 tick 是 10 秒，比它慢一点足够，再密只是白打接口。
let timer = 0
onMounted(() => {
  void load()
  timer = window.setInterval(() => {
    if (!document.hidden) void load()
  }, 15_000)
})
onUnmounted(() => window.clearInterval(timer))

/* ---------- 展示 ---------- */


const STATE_TONE: Record<string, string> = {
  running: 'var(--accent)', paused: 'var(--warning)',
  succeeded: 'var(--success)', failed: 'var(--danger)', pending: 'var(--text-tertiary)'
}

/** 错误分类映射成人话。原始分类名同时保留在 title 里，方便搜索。 */
const classLabel = (c: string) => t.overviewHunt.hunt.cls[c] ?? c

/** 距下次尝试还有多久。读全局时钟，所以会自己走。 */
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

const shapeText = (t: HuntTaskDTO) =>
  t.ocpus > 0 ? `${t.shape} · ${t.ocpus} OCPU / ${t.memoryGb} GB` : t.shape

const visibleTasks = computed(() =>
  tasks.value.filter(tk => matchesGlobalFilters(tk.accountId, tk.region))
)
const running = computed(() => visibleTasks.value.filter(t => t.state === 'running').length)

/* ---------- 操作 ---------- */

async function toggle(task: HuntTaskDTO) {
  try {
    const res = task.state === 'running'
      ? await huntApi.pause(task.id)
      : await huntApi.resume(task.id)
    const i = tasks.value.findIndex(t => t.id === task.id)
    if (i >= 0) tasks.value[i] = res.task
  } catch (err) {
    toastError(t.overviewHunt.hunt.actionFailed, err)
  }
}

function remove(task: HuntTaskDTO) {
  ask({
    level: 2,
    title: t.overviewHunt.hunt.deleteTitle(task.name),
    body: t.overviewHunt.hunt.deleteBody,
    okLabel: t.overviewHunt.hunt.deleteTask,
    onConfirm: async () => {
      try {
        const res = await huntApi.remove(task.id)
        tasks.value = tasks.value.filter(t => t.id !== task.id)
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
        <p class="page-sub">
          {{ pageSubtitle }}
        </p>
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
          <button
            class="btn btn--primary"
            @click="resizeRef?.openCreate()"
          >
            <Icon icon="tabler:arrows-maximize" width="16" height="16" />
            <span>{{ isEn ? 'New Resize Task' : '新建升配任务' }}</span>
          </button>
        </LockedControlGuard>
      </div>
    </header>
    <NotificationStatus :event="activeQueue === 'hunt' ? 'hunt.succeeded' : 'resize.succeeded'" />
    <LoadingBar :active="refreshing" />

    <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>{{ isEn ? 'Cron Floor: ≥60s' : '调度粒度下限：≥ 60 秒' }}</span>
        <FieldHelpTip :text="isEn ? 'Cloudflare Workers Cron minimum schedule granularity is 60 seconds.' : 'Cloudflare Workers Cron 最小调度粒度为 60 秒。'" />
      </div>
    </div>

    <ResizeQueuePanel
      v-if="activeQueue === 'resize'"
      ref="resizeRef"
      @stats="s => resizeStats = s"
    />

    <template v-else>
    <p v-if="loadError" class="load-err">{{ loadError }}</p>

    <!-- 风险必须在页面上，而不是只写在文档里 -->
    <CheckList class="warn-box" :items="[
      { tone: 'warn',
        text: t.overviewHunt.hunt.noteThrottle(Math.max(60, limits?.minIntervalSeconds ?? 60)) },
      { tone: 'info',
        text: t.overviewHunt.hunt.noteWindow },
      { tone: 'info',
        text: t.overviewHunt.hunt.noteOnePerAccount }
    ]" />

    <SectionCard :title="t.overviewHunt.hunt.tasks" :note="t.overviewHunt.hunt.autoRefresh" class="stale-able" :class="{ 'is-stale': refreshing && tasks.length > 0 }">
      <SkeletonRows v-if="loading && tasks.length === 0" :rows="3" />

      <EmptyState v-else-if="visibleTasks.length === 0 && !hasValidAccounts"
                  :title="isEn ? 'Add an OCI account before creating hunt tasks' : '请先接入 OCI 账号后再创建抢机任务'"
                  :sub="isEn ? 'Capacity hunt requires at least one verified OCI account to poll availability domains.' : '容量守候需要至少一个已通过认证的 OCI 账号，接入后即可一键新建抢机任务。'"
                  :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
                  @action="openDrawer({ kind: 'add-account' })" />

      <EmptyState v-else-if="visibleTasks.length === 0" :title="t.overviewHunt.hunt.emptyTitle"
                  :sub="t.overviewHunt.hunt.emptyBody"
                  :action-label="t.overviewHunt.hunt.newTask"
                  @action="openDrawer({ kind: 'create-instance', defaultMode: 'hunt' })" />

      <div v-for="(tk, n) in visibleTasks" v-else :key="tk.id" class="task reveal" :style="{ '--i': Math.min(n, 8) }">
        <span class="task__bar" :style="{ background: acctColor(accountById(tk.accountId).colorIndex) }" />

        <div class="task__main">
          <div class="task__line1">
            <span class="task__state" :style="{ color: STATE_TONE[tk.state] }">
              ● {{ t.overviewHunt.hunt.state[tk.state] ?? tk.state }}
            </span>
            <span class="task__name">{{ tk.name }}</span>
            <AccountChip :account="accountById(tk.accountId)" />
            <span class="mono t-2xs dim-3">{{ shapeText(tk) }}</span>
            <span class="mono t-2xs dim-3">{{ tk.region }}</span>
          </div>

          <div class="task__line2">
            <span class="mono t-2xs dim-3">{{ t.overviewHunt.hunt.attempts(tk.attempts) }}</span>
            <span v-if="tk.lastAd" class="mono t-2xs dim-3">{{ t.overviewHunt.hunt.current(shortAd(tk.lastAd)) }}</span>
            <span class="mono t-2xs dim-3">{{ t.overviewHunt.hunt.every(tk.intervalSeconds) }}</span>
            <!-- 开没开预检直接决定这个任务发多少创建请求，必须能一眼看到 -->
            <span class="mono t-2xs" :style="{ color: tk.precheckCapacity ? 'var(--success)' : 'var(--warning)' }"
                  :title="tk.precheckCapacity
                    ? t.overviewHunt.hunt.precheckOn
                    : t.overviewHunt.hunt.precheckOff">
              {{ tk.precheckCapacity ? t.overviewHunt.hunt.precheck : t.overviewHunt.hunt.noPrecheck }}
            </span>
            <span v-if="tk.state === 'running'" class="mono t-2xs dim-3">{{ expiryText(tk) }}</span>
          </div>

          <!-- 上次为什么没成，是这张表最重要的一列 -->
          <div v-if="tk.lastError" class="task__err" :title="tk.lastClass">
            <span class="t-2xs" :style="{ color: tk.state === 'failed' ? 'var(--danger)' : 'var(--text-tertiary)' }">
              {{ classLabel(tk.lastClass) }}
            </span>
            <span class="mono t-2xs dim-3 task__errmsg">{{ tk.lastError }}</span>
          </div>
        </div>

        <div class="task__right">
          <span v-if="tk.state === 'running'" class="mono t-2xs dim">{{ countdown(tk) }}</span>

          <button v-if="tk.state === 'succeeded' && tk.instanceId" class="btn btn--xs"
                  @click="openInstance(tk.instanceId)">{{ t.common.viewInstance }}</button>

          <button v-if="tk.state === 'running' || tk.state === 'paused'" class="btn btn--xs"
                  @click="toggle(tk)">
            {{ tk.state === 'running' ? t.overviewHunt.hunt.pause : t.overviewHunt.hunt.resume }}
          </button>

          <button class="btn btn--xs btn--warning" @click="remove(tk)">{{ t.common.delete }}</button>
        </div>
      </div>
    </SectionCard>
    </template>

    <BatchHuntDrawer v-if="batchOpen" :existing-names="tasks.map(tk => tk.name)" @close="batchOpen = false" @created="load()" />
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

.task__line1 { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.task__line2 { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }

.task__state { font-size: 11px; font-weight: 600; white-space: nowrap; }
.task__name { font-size: 13px; font-weight: 600; }

.task__err { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
/* 错误原文可能很长，截断而不是撑破整行；完整内容在 title 上 */
.task__errmsg { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.task__right {
  display: flex;
  align-items: center;
  gap: 8px;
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
