import type { Instance, ToastPayload } from '@/types'
import type { SettingsUpdateInput } from '@/api/types'
import { toAccount, toInstance, toQuota } from '@/lib/adapt'
import { resolveClientBuildInfo } from '@/lib/buildInfo'
import { mask } from '@/lib/mask'
import {
  accounts as accountsApi,
  auth as authApi,
  insights,
  instances as instancesApi,
  jobs as jobsApi,
  settings as settingsApi,
  errorText
} from '@/api'
import { t } from '@/i18n'
import { state } from './state'
import { toast, toastError } from './ui'
import { requestSecondaryPassword } from './secondaryAuth'

let pendingReadyToast: { instanceId: string; expiresAt: number } | null = null

export function setPendingReadyToast(instanceId: string | null): void {
  pendingReadyToast = instanceId ? { instanceId, expiresAt: Date.now() + 30_000 } : null
}

export function buildReadyToast(inst: Instance): ToastPayload {
  const hasIp = !!inst.publicIp && inst.publicIp !== '—'
  const shownIp = hasIp ? (state.privacyMode ? mask(inst.publicIp, 'ip') : inst.publicIp) : ''
  return {
    tone: 'success',
    title: t.store.ready(inst.name),
    body: hasIp ? t.store.publicIp(shownIp) : undefined,
    command: hasIp ? `ssh ${inst.sshUser}@${inst.publicIp}` : undefined,
    commandDisplay: hasIp && state.privacyMode ? `ssh ${inst.sshUser}@${shownIp}` : undefined
  }
}

export async function loadStatus(): Promise<void> {
  try {
    const status = await authApi.status()
    state.setupRequired = status.setupRequired
    state.setupTokenRequired = !!status.setupTokenRequired
    state.totpRequired = status.totpRequired
    state.totpEnabled = !!status.totpEnabled
    state.authed = status.authenticated
    state.username = status.username ?? ''
    const build = resolveClientBuildInfo(status)
    state.version = build.version
    state.channel = build.channel
    state.commit = build.commit
  } catch (err) {
    state.authed = false
    state.loadError = errorText(err)
  }
}

export async function loadQuota(opts?: { silent?: boolean }): Promise<void> {
  let quotas
  try {
    ;({ quotas } = await insights.quota(undefined, false, opts))
  } catch {
    return
  }
  const byAccount = new Map(quotas.map(q => [q.accountId, q]))
  for (const acc of state.accounts) {
    const dto = byAccount.get(acc.id)
    if (dto) {
      acc.quota = toQuota(dto)
      acc.quotaRegion = dto.region
    }
  }
}

export async function loadAccounts(opts?: { silent?: boolean }): Promise<void> {
  const { accounts: dtos } = await accountsApi.list(opts)
  state.accounts = dtos.map(dto => toAccount(dto, undefined))

  const known = new Set(state.accounts.map(a => a.id))
  if (state.accountFilter.size === 0) {
    state.accounts.forEach(a => state.accountFilter.add(a.id))
  } else {
    for (const id of [...state.accountFilter]) {
      if (!known.has(id)) state.accountFilter.delete(id)
    }
  }

  void loadQuota({ silent: true })
}

export async function loadInstances(opts?: { silent?: boolean }): Promise<void> {
  const { instances: dtos, sync } = await instancesApi.list({}, opts)
  const localUi = new Map(state.instances.map(i =>
    [i.id, { busy: i.busy, settledAt: i.settledAt, previousIp: i.previousIp }]))
  state.instances = dtos.map(dto => {
    const view = toInstance(dto)
    const ui = localUi.get(view.id)
    if (ui) Object.assign(view, ui)
    return view
  })
  state.syncing = sync.syncing
  state.lastSync = sync.lastSync

  if (pendingReadyToast) {
    if (Date.now() > pendingReadyToast.expiresAt) {
      pendingReadyToast = null
    } else {
      const targetId = pendingReadyToast.instanceId
      const readyInst = state.instances.find(i => i.id === targetId)
      if (readyInst && readyInst.publicIp && readyInst.publicIp !== '—') {
        pendingReadyToast = null
        toast(buildReadyToast(readyInst), 12000)
      }
    }
  }
}

export async function refreshInstances(opts: { silent?: boolean } = { silent: true }): Promise<void> {
  try {
    await loadInstances(opts)
  } catch (err) {
    console.warn('Failed to refresh instances', err)
  }
}

export function normalizeAdminActionDelay(raw: unknown, fallback = 10): number {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(60, Math.round(n)))
}

function applySettingsDTO(s: {
  allowTerminate: boolean
  allowBulkActions: boolean
  requireTotpForDanger: boolean
  confirmForceRestart?: boolean
  syncIntervalMinutes: number
  checkIntervalHours: number
  auditRetentionDays: number
  language?: string
  admin_action_delay_secs?: number
  adminActionDelaySecs?: number
}): void {
  state.options.allowTerminate = s.allowTerminate
  state.options.allowBulk = s.allowBulkActions
  state.options.reauthForDanger = s.requireTotpForDanger
  state.options.confirmForceRestart = s.confirmForceRestart ?? true
  state.options.syncIntervalMinutes = s.syncIntervalMinutes
  state.options.checkIntervalHours = s.checkIntervalHours
  state.options.auditRetentionDays = s.auditRetentionDays
  state.options.notifyLanguage = s.language || 'zh-CN'
  state.options.adminActionDelaySecs = normalizeAdminActionDelay(
    s.admin_action_delay_secs ?? s.adminActionDelaySecs,
    10
  )
}

export async function loadSettings(): Promise<void> {
  try {
    const s = await settingsApi.get()
    applySettingsDTO(s)
  } catch {
    // 设置读不到就用默认值，不该阻断整个应用。
  }
}

export async function updateOptions(patch: SettingsUpdateInput): Promise<boolean> {
  try {
    const { settings: s, notice } = await settingsApi.update(patch)
    applySettingsDTO(s)
    if (patch.syncIntervalMinutes !== undefined && notice) {
      toast({ tone: 'info', title: t.store.settingsSaved, body: notice })
    } else {
      toast({ tone: 'success', title: t.store.settingsSaved })
    }
    return true
  } catch (err) {
    toastError(t.store.settingsFailed, err)
    await loadSettings()
    return false
  }
}

export async function updateAdminActionDelay(
  nextSecs: number,
  deps?: {
    requestVerify?: typeof requestSecondaryPassword
    save?: typeof updateOptions
    title?: string
    description?: string
  }
): Promise<{ saved: boolean; cancelled: boolean; value: number }> {
  const clamped = normalizeAdminActionDelay(nextSecs, state.options.adminActionDelaySecs)
  if (clamped === state.options.adminActionDelaySecs) {
    return { saved: false, cancelled: false, value: state.options.adminActionDelaySecs }
  }
  const verifyFn = deps?.requestVerify ?? requestSecondaryPassword
  const verified = await verifyFn({
    title: deps?.title ?? '修改延迟撤回秒数（Tier 2 二次验密）',
    description: deps?.description ?? '修改高危操作全局延迟撤回秒数属于特权安全变更，请先验证当前管理员登录密码。',
    force: true
  })
  if (!verified.verified) {
    return { saved: false, cancelled: true, value: state.options.adminActionDelaySecs }
  }
  const saveFn = deps?.save ?? updateOptions
  const ok = await saveFn({
    admin_action_delay_secs: clamped,
    ...(verified.password ? { admin_password: verified.password } : {})
  })
  return { saved: ok, cancelled: false, value: state.options.adminActionDelaySecs }
}

export async function loadJobs(opts?: { silent?: boolean }): Promise<void> {
  try {
    const { jobs } = await jobsApi.list(false, opts)
    state.jobs = jobs
  } catch (err) {
    console.warn('Failed to load jobs', err)
  } finally {
    state.jobsLoaded = true
  }
}

export async function loadAll(): Promise<void> {
  state.loading = true
  state.loadError = ''
  void loadJobs({ silent: true })
  try {
    await Promise.all([loadAccounts(), loadInstances(), loadSettings()])
  } catch (err) {
    state.loadError = errorText(err)
  } finally {
    state.loading = false
  }
}
