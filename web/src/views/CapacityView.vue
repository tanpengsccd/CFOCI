<script setup lang="ts">
/**
 * 容量雷达（Capacity Radar）—— CFOCI v3 账号 × 订阅区域平铺矩阵与 01 -> 02 依赖折叠重塑。
 *
 * - 数据 100% 来自 Oracle 官方只读容量报告接口与 D1 持续监控表，不创建资源、不消耗配额；
 * - 取消旧版「下拉盲选账号」与隐式单区探测，一屏直接平铺全部已启用账号的已订阅区域卡片；
 * - 严格遵守 OCI 限速与 Workers 免费版 50 子请求预算：单卡单飞防重、批量串行节拍 >= 1.2s、
 *   触发 429 时沿用 L1 缓存并以绝对时间戳倒计时降级展示，绝不误标账号异常。
 */
import { Icon } from '@iconify/vue'
import { computed, inject, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { routerKey } from 'vue-router'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { acctColor } from '@/lib/format'
import { relativeTime } from '@/lib/adapt'
import { useDebouncedRef } from '@/composables/useDebouncedRef'
import { getPageCache, setPageCache } from '@/composables/usePageCache'
import {
  ApiError,
  capacity as capApi,
  errorText,
  notifications as notifyApi,
  type CapacityProbeResult,
  type CapacityProbeRow,
  type CapacityWatchDTO
} from '@/api'
import type { Account } from '@/types'
import AccountChip from '@/components/AccountChip.vue'
import EmptyState from '@/components/EmptyState.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'

interface CachedProbeSnapshot {
  result: CapacityProbeResult
  probedAt: number
  source: 'live' | 'l1'
}

interface DisplayAdRow {
  availabilityDomain: string
  short: string
  status: string
  statusText: string
  availableCount: number
  error?: string
  placeholder?: boolean
}

interface RegionMatrixCard {
  key: string
  account: Account
  accountId: string
  region: string
  isHome: boolean
  ads: DisplayAdRow[]
  probedAt: number | null
  checkedIso: string | null
  freshnessKind: 'live' | 'l1' | 'watch' | 'cooldown' | 'none'
  cooldownSec: number
  lastError: string
  hasAvailable: boolean
  probing: boolean
}

const PROBE_CACHE_PREFIX = 'capacity:probe:'
const COOLDOWN_CACHE_PREFIX = 'capacity:cooldown:'
const SERIAL_PACE_MS = 1250
const DEFAULT_COOLDOWN_SEC = 45

const OCPU_PRESETS = [1, 2, 4] as const
const MEM_PRESETS = [6, 12, 24] as const
const SHAPE_OPTIONS = [
  { value: 'VM.Standard.A1.Flex', label: 'A1.Flex (ARM)' },
  { value: 'VM.Standard.E2.1.Micro', label: 'E2.1.Micro (AMD)' }
] as const

const router = inject(routerKey, null)
const {
  openDrawer,
  state,
  accountById,
  matchesGlobalFilters,
  selectAllAccounts,
  clearRegionFilter,
  ask,
  toast,
  toastError
} = useStore()

const isEn = computed(() => locale.value === 'en')

/* ---------- 通知订阅状态芯片 ---------- */

const notifyReady = ref(false)
const notifyCount = ref(0)

async function loadNotifyStatus() {
  try {
    const res = await notifyApi.list()
    notifyCount.value = res.channels.filter(
      c => c.enabled && (c.events.includes('*') || c.events.includes('capacity.changed'))
    ).length
    notifyReady.value = true
  } catch {
    notifyReady.value = false
  }
}

function goNotifySettings() {
  if (router && typeof router.push === 'function') {
    void router.push({ path: '/settings', query: { section: 'notify' } })
  }
}

/* ---------- 提示条与 01 -> 02 折叠状态 ---------- */

const noticeOpen = ref(false)
const step1Open = ref(true)
const step2Open = ref(true)

/* ---------- 探测规格参数（全行 36px 齐平） ---------- */

const form = ref({
  shape: 'VM.Standard.A1.Flex',
  ocpus: 2,
  memoryGb: 12
})

const isFlexible = computed(() => form.value.shape.includes('Flex'))

const specKey = computed(() =>
  isFlexible.value
    ? `${form.value.shape}:${form.value.ocpus}:${form.value.memoryGb}`
    : form.value.shape
)

function selectShape(nextShape: string) {
  form.value.shape = nextShape
}

function onShapeKeydown(e: KeyboardEvent, idx: number) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  const nextIdx = e.key === 'ArrowRight'
    ? (idx + 1) % SHAPE_OPTIONS.length
    : (idx - 1 + SHAPE_OPTIONS.length) % SHAPE_OPTIONS.length
  const next = SHAPE_OPTIONS[nextIdx]
  if (next) selectShape(next.value)
}

function applyOcpuPreset(n: number) {
  form.value.ocpus = n
  form.value.memoryGb = n * 6
}

function applyMemPreset(gb: number) {
  form.value.memoryGb = gb
}

function clampOcpu(raw: unknown) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return
  form.value.ocpus = Math.max(1, Math.min(64, Math.round(num)))
}

function clampMem(raw: unknown) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return
  form.value.memoryGb = Math.max(1, Math.min(512, Math.round(num)))
}

/* ---------- 快速筛选（180ms IME-safe 防抖） ---------- */

const rawSearch = ref('')
const {
  debounced: debouncedSearch,
  onCompositionStart: onSearchCompositionStart,
  onCompositionEnd: onSearchCompositionEnd
} = useDebouncedRef(rawSearch, 180)

function clearSearch() {
  rawSearch.value = ''
}

/* ---------- 持续监控（Step 02 数据） ---------- */

const watches = ref<CapacityWatchDTO[]>([])
const probeInterval = ref(300)
const loading = ref(false)
const loadError = ref('')
const refreshing = ref(false)

async function load(silent = false) {
  if (!silent) loading.value = true
  loadError.value = ''
  try {
    const res = await capApi.list(silent ? { silent: true } : undefined)
    watches.value = res.watches
    probeInterval.value = res.probeIntervalSeconds
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

async function refresh() {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await load()
  } finally {
    refreshing.value = false
  }
}

// 仅在存在启用中监控项且标签页可见时每 30 秒静默复查，0 活跃监控或切后台立即停表不烧 CF 额度。
const hasActiveWatches = computed(() => watches.value.some(w => w.enabled))
let pollTimer = 0

function syncPolling() {
  if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = 0
  }
  if (!hasActiveWatches.value) return
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && hasActiveWatches.value) {
      void load(true)
    }
  }, 30_000)
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'visible') {
    syncPolling()
  } else if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = 0
  }
}

watch(hasActiveWatches, () => syncPolling())

/* ---------- L1 探测缓存与 429 冷却（绝对时间戳防重置） ---------- */

const probeSnapshots = reactive<Record<string, CachedProbeSnapshot>>({})
const cardErrors = reactive<Record<string, string>>({})
const cooldownUntilMap = reactive<Record<string, number>>({})
const probingKeys = reactive<Record<string, boolean>>({})
const nowMs = ref(Date.now())
let cooldownTimer = 0

function snapshotStorageKey(spec: string, cardKey: string): string {
  return `${PROBE_CACHE_PREFIX}${spec}:${cardKey}`
}

function readSnapshot(spec: string, cardKey: string): CachedProbeSnapshot | null {
  const composite = `${spec}:${cardKey}`
  if (probeSnapshots[composite]) return probeSnapshots[composite]
  const cached = getPageCache<CapacityProbeResult>(snapshotStorageKey(spec, cardKey))
  if (cached) {
    const snap: CachedProbeSnapshot = {
      result: cached.data,
      probedAt: cached.storedAt,
      source: 'l1'
    }
    probeSnapshots[composite] = snap
    return snap
  }
  return null
}

function writeSnapshot(spec: string, cardKey: string, result: CapacityProbeResult) {
  const now = Date.now()
  setPageCache(snapshotStorageKey(spec, cardKey), result, now)
  probeSnapshots[`${spec}:${cardKey}`] = {
    result,
    probedAt: now,
    source: 'live'
  }
}

function readCooldownUntil(cardKey: string): number {
  const mem = cooldownUntilMap[cardKey]
  if (typeof mem === 'number') return mem
  const cached = getPageCache<number>(`${COOLDOWN_CACHE_PREFIX}${cardKey}`)
  if (cached && typeof cached.data === 'number' && cached.data > Date.now()) {
    cooldownUntilMap[cardKey] = cached.data
    return cached.data
  }
  return 0
}

function cooldownRemainingSec(cardKey: string): number {
  const until = readCooldownUntil(cardKey)
  if (!until || until <= nowMs.value) return 0
  return Math.max(0, Math.ceil((until - nowMs.value) / 1000))
}

function syncCooldownTimer() {
  const now = Date.now()
  let hasActive = false
  for (const key of Object.keys(cooldownUntilMap)) {
    const until = cooldownUntilMap[key] ?? 0
    if (until > now) {
      hasActive = true
    } else if (until > 0) {
      delete cooldownUntilMap[key]
    }
  }
  if (hasActive && !cooldownTimer) {
    cooldownTimer = window.setInterval(() => {
      nowMs.value = Date.now()
      syncCooldownTimer()
    }, 1000)
  } else if (!hasActive && cooldownTimer) {
    window.clearInterval(cooldownTimer)
    cooldownTimer = 0
  }
}

function setCardCooldown(cardKey: string, seconds: number) {
  const clamped = Math.max(15, Math.min(120, Math.round(seconds)))
  const until = Date.now() + clamped * 1000
  cooldownUntilMap[cardKey] = until
  setPageCache(`${COOLDOWN_CACHE_PREFIX}${cardKey}`, until)
  nowMs.value = Date.now()
  syncCooldownTimer()
}

function isRateLimitText(text: string): boolean {
  return /\b429\b|TooManyRequests|too\s+many\s+requests|rate[\s_-]?limit/i.test(text)
}

function isRateLimitError(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.status === 429 || err.ociStatus === 429) return true
    if (isRateLimitText(`${err.code} ${err.ociCode ?? ''} ${err.message} ${err.ociMessage ?? ''}`)) {
      return true
    }
  }
  if (err instanceof Error && isRateLimitText(err.message)) return true
  return isRateLimitText(String(err))
}

function extractRetrySeconds(err: unknown): number {
  const text = err instanceof Error ? err.message : String(err)
  const m = text.match(/(?:retry[-_\s]?after|cooldown|冷却|等待)[^\d]{0,12}(\d{1,3})/i)
  if (m && m[1]) {
    const parsed = Number(m[1])
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return DEFAULT_COOLDOWN_SEC
}

/* ---------- 账号 × 订阅区域平铺矩阵建模 ---------- */

const enabledAccounts = computed(() =>
  state.accounts.filter(a => a.status !== 'disabled')
)

const hasGlobalFilter = computed(() =>
  (state.accounts.length > 0 && state.accountFilter.size > 0 && state.accountFilter.size < state.accounts.length) ||
  state.regionFilter.size > 0
)

function clearAllTopFilters() {
  selectAllAccounts()
  clearRegionFilter()
  rawSearch.value = ''
}

function buildAdsForCard(accountId: string, region: string, snap: CachedProbeSnapshot | null): {
  ads: DisplayAdRow[]
  checkedIso: string | null
  freshnessKind: RegionMatrixCard['freshnessKind']
} {
  if (snap && snap.result.results.length > 0) {
    return {
      ads: snap.result.results.map((r: CapacityProbeRow) => ({
        availabilityDomain: r.availabilityDomain,
        short: r.short || r.availabilityDomain,
        status: r.status,
        statusText: r.statusText,
        availableCount: r.availableCount,
        error: r.error
      })),
      checkedIso: new Date(snap.probedAt).toISOString(),
      freshnessKind: snap.source === 'live' ? 'live' : 'l1'
    }
  }

  // 若尚无当前会话 L1 探测快照，则复用已有持续监控的真实可用域状态，不虚构任何 Mock
  const matchingWatches = watches.value.filter(
    w => w.accountId === accountId && w.region === region && w.shape === form.value.shape
  )
  if (matchingWatches.length > 0) {
    let latestIso: string | null = null
    const ads: DisplayAdRow[] = matchingWatches.map(w => {
      if (w.lastCheckedAt && !w.lastCheckedAt.startsWith('1970')) {
        if (!latestIso || w.lastCheckedAt > latestIso) latestIso = w.lastCheckedAt
      }
      return {
        availabilityDomain: w.availabilityDomain,
        short: w.availabilityDomainShort || w.availabilityDomain,
        status: w.lastStatus || 'NOT_CHECKED',
        statusText: w.statusText,
        availableCount: w.lastCount,
        error: w.lastError || undefined
      }
    })
    return { ads, checkedIso: latestIso, freshnessKind: 'watch' }
  }

  return {
    ads: [{
      availabilityDomain: '',
      short: 'AD',
      status: 'NOT_CHECKED',
      statusText: isEn.value ? 'Not probed' : '未探测',
      availableCount: 0,
      placeholder: true
    }],
    checkedIso: null,
    freshnessKind: 'none'
  }
}

const allRegionCards = computed<RegionMatrixCard[]>(() => {
  const spec = specKey.value
  const list: RegionMatrixCard[] = []
  for (const acct of enabledAccounts.value) {
    const rawRegions = acct.regions?.length
      ? acct.regions
      : (acct.quotaRegion ? [acct.quotaRegion] : [])
    const regions = [...new Set(rawRegions.filter(Boolean))]
    const homeRegion = acct.quotaRegion || regions[0] || ''
    for (const region of regions) {
      const key = `${acct.id}:${region}`
      const snap = readSnapshot(spec, key)
      const cooldownSec = cooldownRemainingSec(key)
      const built = buildAdsForCard(acct.id, region, snap)
      const hasAvailable = built.ads.some(ad => ad.status === 'AVAILABLE')
      list.push({
        key,
        account: acct,
        accountId: acct.id,
        region,
        isHome: region === homeRegion,
        ads: built.ads,
        probedAt: snap?.probedAt ?? null,
        checkedIso: built.checkedIso,
        freshnessKind: cooldownSec > 0 ? 'cooldown' : built.freshnessKind,
        cooldownSec,
        lastError: cardErrors[`${spec}:${key}`] ?? '',
        hasAvailable,
        probing: Boolean(probingKeys[key])
      })
    }
  }
  return list
})

const visibleCards = computed(() => {
  const q = debouncedSearch.value.trim().toLowerCase()
  return allRegionCards.value.filter(card => {
    if (!matchesGlobalFilters(card.accountId, card.region)) return false
    if (!q) return true
    const hay = `${card.account.code} ${card.account.alias} ${card.region}`.toLowerCase()
    return hay.includes(q)
  })
})

const visibleAccountCount = computed(() =>
  new Set(visibleCards.value.map(c => c.accountId)).size
)
const totalAccountCount = computed(() => enabledAccounts.value.length)
const totalRegionCount = computed(() => allRegionCards.value.length)
const availableCardCount = computed(() =>
  visibleCards.value.filter(c => c.hasAvailable).length
)
const cooldownCardCount = computed(() =>
  visibleCards.value.filter(c => c.cooldownSec > 0).length
)

/* ---------- 单卡探测（单飞防重）与串行探测全部（节拍 >= 1.2s） ---------- */

async function probeCard(card: RegionMatrixCard, silentToast = false): Promise<void> {
  if (probingKeys[card.key]) return
  if (cooldownRemainingSec(card.key) > 0) return
  if (card.account.status === 'error') return

  const capturedSpec = specKey.value
  const params = {
    accountId: card.accountId,
    region: card.region,
    shape: form.value.shape,
    ocpus: isFlexible.value ? form.value.ocpus : undefined,
    memoryGb: isFlexible.value ? form.value.memoryGb : undefined
  }

  probingKeys[card.key] = true
  delete cardErrors[`${capturedSpec}:${card.key}`]

  try {
    const res = await capApi.probe(params)
    const rateLimitedRow = res.results.find(r => r.error && isRateLimitText(r.error))
    if (rateLimitedRow) {
      const retrySec = extractRetrySeconds(rateLimitedRow.error)
      setCardCooldown(card.key, retrySec)
      // 若本次返回含有效非限流结果，合并保留；否则完整保留既有 L1 缓存
      const nonErrorRows = res.results.filter(r => !r.error)
      if (nonErrorRows.length > 0 && !readSnapshot(capturedSpec, card.key)) {
        writeSnapshot(capturedSpec, card.key, res)
      }
      if (!silentToast) {
        toast({
          tone: 'warning',
          title: isEn.value
            ? `${card.account.code} · ${card.region} hit OCI 429`
            : `${card.account.code} · ${card.region} 触发 OCI 429 限流`,
          body: isEn.value
            ? `Cooling down for ${retrySec}s and keeping cached results.`
            : `已自动冷却 ${retrySec} 秒并沿用上次缓存，不影响账号健康状态。`
        })
      }
      return
    }

    writeSnapshot(capturedSpec, card.key, res)
    if (!silentToast) {
      const avail = res.results.filter(r => r.status === 'AVAILABLE').length
      toast({
        tone: avail > 0 ? 'success' : 'info',
        title: avail > 0
          ? (isEn.value
              ? `${card.account.code} · ${card.region}: ${avail} AD with capacity`
              : `${card.account.code} · ${card.region} 发现 ${avail} 个可用域有容量`)
          : (isEn.value
              ? `${card.account.code} · ${card.region}: no capacity currently`
              : `${card.account.code} · ${card.region} 探测完成，当前暂无余量`)
      })
    }
  } catch (err) {
    if (isRateLimitError(err)) {
      const retrySec = extractRetrySeconds(err)
      setCardCooldown(card.key, retrySec)
      if (!silentToast) {
        toast({
          tone: 'warning',
          title: isEn.value
            ? `${card.account.code} · ${card.region} rate limited (429)`
            : `${card.account.code} · ${card.region} 触发 429 限流`,
          body: isEn.value
            ? `Cooling down ${retrySec}s; cached data preserved.`
            : `冷却 ${retrySec} 秒并沿用缓存数据，不会标记账号异常。`
        })
      }
    } else {
      const msg = errorText(err)
      cardErrors[`${capturedSpec}:${card.key}`] = msg
      if (!silentToast) {
        toastError(
          isEn.value ? `Probe failed (${card.account.code} · ${card.region})` : `探测失败（${card.account.code} · ${card.region}）`,
          err
        )
      }
    }
  } finally {
    delete probingKeys[card.key]
  }
}

const batchRunning = ref(false)
const batchCancelRequested = ref(false)
const batchDone = ref(0)
const batchTotal = ref(0)
let paceTimer = 0
let paceResolve: (() => void) | null = null

function waitSerialPace(ms: number): Promise<void> {
  return new Promise(resolve => {
    paceResolve = resolve
    paceTimer = window.setTimeout(() => {
      paceTimer = 0
      paceResolve = null
      resolve()
    }, ms)
  })
}

function stopBatchProbe() {
  batchCancelRequested.value = true
  if (paceTimer) {
    window.clearTimeout(paceTimer)
    paceTimer = 0
  }
  if (paceResolve) {
    const fn = paceResolve
    paceResolve = null
    fn()
  }
}

const probeableVisibleCards = computed(() =>
  visibleCards.value.filter(c => c.account.status !== 'error' && c.cooldownSec === 0)
)

async function probeAllVisible() {
  if (batchRunning.value) return
  const targets = [...probeableVisibleCards.value]
  if (targets.length === 0) {
    toast({
      tone: 'warning',
      title: isEn.value
        ? 'No probeable regions available right now'
        : '当前可见区域均在冷却中或筛选为空'
    })
    return
  }

  batchRunning.value = true
  batchCancelRequested.value = false
  batchDone.value = 0
  batchTotal.value = targets.length

  try {
    for (let i = 0; i < targets.length; i++) {
      if (batchCancelRequested.value) break
      const target = targets[i]
      if (!target) continue
      await probeCard(target, true)
      batchDone.value = i + 1
      if (i < targets.length - 1 && !batchCancelRequested.value) {
        await waitSerialPace(SERIAL_PACE_MS)
      }
    }
  } finally {
    const cancelled = batchCancelRequested.value
    const done = batchDone.value
    const total = batchTotal.value
    batchRunning.value = false
    batchCancelRequested.value = false
    toast({
      tone: cancelled ? 'warning' : 'success',
      title: cancelled
        ? (isEn.value ? `Serial probe stopped (${done}/${total})` : `已停止批量探测（已完成 ${done}/${total}）`)
        : (isEn.value ? `Completed serial probe for ${done} regions` : `已完成 ${done} 个订阅区域的串行探测`)
    })
  }
}

/* ---------- 加入监控 & 一键转抢机 ---------- */

const watchingKey = ref('')
const togglingId = ref('')

function isWatched(accountId: string, adFull: string, shape: string): boolean {
  if (!adFull) return false
  return watches.value.some(
    w => w.accountId === accountId && w.availabilityDomain === adFull && w.shape === shape
  )
}

async function watchAd(card: RegionMatrixCard, ad: DisplayAdRow) {
  if (!ad.availabilityDomain) return
  const lockKey = `${card.key}|${ad.availabilityDomain}`
  if (watchingKey.value) return
  watchingKey.value = lockKey
  try {
    const res = await capApi.create({
      accountId: card.accountId,
      region: card.region,
      availabilityDomain: ad.availabilityDomain,
      shape: form.value.shape,
      ocpus: isFlexible.value ? form.value.ocpus : undefined,
      memoryGb: isFlexible.value ? form.value.memoryGb : undefined
    })
    toast({ tone: 'success', title: t.capNotify.cap.added, body: res.notice })
    if (!step2Open.value) step2Open.value = true
    await load(true)
  } catch (err) {
    toastError(t.capNotify.cap.addFailed, err)
  } finally {
    watchingKey.value = ''
  }
}

function openHuntFromAd(card: RegionMatrixCard, ad: DisplayAdRow) {
  openDrawer({
    kind: 'create-instance',
    defaultMode: 'hunt',
    accountId: card.accountId,
    region: card.region,
    hunt: {
      accountId: card.accountId,
      region: card.region,
      ad: ad.availabilityDomain,
      shape: form.value.shape,
      ocpus: isFlexible.value ? form.value.ocpus : undefined,
      memoryGb: isFlexible.value ? form.value.memoryGb : undefined
    }
  })
}

function openHuntFromWatch(w: CapacityWatchDTO) {
  const flex = w.shape.includes('Flex')
  openDrawer({
    kind: 'create-instance',
    defaultMode: 'hunt',
    accountId: w.accountId,
    region: w.region,
    hunt: {
      accountId: w.accountId,
      region: w.region,
      ad: w.availabilityDomain,
      shape: w.shape,
      ocpus: flex && w.ocpus > 0 ? w.ocpus : undefined,
      memoryGb: flex && w.memoryGb > 0 ? w.memoryGb : undefined
    }
  })
}

async function toggleWatch(w: CapacityWatchDTO) {
  if (togglingId.value === w.id) return
  togglingId.value = w.id
  try {
    const res = w.enabled ? await capApi.disable(w.id) : await capApi.enable(w.id)
    const i = watches.value.findIndex(x => x.id === w.id)
    if (i >= 0) watches.value[i] = res.watch
  } catch (err) {
    toastError(t.capNotify.cap.actionFailed, err)
  } finally {
    togglingId.value = ''
  }
}

function removeWatch(w: CapacityWatchDTO) {
  const acct = accountById(w.accountId)
  ask({
    level: 2,
    title: t.capNotify.cap.deleteTitle(`${w.shape} · ${w.availabilityDomainShort}`),
    body: t.capNotify.cap.deleteBody,
    target: `${acct.code} · ${w.region} · ${w.availabilityDomainShort}`,
    okLabel: t.common.delete,
    onConfirm: async () => {
      try {
        await capApi.remove(w.id)
        watches.value = watches.value.filter(x => x.id !== w.id)
        toast({ tone: 'success', title: t.capNotify.cap.deleted })
      } catch (err) {
        toastError(t.capNotify.cap.deleteFailed, err)
      }
    }
  })
}

/* ---------- 展示辅助 ---------- */

function shapeShort(shape: string): string {
  if (shape.includes('A1.Flex')) return 'A1.Flex'
  if (shape.includes('E2.1.Micro')) return 'E2.1.Micro'
  return shape.replace(/^VM\.Standard\./, '')
}

function cardMetaText(card: RegionMatrixCard): string {
  if (card.cooldownSec > 0) {
    return isEn.value
      ? `Cooldown ${card.cooldownSec}s · cached data kept`
      : `沿用缓存 · 避让限流 (${card.cooldownSec}s)`
  }
  if (card.freshnessKind === 'live' && card.checkedIso) {
    return isEn.value
      ? `${relativeTime(card.checkedIso)} · live probe`
      : `${relativeTime(card.checkedIso)} · 实时实测`
  }
  if (card.freshnessKind === 'l1' && card.checkedIso) {
    return isEn.value
      ? `${relativeTime(card.checkedIso)} · L1 cache`
      : `${relativeTime(card.checkedIso)} · L1 缓存`
  }
  if (card.freshnessKind === 'watch') {
    const when = card.checkedIso ? relativeTime(card.checkedIso) : (isEn.value ? 'Watched' : '已监控')
    return isEn.value ? `${when} · watch cache` : `${when} · 监控缓存`
  }
  return isEn.value ? 'Not probed yet' : '尚未探测'
}

function checkedText(w: CapacityWatchDTO): string {
  if (!w.lastCheckedAt || w.lastCheckedAt.startsWith('1970')) return t.capNotify.cap.neverChecked
  return t.capNotify.cap.checked(relativeTime(w.lastCheckedAt))
}

const visibleWatches = computed(() =>
  watches.value.filter(w => matchesGlobalFilters(w.accountId, w.region))
)
const availableWatchCount = computed(() =>
  visibleWatches.value.filter(w => w.enabled && w.lastStatus === 'AVAILABLE').length
)
const probeIntervalMin = computed(() => Math.max(1, Math.round(probeInterval.value / 60)))

const pageSubtitleText = computed(() => {
  if (isEn.value) {
    return `Oracle read-only capacity report · ${totalAccountCount.value} accounts, ${totalRegionCount.value} subscribed regions · ${visibleWatches.value.length} watched, ${availableWatchCount.value} with capacity`
  }
  return `Oracle 官方只读容量报告 · ${totalAccountCount.value} 账号 ${totalRegionCount.value} 个订阅区域 · ${visibleWatches.value.length} 项持续监控，${availableWatchCount.value} 项有容量`
})

const specSummaryText = computed(() => {
  if (isFlexible.value) {
    return `${form.value.shape} (${form.value.ocpus}C / ${form.value.memoryGb}G)`
  }
  return isEn.value
    ? `${form.value.shape} (fixed 1C / 1G)`
    : `${form.value.shape} (固定 1C / 1G)`
})

const batchProgressPct = computed(() =>
  batchTotal.value > 0 ? Math.min(100, Math.round((batchDone.value / batchTotal.value) * 100)) : 0
)

onMounted(() => {
  void load()
  void loadNotifyStatus()
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  syncPolling()
  syncCooldownTimer()
})

onUnmounted(() => {
  stopBatchProbe()
  if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = 0
  }
  if (cooldownTimer) {
    window.clearInterval(cooldownTimer)
    cooldownTimer = 0
  }
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
})
</script>

<template>
  <div class="page cap-page">
    <!-- 页面头 -->
    <header class="page-head">
      <div class="min-w-0">
        <h1 class="page-title">{{ isEn ? 'Capacity Radar' : '容量雷达' }}</h1>
        <p class="page-sub" data-capacity-subtitle>{{ pageSubtitleText }}</p>
      </div>
      <div class="cap-head-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-capacity-refresh-btn
          :disabled="refreshing"
          @click="refresh()"
        >
          <span v-if="refreshing" class="btn-spin" aria-hidden="true" />
          <Icon v-else icon="tabler:refresh" width="14" height="14" aria-hidden="true" />
          <span>{{ isEn ? 'Refresh watch status' : '刷新监控状态' }}</span>
        </button>
      </div>
    </header>

    <LoadingBar :active="refreshing || batchRunning" />

    <p v-if="loadError" class="cap-load-err" role="alert">
      <Icon icon="tabler:alert-circle" width="15" height="15" class="shrink-0" aria-hidden="true" />
      <span>{{ loadError }}</span>
    </p>

    <!-- 精简单行提示条 + 可展开更多说明 + 右侧推送状态引导芯片 -->
    <section class="cap-notice" :aria-label="isEn ? 'Capacity notice & alert status' : '容量接口说明与通知状态'">
      <div class="cap-notice__main">
        <div class="cap-notice__info">
          <Icon icon="tabler:info-circle" width="15" height="15" class="cap-notice__icon" aria-hidden="true" />
          <span>{{ isEn
            ? 'Read-only API uses no quota; "Available" reflects host pool headroom, while creation still faces instant contention.'
            : '只读接口不消耗配额；显示「有容量」代表宿主机池有余量，实际创建仍受瞬时争抢影响。' }}</span>
          <button
            type="button"
            class="cap-notice__more-btn"
            data-notice-more-btn
            :aria-expanded="noticeOpen"
            aria-controls="cap-notice-detail"
            @click="noticeOpen = !noticeOpen"
          >
            <span>{{ noticeOpen ? (isEn ? 'Less' : '收起说明') : (isEn ? 'More details' : '更多说明') }}</span>
            <Icon
              icon="tabler:chevron-down"
              width="13"
              height="13"
              class="cap-chevron"
              :class="{ 'is-open': noticeOpen }"
              aria-hidden="true"
            />
          </button>
        </div>

        <button
          type="button"
          class="cap-notice__notify"
          :class="{ 'is-on': notifyReady && notifyCount > 0 }"
          data-capacity-notify-chip
          @click="goNotifySettings()"
        >
          <Icon icon="tabler:bell" width="14" height="14" class="shrink-0" aria-hidden="true" />
          <span v-if="notifyReady && notifyCount > 0">
            {{ isEn ? `Subscribed channels · ${notifyCount}` : `已订阅渠道 · ${notifyCount}` }}
          </span>
          <span v-else>
            {{ isEn ? 'Alerts off · Subscribe to capacity alerts' : '推送未开启 · 去订阅容量告警' }}
          </span>
          <Icon icon="tabler:arrow-up-right" width="13" height="13" class="shrink-0" aria-hidden="true" />
        </button>
      </div>

      <div
        id="cap-notice-detail"
        class="cap-fold"
        :class="{ 'is-open': noticeOpen }"
        :inert="!noticeOpen"
      >
        <div class="cap-fold__inner">
          <div class="cap-notice__detail-body">
            <p class="cap-notice__detail-line">{{ t.capNotify.cap.noteSubscribed }}</p>
            <p class="cap-notice__detail-line">
              {{ isEn
                ? 'Serial batch probe enforces OCI rate-limit pacing (>= 1.2s per region); on HTTP 429 it keeps cached results and cools down without marking accounts unhealthy.'
                : '批量探测严格遵循 OCI 限速保护（并发不超过 2、逐区间隔 >= 1.2s），触发 429 时沿用 L1 缓存并进入冷却倒计时，不会误标账号异常。' }}
            </p>
          </div>
        </div>
      </div>
    </section>

    <!-- 01 -> 02 垂直依赖脊柱 + 双平滑折叠容器 -->
    <div class="cap-steps">
      <!-- STEP 01：立即探测 · 账号 × 订阅区域平铺矩阵 -->
      <div class="cap-step-row">
        <div class="cap-step-rail" aria-hidden="true">
          <span class="cap-step-num mono">01</span>
          <span class="cap-step-line" />
        </div>

        <section
          class="cap-sec-card"
          data-setting-id="capacity-probe-matrix"
          data-step-section="probe"
          @reveal-setting="step1Open = true"
        >
          <button
            type="button"
            class="cap-sec-head"
            data-step-toggle="1"
            :aria-expanded="step1Open"
            aria-controls="cap-step1-fold"
            @click="step1Open = !step1Open"
          >
            <span class="cap-sec-head__left">
              <span class="cap-sec-head__icon" aria-hidden="true">
                <Icon icon="tabler:radar" width="18" height="18" />
              </span>
              <span class="cap-sec-head__titles">
                <span class="cap-sec-head__title-row">
                  <span class="cap-step-inline mono">01</span>
                  <span class="cap-sec-head__title">
                    {{ isEn ? 'Instant Probe · Account × Region Matrix' : '立即探测 · 账号 × 订阅区域平铺矩阵' }}
                  </span>
                </span>
                <span class="cap-sec-head__sub">
                  {{ isEn
                    ? 'Inspect all subscribed regions and AD availability at a glance, then watch or launch a hunt in one click.'
                    : '一屏查看全部已订阅区域与可用域库存，探测后一键加入监控或转抢机' }}
                </span>
              </span>
            </span>

            <span class="cap-sec-head__right">
              <span class="cap-sec-head__chips" data-step1-summary>
                <span class="cap-chip mono">
                  {{ isEn
                    ? `${visibleAccountCount} accts · ${visibleCards.length} regions`
                    : `${visibleAccountCount} 账号 · ${visibleCards.length} 个订阅区` }}
                </span>
                <span class="cap-chip mono" :class="{ 'cap-chip--ok': availableCardCount > 0 }">
                  {{ isEn ? `${availableCardCount} available` : `${availableCardCount} 处有容量` }}
                </span>
                <span v-if="cooldownCardCount > 0" class="cap-chip cap-chip--warn mono" data-step1-cooldown-chip>
                  {{ isEn ? `${cooldownCardCount} cooling down` : `${cooldownCardCount} 处 429 冷却` }}
                </span>
              </span>
              <Icon
                icon="tabler:chevron-down"
                width="18"
                height="18"
                class="cap-chevron"
                :class="{ 'is-open': step1Open }"
                aria-hidden="true"
              />
            </span>
          </button>

          <div
            id="cap-step1-fold"
            class="cap-fold"
            :class="{ 'is-open': step1Open }"
            :inert="!step1Open"
          >
            <div class="cap-fold__inner">
              <div class="cap-sec-body">
                <!-- 单行 36px 齐平规格与操作工具栏 -->
                <div class="cap-spec-bar" data-capacity-spec-bar>
                  <!-- 目标机型分段切换 -->
                  <div class="cap-spec-field cap-spec-field--shape">
                    <div class="cap-spec-label-row">
                      <span class="cap-spec-label">{{ isEn ? 'Target shape' : '目标机型' }}</span>
                    </div>
                    <div
                      class="cap-shape-seg"
                      role="radiogroup"
                      :aria-label="t.capNotify.cap.shape"
                      data-capacity-shape-radio
                    >
                      <button
                        v-for="(opt, idx) in SHAPE_OPTIONS"
                        :key="opt.value"
                        type="button"
                        role="radio"
                        class="cap-shape-seg__opt"
                        :class="{ 'is-active': form.shape === opt.value }"
                        :aria-checked="form.shape === opt.value"
                        :tabindex="form.shape === opt.value ? 0 : -1"
                        :data-shape-option="opt.value"
                        @click="selectShape(opt.value)"
                        @keydown="onShapeKeydown($event, idx)"
                      >
                        {{ opt.label }}
                      </button>
                    </div>
                  </div>

                  <!-- OCPU（切到 E2.1.Micro 时丝滑隐藏） -->
                  <div v-if="isFlexible" class="cap-spec-field cap-spec-field--num" data-capacity-ocpu-field>
                    <div class="cap-spec-label-row">
                      <label class="cap-spec-label" for="cap-ocpu-input">OCPU</label>
                      <span class="cap-preset-group" :aria-label="isEn ? 'OCPU presets' : 'OCPU 快捷预设'">
                        <button
                          v-for="n in OCPU_PRESETS"
                          :key="n"
                          type="button"
                          class="cap-preset-chip mono"
                          :class="{ 'is-active': form.ocpus === n }"
                          :data-ocpu-preset="n"
                          @click="applyOcpuPreset(n)"
                        >
                          {{ n }}
                        </button>
                      </span>
                    </div>
                    <div class="cap-input-wrap">
                      <input
                        id="cap-ocpu-input"
                        :value="form.ocpus"
                        data-capacity-ocpu-input
                        class="cap-input cap-input--unit mono"
                        type="number"
                        min="1"
                        max="64"
                        @input="clampOcpu(($event.target as HTMLInputElement).value)"
                      />
                      <span class="cap-unit mono">{{ isEn ? 'C' : '核' }}</span>
                    </div>
                  </div>

                  <!-- 内存（切到 E2.1.Micro 时丝滑隐藏） -->
                  <div v-if="isFlexible" class="cap-spec-field cap-spec-field--mem" data-capacity-mem-field>
                    <div class="cap-spec-label-row">
                      <label class="cap-spec-label" for="cap-mem-input">{{ isEn ? 'Memory' : '内存' }}</label>
                      <span class="cap-preset-group" :aria-label="isEn ? 'Memory presets' : '内存快捷预设'">
                        <button
                          v-for="gb in MEM_PRESETS"
                          :key="gb"
                          type="button"
                          class="cap-preset-chip mono"
                          :class="{ 'is-active': form.memoryGb === gb }"
                          :data-mem-preset="gb"
                          @click="applyMemPreset(gb)"
                        >
                          {{ gb }}
                        </button>
                      </span>
                    </div>
                    <div class="cap-input-wrap">
                      <input
                        id="cap-mem-input"
                        :value="form.memoryGb"
                        data-capacity-mem-input
                        class="cap-input cap-input--unit mono"
                        type="number"
                        min="1"
                        max="512"
                        @input="clampMem(($event.target as HTMLInputElement).value)"
                      />
                      <span class="cap-unit mono">GB</span>
                    </div>
                  </div>

                  <!-- 固定规格胶囊（仅 E2.1.Micro 展示，不留空白洞） -->
                  <div v-else class="cap-spec-field cap-spec-field--fixed" data-fixed-spec-pill>
                    <div class="cap-spec-label-row">
                      <span class="cap-spec-label">{{ isEn ? 'Fixed shape (no ShapeConfig)' : '固定配置（不传 ShapeConfig）' }}</span>
                    </div>
                    <div class="cap-fixed-pill mono">1 OCPU · 1 GB RAM · Always Free</div>
                  </div>

                  <!-- 快速筛选（180ms IME-safe 防抖） -->
                  <div class="cap-spec-field cap-spec-field--search">
                    <div class="cap-spec-label-row">
                      <label class="cap-spec-label" for="cap-matrix-search">{{ isEn ? 'Quick filter' : '快速筛选' }}</label>
                    </div>
                    <div class="cap-input-wrap">
                      <Icon icon="tabler:search" width="14" height="14" class="cap-search-ic" aria-hidden="true" />
                      <input
                        id="cap-matrix-search"
                        :value="rawSearch"
                        data-capacity-search-input
                        class="cap-input cap-input--search"
                        type="text"
                        :placeholder="isEn ? 'Code / alias / region…' : '搜代号 / 别名 / 区域…'"
                        @input="rawSearch = ($event.target as HTMLInputElement).value"
                        @compositionstart="onSearchCompositionStart"
                        @compositionend="onSearchCompositionEnd"
                      />
                      <button
                        v-if="rawSearch"
                        type="button"
                        class="cap-search-clear"
                        data-capacity-search-clear
                        :aria-label="isEn ? 'Clear filter' : '清空筛选'"
                        @click="clearSearch()"
                      >
                        <Icon icon="tabler:x" width="13" height="13" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <!-- 全屏唯一实心 Primary 按钮 -->
                  <div class="cap-spec-field cap-spec-field--action">
                    <div class="cap-spec-label-row">
                      <span class="cap-spec-label cap-spec-label--end">
                        {{ isEn ? 'Concurrency ≤ 2 · Anti-429' : '并发 ≤ 2 · 防 429' }}
                      </span>
                    </div>
                    <button
                      type="button"
                      class="btn btn--primary cap-probe-all-btn"
                      data-probe-all-btn
                      :disabled="batchRunning || probeableVisibleCards.length === 0"
                      @click="probeAllVisible()"
                    >
                      <span v-if="batchRunning" class="btn-spin" aria-hidden="true" />
                      <Icon v-else icon="tabler:radar" width="15" height="15" aria-hidden="true" />
                      <span>
                        {{ batchRunning
                          ? (isEn ? `Probing ${batchDone}/${batchTotal}…` : `探测中 ${batchDone}/${batchTotal}…`)
                          : (isEn ? 'Serial probe all' : '串行探测全部') }}
                      </span>
                    </button>
                  </div>
                </div>

                <!-- 规格摘要 + 顶栏联动提示 + 串行批量进度条 -->
                <div class="cap-spec-meta">
                  <div class="cap-spec-meta__left">
                    <Icon icon="tabler:shield-check" width="14" height="14" class="shrink-0" aria-hidden="true" />
                    <span>
                      {{ isEn ? 'Current probe spec: ' : '当前探测规格：' }}
                      <strong class="mono cap-spec-meta__val">{{ specSummaryText }}</strong>
                      {{ isEn ? ' · >= 1.2s per-region pacing' : ' · 逐区间隔 >= 1.2s 防触发 OCI 限流' }}
                    </span>
                  </div>

                  <div class="cap-spec-meta__right">
                    <button
                      v-if="hasGlobalFilter"
                      type="button"
                      class="cap-filter-pill"
                      data-clear-global-filter
                      @click="clearAllTopFilters()"
                    >
                      <Icon icon="tabler:filter" width="13" height="13" aria-hidden="true" />
                      <span>{{ isEn ? 'Global filter active · Reset' : '已联动顶栏筛选 · 清除筛选' }}</span>
                    </button>

                    <div v-if="batchRunning" class="cap-batch-prog" data-batch-progress role="status" aria-live="polite">
                      <span class="mono">{{ batchDone }}/{{ batchTotal }}</span>
                      <div class="cap-batch-prog__track">
                        <div class="cap-batch-prog__fill" :style="{ width: `${batchProgressPct}%` }" />
                      </div>
                      <button
                        type="button"
                        class="btn btn--xs"
                        data-batch-stop-btn
                        @click="stopBatchProbe()"
                      >
                        <Icon icon="tabler:player-stop" width="12" height="12" aria-hidden="true" />
                        <span>{{ isEn ? 'Stop' : '停止' }}</span>
                      </button>
                    </div>
                  </div>
                </div>

                <!-- 账号 × 订阅区域 2 列平铺卡片矩阵 -->
                <EmptyState
                  v-if="enabledAccounts.length === 0"
                  :title="isEn ? 'No OCI accounts connected yet' : '尚未接入任何 OCI 账号'"
                  :sub="isEn
                    ? 'Add your first OCI account to tile subscribed regions and probe live host capacity.'
                    : '接入首个 OCI 账号后，将自动平铺全部已订阅区域并支持一键探测与持续监控。'"
                  :action-label="t.accountsPage.addAccount"
                  @action="openDrawer({ kind: 'add-account' })"
                />

                <div v-else-if="visibleCards.length === 0" class="cap-empty-filter">
                  <p class="cap-empty-filter__title">
                    {{ isEn ? 'No subscribed regions match the current filter' : '未匹配到符合条件的订阅区域' }}
                  </p>
                  <p class="cap-empty-filter__sub">
                    {{ isEn ? 'Clear quick search or reset the topbar account/region scope.' : '可清空快速筛选关键词，或一键复位顶栏账号与区域筛选。' }}
                  </p>
                  <button type="button" class="btn btn--sm" @click="clearAllTopFilters()">
                    {{ isEn ? 'Reset filters' : '清除全部筛选' }}
                  </button>
                </div>

                <div v-else class="cap-matrix-grid" data-capacity-matrix>
                  <article
                    v-for="card in visibleCards"
                    :key="card.key"
                    class="cap-reg-card"
                    :class="{
                      'has-avail': card.hasAvailable,
                      'is-cooldown': card.cooldownSec > 0,
                      'is-filtered-hi': hasGlobalFilter
                    }"
                    :data-region-card="card.key"
                  >
                    <span
                      class="cap-reg-card__stripe"
                      :style="{ background: acctColor(card.account.colorIndex) }"
                      aria-hidden="true"
                    />

                    <div class="cap-reg-card__head">
                      <div class="cap-reg-card__acct">
                        <AccountChip :account="card.account" variant="chip" />
                        <span class="cap-reg-card__alias" :title="card.account.alias">{{ card.account.alias }}</span>
                        <span v-if="card.isHome" class="cap-home-tag">Home</span>
                      </div>

                      <div class="cap-reg-card__head-right">
                        <span class="cap-reg-code mono">{{ card.region }}</span>
                        <button
                          type="button"
                          class="btn btn--xs cap-probe-btn"
                          :data-probe-card="card.key"
                          :disabled="card.probing || card.cooldownSec > 0 || card.account.status === 'error'"
                          @click="probeCard(card)"
                        >
                          <span v-if="card.probing" class="btn-spin" aria-hidden="true" />
                          <Icon v-else-if="card.cooldownSec > 0" icon="tabler:clock" width="12" height="12" aria-hidden="true" />
                          <Icon v-else icon="tabler:radar" width="13" height="13" aria-hidden="true" />
                          <span v-if="card.probing">{{ isEn ? 'Probing…' : '探测中…' }}</span>
                          <span v-else-if="card.cooldownSec > 0" class="mono">
                            {{ isEn ? `${card.cooldownSec}s` : `冷却 ${card.cooldownSec}s` }}
                          </span>
                          <span v-else>{{ isEn ? 'Probe' : '立即探测' }}</span>
                        </button>
                      </div>
                    </div>

                    <div class="cap-reg-card__meta">
                      <span class="cap-reg-meta-txt mono">{{ cardMetaText(card) }}</span>
                      <span v-if="card.account.status === 'error'" class="cap-reg-acct-err">
                        <Icon icon="tabler:alert-triangle" width="12" height="12" aria-hidden="true" />
                        <span>{{ isEn ? 'Account auth issue' : '账号凭据异常' }}</span>
                      </span>
                    </div>

                    <p v-if="card.lastError" class="cap-reg-card__err mono" role="alert">
                      {{ card.lastError }}
                    </p>

                    <div class="cap-ad-list">
                      <div
                        v-for="ad in card.ads"
                        :key="ad.availabilityDomain || ad.short"
                        class="cap-ad-row"
                        :class="{
                          'is-avail': ad.status === 'AVAILABLE',
                          'is-cool': card.cooldownSec > 0
                        }"
                      >
                        <div class="cap-ad-row__left">
                          <span class="cap-ad-name mono">{{ ad.short }}</span>

                          <!-- 429 冷却降级胶囊（醒目琥珀，沿用缓存不标红） -->
                          <span
                            v-if="card.cooldownSec > 0"
                            class="cap-st-pill cap-st-pill--cool mono"
                            data-cooldown-badge
                          >
                            <Icon icon="tabler:clock" width="12" height="12" aria-hidden="true" />
                            <span>
                              {{ isEn
                                ? `429 cooldown ${card.cooldownSec}s · cached`
                                : `429 冷却 ${card.cooldownSec}s · 沿用缓存` }}
                            </span>
                          </span>

                          <!-- 可用域库存状态胶囊 -->
                          <span
                            v-if="ad.status === 'AVAILABLE'"
                            class="cap-st-pill cap-st-pill--avail"
                          >
                            <Icon icon="tabler:circle-check" width="12" height="12" aria-hidden="true" />
                            <span>
                              {{ isEn ? 'Available' : '有容量' }}
                              <template v-if="ad.availableCount > 0">
                                · <span class="mono">{{ t.capNotify.cap.available(ad.availableCount) }}</span>
                              </template>
                            </span>
                          </span>

                          <span
                            v-else-if="ad.status === 'OUT_OF_HOST_CAPACITY'"
                            class="cap-st-pill cap-st-pill--out"
                          >
                            <Icon icon="tabler:circle-minus" width="12" height="12" aria-hidden="true" />
                            <span>{{ isEn ? 'No capacity' : '无余量' }}</span>
                          </span>

                          <span
                            v-else-if="ad.status === 'HARDWARE_NOT_SUPPORTED'"
                            class="cap-st-pill cap-st-pill--cool"
                          >
                            <Icon icon="tabler:alert-triangle" width="12" height="12" aria-hidden="true" />
                            <span>{{ isEn ? 'Unsupported' : '机型不支持' }}</span>
                          </span>

                          <span
                            v-else-if="ad.status === 'ERROR'"
                            class="cap-st-pill cap-st-pill--err"
                            :title="ad.error"
                          >
                            <Icon icon="tabler:alert-circle" width="12" height="12" aria-hidden="true" />
                            <span>{{ isEn ? 'Probe error' : '探测失败' }}</span>
                          </span>

                          <span
                            v-else-if="card.cooldownSec === 0"
                            class="cap-st-pill cap-st-pill--unchecked"
                          >
                            <span>{{ isEn ? 'Not probed' : '未探测' }}</span>
                          </span>
                        </div>

                        <div class="cap-ad-row__actions">
                          <template v-if="!ad.placeholder && ad.availabilityDomain && !ad.error">
                            <button
                              type="button"
                              class="btn btn--xs"
                              :class="{ 'cap-watched-btn': isWatched(card.accountId, ad.availabilityDomain, form.shape) }"
                              data-capacity-watch-btn
                              :disabled="isWatched(card.accountId, ad.availabilityDomain, form.shape) || Boolean(watchingKey)"
                              @click="watchAd(card, ad)"
                            >
                              <span v-if="watchingKey === `${card.key}|${ad.availabilityDomain}`" class="btn-spin" aria-hidden="true" />
                              <Icon
                                v-else-if="isWatched(card.accountId, ad.availabilityDomain, form.shape)"
                                icon="tabler:check"
                                width="12"
                                height="12"
                                aria-hidden="true"
                              />
                              <Icon v-else icon="tabler:plus" width="12" height="12" aria-hidden="true" />
                              <span>
                                {{ watchingKey === `${card.key}|${ad.availabilityDomain}`
                                  ? (isEn ? 'Adding…' : '加入中…')
                                  : (isWatched(card.accountId, ad.availabilityDomain, form.shape)
                                      ? t.capNotify.cap.watched
                                      : t.capNotify.cap.watch) }}
                              </span>
                            </button>

                            <button
                              v-if="ad.status === 'AVAILABLE'"
                              type="button"
                              class="btn btn--xs cap-hunt-btn"
                              data-capacity-hunt-btn
                              @click="openHuntFromAd(card, ad)"
                            >
                              <span>{{ isEn ? 'Hunt' : '去抢机' }}</span>
                              <Icon icon="tabler:arrow-up-right" width="12" height="12" aria-hidden="true" />
                            </button>
                          </template>

                          <span v-else-if="card.cooldownSec > 0" class="cap-ad-hint">
                            {{ isEn ? 'Rate-limit backoff' : '避让限流' }}
                          </span>
                          <span v-else-if="ad.error" class="cap-ad-hint cap-ad-hint--err mono" :title="ad.error">
                            {{ ad.error }}
                          </span>
                          <span v-else class="cap-ad-hint">
                            {{ isEn ? 'Click Probe' : '待探测' }}
                          </span>
                        </div>
                      </div>
                    </div>
                  </article>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>

      <!-- STEP 02：持续监控 · 下游订阅列表 -->
      <div class="cap-step-row">
        <div class="cap-step-rail" aria-hidden="true">
          <span class="cap-step-num cap-step-num--secondary mono">02</span>
        </div>

        <section
          class="cap-sec-card stale-able"
          :class="{ 'is-stale': refreshing && watches.length > 0 }"
          data-setting-id="capacity-watch-list"
          data-step-section="watch"
          @reveal-setting="step2Open = true"
        >
          <button
            type="button"
            class="cap-sec-head"
            data-step-toggle="2"
            :aria-expanded="step2Open"
            aria-controls="cap-step2-fold"
            @click="step2Open = !step2Open"
          >
            <span class="cap-sec-head__left">
              <span class="cap-sec-head__icon" aria-hidden="true">
                <Icon icon="tabler:activity" width="18" height="18" />
              </span>
              <span class="cap-sec-head__titles">
                <span class="cap-sec-head__title-row">
                  <span class="cap-step-inline mono">02</span>
                  <span class="cap-sec-head__title">
                    {{ isEn ? 'Continuous Watch · Downstream Subscriptions' : '持续监控 · 下游订阅列表' }}
                  </span>
                </span>
                <span class="cap-sec-head__sub">
                  {{ isEn
                    ? `Added from Step 01 · Rechecks every ${probeIntervalMin} min and alerts only when availability changes.`
                    : `由 Step 01 探测结果加入 · 后台每 ${probeIntervalMin} 分钟低频复查，仅在库存状态变化时推送通知` }}
                </span>
              </span>
            </span>

            <span class="cap-sec-head__right">
              <span class="cap-sec-head__chips" data-step2-summary>
                <span class="cap-chip mono">
                  {{ isEn ? `${visibleWatches.length} watched` : `已监控 ${visibleWatches.length} 项` }}
                </span>
                <span class="cap-chip mono" :class="{ 'cap-chip--ok': availableWatchCount > 0 }">
                  {{ isEn ? `${availableWatchCount} available` : `有容量 ${availableWatchCount} 项` }}
                </span>
                <span class="cap-chip">
                  {{ isEn ? `Every ${probeIntervalMin} min` : `每 ${probeIntervalMin} 分钟复查` }}
                </span>
              </span>
              <Icon
                icon="tabler:chevron-down"
                width="18"
                height="18"
                class="cap-chevron"
                :class="{ 'is-open': step2Open }"
                aria-hidden="true"
              />
            </span>
          </button>

          <div
            id="cap-step2-fold"
            class="cap-fold"
            :class="{ 'is-open': step2Open }"
            :inert="!step2Open"
          >
            <div class="cap-fold__inner">
              <div class="cap-sec-body">
                <SkeletonRows v-if="loading && watches.length === 0" :rows="3" />

                <EmptyState
                  v-else-if="visibleWatches.length === 0"
                  :title="t.capNotify.cap.emptyTitle"
                  :sub="isEn
                    ? 'Probe any subscribed region in Step 01 above, then click Watch to track availability automatically.'
                    : '先在上方 Step 01 点击「立即探测」，再将目标可用域一键加入持续监控。有容量时推送通知。'"
                />

                <div v-else class="cap-watch-list" data-capacity-watch-list>
                  <div
                    v-for="w in visibleWatches"
                    :key="w.id"
                    class="cap-watch-row"
                    :class="{ 'is-paused': !w.enabled }"
                    :data-watch-row="w.id"
                  >
                    <span
                      class="cap-watch-row__stripe"
                      :style="{ background: acctColor(accountById(w.accountId).colorIndex) }"
                      aria-hidden="true"
                    />

                    <div>
                      <span v-if="!w.enabled" class="cap-st-pill cap-st-pill--out">
                        {{ isEn ? 'Paused' : '已暂停' }}
                      </span>
                      <span v-else-if="w.lastStatus === 'AVAILABLE'" class="cap-st-pill cap-st-pill--avail">
                        <Icon icon="tabler:circle-check" width="12" height="12" aria-hidden="true" />
                        <span>{{ isEn ? 'Available' : '有容量' }}</span>
                      </span>
                      <span v-else-if="w.lastStatus === 'HARDWARE_NOT_SUPPORTED'" class="cap-st-pill cap-st-pill--cool">
                        <Icon icon="tabler:alert-triangle" width="12" height="12" aria-hidden="true" />
                        <span>{{ w.statusText || (isEn ? 'Unsupported' : '机型不支持') }}</span>
                      </span>
                      <span v-else class="cap-st-pill cap-st-pill--out">
                        <Icon icon="tabler:circle-minus" width="12" height="12" aria-hidden="true" />
                        <span>{{ w.statusText || (isEn ? 'No capacity' : '无余量') }}</span>
                      </span>
                    </div>

                    <div>
                      <AccountChip :account="accountById(w.accountId)" />
                    </div>

                    <div class="cap-watch-reg mono">
                      {{ w.region }} · {{ w.availabilityDomainShort }}
                    </div>

                    <div class="cap-watch-spec mono">
                      {{ w.ocpus > 0
                        ? `${shapeShort(w.shape)} · ${w.ocpus}C / ${w.memoryGb}G`
                        : `${shapeShort(w.shape)} · ${isEn ? 'Fixed' : '固定'}` }}
                    </div>

                    <div class="cap-watch-time mono" :title="w.lastError || checkedText(w)">
                      <span v-if="w.lastError" class="cap-watch-err">{{ w.lastError }}</span>
                      <span v-else>{{ checkedText(w) }}</span>
                    </div>

                    <div class="cap-watch-actions">
                      <button
                        type="button"
                        class="btn btn--xs"
                        :class="{ 'cap-hunt-btn': w.enabled && w.lastStatus === 'AVAILABLE' }"
                        data-watch-hunt-btn
                        @click="openHuntFromWatch(w)"
                      >
                        <span>{{ isEn ? 'Hunt' : '去抢机' }}</span>
                        <Icon icon="tabler:arrow-up-right" width="12" height="12" aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        class="btn btn--xs"
                        :disabled="togglingId === w.id"
                        @click="toggleWatch(w)"
                      >
                        <span v-if="togglingId === w.id" class="btn-spin" aria-hidden="true" />
                        <span>{{ w.enabled ? t.capNotify.cap.pause : t.capNotify.cap.resume }}</span>
                      </button>

                      <button
                        type="button"
                        class="btn btn--xs btn--danger"
                        @click="removeWatch(w)"
                      >
                        {{ isEn ? 'Remove' : '移除' }}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cap-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.cap-load-err {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 14px;
  padding: 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid color-mix(in srgb, var(--destructive) 42%, var(--border));
  background: var(--danger-soft);
  color: var(--destructive);
  font-size: 12px;
  line-height: 18px;
}

/* =========================================================
   精简单行提示条 + 通知引导芯片
   ========================================================= */
.cap-notice {
  border-radius: var(--radius-lg);
  border: 1px solid var(--border);
  background: var(--card);
  margin-bottom: 18px;
  overflow: clip;
  background-clip: padding-box;
  box-shadow: var(--shadow-1);
}
.cap-notice__main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding: 9px 14px;
}
.cap-notice__info {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  flex: 1 1 320px;
  font-size: 12px;
  line-height: 18px;
  color: var(--muted-foreground);
}
.cap-notice__icon {
  color: var(--info);
  flex: 0 0 auto;
}
.cap-notice__more-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: 0;
  background: transparent;
  color: var(--primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  padding: 2px 5px;
  border-radius: 5px;
  white-space: nowrap;
  flex: 0 0 auto;
  transition: background-color var(--dur-fast) var(--ease-out);
}
.cap-notice__more-btn:hover {
  background: var(--accent-surface);
}
.cap-notice__notify {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  border: 1px solid color-mix(in srgb, var(--warning) 30%, var(--border));
  background: var(--warning-soft);
  color: var(--warning);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex: 0 0 auto;
  transition: transform var(--dur-press) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.cap-notice__notify:active { transform: scale(0.97); }
.cap-notice__notify:hover { border-color: var(--warning); }
.cap-notice__notify.is-on {
  border-color: color-mix(in srgb, var(--success) 32%, var(--border));
  background: var(--success-soft);
  color: var(--success);
}
.cap-notice__notify.is-on:hover { border-color: var(--success); }
.cap-notice__detail-body {
  padding: 10px 14px 12px;
  border-top: 1px solid var(--border-subtle);
  background: var(--muted);
  display: grid;
  gap: 6px;
}
.cap-notice__detail-line {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--muted-foreground);
}

/* =========================================================
   01 -> 02 垂直依赖脊柱与双平滑折叠容器
   ========================================================= */
.cap-steps {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.cap-step-row {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
}
.cap-step-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 14px;
}
.cap-step-num {
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  border-radius: var(--radius-full);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  background: var(--primary);
  color: var(--primary-foreground);
}
.cap-step-num--secondary {
  background: var(--accent-surface);
  color: var(--accent-foreground);
  border: 1px solid color-mix(in srgb, var(--primary) 32%, var(--border));
}
.cap-step-line {
  flex: 1 1 auto;
  width: 2px;
  min-height: 20px;
  margin-top: 8px;
  margin-bottom: -24px;
  background: linear-gradient(180deg, var(--primary) 0%, var(--border) 100%);
  opacity: 0.45;
  border-radius: 2px;
}
.cap-step-inline {
  display: none;
  height: 22px;
  padding: 0 6px;
  border-radius: 5px;
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 700;
  align-items: center;
  flex: 0 0 auto;
}

.cap-sec-card {
  min-width: 0;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-1);
  overflow: clip;
  background-clip: padding-box;
  scroll-margin-top: 88px;
}
.cap-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 13px 18px;
  border: 0;
  background: transparent;
  color: var(--foreground);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out);
}
.cap-sec-head:hover {
  background: var(--bg-hover);
}
.cap-sec-head__left {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
  flex: 1 1 auto;
}
.cap-sec-head__icon {
  width: 34px;
  height: 34px;
  flex: 0 0 34px;
  border-radius: 9px;
  background: var(--accent-surface);
  color: var(--accent-foreground);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.cap-sec-head__titles {
  min-width: 0;
  flex: 1 1 auto;
}
.cap-sec-head__title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cap-sec-head__title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--foreground);
}
.cap-sec-head__sub {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  line-height: 17px;
  color: var(--muted-foreground);
}
.cap-sec-head__right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
.cap-sec-head__chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cap-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.cap-chip--ok {
  background: var(--success-soft);
  color: var(--success);
  font-weight: 600;
}
.cap-chip--warn {
  background: var(--warning-soft);
  color: var(--warning);
  font-weight: 600;
}
.cap-chevron {
  color: var(--muted-foreground);
  flex: 0 0 auto;
  transition: transform 180ms var(--ease-out);
}
.cap-chevron.is-open {
  transform: rotate(180deg);
}

/* CSS Grid 0fr -> 1fr 平滑折叠 */
.cap-fold {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 180ms var(--ease-out);
}
.cap-fold.is-open {
  grid-template-rows: 1fr;
  transition-duration: 240ms;
}
.cap-fold__inner {
  min-height: 0;
  overflow: hidden;
}
.cap-sec-body {
  border-top: 1px solid var(--border);
  padding: 16px 18px 18px;
}

/* =========================================================
   Step 01 单行 36px 齐平规格与操作工具栏（零阶梯错位、1024px+ 单行零掉行）
   ========================================================= */
.cap-spec-bar {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.cap-spec-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.cap-spec-field--shape { flex: 0 0 auto; }
.cap-spec-field--num { flex: 0 0 112px; }
.cap-spec-field--mem { flex: 0 0 122px; }
.cap-spec-field--fixed { flex: 0 0 auto; }
.cap-spec-field--search { flex: 1 1 108px; min-width: 96px; }
.cap-spec-field--action { flex: 0 0 auto; margin-left: auto; }

.cap-spec-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 20px;
}
.cap-spec-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted-foreground);
  white-space: nowrap;
}
.cap-spec-label--end {
  margin-left: auto;
}
.cap-preset-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.cap-preset-chip {
  height: 20px;
  min-width: 20px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  line-height: 1;
  transition: background-color var(--dur-instant) var(--ease-out), color var(--dur-instant) var(--ease-out), border-color var(--dur-instant) var(--ease-out);
}
.cap-preset-chip:hover {
  color: var(--foreground);
  border-color: var(--border-control);
}
.cap-preset-chip.is-active {
  background: var(--accent-surface);
  border-color: var(--primary);
  color: var(--accent-foreground);
}

/* 36px 精确齐平分段切换（零 self-start 冲突） */
.cap-shape-seg {
  display: inline-flex;
  align-items: center;
  height: 36px;
  padding: 2px;
  gap: 2px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-control);
  background: var(--muted);
}
.cap-shape-seg__opt {
  height: 30px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.cap-shape-seg__opt:hover:not(.is-active) {
  color: var(--foreground);
}
.cap-shape-seg__opt.is-active {
  background: var(--card);
  color: var(--accent-foreground);
  border-color: var(--border);
  font-weight: 600;
  box-shadow: var(--shadow-1);
}

.cap-fixed-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 11px;
  border-radius: var(--radius-md);
  border: 1px dashed var(--border-control);
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 12px;
  white-space: nowrap;
}

.cap-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  height: 36px;
}
.cap-input {
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-control);
  background: var(--background);
  color: var(--foreground);
  font-size: 13px;
  transition: border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
}
.cap-input[type='number'] {
  appearance: textfield;
  -moz-appearance: textfield;
}
.cap-input[type='number']::-webkit-inner-spin-button,
.cap-input[type='number']::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
.cap-input:focus {
  border-color: var(--ring);
  box-shadow: var(--glow-accent);
  outline: none;
}
.cap-input--unit { padding-right: 34px; }
.cap-input--search { padding-left: 30px; padding-right: 26px; font-size: 12px; }
.cap-unit {
  position: absolute;
  right: 9px;
  font-size: 12px;
  color: var(--muted-foreground);
  pointer-events: none;
}
.cap-search-ic {
  position: absolute;
  left: 9px;
  color: var(--muted-foreground);
  pointer-events: none;
}
.cap-search-clear {
  position: absolute;
  right: 6px;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--muted-foreground);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}
.cap-search-clear:hover {
  background: var(--muted);
  color: var(--foreground);
}
.cap-probe-all-btn {
  height: 36px;
}

/* 规格摘要与批量进度条 */
.cap-spec-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-top: 10px;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--muted);
  font-size: 12px;
  color: var(--muted-foreground);
}
.cap-spec-meta__left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.cap-spec-meta__val {
  color: var(--foreground);
  font-weight: 600;
}
.cap-spec-meta__right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cap-filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: var(--radius-full);
  border: 1px solid color-mix(in srgb, var(--primary) 35%, var(--border));
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.cap-filter-pill:hover {
  border-color: var(--primary);
}
.cap-batch-prog {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.cap-batch-prog__track {
  width: 112px;
  height: 6px;
  border-radius: var(--radius-full);
  background: var(--card);
  border: 1px solid var(--border);
  overflow: hidden;
}
.cap-batch-prog__fill {
  height: 100%;
  border-radius: var(--radius-full);
  background: var(--primary);
  transition: width 200ms var(--ease-out);
}

/* =========================================================
   账号 × 订阅区域 2 列平铺卡片矩阵
   ========================================================= */
.cap-empty-filter {
  margin-top: 16px;
  padding: 28px 16px;
  border-radius: 10px;
  border: 1px dashed var(--border);
  text-align: center;
}
.cap-empty-filter__title {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground);
}
.cap-empty-filter__sub {
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--muted-foreground);
}

.cap-matrix-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 14px;
}

.cap-reg-card {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding-left: 3px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--background);
  overflow: clip;
  background-clip: padding-box;
  transition: border-color var(--dur-fast) var(--ease-out);
}
.cap-reg-card:hover {
  border-color: var(--border-control);
}
.cap-reg-card.has-avail {
  border-color: color-mix(in srgb, var(--primary) 42%, var(--border));
}
.cap-reg-card.is-cooldown {
  border-color: color-mix(in srgb, var(--warning) 42%, var(--border));
}
.cap-reg-card.is-filtered-hi {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary) 22%, transparent);
}
.cap-reg-card__stripe {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
}

.cap-reg-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 11px 12px 6px;
}
.cap-reg-card__acct {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.cap-reg-card__alias {
  font-size: 12px;
  font-weight: 500;
  color: var(--foreground);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cap-home-tag {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 600;
  line-height: 16px;
  white-space: nowrap;
  flex: 0 0 auto;
}
.cap-reg-card__head-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.cap-reg-code {
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}
.cap-probe-btn {
  white-space: nowrap;
}

.cap-reg-card__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 12px 8px;
  font-size: 12px;
  color: var(--muted-foreground);
}
.cap-reg-meta-txt {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cap-reg-acct-err {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--destructive);
  font-size: 12px;
  font-weight: 500;
  flex: 0 0 auto;
}
.cap-reg-card__err {
  margin: 0 12px 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--destructive);
  font-size: 12px;
  line-height: 17px;
  word-break: break-word;
}

.cap-ad-list {
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
}
.cap-ad-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 40px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-subtle);
}
.cap-ad-row:last-child { border-bottom: 0; }
.cap-ad-row.is-avail {
  background: color-mix(in srgb, var(--success-soft) 55%, transparent);
}
.cap-ad-row.is-cool {
  background: color-mix(in srgb, var(--warning-soft) 55%, transparent);
}
.cap-ad-row__left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  min-width: 0;
  flex: 1 1 auto;
}
.cap-ad-name {
  min-width: 34px;
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 600;
  color: var(--foreground);
}
.cap-st-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  line-height: 1;
}
.cap-st-pill--avail {
  background: var(--success-soft);
  color: var(--success);
  font-weight: 600;
}
.cap-st-pill--out {
  background: var(--muted);
  color: var(--muted-foreground);
}
.cap-st-pill--cool {
  background: var(--warning-soft);
  color: var(--warning);
  font-weight: 600;
}
.cap-st-pill--err {
  background: var(--danger-soft);
  color: var(--destructive);
  font-weight: 600;
}
.cap-st-pill--unchecked {
  background: transparent;
  border: 1px dashed var(--border-control);
  color: var(--muted-foreground);
}

.cap-ad-row__actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  white-space: nowrap;
}
.cap-watched-btn {
  border-color: color-mix(in srgb, var(--primary) 35%, var(--border));
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.cap-hunt-btn {
  border-color: color-mix(in srgb, var(--primary) 42%, var(--border));
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-weight: 600;
}
.cap-hunt-btn:hover:not(:disabled) {
  border-color: var(--primary);
  background: var(--success-soft);
}
.cap-ad-hint {
  font-size: 12px;
  color: var(--text-tertiary);
  white-space: nowrap;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cap-ad-hint--err {
  color: var(--destructive);
}

/* =========================================================
   Step 02 下游持续监控订阅列表（固定列轨，零按钮跳位）
   ========================================================= */
.cap-watch-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  background: var(--background);
}
.cap-watch-row {
  position: relative;
  display: grid;
  grid-template-columns: 88px 72px minmax(0, 1.15fr) minmax(0, 1fr) minmax(68px, auto) auto;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 8px 12px 8px 15px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background-color var(--dur-fast) var(--ease-out), opacity var(--dur-fast) var(--ease-out);
}
.cap-watch-row > div {
  min-width: 0;
}
.cap-watch-row:last-child { border-bottom: 0; }
.cap-watch-row:hover { background: var(--bg-hover); }
.cap-watch-row.is-paused { opacity: 0.56; }
.cap-watch-row__stripe {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
}
.cap-watch-reg {
  font-size: 12px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cap-watch-spec {
  font-size: 12px;
  color: var(--foreground);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cap-watch-time {
  font-size: 12px;
  color: var(--text-tertiary);
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cap-watch-err {
  color: var(--destructive);
}
.cap-watch-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  white-space: nowrap;
}

/* =========================================================
   响应式适配（1024-1199px 紧凑笔记本 / 平板 / 移动 390px / 320px）
   ========================================================= */
@media (max-width: 1199px) {
  .cap-step-row {
    grid-template-columns: 28px minmax(0, 1fr);
    gap: 8px;
  }
  .cap-step-num {
    width: 26px;
    height: 26px;
    flex: 0 0 26px;
  }
  .cap-sec-body {
    padding: 14px;
  }
  .cap-spec-bar {
    gap: 6px;
  }
  .cap-shape-seg__opt {
    padding: 0 7px;
  }
  .cap-spec-field--num {
    flex: 0 0 104px;
  }
  .cap-spec-field--mem {
    flex: 0 0 108px;
  }
  .cap-spec-field--search {
    flex: 1 1 88px;
    min-width: 80px;
  }
  .cap-input--unit {
    padding: 0 26px 0 8px;
  }
  .cap-unit {
    right: 7px;
  }
  .cap-probe-all-btn {
    padding: 0 10px;
    font-size: 12px;
    gap: 5px;
  }
}

@media (max-width: 1099px) {
  .cap-shape-seg__opt {
    padding: 0 6px;
  }
  .cap-matrix-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .cap-watch-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding: 11px 12px 11px 15px;
  }
  .cap-watch-time {
    text-align: left;
    margin-left: auto;
  }
  .cap-watch-actions {
    flex: 1 0 100%;
    justify-content: flex-end;
    flex-wrap: wrap;
    padding-top: 6px;
    border-top: 1px solid var(--border-subtle);
  }
}

@media (max-width: 767px) {
  .cap-step-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
  .cap-step-rail { display: none; }
  .cap-step-inline { display: inline-flex; }
  .cap-sec-head {
    padding: 12px;
    flex-wrap: wrap;
  }
  .cap-sec-head__right {
    width: 100%;
    justify-content: space-between;
    padding-top: 4px;
  }
  .cap-sec-body { padding: 12px; }
  .cap-spec-bar { align-items: stretch; gap: 10px; }
  .cap-spec-label-row {
    height: auto;
    min-height: 24px;
    flex-wrap: wrap;
    gap: 8px;
  }
  .cap-spec-field--shape,
  .cap-spec-field--num,
  .cap-spec-field--mem,
  .cap-spec-field--search,
  .cap-spec-field--action,
  .cap-spec-field--fixed {
    flex: 1 1 100%;
    margin-left: 0;
  }
  .cap-shape-seg { width: 100%; }
  .cap-shape-seg__opt { flex: 1; }
  .cap-probe-all-btn { width: 100%; }
  .cap-input { font-size: 16px; }
  .cap-reg-card__head { flex-wrap: wrap; }
  .cap-ad-row { flex-wrap: wrap; padding: 8px 10px; }
  .cap-watch-time { margin-left: 0; }
  .cap-watch-actions { justify-content: flex-start; }
}

@media (max-width: 767px), (pointer: coarse) {
  .cap-preset-group {
    gap: 8px;
  }
  .cap-preset-chip {
    min-width: 44px;
    min-height: 44px;
    height: 44px;
    padding: 0 10px;
    font-size: 13px;
    border-radius: var(--radius-md);
  }
  .cap-shape-seg {
    height: auto;
    min-height: 48px;
    padding: 3px;
    gap: 4px;
  }
  .cap-shape-seg__opt {
    min-width: 44px;
    min-height: 44px;
    height: auto;
    padding: 8px 10px;
  }
  .cap-notice__more-btn {
    min-width: 44px;
    min-height: 44px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--muted);
  }
  .cap-notice__notify {
    min-width: 44px;
    min-height: 44px;
    height: auto;
    padding: 8px 14px;
  }
  .cap-filter-pill {
    min-width: 44px;
    min-height: 44px;
    height: auto;
    padding: 8px 12px;
  }
  .cap-input-wrap,
  .cap-input {
    height: 44px;
  }
  .cap-input--search {
    padding-right: 46px;
  }
  .cap-search-clear {
    min-width: 44px;
    min-height: 44px;
    width: 44px;
    height: 44px;
    right: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cap-fold,
  .cap-chevron {
    transition: none;
  }
}
</style>

<style>
/* 非 scoped 暗色与减弱动效覆盖（遵循 scoped 禁 :global(...) 后代红线） */
html.dark .cap-shape-seg__opt.is-active {
  background: var(--popover);
  color: var(--primary);
  border-color: rgba(255, 255, 255, 0.12);
}
html[data-motion='reduced'] .cap-fold,
html[data-motion='reduced'] .cap-chevron {
  transition: none !important;
}
html[data-motion='reduced'] .cap-notice__notify:active {
  transform: none !important;
}
</style>
