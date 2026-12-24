import { instances as instancesApi, launch as launchApi, errorText, type InstanceAction, type LaunchInput } from '@/api'
import { locale, t } from '@/i18n'
import { snapshot, targetLabel } from '@/lib/confirmation'
import { accountById, state } from './state'
import { ask, toastError } from './ui'
import { trackJob } from './jobs'

export async function syncNow(accountId?: string): Promise<void> {
  if (state.syncing) return
  state.syncing = true
  try {
    const { job } = await instancesApi.sync(accountId)
    trackJob(job, { quiet: true })
  } catch (err) {
    state.syncing = false
    toastError(t.store.syncFailed, err)
  }
}

export async function runAction(id: string, action: InstanceAction, force = false): Promise<void> {
  const inst = state.instances.find(i => i.id === id)
  if (!inst || inst.busy) return

  const previous = inst.state
  inst.busy = true
  inst.anomaly = false
  inst.lastError = undefined

  try {
    const updated = await instancesApi.action(id, action, force)
    inst.state = updated.lifecycleState
  } catch (err) {
    inst.state = previous
    inst.anomaly = true
    inst.lastError = errorText(err)
    toastError(t.store.actionFailed(inst.name), err)
  } finally {
    inst.busy = false
  }
}

export const start = (id: string): Promise<void> => runAction(id, 'START')
export const stop = (id: string): Promise<void> => runAction(id, 'SOFTSTOP')
export const restart = (id: string): Promise<void> => runAction(id, 'SOFTRESET')
export const forceStop = (id: string): Promise<void> => runAction(id, 'STOP', true)
export const forceRestart = (id: string): Promise<void> => runAction(id, 'RESET', true)

function instanceTargetLabel(id: string): string {
  const inst = state.instances.find(i => i.id === id)
  if (!inst) return id
  return targetLabel(accountById(inst.accountId).code, inst.region, inst.name)
}

function bulkTargetLabel(ids: readonly string[]): string {
  const matched = ids
    .map(id => state.instances.find(i => i.id === id))
    .filter((i): i is NonNullable<typeof i> => Boolean(i))
  const codes = [...new Set(matched.map(i => accountById(i.accountId).code).filter(c => c && c !== '···'))]
  const countText = locale.value === 'en'
    ? `${ids.length} ${ids.length === 1 ? 'instance' : 'instances'}`
    : `${ids.length} 台实例`
  return codes.length ? `${countText} · [${codes.join(', ')}]` : countText
}

/**
 * 单机关机统一走 Tier 1 L2 确认 + 全局延迟撤回，冻结目标 ID 并在弹窗中明示 [CODE] region · name。
 */
export function requestStop(id: string): void {
  const inst = state.instances.find(i => i.id === id)
  if (!inst || inst.busy) return
  const frozenId = inst.id
  const target = instanceTargetLabel(frozenId)
  ask({
    level: 2,
    target,
    title: t.rowActions.stopTitle(inst.name),
    body: t.rowActions.stopBody,
    okLabel: t.rowActions.stop,
    onConfirm: () => { void stop(frozenId) }
  })
}

/**
 * 单机软重启统一走 Tier 1 L2 确认 + 全局延迟撤回，冻结目标 ID 并在弹窗中明示 [CODE] region · name。
 */
export function requestRestart(id: string): void {
  const inst = state.instances.find(i => i.id === id)
  if (!inst || inst.busy) return
  const frozenId = inst.id
  const target = instanceTargetLabel(frozenId)
  ask({
    level: 2,
    target,
    title: t.rowActions.softRebootTitle(inst.name),
    body: t.rowActions.softRebootBody,
    okLabel: t.rowActions.softReboot,
    onConfirm: () => { void restart(frozenId) }
  })
}

/**
 * 统一走 confirmForceRestart 策略的强制重启入口：行内操作菜单、实例详情抽屉共用。
 */
export function requestForceRestart(id: string): void {
  const inst = state.instances.find(i => i.id === id)
  if (!inst || inst.busy) return
  const frozenId = inst.id
  const target = instanceTargetLabel(frozenId)
  const run = () => { void forceRestart(frozenId) }
  if (!state.options.confirmForceRestart) {
    run()
    return
  }
  ask({
    level: 2,
    target,
    title: t.rowActions.forceRebootTitle(inst.name),
    body: t.rowActions.forceRebootBody,
    okLabel: t.rowActions.forceReboot,
    onConfirm: run
  })
}

export async function terminate(id: string, confirmedName: string, preserveBootVolume = false): Promise<void> {
  const inst = state.instances.find(i => i.id === id)
  if (!inst || inst.busy) return

  inst.busy = true
  try {
    const { job } = await instancesApi.terminate(id, confirmedName, preserveBootVolume)
    trackJob(job)
  } catch (err) {
    inst.anomaly = true
    inst.lastError = errorText(err)
    toastError(t.store.terminateFailed(inst.name), err)
  } finally {
    inst.busy = false
  }
}

export async function bulk(action: 'start' | 'stop' | 'restart' | 'force-restart'): Promise<void> {
  const frozenIds = snapshot([...state.selection])
  if (frozenIds.length === 0) return

  const execute = async () => {
    const op: InstanceAction = action === 'start'
      ? 'START'
      : action === 'stop'
        ? 'SOFTSTOP'
        : action === 'force-restart'
          ? 'RESET'
          : 'SOFTRESET'
    const force = action === 'force-restart'
    try {
      const { job } = await instancesApi.bulk([...frozenIds], op, force)
      for (const id of frozenIds) state.selection.delete(id)
      trackJob(job)
    } catch (err) {
      toastError(t.store.bulkFailed, err)
    }
  }

  const target = bulkTargetLabel(frozenIds)

  if (action === 'stop') {
    ask({
      level: 2,
      target,
      title: t.rowActions.bulkStopTitle(frozenIds.length),
      body: t.rowActions.bulkStopBody,
      okLabel: t.rowActions.stop,
      onConfirm: () => { void execute() }
    })
    return
  }

  if (action === 'restart') {
    ask({
      level: 2,
      target,
      title: t.rowActions.bulkSoftRebootTitle(frozenIds.length),
      body: t.rowActions.bulkSoftRebootBody,
      okLabel: t.rowActions.softReboot,
      onConfirm: () => { void execute() }
    })
    return
  }

  if (action === 'force-restart' && state.options.confirmForceRestart) {
    ask({
      level: 2,
      target,
      title: t.rowActions.forceRebootTitle(`${frozenIds.length}`),
      body: t.rowActions.forceRebootBody,
      okLabel: t.rowActions.forceReboot,
      onConfirm: () => { void execute() }
    })
    return
  }

  await execute()
}

export async function launchInstance(input: LaunchInput): Promise<string | null> {
  try {
    const { job } = await launchApi.create(input)
    trackJob(job)
    return job.id
  } catch (err) {
    toastError(t.store.launchFailed, err)
    return null
  }
}

export async function dismissInstanceError(id: string): Promise<void> {
  const inst = state.instances.find(i => i.id === id)
  if (inst) {
    inst.anomaly = false
    inst.lastError = undefined
  }
  await instancesApi.dismissError(id).catch(() => undefined)
}
