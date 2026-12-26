import { computed } from 'vue'
import { mask } from '@/lib/mask'
import { jobs as jobsApi } from '@/api'
import type { ChangeIpDTO, JobDTO, SyncReportDTO } from '@/api/types'
import { markWorkspaceDirty } from '@/composables/usePageCache'
import { t } from '@/i18n'
import { state } from './state'
import { toast, toastError } from './ui'
import { loadAccounts, refreshInstances } from './data'

const isSyncJob = (kind: string): boolean => kind === 'instance.sync' || kind === 'instances.sync'
const isBulkJob = (kind: string): boolean => kind === 'instance.bulk' || kind === 'instances.bulk'
const isWorkspaceAffectingJob = (kind: string): boolean =>
  kind.startsWith('instance.') || kind.startsWith('instances.') || kind.startsWith('storage.') || kind.startsWith('network.')

export const isJobDone = (j: JobDTO): boolean =>
  j.status !== 'queued' && j.status !== 'running'

export interface TrackOptions {
  /** 成功后的自定义收尾。给了它，默认的成功提示就不再弹 */
  onSuccess?: (job: JobDTO) => void
  /** 失败或取消后的回调，返回 true 表示页面已接管内联展示与简洁 Toast，跳过默认长错误 Toast */
  onError?: (job: JobDTO) => boolean | void
  /** 不弹「已转入后台」的提示（比如同步，顶栏本来就有进度） */
  quiet?: boolean
}

const MAX_FINISHED_JOB_IDS = 500
const jobCallbacks = new Map<string, TrackOptions>()
const finishedJobIds = new Set<string>()

function markJobFinished(id: string): void {
  if (finishedJobIds.has(id)) return
  finishedJobIds.add(id)
  if (finishedJobIds.size > MAX_FINISHED_JOB_IDS) {
    const oldest = finishedJobIds.values().next().value
    if (oldest !== undefined) finishedJobIds.delete(oldest)
  }
}

export function clearJobCallbacks(): void {
  jobCallbacks.clear()
  finishedJobIds.clear()
}

export function markIpChanged(instanceId: string, oldIp: string, newIp: string, isPrimarySlot = true): void {
  const inst = state.instances.find(i => i.id === instanceId)
  if (!inst) return
  if (isPrimarySlot) {
    inst.previousIp = oldIp
    inst.publicIp = newIp
  } else {
    void refreshInstances()
  }
  const shownOld = oldIp && state.privacyMode ? mask(oldIp, 'ip') : oldIp
  const shownNew = newIp && state.privacyMode ? mask(newIp, 'ip') : newIp
  toast({
    tone: 'success',
    title: t.store.ipChanged(inst.name),
    body: t.store.ipChangedBody(shownOld, shownNew),
    command: newIp ? `ssh ${inst.sshUser}@${newIp}` : undefined,
    commandDisplay: newIp && state.privacyMode ? `ssh ${inst.sshUser}@${shownNew}` : undefined
  }, 0)
}

function announceSync(job: JobDTO): void {
  const report = job.result as SyncReportDTO | undefined
  const failures = report?.errors ?? []
  if (failures.length > 0) {
    toast({
      tone: 'warning',
      title: t.store.syncDonePartial(failures.length),
      body: failures.map(e => `${e.accountAlias} · ${e.region}: ${e.ociCode || e.message}`).join('\n')
    }, 9000)
  } else {
    toast({ tone: 'success', title: t.store.syncDone, body: job.summary })
  }
  void loadAccounts().catch(() => undefined)
}

export function upsertJob(job: JobDTO): JobDTO | undefined {
  const idx = state.jobs.findIndex(j => j.id === job.id)
  if (idx < 0) {
    state.jobs.unshift(job)
    return undefined
  }
  const prev = state.jobs[idx]
  if (prev && isJobDone(prev) && !isJobDone(job)) return prev
  state.jobs[idx] = job
  return prev
}

export function finishJob(job: JobDTO): void {
  const opts = jobCallbacks.get(job.id)
  jobCallbacks.delete(job.id)

  // WS job.updated 若先于 HTTP 202 返回到达，首次 finishJob 已完成刷新与通用提示；
  // 后续 trackJob 再次触发时仅补执行未执行的自定义回调，避免重复 refreshInstances() 与重复通用 Toast。
  if (finishedJobIds.has(job.id)) {
    if (job.status === 'succeeded') {
      opts?.onSuccess?.(job)
    } else {
      opts?.onError?.(job)
    }
    return
  }
  markJobFinished(job.id)

  const affectsInstances = Boolean(job.instanceId) || job.kind.startsWith('instance.') || job.kind.startsWith('instances.')
  if (affectsInstances) void refreshInstances()
  if (isSyncJob(job.kind) && job.status !== 'succeeded') {
    void refreshInstances()
  }
  if (job.status === 'succeeded' && isWorkspaceAffectingJob(job.kind)) {
    markWorkspaceDirty(job.accountId)
  }

  if (job.status !== 'succeeded') {
    const handled = opts?.onError?.(job) === true
    if (handled) return
    if (job.status === 'canceled') {
      toast({ tone: 'info', title: t.store.jobCanceled(job.title) })
      return
    }
    toast({
      tone: 'danger',
      title: t.store.jobFailed(job.title),
      body: job.error,
      link: { label: t.store.viewDetails, to: '/jobs' }
    }, 12000)
    return
  }

  if (opts?.onSuccess) {
    opts.onSuccess(job)
    return
  }
  if (isSyncJob(job.kind)) {
    announceSync(job)
    return
  }
  if (isBulkJob(job.kind)) {
    toast({ tone: 'success', title: t.store.jobDone(job.title), body: job.summary })
    return
  }
  switch (job.kind) {
    case 'instance.change_ip': {
      const r = job.result as ChangeIpDTO | undefined
      const isPrimarySlot = r?.isPrimaryVnic !== false && r?.isPrimary !== false
      if (r && job.instanceId) markIpChanged(job.instanceId, r.oldIp, r.newIp, isPrimarySlot)
      return
    }
    case 'instance.launch':
    case 'instance.terminate':
    case 'instance.attach_vnic':
    case 'instance.detach_vnic':
      return
  }
  toast({ tone: 'success', title: t.store.jobDone(job.title), body: job.summary })
}

export function trackJob(job: JobDTO, opts: TrackOptions = {}): void {
  jobCallbacks.set(job.id, opts)
  upsertJob(job)
  const current = state.jobs.find(j => j.id === job.id) ?? job
  if (isJobDone(current)) {
    finishJob(current)
    return
  }
  if (!opts.quiet) {
    toast({
      tone: 'accent',
      title: t.store.movedToBackground(job.title),
      body: t.store.movedToBackgroundBody,
      link: { label: t.common.viewJob, to: '/jobs' }
    })
  }
}

export async function cancelJob(id: string): Promise<boolean> {
  try {
    const res = await jobsApi.cancel(id)
    if (res?.job) {
      upsertJob(res.job)
    } else {
      const target = state.jobs.find(j => j.id === id)
      if (target) {
        upsertJob({ ...target, status: 'canceled', finishedAt: new Date().toISOString() })
      }
    }
    return true
  } catch (err) {
    toastError(t.store.cancelFailed, err)
    return false
  }
}

export async function removeJob(id: string): Promise<void> {
  try {
    await jobsApi.remove(id)
    state.jobs = state.jobs.filter(j => j.id !== id)
  } catch (err) {
    toastError(t.store.removeFailed, err)
  }
}

export async function clearFinishedJobs(): Promise<void> {
  try {
    await jobsApi.clearFinished()
    state.jobs = state.jobs.filter(j => !isJobDone(j))
  } catch (err) {
    toastError(t.store.clearFailed, err)
  }
}

export const activeJobCount = computed(() => state.jobs.filter(j => !isJobDone(j)).length)

export const activeJobsFor = (instanceId: string): JobDTO[] =>
  state.jobs.filter(j => j.instanceId === instanceId && !isJobDone(j))
