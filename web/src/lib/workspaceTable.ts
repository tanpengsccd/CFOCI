/**
 * CFOCI v3 账号优先工作台与实例平铺表纯函数核心引擎：
 * - 多维排序（默认 / 已用流量 / 实例磁盘 / 剩余可用磁盘 / 剩余可用核心 / 实例规格）
 * - 分组模式同步重排账号卡片与账号内实例，平铺模式跨账号统一排序
 * - 支持实例名、IP、账号别名/短代号、区域、开放端口（含端口区间与 all）实时检索
 * - 可建结论徽标、流量与规格格式化、分页切片与列宽拖拽/双击复位持久化
 */

export type WorkspaceSortKey =
  | 'default'
  | 'egress'
  | 'disk'
  | 'remainingDisk'
  | 'remainingCores'
  | 'shape'

export type WorkspaceSortDir = 'desc' | 'asc'
export type WorkspaceStatusFilter = 'all' | 'running' | 'stopped'

/** OCI 友好的长周期自动刷新档位（0=手动默认，5分/15分/30分；彻底移除 30s/60s 伤号高频档） */
export const REFRESH_INTERVAL_PRESETS = [0, 300, 900, 1800] as const
export type RefreshIntervalPreset = (typeof REFRESH_INTERVAL_PRESETS)[number]

/**
 * 归一化并迁移老浏览器存储的旧高频自动刷新值（15/30/60/180 等 < 300s 均降级归位为 0 手动）。
 */
export function normalizeRefreshInterval(raw: string | number | null | undefined, fallback: RefreshIntervalPreset = 0): RefreshIntervalPreset {
  if (raw === null || raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  if (n < 300) return 0
  if (REFRESH_INTERVAL_PRESETS.includes(n as RefreshIntervalPreset)) {
    return n as RefreshIntervalPreset
  }
  return fallback
}

export interface WorkspaceAccountModel {
  id: string
  alias: string
  code: string
  colorIndex: number
  homeRegion: string
  regions: string[]
  status: string
  statusMessage?: string
  lastError?: string
  accountMayBeInvalid?: boolean
  enabled?: boolean
  permScore: number | null
  permissions?: { ok: number; missing: number; unknown: number; checkedAt: string } | null
  activeHuntCount: number
  remainingArmOcpu: number | null
  remainingArmMemGb: number | null
  remainingAmdMicro: number | null
  remainingFreeDiskGb: number | null
  idleVolumeGb: number | null
  idleVolumeCount: number | null
  monthlyEgressGb: number | null
  monthlyEgressLimitGb: number
  creatableSummary: string
  quotaEstimated?: boolean
  resourcesAt: string | null
  syncState?: 'fresh' | 'cached' | 'partial' | 'cooldown'
  syncWarning?: string
  syncedAt?: number | null
  quotaSyncedAt?: number | null
  cooldownUntil?: number | null
  cooldownRemainingSec?: number
  rateLimited?: boolean
  pendingRefresh?: boolean
}

export interface WorkspaceInstanceModel {
  id: string
  accountId: string
  accountAlias: string
  accountCode: string
  accountColorIndex: number
  name: string
  region: string
  ad: string
  shape: string
  ocpu: number
  memGb: number
  bootGb: number
  vpu: number
  publicIp: string
  privateIp: string
  ipv6: string[]
  state: string
  monthlyEgressGb: number | null
  openPorts: string[]
  openPortsKnown: boolean
  securityListId: string | null
  securityListName: string | null
  securityListIds: string[]
  sharedSubnetInstanceCount: number | null
  note?: string
  createdAt?: string
  lastError?: string
  anomaly?: boolean
  busy?: boolean
}

export interface ResizableColumnDef {
  key: string
  labelZh: string
  labelEn: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  align?: 'left' | 'right' | 'center'
  resizable?: boolean
  fixed?: boolean
  sortKey?: WorkspaceSortKey
}

export const WORKSPACE_PAGE_SIZES = [10, 20, 50] as const
export type WorkspacePageSize = (typeof WORKSPACE_PAGE_SIZES)[number]

/** 端口表达式匹配（支持精确端口、区间如 8000-8100 与 all 全通） */
export function portMatchesQuery(openPorts: readonly string[], queryToken: string): boolean {
  const q = queryToken.trim().toLowerCase()
  if (!q || openPorts.length === 0) return false
  const isNum = /^\d{1,5}$/.test(q)
  const targetPort = isNum ? Number(q) : NaN
  for (const raw of openPorts) {
    const p = raw.trim().toLowerCase()
    if (!p) continue
    if (p === q || p.includes(q)) return true
    if (isNum) {
      if (p === 'all') return true
      const range = /^(\d{1,5})[-–~](\d{1,5})$/.exec(p)
      if (range) {
        const min = Number(range[1])
        const max = Number(range[2])
        if (targetPort >= min && targetPort <= max) return true
      }
    }
  }
  return false
}

export function matchesStatusFilter(state: string, filter: WorkspaceStatusFilter): boolean {
  if (filter === 'running') return state === 'RUNNING'
  if (filter === 'stopped') return state === 'STOPPED'
  return state !== 'TERMINATED'
}

export function matchesWorkspaceSearch(
  inst: WorkspaceInstanceModel,
  account: WorkspaceAccountModel | undefined,
  rawQuery: string
): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const terms = q.split(/\s+/).filter(Boolean)
  const hay = [
    inst.name,
    inst.publicIp,
    inst.privateIp,
    inst.ipv6.join(' '),
    inst.region,
    inst.ad,
    inst.shape,
    inst.accountAlias,
    inst.accountCode,
    account?.alias ?? '',
    account?.code ?? '',
    account?.homeRegion ?? '',
    inst.note ?? '',
    inst.openPorts.join(' ')
  ].join(' ').toLowerCase()

  return terms.every(term => hay.includes(term) || portMatchesQuery(inst.openPorts, term))
}

export function matchesAccountSearch(
  account: WorkspaceAccountModel,
  accountInstances: readonly WorkspaceInstanceModel[],
  rawQuery: string
): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const hay = `${account.alias} ${account.code} ${account.homeRegion} ${account.regions.join(' ')}`.toLowerCase()
  const terms = q.split(/\s+/).filter(Boolean)
  if (terms.every(term => hay.includes(term))) return true
  return accountInstances.some(inst => matchesWorkspaceSearch(inst, account, q))
}

function compareNullableNum(a: number | null | undefined, b: number | null | undefined, dir: WorkspaceSortDir): number {
  const aValid = typeof a === 'number' && Number.isFinite(a)
  const bValid = typeof b === 'number' && Number.isFinite(b)
  if (!aValid && !bValid) return 0
  if (!aValid) return 1
  if (!bValid) return -1
  if (a === b) return 0
  return dir === 'desc' ? b - a : a - b
}

function shapeWeight(ocpu: number, memGb: number): number {
  return (ocpu || 0) * 1000 + (memGb || 0)
}

export function sortWorkspaceInstances(
  instances: readonly WorkspaceInstanceModel[],
  accountMap: ReadonlyMap<string, WorkspaceAccountModel>,
  sortKey: WorkspaceSortKey,
  sortDir: WorkspaceSortDir
): WorkspaceInstanceModel[] {
  const list = [...instances]
  if (sortKey === 'default') return list

  list.sort((a, b) => {
    const accA = accountMap.get(a.accountId)
    const accB = accountMap.get(b.accountId)
    let cmp = 0
    switch (sortKey) {
      case 'egress':
        cmp = compareNullableNum(a.monthlyEgressGb, b.monthlyEgressGb, sortDir)
        break
      case 'disk':
        cmp = compareNullableNum(a.bootGb > 0 ? a.bootGb : null, b.bootGb > 0 ? b.bootGb : null, sortDir)
        break
      case 'remainingDisk':
        cmp = compareNullableNum(accA?.remainingFreeDiskGb, accB?.remainingFreeDiskGb, sortDir)
        break
      case 'remainingCores':
        cmp = compareNullableNum(accA?.remainingArmOcpu, accB?.remainingArmOcpu, sortDir)
        if (cmp === 0) cmp = compareNullableNum(accA?.remainingArmMemGb, accB?.remainingArmMemGb, sortDir)
        break
      case 'shape':
        cmp = compareNullableNum(shapeWeight(a.ocpu, a.memGb), shapeWeight(b.ocpu, b.memGb), sortDir)
        break
    }
    return cmp !== 0 ? cmp : a.name.localeCompare(b.name)
  })
  return list
}

export interface GroupedAccountBucket {
  account: WorkspaceAccountModel
  instances: WorkspaceInstanceModel[]
  totalDiskGb: number
  runningCount: number
  stoppedCount: number
}

export function groupAndSortAccounts(
  accounts: readonly WorkspaceAccountModel[],
  instances: readonly WorkspaceInstanceModel[],
  sortKey: WorkspaceSortKey,
  sortDir: WorkspaceSortDir
): GroupedAccountBucket[] {
  const accountMap = new Map(accounts.map(a => [a.id, a]))
  const byAccount = new Map<string, WorkspaceInstanceModel[]>()
  for (const inst of instances) {
    const arr = byAccount.get(inst.accountId)
    if (arr) arr.push(inst)
    else byAccount.set(inst.accountId, [inst])
  }

  const buckets: GroupedAccountBucket[] = accounts.map(account => {
    const rawInsts = byAccount.get(account.id) ?? []
    const sortedInsts = sortWorkspaceInstances(rawInsts, accountMap, sortKey, sortDir)
    const totalDiskGb = sortedInsts.reduce((sum, i) => sum + (i.bootGb || 0), 0)
    const runningCount = sortedInsts.filter(i => i.state === 'RUNNING').length
    const stoppedCount = sortedInsts.filter(i => i.state === 'STOPPED').length
    return { account, instances: sortedInsts, totalDiskGb, runningCount, stoppedCount }
  })

  if (sortKey === 'default') return buckets

  buckets.sort((a, b) => {
    let cmp = 0
    switch (sortKey) {
      case 'egress':
        cmp = compareNullableNum(a.account.monthlyEgressGb, b.account.monthlyEgressGb, sortDir)
        break
      case 'disk':
        cmp = compareNullableNum(a.totalDiskGb, b.totalDiskGb, sortDir)
        break
      case 'remainingDisk':
        cmp = compareNullableNum(a.account.remainingFreeDiskGb, b.account.remainingFreeDiskGb, sortDir)
        break
      case 'remainingCores':
        cmp = compareNullableNum(a.account.remainingArmOcpu, b.account.remainingArmOcpu, sortDir)
        if (cmp === 0) cmp = compareNullableNum(a.account.remainingArmMemGb, b.account.remainingArmMemGb, sortDir)
        break
      case 'shape': {
        const maxA = a.instances.reduce((m, i) => Math.max(m, shapeWeight(i.ocpu, i.memGb)), 0)
        const maxB = b.instances.reduce((m, i) => Math.max(m, shapeWeight(i.ocpu, i.memGb)), 0)
        cmp = compareNullableNum(maxA, maxB, sortDir)
        break
      }
    }
    return cmp !== 0 ? cmp : a.account.alias.localeCompare(b.account.alias)
  })
  return buckets
}

export interface PaginatedSlice<T> {
  items: T[]
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
  startIndex: number
  endIndex: number
}

export function paginateItems<T>(
  items: readonly T[],
  requestedPage: number,
  requestedPageSize: number
): PaginatedSlice<T> {
  const pageSize = WORKSPACE_PAGE_SIZES.includes(requestedPageSize as WorkspacePageSize)
    ? requestedPageSize
    : 20
  const totalCount = items.length
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const page = Math.max(1, Math.min(Math.trunc(requestedPage || 1), totalPages))
  const start = (page - 1) * pageSize
  const slice = items.slice(start, start + pageSize)
  return {
    items: slice,
    page,
    pageSize,
    totalCount,
    totalPages,
    startIndex: totalCount === 0 ? 0 : start + 1,
    endIndex: start + slice.length
  }
}

export interface CreatableBadge {
  tone: 'emerald' | 'warning' | 'danger' | 'neutral'
  label: string
}

export function resolveCreatableBadge(
  acc: Pick<WorkspaceAccountModel, 'remainingArmOcpu' | 'remainingAmdMicro' | 'remainingFreeDiskGb' | 'status'>,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): CreatableBadge {
  const en = lang === 'en'
  if (acc.status === 'error') {
    return { tone: 'danger', label: en ? 'Account Error' : '账号异常' }
  }
  const arm = acc.remainingArmOcpu
  const amd = acc.remainingAmdMicro
  const disk = acc.remainingFreeDiskGb
  if (arm === null && amd === null) {
    return { tone: 'neutral', label: en ? 'Quota Pending' : '额度待确认' }
  }
  const hasDisk = disk === null || disk >= 47
  const canArm = (arm ?? 0) > 0 && hasDisk
  const canAmd = (amd ?? 0) > 0 && hasDisk
  if (canArm && canAmd) return { tone: 'emerald', label: en ? 'ARM + AMD Ready' : '可建 ARM / AMD' }
  if (canArm) return { tone: 'emerald', label: en ? 'ARM Ready' : '可建 ARM' }
  if (canAmd) return { tone: 'warning', label: en ? 'AMD Only' : '仅余 AMD' }
  if (!hasDisk) return { tone: 'danger', label: en ? 'Disk Full' : '免费盘已满' }
  return { tone: 'danger', label: en ? 'Free Tier Full' : '免费额度已满' }
}

export function formatEgressGb(gb: number | null | undefined): string {
  if (gb === null || gb === undefined || !Number.isFinite(gb)) return '—'
  if (gb === 0) return '0 GB'
  if (gb >= 1024) return `${(gb / 1024).toFixed(2)} TB`
  if (gb >= 100) return `${Math.round(gb)} GB`
  if (gb >= 10) return `${gb.toFixed(1)} GB`
  return `${gb.toFixed(2)} GB`
}

export function shortShapeName(shape: string): string {
  return shape
    .replace(/^VM\.Standard\./, '')
    .replace(/^BM\.Standard\./, 'BM.')
}

export function clampColWidth(col: Pick<ResizableColumnDef, 'minWidth' | 'maxWidth'>, widthPx: number): number {
  if (!Number.isFinite(widthPx)) return col.minWidth
  return Math.round(Math.max(col.minWidth, Math.min(col.maxWidth, widthPx)))
}

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function loadPersistedWidths(
  storageKey: string,
  defs: readonly ResizableColumnDef[],
  storage: StorageLike | null = getDefaultStorage()
): Record<string, number> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(storageKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const defMap = new Map(defs.map(d => [d.key, d]))
    const out: Record<string, number> = {}
    for (const [key, val] of Object.entries(parsed)) {
      const def = defMap.get(key)
      if (def && typeof val === 'number' && Number.isFinite(val)) {
        out[key] = clampColWidth(def, val)
      }
    }
    return out
  } catch {
    return {}
  }
}

export function savePersistedWidths(
  storageKey: string,
  widths: Record<string, number>,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(storageKey, JSON.stringify(widths))
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function buildGridTemplate(
  defs: readonly ResizableColumnDef[],
  widths: Readonly<Record<string, number>>,
  flexKeys: ReadonlySet<string> = new Set(['instance', 'accountInstance'])
): string {
  return defs
    .map(col => {
      const w = widths[col.key]
      if (w) return `${w}px`
      if (flexKeys.has(col.key)) return `minmax(${col.defaultWidth}px, 1fr)`
      return `${col.defaultWidth}px`
    })
    .join(' ')
}

export function computeTotalMinWidth(
  defs: readonly ResizableColumnDef[],
  widths: Readonly<Record<string, number>>
): number {
  return defs.reduce((sum, col) => sum + (widths[col.key] ?? col.defaultWidth), 0)
}
