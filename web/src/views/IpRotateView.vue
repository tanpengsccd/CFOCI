<script setup lang="ts">
import NotificationStatus from '@/components/cfsmx/NotificationStatus.vue'
import { Icon } from '@iconify/vue'
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  automation,
  cloudflare,
  errorText,
  type AutomationTaskDTO,
  type CloudflareStatusDTO,
  type CloudflareZoneDTO,
  type IpRotateSpecDTO
} from '@/api'
import { locale, t } from '@/i18n'
import { defaultInstanceTarget, getDefaultScopedRegion, scopeKey, resolveDefaultAccountScope } from '@/lib/accountScope'
import { useStore } from '@/store'
import { acctColor } from '@/lib/format'
import { useSecondTicker } from '@/lib/clock'
import { formatTagSummary, mergeTagTokens, parseTagTokens, validateCidrToken } from '@/lib/tagChips'
import { evaluateCloudflareGuards, validateIpRotateTaskForm } from '@/lib/wave2'
import {
  adaptContextOption,
  applySafeFormTemplate,
  clearFormTemplate,
  loadFormTemplate,
  saveFormTemplate
} from '@/lib/formTemplate'
import AccountChip from '@/components/AccountChip.vue'
import EmptyState from '@/components/EmptyState.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import MaskedText from '@/components/MaskedText.vue'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import FormTemplateBanner from '@/components/cfsmx/FormTemplateBanner.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import TagChipInput from '@/components/cfsmx/TagChipInput.vue'

const router = useRouter()
const { state, accountById, matchesGlobalFilters, openDrawer, ask, toast, toastError } = useStore()
const validAccounts = computed(() => state.accounts.filter(a => a.status === 'ok'))
const isEn = computed(() => locale.value === 'en')
const secNow = useSecondTicker()

const tasks = ref<AutomationTaskDTO[]>([])
const loading = ref(false)
const refreshing = ref(false)
const loadError = ref('')
const busyTaskId = ref('')

const cfStatus = ref<CloudflareStatusDTO | null>(null)
const cfZones = ref<CloudflareZoneDTO[]>([])
const cfGuard = computed(() => evaluateCloudflareGuards(cfStatus.value, locale.value))

const visibleTasks = computed(() =>
  tasks.value.filter(tk => matchesGlobalFilters(tk.accountId, tk.region))
)
const runningCount = computed(() => visibleTasks.value.filter(tk => tk.state === 'running').length)

const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'oci-account',
    label: isEn.value ? `OCI Accounts (${validAccounts.value.length})` : `OCI 账号已接入 (${validAccounts.value.length})`,
    ok: validAccounts.value.length > 0
  },
  ...cfGuard.value.chips
])

const goCfSettings = () => {
  void router.push({ path: '/settings', query: { section: 'cloudflare' } })
}

async function loadTasks(quiet = false, silent = false) {
  if (!quiet) loading.value = true
  loadError.value = ''
  try {
    const res = await automation.list({ kind: 'ip_rotate' }, silent ? { silent: true } : undefined)
    tasks.value = res.items ?? []
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

async function loadCloudflare() {
  try {
    cfStatus.value = await cloudflare.status()
    if (cfGuard.value.canReadZones) {
      const zr = await cloudflare.zones().catch(() => ({ items: [] }))
      cfZones.value = zr.items ?? []
    } else {
      cfZones.value = []
    }
  } catch {
    cfStatus.value = null
    cfZones.value = []
  }
}

async function refresh() {
  refreshing.value = true
  try {
    await Promise.all([loadTasks(true), loadCloudflare()])
  } finally {
    refreshing.value = false
  }
}

const hasActiveTasks = computed(() =>
  tasks.value.some(tk => tk.state === 'running')
)
let timer = 0

function syncPolling() {
  if (timer) {
    window.clearInterval(timer)
    timer = 0
  }
  if (!hasActiveTasks.value) return
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  timer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && hasActiveTasks.value) {
      void loadTasks(true, true)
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

watch(hasActiveTasks, () => syncPolling())

onMounted(() => {
  void Promise.all([loadTasks(), loadCloudflare()])
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  syncPolling()
})
onUnmounted(() => {
  if (timer) window.clearInterval(timer)
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
})

function specOf(task: AutomationTaskDTO): IpRotateSpecDTO {
  const s = (task.spec ?? {}) as Partial<IpRotateSpecDTO>
  return {
    ipVersion: s.ipVersion || 'ipv4',
    cidrList: Array.isArray(s.cidrList) ? s.cidrList : [],
    reservedIpId: s.reservedIpId,
    dnsRecord: s.dnsRecord,
    dnsZoneId: s.dnsZoneId,
    dnsProxied: s.dnsProxied,
    maxAttempts: s.maxAttempts
  }
}

const STATE_TONE: Record<string, string> = {
  running: 'var(--primary)',
  paused: 'var(--warning)',
  succeeded: 'var(--success)',
  failed: 'var(--destructive)'
}

function stateLabel(st: string): string {
  const zh: Record<string, string> = { running: '运行中', paused: '已暂停', succeeded: '已命中', failed: '已失败' }
  const en: Record<string, string> = { running: 'Running', paused: 'Paused', succeeded: 'Succeeded', failed: 'Failed' }
  return (isEn.value ? en : zh)[st] ?? st
}

function nextRunCountdown(nextRunAt: string | number | null | undefined, taskState: string): string {
  if (taskState !== 'running' || !nextRunAt) return '—'
  const ts = typeof nextRunAt === 'number'
    ? (nextRunAt < 1e12 ? nextRunAt * 1000 : nextRunAt)
    : new Date(nextRunAt).getTime()
  if (Number.isNaN(ts)) return '—'
  const diff = Math.round((ts - secNow.value) / 1000)
  if (diff <= 0) return isEn.value ? 'Due now' : '即将执行'
  if (diff < 60) return `${diff}s`
  const m = Math.floor(diff / 60)
  return m < 60 ? `${m}m ${diff % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

async function toggleState(task: AutomationTaskDTO) {
  busyTaskId.value = task.id
  const nextState = task.state === 'running' ? 'paused' : 'running'
  try {
    await automation.update(task.id, { state: nextState })
    toast({
      tone: 'success',
      title: nextState === 'paused'
        ? (isEn.value ? 'Task paused' : '换 IP 任务已暂停')
        : (isEn.value ? 'Task resumed' : '换 IP 任务已恢复运行')
    })
    await loadTasks(true)
  } catch (err) {
    toastError(isEn.value ? 'Failed to update task state' : '切换任务状态失败', err)
  } finally {
    busyTaskId.value = ''
  }
}

async function runNow(task: AutomationTaskDTO) {
  busyTaskId.value = task.id
  try {
    await automation.runNow(task.id)
    toast({
      tone: 'accent',
      title: isEn.value ? 'Triggered IP rotation check' : '已触发立即执行换 IP 检测',
      body: task.instanceName
    })
    await loadTasks(true)
  } catch (err) {
    toastError(isEn.value ? 'Failed to trigger task' : '触发立即执行失败', err)
  } finally {
    busyTaskId.value = ''
  }
}

function askDelete(task: AutomationTaskDTO) {
  ask({
    level: 2,
    title: isEn.value ? `Delete IP rotate task (${task.instanceName})` : `删除换 IP 任务（${task.instanceName}）`,
    body: isEn.value
      ? 'Removes this scheduled CIDR rotation task. Existing instance IPs and DNS records remain untouched.'
      : '删除后将停止该实例的定时按 CIDR 换 IP 与 DDNS 同步任务，不影响实例当前公网 IP。',
    target: `${accountById(task.accountId).code} · ${task.region} · ${task.instanceName}`,
    okLabel: isEn.value ? 'Delete task' : '删除任务',
    onConfirm: async () => {
      try {
        await automation.remove(task.id)
        tasks.value = tasks.value.filter(tk => tk.id !== task.id)
        toast({ tone: 'success', title: isEn.value ? 'Task deleted' : '任务已删除' })
      } catch (err) {
        toastError(isEn.value ? 'Failed to delete task' : '删除任务失败', err)
      }
    }
  })
}

/* ---------- 单层右侧 Sheet：新建 / 编辑换 IP 任务 ---------- */

const drawerOpen = ref(false)
const editingId = ref<string | null>(null)
const saving = ref(false)
const templateApplied = ref(false)
const ociCidrs = ref<string[]>([])
const ociCidrsLoading = ref(false)
const ociCidrsError = ref('')

const form = reactive({
  accountId: '',
  region: '',
  instanceId: '',
  instanceName: '',
  intervalSec: 120,
  ipVersion: 'ipv4' as 'ipv4' | 'ipv6' | 'reserved',
  cidrRaw: '',
  reservedIpId: '',
  enableDnsSync: false,
  dnsRecord: '',
  dnsZoneId: '',
  dnsProxied: false,
  maxAttempts: 0
})

const accountRadioOptions = computed(() =>
  validAccounts.value.map(a => ({ value: a.id, label: `${a.code} · ${a.alias}` }))
)

const accountGroups = computed(() => [{
  label: isEn.value ? 'OCI Accounts' : '选择 OCI 账号',
  options: validAccounts.value.map(a => ({
    value: a.id,
    label: `${a.code} · ${a.alias}`,
    dot: acctColor(a.colorIndex),
    keywords: `${a.code} ${a.alias} ${a.regions.join(' ')}`
  }))
}])

const selectedAccount = computed(() => validAccounts.value.find(a => a.id === form.accountId))

const regionOptions = computed(() => {
  const regions = new Set<string>(selectedAccount.value?.regions ?? [])
  for (const inst of state.instances) {
    if (inst.accountId === form.accountId) regions.add(inst.region)
  }
  return [...regions].sort().map(r => ({ value: r, label: r }))
})

const regionGroups = computed(() => [{
  label: isEn.value ? 'Subscribed Regions' : '选择区域',
  options: regionOptions.value
}])

const matchingInstances = computed(() =>
  state.instances.filter(i =>
    i.state !== 'TERMINATED' &&
    i.accountId === form.accountId &&
    (!form.region || i.region === form.region)
  )
)

const instanceGroups = computed(() => [{
  label: isEn.value ? 'Instances' : '选择目标实例',
  options: matchingInstances.value.map(i => ({
    value: i.id,
    label: `${i.name} · ${i.publicIp !== '—' ? i.publicIp : i.privateIp}`
  }))
}])

const zoneRadioOptions = computed(() => [
  { value: '', label: isEn.value ? 'Auto / Default' : '自动/默认' },
  ...cfZones.value.map(z => ({ value: z.id, label: z.name }))
])

const zoneGroups = computed(() => [{
  label: isEn.value ? 'Cloudflare Zones' : '目标域名 Zone',
  options: [
    { value: '', label: isEn.value ? 'Auto match / Default Zone' : '自动匹配或默认 Zone' },
    ...cfZones.value.map(z => ({ value: z.id, label: z.name }))
  ]
}])

const ipVersionOptions = computed(() => [
  { value: 'ipv4', label: 'IPv4' },
  { value: 'ipv6', label: 'IPv6' },
  { value: 'reserved', label: isEn.value ? 'Reserved' : '预留 IP' }
])

watch(() => form.accountId, (accId) => {
  if (!drawerOpen.value || editingId.value) return
  const acc = validAccounts.value.find(a => a.id === accId)
  if (acc && (!form.region || !acc.regions.includes(form.region))) {
    form.region = getDefaultScopedRegion(acc.regions, state)
  }
})

watch(() => scopeKey(validAccounts.value, state), () => {
  if (!drawerOpen.value || editingId.value) return
  const { accountId, region, instance } = defaultInstanceTarget(validAccounts.value, state.instances, state)
  Object.assign(form, { accountId, region, instanceId: instance?.id ?? '', instanceName: instance?.name ?? '' })
})

watch(() => [form.accountId, form.region], () => {
  ociCidrs.value = []
  ociCidrsError.value = ''
  if (!drawerOpen.value || editingId.value) return
  form.reservedIpId = ''
  if (!matchingInstances.value.some(i => i.id === form.instanceId)) {
    const first = matchingInstances.value[0]
    form.instanceId = first?.id ?? ''
    form.instanceName = first?.name ?? ''
  }
})

watch(() => form.ipVersion, (ver) => {
  if (ver !== 'reserved') form.reservedIpId = ''
})

watch(() => form.instanceId, (id) => {
  const inst = state.instances.find(i => i.id === id)
  form.instanceName = inst?.name ?? ''
})

const validation = computed(() =>
  validateIpRotateTaskForm(form, { cfCanWriteDns: cfGuard.value.canWriteDns, lang: locale.value })
)

function buildDefaultRotateForm() {
  const { accountId, region, instance: firstInst } = defaultInstanceTarget(validAccounts.value, state.instances, state)
  return {
    accountId, region,
    instanceId: firstInst?.id ?? '',
    instanceName: firstInst?.name ?? '',
    intervalSec: 120,
    ipVersion: 'ipv4' as 'ipv4' | 'ipv6' | 'reserved',
    cidrRaw: '',
    reservedIpId: '',
    enableDnsSync: false,
    dnsRecord: '',
    dnsZoneId: cfStatus.value?.defaultZoneId || '',
    dnsProxied: false,
    maxAttempts: 0
  }
}

function openCreateDrawer() {
  editingId.value = null
  const defaults = buildDefaultRotateForm()
  const stored = loadFormTemplate<Record<string, unknown>>('ip_rotate')
  const validZoneIds = ['', ...cfZones.value.map(z => z.id)]

  const { values, applied } = applySafeFormTemplate({
    defaults,
    saved: stored?.data as Partial<typeof defaults> | undefined,
    clearNameKeys: ['dnsRecord', 'reservedIpId'],
    safeSwitchDefaults: {
      // 边界 ⑤：自动 DNS 覆写与 Cloudflare 代理开关复位为安全默认关闭
      enableDnsSync: false,
      dnsProxied: false
    },
    adaptContext: (merged) => {
      const { accountId: nextAccountId, region: nextRegion } = resolveDefaultAccountScope(
        validAccounts.value, state, merged
      )
      const candidates = state.instances.filter(
        i => i.state !== 'TERMINATED' && i.accountId === nextAccountId && (!nextRegion || i.region === nextRegion)
      )
      const firstMatch = candidates[0]
      const nextIpVersion = (['ipv4', 'ipv6', 'reserved'] as const).includes(merged.ipVersion)
        ? merged.ipVersion
        : 'ipv4'
      const nextZoneId = adaptContextOption(merged.dnsZoneId, validZoneIds, defaults.dnsZoneId)
      return {
        accountId: nextAccountId,
        region: nextRegion,
        instanceId: firstMatch?.id ?? '',
        instanceName: firstMatch?.name ?? '',
        ipVersion: nextIpVersion,
        dnsZoneId: nextZoneId,
        intervalSec: Math.max(60, Math.round(Number(merged.intervalSec) || 120))
      }
    }
  })

  Object.assign(form, values)
  templateApplied.value = applied
  ociCidrs.value = []
  ociCidrsError.value = ''
  drawerOpen.value = true
}

function resetTemplate() {
  clearFormTemplate('ip_rotate')
  templateApplied.value = false
  Object.assign(form, buildDefaultRotateForm())
  ociCidrs.value = []
  ociCidrsError.value = ''
}

function openEditDrawer(task: AutomationTaskDTO) {
  editingId.value = task.id
  templateApplied.value = false
  const sp = specOf(task)
  Object.assign(form, {
    accountId: task.accountId,
    region: task.region,
    instanceId: task.instanceId,
    instanceName: task.instanceName,
    intervalSec: task.intervalSec || 120,
    ipVersion: sp.ipVersion || 'ipv4',
    cidrRaw: (sp.cidrList ?? []).join(','),
    reservedIpId: sp.reservedIpId || '',
    enableDnsSync: Boolean(sp.dnsRecord && cfGuard.value.canWriteDns),
    dnsRecord: sp.dnsRecord || '',
    dnsZoneId: sp.dnsZoneId || cfStatus.value?.defaultZoneId || '',
    dnsProxied: Boolean(sp.dnsProxied),
    maxAttempts: sp.maxAttempts || 0
  })
  ociCidrs.value = []
  ociCidrsError.value = ''
  drawerOpen.value = true
}

async function fetchRegionCidrs() {
  if (!form.region) {
    toast({ tone: 'warning', title: isEn.value ? 'Select a region first' : '请先选择目标区域' })
    return
  }
  ociCidrsLoading.value = true
  ociCidrsError.value = ''
  try {
    const res = await automation.ociCidrs(form.region)
    ociCidrs.value = res.cidrs ?? []
    if (ociCidrs.value.length === 0) {
      toast({ tone: 'info', title: isEn.value ? 'No recommended CIDRs returned for this region' : '该区域暂无返回官方推荐 CIDR 段' })
    }
  } catch (err) {
    ociCidrsError.value = errorText(err)
  } finally {
    ociCidrsLoading.value = false
  }
}

function appendCidr(cidr: string) {
  const existing = parseTagTokens(form.cidrRaw)
  const merged = mergeTagTokens(existing, cidr, validateCidrToken)
  form.cidrRaw = merged.serialized
}

function appendAllOciCidrs() {
  if (ociCidrs.value.length === 0) return
  const existing = parseTagTokens(form.cidrRaw)
  const merged = mergeTagTokens(existing, ociCidrs.value.join(','), validateCidrToken)
  form.cidrRaw = merged.serialized
}

async function submitTask() {
  if (!validation.value.valid) {
    toast({ tone: 'warning', title: validation.value.errors[0] || (isEn.value ? 'Please check form fields' : '请检查表单输入') })
    return
  }
  saving.value = true
  try {
    const spec: IpRotateSpecDTO = {
      ipVersion: form.ipVersion,
      cidrList: validation.value.cidrs,
      ...(form.ipVersion === 'reserved' && form.reservedIpId.trim()
        ? { reservedIpId: form.reservedIpId.trim() }
        : {}),
      ...(form.enableDnsSync && cfGuard.value.canWriteDns && form.dnsRecord.trim()
        ? {
            dnsRecord: form.dnsRecord.trim(),
            ...(form.dnsZoneId ? { dnsZoneId: form.dnsZoneId } : {}),
            dnsProxied: form.dnsProxied
          }
        : {}),
      ...(form.maxAttempts > 0 ? { maxAttempts: Math.round(form.maxAttempts) } : {})
    }

    if (editingId.value) {
      await automation.update(editingId.value, {
        intervalSec: Math.round(form.intervalSec),
        instanceName: form.instanceName,
        spec
      })
      toast({ tone: 'success', title: isEn.value ? 'IP rotate task updated' : '换 IP 任务已更新' })
    } else {
      await automation.create({
        kind: 'ip_rotate',
        accountId: form.accountId,
        region: form.region,
        instanceId: form.instanceId,
        instanceName: form.instanceName || form.instanceId,
        intervalSec: Math.round(form.intervalSec),
        spec
      })
      saveFormTemplate(
        'ip_rotate',
        {
          accountId: form.accountId,
          region: form.region,
          intervalSec: Math.max(60, Math.round(form.intervalSec)),
          ipVersion: form.ipVersion,
          cidrRaw: validation.value.cidrs.join(','),
          dnsZoneId: form.dnsZoneId,
          maxAttempts: form.maxAttempts
        },
        { excludeKeys: ['instanceId', 'instanceName', 'reservedIpId', 'enableDnsSync', 'dnsRecord', 'dnsProxied'] }
      )
      toast({ tone: 'success', title: isEn.value ? 'IP rotate task created' : '换 IP 任务已创建并启动' })
    }
    drawerOpen.value = false
    await loadTasks(true)
  } catch (err) {
    toastError(isEn.value ? 'Failed to save task' : '保存换 IP 任务失败', err)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div>
        <h1 class="page-title m-0">{{ isEn ? 'Auto IP Rotate & Cloudflare DDNS' : '自动换 IP 与 Cloudflare DDNS' }}</h1>
        <p class="page-sub">
          {{ isEn
            ? `${visibleTasks.length} tasks (${runningCount} running) · Scheduled CIDR matching with optional Cloudflare DNS auto-sync.`
            : `共 ${visibleTasks.length} 个任务（运行中 ${runningCount}）· 按目标 CIDR 自动轮换 IPv4/IPv6/预留 IP 并联动 Cloudflare DNS。` }}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="btn" :disabled="refreshing" @click="refresh">
          <span v-if="refreshing" class="btn-spin" aria-hidden="true" />
          <span>{{ t.common.refresh }}</span>
        </button>
        <button type="button" class="btn" @click="goCfSettings">
          <Icon icon="tabler:cloud-lock" width="16" height="16" />
          <span>{{ isEn ? 'CF Credentials' : 'Cloudflare 凭据' }}</span>
        </button>
        <LockedControlGuard
          :locked="validAccounts.length === 0"
          :block="false"
          :visible-reason="false"
          :reason="isEn ? 'Add at least one OCI account first to create an IP rotate task.' : '请先接入至少一个 OCI 账号后再创建定时换 IP 任务。'"
          :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
          :action="() => openDrawer({ kind: 'add-account' })"
        >
          <button type="button" class="btn btn--primary" @click="openCreateDrawer">
            <Icon icon="tabler:plus" width="16" height="16" />
            <span>{{ isEn ? 'New Rotate Task' : '新建换 IP 任务' }}</span>
          </button>
        </LockedControlGuard>
      </div>
    </header>
    <NotificationStatus event="ip_rotate.succeeded" />

    <LoadingBar :active="refreshing" />

    <!-- 显性前置条件栏 -->
    <SectionCard :title="isEn ? 'Prerequisite Readiness' : '前置依赖与 Cloudflare 权限状态'">
      <template v-if="!cfGuard.canWriteDns" #action>
        <button
          type="button"
          class="btn btn--xs btn--ghost text-primary"
          @click="goCfSettings"
        >
          <span>{{ isEn ? 'Configure Cloudflare DNS:Write' : '前往补齐 Cloudflare DNS 写入权限' }}</span>
          <Icon icon="tabler:arrow-up-right" width="13" height="13" aria-hidden="true" />
        </button>
      </template>
      <div class="card-pad">
        <DependencyChips :items="depChips" />
      </div>
    </SectionCard>

    <p v-if="loadError" role="alert" class="m-0 rounded-xl border border-destructive/35 bg-destructive/10 px-4 py-3 text-xs text-destructive">
      {{ loadError }}
    </p>

    <!-- 任务列表卡片 -->
    <SectionCard
      :title="isEn ? 'IP Rotation Queue' : '按 CIDR 换 IP 任务队列'"
      :note="hasActiveTasks
        ? (isEn ? 'Auto-refreshes every 15s while tasks are running' : '存在运行中任务，每 15 秒自动刷新最新状态')
        : (isEn ? 'Auto-polling paused while idle (resumes when a task runs)' : '当前无活跃任务，已暂停自动轮询（新建或启动任务后自动恢复）')"
    >
      <SkeletonRows v-if="loading && tasks.length === 0" :rows="3" />
      <EmptyState
        v-else-if="visibleTasks.length === 0"
        :title="isEn ? 'No IP rotation tasks yet' : '暂无自动换 IP 任务'"
        :sub="isEn
          ? 'Create a task to continuously rotate public IPv4/IPv6/Reserved IPs until one matches your target CIDR ranges.'
          : '创建任务后，系统将按设定间隔自动轮换公网 IP，命中目标 CIDR 网段后停止并可选同步 Cloudflare DNS。'"
        :action-label="validAccounts.length > 0 ? (isEn ? 'New Rotate Task' : '新建换 IP 任务') : undefined"
        @action="openCreateDrawer"
      />

      <template v-else>
        <!-- 桌面视图 -->
        <div class="hidden lg:block">
          <div class="table-scroll">
            <div class="table-scroll__inner" style="min-width: 960px">
              <div class="rot-head">
                <span>{{ isEn ? 'State' : '状态' }}</span>
                <span>{{ isEn ? 'Instance & Account' : '目标实例与账号' }}</span>
                <span>{{ isEn ? 'Target CIDRs / DDNS' : '目标 CIDR / DDNS' }}</span>
                <span>{{ isEn ? 'Last IP' : '上次 IP' }}</span>
                <span class="num-col">{{ isEn ? 'Tries' : '尝试' }}</span>
                <span class="num-col">{{ isEn ? 'Next Run' : '下次执行' }}</span>
                <span class="num-col">{{ isEn ? 'Actions' : '操作' }}</span>
              </div>

              <div v-for="tk in visibleTasks" :key="tk.id" class="rot-row">
                <span class="acct-bar" :style="{ background: acctColor(accountById(tk.accountId).colorIndex) }" />
                <span class="inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap" :style="{ color: STATE_TONE[tk.state] }">
                  <span class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
                  <span>{{ stateLabel(tk.state) }}</span>
                </span>

                <div class="min-w-0 space-y-0.5">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="truncate text-xs font-semibold">{{ tk.instanceName || tk.instanceId }}</span>
                    <AccountChip :account="accountById(tk.accountId)" />
                    <span class="mono text-xs text-muted-foreground">{{ tk.region }}</span>
                  </div>
                  <div v-if="tk.lastError || tk.lastMessage" class="truncate text-xs" :class="tk.lastError ? 'text-destructive' : 'text-muted-foreground'" :title="tk.lastError || tk.lastMessage">
                    {{ tk.lastError || tk.lastMessage }}
                  </div>
                </div>

                <div class="min-w-0 space-y-0.5">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="mono rounded bg-muted px-1.5 py-0.5 text-xs font-semibold uppercase">{{ specOf(tk).ipVersion }}</span>
                    <span class="mono truncate text-xs" :title="specOf(tk).cidrList.join(', ')">
                      {{ formatTagSummary(specOf(tk).cidrList).text }}
                    </span>
                  </div>
                  <div v-if="specOf(tk).dnsRecord" class="mono truncate text-xs text-primary">
                    DDNS → {{ specOf(tk).dnsRecord }}
                  </div>
                </div>

                <span class="mono text-xs">
                  <MaskedText v-if="tk.lastIp" :value="tk.lastIp" kind="ip" copyable />
                  <span v-else class="text-muted-foreground">—</span>
                </span>

                <span class="mono num-col text-xs tabular-nums">{{ tk.attempts }}</span>

                <span class="mono num-col text-xs text-muted-foreground tabular-nums">
                  {{ nextRunCountdown(tk.nextRunAt, tk.state) }}
                </span>

                <div class="flex items-center justify-end gap-1.5">
                  <button
                    v-if="tk.state === 'running' || tk.state === 'paused'"
                    type="button"
                    class="btn btn--xs"
                    :disabled="busyTaskId === tk.id"
                    @click="toggleState(tk)"
                  >
                    {{ tk.state === 'running' ? (isEn ? 'Pause' : '暂停') : (isEn ? 'Resume' : '恢复') }}
                  </button>
                  <button
                    type="button"
                    class="btn btn--xs"
                    :disabled="busyTaskId === tk.id"
                    @click="runNow(tk)"
                  >
                    {{ isEn ? 'Run' : '立即执行' }}
                  </button>
                  <button type="button" class="btn btn--xs" @click="openEditDrawer(tk)">
                    {{ isEn ? 'Edit' : '编辑' }}
                  </button>
                  <button type="button" class="btn btn--xs btn--danger" @click="askDelete(tk)">
                    {{ t.common.delete }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 移动端/窄屏摘要卡（320px/390px 零溢出） -->
        <div class="divide-y divide-border lg:hidden">
          <div v-for="tk in visibleTasks" :key="tk.id" class="relative space-y-2.5 p-3.5 pl-4">
            <span class="acct-bar" :style="{ background: acctColor(accountById(tk.accountId).colorIndex) }" />
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="inline-flex items-center gap-1.5 text-xs font-semibold" :style="{ color: STATE_TONE[tk.state] }">
                <span class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
                <span>{{ stateLabel(tk.state) }}</span>
              </span>
              <span class="mono text-xs text-muted-foreground tabular-nums">
                {{ isEn ? 'Tries' : '尝试' }} {{ tk.attempts }} · {{ nextRunCountdown(tk.nextRunAt, tk.state) }}
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-semibold break-all">{{ tk.instanceName || tk.instanceId }}</span>
              <AccountChip :account="accountById(tk.accountId)" />
              <span class="mono text-xs text-muted-foreground">{{ tk.region }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-2 text-xs">
              <span class="mono rounded bg-muted px-1.5 py-0.5 font-semibold uppercase">{{ specOf(tk).ipVersion }}</span>
              <span class="mono break-all">{{ formatTagSummary(specOf(tk).cidrList).text }}</span>
            </div>
            <div v-if="tk.lastIp" class="mono text-xs text-muted-foreground">
              {{ isEn ? 'Last IP:' : '上次 IP：' }} <MaskedText :value="tk.lastIp" kind="ip" copyable />
            </div>
            <div v-if="specOf(tk).dnsRecord" class="mono text-xs text-primary break-all">
              DDNS → {{ specOf(tk).dnsRecord }}
            </div>
            <div v-if="tk.lastError || tk.lastMessage" class="text-xs break-words" :class="tk.lastError ? 'text-destructive' : 'text-muted-foreground'">
              {{ tk.lastError || tk.lastMessage }}
            </div>
            <div class="flex flex-wrap justify-end gap-2 pt-1">
              <button
                v-if="tk.state === 'running' || tk.state === 'paused'"
                type="button"
                class="btn btn--sm"
                :disabled="busyTaskId === tk.id"
                @click="toggleState(tk)"
              >
                {{ tk.state === 'running' ? (isEn ? 'Pause' : '暂停') : (isEn ? 'Resume' : '恢复') }}
              </button>
              <button type="button" class="btn btn--sm" :disabled="busyTaskId === tk.id" @click="runNow(tk)">
                {{ isEn ? 'Run Now' : '立即执行' }}
              </button>
              <button type="button" class="btn btn--sm" @click="openEditDrawer(tk)">
                {{ isEn ? 'Edit' : '编辑' }}
              </button>
              <button type="button" class="btn btn--sm btn--danger" @click="askDelete(tk)">
                {{ t.common.delete }}
              </button>
            </div>
          </div>
        </div>
      </template>
    </SectionCard>

    <!-- 低频架构说明默认折叠 -->
    <CollapsibleSection
      id="ip-rotate-architecture"
      :title="isEn ? 'Two-Phase Reserved IP & 429 Backoff Mechanics' : '两阶段预留 IP 更换与 429 退避策略说明'"
      :subtitle="isEn ? 'Execution safety guarantees (collapsed by default)' : '低频架构说明默认折叠'"
      icon="tabler:book-2"
      :default-open="false"
    >
      <ul class="m-0 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
        <li>{{ isEn ? 'Ephemeral IPv4/IPv6 rotate directly via OCI VNIC API with jittered backoff on HTTP 429.' : '临时 IPv4/IPv6 经 OCI VNIC 接口轮换，遇 429 限流自动执行指数退避。' }}</li>
        <li>{{ isEn ? 'Reserved IP uses two-phase swap (allocate → check CIDR → swap → release old) to avoid accidental IP loss.' : '预留 IP 采用两阶段替换（先申请校验命中再切换释放），防止断网丢 IP。' }}</li>
        <li>{{ isEn ? 'Cloudflare DNS A/AAAA sync unlocks only after verified Zone DNS:Write permission passes.' : 'Cloudflare DNS 同步强制依赖主凭据的 DNS 写入权限体检通过。' }}</li>
      </ul>
    </CollapsibleSection>

    <!-- 单层右侧 Sheet：创建 / 编辑按 CIDR 换 IP 任务 -->
    <ModalDialog
      v-if="drawerOpen"
      size="md"
      :title="editingId ? (isEn ? 'Edit IP Rotate Task' : '编辑换 IP 任务') : (isEn ? 'New IP Rotate Task' : '新建换 IP 任务')"
      @close="drawerOpen = false"
    >

        <template #header><header class="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 class="m-0 text-base font-semibold">
              {{ editingId ? (isEn ? 'Edit IP Rotate Task' : '编辑换 IP 任务') : (isEn ? 'New IP Rotate Task' : '新建按 CIDR 换 IP 任务') }}
            </h2>
            <p class="mt-0.5 mb-0 text-xs text-muted-foreground">
              {{ isEn ? 'Configure target instance, CIDR whitelist, and optional Cloudflare DDNS sync.' : '配置目标实例、命中 CIDR 网段以及可选的 Cloudflare DNS 自动同步。' }}
            </p>
          </div>
          <button type="button" class="icon-btn" :aria-label="t.common.close" @click="drawerOpen = false">
            <Icon icon="tabler:x" width="16" height="16" />
          </button>
        </header></template>

        <form id="modal-submitTask" class="flex flex-1 flex-col gap-4" @submit.prevent="submitTask">
          <div class="space-y-4">
            <FormTemplateBanner
              v-if="!editingId"
              :visible="templateApplied"
              :sensitive-cleared="false"
              @reset="resetTemplate"
            />
            <div v-if="editingId" class="rounded-xl border border-border bg-muted/40 p-3.5 text-xs space-y-1">
              <div class="flex items-center justify-between gap-2 text-muted-foreground">
                <span class="font-semibold text-foreground">{{ isEn ? 'Locked Target Instance' : '目标实例（编辑态不可变更）' }}</span>
                <span class="mono">{{ accountById(form.accountId).code }} · {{ form.region }}</span>
              </div>
              <div class="mono break-all text-foreground">{{ form.instanceId }}</div>
            </div>

            <template v-else>
              <div class="grid items-start gap-3 sm:grid-cols-2">
                <div class="field">
                  <label>{{ isEn ? 'OCI Account' : 'OCI 账号' }}</label>
                  <SegmentedControl
                    v-if="accountRadioOptions.length > 0 && accountRadioOptions.length <= 4"
                    wrap
                    :model-value="form.accountId"
                    :options="accountRadioOptions"
                    :aria-label="isEn ? 'OCI Account' : 'OCI 账号'"
                    @update:model-value="v => form.accountId = String(v)"
                  />
                  <SelectMenu
                    v-else
                    v-model="form.accountId"
                    :groups="accountGroups"
                    :min-width="200"
                    :aria-label="isEn ? 'OCI Account' : 'OCI 账号'"
                  />
                </div>

                <div class="field">
                  <label>{{ isEn ? 'Region' : '目标区域' }}</label>
                  <SegmentedControl
                    v-if="regionOptions.length > 0 && regionOptions.length <= 4"
                    wrap
                    :model-value="form.region"
                    :options="regionOptions"
                    :aria-label="isEn ? 'Region' : '目标区域'"
                    @update:model-value="v => form.region = String(v)"
                  />
                  <SelectMenu
                    v-else
                    v-model="form.region"
                    :groups="regionGroups"
                    :min-width="200"
                    :aria-label="isEn ? 'Region' : '目标区域'"
                  />
                </div>
              </div>

              <div class="field">
                <label>{{ isEn ? 'Target Instance' : '目标实例' }}</label>
                <SelectMenu
                  v-if="matchingInstances.length > 0"
                  v-model="form.instanceId"
                  :groups="instanceGroups"
                  :min-width="260"
                  :aria-label="isEn ? 'Target instance' : '目标实例'"
                />
                <input
                  v-else
                  v-model="form.instanceId"
                  type="text"
                  class="input mono w-full"
                  placeholder="ocid1.instance.oc1..."
                >
              </div>
            </template>

            <div class="grid gap-3 sm:grid-cols-2">
              <div class="field">
                <label>{{ isEn ? 'IP Type' : 'IP 轮换类型' }}</label>
                <SegmentedControl
                  :model-value="form.ipVersion"
                  :options="ipVersionOptions"
                  :aria-label="isEn ? 'IP version' : 'IP 类型'"
                  @update:model-value="v => form.ipVersion = String(v) as 'ipv4' | 'ipv6' | 'reserved'"
                />
              </div>

              <div class="field">
                <label for="rot-interval">{{ isEn ? 'Interval (sec)' : '轮换间隔（秒）' }}</label>
                <input
                  id="rot-interval"
                  v-model.number="form.intervalSec"
                  type="number"
                  min="60"
                  max="86400"
                  class="input mono w-full tabular-nums"
                >
                <p class="field-help">
                  {{ isEn ? 'Cloudflare Workers Cron minimum schedule granularity is 60s. Recommended >=120s to avoid OCI 429 throttling.' : 'Cloudflare Workers Cron 最小调度粒度为 60 秒，建议 ≥ 120 秒降低 OCI 429 限流风险。' }}
                </p>
              </div>
            </div>

            <div v-if="form.ipVersion === 'reserved'" class="field">
              <label for="rot-reserved-id">{{ isEn ? 'Reserved Public IP OCID (Optional)' : '预留公网 IP OCID（选填，留空自动识别）' }}</label>
              <input id="rot-reserved-id" v-model="form.reservedIpId" type="text" class="input mono w-full" placeholder="ocid1.publicip.oc1...">
            </div>

            <!-- 目标 CIDR Tag-Chip 输入 + 一键加载区域官方 CIDR -->
            <div class="field space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <label>{{ isEn ? 'Target CIDR Ranges' : '目标命中 CIDR 网段' }}</label>
                <button
                  type="button"
                  class="btn btn--xs"
                  :disabled="ociCidrsLoading || !form.region"
                  @click="fetchRegionCidrs"
                >
                  <span v-if="ociCidrsLoading" class="btn-spin" aria-hidden="true" />
                  <Icon v-else icon="tabler:cloud-download" width="13" height="13" />
                  <span>{{ isEn ? 'Load Region OCI CIDRs' : '加载当前区域 OCI 官方 CIDR' }}</span>
                </button>
              </div>

              <TagChipInput
                v-model="form.cidrRaw"
                :validate="validateCidrToken"
                :label="isEn ? 'Target CIDRs' : '目标 CIDR'"
                :placeholder="isEn ? 'e.g. 192.0.2.0/24, 203.0.113.0/24' : '输入目标 CIDR，如 192.0.2.0/24'"
              />
              <p class="field-help">
                {{ isEn ? 'Press Enter, comma, space, or paste multiple CIDRs. Rotation stops when the new IP matches any listed CIDR.' : '支持回车、逗号、空格或多行粘贴自动去重；换出的新 IP 命中任一 CIDR 即停止任务。' }}
              </p>

              <p v-if="ociCidrsError" class="m-0 text-xs text-destructive">{{ ociCidrsError }}</p>

              <div v-if="ociCidrs.length > 0" class="rounded-xl border border-border bg-muted/40 p-3 space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-muted-foreground">
                    {{ isEn ? `${form.region} OCI CIDRs (${ociCidrs.length})` : `${form.region} 区域推荐 CIDR（共 ${ociCidrs.length} 段，点击添加）` }}
                  </span>
                  <button type="button" class="btn btn--xs" @click="appendAllOciCidrs">
                    {{ isEn ? 'Append All' : '全部追加' }}
                  </button>
                </div>
                <div class="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                  <button
                    v-for="c in ociCidrs"
                    :key="c"
                    type="button"
                    class="mono cursor-pointer rounded-md border border-border bg-background px-2 py-0.5 text-xs hover:border-primary hover:text-primary"
                    @click="appendCidr(c)"
                  >
                    + {{ c }}
                  </button>
                </div>
              </div>
            </div>

            <div class="field">
              <label for="rot-max-tries">{{ isEn ? 'Max Attempts (0 = Unlimited)' : '最大尝试次数（0 表示不限）' }}</label>
              <input id="rot-max-tries" v-model.number="form.maxAttempts" type="number" min="0" max="10000" class="input mono w-40 tabular-nums">
              <p class="field-help">
                {{ isEn ? 'Task pauses automatically once max attempts is reached.' : '达到最大尝试次数后自动停止轮换，避免无限重试。' }}
              </p>
            </div>

            <!-- Cloudflare DNS 自动同步区块：缺 dnsWrite 权限时以 LockedControlGuard 锁定 -->
            <div class="space-y-3 rounded-xl border border-border bg-muted/30 p-4">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-semibold">{{ isEn ? 'Cloudflare DNS Auto-Sync (Optional)' : '命中后自动同步 Cloudflare DNS（可选）' }}</span>
                <DependencyChips :items="cfGuard.chips.filter(c => c.key === 'tokenVerify' || c.key === 'dnsWrite')" />
              </div>

              <LockedControlGuard
                :locked="!cfGuard.canWriteDns"
                :reason="cfGuard.dnsLockReason"
                :action-label="isEn ? 'Configure Cloudflare Credentials' : '前往补齐 Cloudflare DNS 写入权限'"
                :action="goCfSettings"
              >
                <div class="space-y-3">
                  <Checkbox v-model="form.enableDnsSync" class="font-medium">
                    <span>{{ isEn ? 'Automatically update Cloudflare DNS record when target CIDR matches' : '命中目标 CIDR 后自动更新对应 Cloudflare DNS 解析记录' }}</span>
                  </Checkbox>

                  <template v-if="form.enableDnsSync">
                    <div class="field">
                      <label for="rot-dns-record">{{ isEn ? 'DNS Record FQDN' : 'DNS 记录域名（FQDN）' }}</label>
                      <input id="rot-dns-record" v-model="form.dnsRecord" type="text" class="input mono w-full" placeholder="node-a.example.com">
                    </div>

                    <div v-if="cfZones.length > 0" class="field">
                      <label>{{ isEn ? 'Cloudflare Zone' : '目标 Zone（可选）' }}</label>
                      <SegmentedControl
                        v-if="zoneRadioOptions.length <= 5"
                        wrap
                        :model-value="form.dnsZoneId"
                        :options="zoneRadioOptions"
                        :aria-label="isEn ? 'Cloudflare Zone' : 'Cloudflare Zone'"
                        @update:model-value="v => form.dnsZoneId = String(v)"
                      />
                      <SelectMenu v-else v-model="form.dnsZoneId" :groups="zoneGroups" :min-width="240" :aria-label="isEn ? 'Cloudflare Zone' : 'Cloudflare Zone'" />
                    </div>

                    <Checkbox v-model="form.dnsProxied">
                      <span>{{ isEn ? 'Enable Cloudflare Proxy (Orange Cloud)' : '开启 Cloudflare 代理（橙云）' }}</span>
                    </Checkbox>
                  </template>
                </div>
              </LockedControlGuard>
            </div>

            <div
              v-if="!validation.valid"
              class="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning"
            >
              {{ validation.errors[0] }}
            </div>
          </div>
      </form>
      <template #footer>
        <footer class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
            <button type="button" class="btn" @click="drawerOpen = false">{{ t.common.cancel }}</button>
            <button form="modal-submitTask" type="submit" class="btn btn--primary" :disabled="saving || !validation.valid">
              <span v-if="saving" class="btn-spin" aria-hidden="true" />
              <span>{{ saving ? t.common.saving : (editingId ? t.common.save : (isEn ? 'Create & Start' : '创建并启动')) }}</span>
            </button>
          </footer>
      </template>
      </ModalDialog>
  </div>
</template>

<style scoped>
.rot-head, .rot-row {
  display: grid;
  align-items: center;
  gap: 12px;
  padding: 0 18px 0 16px;
  grid-template-columns: 82px minmax(190px, 1.3fr) minmax(170px, 1.1fr) 142px 58px 86px 218px;
}
.rot-head {
  height: 36px;
  background: var(--bg-inset);
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  color: var(--muted-foreground);
}
.rot-row {
  position: relative;
  min-height: 54px;
  padding-top: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-subtle);
}
.rot-row:hover {
  background: var(--bg-hover);
}
</style>
