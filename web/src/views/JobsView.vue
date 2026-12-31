<script setup lang="ts">
/**
 * 后台任务列表。
 *
 * 创建实例、换 IP、改配置这类操作要几十秒到几分钟，提交后就转到后台执行，
 * 界面不再干等。这里集中看它们的进度、每一步做了什么、失败原因。
 * 数据全部来自 store：首屏加载一次，之后靠 SSE 的 job.updated 实时更新。
 */
import { Icon } from '@iconify/vue'
import { t, intlLocale, locale } from '@/i18n'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { relativeTime } from '@/lib/adapt'
import { useSecondTicker } from '@/lib/clock'
import { copy } from '@/lib/format'
import { mask, maskSensitiveText } from '@/lib/mask'
import { jobs as jobsApi } from '@/api'
import type { Ipv6JobResultDTO, JobDTO, JobStatus, RescueJobResultDTO } from '@/api/types'
import SectionCard from '@/components/SectionCard.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import AccountChip from '@/components/AccountChip.vue'
import MaskedText from '@/components/MaskedText.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'

const props = withDefaults(defineProps<{ embedded?: boolean }>(), {
  embedded: false
})

const {
  state, accountById, matchesGlobalFilters, openDrawer, cancelJob, removeJob, clearFinishedJobs, loadJobs, activeJobCount, ask, toast, toastError
} = useStore()
const isEn = computed(() => locale.value === 'en')
const secNow = useSecondTicker()

type Filter = 'all' | 'active' | 'failed' | 'done'
const filter = ref<Filter>('all')

const STATUS_TONE: Record<JobStatus, string> = {
  queued: 'var(--text-tertiary)', running: 'var(--primary)', succeeded: 'var(--success)',
  failed: 'var(--destructive)', canceled: 'var(--text-tertiary)', interrupted: 'var(--warning)'
}
const KIND_ICON: Record<string, string> = {
  'instance.launch': 'tabler:plus', 'instance.change_ip': 'tabler:arrows-exchange', 'instance.reshape': 'tabler:arrows-vertical',
  'instance.bind_ip': 'tabler:arrows-exchange', 'instance.bind_reserved_ip': 'tabler:arrows-exchange',
  'instance.switch_ephemeral_ip': 'tabler:arrows-exchange',
  'instance.terminate': 'tabler:x', 'instance.replace_boot_volume': 'tabler:refresh', 'instance.enable_ipv6': 'tabler:world',
  'instance.add_ipv6': 'tabler:world', 'instance.remove_ipv6': 'tabler:world', 'instance.attach_vnic': 'tabler:network',
  'instance.detach_vnic': 'tabler:network', 'instance.bulk': 'tabler:list-check', 'instances.bulk': 'tabler:list-check',
  'instance.sync': 'tabler:refresh', 'instances.sync': 'tabler:refresh',
  'instance.auto_rescue': 'tabler:first-aid-kit', 'instance.nlb_500m': 'tabler:bolt',
  'network.ensure': 'tabler:shield-lock',
  'storage.boot_volume': 'tabler:database', 'storage.update_boot_volume': 'tabler:database',
  'storage.volume': 'tabler:database', 'storage.update_volume': 'tabler:database'
}

/* ---------- 9 步自动救砖一次性密码查阅（阅后即焚 + 向下兼容历史 generatedPassword） ---------- */

const revealedRescuePasswords = reactive<Record<string, string>>({})
const claimingRescueId = ref('')
const claimedRescueIds = reactive<Record<string, boolean>>({})

watch(() => state.authed, (authed) => {
  if (!authed) {
    for (const k of Object.keys(revealedRescuePasswords)) delete revealedRescuePasswords[k]
  }
})
onBeforeUnmount(() => {
  for (const k of Object.keys(revealedRescuePasswords)) delete revealedRescuePasswords[k]
})

function rescueResultOf(j: JobDTO): RescueJobResultDTO | null {
  if (!j.result || typeof j.result !== 'object') return null
  const r = j.result as RescueJobResultDTO
  if (r.passwordClaimable || r.passwordClaimed || r.passwordRevealed || r.generatedPassword) return r
  return null
}

function rescuePasswordOf(j: JobDTO): string {
  return revealedRescuePasswords[j.id] || rescueResultOf(j)?.generatedPassword || ''
}

function canClaimRescuePassword(j: JobDTO): boolean {
  if (j.status !== 'succeeded') return false
  if (rescuePasswordOf(j) || claimedRescueIds[j.id]) return false
  return Boolean(rescueResultOf(j)?.passwordClaimable)
}

function isRescuePasswordClaimedOnly(j: JobDTO): boolean {
  if (rescuePasswordOf(j)) return false
  const r = rescueResultOf(j)
  return Boolean(claimedRescueIds[j.id] || r?.passwordClaimed || r?.passwordRevealed)
}

async function revealRescuePassword(j: JobDTO) {
  if (claimingRescueId.value) return
  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Reveal One-Time Rescue Password (Tier 2)' : '管理员验证查看一次性救砖密码（Tier 2）',
    description: isEn.value
      ? 'This rescue root password is burn-after-reading and will be purged from the server immediately after viewing.'
      : '9 步救砖生成的随机高熵密码仅支持阅后即焚单次查看，验证通过后服务端将立即销毁密文。',
    force: true
  })
  if (!verified.verified) return
  claimingRescueId.value = j.id
  try {
    const res = await jobsApi.revealRescuePassword(j.id, verified.password)
    if (res?.password) {
      revealedRescuePasswords[j.id] = res.password
      claimedRescueIds[j.id] = true
      toast({
        tone: 'success',
        title: isEn.value ? 'One-time rescue password revealed' : '一次性救砖密码已取出（服务端已销毁）',
        body: isEn.value ? 'Save it now before leaving this page.' : '请立即保存，离开或刷新页面后无法再次读取。'
      })
    }
  } catch (err) {
    toastError(isEn.value ? 'Failed to reveal rescue password' : '读取一次性救砖密码失败', err)
  } finally {
    claimingRescueId.value = ''
  }
}

async function copyRescuePassword(pw: string) {
  if (!pw || state.privacyMode) return
  const ok = await copy(pw)
  toast(ok
    ? { tone: 'success', title: isEn.value ? 'Rescue password copied' : '一次性救砖密码已复制' }
    : { tone: 'warning', title: isEn.value ? 'Copy failed — please copy manually' : '复制失败，请手动复制' }
  )
}

const isActive = (j: JobDTO) => j.status === 'queued' || j.status === 'running'

const scopedJobs = computed(() =>
  state.jobs.filter(j => matchesGlobalFilters(j.accountId))
)

const counts = computed(() => ({
  all: scopedJobs.value.length,
  active: scopedJobs.value.filter(isActive).length,
  failed: scopedJobs.value.filter(j => j.status === 'failed' || j.status === 'interrupted').length,
  done: scopedJobs.value.filter(j => j.status === 'succeeded').length
}))

const list = computed(() => scopedJobs.value.filter(j => {
  switch (filter.value) {
    case 'active': return isActive(j)
    case 'failed': return j.status === 'failed' || j.status === 'interrupted'
    case 'done': return j.status === 'succeeded'
    default: return true
  }
}))

const finishedCount = computed(() => state.jobs.length - activeJobCount.value)
const refreshing = ref(false)
const pendingJobIds = reactive<Record<string, 'cancel' | 'remove'>>({})

async function handleRefresh() {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await loadJobs()
  } finally {
    refreshing.value = false
  }
}

async function handleCancelJob(id: string) {
  if (pendingJobIds[id]) return
  pendingJobIds[id] = 'cancel'
  try {
    const ok = await cancelJob(id)
    if (ok) {
      await loadJobs().catch(() => undefined)
    }
  } finally {
    delete pendingJobIds[id]
  }
}

function askTerminateJob(j: JobDTO) {
  if (pendingJobIds[j.id]) return
  ask({
    level: 2,
    title: isEn.value ? 'Terminate Running Job' : '终止并清理进行中任务',
    body: isEn.value
      ? `Force-mark "${j.title}" as canceled and clear the active job badge? If an OCI API request was already sent, verify actual cloud state afterwards.`
      : `确认将「${j.title}」强制标记为已终止并归零顶栏任务角标？若请求已送达 Oracle 云端，请随后到对应页面核对实际资源状态。`,
    okLabel: isEn.value ? 'Terminate Job' : '确认终止',
    undoable: false,
    onConfirm: () => handleCancelJob(j.id)
  })
}

async function handleRemoveJob(id: string) {
  if (pendingJobIds[id]) return
  pendingJobIds[id] = 'remove'
  try {
    await removeJob(id)
  } finally {
    delete pendingJobIds[id]
  }
}

/** 展开的任务。进行中的默认展开——那正是用户点进来想看的。 */
const expanded = ref(new Set<string>())
const collapsed = ref(new Set<string>())
function isOpen(j: JobDTO): boolean {
  if (isActive(j)) return !collapsed.value.has(j.id)
  return expanded.value.has(j.id)
}
function toggle(j: JobDTO): void {
  const set = isActive(j) ? collapsed.value : expanded.value
  if (set.has(j.id)) set.delete(j.id)
  else set.add(j.id)
}

/** 已用时长。进行中的读全局时钟，结束的用结束时刻。 */
function duration(j: JobDTO): string {
  if (!j.startedAt) return ''
  const end = j.finishedAt ? Date.parse(j.finishedAt) : Math.max(secNow.value, Date.now())
  const sec = Math.max(0, Math.round((end - Date.parse(j.startedAt)) / 1000))
  if (sec < 60) return t.jobsPage.durS(sec)
  const min = Math.floor(sec / 60)
  return t.jobsPage.durMS(min, sec % 60)
}

function stepTime(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleTimeString(intlLocale(), { hour12: false })
}

function maskJobText(text: string): string {
  if (!state.privacyMode || !text) return text
  return maskSensitiveText(text)
}

function maskWorkRequest(wr: string): string {
  if (!state.privacyMode || !wr) return wr
  return mask(wr, 'ocid')
}

function canOpenInstance(j: JobDTO): boolean {
  return !!j.instanceId && state.instances.some(i => i.id === j.instanceId)
}

interface JobStructuredDiagnostics {
  address?: string
  subnetIpv6Cidr?: string
  vcnIpv6Cidr?: string
  stepLabel?: string
  step?: string
  ociCode?: string
  ociStatus?: number
  ociMessage?: string
  hint?: string
  osHint?: string
  workRequestIds: string[]
  resultSteps: string[]
  partialCompletedSteps: string[]
  warnings: string[]
}

function toCleanStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(s => s.trim())
}

function jobDiagnosticsOf(j: JobDTO): JobStructuredDiagnostics | null {
  if (!j.result || typeof j.result !== 'object' || Array.isArray(j.result)) return null
  const r = j.result as Ipv6JobResultDTO
  const partial = r.partialProgress && typeof r.partialProgress === 'object' ? r.partialProgress : undefined
  const address = typeof r.address === 'string' && r.address.trim() ? r.address.trim() : undefined
  const subnetIpv6Cidr = typeof r.subnetIpv6Cidr === 'string' && r.subnetIpv6Cidr.trim()
    ? r.subnetIpv6Cidr.trim()
    : (typeof partial?.subnetIpv6Cidr === 'string' && partial.subnetIpv6Cidr.trim() ? partial.subnetIpv6Cidr.trim() : undefined)
  const vcnIpv6Cidr = typeof r.vcnIpv6Cidr === 'string' && r.vcnIpv6Cidr.trim()
    ? r.vcnIpv6Cidr.trim()
    : (typeof partial?.vcnIpv6Cidr === 'string' && partial.vcnIpv6Cidr.trim() ? partial.vcnIpv6Cidr.trim() : undefined)
  const step = typeof r.step === 'string' && r.step.trim() ? r.step.trim() : undefined
  const stepLabel = typeof r.stepLabel === 'string' && r.stepLabel.trim() ? r.stepLabel.trim() : undefined
  const ociCode = typeof r.ociCode === 'string' && r.ociCode.trim() ? r.ociCode.trim() : undefined
  const ociStatus = typeof r.ociStatus === 'number' && Number.isFinite(r.ociStatus) ? r.ociStatus : undefined
  const ociMessage = typeof r.ociMessage === 'string' && r.ociMessage.trim() ? r.ociMessage.trim() : undefined
  const hint = (typeof r.hint === 'string' && r.hint.trim() ? r.hint.trim() : undefined) ||
    (typeof r.advice === 'string' && r.advice.trim() ? r.advice.trim() : undefined)
  const rawOsHint = typeof r.osHint === 'string' && r.osHint.trim() ? r.osHint.trim() : undefined
  const osHint = rawOsHint

  const wrSet = new Set<string>()
  for (const wr of [r.vcnWorkRequestId, r.subnetWorkRequestId, partial?.vcnWorkRequestId, partial?.subnetWorkRequestId]) {
    if (typeof wr === 'string' && wr.trim()) wrSet.add(wr.trim())
  }
  const workRequestIds = [...wrSet]
  const resultSteps = toCleanStringList(r.steps).filter(s => s !== rawOsHint)
  const partialCompletedSteps = toCleanStringList(partial?.completedSteps)

  const warnSet = new Set<string>([
    ...toCleanStringList(r.warnings),
    ...toCleanStringList(partial?.warnings)
  ])
  const warnings = [...warnSet]

  const hasAny = Boolean(
    address ||
    stepLabel ||
    step ||
    ociCode ||
    ociMessage ||
    hint ||
    osHint ||
    workRequestIds.length ||
    resultSteps.length ||
    partialCompletedSteps.length ||
    warnings.length
  )
  if (!hasAny) return null
  return {
    address,
    subnetIpv6Cidr,
    vcnIpv6Cidr,
    stepLabel,
    step,
    ociCode,
    ociStatus,
    ociMessage,
    hint,
    osHint,
    workRequestIds,
    resultSteps,
    partialCompletedSteps,
    warnings
  }
}

function shouldRenderResultStepsInDiag(j: JobDTO, diag: JobStructuredDiagnostics): boolean {
  if (!diag.resultSteps.length) return false
  if (!j.steps.length) return true
  const existing = new Set(j.steps.map(s => s.text.trim()))
  return diag.resultSteps.some(s => !existing.has(s))
}

async function copyDiagText(text: string) {
  const ok = await copy(text)
  toast(ok
    ? { tone: 'success', title: t.common.copied, body: text }
    : { tone: 'warning', title: isEn.value ? 'Copy failed' : '复制失败' }
  )
}

function askClear() {
  ask({
    level: 2,
    title: t.jobsPage.clearTitle,
    body: t.jobsPage.clearBody(finishedCount.value),
    okLabel: t.jobsPage.clear,
    onConfirm: () => clearFinishedJobs()
  })
}
</script>

<template>
  <div :class="props.embedded ? 'space-y-3' : 'page'">
    <header class="page-head" :class="props.embedded ? '!mb-2' : ''">
      <div>
        <h2 v-if="props.embedded" class="m-0 text-base font-semibold text-foreground">{{ t.jobsPage.title }}</h2>
        <h1 v-else class="page-title">{{ t.jobsPage.title }}</h1>
        <p class="page-sub">
          {{ t.jobsPage.subtitle(counts.active, counts.all) }}
        </p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn" data-jobs-refresh :disabled="refreshing" @click="handleRefresh()">
          <span v-if="refreshing" class="btn-spin" aria-hidden="true" />
          <span>{{ refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : t.common.refresh }}</span>
        </button>
        <button type="button" class="btn" :disabled="finishedCount === 0" @click="askClear()">{{ t.jobsPage.clearFinished }}</button>
      </div>
    </header>

    <div class="filters" role="tablist">
      <button v-for="f in ([
        ['all', t.jobsPage.filterAll], ['active', t.jobsPage.filterActive], ['failed', t.jobsPage.filterFailed], ['done', t.jobsPage.filterDone]
      ] as [Filter, string][])" :key="f[0]" role="tab"
              class="filter" :class="{ 'is-on': filter === f[0] }" :aria-selected="filter === f[0]"
              @click="filter = f[0]">
        {{ f[1] }} <span class="mono filter__n">{{ counts[f[0]] }}</span>
      </button>
    </div>

    <SectionCard :title="t.jobsPage.listTitle" :note="t.jobsPage.listNote">
      <SkeletonRows v-if="!state.jobsLoaded" :rows="4" :height="52" />
      <EmptyState v-else-if="list.length === 0" icon="tabler:clock"
                  :title="state.jobs.length === 0 ? t.jobsPage.emptyNone : t.jobsPage.emptyFiltered"
                  :sub="t.jobsPage.emptySub" />

      <div v-for="(j, n) in list" :key="j.id" class="job reveal" :class="{ 'is-active': isActive(j) }"
           :style="{ '--i': Math.min(n, 8) }">
        <button class="job__head" :aria-expanded="isOpen(j)" @click="toggle(j)">
          <span class="job__icon" :style="{ color: STATUS_TONE[j.status] }">
            <span v-if="j.status === 'running'" class="job__spin" />
            <Icon v-else :icon="KIND_ICON[j.kind] ?? 'tabler:clock'" width="14" height="14" aria-hidden="true" />
          </span>

          <span class="job__main">
            <span class="job__line1">
              <span class="job__title">{{ maskJobText(j.title) }}</span>
              <AccountChip v-if="j.accountId" :account="accountById(j.accountId)" />
            </span>
            <span class="job__line2">
              <span class="t-2xs job__status inline-flex items-center gap-1" :style="{ color: STATUS_TONE[j.status] }">
                <span class="inline-block size-1.5 rounded-full bg-current" aria-hidden="true" />
                <span>{{ t.jobsPage.status[j.status] }}</span>
              </span>
              <span class="mono t-2xs dim-3">{{ t.jobsPage.submitted(relativeTime(j.createdAt)) }}</span>
              <span v-if="j.startedAt" class="mono t-2xs dim-3">{{ t.jobsPage.took(duration(j)) }}</span>
              <span v-if="j.summary && j.status === 'succeeded'" class="t-2xs job__summary" data-job-summary>{{ maskJobText(j.summary) }}</span>
              <span v-if="j.error" class="t-2xs job__error" :title="maskJobText(j.error)">{{ maskJobText(j.error) }}</span>
            </span>
          </span>

          <span class="job__right">
            <span v-if="isActive(j)" class="mono t-2xs dim">{{ j.progress }}%</span>
            <Icon icon="tabler:chevron-right" width="14" height="14" class="job__chev cf-chevron" :class="{ 'is-open': isOpen(j) }" aria-hidden="true" />
          </span>
        </button>

        <div v-if="isActive(j)" class="job__bar" :class="{ 'is-queued': j.status === 'queued' }">
          <span :style="{ width: `${Math.max(j.progress, 3)}%` }" />
        </div>

        <div v-if="isOpen(j)" class="job__body">
          <ol v-if="j.steps.length" class="steps" data-job-steps>
            <li v-for="(s, idx) in j.steps" :key="idx" class="step">
              <span class="mono t-2xs dim-3 step__at">{{ stepTime(s.at) }}</span>
              <span class="t-xs step__text">{{ maskJobText(s.text) }}</span>
            </li>
          </ol>
          <p v-else-if="!jobDiagnosticsOf(j)" class="t-xs dim-3 job__empty">
            {{ j.status === 'queued' ? t.jobsPage.waitingQueue : t.jobsPage.noSteps }}
          </p>

          <!-- 结构化 IPv6 / 网络作业步骤与排错诊断区 -->
          <div v-if="jobDiagnosticsOf(j)" class="job__diag" data-job-ipv6-details>
            <div
              v-if="jobDiagnosticsOf(j)!.stepLabel || jobDiagnosticsOf(j)!.step || jobDiagnosticsOf(j)!.ociCode || jobDiagnosticsOf(j)!.workRequestIds.length"
              class="job__diag-head"
            >
              <span
                v-if="jobDiagnosticsOf(j)!.stepLabel || jobDiagnosticsOf(j)!.step"
                class="job__diag-badge"
                data-job-step-label
              >
                {{ jobDiagnosticsOf(j)!.stepLabel || jobDiagnosticsOf(j)!.step }}
              </span>
              <button
                v-if="jobDiagnosticsOf(j)!.ociCode"
                type="button"
                class="job__diag-code mono"
                data-job-oci-code
                :title="t.common.copy"
                @click="copyDiagText(jobDiagnosticsOf(j)!.ociCode!)"
              >
                <span>{{ jobDiagnosticsOf(j)!.ociCode }}{{ jobDiagnosticsOf(j)!.ociStatus ? ` (${jobDiagnosticsOf(j)!.ociStatus})` : '' }}</span>
                <Icon icon="tabler:copy" width="12" height="12" aria-hidden="true" />
              </button>
              <span
                v-for="wr in jobDiagnosticsOf(j)!.workRequestIds"
                :key="wr"
                class="job__diag-badge mono"
                data-job-work-request
              >
                WR: {{ maskWorkRequest(wr) }}
              </span>
            </div>

            <div v-if="jobDiagnosticsOf(j)!.address" class="job__diag-addr mono" data-job-ipv6-address>
              <span class="t-xs muted">IPv6:</span>
              <MaskedText :value="jobDiagnosticsOf(j)!.address!" kind="ip" copyable />
              <span v-if="jobDiagnosticsOf(j)!.subnetIpv6Cidr" class="job__diag-badge mono" data-job-subnet-cidr>
                {{ maskJobText(jobDiagnosticsOf(j)!.subnetIpv6Cidr!) }}
              </span>
            </div>

            <p v-if="jobDiagnosticsOf(j)!.ociMessage" class="job__diag-oci-msg mono" data-job-oci-message>
              {{ maskJobText(jobDiagnosticsOf(j)!.ociMessage!) }}
            </p>

            <p v-if="jobDiagnosticsOf(j)!.osHint" class="job__diag-oshint" data-job-os-hint>
              <Icon icon="tabler:terminal-2" width="14" height="14" class="shrink-0 text-primary" aria-hidden="true" />
              <span>{{ maskJobText(jobDiagnosticsOf(j)!.osHint!) }}</span>
            </p>

            <p v-if="jobDiagnosticsOf(j)!.hint" class="job__diag-hint" data-job-hint>
              <strong>{{ isEn ? 'Suggestion: ' : '排错建议：' }}</strong>{{ maskJobText(jobDiagnosticsOf(j)!.hint!) }}
            </p>

            <ul v-if="jobDiagnosticsOf(j)!.warnings.length" class="job__diag-warnings" data-job-warnings>
              <li v-for="(w, wIdx) in jobDiagnosticsOf(j)!.warnings" :key="wIdx">
                <Icon icon="tabler:alert-circle" width="14" height="14" class="shrink-0" aria-hidden="true" />
                <span>{{ maskJobText(w) }}</span>
              </li>
            </ul>

            <ul
              v-if="jobDiagnosticsOf(j)!.partialCompletedSteps.length"
              class="job__diag-steps"
              data-job-partial-steps
            >
              <li class="job__diag-steps-label">
                {{ isEn ? 'Completed before failure (preserved on cloud):' : '失败前已完成步骤（云端已保留，重试将自动跳过）：' }}
              </li>
              <li v-for="(s, sIdx) in jobDiagnosticsOf(j)!.partialCompletedSteps" :key="sIdx">· {{ maskJobText(s) }}</li>
            </ul>

            <ul
              v-else-if="shouldRenderResultStepsInDiag(j, jobDiagnosticsOf(j)!)"
              class="job__diag-steps"
              data-job-result-steps
            >
              <li v-for="(s, sIdx) in jobDiagnosticsOf(j)!.resultSteps" :key="sIdx">· {{ maskJobText(s) }}</li>
            </ul>
          </div>

          <p v-if="j.error" class="job__errbox">{{ maskJobText(j.error) }}</p>
          <p v-if="j.status === 'interrupted'" class="t-xs dim-3">
            {{ t.jobsPage.interruptedHint }}
          </p>

          <!-- 9 步自动救砖一次性密码安全查阅区 -->
          <div
            v-if="canClaimRescuePassword(j) || rescuePasswordOf(j) || isRescuePasswordClaimedOnly(j)"
            class="job__rescue-box"
            data-rescue-password-box
          >
            <div class="job__rescue-head">
              <Icon icon="tabler:key" width="15" height="15" class="shrink-0 text-primary" />
              <span class="t-xs font-semibold">
                {{ isEn ? 'One-Time Rescue Root Password' : '9 步救砖一次性 Root 密码' }}
              </span>
            </div>

            <template v-if="canClaimRescuePassword(j)">
              <p class="m-0 t-xs dim">
                {{ isEn
                  ? 'Stored encrypted until claimed once by an administrator (burn-after-reading).'
                  : '密码已加密暂存于服务端，仅支持管理员经 Tier 2 验密查阅一次，阅后即焚。' }}
              </p>
              <div>
                <button
                  type="button"
                  class="btn btn--sm"
                  data-reveal-rescue-password
                  :disabled="claimingRescueId === j.id"
                  @click="revealRescuePassword(j)"
                >
                  <span v-if="claimingRescueId === j.id" class="btn-spin" aria-hidden="true" />
                  <Icon v-else icon="tabler:shield-lock" width="14" height="14" />
                  <span>{{ isEn ? 'Verify Admin & Reveal One-Time Password' : '管理员验证查看一次性密码' }}</span>
                </button>
              </div>
            </template>

            <template v-else-if="rescuePasswordOf(j)">
              <div class="job__rescue-val">
                <code class="mono t-xs break-all" data-rescue-password-value>
                  {{ state.privacyMode ? mask(rescuePasswordOf(j), 'generic') : rescuePasswordOf(j) }}
                </code>
                <LockedControlGuard
                  :locked="state.privacyMode"
                  :block="false"
                  :visible-reason="false"
                  :reason="isEn ? 'Disable Privacy Mask first to view or copy the plaintext rescue password.' : '隐私脱敏已开启，已遮罩密码并锁定复制；请先关闭顶栏「隐私脱敏」后再查看或复制明文。'"
                  :action-label="isEn ? 'Disable Privacy Mask' : '关闭隐私脱敏'"
                  :action="() => { state.privacyMode = false }"
                >
                  <button
                    type="button"
                    class="btn btn--xs"
                    data-copy-rescue-password
                    @click="copyRescuePassword(rescuePasswordOf(j))"
                  >
                    <Icon icon="tabler:copy" width="13" height="13" />
                    <span>{{ t.common.copy }}</span>
                  </button>
                </LockedControlGuard>
              </div>
              <p v-if="state.privacyMode" class="m-0 t-2xs dim">
                {{ isEn
                  ? 'Privacy Mask is ON: plaintext password is hidden and copy is locked.'
                  : '隐私脱敏模式已开启：密码已打码并限制复制，关闭脱敏后可查看与复制明文。' }}
              </p>
            </template>

            <p v-else class="m-0 t-xs dim">
              {{ isEn ? 'One-time password has already been claimed and purged from server.' : '一次性救砖密码已查阅并从服务端销毁。' }}
            </p>
          </div>

          <div class="job__actions">
            <button v-if="canOpenInstance(j)" type="button" class="btn btn--sm"
                    @click="openDrawer({ kind: 'instance', id: j.instanceId! })">{{ t.common.viewInstance }}</button>
            <button v-if="j.status === 'queued'" type="button" class="btn btn--sm" data-job-cancel
                    :disabled="Boolean(pendingJobIds[j.id])" @click="handleCancelJob(j.id)">
              <span v-if="pendingJobIds[j.id] === 'cancel'" class="btn-spin" aria-hidden="true" />
              <span>{{ pendingJobIds[j.id] === 'cancel' ? (isEn ? 'Canceling…' : '取消中…') : t.common.cancel }}</span>
            </button>
            <button v-if="j.status === 'running'" type="button" class="btn btn--sm btn--danger" data-job-terminate
                    :disabled="Boolean(pendingJobIds[j.id])" @click="askTerminateJob(j)">
              <span v-if="pendingJobIds[j.id] === 'cancel'" class="btn-spin" aria-hidden="true" />
              <span>{{ pendingJobIds[j.id] === 'cancel' ? (isEn ? 'Terminating…' : '终止中…') : (isEn ? 'Terminate / Clean' : '终止 / 清理') }}</span>
            </button>
            <button v-if="!isActive(j)" type="button" class="btn btn--sm btn--ghost" data-job-remove
                    :disabled="Boolean(pendingJobIds[j.id])" @click="handleRemoveJob(j.id)">
              <span v-if="pendingJobIds[j.id] === 'remove'" class="btn-spin" aria-hidden="true" />
              <span>{{ pendingJobIds[j.id] === 'remove' ? (isEn ? 'Removing…' : '移除中…') : t.jobsPage.remove }}</span>
            </button>
          </div>
        </div>
      </div>
    </SectionCard>
  </div>
</template>

<style scoped>
.filters { display: flex; gap: 6px; margin-bottom: 14px; flex-wrap: wrap; }
.filter {
  height: 30px; padding: 0 12px; border-radius: var(--radius-full);
  border: 1px solid var(--border-subtle); background: transparent;
  color: var(--muted-foreground); font-size: 12px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 6px;
}
.filter:hover { border-color: var(--border-control); color: var(--foreground); }
.filter.is-on { border-color: var(--primary); color: var(--foreground); background: var(--bg-hover); }
.filter__n { font-size: 12px; color: var(--text-tertiary); }

.job { border-bottom: 1px solid var(--border-subtle); }
.job:last-child { border-bottom: none; }

.job__head {
  width: 100%; display: flex; align-items: flex-start; gap: 12px; padding: 12px 16px;
  border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer;
}
.job__head:hover { background: var(--bg-hover); }
.job__head:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }

.job__icon {
  width: 26px; height: 26px; flex: 0 0 auto; display: flex; align-items: center; justify-content: center;
  border-radius: var(--radius-md); border: 1px solid var(--border-subtle); font-size: 13px;
}
.job__spin {
  width: 12px; height: 12px; border-radius: var(--radius-full);
  border: 2px solid var(--primary); border-right-color: transparent;
  animation: spin 0.9s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.job__main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.job__line1 { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.job__line2 { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; min-width: 0; }
.job__title { font-size: 13px; font-weight: 600; }
.job__status { font-weight: 600; white-space: nowrap; }
.job__summary { color: var(--muted-foreground); }
/* 错误原文可能很长，截断而不是撑破整行；展开后有完整内容 */
.job__error {
  color: var(--destructive); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  max-width: 100%; min-width: 0; flex: 1 1 200px;
}

.job__right { display: flex; align-items: center; gap: 10px; flex: 0 0 auto; padding-top: 4px; }
.job__chev { color: var(--text-tertiary); transition: transform var(--dur-fast); font-size: 14px; }
.job__chev.is-open { transform: rotate(90deg); }

.job__bar { height: 3px; margin: 0 16px 10px 54px; background: var(--bg-inset); border-radius: var(--radius-full); overflow: hidden; }
.job__bar > span {
  display: block; height: 100%; background: var(--primary); border-radius: inherit;
  transition: width 600ms var(--ease-standard);
}
.job__bar.is-queued > span { background: var(--text-tertiary); }

.job__body { padding: 0 16px 14px 54px; display: flex; flex-direction: column; gap: 10px; }
.steps {
  margin: 0; padding: 10px 12px; list-style: none; display: flex; flex-direction: column; gap: 4px;
  border-radius: var(--radius-md); background: var(--bg-inset); border: 1px solid var(--border-subtle);
}
.step { display: flex; gap: 10px; align-items: baseline; }
.step__at { flex: 0 0 auto; }
.step__text { white-space: pre-line; word-break: break-word; }
.job__empty { margin: 0; }
.job__errbox {
  margin: 0; padding: 10px 12px; border-radius: var(--radius-md);
  border: 1px solid var(--destructive); color: var(--destructive); font-size: 12px; white-space: pre-line; word-break: break-word;
}
.job__diag {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-inset);
  font-size: 12px;
  line-height: 1.55;
}
.job__diag-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.job__diag-badge {
  padding: 1px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
}
.job__diag-code {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid color-mix(in srgb, var(--destructive) 35%, var(--border));
  background: var(--card);
  color: var(--destructive);
  font-size: 12px;
  cursor: pointer;
}
.job__diag-addr {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}
.job__diag-oci-msg {
  margin: 0;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.job__diag-oshint {
  margin: 0;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--foreground);
  overflow-wrap: anywhere;
}
.job__diag-hint {
  margin: 0;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.job__diag-warnings {
  list-style: none;
  margin: 0;
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  background: var(--warning-soft);
  color: var(--warning);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.job__diag-warnings li {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  overflow-wrap: anywhere;
}
.job__diag-steps {
  list-style: none;
  margin: 0;
  padding: 0;
  color: var(--muted-foreground);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.job__diag-steps-label {
  font-weight: 600;
  color: var(--foreground);
}
.job__rescue-box {
  display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
  border-radius: var(--radius-md); border: 1px solid color-mix(in srgb, var(--primary) 35%, var(--border));
  background: var(--bg-inset);
}
.job__rescue-head { display: flex; align-items: center; gap: 6px; }
.job__rescue-val { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.job__actions { display: flex; gap: 8px; }

@media (max-width: 767px) {
  .filters {
    flex-wrap: nowrap; overflow-x: auto; -webkit-overflow-scrolling: touch;
    scrollbar-width: none; padding-bottom: 2px;
  }
  .filters::-webkit-scrollbar { display: none; }
  .filter { flex: 0 0 auto; white-space: nowrap; height: 34px; }
  .job__head { padding: 12px 14px; gap: 10px; }
  .job__bar { margin-left: 14px; margin-right: 14px; }
  .job__body { padding: 0 14px 14px; }
  .job__actions { flex-wrap: wrap; }
}
</style>
