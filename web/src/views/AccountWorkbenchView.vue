<script setup lang="ts">
/**
 * CFOCI v3 账号优先工作台（/ 与 /overview 默认首页）：
 * - 对齐 CF-Suite Emerald Gen-2（R2 Stitch 01 / 02 / 03 视觉标杆）
 * - 可折叠「全局配额与资源总览」4 KPI 卡 + 前台可见自动刷新条
 * - 实时多维搜索（实例/IP/账号/区域/端口）+ 按账号分组 ↔ 实例平铺切换 + 状态行内 Radio + 全维度排序条
 * - 账号分组模式：每个账号为平滑 CSS Grid 0fr->1fr 折叠卡片，单行 flex-nowrap 标题栏 + 内嵌 6 列锁表头可调列宽子表
 * - 实例平铺模式：顶/底视窗固定毛玻璃翻页停靠条 + 锁表头可调列宽跨账号多维排序表 + 列显隐 + 按需批量操作
 */
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale, t } from '@/i18n'
import { pulseTabSwitch } from '@/lib/progress'
import { useStore } from '@/store'
import { workspace as workspaceApi, errorText, type WorkspaceSummaryDTO, type WorkspaceSyncStateDTO } from '@/api'
import {
  DEFAULT_PAGE_CACHE_TTL_MS,
  PAGE_CACHE_KEYS,
  WORKSPACE_DIRTY_EVENT,
  getPageCache,
  invalidatePageCache,
  isPageCacheFresh,
  setPageCache
} from '@/composables/usePageCache'
import { useOverlayStack } from '@/composables/useOverlayStack'
import { useDebouncedRef } from '@/composables/useDebouncedRef'
import { acctColor, copy } from '@/lib/format'
import { mask } from '@/lib/mask'
import { safeStorageGetNullable, safeStorageSet } from '@/lib/safeStorage'
import { isMobile } from '@/lib/columns'
import { isTransitional } from '@/lib/lifecycle'
import {
  buildGridTemplate,
  clampColWidth,
  computeTotalMinWidth,
  formatEgressGb,
  groupAndSortAccounts,
  loadPersistedWidths,
  matchesAccountSearch,
  matchesStatusFilter,
  matchesWorkspaceSearch,
  paginateItems,
  resolveCreatableBadge,
  savePersistedWidths,
  shortShapeName,
  sortWorkspaceInstances,
  type ResizableColumnDef,
  type WorkspaceAccountModel,
  type WorkspaceInstanceModel,
  type WorkspaceSortDir,
  type WorkspaceSortKey,
  type WorkspaceStatusFilter
} from '@/lib/workspaceTable'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import StickyPaginationBar from '@/components/cfsmx/StickyPaginationBar.vue'
import RefreshControlBar from '@/components/cfsmx/RefreshControlBar.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import MaskedText from '@/components/MaskedText.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import EmptyState from '@/components/EmptyState.vue'
import InstanceMoreMenu from '@/components/modals/InstanceMoreMenu.vue'

const route = useRoute()
const router = useRouter()
const { state, openDrawer, bulk, toggleSelection, toast } = useStore()
const isEn = computed(() => locale.value === 'en')

/* ---------- 1. 数据源：L1 前端页级缓存（0ms 秒开）+ 后端 L2 D1 快照优先 ---------- */

const initialL1 = getPageCache<WorkspaceSummaryDTO>(PAGE_CACHE_KEYS.workspaceSummary)
const summary = ref<WorkspaceSummaryDTO | null>(initialL1?.data ?? null)
const summaryLoading = ref(false)
const refreshingAccountId = ref('')
const summaryError = ref('')
const summaryUpdatedAt = ref<string | null>(null)
const summaryCached = ref<boolean>(Boolean(initialL1))
const summarySyncState = ref<WorkspaceSyncStateDTO>(initialL1 ? 'cached' : 'cached')
const summaryCooldownSec = ref<number>(0)
const summaryCooldownUntil = ref<number | null>(null)
const summaryRateLimited = ref<boolean>(false)
const summaryWarningText = ref<string>('')

const nowTick = ref<number>(Date.now())
const accountCooldownDeadlines = reactive<Record<string, number>>({})
let cooldownTickTimer = 0
let fetchSeq = 0

function applySummary(res: WorkspaceSummaryDTO, fromL1 = false, storedAt?: number) {
  const now = Date.now()
  const baseTime = fromL1 && typeof storedAt === 'number' && Number.isFinite(storedAt) ? storedAt : now
  summary.value = res
  const meta = res.meta
  summaryUpdatedAt.value = meta?.syncedAt
    ? new Date(meta.syncedAt).toISOString()
    : (res.accounts.find(a => a.resourcesAt)?.resourcesAt ?? new Date(now).toISOString())
  summaryCached.value = fromL1 ? true : (meta ? meta.cached : true)
  summaryRateLimited.value = Boolean(meta?.rateLimited || res.accounts.some(a => a.rateLimited))
  summaryWarningText.value = meta?.warnings?.[0] ?? res.accounts.find(a => a.syncWarning)?.syncWarning ?? ''

  if (res.accounts.some(a => a.syncState === 'partial')) {
    summarySyncState.value = 'partial'
  } else if (summaryRateLimited.value) {
    summarySyncState.value = 'cooldown'
  } else if (summaryCached.value) {
    summarySyncState.value = 'cached'
  } else {
    summarySyncState.value = 'fresh'
  }

  for (const a of res.accounts) {
    if (typeof a.cooldownUntil === 'number' && Number.isFinite(a.cooldownUntil)) {
      accountCooldownDeadlines[a.id] = a.cooldownUntil > now ? a.cooldownUntil : 0
    } else if (a.cooldownRemainingSec && a.cooldownRemainingSec > 0) {
      const deadline = baseTime + a.cooldownRemainingSec * 1000
      accountCooldownDeadlines[a.id] = deadline > now ? deadline : 0
    } else {
      accountCooldownDeadlines[a.id] = 0
    }
  }

  // 顶层全局刷新按钮仅在「全部启用账号」都处于冷却期时锁定；单账号刷新绝不锁死全局刷新
  const enabledAccounts = res.accounts.filter(a => a.enabled !== false && String(a.status) !== 'disabled')
  const enabledDeadlines = enabledAccounts.map(a => accountCooldownDeadlines[a.id] || 0)
  const allEnabledCooling = enabledAccounts.length > 0 && enabledDeadlines.every(dl => dl > now)
  const metaDeadline = meta?.cooldownRemainingSec && meta.cooldownRemainingSec > 0
    ? baseTime + meta.cooldownRemainingSec * 1000
    : 0

  if (allEnabledCooling) {
    const earliestRelease = Math.min(...enabledDeadlines)
    const effectiveUntil = metaDeadline > now ? Math.min(earliestRelease, metaDeadline) : earliestRelease
    summaryCooldownUntil.value = effectiveUntil
    summaryCooldownSec.value = Math.max(1, Math.ceil((effectiveUntil - now) / 1000))
  } else if (enabledAccounts.length === 0 && metaDeadline > now) {
    summaryCooldownUntil.value = metaDeadline
    summaryCooldownSec.value = Math.max(1, Math.ceil((metaDeadline - now) / 1000))
  } else {
    summaryCooldownSec.value = 0
    summaryCooldownUntil.value = null
  }

  state.activeHuntCount = res.accounts.reduce((sum, a) => sum + (a.activeHuntCount || 0), 0)
}

if (initialL1) {
  applySummary(initialL1.data, true, initialL1.storedAt)
}

function accountCooldownSec(acc: WorkspaceAccountModel): number {
  const deadline = accountCooldownDeadlines[acc.id] || acc.cooldownUntil || 0
  const diff = deadline - nowTick.value
  return diff > 0 ? Math.max(1, Math.ceil(diff / 1000)) : 0
}

const partialCooldownCount = computed(() => {
  const enabled = allAccounts.value.filter(a => a.enabled !== false && a.status !== 'disabled')
  const cooling = enabled.filter(a => accountCooldownSec(a) > 0).length
  return cooling > 0 && cooling < enabled.length ? cooling : 0
})

async function fetchSummary(forceRefresh = false, accountId?: string) {
  const seq = ++fetchSeq
  summaryLoading.value = true
  refreshingAccountId.value = accountId ?? ''
  summaryError.value = ''
  try {
    const res = await workspaceApi.summary(forceRefresh, accountId)
    if (seq !== fetchSeq) return
    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, res)
    applySummary(res, false)
    if (forceRefresh && res.meta?.cached && (res.meta.cooldownRemainingSec ?? 0) > 0) {
      toast({
        tone: 'info',
        title: isEn.value
          ? `Cooldown active (${res.meta.cooldownRemainingSec}s left)`
          : `同步冷却中（还剩 ${res.meta.cooldownRemainingSec}s）`,
        body: res.meta.warnings?.[0] || (isEn.value
          ? 'Showing cached snapshot to avoid OCI API rate limits.'
          : '为防止触发 OCI API 限流，当前展示上次缓存快照。')
      })
    }
  } catch (err) {
    if (seq !== fetchSeq) return
    summaryError.value = errorText(err)
  } finally {
    if (seq === fetchSeq) {
      summaryLoading.value = false
      refreshingAccountId.value = ''
    }
  }
}

function refreshSingleAccount(accountId: string) {
  if (summaryLoading.value) return
  const acc = allAccounts.value.find(a => a.id === accountId)
  if (acc && accountCooldownSec(acc) > 0) return
  void fetchSummary(true, accountId)
}

function onWorkspaceDirty() {
  invalidatePageCache(PAGE_CACHE_KEYS.workspaceSummary)
  // 后端已按受影响的单个账号精准标脏并解除该账号冷却，此处不带 refresh=true 即可只刷新受影响账号
  void fetchSummary(false)
}

onMounted(() => {
  cooldownTickTimer = window.setInterval(() => {
    nowTick.value = Date.now()
  }, 1000)
  const cached = getPageCache<WorkspaceSummaryDTO>(PAGE_CACHE_KEYS.workspaceSummary)
  if (cached) {
    applySummary(cached.data, true, cached.storedAt)
    if (!isPageCacheFresh(cached, DEFAULT_PAGE_CACHE_TTL_MS)) {
      void fetchSummary(false)
    }
  } else {
    void fetchSummary(false)
  }
  window.addEventListener(WORKSPACE_DIRTY_EVENT, onWorkspaceDirty)
})

onBeforeUnmount(() => {
  window.clearInterval(cooldownTickTimer)
  window.removeEventListener(WORKSPACE_DIRTY_EVENT, onWorkspaceDirty)
})

// 监听实例/账号列表长度变化，自动更新汇总
watch(
  () => [state.accounts.length, state.instances.length],
  ([accts]) => {
    if ((accts ?? 0) > 0 && !summary.value?.accounts.length && !summaryLoading.value) {
      void fetchSummary(false)
    }
  }
)

/** 合并后端 workspace/summary 与全局 store（兼容单测/E2E 仅 mock /api/accounts 与 /api/instances） */
const allAccounts = computed<WorkspaceAccountModel[]>(() => {
  if (summary.value && summary.value.accounts.length > 0) {
    return summary.value.accounts.map(a => ({
      id: a.id,
      alias: a.alias || a.name,
      code: a.code,
      colorIndex: a.colorIndex ?? a.color ?? 1,
      homeRegion: a.homeRegion || a.defaultRegion,
      regions: a.regions?.length ? a.regions : (a.subscribedRegions ?? [a.defaultRegion].filter(Boolean)),
      status: a.status,
      statusMessage: a.statusMessage,
      lastError: a.lastError || (a.status === 'error' ? a.statusMessage : ''),
      accountMayBeInvalid: a.accountMayBeInvalid,
      enabled: a.enabled,
      permScore: a.permScore ?? null,
      permissions: a.permissions ?? null,
      activeHuntCount: a.activeHuntCount ?? 0,
      remainingArmOcpu: a.remainingArmOcpu ?? null,
      remainingArmMemGb: a.remainingArmMemGb ?? null,
      remainingAmdMicro: a.remainingAmdMicro ?? null,
      remainingFreeDiskGb: a.remainingFreeDiskGb ?? null,
      idleVolumeGb: a.idleVolumeGb ?? null,
      idleVolumeCount: a.idleVolumeCount ?? null,
      monthlyEgressGb: a.monthlyEgressGb ?? null,
      monthlyEgressLimitGb: a.monthlyEgressLimitGb ?? 10240,
      creatableSummary: a.creatableSummary || '',
      quotaEstimated: a.quotaEstimated,
      resourcesAt: a.resourcesAt,
      syncState: a.syncState,
      syncWarning: a.syncWarning ?? '',
      syncedAt: a.syncedAt ?? null,
      quotaSyncedAt: a.quotaSyncedAt ?? null,
      cooldownUntil: a.cooldownUntil ?? null,
      cooldownRemainingSec: a.cooldownRemainingSec ?? 0,
      rateLimited: a.rateLimited ?? false,
      pendingRefresh: Boolean(a.pendingRefresh)
    }))
  }
  return state.accounts.map(a => {
    // 严格以账号真实返回配额上限为准，禁止前端硬截断（兼容 PAYG 与 Always Free 真实限额）
    const ocpuRem = !a.quota.unlimited.ocpu && a.quota.ocpuLimit > 0
      ? Math.max(0, a.quota.ocpuLimit - a.quota.ocpuUsed)
      : null
    const memRem = !a.quota.unlimited.mem && a.quota.memLimit > 0
      ? Math.max(0, a.quota.memLimit - a.quota.memUsed)
      : null
    const amdRem = !a.quota.unlimited.micro && a.quota.microLimit > 0
      ? Math.max(0, a.quota.microLimit - a.quota.microUsed)
      : null
    const diskRem = !a.quota.unlimited.block && a.quota.blockLimit > 0
      ? Math.max(0, a.quota.blockLimit - a.quota.blockUsed)
      : null
    const perm = a.permissions
    const checked = perm ? perm.ok + perm.missing + perm.unknown : 0
    return {
      id: a.id,
      alias: a.alias,
      code: a.code,
      colorIndex: a.colorIndex,
      homeRegion: a.regions[0] || '',
      regions: a.regions,
      status: a.status,
      statusMessage: a.statusMessage,
      lastError: a.status === 'error' ? a.statusMessage : '',
      accountMayBeInvalid: a.accountMayBeInvalid,
      enabled: a.status !== 'disabled',
      permScore: perm && checked ? Math.round((100 * perm.ok) / checked) : null,
      permissions: perm ?? null,
      activeHuntCount: 0,
      remainingArmOcpu: ocpuRem,
      remainingArmMemGb: memRem,
      remainingAmdMicro: amdRem,
      remainingFreeDiskGb: diskRem,
      idleVolumeGb: null,
      idleVolumeCount: null,
      monthlyEgressGb: null,
      monthlyEgressLimitGb: 10240,
      creatableSummary: `ARM ${ocpuRem ?? '—'} 核 / ${memRem ?? '—'} GB · AMD ${amdRem ?? '—'} 台 · 磁盘 ${diskRem ?? '—'} GB`,
      quotaEstimated: true,
      resourcesAt: a.lastCheckedAt
    }
  })
})

function dedupeIpv6List(...sources: Array<string | readonly string[] | undefined | null>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    const clean = raw.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(clean)
  }
  for (const src of sources) {
    if (!src) continue
    if (typeof src === 'string') {
      for (const part of src.split(',')) push(part)
    } else {
      for (const part of src) push(part)
    }
  }
  return out
}

const allInstances = computed<WorkspaceInstanceModel[]>(() => {
  const storeInstMap = new Map(state.instances.map(i => [i.id, i]))
  if (summary.value && summary.value.instances.length > 0) {
    return summary.value.instances.map(i => {
      const live = storeInstMap.get(i.id)
      const adShort = i.availabilityDomain?.includes('AD-')
        ? `AD-${i.availabilityDomain.split('AD-').pop()}`
        : (i.availabilityDomain || '')
      const liveIpv6 = live ? dedupeIpv6List(live.ipv6, live.secondaryIpv6) : []
      const summaryIpv6 = dedupeIpv6List(i.ipv6, i.secondaryIpv6)
      return {
        id: i.id,
        accountId: i.accountId,
        accountAlias: i.accountAlias || i.accountName || '',
        accountCode: i.accountCode || '',
        accountColorIndex: i.accountColorIndex ?? i.accountColor ?? 1,
        name: live?.name || i.displayName,
        region: i.region,
        ad: adShort,
        shape: i.shape,
        ocpu: i.ocpus,
        memGb: i.memoryGb ?? i.memoryInGBs ?? 0,
        bootGb: i.bootVolumeGb ?? 0,
        vpu: i.vpu ?? i.bootVolumeVpus ?? 10,
        publicIp: live?.publicIp && live.publicIp !== '—' ? live.publicIp : (i.publicIp || ''),
        privateIp: i.privateIp || '',
        ipv6: liveIpv6.length > 0 ? liveIpv6 : summaryIpv6,
        state: live?.state || i.lifecycleState,
        monthlyEgressGb: i.monthlyEgressGb ?? null,
        openPorts: i.openPorts ?? [],
        openPortsKnown: i.openPortsKnown ?? false,
        securityListId: i.securityListId ?? null,
        securityListName: i.securityListName ?? null,
        securityListIds: i.securityListIds ?? [],
        sharedSubnetInstanceCount: i.sharedSubnetInstanceCount ?? null,
        note: i.note || live?.note || '',
        createdAt: i.createdAt || i.timeCreated,
        lastError: live?.lastError || i.lastError,
        anomaly: live?.anomaly,
        busy: live?.busy
      }
    })
  }
  const acctMap = new Map(allAccounts.value.map(a => [a.id, a]))
  return state.instances
    .filter(i => i.state !== 'TERMINATED')
    .map(i => {
      const acc = acctMap.get(i.accountId)
      return {
        id: i.id,
        accountId: i.accountId,
        accountAlias: acc?.alias ?? '',
        accountCode: acc?.code ?? '',
        accountColorIndex: acc?.colorIndex ?? 1,
        name: i.name,
        region: i.region,
        ad: i.ad,
        shape: i.shape,
        ocpu: i.ocpu,
        memGb: i.memGb,
        bootGb: i.bootGb,
        vpu: i.vpu,
        publicIp: i.publicIp === '—' ? '' : i.publicIp,
        privateIp: i.privateIp === '—' ? '' : i.privateIp,
        ipv6: dedupeIpv6List(i.ipv6, i.secondaryIpv6),
        state: i.state,
        monthlyEgressGb: null,
        openPorts: [],
        openPortsKnown: false,
        securityListId: null,
        securityListName: null,
        securityListIds: [],
        sharedSubnetInstanceCount: null,
        note: i.note,
        createdAt: i.createdAt,
        lastError: i.lastError,
        anomaly: i.anomaly,
        busy: i.busy
      }
    })
})

/** 应用顶栏全局账号/区域范围筛选 */
const scopedAccounts = computed(() =>
  allAccounts.value.filter(a =>
    (state.accountFilter.size === 0 || state.accountFilter.has(a.id)) &&
    (state.regionFilter.size === 0 || a.regions.some(r => state.regionFilter.has(r)))
  )
)

const scopedAccountMap = computed(() => new Map(scopedAccounts.value.map(a => [a.id, a])))

const scopedInstances = computed(() =>
  allInstances.value.filter(i =>
    (state.accountFilter.size === 0 || state.accountFilter.has(i.accountId)) &&
    (state.regionFilter.size === 0 || state.regionFilter.has(i.region))
  )
)

const booting = computed(() =>
  (state.loading || (summaryLoading.value && !summary.value)) && allAccounts.value.length === 0
)
const isZeroAccounts = computed(() => !booting.value && allAccounts.value.length === 0)

/* ---------- 2. 0 账号首次上手引导 ---------- */

const onboardingSteps = computed(() => [
  {
    step: '1',
    icon: 'tabler:key',
    title: isEn.value ? 'Connect an OCI Account' : '接入 OCI 账号',
    desc: isEn.value
      ? 'Paste ~/.oci/config (multi-profile supported) & PEM private key with automated permission check.'
      : '整段粘贴 ~/.oci/config（支持多配置段切换）与 API 私钥，自动识别区域并体检权限。'
  },
  {
    step: '2',
    icon: 'tabler:refresh',
    title: isEn.value ? 'Auto-Sync Instances & Quotas' : '自动同步实例与配额',
    desc: isEn.value
      ? 'Aggregates cross-account instances, Always Free ARM/block quotas, and 10 TB monthly egress.'
      : '自动拉取跨账号实例状态、永久免费 ARM/块存储配额及 10 TB 出站流量趋势。'
  },
  {
    step: '3',
    icon: 'tabler:radar-2',
    title: isEn.value ? 'Configure Hunt, Alerts & MCP' : '配置抢机、通知与 MCP',
    desc: isEn.value
      ? 'Enable repeatable capacity hunting, firewall allow-all, IP rotation/DDNS, Telegram Bot or MCP.'
      : '按需开启同配置连抢多台、一键防火墙放行、自动换 IP / DDNS、Telegram 告警或 MCP 接入。'
  }
])

/* ---------- 3. 可折叠「全局配额与资源总览」 ---------- */

const OVERVIEW_STORAGE = 'cfoci-wb-overview-open'
function loadBool(key: string, fallback: boolean): boolean {
  const raw = safeStorageGetNullable(key)
  if (raw === '0') return false
  if (raw === '1') return true
  return fallback
}
const overviewOpen = ref(loadBool(OVERVIEW_STORAGE, true))
function toggleOverview() {
  overviewOpen.value = !overviewOpen.value
  safeStorageSet(OVERVIEW_STORAGE, overviewOpen.value ? '1' : '0')
}

const kpiStats = computed(() => {
  const accts = scopedAccounts.value
  const insts = scopedInstances.value
  const running = insts.filter(i => i.state === 'RUNNING').length
  const stopped = insts.filter(i => i.state === 'STOPPED').length
  const errorAccts = accts.filter(a => a.status === 'error').length
  const remArmOcpu = accts.reduce((s, a) => s + (a.remainingArmOcpu ?? 0), 0)
  const remArmMem = accts.reduce((s, a) => s + (a.remainingArmMemGb ?? 0), 0)
  const remAmd = accts.reduce((s, a) => s + (a.remainingAmdMicro ?? 0), 0)
  const remDisk = accts.reduce((s, a) => s + (a.remainingFreeDiskGb ?? 0), 0)
  const idleDisk = accts.reduce((s, a) => s + (a.idleVolumeGb ?? 0), 0)
  const anyEgress = accts.some(a => a.monthlyEgressGb !== null)
  const totalEgressGb = anyEgress ? accts.reduce((s, a) => s + (a.monthlyEgressGb ?? 0), 0) : null
  const anyQuota = accts.some(a => a.remainingArmOcpu !== null || a.remainingAmdMicro !== null)
  return {
    accountCount: accts.length,
    errorAccts,
    totalInstances: insts.length,
    running,
    stopped,
    remArmOcpu,
    remArmMem,
    remAmd,
    remDisk,
    idleDisk,
    totalEgressGb,
    anyQuota
  }
})

/* ---------- 4. 视图模式（URL 持久化） + 搜索 + 状态单选 + 多维排序 ---------- */

type ViewMode = 'grouped' | 'flat'
const viewMode = ref<ViewMode>(route.query.view === 'flat' ? 'flat' : 'grouped')
watch(() => route.query.view, (v) => {
  const next: ViewMode = v === 'flat' ? 'flat' : 'grouped'
  if (viewMode.value !== next) viewMode.value = next
})
function setViewMode(val: string | number | boolean) {
  const next: ViewMode = val === 'flat' ? 'flat' : 'grouped'
  if (next === viewMode.value) return
  pulseTabSwitch()
  viewMode.value = next
  const nextQuery = { ...route.query }
  if (next === 'flat') nextQuery.view = 'flat'
  else delete nextQuery.view
  void router.replace({ path: route.path, query: nextQuery })
}

const searchQuery = ref('')
const {
  debounced: debouncedSearch,
  onCompositionStart: onSearchCompositionStart,
  onCompositionEnd: onSearchCompositionEnd
} = useDebouncedRef(searchQuery, 180)
const statusFilter = ref<WorkspaceStatusFilter>('all')
const sortKey = ref<WorkspaceSortKey>('default')
const sortDir = ref<WorkspaceSortDir>('desc')

const viewOptions = computed(() => [
  { value: 'grouped', label: isEn.value ? 'By Account' : '按账号分组' },
  { value: 'flat', label: isEn.value ? 'Flat Table' : '实例平铺' }
])

const statusOptions = computed(() => [
  { value: 'all', label: isEn.value ? 'All' : '全部' },
  { value: 'running', label: isEn.value ? 'Running' : '运行中' },
  { value: 'stopped', label: isEn.value ? 'Stopped' : '已停止' }
])

const sortPills = computed<Array<{ key: WorkspaceSortKey; label: string }>>(() => [
  { key: 'default', label: isEn.value ? 'Default' : '默认' },
  { key: 'egress', label: isEn.value ? 'Monthly Egress' : '已用流量' },
  { key: 'disk', label: isEn.value ? 'Instance Disk' : '实例磁盘' },
  { key: 'remainingDisk', label: isEn.value ? 'Free Disk Left' : '剩余可用磁盘' },
  { key: 'remainingCores', label: isEn.value ? 'Free Cores Left' : '剩余可用核心' },
  { key: 'shape', label: isEn.value ? 'Spec / Cores' : '实例规格' }
])

function pickSort(key: WorkspaceSortKey) {
  if (key === 'default') {
    sortKey.value = 'default'
    sortDir.value = 'desc'
    flatPage.value = 1
    return
  }
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'desc' ? 'asc' : 'desc'
  } else {
    sortKey.value = key
    sortDir.value = 'desc'
  }
  flatPage.value = 1
}

/* ---------- 5. 过滤、分组、平铺排序与分页 ---------- */

const filteredInstances = computed(() =>
  scopedInstances.value.filter(inst =>
    matchesStatusFilter(inst.state, statusFilter.value) &&
    matchesWorkspaceSearch(inst, scopedAccountMap.value.get(inst.accountId), debouncedSearch.value)
  )
)

const groupedBuckets = computed(() => {
  const allByAccount = new Map<string, WorkspaceInstanceModel[]>()
  for (const inst of scopedInstances.value) {
    const arr = allByAccount.get(inst.accountId)
    if (arr) arr.push(inst)
    else allByAccount.set(inst.accountId, [inst])
  }
  const matchedAccounts = scopedAccounts.value.filter(acc => {
    if (!debouncedSearch.value.trim() && statusFilter.value === 'all') return true
    const accAll = allByAccount.get(acc.id) ?? []
    if (statusFilter.value !== 'all') {
      return filteredInstances.value.some(i => i.accountId === acc.id)
    }
    return matchesAccountSearch(acc, accAll, debouncedSearch.value)
  })
  return groupAndSortAccounts(matchedAccounts, filteredInstances.value, sortKey.value, sortDir.value)
})

const sortedFlatInstances = computed(() =>
  sortWorkspaceInstances(filteredInstances.value, scopedAccountMap.value, sortKey.value, sortDir.value)
)

const flatPage = ref(1)
const flatPageSize = ref<number>(20)
const accountFilterKey = computed(() => [...state.accountFilter].sort().join(','))
const regionFilterKey = computed(() => [...state.regionFilter].sort().join(','))
watch([debouncedSearch, statusFilter, accountFilterKey, regionFilterKey], () => {
  flatPage.value = 1
})

const flatSlice = computed(() =>
  paginateItems(sortedFlatInstances.value, flatPage.value, flatPageSize.value)
)
watch(() => flatSlice.value.page, (clamped) => {
  if (flatPage.value !== clamped) flatPage.value = clamped
})

function onPageSizeChange(size: number) {
  flatPageSize.value = size
  flatPage.value = 1
}

/* ---------- 6. 账号卡片折叠态 ---------- */

const collapsedAccounts = reactive<Record<string, boolean>>({})
function isAccountExpanded(id: string): boolean {
  return !collapsedAccounts[id]
}
function toggleAccountCard(id: string) {
  collapsedAccounts[id] = !collapsedAccounts[id]
}

/* ---------- 7. 锁表头与列宽拖拽（账号内嵌 6 列 + 平铺表） ---------- */

const SUBTABLE_KEY = 'cfoci-cols.v3.account-subtable'
const SUBTABLE_COLS: ResizableColumnDef[] = [
  { key: 'instance', labelZh: '实例与区域', labelEn: 'Instance & AD', defaultWidth: 220, minWidth: 150, maxWidth: 420, resizable: true, fixed: true },
  { key: 'status', labelZh: '状态', labelEn: 'Status', defaultWidth: 94, minWidth: 84, maxWidth: 160, resizable: true, fixed: true },
  { key: 'spec', labelZh: '规格与磁盘', labelEn: 'Shape & Disk', defaultWidth: 150, minWidth: 124, maxWidth: 260, resizable: true },
  { key: 'ip', labelZh: '公网 IP', labelEn: 'Public IP', defaultWidth: 148, minWidth: 124, maxWidth: 320, resizable: true },
  { key: 'egress', labelZh: '本月流量', labelEn: 'Monthly Egress', defaultWidth: 98, minWidth: 84, maxWidth: 190, align: 'right', resizable: true, sortKey: 'egress' },
  { key: 'actions', labelZh: '操作', labelEn: 'Actions', defaultWidth: 264, minWidth: 256, maxWidth: 340, align: 'right', resizable: false, fixed: true }
]
const subWidths = ref<Record<string, number>>(loadPersistedWidths(SUBTABLE_KEY, SUBTABLE_COLS))
const subGridTemplate = computed(() => buildGridTemplate(SUBTABLE_COLS, subWidths.value, new Set(['instance'])))
const subMinWidth = computed(() => computeTotalMinWidth(SUBTABLE_COLS, subWidths.value))

const FLATTABLE_KEY = 'cfoci-cols.v3.flat-table'
const FLATTABLE_COLS: ResizableColumnDef[] = [
  { key: 'accountInstance', labelZh: '账号与实例', labelEn: 'Account & Instance', defaultWidth: 226, minWidth: 180, maxWidth: 460, resizable: true, fixed: true },
  { key: 'status', labelZh: '状态', labelEn: 'Status', defaultWidth: 94, minWidth: 84, maxWidth: 160, resizable: true, fixed: true },
  { key: 'spec', labelZh: '规格与磁盘', labelEn: 'Shape & Disk', defaultWidth: 134, minWidth: 118, maxWidth: 240, resizable: true, sortKey: 'shape' },
  { key: 'ip', labelZh: '公网 IP', labelEn: 'Public IP', defaultWidth: 146, minWidth: 124, maxWidth: 320, resizable: true },
  { key: 'egress', labelZh: '本月流量', labelEn: 'Monthly Egress', defaultWidth: 96, minWidth: 82, maxWidth: 180, align: 'right', resizable: true, sortKey: 'egress' },
  { key: 'accountQuota', labelZh: '账号剩余额度', labelEn: 'Account Quota Left', defaultWidth: 148, minWidth: 132, maxWidth: 260, align: 'right', resizable: true, sortKey: 'remainingDisk' },
  { key: 'actions', labelZh: '操作', labelEn: 'Actions', defaultWidth: 264, minWidth: 256, maxWidth: 340, align: 'right', resizable: false, fixed: true }
]
const flatWidths = ref<Record<string, number>>(loadPersistedWidths(FLATTABLE_KEY, FLATTABLE_COLS))

/* 平铺表分体吸顶表头：双向钳位同步横滚 scrollLeft（免疫 WebKit 负回弹） */
const flatHeadScrollRef = ref<HTMLElement | null>(null)
const flatBodyScrollRef = ref<HTMLElement | null>(null)
let flatSyncingFrom: 'head' | 'body' | null = null

function syncFlatScroll(source: 'head' | 'body') {
  if (flatSyncingFrom && flatSyncingFrom !== source) return
  const src = source === 'head' ? flatHeadScrollRef.value : flatBodyScrollRef.value
  const dst = source === 'head' ? flatBodyScrollRef.value : flatHeadScrollRef.value
  if (!src || !dst) return
  const maxSrc = Math.max(0, src.scrollWidth - src.clientWidth)
  const clamped = Math.max(0, Math.min(src.scrollLeft, maxSrc))
  const maxDst = Math.max(0, dst.scrollWidth - dst.clientWidth)
  const target = Math.max(0, Math.min(clamped, maxDst))
  if (Math.abs(dst.scrollLeft - target) < 1) return
  flatSyncingFrom = source
  dst.scrollLeft = target
  requestAnimationFrame(() => {
    if (flatSyncingFrom === source) flatSyncingFrom = null
  })
}

/* 平铺表列设置 & 按需批量操作 */
const FLAT_HIDDEN_KEY = 'cfoci-cols.v3.flat-hidden'
const hiddenFlatCols = ref<Set<string>>(loadHiddenSet())
function loadHiddenSet(): Set<string> {
  try {
    const raw = safeStorageGetNullable(FLAT_HIDDEN_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? new Set(arr.filter((x: unknown) => typeof x === 'string')) : new Set()
  } catch {
    return new Set()
  }
}
const colPickerOpen = ref(false)
const colPickerWrapRef = ref<HTMLElement | null>(null)
const batchMode = ref(false)
const bulkBusy = ref<'' | 'start' | 'stop' | 'restart'>('')

async function runBulkAction(action: 'start' | 'stop' | 'restart') {
  if (bulkBusy.value || state.selection.size === 0) return
  bulkBusy.value = action
  try {
    await bulk(action)
  } finally {
    bulkBusy.value = ''
  }
}

function isAccountCredentialBroken(acc: WorkspaceAccountModel): boolean {
  return acc.status === 'error' || Boolean(acc.accountMayBeInvalid)
}

useOverlayStack({
  active: colPickerOpen,
  getContainer: () => colPickerWrapRef.value,
  onEscape: () => { colPickerOpen.value = false },
  trapFocus: false,
  restoreFocus: true,
  lockBackground: false
})

function onColPickerOutside(e: PointerEvent) {
  if (!colPickerOpen.value) return
  const target = e.target as Node | null
  if (target && colPickerWrapRef.value?.contains(target)) return
  colPickerOpen.value = false
}

watch(colPickerOpen, (open) => {
  if (typeof document === 'undefined') return
  if (open) document.addEventListener('pointerdown', onColPickerOutside, true)
  else document.removeEventListener('pointerdown', onColPickerOutside, true)
})

function toggleFlatCol(key: string) {
  const next = new Set(hiddenFlatCols.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  hiddenFlatCols.value = next
  safeStorageSet(FLAT_HIDDEN_KEY, JSON.stringify([...next]))
}

function resetFlatCols() {
  hiddenFlatCols.value = new Set()
  flatWidths.value = {}
  safeStorageSet(FLAT_HIDDEN_KEY, '[]')
  savePersistedWidths(FLATTABLE_KEY, {})
}

const visibleFlatCols = computed(() =>
  FLATTABLE_COLS.filter(c => c.fixed || !hiddenFlatCols.value.has(c.key))
)
const flatGridTemplate = computed(() => {
  const base = buildGridTemplate(visibleFlatCols.value, flatWidths.value, new Set(['accountInstance']))
  return batchMode.value && state.options.allowBulk ? `40px ${base}` : base
})
const flatMinWidth = computed(() =>
  computeTotalMinWidth(visibleFlatCols.value, flatWidths.value) + (batchMode.value && state.options.allowBulk ? 40 : 0)
)

const allFlatPageSelected = computed(() =>
  flatSlice.value.items.length > 0 && flatSlice.value.items.every(i => state.selection.has(i.id))
)
function toggleSelectFlatPage() {
  if (allFlatPageSelected.value) {
    flatSlice.value.items.forEach(i => state.selection.delete(i.id))
  } else {
    flatSlice.value.items.forEach(i => state.selection.add(i.id))
  }
}
function toggleBatchMode() {
  if (batchMode.value) {
    batchMode.value = false
    state.selection.clear()
  } else if (state.options.allowBulk) {
    batchMode.value = true
  }
}

/* 拖拽调列宽通用处理（对齐 CFSMX NodeList） */
const resizingCol = ref('')
let dragCleanup: (() => void) | null = null

function stopResize() {
  if (dragCleanup) {
    dragCleanup()
    dragCleanup = null
  }
  resizingCol.value = ''
}

function startColResize(
  table: 'sub' | 'flat',
  col: ResizableColumnDef,
  event: PointerEvent
) {
  if (!col.resizable || event.button !== 0) return
  event.stopPropagation()
  event.preventDefault()
  stopResize()

  const headerCell = (event.currentTarget as HTMLElement | null)?.parentElement
  const startX = event.clientX
  const startW = headerCell ? Math.round(headerCell.getBoundingClientRect().width) : col.defaultWidth
  const widthsRef = table === 'sub' ? subWidths : flatWidths
  const storageKey = table === 'sub' ? SUBTABLE_KEY : FLATTABLE_KEY
  resizingCol.value = `${table}:${col.key}`

  let rafId = 0
  let pendingW = startW
  const apply = () => {
    rafId = 0
    const nextW = clampColWidth(col, pendingW)
    if (widthsRef.value[col.key] !== nextW) {
      widthsRef.value = { ...widthsRef.value, [col.key]: nextW }
    }
  }
  const onMove = (e: PointerEvent) => {
    pendingW = startW + (e.clientX - startX)
    if (!rafId) rafId = requestAnimationFrame(apply)
  }
  const onUp = () => {
    if (rafId) {
      cancelAnimationFrame(rafId)
      apply()
    }
    savePersistedWidths(storageKey, widthsRef.value)
    stopResize()
  }

  document.body.classList.add('is-col-resizing')
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)

  dragCleanup = () => {
    if (rafId) cancelAnimationFrame(rafId)
    document.body.classList.remove('is-col-resizing')
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
  }
}

function resetColWidth(table: 'sub' | 'flat', key: string) {
  const widthsRef = table === 'sub' ? subWidths : flatWidths
  const storageKey = table === 'sub' ? SUBTABLE_KEY : FLATTABLE_KEY
  if (!(key in widthsRef.value)) return
  const next = { ...widthsRef.value }
  delete next[key]
  widthsRef.value = next
  savePersistedWidths(storageKey, next)
}

onBeforeUnmount(() => {
  stopResize()
  if (typeof document !== 'undefined') {
    document.removeEventListener('pointerdown', onColPickerOutside, true)
  }
  if (batchMode.value) state.selection.clear()
})

/* ---------- 8. 实例行操作与展示辅助 ---------- */

function openFirewall(inst: WorkspaceInstanceModel) {
  openDrawer({
    kind: 'firewall',
    instanceId: inst.id,
    accountId: inst.accountId,
    region: inst.region,
    instanceName: inst.name,
    publicIp: inst.publicIp,
    securityListId: inst.securityListId,
    securityListName: inst.securityListName,
    sharedSubnetInstanceCount: inst.sharedSubnetInstanceCount
  })
}

function openCreateForAccount(acc: WorkspaceAccountModel, mode: 'now' | 'hunt') {
  openDrawer({
    kind: 'create-instance',
    defaultMode: mode,
    accountId: acc.id,
    region: acc.homeRegion,
    lockedAccount: true
  })
}

function openCreateForInstanceAccount(inst: WorkspaceInstanceModel) {
  openDrawer({
    kind: 'create-instance',
    defaultMode: 'now',
    accountId: inst.accountId,
    region: inst.region,
    lockedAccount: true
  })
}

async function copyIp(ip: string, label: 'IPv4' | 'IPv6' = 'IPv4') {
  if (!ip) return
  const ok = await copy(ip)
  toast({
    tone: ok ? 'success' : 'warning',
    title: ok
      ? (label === 'IPv6'
        ? (isEn.value ? 'IPv6 copied' : 'IPv6 地址已复制')
        : (isEn.value ? 'IP copied' : '公网 IP 已复制'))
      : (isEn.value ? 'Copy failed — please copy manually' : '复制失败，请手动复制')
  })
}

function ipv6Tooltip(ips: readonly string[]): string {
  const rendered = ips.map((ip) => (state.privacyMode ? mask(ip, 'ip') : ip)).join(', ')
  return isEn.value
    ? `Click to copy IPv6: ${rendered}`
    : `点击复制 IPv6：${rendered}`
}

function stateBadgeInfo(st: string): { label: string; tone: 'running' | 'stopped' | 'transition' | 'danger' } {
  if (st === 'RUNNING') return { label: isEn.value ? 'Running' : '运行中', tone: 'running' }
  if (st === 'STOPPED') return { label: isEn.value ? 'Stopped' : '已停止', tone: 'stopped' }
  const lifecycle = t.enums.lifecycle as Record<string, string>
  if (isTransitional(st)) return { label: lifecycle[st] || st, tone: 'transition' }
  return { label: lifecycle[st] || st, tone: 'danger' }
}

function portsPreview(inst: WorkspaceInstanceModel): string {
  if (!inst.openPorts.length) return ''
  if (inst.openPorts.includes('all')) return isEn.value ? 'All ports' : '全部端口'
  const shown = inst.openPorts.slice(0, 3).join(', ')
  return inst.openPorts.length > 3 ? `${shown} +${inst.openPorts.length - 3}` : shown
}

function firewallCountText(inst: WorkspaceInstanceModel): string {
  if (inst.openPorts.includes('all')) return 'ALL'
  if (inst.openPortsKnown) return String(inst.openPorts.length)
  return ''
}

function permChipText(acc: WorkspaceAccountModel): string {
  if (acc.permissions) {
    const total = acc.permissions.ok + acc.permissions.missing + acc.permissions.unknown
    if (total > 0) return isEn.value ? `Perms ${acc.permissions.ok}/${total}` : `权限 ${acc.permissions.ok}/${total}`
  }
  if (acc.permScore !== null) return isEn.value ? `Perms ${acc.permScore}%` : `权限 ${acc.permScore}%`
  return ''
}

function collapsedQuotaText(acc: WorkspaceAccountModel): string {
  const parts: string[] = []
  if (acc.remainingArmOcpu !== null || acc.remainingArmMemGb !== null) {
    parts.push(`ARM ${acc.remainingArmOcpu ?? '—'}C/${acc.remainingArmMemGb ?? '—'}G`)
  }
  if (acc.remainingAmdMicro !== null) {
    parts.push(`AMD ${acc.remainingAmdMicro}${isEn.value ? '' : '台'}`)
  }
  if (acc.remainingFreeDiskGb !== null) {
    parts.push(`${acc.remainingFreeDiskGb}GB${isEn.value ? ' disk' : ' 盘'}`)
  }
  if (acc.monthlyEgressGb !== null) {
    parts.push(`${formatEgressGb(acc.monthlyEgressGb)}/10TB`)
  }
  return parts.length ? `${isEn.value ? 'Left ' : '剩 '}${parts.join(' · ')}` : ''
}
</script>

<template>
  <div class="page space-y-4">
    <LoadingBar :active="(state.loading || summaryLoading) && !booting" />

    <!-- 骨架屏（首次加载中） -->
    <template v-if="booting">
      <div class="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-busy="true">
        <div v-for="n in 4" :key="n" class="card card-pad space-y-2.5">
          <span class="skeleton block h-3 w-20" />
          <span class="skeleton block h-7 w-28" />
          <span class="skeleton block h-3 w-24" />
        </div>
      </div>
      <div class="card card-pad space-y-3" aria-busy="true">
        <span class="skeleton block h-5 w-48" />
        <span class="skeleton block h-10 w-full" />
        <span class="skeleton block h-10 w-full" />
      </div>
    </template>

    <!-- 0 账号首次上手引导：全屏唯一 Primary CTA，320×568 与 844×390 免滚动可见 -->
    <section
      v-else-if="isZeroAccounts"
      data-zero-account-onboarding
      class="card onboard reveal"
    >
      <div class="onboard__hero">
        <div class="onboard__intro">
          <h1 class="onboard__title">
            {{ isEn ? 'Connect your first Oracle Cloud account' : '接入你的首个 Oracle Cloud 账号' }}
          </h1>
          <p class="onboard__desc">
            {{ isEn
              ? 'Paste ~/.oci/config & PEM key to unlock multi-account quota tracking, firewall allow-all, repeatable hunting, and MCP.'
              : '尚未接入 OCI 账号。粘贴 ~/.oci/config 与 API 私钥，即可开启账号优先工作台、一键防火墙放行、同配置连抢多台与 MCP。' }}
          </p>
        </div>
        <div class="onboard__cta">
          <button
            type="button"
            data-onboarding-primary-cta
            class="btn btn--primary onboard__btn"
            @click="openDrawer({ kind: 'add-account' })"
          >
            <Icon icon="tabler:plus" width="16" height="16" />
            <span>{{ isEn ? 'Connect First OCI Account' : '接入首个 OCI 账号' }}</span>
          </button>
        </div>
      </div>

      <ol class="onboard__steps">
        <li v-for="item in onboardingSteps" :key="item.step" class="onboard__step">
          <span class="onboard__step-num mono">{{ item.step }}</span>
          <div class="min-w-0 flex-1">
            <div class="onboard__step-title">
              <Icon :icon="item.icon" width="15" height="15" class="shrink-0 text-primary" />
              <span>{{ item.title }}</span>
            </div>
            <p class="onboard__step-desc">{{ item.desc }}</p>
          </div>
        </li>
      </ol>
    </section>

    <!-- 正常多账号工作台 -->
    <template v-else>
      <h1 class="sr-only">{{ isEn ? 'Accounts & Fleet Workbench' : '账号与机器工作台' }}</h1>

      <!-- 1. 可折叠「全局配额与资源总览」大容器（CSS Grid 0fr -> 1fr 平滑折叠） -->
      <section data-global-overview class="card overflow-clip bg-clip-padding">
        <div class="flex flex-nowrap items-center justify-between gap-2 px-3 py-2 sm:px-4 sm:py-3">
          <button
            type="button"
            class="wb-overview-trigger flex min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden border-0 bg-transparent p-0 text-left text-foreground"
            :aria-expanded="overviewOpen"
            aria-controls="wb-overview-body"
            @click="toggleOverview"
          >
            <Icon icon="tabler:layout-grid" width="16" height="16" class="shrink-0 text-primary" />
            <span class="min-w-0 truncate text-sm font-semibold">
              {{ isEn ? 'Global Quota & Resource Overview' : '全局配额与资源总览' }}
            </span>
            <span class="wb-overview-count mono shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
              {{ isEn ? `${kpiStats.accountCount} accts` : `${kpiStats.accountCount} 账号` }}
            </span>
            <span
              v-if="!overviewOpen"
              data-overview-collapsed-summary
              class="mono hidden min-w-0 truncate text-xs text-muted-foreground sm:inline tabular-nums"
            >
              · {{ kpiStats.running }}/{{ kpiStats.totalInstances }} {{ isEn ? 'running' : '运行中' }}
              <template v-if="kpiStats.anyQuota"> · ARM {{ kpiStats.remArmOcpu }}C/{{ kpiStats.remArmMem }}G · {{ kpiStats.remDisk }}GB</template>
              <template v-if="kpiStats.totalEgressGb !== null"> · {{ formatEgressGb(kpiStats.totalEgressGb) }}</template>
            </span>
          </button>

          <button
            type="button"
            data-overview-toggle
            class="btn btn--xs shrink-0 whitespace-nowrap"
            :aria-expanded="overviewOpen"
            aria-controls="wb-overview-body"
            @click="toggleOverview"
          >
            <Icon icon="tabler:chevron-down" width="14" height="14" class="cf-chevron" :class="{ 'is-up': overviewOpen }" />
            <span>{{ overviewOpen ? (isEn ? 'Collapse' : '收起概览') : (isEn ? 'Expand' : '展开概览') }}</span>
          </button>
        </div>

        <div id="wb-overview-body" class="wb-fold" :class="{ 'is-open': overviewOpen }" :inert="!overviewOpen">
          <div class="min-h-0 overflow-hidden">
            <div class="space-y-3 border-t border-border px-4 py-3.5">
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <article class="kpi-tile">
                  <div class="kpi-tile__head">
                    <span>{{ isEn ? 'Connected Accounts' : '已接入账号' }}</span>
                    <Icon icon="tabler:cloud" width="15" height="15" class="text-primary" />
                  </div>
                  <div class="kpi-tile__val mono tabular-nums">
                    {{ kpiStats.accountCount }}
                    <span class="kpi-tile__sub" :class="kpiStats.errorAccts > 0 ? 'text-destructive' : 'text-primary'">
                      {{ kpiStats.errorAccts > 0
                        ? (isEn ? `${kpiStats.errorAccts} error` : `${kpiStats.errorAccts} 异常`)
                        : (isEn ? 'All online' : '全部在线') }}
                    </span>
                  </div>
                </article>

                <article class="kpi-tile">
                  <div class="kpi-tile__head">
                    <span>{{ isEn ? 'Running Instances' : '运行中实例' }}</span>
                    <Icon icon="tabler:server-2" width="15" height="15" class="text-primary" />
                  </div>
                  <div class="kpi-tile__val mono tabular-nums">
                    <span class="text-primary">{{ kpiStats.running }}</span>
                    <span class="text-muted-foreground"> / {{ kpiStats.totalInstances }}</span>
                    <span class="kpi-tile__sub text-muted-foreground">
                      {{ isEn ? `${kpiStats.stopped} stopped` : `${kpiStats.stopped} 停机` }}
                    </span>
                  </div>
                </article>

                <article class="kpi-tile">
                  <div class="kpi-tile__head">
                    <span>{{ isEn ? 'Free Tier Headroom' : '免费可建总余量' }}</span>
                    <Icon icon="tabler:bolt" width="15" height="15" class="text-primary" />
                  </div>
                  <div class="kpi-tile__val kpi-tile__val--sm mono tabular-nums">
                    <template v-if="kpiStats.anyQuota">
                      {{ kpiStats.remArmOcpu }} ARM{{ isEn ? 'C' : '核' }} · {{ kpiStats.remArmMem }}GB · {{ kpiStats.remAmd }} AMD
                    </template>
                    <template v-else>—</template>
                  </div>
                  <div class="kpi-tile__foot mono tabular-nums">
                    {{ isEn ? `Disk left ${kpiStats.remDisk} GB` : `免费盘剩余 ${kpiStats.remDisk} GB` }}
                    <template v-if="kpiStats.idleDisk > 0">
                      · {{ isEn ? `${kpiStats.idleDisk} GB idle` : `含 ${kpiStats.idleDisk} GB 闲置卷` }}
                    </template>
                  </div>
                </article>

                <article class="kpi-tile">
                  <div class="kpi-tile__head">
                    <span>{{ isEn ? 'Monthly Egress Traffic' : '本月总出站流量' }}</span>
                    <Icon icon="tabler:trending-up" width="15" height="15" class="text-primary" />
                  </div>
                  <div class="kpi-tile__val mono tabular-nums">
                    {{ formatEgressGb(kpiStats.totalEgressGb) }}
                    <span class="kpi-tile__sub text-muted-foreground">
                      {{ isEn ? '10 TB / acct free' : '单号 10 TB 免费' }}
                    </span>
                  </div>
                </article>
              </div>

              <RefreshControlBar
                storage-key="cfoci-wb-refresh-sec"
                :default-interval-sec="0"
                :updated-at="summaryUpdatedAt"
                :cached="summaryCached"
                :sync-state="summarySyncState"
                :cooldown-sec="summaryCooldownSec"
                :cooldown-until="summaryCooldownUntil"
                :partial-cooldown-count="partialCooldownCount"
                :rate-limited="summaryRateLimited"
                :warning-text="summaryWarningText"
                :loading="summaryLoading"
                @refresh="force => fetchSummary(force)"
              />
            </div>
          </div>
        </div>
      </section>

      <p v-if="summaryError" role="alert" class="m-0 rounded-xl border border-warning/40 bg-warning/10 px-4 py-2.5 text-xs text-warning">
        {{ summaryError }}
      </p>

      <!-- 2. 统一工具栏：搜索 + 分组/平铺切换 + 状态单选 + 隐私脱敏 + 多维排序条 -->
      <section class="card space-y-3 p-3.5">
        <div class="flex flex-wrap items-center gap-2">
          <!-- 实时搜索 -->
          <div class="relative min-w-[200px] flex-1">
            <Icon icon="tabler:search" width="15" height="15" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              v-model="searchQuery"
              type="text"
              data-workspace-search
              class="input w-full !pl-9 !pr-8"
              :placeholder="isEn ? 'Search instance, public IP, account, region, port (e.g. 443)…' : '搜索机器名 / 公网 IP / 账号 / 区域 / 端口（如 443）'"
              :aria-label="isEn ? 'Search instances and accounts' : '搜索机器名、IP、账号、区域或端口'"
              @compositionstart="onSearchCompositionStart"
              @compositionend="onSearchCompositionEnd"
            >
            <button
              v-if="searchQuery"
              type="button"
              class="wb-search-clear absolute right-2 top-1/2 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
              :aria-label="t.common.close"
              @click="searchQuery = ''"
            >
              <Icon icon="tabler:x" width="13" height="13" />
            </button>
          </div>

          <!-- 抬升分段切换器：按账号分组 | 实例平铺 -->
          <SegmentedControl
            data-view-switch
            :model-value="viewMode"
            :options="viewOptions"
            :aria-label="isEn ? 'Workspace view mode' : '工作台视图切换'"
            @update:model-value="setViewMode"
          />

          <!-- 状态筛选：行内 Radio（全部 / 运行中 / 已停止） -->
          <SegmentedControl
            data-status-filter
            :model-value="statusFilter"
            :options="statusOptions"
            :aria-label="isEn ? 'Instance status filter' : '实例状态筛选'"
            @update:model-value="v => statusFilter = v as WorkspaceStatusFilter"
          />

          <!-- 隐私脱敏一键开关 -->
          <button
            type="button"
            data-wb-privacy-btn
            class="pill whitespace-nowrap"
            :class="{ 'is-active': !state.privacyMode }"
            :aria-pressed="!state.privacyMode"
            @click="state.privacyMode = !state.privacyMode"
          >
            <Icon :icon="state.privacyMode ? 'tabler:eye-off' : 'tabler:eye'" width="14" height="14" />
            <span>{{ state.privacyMode ? (isEn ? 'Show IP' : '显示 IP') : (isEn ? 'Hide IP' : '隐藏 IP') }}</span>
          </button>

          <!-- 平铺模式：列设置 + 按需批量操作 -->
          <template v-if="viewMode === 'flat' && !isMobile">
            <div ref="colPickerWrapRef" class="relative">
              <button
                type="button"
                class="btn btn--sm whitespace-nowrap"
                :aria-expanded="colPickerOpen"
                @click="colPickerOpen = !colPickerOpen"
              >
                <Icon icon="tabler:columns-3" width="14" height="14" />
                <span>{{ isEn ? 'Columns' : '列设置' }}</span>
              </button>
              <div
                v-if="colPickerOpen"
                class="absolute right-0 top-10 z-30 w-52 space-y-1.5 rounded-xl border border-border bg-popover p-2.5 shadow-xl"
              >
                <div class="flex items-center justify-between border-b border-border pb-1.5 text-xs font-semibold">
                  <span>{{ isEn ? 'Visible Columns' : '列显示控制' }}</span>
                  <button type="button" class="cursor-pointer border-0 bg-transparent text-xs text-primary hover:underline" @click="resetFlatCols">
                    {{ isEn ? 'Reset' : '复位' }}
                  </button>
                </div>
                <div v-for="col in FLATTABLE_COLS.filter(c => !c.fixed)" :key="col.key" class="py-0.5">
                  <Checkbox
                    :checked="!hiddenFlatCols.has(col.key)"
                    :label="isEn ? col.labelEn : col.labelZh"
                    @change="toggleFlatCol(col.key)"
                  />
                </div>
              </div>
            </div>

            <button
              v-if="state.options.allowBulk"
              type="button"
              data-wb-batch-toggle
              class="btn btn--sm whitespace-nowrap"
              :class="batchMode ? 'border-primary bg-accent text-accent-foreground' : ''"
              :aria-pressed="batchMode"
              @click="toggleBatchMode"
            >
              <Icon icon="tabler:list-check" width="14" height="14" />
              <span>{{ batchMode ? (isEn ? 'Exit Batch' : '退出批量') : (isEn ? 'Batch Actions' : '批量操作') }}</span>
            </button>
          </template>
        </div>

        <!-- 多维排序条（激活态浅翡翠底+翡翠描边，绝不抢实心主 CTA） -->
        <div class="flex flex-wrap items-center gap-1.5" data-sort-bar>
          <span class="mr-1 text-xs font-medium text-muted-foreground">{{ isEn ? 'Sort:' : '排序：' }}</span>
          <button
            v-for="pill in sortPills"
            :key="pill.key"
            type="button"
            :data-sort-key="pill.key"
            class="sort-pill"
            :class="{ 'is-active': sortKey === pill.key }"
            :aria-pressed="sortKey === pill.key"
            @click="pickSort(pill.key)"
          >
            <span>{{ pill.label }}</span>
            <Icon
              v-if="sortKey === pill.key && pill.key !== 'default'"
              :icon="sortDir === 'desc' ? 'tabler:arrow-down' : 'tabler:arrow-up'"
              width="13"
              height="13"
            />
          </button>
          <span v-if="sortKey !== 'default'" class="ml-auto hidden text-xs text-muted-foreground sm:inline">
            {{ sortDir === 'desc' ? (isEn ? 'Descending (High → Low)' : '降序（高 → 低）') : (isEn ? 'Ascending (Low → High)' : '升序（低 → 高）') }}
          </span>
        </div>
      </section>

      <!-- ==================== 模式 A：按账号分组（默认，对齐 01 / 02 R2 设计标杆） ==================== -->
      <div v-if="viewMode === 'grouped'" class="space-y-3" data-grouped-view>
        <div v-if="groupedBuckets.length === 0" class="card">
          <EmptyState
            :title="isEn ? 'No matching accounts or instances' : '未匹配到符合条件的账号或实例'"
            :sub="isEn ? 'Try clearing search keywords or switching the status filter.' : '可清空搜索词或将状态筛选切回「全部」。'"
            :action-label="isEn ? 'Reset Filters' : '重置筛选'"
            @action="searchQuery = ''; statusFilter = 'all'"
          />
        </div>

        <article
          v-for="bucket in groupedBuckets"
          :key="bucket.account.id"
          data-account-card
          :data-account-id="bucket.account.id"
          class="card overflow-clip bg-clip-padding"
          :class="bucket.account.status === 'error' ? 'border-destructive/50' : ''"
        >
          <!-- 标题行：严格 flex-nowrap，右侧按钮永远固定在第一行右侧绝不折行 -->
          <header class="acct-head">
            <button
              type="button"
              class="acct-head__left"
              data-account-collapse-btn
              :aria-expanded="isAccountExpanded(bucket.account.id)"
              :aria-controls="`acct-body-${bucket.account.id}`"
              @click="toggleAccountCard(bucket.account.id)"
            >
              <Icon
                icon="tabler:chevron-right"
                width="16"
                height="16"
                class="cf-chevron shrink-0 text-muted-foreground"
                :class="{ 'is-open': isAccountExpanded(bucket.account.id) }"
              />
              <span class="acct-code mono" :style="{ '--ac': acctColor(bucket.account.colorIndex) }">
                <span class="acct-code__dot" />
                {{ bucket.account.code }}
              </span>
              <span class="acct-head__alias">{{ bucket.account.alias }}</span>
              <span class="acct-head__region mono">{{ bucket.account.homeRegion }}</span>
              <span class="acct-chip mono tabular-nums">
                {{ bucket.instances.length === 0
                  ? (isEn ? '0 VMs' : '0 台机器')
                  : (isEn ? `${bucket.runningCount}/${bucket.instances.length} running` : `${bucket.runningCount} 台运行中`) }}
              </span>
              <span
                v-if="permChipText(bucket.account)"
                data-account-perm-chip
                class="acct-chip acct-chip--ok acct-chip--perm hidden xl:inline-flex"
              >
                {{ permChipText(bucket.account) }}
              </span>
              <span v-if="bucket.account.activeHuntCount > 0" class="acct-chip acct-chip--hunt">
                <Icon icon="tabler:radar-2" width="12" height="12" />
                {{ isEn ? `Hunting (${bucket.account.activeHuntCount})` : `后台抢机中 (${bucket.account.activeHuntCount})` }}
              </span>
              <span
                v-if="!isAccountExpanded(bucket.account.id) && collapsedQuotaText(bucket.account)"
                data-collapsed-quota
                class="acct-chip acct-chip--summary mono hidden md:inline-flex"
                :title="collapsedQuotaText(bucket.account)"
              >
                <span class="block min-w-0 truncate">{{ collapsedQuotaText(bucket.account) }}</span>
              </span>
            </button>

            <div class="acct-head__actions" data-account-header-actions>
              <button
                type="button"
                data-account-refresh-btn
                class="btn btn--xs acct-refresh-btn whitespace-nowrap"
                :disabled="summaryLoading || accountCooldownSec(bucket.account) > 0"
                :aria-label="accountCooldownSec(bucket.account) > 0
                  ? (isEn ? `Refresh ${bucket.account.alias} (cooldown ${accountCooldownSec(bucket.account)}s)` : `刷新 ${bucket.account.alias}（冷却 ${accountCooldownSec(bucket.account)}s）`)
                  : (isEn ? `Refresh ${bucket.account.alias}` : `刷新账号 ${bucket.account.alias}`)"
                :title="accountCooldownSec(bucket.account) > 0
                  ? (isEn ? `Cooldown ${accountCooldownSec(bucket.account)}s remaining to avoid OCI rate limits` : `冷却 ${accountCooldownSec(bucket.account)}s · 为防止触发 OCI API 限流，两次主动刷新需间隔 45 秒`)
                  : (isEn ? 'Refresh this account only' : '仅刷新此账号（不影响其他账号）')"
                @click="refreshSingleAccount(bucket.account.id)"
              >
                <Icon
                  :icon="accountCooldownSec(bucket.account) > 0 ? 'tabler:clock-pause' : 'tabler:refresh'"
                  width="13"
                  height="13"
                  :class="refreshingAccountId === bucket.account.id ? 'animate-spin text-primary' : ''"
                />
              </button>
              <button
                type="button"
                class="btn btn--xs whitespace-nowrap"
                @click="openDrawer({ kind: 'account', id: bucket.account.id, tab: 'quota' })"
              >
                {{ isEn ? 'Quotas & Idle' : '额度与闲置' }}
              </button>
              <LockedControlGuard
                v-if="isAccountCredentialBroken(bucket.account)"
                data-account-broken-guard
                :locked="true"
                :block="false"
                :visible-reason="false"
                :reason="isEn ? 'Credentials error — fix credentials first before hunting or creating instances.' : '凭据异常，请先修复凭据后再操作'"
              >
                <div class="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    class="btn btn--xs whitespace-nowrap"
                    @click="openCreateForAccount(bucket.account, 'hunt')"
                  >
                    {{ isEn ? 'Loop Hunt' : '循环抢机' }}
                  </button>
                  <button
                    type="button"
                    class="btn btn--xs wb-create-btn whitespace-nowrap"
                    @click="openCreateForAccount(bucket.account, 'now')"
                  >
                    <Icon icon="tabler:plus" width="13" height="13" />
                    <span>{{ isEn ? 'Create VM' : '创建实例' }}</span>
                  </button>
                </div>
              </LockedControlGuard>
              <template v-else>
                <button
                  type="button"
                  class="btn btn--xs whitespace-nowrap"
                  @click="openCreateForAccount(bucket.account, 'hunt')"
                >
                  {{ isEn ? 'Loop Hunt' : '循环抢机' }}
                </button>
                <button
                  type="button"
                  class="btn btn--xs wb-create-btn whitespace-nowrap"
                  @click="openCreateForAccount(bucket.account, 'now')"
                >
                  <Icon icon="tabler:plus" width="13" height="13" />
                  <span>{{ isEn ? 'Create VM' : '创建实例' }}</span>
                </button>
              </template>
            </div>
          </header>

          <!-- 单账号 401 / 失效告警条（仅硬鉴权/凭据失效才标红，不拖垮其他账号） -->
          <div
            v-if="bucket.account.status === 'error' || bucket.account.lastError"
            role="alert"
            class="flex flex-wrap items-center justify-between gap-2 border-t border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            <span class="flex min-w-0 items-center gap-1.5">
              <Icon icon="tabler:alert-triangle" width="15" height="15" class="shrink-0" />
              <span class="truncate">
                {{ bucket.account.accountMayBeInvalid
                  ? (isEn ? 'Account may be invalid (401 auth failed)' : '账号可能已失效（401 认证失败）')
                  : (bucket.account.lastError || bucket.account.statusMessage || (isEn ? 'Account sync error' : '账号读取异常')) }}
              </span>
            </span>
            <button
              type="button"
              class="btn btn--xs btn--danger shrink-0"
              @click="openDrawer({ kind: 'account', id: bucket.account.id, tab: 'overview' })"
            >
              {{ isEn ? 'Check Credentials' : '检查凭据' }}
            </button>
          </div>

          <!-- 非鉴权类瞬时超时/限流或分批待补刷温和提示（绝不标红为账号异常，附带该账号专属刷新） -->
          <div
            v-else-if="bucket.account.syncWarning || bucket.account.pendingRefresh"
            :data-account-sync-warning="bucket.account.syncWarning ? '' : undefined"
            :data-account-pending-refresh="bucket.account.pendingRefresh ? '' : undefined"
            role="status"
            class="acct-warn-bar"
          >
            <span
              class="acct-warn-pill"
              :title="bucket.account.syncWarning || (isEn ? 'Pending staged batch refresh — click to refresh this account immediately.' : '多账号分批刷新保护中，当前沿用上次缓存，可点击右侧按钮单独补刷此账号。')"
            >
              <Icon
                :icon="bucket.account.syncWarning ? 'tabler:clock-exclamation' : 'tabler:clock-pause'"
                width="14"
                height="14"
                class="shrink-0"
              />
              <span class="min-w-0 truncate">
                {{ bucket.account.syncWarning || (isEn ? 'Pending refresh · Using cached snapshot to protect OCI quota' : '待补刷 · 分批刷新保护中，可点击右侧单独补刷') }}
              </span>
            </span>
            <button
              type="button"
              data-account-retry-btn
              class="btn btn--xs shrink-0 whitespace-nowrap"
              :disabled="summaryLoading || accountCooldownSec(bucket.account) > 0"
              :title="accountCooldownSec(bucket.account) > 0
                ? (isEn ? `Cooldown ${accountCooldownSec(bucket.account)}s remaining` : `冷却 ${accountCooldownSec(bucket.account)}s · 为防止触发 OCI API 限流，请稍后再试`)
                : (bucket.account.pendingRefresh && !bucket.account.syncWarning
                  ? (isEn ? 'Refresh this account now' : '立即单账号补刷')
                  : (isEn ? 'Retry refreshing this account only' : '仅重试刷新该账号'))"
              @click="refreshSingleAccount(bucket.account.id)"
            >
              <Icon
                :icon="accountCooldownSec(bucket.account) > 0 ? 'tabler:clock-pause' : 'tabler:refresh'"
                width="13"
                height="13"
                :class="refreshingAccountId === bucket.account.id ? 'animate-spin text-primary' : ''"
              />
              <span class="tabular-nums">
                {{ accountCooldownSec(bucket.account) > 0
                  ? (isEn ? `Cooldown ${accountCooldownSec(bucket.account)}s` : `冷却 ${accountCooldownSec(bucket.account)}s`)
                  : (bucket.account.pendingRefresh && !bucket.account.syncWarning
                    ? (isEn ? 'Refresh Account' : '立即补刷')
                    : (isEn ? 'Retry Refresh' : '重试刷新')) }}
              </span>
            </button>
          </div>

          <!-- 平滑折叠主体（CSS Grid 0fr -> 1fr + 收起 inert） -->
          <div
            :id="`acct-body-${bucket.account.id}`"
            class="wb-fold"
            :class="{ 'is-open': isAccountExpanded(bucket.account.id) }"
            :inert="!isAccountExpanded(bucket.account.id)"
          >
            <div class="min-h-0 overflow-hidden">
              <!-- 剩余可建额度灰条 -->
              <div class="quota-strip">
                <div class="quota-strip__items mono tabular-nums">
                  <span class="font-sans text-muted-foreground">{{ isEn ? 'Headroom:' : '剩余可建：' }}</span>
                  <span :class="{ 'is-highlight': sortKey === 'remainingCores' }">
                    ARM {{ bucket.account.remainingArmOcpu ?? '—' }}{{ isEn ? 'C' : '核' }}/{{ bucket.account.remainingArmMemGb ?? '—' }}GB
                  </span>
                  <span class="quota-sep">·</span>
                  <span>AMD {{ bucket.account.remainingAmdMicro ?? '—' }} {{ isEn ? 'VM' : '台' }}</span>
                  <span class="quota-sep">·</span>
                  <span :class="{ 'is-highlight': sortKey === 'remainingDisk' }">
                    {{ isEn ? 'Disk' : '剩余盘' }} {{ bucket.account.remainingFreeDiskGb ?? '—' }} GB
                  </span>
                  <span class="quota-sep">·</span>
                  <span :class="{ 'is-highlight': sortKey === 'egress' }">
                    {{ isEn ? 'Egress' : '月出站' }} {{ formatEgressGb(bucket.account.monthlyEgressGb) }}/10 TB
                  </span>
                  <template v-if="bucket.account.idleVolumeCount && bucket.account.idleVolumeCount > 0">
                    <span class="quota-sep">·</span>
                    <span class="text-warning">
                      {{ isEn ? `${bucket.account.idleVolumeGb}GB idle` : `闲置卷 ${bucket.account.idleVolumeGb}GB` }}
                    </span>
                  </template>
                </div>

                <span
                  class="creatable-badge"
                  :class="`is-${resolveCreatableBadge(bucket.account, locale).tone}`"
                >
                  {{ resolveCreatableBadge(bucket.account, locale).label }}
                </span>
              </div>

              <!-- 账号内嵌实例列表 -->
              <div v-if="bucket.instances.length === 0" class="px-4 py-5 text-center text-xs text-muted-foreground">
                {{ isEn ? 'No instances in this account matching current filters.' : '该账号下暂无符合当前筛选条件的实例。' }}
              </div>

              <!-- 桌面端：严格 6 列固定网格子表 + 锁表头 + 列宽拖拽 -->
              <div v-else-if="!isMobile" class="table-scroll wb-subtable-scroll" data-account-subtable>
                <div :style="{ minWidth: `${subMinWidth}px` }">
                  <div class="wb-thead wb-thead--sub-sticky" :style="{ gridTemplateColumns: subGridTemplate }">
                    <div
                      v-for="col in SUBTABLE_COLS"
                      :key="col.key"
                      :data-col="col.key"
                      class="wb-th"
                      :class="col.align === 'right' ? 'wb-th--end' : 'wb-th--start'"
                    >
                      <button
                        v-if="col.sortKey"
                        type="button"
                        class="wb-th__sort"
                        :class="{ 'is-on': sortKey === col.sortKey }"
                        @click="pickSort(col.sortKey)"
                      >
                        <span>{{ isEn ? col.labelEn : col.labelZh }}</span>
                        <Icon
                          v-if="sortKey === col.sortKey"
                          :icon="sortDir === 'desc' ? 'tabler:arrow-down' : 'tabler:arrow-up'"
                          width="13"
                          height="13"
                        />
                      </button>
                      <span v-else class="whitespace-nowrap">{{ isEn ? col.labelEn : col.labelZh }}</span>

                      <div
                        v-if="col.resizable"
                        role="separator"
                        aria-orientation="vertical"
                        :data-resize-handle="col.key"
                        :title="isEn ? 'Drag to resize, double-click to reset' : '拖拽调整列宽，双击复位默认宽度'"
                        class="cf-resize-handle"
                        :class="{ 'is-active': resizingCol === `sub:${col.key}` }"
                        @pointerdown="startColResize('sub', col, $event)"
                        @dblclick.stop="resetColWidth('sub', col.key)"
                      />
                    </div>
                  </div>

                  <div
                    v-for="inst in bucket.instances"
                    :key="inst.id"
                    data-instance-row
                    :data-instance-id="inst.id"
                    class="wb-trow"
                    :style="{ gridTemplateColumns: subGridTemplate }"
                  >
                    <!-- 1. 实例与区域 -->
                    <div class="wb-td wb-td--col">
                      <button
                        type="button"
                        class="wb-inst-name block w-full max-w-full min-w-0 truncate text-left"
                        @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'overview' })"
                      >
                        {{ inst.name }}
                      </button>
                      <span class="mono block w-full max-w-full min-w-0 truncate text-left text-xs text-muted-foreground">
                        {{ inst.ad || inst.region }}<template v-if="portsPreview(inst)"> · {{ isEn ? 'Ports' : '端口' }} {{ portsPreview(inst) }}</template>
                      </span>
                    </div>

                    <!-- 2. 状态（单行不换行） -->
                    <div class="wb-td">
                      <span class="status-pill" :class="`is-${stateBadgeInfo(inst.state).tone}`">
                        <span class="status-pill__dot" />
                        <span>{{ stateBadgeInfo(inst.state).label }}</span>
                      </span>
                    </div>

                    <!-- 3. 规格与磁盘 -->
                    <div class="wb-td wb-td--col mono tabular-nums">
                      <span class="block w-full max-w-full min-w-0 truncate text-left text-xs font-medium text-foreground" :class="{ 'text-primary': sortKey === 'shape' }">
                        {{ shortShapeName(inst.shape) }} {{ inst.ocpu }}C·{{ inst.memGb }}G
                      </span>
                      <span class="block w-full max-w-full min-w-0 truncate text-left text-xs text-muted-foreground" :class="{ 'text-primary font-semibold': sortKey === 'disk' }">
                        {{ inst.bootGb > 0 ? `${inst.bootGb}GB · VPU${inst.vpu}` : '—' }}
                      </span>
                    </div>

                    <!-- 4. 公网 IP（IPv4 + IPv6 双栈回显，不撑破列宽） -->
                    <div class="wb-td wb-td--col">
                      <button
                        v-if="inst.publicIp"
                        type="button"
                        class="wb-ip-chip mono"
                        :title="isEn ? 'Click to copy IP' : '点击复制公网 IP'"
                        @click="copyIp(inst.publicIp, 'IPv4')"
                      >
                        <span class="min-w-0 truncate"><MaskedText :value="inst.publicIp" kind="ip" /></span>
                        <Icon icon="tabler:copy" width="12" height="12" class="shrink-0 opacity-60" />
                      </button>
                      <button
                        v-if="inst.ipv6.length"
                        type="button"
                        data-inst-ipv6
                        class="wb-ip-chip wb-ip-chip--v6 mono"
                        :title="ipv6Tooltip(inst.ipv6)"
                        @click="copyIp(inst.ipv6[0]!, 'IPv6')"
                      >
                        <span class="wb-ip-v6-tag shrink-0">v6</span>
                        <span class="min-w-0 truncate"><MaskedText :value="inst.ipv6[0]!" kind="ip" /></span>
                        <span v-if="inst.ipv6.length > 1" class="wb-ip-v6-more shrink-0">+{{ inst.ipv6.length - 1 }}</span>
                        <Icon icon="tabler:copy" width="12" height="12" class="shrink-0 opacity-60" />
                      </button>
                      <span v-if="!inst.publicIp && !inst.ipv6.length" class="mono text-xs text-muted-foreground">—</span>
                    </div>

                    <!-- 5. 本月流量（右对齐 tabular-nums） -->
                    <div class="wb-td wb-td--end mono tabular-nums">
                      <span class="text-xs font-medium" :class="sortKey === 'egress' ? 'font-semibold text-primary' : 'text-foreground'">
                        {{ formatEgressGb(inst.monthlyEgressGb) }}
                      </span>
                    </div>

                    <!-- 6. 操作列（固定宽度、严格单行不折行零跳动） -->
                    <div class="wb-td wb-td--end" data-row-actions>
                      <div class="wb-acts">
                        <button type="button" class="wb-act-btn" :class="{ 'is-en': isEn }" data-btn-firewall @click="openFirewall(inst)">
                          {{ isEn ? 'Firewall' : '防火墙' }}<span v-if="firewallCountText(inst)" class="mono">({{ firewallCountText(inst) }})</span>
                        </button>
                        <button
                          type="button"
                          class="wb-act-btn"
                          @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'storage' })"
                        >
                          {{ isEn ? 'Resize' : '改配' }}
                        </button>
                        <button
                          type="button"
                          class="wb-act-btn"
                          @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'network' })"
                        >
                          {{ isEn ? 'IP' : '换 IP' }}
                        </button>
                        <InstanceMoreMenu :instance="inst" />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 窄屏（<=767px）：高可读摘要卡，零横向溢出 -->
              <div v-else class="divide-y divide-border">
                <div v-for="inst in bucket.instances" :key="inst.id" class="space-y-2 p-3.5">
                  <div class="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      class="wb-inst-name min-w-0 truncate text-left"
                      @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'overview' })"
                    >
                      {{ inst.name }}
                    </button>
                    <span class="status-pill shrink-0" :class="`is-${stateBadgeInfo(inst.state).tone}`">
                      <span class="status-pill__dot" />
                      <span>{{ stateBadgeInfo(inst.state).label }}</span>
                    </span>
                  </div>
                  <div class="flex flex-wrap items-center gap-x-3 gap-y-1 mono text-xs text-muted-foreground tabular-nums">
                    <span>{{ shortShapeName(inst.shape) }} {{ inst.ocpu }}C·{{ inst.memGb }}G</span>
                    <span v-if="inst.bootGb > 0">{{ inst.bootGb }}GB</span>
                    <span>{{ formatEgressGb(inst.monthlyEgressGb) }}</span>
                  </div>
                  <div v-if="inst.publicIp || inst.ipv6.length" class="flex flex-wrap items-center gap-2">
                    <button v-if="inst.publicIp" type="button" class="wb-ip-chip mono min-h-[44px]" @click="copyIp(inst.publicIp, 'IPv4')">
                      <span class="min-w-0 truncate"><MaskedText :value="inst.publicIp" kind="ip" /></span>
                      <Icon icon="tabler:copy" width="13" height="13" class="shrink-0" />
                    </button>
                    <button
                      v-if="inst.ipv6.length"
                      type="button"
                      data-inst-ipv6
                      class="wb-ip-chip wb-ip-chip--v6 mono min-h-[44px]"
                      :title="ipv6Tooltip(inst.ipv6)"
                      @click="copyIp(inst.ipv6[0]!, 'IPv6')"
                    >
                      <span class="wb-ip-v6-tag shrink-0">v6</span>
                      <span class="min-w-0 truncate"><MaskedText :value="inst.ipv6[0]!" kind="ip" /></span>
                      <span v-if="inst.ipv6.length > 1" class="wb-ip-v6-more shrink-0">+{{ inst.ipv6.length - 1 }}</span>
                      <Icon icon="tabler:copy" width="13" height="13" class="shrink-0" />
                    </button>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 pt-1">
                    <button type="button" class="wb-act-btn" data-btn-firewall @click="openFirewall(inst)">
                      {{ isEn ? 'Firewall' : '防火墙' }}<span v-if="firewallCountText(inst)">({{ firewallCountText(inst) }})</span>
                    </button>
                    <button type="button" class="wb-act-btn" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'storage' })">
                      {{ isEn ? 'Resize' : '改配' }}
                    </button>
                    <button type="button" class="wb-act-btn" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'network' })">
                      {{ isEn ? 'Change IP' : '换 IP' }}
                    </button>
                    <InstanceMoreMenu :instance="inst" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </article>
      </div>

      <!-- ==================== 模式 B：跨账号实例平铺多维排序表（对齐 03 R2 设计标杆） ==================== -->
      <div v-else data-flat-view>
        <!-- 空态或移动端：独立顶部吸顶翻页停靠条 -->
        <StickyPaginationBar
          v-if="flatSlice.items.length === 0 || isMobile"
          position="top"
          :page="flatSlice.page"
          :total-pages="flatSlice.totalPages"
          :total-count="flatSlice.totalCount"
          :page-size="flatSlice.pageSize"
          :start-index="flatSlice.startIndex"
          :end-index="flatSlice.endIndex"
          :loading="summaryLoading"
          :hint="isEn ? 'Sticky header · Drag column edges to resize' : '表头已锁定 · 拖拽列边调宽'"
          @update:page="p => flatPage = p"
          @update:page-size="onPageSizeChange"
        />

        <div v-if="flatSlice.items.length === 0" class="card">
          <EmptyState
            :title="isEn ? 'No instances match current filters' : '暂无符合筛选条件的实例'"
            :sub="isEn ? 'Adjust search text or status filter to view all instances.' : '尝试清空搜索词或切换状态筛选。'"
            :action-label="isEn ? 'Reset Filters' : '重置筛选'"
            @action="searchQuery = ''; statusFilter = 'all'"
          />
        </div>

        <!-- 桌面端平铺表：统一不透明吸顶槽包住翻页条与锁定表头（保留两条 8px 视觉呼吸缝且 0 滚行透字） -->
        <div v-else-if="!isMobile" class="wb-flat-wrap" data-flat-table>
          <div class="wb-flat-sticky-band" data-flat-sticky-band>
            <StickyPaginationBar
              position="top"
              :sticky="false"
              :page="flatSlice.page"
              :total-pages="flatSlice.totalPages"
              :total-count="flatSlice.totalCount"
              :page-size="flatSlice.pageSize"
              :start-index="flatSlice.startIndex"
              :end-index="flatSlice.endIndex"
              :loading="summaryLoading"
              :hint="isEn ? 'Sticky header · Drag column edges to resize' : '表头已锁定 · 拖拽列边调宽'"
              @update:page="p => flatPage = p"
              @update:page-size="onPageSizeChange"
            />
            <div
              ref="flatHeadScrollRef"
              class="wb-thead--sticky wb-thead-shell"
              @scroll="syncFlatScroll('head')"
            >
              <div class="wb-thead wb-thead--in-shell" :style="{ minWidth: `${flatMinWidth}px`, gridTemplateColumns: flatGridTemplate }">
                <div v-if="batchMode && state.options.allowBulk" class="wb-th wb-th--center">
                  <Checkbox
                    :checked="allFlatPageSelected"
                    :aria-label="t.instancesPage.selectAll"
                    @change="toggleSelectFlatPage"
                  />
                </div>
                <div
                  v-for="col in visibleFlatCols"
                  :key="col.key"
                  :data-col="col.key"
                  class="wb-th"
                  :class="col.align === 'right' ? 'wb-th--end' : 'wb-th--start'"
                >
                  <button
                    v-if="col.sortKey"
                    type="button"
                    class="wb-th__sort"
                    :class="{ 'is-on': sortKey === col.sortKey }"
                    @click="pickSort(col.sortKey)"
                  >
                    <span>{{ isEn ? col.labelEn : col.labelZh }}</span>
                    <Icon
                      v-if="sortKey === col.sortKey"
                      :icon="sortDir === 'desc' ? 'tabler:arrow-down' : 'tabler:arrow-up'"
                      width="13"
                      height="13"
                    />
                  </button>
                  <span v-else class="whitespace-nowrap">{{ isEn ? col.labelEn : col.labelZh }}</span>

                  <div
                    v-if="col.resizable"
                    role="separator"
                    aria-orientation="vertical"
                    :data-resize-handle="col.key"
                    :title="isEn ? 'Drag to resize, double-click to reset' : '拖拽调整列宽，双击复位默认宽度'"
                    class="cf-resize-handle"
                    :class="{ 'is-active': resizingCol === `flat:${col.key}` }"
                    @pointerdown="startColResize('flat', col, $event)"
                    @dblclick.stop="resetColWidth('flat', col.key)"
                  />
                </div>
              </div>
            </div>
          </div>

          <div
            ref="flatBodyScrollRef"
            class="wb-tbody-scroll wb-flat-body-card"
            @scroll="syncFlatScroll('body')"
          >
            <div :style="{ minWidth: `${flatMinWidth}px` }">
              <div
                v-for="inst in flatSlice.items"
                :key="inst.id"
                data-flat-row
                class="wb-trow"
                :class="{ 'bg-accent/50': batchMode && state.selection.has(inst.id) }"
                :style="{ gridTemplateColumns: flatGridTemplate }"
              >
                <div v-if="batchMode && state.options.allowBulk" class="wb-td wb-td--center">
                  <Checkbox
                    :checked="state.selection.has(inst.id)"
                    :aria-label="inst.name"
                    @change="toggleSelection(inst.id)"
                  />
                </div>

                <!-- 账号与实例（带 + 建机快捷入口） -->
                <div class="wb-td wb-td--col">
                  <div class="flex w-full min-w-0 items-center gap-1.5">
                    <span class="acct-code mono shrink-0" :style="{ '--ac': acctColor(inst.accountColorIndex) }">
                      <span class="acct-code__dot" />
                      {{ inst.accountCode }}
                    </span>
                    <span class="max-w-[74px] shrink truncate text-xs text-muted-foreground">{{ inst.accountAlias }}</span>
                    <span class="shrink-0 text-muted-foreground/50">·</span>
                    <button
                      type="button"
                      class="wb-inst-name min-w-0 flex-1 truncate text-left"
                      @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'overview' })"
                    >
                      {{ inst.name }}
                    </button>
                    <button
                      type="button"
                      class="ml-auto shrink-0 cursor-pointer rounded border-0 bg-transparent px-1 py-0.5 text-xs font-medium text-primary hover:bg-accent whitespace-nowrap"
                      @click="openCreateForInstanceAccount(inst)"
                    >
                      + {{ isEn ? 'Launch' : '建机' }}
                    </button>
                  </div>
                  <span class="mono block w-full max-w-full min-w-0 truncate text-left text-xs text-muted-foreground">
                    {{ inst.region }}<template v-if="inst.ad"> · {{ inst.ad }}</template><template v-if="portsPreview(inst)"> · {{ isEn ? 'Ports' : '端口' }} {{ portsPreview(inst) }}</template>
                  </span>
                </div>

                <!-- 状态 -->
                <div class="wb-td">
                  <span class="status-pill" :class="`is-${stateBadgeInfo(inst.state).tone}`">
                    <span class="status-pill__dot" />
                    <span>{{ stateBadgeInfo(inst.state).label }}</span>
                  </span>
                </div>

                <!-- 规格与磁盘 -->
                <div v-if="!hiddenFlatCols.has('spec')" class="wb-td wb-td--col mono tabular-nums">
                  <span class="block w-full max-w-full min-w-0 truncate text-left text-xs font-medium" :class="sortKey === 'shape' ? 'font-semibold text-primary' : 'text-foreground'">
                    {{ inst.ocpu }}C · {{ inst.memGb }}G
                  </span>
                  <span class="block w-full max-w-full min-w-0 truncate text-left text-xs text-muted-foreground" :class="{ 'font-semibold text-primary': sortKey === 'disk' }">
                    {{ inst.bootGb > 0 ? `${inst.bootGb} GB · VPU${inst.vpu}` : shortShapeName(inst.shape) }}
                  </span>
                </div>

                <!-- 公网 IP（IPv4 + IPv6 双栈回显，不撑破列宽） -->
                <div v-if="!hiddenFlatCols.has('ip')" class="wb-td wb-td--col">
                  <button
                    v-if="inst.publicIp"
                    type="button"
                    class="wb-ip-chip mono"
                    @click="copyIp(inst.publicIp, 'IPv4')"
                  >
                    <span class="min-w-0 truncate"><MaskedText :value="inst.publicIp" kind="ip" /></span>
                    <Icon icon="tabler:copy" width="12" height="12" class="shrink-0 opacity-60" />
                  </button>
                  <button
                    v-if="inst.ipv6.length"
                    type="button"
                    data-inst-ipv6
                    class="wb-ip-chip wb-ip-chip--v6 mono"
                    :title="ipv6Tooltip(inst.ipv6)"
                    @click="copyIp(inst.ipv6[0]!, 'IPv6')"
                  >
                    <span class="wb-ip-v6-tag shrink-0">v6</span>
                    <span class="min-w-0 truncate"><MaskedText :value="inst.ipv6[0]!" kind="ip" /></span>
                    <span v-if="inst.ipv6.length > 1" class="wb-ip-v6-more shrink-0">+{{ inst.ipv6.length - 1 }}</span>
                    <Icon icon="tabler:copy" width="12" height="12" class="shrink-0 opacity-60" />
                  </button>
                  <span v-if="!inst.publicIp && !inst.ipv6.length" class="mono text-xs text-muted-foreground">—</span>
                </div>

                <!-- 本月流量 -->
                <div v-if="!hiddenFlatCols.has('egress')" class="wb-td wb-td--end mono tabular-nums">
                  <span class="text-xs font-medium" :class="sortKey === 'egress' ? 'font-semibold text-primary' : 'text-foreground'">
                    {{ formatEgressGb(inst.monthlyEgressGb) }}
                  </span>
                </div>

                <!-- 账号剩余额度 -->
                <div v-if="!hiddenFlatCols.has('accountQuota')" class="wb-td wb-td--col-end mono tabular-nums">
                  <span class="block w-full max-w-full min-w-0 truncate text-right text-xs" :class="sortKey === 'remainingCores' ? 'font-semibold text-primary' : 'text-foreground'">
                    {{ scopedAccountMap.get(inst.accountId)?.remainingArmOcpu ?? '—' }} ARM · {{ scopedAccountMap.get(inst.accountId)?.remainingAmdMicro ?? '—' }} AMD
                  </span>
                  <span class="block w-full max-w-full min-w-0 truncate text-right text-xs text-muted-foreground" :class="{ 'font-semibold text-primary': sortKey === 'remainingDisk' }">
                    {{ isEn ? 'Disk left' : '剩余盘' }} {{ scopedAccountMap.get(inst.accountId)?.remainingFreeDiskGb ?? '—' }} GB
                  </span>
                </div>

                <!-- 操作 -->
                <div class="wb-td wb-td--end" data-row-actions>
                  <div class="wb-acts">
                    <button type="button" class="wb-act-btn" :class="{ 'is-en': isEn }" data-btn-firewall @click="openFirewall(inst)">
                      {{ isEn ? 'Firewall' : '防火墙' }}<span v-if="firewallCountText(inst)" class="mono">({{ firewallCountText(inst) }})</span>
                    </button>
                    <button type="button" class="wb-act-btn" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'storage' })">
                      {{ isEn ? 'Resize' : '改配' }}
                    </button>
                    <button type="button" class="wb-act-btn" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'network' })">
                      {{ isEn ? 'IP' : '换 IP' }}
                    </button>
                    <InstanceMoreMenu :instance="inst" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 窄屏平铺模式：高可读摘要卡 -->
        <div v-else class="space-y-2.5">
          <article v-for="inst in flatSlice.items" :key="inst.id" class="card space-y-2 p-3.5">
            <div class="flex items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-1.5">
                <span class="acct-code mono shrink-0" :style="{ '--ac': acctColor(inst.accountColorIndex) }">
                  <span class="acct-code__dot" />
                  {{ inst.accountCode }}
                </span>
                <button type="button" class="wb-inst-name truncate" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'overview' })">
                  {{ inst.name }}
                </button>
              </div>
              <span class="status-pill shrink-0" :class="`is-${stateBadgeInfo(inst.state).tone}`">
                <span class="status-pill__dot" />
                <span>{{ stateBadgeInfo(inst.state).label }}</span>
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 mono text-xs text-muted-foreground tabular-nums">
              <span>{{ inst.region }}</span>
              <span>{{ inst.ocpu }}C·{{ inst.memGb }}G · {{ inst.bootGb }}GB</span>
              <span>{{ formatEgressGb(inst.monthlyEgressGb) }}</span>
            </div>
            <div v-if="inst.publicIp || inst.ipv6.length" class="flex flex-wrap items-center gap-2">
              <button v-if="inst.publicIp" type="button" class="wb-ip-chip mono min-h-[44px]" @click="copyIp(inst.publicIp, 'IPv4')">
                <span class="min-w-0 truncate"><MaskedText :value="inst.publicIp" kind="ip" /></span>
                <Icon icon="tabler:copy" width="13" height="13" class="shrink-0" />
              </button>
              <button
                v-if="inst.ipv6.length"
                type="button"
                data-inst-ipv6
                class="wb-ip-chip wb-ip-chip--v6 mono min-h-[44px]"
                :title="ipv6Tooltip(inst.ipv6)"
                @click="copyIp(inst.ipv6[0]!, 'IPv6')"
              >
                <span class="wb-ip-v6-tag shrink-0">v6</span>
                <span class="min-w-0 truncate"><MaskedText :value="inst.ipv6[0]!" kind="ip" /></span>
                <span v-if="inst.ipv6.length > 1" class="wb-ip-v6-more shrink-0">+{{ inst.ipv6.length - 1 }}</span>
                <Icon icon="tabler:copy" width="13" height="13" class="shrink-0" />
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 pt-1">
              <button type="button" class="wb-act-btn" data-btn-firewall @click="openFirewall(inst)">
                {{ isEn ? 'Firewall' : '防火墙' }}<span v-if="firewallCountText(inst)">({{ firewallCountText(inst) }})</span>
              </button>
              <button type="button" class="wb-act-btn" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'storage' })">
                {{ isEn ? 'Resize' : '改配' }}
              </button>
              <button type="button" class="wb-act-btn" @click="openDrawer({ kind: 'instance', id: inst.id, tab: 'network' })">
                {{ isEn ? 'Change IP' : '换 IP' }}
              </button>
              <InstanceMoreMenu :instance="inst" />
            </div>
          </article>
        </div>

        <!-- 底部独立毛玻璃圆角翻页停靠条（视窗底端不透明画布遮罩槽，保留 8px 分离且 0 滚行透字） -->
        <div class="wb-flat-bottom-band" data-flat-bottom-band>
          <StickyPaginationBar
            position="bottom"
            :sticky="false"
            :page="flatSlice.page"
            :total-pages="flatSlice.totalPages"
            :total-count="flatSlice.totalCount"
            :page-size="flatSlice.pageSize"
            :start-index="flatSlice.startIndex"
            :end-index="flatSlice.endIndex"
            :loading="summaryLoading"
            @update:page="p => flatPage = p"
            @update:page-size="onPageSizeChange"
          />
        </div>

        <!-- 批量操作浮条（仅批量模式开启且有勾选时显示） -->
        <Transition name="scrim">
          <div
            v-if="batchMode && state.options.allowBulk && state.selection.size > 0"
            class="cf-dock fixed bottom-16 left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-2 px-4 py-2.5 text-xs"
          >
            <span class="font-semibold tabular-nums">
              {{ isEn ? `${state.selection.size} selected` : `已选 ${state.selection.size} 台` }}
            </span>
            <button type="button" class="btn btn--xs" data-wb-bulk-start :disabled="Boolean(bulkBusy)" @click="runBulkAction('start')">
              <span v-if="bulkBusy === 'start'" class="btn-spin" aria-hidden="true" />
              <span>{{ bulkBusy === 'start' ? (isEn ? 'Starting…' : '开机中…') : t.instancesPage.bulkStart }}</span>
            </button>
            <button type="button" class="btn btn--xs" data-wb-bulk-stop :disabled="Boolean(bulkBusy)" @click="runBulkAction('stop')">
              <span v-if="bulkBusy === 'stop'" class="btn-spin" aria-hidden="true" />
              <span>{{ bulkBusy === 'stop' ? (isEn ? 'Stopping…' : '提交中…') : t.instancesPage.bulkStop }}</span>
            </button>
            <button type="button" class="btn btn--xs" data-wb-bulk-restart :disabled="Boolean(bulkBusy)" @click="runBulkAction('restart')">
              <span v-if="bulkBusy === 'restart'" class="btn-spin" aria-hidden="true" />
              <span>{{ bulkBusy === 'restart' ? (isEn ? 'Restarting…' : '重启中…') : t.instancesPage.bulkRestart }}</span>
            </button>
            <button type="button" class="btn btn--xs btn--ghost" @click="toggleBatchMode">{{ t.common.close }}</button>
          </div>
        </Transition>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}

/* 0 账号上手引导卡 */
.onboard {
  padding: 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.onboard__hero {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px 24px;
}
.onboard__intro {
  flex: 1 1 320px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.onboard__title {
  margin: 0;
  font-size: 18px;
  line-height: 26px;
  font-weight: 600;
  color: var(--foreground);
}
.onboard__desc {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--muted-foreground);
  max-width: 62ch;
}
.onboard__cta { flex: 0 0 auto; display: flex; align-items: center; }
.onboard__btn { min-height: 40px; padding-inline: 18px; font-weight: 600; }
.onboard__steps {
  margin: 0;
  padding: 16px 0 0;
  list-style: none;
  border-top: 1px solid var(--border-subtle);
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.onboard__step {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-inset);
}
.onboard__step-num {
  width: 24px;
  height: 24px;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 700;
}
.onboard__step-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground);
}
.onboard__step-desc {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--muted-foreground);
}

/* CSS Grid 0fr -> 1fr 平滑折叠 */
.wb-fold {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 180ms cubic-bezier(0.23, 1, 0.32, 1);
}
.wb-fold.is-open {
  grid-template-rows: 1fr;
  transition-duration: 240ms;
}
@media (prefers-reduced-motion: reduce) {
  .wb-fold { transition: none; }
}

/* KPI 卡 */
.kpi-tile {
  padding: 14px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-inset);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.kpi-tile__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--muted-foreground);
}
.kpi-tile__val {
  font-size: 20px;
  line-height: 26px;
  font-weight: 700;
  color: var(--foreground);
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}
.kpi-tile__val--sm {
  font-size: 14px;
  line-height: 20px;
}
.kpi-tile__sub {
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 500;
}
.kpi-tile__foot {
  font-size: 12px;
  color: var(--muted-foreground);
}

/* 多维排序标签（激活态轻翡翠底 + 翡翠描边，不与主 CTA 争焦） */
.sort-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.sort-pill:hover {
  border-color: var(--border-control);
  color: var(--foreground);
}
.sort-pill.is-active {
  border-color: var(--primary);
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-weight: 600;
}

/* 账号分组标题栏（严格单行 flex-nowrap，右侧按钮锁死在第一行右侧） */
.acct-head {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  min-width: 0;
}
.acct-head__left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--foreground);
  text-align: left;
  cursor: pointer;
}
.acct-head__alias {
  font-size: 14px;
  font-weight: 600;
  color: var(--foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.acct-head__region {
  font-size: 12px;
  color: var(--muted-foreground);
  white-space: nowrap;
  flex-shrink: 0;
}
.acct-head__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  white-space: nowrap;
}
.acct-code {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-inset);
  font-size: 12px;
  font-weight: 700;
  color: var(--foreground);
  flex-shrink: 0;
}
.acct-code__dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--ac, var(--primary));
}
@layer components {
  .acct-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-inset);
    color: var(--muted-foreground);
    font-size: 12px;
    white-space: nowrap;
    flex-shrink: 0;
  }
}
.acct-chip--ok {
  border-color: color-mix(in srgb, var(--primary) 30%, transparent);
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.acct-chip--hunt {
  border-color: color-mix(in srgb, var(--info) 35%, transparent);
  background: var(--info-soft);
  color: var(--info);
}
.acct-chip--summary {
  min-width: 0;
  flex: 0 1 360px;
  max-width: 360px;
  padding: 2px 10px;
  overflow: hidden;
  color: var(--foreground);
}
.acct-refresh-btn {
  padding: 0 7px;
  min-width: 28px;
}
.acct-warn-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 14px;
  border-top: 1px solid color-mix(in srgb, var(--warning) 26%, var(--border));
  background: color-mix(in srgb, var(--warning-soft) 55%, var(--card));
}
.acct-warn-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  padding: 2px 9px;
  border-radius: 9999px;
  border: 1px solid color-mix(in srgb, var(--warning) 35%, transparent);
  background: var(--warning-soft);
  color: var(--warning);
  font-size: 12px;
  font-weight: 500;
}
@media (max-width: 1279px) {
  .acct-chip--perm { display: none; }
}
@media (max-width: 767px) {
  .acct-chip--summary { display: none; }
}
@media (max-width: 639px) {
  .acct-head__left {
    flex-wrap: wrap;
    row-gap: 4px;
  }
  .acct-chip--perm { display: none; }
}
.wb-create-btn {
  border-color: color-mix(in srgb, var(--primary) 45%, var(--border));
  color: var(--accent-foreground);
  background: var(--accent-surface);
}
.wb-create-btn:hover {
  border-color: var(--primary);
}

/* 剩余可建额度条 */
.quota-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg-inset);
  font-size: 12px;
}
.quota-strip__items {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: var(--foreground);
}
.quota-strip__items .is-highlight {
  color: var(--primary);
  font-weight: 700;
}
.quota-sep { color: var(--border-control); }
.creatable-badge {
  padding: 2px 9px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  border: 1px solid transparent;
}
.creatable-badge.is-emerald {
  border-color: color-mix(in srgb, var(--primary) 35%, transparent);
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.creatable-badge.is-warning {
  border-color: color-mix(in srgb, var(--warning) 40%, transparent);
  background: var(--warning-soft);
  color: var(--warning);
}
.creatable-badge.is-danger {
  border-color: color-mix(in srgb, var(--destructive) 40%, transparent);
  background: var(--danger-soft);
  color: var(--destructive);
}
.creatable-badge.is-neutral {
  border-color: var(--border);
  background: var(--card);
  color: var(--muted-foreground);
}

/* 锁表头 & 固定列轨网格表格 */
.wb-flat-wrap {
  overflow: visible;
}
.wb-flat-sticky-band {
  position: sticky;
  top: 0;
  z-index: 18;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  margin-top: -8px;
  margin-inline: -2px;
  padding-inline: 2px;
  background: var(--background);
}
.wb-flat-bottom-band {
  position: sticky;
  bottom: 0;
  z-index: 18;
  padding-top: 8px;
  padding-bottom: max(10px, env(safe-area-inset-bottom, 0px));
  margin-inline: -2px;
  padding-inline: 2px;
  background: var(--background);
}
.wb-flat-body-card {
  background: var(--card);
  color: var(--card-foreground);
  border: 1px solid var(--border);
  border-top: 0;
  border-radius: 0 0 var(--radius-lg) var(--radius-lg);
  box-shadow: var(--shadow-1);
}
.wb-subtable-scroll {
  max-height: min(540px, 65dvh);
  overflow: auto;
}
.wb-thead-shell {
  position: sticky;
  top: 0;
  z-index: 14;
  overflow-x: auto;
  scrollbar-width: none;
  -ms-overflow-style: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  background: var(--sticky-head-bg);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  box-shadow: 0 2px 8px rgba(11, 14, 20, 0.06);
}
.wb-thead-shell::-webkit-scrollbar {
  display: none;
}
.wb-tbody-scroll {
  width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}
.wb-thead {
  display: grid;
  align-items: stretch;
  height: 36px;
  background: var(--sticky-head-bg);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  font-weight: 500;
  color: var(--muted-foreground);
  user-select: none;
}
.wb-thead--in-shell {
  background: transparent;
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  border-top: 0;
  border-bottom: 0;
}
.wb-thead--sub-sticky {
  position: sticky;
  top: 0;
  z-index: 10;
  border-top: 0;
  box-shadow: 0 1px 0 var(--border);
}
.wb-th {
  position: relative;
  display: flex;
  align-items: center;
  padding: 0 10px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
}
.wb-th--start { justify-content: flex-start; }
.wb-th--end { justify-content: flex-end; }
.wb-th--center { justify-content: center; }
.wb-th__sort {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  background: transparent;
  padding: 0;
  color: inherit;
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.wb-th__sort:hover,
.wb-th__sort.is-on {
  color: var(--primary);
  font-weight: 600;
}

.wb-trow {
  display: grid;
  align-items: stretch;
  min-height: 54px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background-color var(--dur-fast) var(--ease-out);
}
.wb-trow:last-child { border-bottom: 0; }
.wb-trow:hover { background: var(--bg-hover); }
.wb-td {
  display: flex;
  align-items: center;
  padding: 8px 10px;
  min-width: 0;
  overflow: hidden;
}
.wb-td--end {
  justify-content: flex-end;
}
.wb-td--center {
  justify-content: center;
}
.wb-td--col {
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 2px;
}
.wb-td--col-end {
  flex-direction: column;
  align-items: flex-end;
  justify-content: center;
  gap: 2px;
  text-align: right;
}

.wb-inst-name {
  display: block;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--foreground);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  max-width: 100%;
  text-align: left;
}
.wb-inst-name:hover {
  color: var(--primary);
  text-decoration: underline;
}

/* 状态胶囊（强制单行不折行） */
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}
.status-pill__dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: currentColor;
  flex-shrink: 0;
}
.status-pill.is-running {
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.status-pill.is-stopped {
  background: var(--muted);
  color: var(--muted-foreground);
}
.status-pill.is-transition {
  background: var(--info-soft);
  color: var(--info);
}
.status-pill.is-danger {
  background: var(--danger-soft);
  color: var(--destructive);
}

.wb-ip-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-inset);
  color: var(--foreground);
  font-size: 12px;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.wb-ip-chip:hover {
  border-color: var(--primary);
  color: var(--primary);
}
.wb-ip-chip--v6 {
  gap: 5px;
  padding: 2px 7px;
  border-color: var(--border-subtle);
  background: var(--card);
  color: var(--muted-foreground);
}
.wb-ip-chip--v6:hover {
  border-color: var(--primary);
  color: var(--primary);
}
.wb-ip-v6-tag {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-tertiary);
}
.wb-ip-v6-more {
  font-size: 12px;
  font-weight: 600;
  color: var(--primary);
}

/* 右侧操作列：严格单行不折行、固定宽度对齐 */
.wb-acts {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.wb-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), transform var(--dur-press, 120ms) var(--ease-out);
}
.wb-act-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-control);
}
.wb-act-btn:active:not(:disabled) {
  transform: scale(0.97);
}
@media (min-width: 768px) {
  .wb-act-btn[data-btn-firewall] {
    min-width: 96px;
    justify-content: center;
  }
  .wb-act-btn[data-btn-firewall].is-en {
    min-width: 104px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .wb-act-btn:active:not(:disabled) {
    transform: none;
  }
}

@media (max-width: 359px) {
  .wb-overview-count { display: none; }
}
@media (max-width: 767px) {
  .onboard { padding: 14px 16px; gap: 14px; }
  .onboard__cta, .onboard__btn { width: 100%; min-height: 44px; justify-content: center; }
  .onboard__steps { grid-template-columns: 1fr; padding-top: 12px; gap: 8px; }
  .acct-head { flex-wrap: wrap; gap: 8px; }
  .acct-head__actions { width: 100%; flex-wrap: wrap; justify-content: flex-end; }
}
@media (max-width: 767px), (pointer: coarse) {
  .acct-refresh-btn {
    min-width: 44px;
    min-height: 44px;
    padding: 0;
  }
  .wb-overview-trigger,
  .acct-head__left {
    min-height: 44px;
    min-width: 44px;
  }
  .wb-search-clear {
    width: 44px;
    height: 44px;
    right: 0;
  }
  .wb-inst-name {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    min-width: 44px;
  }
  .wb-ip-chip {
    min-height: 44px;
    min-width: 44px;
  }
  .wb-act-btn {
    height: auto;
    min-height: 44px;
    min-width: 44px;
    padding: 0 12px;
  }
  .sort-pill {
    height: auto;
    min-height: 44px;
    min-width: 44px;
    padding: 0 12px;
  }
}
@media (max-height: 480px) {
  .onboard { padding: 12px 16px; gap: 10px; }
  .onboard__steps { padding-top: 10px; gap: 8px; }
}
</style>

<style>
html[data-motion='reduced'] .wb-act-btn:active:not(:disabled) {
  transform: none;
}
</style>
