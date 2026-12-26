<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { fmtDateTime, locale, t } from '@/i18n'
import { useStore } from '@/store'
import { ipv6LeaseHint } from '@/lib/adapt'
import { copy } from '@/lib/format'
import { mask } from '@/lib/mask'
import { markWorkspaceDirty } from '@/composables/usePageCache'
import {
  ApiError,
  INSTANCE_DETAIL_COALESCE_MS,
  formatDetailedErrorText,
  instances as instancesApi,
  invalidateInstanceDetailCache,
  network
} from '@/api'
import type * as D from '@/api/types'
import type { KvItem } from '@/types'
import SectionCard from '@/components/SectionCard.vue'
import KeyValueList from '@/components/KeyValueList.vue'
import MaskedText from '@/components/MaskedText.vue'
import CheckList from '@/components/CheckList.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SwitchRow from '@/components/SwitchRow.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import Nlb500mCard from './Nlb500mCard.vue'
import type { InstanceDetailWorkspace } from './useInstanceDetail'

const props = defineProps<{ ctx: InstanceDetailWorkspace }>()
const { state, ask, toast, toastError, trackJob, refreshInstances } = useStore()
const isEn = computed(() => locale.value === 'en')

const removingIpv6 = ref('')
const addingIpv6Vnic = ref('')
const changingIpKey = ref('')

let isMounted = true
let detailRefreshInFlight: Promise<void> | null = null
let lastDetailRefreshAt = 0
const stageTimers = new Map<string, ReturnType<typeof setTimeout>[]>()

function clearStageTimers(vnicId?: string) {
  if (vnicId) {
    const timers = stageTimers.get(vnicId)
    if (timers) {
      timers.forEach((id) => clearTimeout(id))
      stageTimers.delete(vnicId)
    }
    return
  }
  for (const timers of stageTimers.values()) {
    timers.forEach((id) => clearTimeout(id))
  }
  stageTimers.clear()
}

onBeforeUnmount(() => {
  isMounted = false
  clearStageTimers()
})

watch(() => props.ctx.detailLoading.value, (loading) => {
  if (loading) lastDetailRefreshAt = Date.now()
})

function scheduleDetailRefresh(opts?: { force?: boolean }): Promise<void> {
  if (opts?.force) {
    invalidateInstanceDetailCache(props.ctx.getId())
  } else {
    if (detailRefreshInFlight) return detailRefreshInFlight
    if (props.ctx.detailLoading.value) return Promise.resolve()
    if (Date.now() - lastDetailRefreshAt < INSTANCE_DETAIL_COALESCE_MS) return Promise.resolve()
  }
  lastDetailRefreshAt = Date.now()
  const run = Promise.resolve(props.ctx.loadDetail()).finally(() => {
    lastDetailRefreshAt = Date.now()
    if (detailRefreshInFlight === run) {
      detailRefreshInFlight = null
    }
  })
  detailRefreshInFlight = run
  return run
}

function sameIpv6Text(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

function applyOptimisticIpv6Add(instanceId: string, vnicId: string, isPrimary: boolean, address: string) {
  const clean = address.trim()
  if (!clean) return
  const vnics = props.ctx.detail.value?.vnics
  if (Array.isArray(vnics)) {
    const targetVnic = vnics.find((item) => item.vnicId === vnicId)
    if (targetVnic) {
      const nextList = [...(targetVnic.ipv6 ?? [])]
      if (!nextList.some((x) => sameIpv6Text(x, clean))) {
        nextList.push(clean)
        targetVnic.ipv6 = nextList
      }
      const nextInfo = [...(targetVnic.ipv6Info ?? [])]
      if (!nextInfo.some((x) => sameIpv6Text(x.address, clean))) {
        nextInfo.push({ address: clean, timeCreated: new Date().toISOString() })
        targetVnic.ipv6Info = nextInfo
      }
      targetVnic.ipv6Degraded = false
      targetVnic.ipv6FetchError = undefined
    }
  }
  const storeInst = state.instances.find((item) => item.id === instanceId)
  if (storeInst) {
    if (isPrimary) {
      if (!storeInst.ipv6.some((x) => sameIpv6Text(x, clean))) {
        storeInst.ipv6 = [...storeInst.ipv6, clean]
      }
    } else if (!storeInst.secondaryIpv6.some((x) => sameIpv6Text(x, clean))) {
      storeInst.secondaryIpv6 = [...storeInst.secondaryIpv6, clean]
    }
  }
}

function applyOptimisticIpv6Remove(instanceId: string, vnicId: string, isPrimary: boolean, address: string) {
  const clean = address.trim()
  if (!clean) return
  const vnics = props.ctx.detail.value?.vnics
  if (Array.isArray(vnics)) {
    const targetVnic = vnics.find((item) => item.vnicId === vnicId)
    if (targetVnic) {
      targetVnic.ipv6 = (targetVnic.ipv6 ?? []).filter((x) => !sameIpv6Text(x, clean))
      targetVnic.ipv6Info = (targetVnic.ipv6Info ?? []).filter((x) => !sameIpv6Text(x.address, clean))
    }
  }
  const storeInst = state.instances.find((item) => item.id === instanceId)
  if (storeInst) {
    if (isPrimary) {
      storeInst.ipv6 = storeInst.ipv6.filter((x) => !sameIpv6Text(x, clean))
    } else {
      storeInst.secondaryIpv6 = storeInst.secondaryIpv6.filter((x) => !sameIpv6Text(x, clean))
    }
  }
}

interface Ipv6FeedbackState {
  phase: 'running' | 'success' | 'error'
  title: string
  stageIndex?: number
  detail?: string
  step?: string
  stepLabel?: string
  ociCode?: string
  hint?: string
  address?: string
  osHint?: string
  workRequestIds?: string[]
  steps?: string[]
  warnings?: string[]
  completedSteps?: string[]
  command?: string
}

const ipv6RunningStages = computed(() =>
  isEn.value
    ? ['Check VCN /56', 'Enable Subnet /64', 'Allocate IPv6']
    : ['检查 VCN /56', '开通子网 /64', '分配网卡 IPv6']
)

const ipv6Feedback = reactive<Record<string, Ipv6FeedbackState | undefined>>({})

function clearIpv6Feedback(vnicId: string) {
  clearStageTimers(vnicId)
  delete ipv6Feedback[vnicId]
}

function startIpv6StageProgress(vnicId: string) {
  clearStageTimers(vnicId)
  ipv6Feedback[vnicId] = {
    phase: 'running',
    stageIndex: 0,
    title: isEn.value
      ? 'Checking VCN /56 → Enabling Subnet /64 → Allocating IPv6…'
      : '正在检查 VCN /56 → 开通子网 /64 → 分配 IPv6…'
  }
  const t1 = setTimeout(() => {
    const cur = ipv6Feedback[vnicId]
    if (cur && cur.phase === 'running' && (cur.stageIndex ?? 0) < 1) {
      cur.stageIndex = 1
    }
  }, 1800)
  const t2 = setTimeout(() => {
    const cur = ipv6Feedback[vnicId]
    if (cur && cur.phase === 'running' && (cur.stageIndex ?? 0) < 2) {
      cur.stageIndex = 2
    }
  }, 4500)
  stageTimers.set(vnicId, [t1, t2])
}

function stripRedundantHint(detail: string, hint?: string): string {
  const cleanDetail = detail.trim()
  const cleanHint = (hint ?? '').trim()
  if (!cleanDetail || !cleanHint) return cleanDetail
  const suffix = `。建议：${cleanHint}`
  if (cleanDetail.endsWith(suffix)) {
    return cleanDetail.slice(0, -suffix.length)
  }
  return cleanDetail
}

function toStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return out.length > 0 ? out : undefined
}

function collectWorkRequestIds(...raw: unknown[]): string[] | undefined {
  const out = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) out.add(item.trim())
  }
  return out.size > 0 ? [...out] : undefined
}

function ipv6ErrorToastSummary(errState: Ipv6FeedbackState, inlineVisible = true): string {
  const parts = [
    errState.stepLabel || errState.step,
    errState.ociCode ? `OCI ${errState.ociCode}` : ''
  ].filter(Boolean)
  if (!inlineVisible) {
    const fullParts = [
      parts.join(' · '),
      (errState.detail ?? '').trim(),
      errState.hint ? `${isEn.value ? 'Suggestion: ' : '修复建议：'}${errState.hint}` : ''
    ].filter(Boolean)
    return maskSensitiveText(fullParts.join('\n') || errState.title)
  }
  if (parts.length > 0) {
    return isEn.value
      ? `${parts.join(' · ')} — see inline diagnostics below.`
      : `${parts.join(' · ')}，详见弹窗内诊断与修复建议`
  }
  const detail = maskSensitiveText((errState.detail ?? '').trim())
  if (!detail) {
    return isEn.value ? 'See inline diagnostics in modal.' : '详见弹窗内诊断与修复建议'
  }
  return detail.length > 88 ? `${detail.slice(0, 87)}…` : detail
}

function extractIpv6ErrorState(err: unknown, fallbackTitle: string): Ipv6FeedbackState {
  if (err instanceof ApiError) {
    const hint = err.hint || err.advice
    return {
      phase: 'error',
      title: fallbackTitle,
      detail: stripRedundantHint(err.message, hint),
      step: err.step,
      stepLabel: err.stepLabel,
      ociCode: err.ociCode,
      hint,
      workRequestIds: collectWorkRequestIds(
        err.partialProgress?.vcnWorkRequestId,
        err.partialProgress?.subnetWorkRequestId
      ),
      completedSteps: toStringArray(err.partialProgress?.completedSteps),
      warnings: toStringArray(err.partialProgress?.warnings)
    }
  }
  const detailed = formatDetailedErrorText(err)
  return {
    phase: 'error',
    title: fallbackTitle,
    detail: detailed
  }
}

function extractIpv6JobErrorState(job: D.JobDTO, fallbackTitle: string): Ipv6FeedbackState {
  const res = (job.result && typeof job.result === 'object')
    ? (job.result as Record<string, unknown>)
    : undefined
  const lastStepText = job.steps?.length ? job.steps[job.steps.length - 1]?.text : undefined
  const step = typeof res?.step === 'string' && res.step
    ? res.step
    : (lastStepText || undefined)
  const stepLabel = typeof res?.stepLabel === 'string' && res.stepLabel ? res.stepLabel : undefined
  const ociCode = typeof res?.ociCode === 'string' && res.ociCode ? res.ociCode : undefined
  const hint = (typeof res?.hint === 'string' && res.hint ? res.hint : undefined) ||
    (typeof res?.advice === 'string' && res.advice ? res.advice : undefined)
  const partial = (res?.partialProgress && typeof res.partialProgress === 'object')
    ? (res.partialProgress as Record<string, unknown>)
    : undefined
  const rawDetail = job.error ||
    (typeof res?.message === 'string' ? res.message : '') ||
    (typeof res?.error === 'string' ? res.error : '') ||
    fallbackTitle
  return {
    phase: 'error',
    title: fallbackTitle,
    detail: stripRedundantHint(rawDetail, hint),
    step,
    stepLabel,
    ociCode,
    hint,
    workRequestIds: collectWorkRequestIds(
      res?.vcnWorkRequestId,
      res?.subnetWorkRequestId,
      partial?.vcnWorkRequestId,
      partial?.subnetWorkRequestId
    ),
    completedSteps: toStringArray(partial?.completedSteps),
    warnings: toStringArray(partial?.warnings)
  }
}

const OCID_IN_TEXT_RE = /\bocid1\.[a-z0-9_.-]+/gi
const IPV6_IN_TEXT_RE = /(?<![0-9a-fA-F:])((?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?|(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4})(\/\d{1,3})?(?![0-9a-fA-F:])/g
const IPV4_IN_TEXT_RE = /\b(?!(?:0\.0\.0\.0)(?:\/0)?\b)(\d{1,3}(?:\.\d{1,3}){3})(\/\d{1,2})?\b/g

function maskSensitiveText(text: string): string {
  if (!state.privacyMode || !text) return text
  return text
    .replace(OCID_IN_TEXT_RE, (m) => mask(m, 'ocid'))
    .replace(IPV6_IN_TEXT_RE, (_m, addr: string, cidr?: string) => `${mask(addr, 'ip')}${cidr ?? ''}`)
    .replace(IPV4_IN_TEXT_RE, (_m, addr: string, cidr?: string) => `${mask(addr, 'ip')}${cidr ?? ''}`)
}

function maskWorkRequestId(wr: string): string {
  if (!state.privacyMode || !wr) return wr
  return mask(wr, 'ocid')
}

async function copyIpv6Command(cmd: string) {
  const ok = await copy(cmd)
  toast(ok
    ? { tone: 'success', title: t.common.copied, body: cmd }
    : { tone: 'warning', title: isEn.value ? 'Copy failed — please copy manually' : '复制失败，请手动复制命令' }
  )
}

async function copyOciCode(code: string) {
  const ok = await copy(code)
  toast(ok
    ? { tone: 'success', title: t.common.copied, body: code }
    : { tone: 'warning', title: isEn.value ? 'Copy failed' : '复制失败' }
  )
}

const shortDate = (d: Date) =>
  `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

function ipv6Items(v: D.VnicInfoDTO): KvItem[] {
  const ipv6 = v.ipv6
  if (!ipv6?.length) {
    if (v.ipv6Degraded) {
      return [{
        k: 'IPv6',
        v: isEn.value ? 'Live lookup degraded (status unconfirmed)' : '实时读取受限（状态待重试确认）',
        tone: 'var(--warning)'
      }]
    }
    return [{ k: 'IPv6', v: t.instDrawer.notEnabled, tone: 'var(--muted-foreground)' }]
  }
  const created = new Map((v.ipv6Info ?? []).map(e => [e.address, e.timeCreated]))
  return ipv6.map((ip, n) => {
    const at = created.get(ip)
    const date = at ? new Date(at) : null
    const base = ipv6.length > 1 ? `IPv6 #${n + 1}` : 'IPv6'
    return {
      k: date ? `${base} · ${shortDate(date)}` : base,
      title: date ? t.instDrawer.createdAt(fmtDateTime(date)) : undefined,
      v: ip,
      mono: true,
      copyable: true,
      secret: 'ip' as const,
      action: {
        label: removingIpv6.value === ip ? t.instDrawer.removing : t.instDrawer.remove,
        tone: 'warning' as const,
        disabled: props.ctx.locked.value || !!removingIpv6.value,
        onClick: () => removeIpv6(ip, v.isPrimary, v.vnicId)
      }
    }
  })
}

function vnicItems(v: D.VnicInfoDTO): KvItem[] {
  return [
    ...ipv6Items(v),
    { k: 'VCN', v: v.vcnName || '—', mono: true },
    { k: t.instDrawer.subnet, v: v.subnetName || '—', mono: true },
    { k: 'MAC', v: v.macAddress || '—', mono: true }
  ]
}

function removeIpv6(address: string, primary: boolean, vnicId: string) {
  const i = props.ctx.inst.value
  if (!i || removingIpv6.value) return
  const shown = state.privacyMode ? mask(address, 'ip') : address
  ask({
    level: 2,
    title: t.instDrawer.removeV6Title(i.name),
    body: t.instDrawer.removeV6Body(shown),
    okLabel: t.instDrawer.removeV6,
    onConfirm: async () => {
      if (removingIpv6.value) return
      removingIpv6.value = address
      lastDetailRefreshAt = 0
      ipv6Feedback[vnicId] = {
        phase: 'running',
        title: isEn.value ? 'Removing IPv6 address…' : '正在释放该 IPv6 地址…'
      }
      try {
        const { job } = await instancesApi.removeIpv6(i.id, address)
        const id = i.id
        const accountId = i.accountId
        const hint = ipv6LeaseHint(i.osFamily, false, primary)
        trackJob(job, {
          onSuccess: done => {
            applyOptimisticIpv6Remove(id, vnicId, primary, address)
            markWorkspaceDirty(accountId)
            const sameModal = isMounted && props.ctx.getId() === id
            if (sameModal) {
              ipv6Feedback[vnicId] = {
                phase: 'success',
                title: done.summary || t.instDrawer.v6Removed,
                detail: hint.note,
                command: hint.command
              }
              void scheduleDetailRefresh()
            }
            toast(
              sameModal
                ? {
                    tone: 'success',
                    title: maskSensitiveText(done.summary || t.instDrawer.v6Removed)
                  }
                : {
                    tone: 'success',
                    title: maskSensitiveText(done.summary || t.instDrawer.v6Removed),
                    body: maskSensitiveText(hint.note),
                    command: hint.command
                  },
              sameModal ? 6000 : (hint.command ? 0 : 10000)
            )
          },
          onError: failed => {
            const errState = extractIpv6JobErrorState(failed, t.instDrawer.removeV6Failed)
            const inlineVisible = isMounted && props.ctx.getId() === id
            if (inlineVisible) {
              ipv6Feedback[vnicId] = errState
            }
            toast({
              tone: 'danger',
              title: t.instDrawer.removeV6Failed,
              body: ipv6ErrorToastSummary(errState, inlineVisible)
            }, 9000)
            return true
          }
        })
      } catch (err) {
        const errState = extractIpv6ErrorState(err, t.instDrawer.removeV6Failed)
        const inlineVisible = isMounted && props.ctx.getId() === i.id
        if (inlineVisible) {
          ipv6Feedback[vnicId] = errState
        }
        toast({
          tone: 'danger',
          title: t.instDrawer.removeV6Failed,
          body: ipv6ErrorToastSummary(errState, inlineVisible)
        }, 9000)
      } finally {
        removingIpv6.value = ''
      }
    }
  })
}

function addIpv6(v: D.VnicInfoDTO) {
  const i = props.ctx.inst.value
  if (!i || addingIpv6Vnic.value) return
  const first = !v.ipv6?.length
  const where = v.isPrimary ? t.instDrawer.primaryVnic : t.instDrawer.secondaryVnic(v.displayName || '')
  ask({
    level: 2,
    undoable: false,
    title: t.instDrawer.addV6Title(i.name, where),
    body: first ? t.instDrawer.addV6First : t.instDrawer.addV6More(v.ipv6?.length ?? 0),
    okLabel: t.instDrawer.addV6,
    onConfirm: async () => {
      if (addingIpv6Vnic.value) return
      addingIpv6Vnic.value = v.vnicId
      lastDetailRefreshAt = 0
      startIpv6StageProgress(v.vnicId)
      try {
        const { job } = await instancesApi.addIpv6(i.id, v.vnicId)
        const id = i.id
        const accountId = i.accountId
        const name = i.name
        const hint = ipv6LeaseHint(i.osFamily, true, v.isPrimary)
        trackJob(job, {
          onSuccess: done => {
            clearStageTimers(v.vnicId)
            const result = done.result as D.EnableIpv6DTO | undefined
            if (result?.address) {
              applyOptimisticIpv6Add(id, v.vnicId, v.isPrimary, result.address)
            }
            markWorkspaceDirty(accountId)
            const shownAddr = result?.address && state.privacyMode ? mask(result.address, 'ip') : result?.address
            const rawOsHint = result?.osHint?.trim() || ''
            const warnings = toStringArray(result?.warnings)
            const filteredSteps = toStringArray(result?.steps)?.filter(s => s !== rawOsHint)
            const workRequestIds = collectWorkRequestIds(result?.vcnWorkRequestId, result?.subnetWorkRequestId)
            const sameModal = isMounted && props.ctx.getId() === id
            if (sameModal) {
              ipv6Feedback[v.vnicId] = {
                phase: 'success',
                title: t.instDrawer.v6Assigned(name),
                address: result?.address,
                osHint: rawOsHint || undefined,
                workRequestIds,
                steps: filteredSteps,
                warnings,
                detail: hint.note,
                command: hint.command
              }
              void scheduleDetailRefresh()
            }
            const warnPrefix = isEn.value ? 'Note: ' : '注意：'
            if (sameModal) {
              // 弹窗内已渲染完整绿色 .ipv6-banner（含步骤与 dhclient -6 命令复制框），
              // Toast 保持单行紧凑，避免 1280×800 下右下角短暂遮挡弹窗边缘。
              const compactBody = [
                shownAddr,
                warnings?.length
                  ? (isEn.value
                    ? `${warnings.length} notice(s) in panel`
                    : `${warnings.length} 条提示见弹窗`)
                  : undefined
              ].filter(Boolean).join(' · ')
              toast({
                tone: warnings?.length ? 'warning' : 'success',
                title: t.instDrawer.v6Assigned(name),
                body: compactBody || undefined
              }, 6000)
            } else {
              const toastParts = [
                shownAddr,
                maskSensitiveText(rawOsHint || hint.note),
                ...(filteredSteps?.map(s => maskSensitiveText(s)) ?? []),
                ...(warnings?.map(w => `${warnPrefix}${maskSensitiveText(w)}`) ?? [])
              ].filter(Boolean)
              toast({
                tone: warnings?.length ? 'warning' : 'success',
                title: t.instDrawer.v6Assigned(name),
                body: toastParts.join('\n'),
                command: hint.command
              }, 0)
            }
          },
          onError: failed => {
            clearStageTimers(v.vnicId)
            const errState = extractIpv6JobErrorState(failed, t.instDrawer.addV6Failed)
            const inlineVisible = isMounted && props.ctx.getId() === id
            if (inlineVisible) {
              ipv6Feedback[v.vnicId] = errState
            }
            toast({
              tone: 'danger',
              title: t.instDrawer.addV6Failed,
              body: ipv6ErrorToastSummary(errState, inlineVisible)
            }, 9000)
            return true
          }
        })
      } catch (err) {
        clearStageTimers(v.vnicId)
        const errState = extractIpv6ErrorState(err, t.instDrawer.addV6Failed)
        const inlineVisible = isMounted && props.ctx.getId() === i.id
        if (inlineVisible) {
          ipv6Feedback[v.vnicId] = errState
        }
        toast({
          tone: 'danger',
          title: t.instDrawer.addV6Failed,
          body: ipv6ErrorToastSummary(errState, inlineVisible)
        }, 9000)
      } finally {
        clearStageTimers(v.vnicId)
        addingIpv6Vnic.value = ''
      }
    }
  })
}

function changeIp(v: D.VnicInfoDTO) {
  const i = props.ctx.inst.value
  if (!i || v.publicIpUnknown) return
  const assign = !v.publicIp
  const reserved = !assign && v.publicIpType === 'RESERVED'
  const where = v.isPrimary ? t.instDrawer.primaryVnic : t.instDrawer.secondaryVnic(v.displayName || '')
  const ip = v.publicIp && state.privacyMode ? mask(v.publicIp, 'ip') : v.publicIp
  const run = async () => {
    changingIpKey.value = v.vnicId
    lastDetailRefreshAt = 0
    try {
      const { job } = await instancesApi.changeIp(i.id, {
        vnicId: v.isPrimary ? undefined : v.vnicId,
        allowReserved: reserved,
        confirm: reserved ? v.publicIp : 'true',
        expectPublicIpId: v.publicIpId ?? '',
        expectPublicIp: v.publicIp || ''
      })
      const id = i.id
      trackJob(job, { onSuccess: () => { if (isMounted && props.ctx.getId() === id) void scheduleDetailRefresh() } })
    } catch (err) {
      toastError(assign ? t.instDrawer.assignIpFailed : t.instDrawer.changeIpFailed, err)
    } finally {
      changingIpKey.value = ''
    }
  }
  if (reserved) {
    ask({
      level: 3,
      title: t.instDrawer.changeIpTitle(i.name, where),
      body: t.instDrawer.changeReservedIpBody(ip),
      noun: v.publicIp,
      nounLabel: t.instDrawer.reservedIpAddressLabel,
      losses: [t.instDrawer.reservedIpLoss(ip)],
      okLabel: t.instDrawer.changeIp,
      onConfirm: run
    })
    return
  }
  ask({
    level: 2,
    title: assign ? t.instDrawer.assignIpTitle(i.name, where) : t.instDrawer.changeIpTitle(i.name, where),
    body: assign ? t.instDrawer.assignIpBody : t.instDrawer.changeIpBody(ip),
    okLabel: assign ? t.instDrawer.assignIp : t.instDrawer.changeIp,
    onConfirm: run
  })
}

function changeSecondaryIp(v: D.VnicInfoDTO, sip: D.SecondaryIPInfoDTO) {
  const i = props.ctx.inst.value
  if (!i || sip.publicIpUnknown) return
  const assign = !sip.publicIp
  const privShown = state.privacyMode ? mask(sip.privateIp, 'ip') : sip.privateIp
  const pubShown = sip.publicIp && state.privacyMode ? mask(sip.publicIp, 'ip') : (sip.publicIp || '')
  const where = t.instDrawer.secondaryPrivateIp(privShown)
  const run = async () => {
    changingIpKey.value = sip.privateIpId
    lastDetailRefreshAt = 0
    try {
      const { job } = await instancesApi.changeIp(i.id, {
        vnicId: v.isPrimary ? undefined : v.vnicId,
        privateIpId: sip.privateIpId,
        allowReserved: !assign,
        confirm: assign ? 'true' : (sip.publicIp || ''),
        expectPublicIpId: sip.publicIpId ?? '',
        expectPublicIp: sip.publicIp || ''
      })
      const id = i.id
      trackJob(job, { onSuccess: () => { if (isMounted && props.ctx.getId() === id) void scheduleDetailRefresh() } })
    } catch (err) {
      toastError(assign ? t.instDrawer.assignIpFailed : t.instDrawer.changeIpFailed, err)
    } finally {
      changingIpKey.value = ''
    }
  }
  if (!assign && sip.publicIp) {
    ask({
      level: 3,
      title: t.instDrawer.changeIpTitle(i.name, where),
      body: t.instDrawer.changeReservedIpBody(pubShown),
      noun: sip.publicIp,
      nounLabel: t.instDrawer.reservedIpAddressLabel,
      losses: [t.instDrawer.reservedIpLoss(pubShown)],
      okLabel: t.instDrawer.changeIp,
      onConfirm: run
    })
    return
  }
  ask({
    level: 2,
    title: t.instDrawer.assignIpTitle(i.name, where),
    body: t.instDrawer.assignReservedIpBody(privShown),
    okLabel: t.instDrawer.assignReservedIp,
    onConfirm: run
  })
}

const ipButtonTitle = (v: D.VnicInfoDTO) =>
  v.publicIpType === 'RESERVED' ? t.instDrawer.changeReservedIpHint
    : v.publicIp ? t.instDrawer.changeIpHint : t.instDrawer.assignIpHint

const secondaryIpButtonTitle = (sip: D.SecondaryIPInfoDTO) =>
  sip.publicIp ? t.instDrawer.changeReservedIpHint : t.instDrawer.assignReservedIpHint

interface BindSlotTarget {
  key: string
  vnicId: string
  isPrimaryVnic: boolean
  privateIpId?: string
  where: string
  currentIp: string
  currentPublicIpId: string
  currentType: string
}

const bindTarget = ref<BindSlotTarget | null>(null)
const freeReservedIps = ref<D.PublicIpDTO[]>([])
const freeReservedLoading = ref(false)
const selectedReservedId = ref('')
const quickCreatingReserved = ref(false)
const bindingReserved = ref(false)
const switchingEphemeralKey = ref('')
const unassigningKey = ref('')
const addingPrivateVnicId = ref('')
const creatingPrivateIp = ref(false)
const deletingPrivateIpKey = ref('')
const privateIpForm = reactive({ displayName: '', ipAddress: '' })

const ipBusy = computed(() =>
  !!changingIpKey.value || !!switchingEphemeralKey.value || !!unassigningKey.value ||
  bindingReserved.value || creatingPrivateIp.value || !!deletingPrivateIpKey.value || props.ctx.locked.value
)

const freeReservedGroups = computed(() => [{
  label: '',
  options: freeReservedIps.value.map(ip => ({
    value: ip.id,
    label: ip.displayName ? `${props.ctx.shownIp(ip.ipAddress)} · ${ip.displayName}` : props.ctx.shownIp(ip.ipAddress)
  }))
}])

async function loadFreeReservedIps() {
  const i = props.ctx.inst.value
  if (!i) return
  freeReservedLoading.value = true
  try {
    const { publicIps } = await network.publicIps(i.accountId, i.region, 'RESERVED')
    freeReservedIps.value = publicIps.filter(ip =>
      !ip.privateIpId && !ip.assignedEntityId && (!ip.lifecycleState || ip.lifecycleState === 'AVAILABLE')
    )
    if (!freeReservedIps.value.some(ip => ip.id === selectedReservedId.value)) {
      selectedReservedId.value = freeReservedIps.value[0]?.id ?? ''
    }
  } catch (err) {
    toastError(t.instDrawer.bindReservedFailed, err)
  } finally {
    freeReservedLoading.value = false
  }
}

function openBindReserved(v: D.VnicInfoDTO, sip?: D.SecondaryIPInfoDTO) {
  if (sip ? sip.publicIpUnknown : v.publicIpUnknown) return
  const key = sip ? sip.privateIpId : v.vnicId
  if (bindTarget.value?.key === key) {
    bindTarget.value = null
    return
  }
  const privRaw = sip ? sip.privateIp : v.privateIp
  const privShown = privRaw && state.privacyMode ? mask(privRaw, 'ip') : privRaw
  const where = sip
    ? t.instDrawer.secondaryPrivateIp(privShown)
    : (v.isPrimary ? t.instDrawer.primaryVnic : t.instDrawer.secondaryVnic(v.displayName || ''))
  const currentIp = sip ? (sip.publicIp || '') : (v.publicIp || '')
  const currentPublicIpId = sip ? (sip.publicIpId || '') : (v.publicIpId || '')
  const currentType = sip
    ? (sip.publicIpType || (currentIp ? 'RESERVED' : ''))
    : (v.publicIpType || (currentIp ? 'EPHEMERAL' : ''))
  bindTarget.value = {
    key,
    vnicId: v.vnicId,
    isPrimaryVnic: v.isPrimary,
    privateIpId: sip?.privateIpId,
    where,
    currentIp,
    currentPublicIpId,
    currentType
  }
  selectedReservedId.value = ''
  void loadFreeReservedIps()
}

async function quickCreateReserved() {
  const i = props.ctx.inst.value
  if (!i) return
  quickCreatingReserved.value = true
  try {
    const created = await network.createReservedIp(i.accountId, i.region)
    toast({ tone: 'success', title: t.instDrawer.reservedCreated(props.ctx.shownIp(created.ipAddress)) })
    freeReservedIps.value = [created, ...freeReservedIps.value]
    selectedReservedId.value = created.id
  } catch (err) {
    toastError(t.instDrawer.createReservedFailed, err)
  } finally {
    quickCreatingReserved.value = false
  }
}

function submitBindReserved() {
  const i = props.ctx.inst.value
  const target = bindTarget.value
  const chosen = freeReservedIps.value.find(ip => ip.id === selectedReservedId.value)
  if (!i || !target || !chosen) return
  const newIpShown = state.privacyMode ? mask(chosen.ipAddress, 'ip') : chosen.ipAddress
  const curIpShown = target.currentIp && state.privacyMode ? mask(target.currentIp, 'ip') : target.currentIp
  const body = !target.currentIp
    ? t.instDrawer.bindReservedConfirmEmpty(newIpShown)
    : target.currentType === 'RESERVED'
      ? t.instDrawer.bindWillUnbindReserved(curIpShown)
      : t.instDrawer.bindWillReleaseEphemeral(curIpShown)

  ask({
    level: 2,
    title: t.instDrawer.bindReservedConfirmTitle(i.name, target.where, newIpShown),
    body,
    okLabel: t.instDrawer.confirmBind,
    onConfirm: async () => {
      bindingReserved.value = true
      lastDetailRefreshAt = 0
      try {
        const { job } = await instancesApi.bindReservedIp(i.id, {
          reservedIpId: chosen.id,
          vnicId: target.isPrimaryVnic ? undefined : target.vnicId,
          privateIpId: target.privateIpId,
          expectPublicIpId: target.currentPublicIpId,
          expectPublicIp: target.currentIp
        })
        if (bindTarget.value === target && selectedReservedId.value === chosen.id) bindTarget.value = null
        const id = i.id
        trackJob(job, {
          onSuccess: finished => {
            const res = finished.result as D.BindReservedIpDTO | undefined
            toast({ tone: 'success', title: t.instDrawer.bindReservedDone(props.ctx.shownIp(res?.newIp || chosen.ipAddress)) })
            if (isMounted && props.ctx.getId() === id) void scheduleDetailRefresh()
          }
        })
      } catch (err) {
        toastError(t.instDrawer.bindReservedFailed, err)
      } finally {
        bindingReserved.value = false
      }
    }
  })
}

function unassignPublicIp(v: D.VnicInfoDTO, sip?: D.SecondaryIPInfoDTO) {
  const i = props.ctx.inst.value
  if (!i || (sip ? sip.publicIpUnknown : v.publicIpUnknown)) return
  const currentIp = sip ? (sip.publicIp || '') : (v.publicIp || '')
  if (!currentIp) return
  const currentPublicIpId = sip ? (sip.publicIpId || '') : (v.publicIpId || '')
  const reserved = sip ? (sip.publicIpType !== 'EPHEMERAL') : (v.publicIpType === 'RESERVED')
  const key = sip ? sip.privateIpId : v.vnicId
  const privRaw = sip ? sip.privateIp : v.privateIp
  const privShown = privRaw && state.privacyMode ? mask(privRaw, 'ip') : privRaw
  const where = sip
    ? t.instDrawer.secondaryPrivateIp(privShown)
    : (v.isPrimary ? t.instDrawer.primaryVnic : t.instDrawer.secondaryVnic(v.displayName || ''))
  const ipShown = state.privacyMode ? mask(currentIp, 'ip') : currentIp

  ask({
    level: 2,
    title: reserved ? t.instDrawer.unbindTitle(i.name, where) : t.instDrawer.unassignTitle(i.name, where),
    body: reserved ? t.instDrawer.unbindReservedBody(ipShown) : t.instDrawer.unassignEphemeralBody(ipShown),
    okLabel: reserved ? t.instDrawer.unbindIp : t.instDrawer.unassignIp,
    onConfirm: async () => {
      unassigningKey.value = key
      try {
        const res = await instancesApi.unassignIp(i.id, {
          vnicId: v.isPrimary ? undefined : v.vnicId,
          privateIpId: sip?.privateIpId,
          expectPublicIpId: currentPublicIpId || undefined,
          expectPublicIp: currentIp
        })
        toast({
          tone: 'success',
          title: res.lifetime === 'RESERVED'
            ? t.instDrawer.unbindDone(props.ctx.shownIp(res.oldIp))
            : t.instDrawer.unassignDone(props.ctx.shownIp(res.oldIp))
        })
        if (bindTarget.value?.key === key) bindTarget.value = null
        await Promise.all([props.ctx.loadDetail(), refreshInstances()])
      } catch (err) {
        toastError(t.instDrawer.unassignFailed, err)
      } finally {
        unassigningKey.value = ''
      }
    }
  })
}

function toggleAddPrivateIp(v: D.VnicInfoDTO) {
  if (addingPrivateVnicId.value === v.vnicId) {
    addingPrivateVnicId.value = ''
    return
  }
  addingPrivateVnicId.value = v.vnicId
  privateIpForm.displayName = ''
  privateIpForm.ipAddress = ''
}

async function submitCreatePrivateIp(v: D.VnicInfoDTO) {
  const i = props.ctx.inst.value
  if (!i) return
  creatingPrivateIp.value = true
  try {
    const res = await instancesApi.createPrivateIp(i.id, v.vnicId, {
      displayName: privateIpForm.displayName.trim() || undefined,
      ipAddress: privateIpForm.ipAddress.trim() || undefined
    })
    toast({ tone: 'success', title: t.instDrawer.createSecondaryIpDone(props.ctx.shownIp(res.privateIp)) })
    addingPrivateVnicId.value = ''
    await Promise.all([props.ctx.loadDetail(), refreshInstances()])
  } catch (err) {
    toastError(t.instDrawer.createSecondaryIpFailed, err)
  } finally {
    creatingPrivateIp.value = false
  }
}

function deleteSecondaryPrivateIp(v: D.VnicInfoDTO, sip: D.SecondaryIPInfoDTO) {
  const i = props.ctx.inst.value
  if (!i) return
  const privShown = props.ctx.shownIp(sip.privateIp)
  const pubShown = sip.publicIp ? props.ctx.shownIp(sip.publicIp) : ''
  ask({
    level: 2,
    title: t.instDrawer.deleteSecondaryIpTitle(i.name, privShown),
    body: pubShown
      ? t.instDrawer.deleteSecondaryIpBoundBody(privShown, pubShown)
      : t.instDrawer.deleteSecondaryIpBody(privShown),
    okLabel: t.instDrawer.deleteSecondaryIp,
    onConfirm: async () => {
      deletingPrivateIpKey.value = sip.privateIpId
      try {
        const res = await instancesApi.deletePrivateIp(i.id, v.vnicId, sip.privateIpId)
        toast({
          tone: 'success',
          title: res.unboundPublicIp
            ? t.instDrawer.deleteSecondaryIpBoundDone(props.ctx.shownIp(res.privateIp), props.ctx.shownIp(res.unboundPublicIp))
            : t.instDrawer.deleteSecondaryIpDone(props.ctx.shownIp(res.privateIp))
        })
        if (bindTarget.value?.key === sip.privateIpId) bindTarget.value = null
        await Promise.all([props.ctx.loadDetail(), refreshInstances()])
      } catch (err) {
        toastError(t.instDrawer.deleteSecondaryIpFailed, err)
      } finally {
        deletingPrivateIpKey.value = ''
      }
    }
  })
}

function switchToEphemeral(v: D.VnicInfoDTO) {
  const i = props.ctx.inst.value
  if (!i || v.publicIpUnknown || !v.publicIp || v.publicIpType !== 'RESERVED') return
  const where = v.isPrimary ? t.instDrawer.primaryVnic : t.instDrawer.secondaryVnic(v.displayName || '')
  const ipShown = state.privacyMode ? mask(v.publicIp, 'ip') : v.publicIp

  ask({
    level: 2,
    title: t.instDrawer.switchEphemeralTitle(i.name, where),
    body: t.instDrawer.switchEphemeralBody(ipShown),
    okLabel: t.instDrawer.switchEphemeralIp,
    onConfirm: async () => {
      switchingEphemeralKey.value = v.vnicId
      lastDetailRefreshAt = 0
      try {
        const { job } = await instancesApi.switchEphemeralIp(i.id, {
          vnicId: v.isPrimary ? undefined : v.vnicId,
          expectPublicIpId: v.publicIpId || undefined,
          expectPublicIp: v.publicIp
        })
        if (bindTarget.value?.key === v.vnicId) bindTarget.value = null
        const id = i.id
        trackJob(job, {
          onSuccess: finished => {
            const res = finished.result as D.SwitchEphemeralIpDTO | undefined
            toast({ tone: 'success', title: t.instDrawer.switchEphemeralDone(props.ctx.shownIp(res?.newIp || '')) })
            if (isMounted && props.ctx.getId() === id) void scheduleDetailRefresh()
          }
        })
      } catch (err) {
        toastError(t.instDrawer.switchEphemeralFailed, err)
      } finally {
        switchingEphemeralKey.value = ''
      }
    }
  })
}

const vnicCount = computed(() => props.ctx.detail.value?.vnics?.length ?? 0)
const maxVnics = computed(() => props.ctx.detail.value?.maxVnics ?? 0)
const vnicFull = computed(() => maxVnics.value > 0 && vnicCount.value >= maxVnics.value)

const addingVnic = ref(false)
const attachingVnic = ref(false)
const vnicSubnets = ref<D.SubnetDTO[]>([])
const vnicSubnetsLoading = ref(false)
const vnicForm = reactive({ subnetId: '', name: '', publicIp: true, ipv6: false })

const vnicSubnet = computed(() => vnicSubnets.value.find(s => s.id === vnicForm.subnetId))
const vnicSubnetGroups = computed(() => [{
  label: '',
  options: vnicSubnets.value.map(sn => ({
    value: sn.id,
    label: `${sn.displayName} · ${sn.cidrBlock}${sn.prohibitPublicIpOnVnic ? t.instDrawer.noPublicIpTag : ''}`
  }))
}])
watch(vnicSubnet, sn => { if (sn?.prohibitPublicIpOnVnic) vnicForm.publicIp = false })

// 切换实例时原子清空所有网络页临时表单、预留 IP 缓存与 IPv6 状态条，防止跨实例残留
watch(() => props.ctx.inst.value?.id, () => {
  bindTarget.value = null
  freeReservedIps.value = []
  selectedReservedId.value = ''
  addingPrivateVnicId.value = ''
  privateIpForm.displayName = ''
  privateIpForm.ipAddress = ''
  addingVnic.value = false
  vnicSubnets.value = []
  addingIpv6Vnic.value = ''
  removingIpv6.value = ''
  clearStageTimers()
  detailRefreshInFlight = null
  lastDetailRefreshAt = 0
  for (const k of Object.keys(ipv6Feedback)) delete ipv6Feedback[k]
})

async function openAddVnic() {
  const i = props.ctx.inst.value
  if (!i) return
  addingVnic.value = true
  Object.assign(vnicForm, { subnetId: props.ctx.primaryVnic.value?.subnetId ?? '', name: '', publicIp: true, ipv6: false })
  vnicSubnetsLoading.value = true
  try {
    const { subnets } = await network.subnets(i.accountId, i.region)
    const ad = props.ctx.detail.value?.instance.availabilityDomain ?? ''
    vnicSubnets.value = subnets.filter(sn =>
      sn.lifecycleState === 'AVAILABLE' && (!sn.availabilityDomain || sn.availabilityDomain === ad)
    )
    if (!vnicSubnets.value.some(sn => sn.id === vnicForm.subnetId)) {
      vnicForm.subnetId = vnicSubnets.value[0]?.id ?? ''
    }
  } catch (err) {
    toastError(t.instDrawer.subnetsFailed, err)
  } finally {
    vnicSubnetsLoading.value = false
  }
}

async function submitVnic() {
  const i = props.ctx.inst.value
  if (!i || !vnicForm.subnetId) return
  attachingVnic.value = true
  try {
    const { job } = await instancesApi.attachVnic(i.id, {
      subnetId: vnicForm.subnetId,
      displayName: vnicForm.name.trim() || undefined,
      assignPublicIp: vnicForm.publicIp,
      assignIpv6: vnicForm.ipv6
    })
    addingVnic.value = false
    trackJob(job)
  } catch (err) {
    toastError(t.instDrawer.addVnicFailed, err)
  } finally {
    attachingVnic.value = false
  }
}

function detachVnic(v: D.VnicInfoDTO) {
  const i = props.ctx.inst.value
  if (!i) return
  const name = v.displayName || t.instDrawer.unnamedVnic
  const ip = v.publicIp && state.privacyMode ? mask(v.publicIp, 'ip') : v.publicIp
  ask({
    level: 2,
    title: t.instDrawer.detachVnicTitle(name),
    body: (ip ? t.instDrawer.detachVnicIp(ip) : '') + t.instDrawer.detachVnicBody,
    okLabel: t.instDrawer.detach,
    onConfirm: async () => {
      try {
        const { job } = await instancesApi.detachVnic(i.id, v.attachmentId)
        trackJob(job)
      } catch (err) {
        toastError(t.instDrawer.detachVnicFailed, err)
      }
    }
  })
}
</script>

<template>
  <div class="tab-stack">
    <Nlb500mCard :ctx="ctx" />
    <SkeletonRows v-if="ctx.detailLoading.value && !ctx.detail.value" :rows="4" />
    <template v-else>
      <div
        v-if="ctx.detailLoading.value && ctx.detail.value"
        class="detail-refresh-strip"
        role="status"
        aria-live="polite"
        data-detail-refreshing
      >
        <span class="btn-spin" aria-hidden="true" />
        <span>{{ isEn ? 'Refreshing VNIC status…' : '正在后台刷新网卡状态…' }}</span>
      </div>
      <SectionCard v-for="v in ctx.orderedVnics.value" :key="v.vnicId" class="vnic-card"
                   :title="v.isPrimary ? t.instDrawer.primaryCard(v.displayName || t.common.unnamed) : t.instDrawer.secondaryCard(v.displayName || t.common.unnamed)"
                   :note="`nic ${v.nicIndex}`">
        <template #action>
          <span class="card-actions">
            <button class="btn btn--sm" :disabled="ipBusy" @click="toggleAddPrivateIp(v)">
              {{ t.instDrawer.addSecondaryIp }}
            </button>
            <button class="btn btn--sm" data-add-ipv6-btn :disabled="!!addingIpv6Vnic || ctx.locked.value" @click="addIpv6(v)">
              <span v-if="addingIpv6Vnic === v.vnicId" class="btn-spin" aria-hidden="true" />
              <span>{{ addingIpv6Vnic === v.vnicId
                ? (isEn ? 'Checking & allocating…' : '分配 IPv6 中…')
                : v.ipv6?.length ? t.instDrawer.addV6 : (v.isPrimary ? t.instDrawer.enableV6 : t.instDrawer.addV6) }}</span>
            </button>
            <button v-if="!v.isPrimary" class="btn btn--sm" :disabled="ctx.locked.value" @click="detachVnic(v)">{{ t.instDrawer.detach }}</button>
          </span>
        </template>

        <div
          v-if="ipv6Feedback[v.vnicId]"
          class="ipv6-banner"
          :class="`is-${ipv6Feedback[v.vnicId]!.phase}`"
          :role="ipv6Feedback[v.vnicId]!.phase === 'error' ? 'alert' : 'status'"
          :data-ipv6-progress="ipv6Feedback[v.vnicId]!.phase === 'running' ? '' : undefined"
          :data-ipv6-success="ipv6Feedback[v.vnicId]!.phase === 'success' ? '' : undefined"
          :data-ipv6-error="ipv6Feedback[v.vnicId]!.phase === 'error' ? '' : undefined"
        >
          <span v-if="ipv6Feedback[v.vnicId]!.phase === 'running'" class="btn-spin ipv6-banner__spin" aria-hidden="true" />
          <Icon
            v-else-if="ipv6Feedback[v.vnicId]!.phase === 'success'"
            icon="tabler:circle-check"
            class="ipv6-banner__icon"
            aria-hidden="true"
          />
          <Icon
            v-else
            icon="tabler:alert-triangle"
            class="ipv6-banner__icon"
            aria-hidden="true"
          />
          <div class="ipv6-banner__body">
            <div class="ipv6-banner__head">
              <strong class="ipv6-banner__title">{{ maskSensitiveText(ipv6Feedback[v.vnicId]!.title) }}</strong>
              <span
                v-if="ipv6Feedback[v.vnicId]!.stepLabel || ipv6Feedback[v.vnicId]!.step"
                class="ipv6-banner__badge"
                :class="{ mono: !ipv6Feedback[v.vnicId]!.stepLabel }"
                :title="ipv6Feedback[v.vnicId]!.step"
                data-ipv6-step
              >
                {{ ipv6Feedback[v.vnicId]!.stepLabel || ipv6Feedback[v.vnicId]!.step }}
              </span>
              <button
                v-if="ipv6Feedback[v.vnicId]!.ociCode"
                type="button"
                class="ipv6-banner__code mono"
                data-ipv6-oci-code
                :title="t.common.copy"
                @click="copyOciCode(ipv6Feedback[v.vnicId]!.ociCode!)"
              >
                <span>{{ ipv6Feedback[v.vnicId]!.ociCode }}</span>
                <Icon icon="tabler:copy" width="12" height="12" aria-hidden="true" />
              </button>
            </div>
            <div v-if="ipv6Feedback[v.vnicId]!.phase === 'running'" class="ipv6-stage-wrap" data-ipv6-stage-bar>
              <div class="ipv6-stage-bar" aria-hidden="true"><span class="ipv6-stage-bar__fill" /></div>
              <ol class="ipv6-stage-steps">
                <li
                  v-for="(stage, idx) in ipv6RunningStages"
                  :key="stage"
                  class="ipv6-stage-step"
                  :class="{
                    'is-done': idx < (ipv6Feedback[v.vnicId]!.stageIndex ?? 0),
                    'is-active': idx === (ipv6Feedback[v.vnicId]!.stageIndex ?? 0)
                  }"
                >
                  <span class="ipv6-stage-step__dot" aria-hidden="true" />
                  <span>{{ stage }}</span>
                </li>
              </ol>
            </div>
            <div v-if="ipv6Feedback[v.vnicId]!.address" class="ipv6-banner__addr mono" data-ipv6-address>
              <MaskedText :value="ipv6Feedback[v.vnicId]!.address!" kind="ip" copyable />
            </div>
            <div v-if="ipv6Feedback[v.vnicId]!.workRequestIds?.length" class="ipv6-banner__wrs mono" data-ipv6-work-requests>
              <span v-for="wr in ipv6Feedback[v.vnicId]!.workRequestIds" :key="wr" class="ipv6-banner__badge mono">
                WR: {{ maskWorkRequestId(wr) }}
              </span>
            </div>
            <p v-if="ipv6Feedback[v.vnicId]!.osHint" class="ipv6-banner__oshint" data-ipv6-os-hint>
              {{ maskSensitiveText(ipv6Feedback[v.vnicId]!.osHint!) }}
            </p>
            <p v-if="ipv6Feedback[v.vnicId]!.detail" class="ipv6-banner__detail">
              {{ maskSensitiveText(ipv6Feedback[v.vnicId]!.detail!) }}
            </p>
            <p v-if="ipv6Feedback[v.vnicId]!.hint" class="ipv6-banner__hint" data-ipv6-hint>
              <strong>{{ isEn ? 'Suggestion: ' : '修复建议：' }}</strong>{{ maskSensitiveText(ipv6Feedback[v.vnicId]!.hint!) }}
            </p>
            <ul
              v-if="ipv6Feedback[v.vnicId]!.warnings?.length"
              class="ipv6-banner__warnings"
              data-ipv6-warnings
            >
              <li v-for="(w, wIdx) in ipv6Feedback[v.vnicId]!.warnings" :key="wIdx">
                <Icon icon="tabler:alert-circle" class="ipv6-banner__warn-icon" aria-hidden="true" />
                <span>{{ maskSensitiveText(w) }}</span>
              </li>
            </ul>
            <ul
              v-if="ipv6Feedback[v.vnicId]!.completedSteps?.length"
              class="ipv6-banner__steps"
              data-ipv6-partial-steps
            >
              <li class="ipv6-banner__steps-label">
                {{ isEn ? 'Completed before failure (preserved on cloud):' : '失败前已完成步骤（云端已保留，重试将自动跳过）：' }}
              </li>
              <li v-for="(s, sIdx) in ipv6Feedback[v.vnicId]!.completedSteps" :key="sIdx">· {{ maskSensitiveText(s) }}</li>
            </ul>
            <ul
              v-else-if="ipv6Feedback[v.vnicId]!.steps?.length"
              class="ipv6-banner__steps"
              data-ipv6-steps
            >
              <li v-for="(s, sIdx) in ipv6Feedback[v.vnicId]!.steps" :key="sIdx">· {{ maskSensitiveText(s) }}</li>
            </ul>
            <div v-if="ipv6Feedback[v.vnicId]!.command" class="ipv6-banner__cmd">
              <code class="mono">{{ ipv6Feedback[v.vnicId]!.command }}</code>
              <button
                type="button"
                class="btn btn--xs"
                @click="copyIpv6Command(ipv6Feedback[v.vnicId]!.command!)"
              >
                <Icon icon="tabler:copy" width="12" height="12" aria-hidden="true" />
                <span>{{ t.common.copy }}</span>
              </button>
            </div>
          </div>
          <button
            v-if="ipv6Feedback[v.vnicId]!.phase !== 'running'"
            type="button"
            class="icon-btn ipv6-banner__close"
            :aria-label="t.common.close"
            @click="clearIpv6Feedback(v.vnicId)"
          >
            <Icon icon="tabler:x" width="14" height="14" aria-hidden="true" />
          </button>
        </div>

        <div
          v-if="v.ipv6Degraded"
          class="ipv6-degraded"
          role="status"
          data-ipv6-degraded
        >
          <Icon icon="tabler:alert-circle" class="ipv6-degraded__icon" aria-hidden="true" />
          <div class="ipv6-degraded__body">
            <strong class="ipv6-degraded__title">
              {{ v.ipv6?.length
                ? (isEn ? 'Live IPv6 list throttled — showing VNIC snapshot / cached address' : '实时读取 IPv6 列表受限，当前展示网卡快照与本地缓存')
                : (isEn ? 'Live IPv6 list throttled — unable to confirm IPv6 status' : '实时读取 IPv6 列表受限，暂无法确认是否已启用') }}
            </strong>
            <p v-if="v.ipv6FetchError" class="ipv6-degraded__err mono">{{ maskSensitiveText(v.ipv6FetchError) }}</p>
          </div>
          <button
            type="button"
            class="btn btn--xs shrink-0"
            data-ipv6-degraded-retry
            :disabled="ctx.detailLoading.value"
            @click="scheduleDetailRefresh({ force: true })"
          >
            <Icon icon="tabler:refresh" width="12" height="12" aria-hidden="true" />
            <span>{{ isEn ? 'Retry' : '重新读取' }}</span>
          </button>
        </div>

        <div v-if="addingPrivateVnicId === v.vnicId" class="priv-form">
          <div class="bind-box__head t-xs">{{ t.instDrawer.addSecondaryIpTitle }}</div>
          <div class="priv-form__grid">
            <div class="field">
              <label class="t-2xs muted">{{ t.instDrawer.secondaryIpName }}</label>
              <input v-model="privateIpForm.displayName" class="input mono" maxlength="255"
                     :placeholder="t.instDrawer.secondaryIpNamePlaceholder" />
            </div>
            <div class="field">
              <label class="t-2xs muted">{{ t.instDrawer.secondaryIpAddr }}</label>
              <input v-model="privateIpForm.ipAddress" class="input mono" maxlength="32"
                     :placeholder="t.instDrawer.secondaryIpAddrPlaceholder" />
            </div>
          </div>
          <p class="t-2xs muted priv-form__hint">{{ t.instDrawer.secondaryIpCreateHint }}</p>
          <div class="bind-box__acts">
            <button class="btn btn--sm btn--primary" :disabled="creatingPrivateIp" @click="submitCreatePrivateIp(v)">
              {{ creatingPrivateIp ? t.instDrawer.adding : t.instDrawer.add }}
            </button>
            <button class="btn btn--sm" :disabled="creatingPrivateIp" @click="addingPrivateVnicId = ''">{{ t.common.cancel }}</button>
          </div>
        </div>

        <div class="ip-group">
          <div class="ip-group__head t-xs">{{ t.instDrawer.primaryPrivateIpTitle }}</div>
          <div class="ip-slot ip-slot--primary">
            <div class="ip-slot__top">
              <div class="ip-slot__main">
                <div class="ip-slot__row">
                  <span class="ip-slot__k t-xs muted">{{ t.instDrawer.publicV4 }}</span>
                  <span class="ip-slot__v mono">
                    <span v-if="v.publicIpUnknown" class="warn-text" :title="t.instDrawer.publicIpUnknownHint">{{ t.instDrawer.publicIpUnknown }}</span>
                    <MaskedText v-else-if="v.publicIp" :value="v.publicIp" kind="ip" copyable />
                    <span v-else class="muted">{{ t.instDrawer.unassigned }}</span>
                    <span v-if="!v.publicIpUnknown && v.publicIp" class="ip-slot__tag t-2xs"
                          :class="v.publicIpType === 'RESERVED' ? 'ip-slot__tag--reserved' : 'ip-slot__tag--ephemeral'">
                      {{ v.publicIpType === 'RESERVED' ? t.instDrawer.reservedIp : t.instDrawer.ephemeralIp }}
                    </span>
                  </span>
                </div>
                <div class="ip-slot__row">
                  <span class="ip-slot__k t-xs muted">{{ t.instDrawer.privateV4 }}</span>
                  <span class="ip-slot__v mono">
                    <MaskedText v-if="v.privateIp" :value="v.privateIp" kind="ip" copyable />
                    <span v-else class="muted">—</span>
                  </span>
                </div>
              </div>
              <div class="ip-slot__acts">
                <button class="btn btn--sm" :class="{ 'btn--warning': v.publicIp }"
                        :disabled="ipBusy || !!v.publicIpUnknown"
                        :title="v.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : ipButtonTitle(v)" @click="changeIp(v)">
                  {{ changingIpKey === v.vnicId ? t.instDrawer.processing : v.publicIp ? t.instDrawer.changePublicIp : t.instDrawer.assignPublicIp }}
                </button>
                <button v-if="v.publicIpType !== 'RESERVED'" class="btn btn--sm"
                        :disabled="ipBusy || !!v.publicIpUnknown"
                        :title="v.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : t.instDrawer.bindReservedIpHint" @click="openBindReserved(v)">
                  {{ v.publicIp ? t.instDrawer.switchReservedIp : t.instDrawer.bindReservedIp }}
                </button>
                <button v-if="v.publicIp && v.publicIpType === 'RESERVED'" class="btn btn--sm"
                        :disabled="ipBusy || !!v.publicIpUnknown"
                        :title="v.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : t.instDrawer.switchEphemeralHint" @click="switchToEphemeral(v)">
                  {{ switchingEphemeralKey === v.vnicId ? t.instDrawer.processing : t.instDrawer.switchEphemeralIp }}
                </button>
                <button v-if="v.publicIp" class="btn btn--sm" :class="{ 'btn--warning': v.publicIpType !== 'RESERVED' }"
                        :disabled="ipBusy || !!v.publicIpUnknown"
                        :title="v.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : (v.publicIpType === 'RESERVED' ? t.instDrawer.unbindReservedHint : t.instDrawer.unassignEphemeralHint)"
                        @click="unassignPublicIp(v)">
                  {{ unassigningKey === v.vnicId ? t.instDrawer.processing : v.publicIpType === 'RESERVED' ? t.instDrawer.unbindIp : t.instDrawer.unassignIp }}
                </button>
              </div>
            </div>
            <div v-if="bindTarget && bindTarget.key === v.vnicId" class="bind-box">
              <div class="bind-box__head t-xs">{{ t.instDrawer.bindReservedPanelTitle(bindTarget.where) }}</div>
              <p v-if="bindTarget.currentIp" class="t-2xs warn-text">
                {{ bindTarget.currentType === 'RESERVED'
                  ? t.instDrawer.bindWillUnbindReserved(ctx.shownIp(bindTarget.currentIp))
                  : t.instDrawer.bindWillReleaseEphemeral(ctx.shownIp(bindTarget.currentIp)) }}
              </p>
              <div class="bind-box__row">
                <span v-if="freeReservedLoading" class="t-xs muted">{{ t.instDrawer.loadingReservedIps }}</span>
                <SelectMenu v-else-if="freeReservedIps.length > 0" v-model="selectedReservedId"
                            :groups="freeReservedGroups" :aria-label="t.instDrawer.pickReservedIp" />
                <span v-else class="t-xs muted">{{ t.instDrawer.noFreeReservedIps }}</span>
                <button class="btn btn--sm" :disabled="quickCreatingReserved" @click="quickCreateReserved">
                  {{ quickCreatingReserved ? t.instDrawer.creatingReserved : t.instDrawer.quickCreateReserved }}
                </button>
              </div>
              <div class="bind-box__acts">
                <button class="btn btn--sm btn--primary" :disabled="bindingReserved || !selectedReservedId" @click="submitBindReserved">
                  {{ t.instDrawer.confirmBind }}
                </button>
                <button class="btn btn--sm" @click="bindTarget = null">{{ t.common.cancel }}</button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="v.secondaryIps?.length" class="ip-group ip-group--secondary">
          <div class="ip-group__head t-xs muted">{{ t.instDrawer.secondaryIpsTitle(v.secondaryIps.length) }}</div>
          <div v-for="sip in v.secondaryIps" :key="sip.privateIpId" class="ip-slot">
            <div class="ip-slot__top">
              <div class="ip-slot__main">
                <div class="ip-slot__row">
                  <span class="ip-slot__k t-xs muted">{{ t.instDrawer.publicV4 }}</span>
                  <span class="ip-slot__v mono">
                    <span v-if="sip.publicIpUnknown" class="warn-text" :title="t.instDrawer.publicIpUnknownHint">{{ t.instDrawer.publicIpUnknown }}</span>
                    <MaskedText v-else-if="sip.publicIp" :value="sip.publicIp" kind="ip" copyable />
                    <span v-else class="muted">{{ t.instDrawer.unassigned }}</span>
                    <span v-if="!sip.publicIpUnknown && sip.publicIp" class="ip-slot__tag t-2xs"
                          :class="sip.publicIpType === 'RESERVED' ? 'ip-slot__tag--reserved' : 'ip-slot__tag--ephemeral'">
                      {{ sip.publicIpType === 'RESERVED' ? t.instDrawer.reservedIp : t.instDrawer.ephemeralIp }}
                    </span>
                  </span>
                </div>
                <div class="ip-slot__row">
                  <span class="ip-slot__k t-xs muted">{{ t.instDrawer.privateV4 }}</span>
                  <span class="ip-slot__v mono">
                    <MaskedText :value="sip.privateIp" kind="ip" copyable />
                    <span v-if="sip.displayName" class="ip-slot__name t-xs muted">{{ sip.displayName }}</span>
                  </span>
                </div>
              </div>
              <div class="ip-slot__acts">
                <button class="btn btn--sm" :class="{ 'btn--warning': sip.publicIp }"
                        :disabled="ipBusy || !!sip.publicIpUnknown"
                        :title="sip.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : secondaryIpButtonTitle(sip)"
                        @click="changeSecondaryIp(v, sip)">
                  {{ changingIpKey === sip.privateIpId ? t.instDrawer.processing : sip.publicIp ? t.instDrawer.changePublicIp : t.instDrawer.assignReservedIp }}
                </button>
                <button v-if="!sip.publicIp" class="btn btn--sm" :disabled="ipBusy || !!sip.publicIpUnknown"
                        :title="sip.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : t.instDrawer.bindReservedIpHint" @click="openBindReserved(v, sip)">
                  {{ t.instDrawer.bindReservedIp }}
                </button>
                <button v-if="sip.publicIp" class="btn btn--sm"
                        :disabled="ipBusy || !!sip.publicIpUnknown"
                        :title="sip.publicIpUnknown ? t.instDrawer.publicIpUnknownHint : t.instDrawer.unbindReservedHint"
                        @click="unassignPublicIp(v, sip)">
                  {{ unassigningKey === sip.privateIpId ? t.instDrawer.processing : t.instDrawer.unbindIp }}
                </button>
                <button class="btn btn--sm btn--warning" :disabled="ipBusy"
                        :title="t.instDrawer.deleteSecondaryIpHint"
                        @click="deleteSecondaryPrivateIp(v, sip)">
                  {{ deletingPrivateIpKey === sip.privateIpId ? t.instDrawer.processing : t.instDrawer.deleteSecondaryIp }}
                </button>
              </div>
            </div>
            <div v-if="bindTarget && bindTarget.key === sip.privateIpId" class="bind-box">
              <div class="bind-box__head t-xs">{{ t.instDrawer.bindReservedPanelTitle(bindTarget.where) }}</div>
              <p v-if="bindTarget.currentIp" class="t-2xs warn-text">
                {{ bindTarget.currentType === 'RESERVED'
                  ? t.instDrawer.bindWillUnbindReserved(ctx.shownIp(bindTarget.currentIp))
                  : t.instDrawer.bindWillReleaseEphemeral(ctx.shownIp(bindTarget.currentIp)) }}
              </p>
              <div class="bind-box__row">
                <span v-if="freeReservedLoading" class="t-xs muted">{{ t.instDrawer.loadingReservedIps }}</span>
                <SelectMenu v-else-if="freeReservedIps.length > 0" v-model="selectedReservedId"
                            :groups="freeReservedGroups" :aria-label="t.instDrawer.pickReservedIp" />
                <span v-else class="t-xs muted">{{ t.instDrawer.noFreeReservedIps }}</span>
                <button class="btn btn--sm" :disabled="quickCreatingReserved" @click="quickCreateReserved">
                  {{ quickCreatingReserved ? t.instDrawer.creatingReserved : t.instDrawer.quickCreateReserved }}
                </button>
              </div>
              <div class="bind-box__acts">
                <button class="btn btn--sm btn--primary" :disabled="bindingReserved || !selectedReservedId" @click="submitBindReserved">
                  {{ t.instDrawer.confirmBind }}
                </button>
                <button class="btn btn--sm" @click="bindTarget = null">{{ t.common.cancel }}</button>
              </div>
            </div>
          </div>
        </div>

        <div class="vnic-meta">
          <KeyValueList :items="vnicItems(v)" />
        </div>
      </SectionCard>

      <SectionCard :title="t.instDrawer.addVnicTitle"
                   :note="maxVnics ? t.instDrawer.vnicUsage(vnicCount, maxVnics) : ''">
        <template #action>
          <LockedControlGuard
            v-if="!addingVnic"
            :locked="ctx.locked.value || vnicFull"
            :block="false"
            :visible-reason="false"
            :reason="vnicFull ? t.instDrawer.vnicLimit : t.bootVol.checkTransition"
          >
            <button class="btn btn--sm" @click="openAddVnic()">{{ t.instDrawer.addVnic }}</button>
          </LockedControlGuard>
        </template>
        <div v-if="addingVnic" class="pad vnic-form">
          <div class="field">
            <label>{{ t.instDrawer.subnet }}</label>
            <SelectMenu v-model="vnicForm.subnetId" :groups="vnicSubnetGroups"
                        :placeholder="vnicSubnetsLoading ? t.common.loading : t.instDrawer.pickSubnet" :aria-label="t.instDrawer.vnicSubnet" />
          </div>
          <div class="field">
            <label for="vnicname">{{ t.instDrawer.vnicName }}</label>
            <input id="vnicname" v-model="vnicForm.name" class="input mono" maxlength="255"
                   :placeholder="t.instDrawer.vnicNamePlaceholder" />
          </div>
          <LockedControlGuard
            :locked="!!vnicSubnet?.prohibitPublicIpOnVnic"
            :reason="t.instDrawer.subnetNoPublic"
          >
            <SwitchRow
              :model-value="vnicSubnet?.prohibitPublicIpOnVnic ? false : vnicForm.publicIp"
              :title="t.createInst.assignV4"
              :sub="vnicSubnet?.prohibitPublicIpOnVnic ? t.instDrawer.subnetNoPublic : t.instDrawer.vnicV4Sub"
              @update:model-value="v => vnicForm.publicIp = v"
            />
          </LockedControlGuard>
          <SwitchRow v-model="vnicForm.ipv6" :title="t.instDrawer.assignV6"
                     :sub="t.instDrawer.assignV6Sub" />
          <div class="vnic-form__actions">
            <button class="btn btn--sm btn--primary"
                    :disabled="attachingVnic || !vnicForm.subnetId"
                    @click="submitVnic()">{{ attachingVnic ? t.instDrawer.adding : t.instDrawer.add }}</button>
            <button class="btn btn--sm" :disabled="attachingVnic" @click="addingVnic = false">{{ t.common.cancel }}</button>
          </div>
        </div>
        <CheckList :items="[
          { tone: 'info', text: t.instDrawer.vnicInfo1 },
          { tone: 'warn', text: t.instDrawer.vnicInfo2 },
          { tone: 'info', text: t.instDrawer.vnicInfo3 }
        ]" />
      </SectionCard>
    </template>
  </div>
</template>

<style scoped>
.tab-stack { display: flex; flex-direction: column; gap: 12px; }
.detail-refresh-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-inset);
  color: var(--muted-foreground);
  font-size: 12px;
}
.ipv6-stage-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
}
.ipv6-stage-bar {
  position: relative;
  height: 4px;
  border-radius: 9999px;
  background: var(--bg-inset);
  overflow: hidden;
}
.ipv6-stage-bar__fill {
  display: block;
  width: 42%;
  height: 100%;
  border-radius: inherit;
  background: var(--primary);
  animation: ipv6-indeterminate 1.4s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}
@keyframes ipv6-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}
@media (prefers-reduced-motion: reduce) {
  .ipv6-stage-bar__fill {
    width: 65%;
    animation: none;
  }
}
.ipv6-stage-steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 12px;
  color: var(--muted-foreground);
}
.ipv6-stage-step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.ipv6-stage-step__dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--border-control);
}
.ipv6-stage-step.is-active {
  color: var(--primary);
  font-weight: 600;
}
.ipv6-stage-step.is-active .ipv6-stage-step__dot {
  background: var(--primary);
}
.ipv6-stage-step.is-done {
  color: var(--success);
}
.ipv6-stage-step.is-done .ipv6-stage-step__dot {
  background: var(--success);
}
.ipv6-banner__wrs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}
.ipv6-degraded {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--warning-soft);
  color: var(--foreground);
  font-size: 12px;
  line-height: 1.5;
}
.ipv6-degraded__icon {
  width: 15px;
  height: 15px;
  flex: 0 0 auto;
  margin-top: 2px;
  color: var(--warning);
}
.ipv6-degraded__body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ipv6-degraded__title {
  font-size: 12px;
  font-weight: 600;
  color: var(--warning);
}
.ipv6-degraded__err {
  margin: 0;
  font-size: 12px;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.vnic-card :deep(.sec__head) { flex-wrap: wrap; row-gap: 8px; }
.card-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.ipv6-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12px;
  line-height: 1.55;
}
.ipv6-banner.is-running {
  background: color-mix(in srgb, var(--primary) 6%, var(--card));
  color: var(--foreground);
}
.ipv6-banner.is-success {
  background: var(--success-soft);
  color: var(--foreground);
}
.ipv6-banner.is-success .ipv6-banner__icon,
.ipv6-banner.is-success .ipv6-banner__title {
  color: var(--success);
}
.ipv6-banner.is-error {
  background: color-mix(in srgb, var(--destructive) 8%, var(--card));
  color: var(--foreground);
}
.ipv6-banner.is-error .ipv6-banner__icon,
.ipv6-banner.is-error .ipv6-banner__title {
  color: var(--destructive);
}
.ipv6-banner__icon,
.ipv6-banner__spin {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
  margin-top: 2px;
}
.ipv6-banner__body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ipv6-banner__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.ipv6-banner__title {
  font-size: 12px;
  font-weight: 600;
}
.ipv6-banner__badge {
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-inset);
  color: var(--muted-foreground);
  font-size: 12px;
}
.ipv6-banner__code {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  border: 1px solid color-mix(in srgb, var(--destructive) 35%, var(--border));
  background: var(--card);
  color: var(--destructive);
  font-size: 12px;
  cursor: pointer;
}
.ipv6-banner__addr {
  font-size: 12px;
  font-weight: 600;
}
.ipv6-banner__detail,
.ipv6-banner__oshint,
.ipv6-banner__hint {
  margin: 0;
  overflow-wrap: anywhere;
}
.ipv6-banner__oshint {
  color: var(--foreground);
}
.ipv6-banner__hint {
  color: var(--muted-foreground);
}
.ipv6-banner__warnings {
  list-style: none;
  margin: 2px 0 0;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  background: var(--warning-soft);
  color: var(--warning);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ipv6-banner__warnings li {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  overflow-wrap: anywhere;
}
.ipv6-banner__warn-icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  margin-top: 2px;
}
.ipv6-banner__steps {
  list-style: none;
  margin: 2px 0 0;
  padding: 0;
  color: var(--muted-foreground);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ipv6-banner__steps-label {
  font-weight: 500;
  color: var(--foreground);
}
.ipv6-banner__cmd {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--card);
}
.ipv6-banner__close {
  flex: 0 0 auto;
}
.ip-group { padding: 12px 16px; display: flex; flex-direction: column; gap: 8px; }
.ip-group--secondary { border-top: 1px solid var(--border-subtle); padding-top: 14px; }
.ip-group__head { font-weight: 600; color: var(--foreground); letter-spacing: 0.01em; }
.ip-group--secondary .ip-group__head { font-weight: 500; color: var(--muted-foreground); }
.ip-slot {
  display: flex; flex-direction: column;
  border-radius: var(--radius-md);
  background: var(--bg-inset); border: 1px solid var(--border-subtle);
  overflow: hidden;
}
.ip-slot--primary { border-left: 3px solid var(--primary); }
.ip-slot__top {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  flex-wrap: wrap; padding: 10px 12px;
}
.ip-slot__main { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 240px; }
.ip-slot__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; }
.ip-slot__k { width: 68px; flex: 0 0 auto; }
.ip-slot__v { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.ip-slot__tag {
  padding: 1px 6px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); color: var(--muted-foreground);
  font-family: var(--font-ui);
}
.ip-slot__tag--reserved {
  border-color: color-mix(in srgb, var(--info) 40%, transparent);
  background: var(--info-soft);
  color: var(--info);
}
.ip-slot__tag--ephemeral {
  border-color: var(--border-subtle);
  color: var(--text-tertiary);
}
.ip-slot__name { font-family: var(--font-ui); }
.ip-slot__acts { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.vnic-meta { border-top: 1px solid var(--border-subtle); }
.bind-box {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px; border-top: 1px solid var(--border-subtle);
  background: var(--card);
}
.bind-box__head { font-weight: 500; color: var(--foreground); }
.bind-box__row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.bind-box__row :deep(.sm__trigger) { min-width: 240px; }
.bind-box__acts { display: flex; align-items: center; gap: 8px; }
.warn-text { margin: 0; color: var(--warning); line-height: 17px; }
.priv-form {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 16px; border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-inset);
}
.priv-form__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.priv-form__hint { margin: 0; line-height: 17px; }
.pad { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.vnic-form { display: flex; flex-direction: column; gap: 12px; border-bottom: 1px solid var(--border-subtle); }
.vnic-form__actions { display: flex; gap: 8px; }

@media (max-width: 767px) {
  .ip-group { padding: 12px 14px; }
  .ip-slot__main { flex: 1 1 100%; }
  .ip-slot__acts { width: 100%; justify-content: flex-start; }
  .bind-box__row :deep(.sm__trigger) { min-width: 0; width: 100%; }
  .bind-box__acts { width: 100%; justify-content: flex-end; }
  .priv-form { padding: 12px 14px; }
  .pad { padding: 12px 14px; }
}
</style>
