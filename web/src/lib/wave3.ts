/**
 * Wave 3 纯逻辑、校验器与格式化工具（零 DOM 强依赖，全覆盖单测）：
 * 1. WebSSH / SFTP / noVNC 终端总闸门禁与 WS 帧编解码
 * 2. SFTP 路径规范化与面包屑分段
 * 3. 多粒度流量监控时间窗/粒度联动与字节/bps 格式化
 * 4. Telegram Bot 表单校验与 Chat ID 处理
 * 5. AES-256-GCM 加密备份口令强度校验与 dry-run -> RESTORE 两阶段门禁
 */
import type {
  BackupConflictItemDTO,
  BackupDryRunResultDTO,
  BackupRestoreMode,
  SshAuthType,
  TerminalStatusDTO,
  TgBotMode,
  TrafficGranularity,
  TrafficWindow
} from '@/api/types'
import { formatBits, formatBytes } from './format'
import { parseTagTokens, validateChatIdToken } from './tagChips'

export type Lang = 'zh-CN' | 'en'

/* ============================================================================
 * 1. Terminal Master Gate & WebSSH WebSocket Framing
 * ========================================================================== */

export interface TerminalGateState {
  enabled: boolean
  locked: boolean
  activeSsh: number
  activeVnc: number
  activeTotal: number
  reason: string
}

export function evaluateTerminalGate(
  status: TerminalStatusDTO | null | undefined,
  lang: Lang = 'zh-CN'
): TerminalGateState {
  const isEn = lang === 'en'
  const enabled = Boolean(status?.websshEnabled)
  const activeSsh = Math.max(0, Number(status?.activeSshSessions ?? 0))
  const activeVnc = Math.max(0, Number(status?.activeVncSessions ?? 0))
  return {
    enabled,
    locked: !enabled,
    activeSsh,
    activeVnc,
    activeTotal: activeSsh + activeVnc,
    reason: enabled
      ? ''
      : (isEn
        ? 'Terminal master switch is disabled. Verify Tier 2 admin password at top-right to enable WebSSH, SFTP & noVNC.'
        : '远程终端总闸当前已关闭，请先在右上角完成 Tier 2 管理员验密开启后再发起 WebSSH / SFTP / noVNC 连接。')
  }
}

export type SshWsServerFrame =
  | { type: 'ready'; host: string }
  | { type: 'output'; data: string }
  | { type: 'error'; message: string }
  | { type: 'closed' }

export function parseSshWsFrame(raw: string): SshWsServerFrame | null {
  if (!raw || typeof raw !== 'string') return null
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>
    if (!obj || typeof obj !== 'object') return null
    const kind = String(obj.type ?? '')
    if (kind === 'ready') {
      return { type: 'ready', host: typeof obj.host === 'string' ? obj.host : '' }
    }
    if (kind === 'output') {
      return { type: 'output', data: typeof obj.data === 'string' ? obj.data : '' }
    }
    if (kind === 'error') {
      return {
        type: 'error',
        message: typeof obj.message === 'string' && obj.message ? obj.message : 'Unknown SSH error'
      }
    }
    if (kind === 'closed') {
      return { type: 'closed' }
    }
    return null
  } catch {
    return null
  }
}

export function serializeSshInputFrame(data: string): string {
  return JSON.stringify({ type: 'input', data })
}

export function serializeSshResizeFrame(cols: number, rows: number): string {
  const safeCols = Math.max(10, Math.min(500, Math.round(cols || 80)))
  const safeRows = Math.max(4, Math.min(200, Math.round(rows || 24)))
  return JSON.stringify({ type: 'resize', cols: safeCols, rows: safeRows })
}

export function serializeSshPingFrame(): string {
  return JSON.stringify({ type: 'ping' })
}

export function buildWsUrl(
  path: string,
  params?: Record<string, string | number | undefined>,
  loc?: { protocol: string; host: string }
): string {
  const locationObj = loc ?? (typeof window !== 'undefined' ? window.location : { protocol: 'https:', host: 'localhost' })
  const proto = locationObj.protocol === 'https:' ? 'wss:' : 'ws:'
  const cleanPath = path.startsWith('/') ? path : `/${path}`
  const qs = new URLSearchParams()
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v))
    }
  }
  const query = qs.toString()
  return `${proto}//${locationObj.host}${cleanPath}${query ? `?${query}` : ''}`
}

export interface SshConnectionFormState {
  name: string
  accountId: string
  instanceId: string
  host: string
  port: number
  username: string
  authType: SshAuthType
  secret: string
  passphrase: string
}

export function validateSshConnectionForm(
  form: SshConnectionFormState,
  opts: { isEdit?: boolean; hasExistingSecret?: boolean; lang?: Lang } = {}
): string {
  const isEn = opts.lang === 'en'
  if (!form.name.trim()) {
    return isEn ? 'Connection name is required.' : '请填写连接档案名称。'
  }
  if (!form.host.trim()) {
    return isEn ? 'Host IP or hostname is required.' : '请填写主机公网 IP 或域名。'
  }
  const port = Number(form.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return isEn ? 'Port must be an integer between 1 and 65535.' : '端口必须为 1–65535 之间的整数。'
  }
  if (!form.username.trim()) {
    return isEn ? 'SSH username is required.' : '请填写 SSH 登录用户名。'
  }
  const needsSecret = !opts.isEdit || !opts.hasExistingSecret
  if (needsSecret && !form.secret.trim()) {
    return form.authType === 'key'
      ? (isEn ? 'SSH private key (PEM/OpenSSH) is required.' : '请粘贴 SSH 私钥内容。')
      : (isEn ? 'SSH password is required.' : '请填写 SSH 登录密码。')
  }
  return ''
}

export function buildCloudShellUrl(region?: string): string {
  const r = (region || '').trim()
  if (!r) return 'https://cloud.oracle.com/?cloudshell=true'
  return `https://cloud.oracle.com/?region=${encodeURIComponent(r)}&cloudshell=true`
}

/* ============================================================================
 * 2. SFTP Path Normalization & Breadcrumbs
 * ========================================================================== */

export function normalizeSftpPath(rawPath: string): string {
  const input = (rawPath || '').replace(/\\/g, '/').trim()
  if (!input || input === '/') return '/'
  const parts = input.split('/')
  const stack: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      stack.pop()
    } else {
      stack.push(seg)
    }
  }
  return '/' + stack.join('/')
}

export function joinSftpPath(baseDir: string, childName: string): string {
  const cleanChild = (childName || '').trim()
  if (!cleanChild) return normalizeSftpPath(baseDir)
  if (cleanChild.startsWith('/')) return normalizeSftpPath(cleanChild)
  const dir = normalizeSftpPath(baseDir)
  return normalizeSftpPath(dir === '/' ? `/${cleanChild}` : `${dir}/${cleanChild}`)
}

export function parentSftpPath(rawPath: string): string {
  const norm = normalizeSftpPath(rawPath)
  if (norm === '/') return '/'
  const idx = norm.lastIndexOf('/')
  return idx <= 0 ? '/' : norm.slice(0, idx)
}

export interface SftpBreadcrumb {
  label: string
  path: string
}

export function splitSftpBreadcrumbs(rawPath: string): SftpBreadcrumb[] {
  const norm = normalizeSftpPath(rawPath)
  const crumbs: SftpBreadcrumb[] = [{ label: '/', path: '/' }]
  if (norm === '/') return crumbs
  const parts = norm.slice(1).split('/')
  let acc = ''
  for (const seg of parts) {
    acc += `/${seg}`
    crumbs.push({ label: seg, path: acc })
  }
  return crumbs
}

export function validateSftpEntryName(name: string, lang: Lang = 'zh-CN'): string {
  const isEn = lang === 'en'
  const trimmed = name.trim()
  if (!trimmed) return isEn ? 'Name cannot be empty.' : '名称不能为空。'
  if (trimmed === '.' || trimmed === '..') {
    return isEn ? 'Name cannot be "." or "..".' : '名称不能为 "." 或 ".."。'
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return isEn ? 'Name must not contain path separators.' : '名称不能包含路径分隔符（/ 或 \\）。'
  }
  return ''
}

/* ============================================================================
 * 3. Traffic Multi-Granularity Formatting & Window Constraints
 * ========================================================================== */

export const TRAFFIC_GRANULARITIES: readonly TrafficGranularity[] = ['1m', '5m', '1h', '1d']
export const TRAFFIC_WINDOWS: readonly TrafficWindow[] = ['1h', '6h', '24h', '7d', '30d']

/** OCI 10 TB Always Free 月度免费出站基线（1024 进制：10 * 1024^4） */
export const OCI_FREE_EGRESS_BYTES = 10 * 1024 ** 4

/** 根据时间窗推荐合理的默认粒度，避免 30d + 1m 产生数万点卡顿，同时允许用户手动切换 */
export function recommendedGranularityForWindow(window: TrafficWindow): TrafficGranularity {
  switch (window) {
    case '1h': return '1m'
    case '6h': return '5m'
    case '24h': return '1h'
    case '7d': return '1h'
    case '30d': return '1d'
  }
}

export function formatTrafficBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  return formatBytes(bytes)
}

export function formatTrafficBps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 bps'
  return formatBits(bps)
}

export function computeFreeQuotaPercent(usedBytes: number, quotaBytes = OCI_FREE_EGRESS_BYTES): number {
  if (!Number.isFinite(usedBytes) || usedBytes <= 0 || !Number.isFinite(quotaBytes) || quotaBytes <= 0) {
    return 0
  }
  return Math.min(100, Number(((usedBytes / quotaBytes) * 100).toFixed(2)))
}

export function formatTrafficTimestamp(
  ts: string | number,
  granularity: TrafficGranularity,
  intlLocale = 'zh-CN'
): string {
  const d = typeof ts === 'number' ? new Date(ts) : new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (granularity === '1d') return md
  if (granularity === '1m' || granularity === '5m') return `${md} ${hm}`
  return `${md} ${d.toLocaleTimeString(intlLocale, { hour: '2-digit', minute: '2-digit', hour12: false })}`
}

/* ============================================================================
 * 4. Telegram Bot Form Validation & Chat IDs
 * ========================================================================== */

export const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'UTC',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London'
] as const

export interface TgBotFormState {
  enabled: boolean
  mode: TgBotMode
  botToken: string
  webhookUrl: string
  webhookSecret: string
  chatIdsText: string
  proxyId: string
  dailyReportEnabled: boolean
  dailyReportHour: number
  dailyReportTimezone: string
}

export function parseTgChatIds(raw: string | string[]): string[] {
  const tokens = Array.isArray(raw)
    ? raw.map(s => String(s).trim()).filter(Boolean)
    : parseTagTokens(raw)
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of tokens) {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

export interface TgBotGuardState {
  hasSavedToken: boolean
  hasEffectiveToken: boolean
  chatIds: string[]
  validChatIds: string[]
  hasValidChatIds: boolean
  hasSavedChatIds: boolean
  /** 是否允许勾选启用 Telegram Bot 双向控制 */
  canEnableBot: boolean
  enableLockReason: string
  /** 是否允许配置每日定时运维播报 */
  canConfigureDailyReport: boolean
  dailyReportLockReason: string
  /** 是否允许发起「测试发送」 */
  canTestSend: boolean
  testLockReason: string
  /** 是否允许立即触发每日播报 */
  canRunDailyReportNow: boolean
  runDailyLockReason: string
}

/**
 * Telegram Bot 强依赖能力门禁（与 Go 后端 internal/tgbot/config.go & bot.go 同源）：
 * - 启用双向控制、开启每日播报均依赖「有效 Bot Token（已保存或草稿已填）」且「至少 1 个合法白名单 Chat ID」；
 * - 测试发送依赖已保存 Bot Token；
 * - 立即触发日报依赖已保存 Bot Token 且已保存白名单 Chat ID。
 */
export function evaluateTgBotGuards(
  form: Pick<TgBotFormState, 'botToken' | 'chatIdsText' | 'dailyReportEnabled'>,
  config?: { hasBotToken?: boolean; chatIds?: string[] } | null,
  lang: Lang = 'zh-CN'
): TgBotGuardState {
  const isEn = lang === 'en'
  const hasSavedToken = Boolean(config?.hasBotToken)
  const hasEffectiveToken = hasSavedToken || Boolean(form.botToken.trim())
  const chatIds = parseTgChatIds(form.chatIdsText)
  const validChatIds = chatIds.filter(validateChatIdToken)
  const hasValidChatIds = chatIds.length > 0 && validChatIds.length === chatIds.length
  const hasSavedChatIds = Boolean(config?.chatIds && config.chatIds.length > 0)

  const canEnableBot = hasEffectiveToken && hasValidChatIds
  let enableLockReason = ''
  if (!hasEffectiveToken && !hasValidChatIds) {
    enableLockReason = isEn
      ? 'Fill in a Bot Token and add at least one authorized Chat ID first to unlock Telegram Bot control.'
      : '请先填写 Bot Token 并添加至少一个授权白名单 Chat ID 后再开启双向交互控制。'
  } else if (!hasEffectiveToken) {
    enableLockReason = isEn
      ? 'Enter or save a valid Bot Token first to unlock Telegram Bot control.'
      : '请先填写有效的 Bot Token 后再开启双向交互控制。'
  } else if (!hasValidChatIds) {
    enableLockReason = isEn
      ? 'Add at least one valid numeric Chat ID to the whitelist before enabling Telegram Bot.'
      : '请先在白名单中添加至少一个合法数字 Chat ID 后再开启双向交互控制。'
  }

  const canConfigureDailyReport = hasEffectiveToken && hasValidChatIds
  const dailyReportLockReason = canConfigureDailyReport
    ? ''
    : (isEn
      ? 'Configure Bot Token and at least one whitelisted Chat ID above to unlock scheduled daily reports.'
      : '请先在上方填写 Bot Token 并配置至少一个白名单 Chat ID 后，再启用和配置每日定时运维播报。')

  const canTestSend = hasSavedToken
  const testLockReason = canTestSend
    ? ''
    : (isEn
      ? 'Save a valid Bot Token first to unlock Test Send.'
      : '请先填写并保存 Bot Token 后再使用「测试发送」。')

  const canRunDailyReportNow = hasSavedToken && hasSavedChatIds
  const runDailyLockReason = canRunDailyReportNow
    ? ''
    : (!hasSavedToken
      ? (isEn
        ? 'Save a valid Bot Token and Chat ID whitelist first to send a daily report now.'
        : '请先保存 Bot Token 与白名单 Chat ID 后再立即触发每日播报。')
      : (isEn
        ? 'Save at least one whitelisted Chat ID first to send a daily report now.'
        : '请先保存至少一个白名单 Chat ID 后再立即触发每日播报。'))

  return {
    hasSavedToken,
    hasEffectiveToken,
    chatIds,
    validChatIds,
    hasValidChatIds,
    hasSavedChatIds,
    canEnableBot,
    enableLockReason,
    canConfigureDailyReport,
    dailyReportLockReason,
    canTestSend,
    testLockReason,
    canRunDailyReportNow,
    runDailyLockReason
  }
}

export function validateTgBotForm(
  form: TgBotFormState,
  opts: { hasExistingToken?: boolean; lang?: Lang } = {}
): string {
  const isEn = opts.lang === 'en'
  const chatIds = parseTgChatIds(form.chatIdsText)

  for (const id of chatIds) {
    if (!validateChatIdToken(id)) {
      return isEn
        ? `Invalid Telegram Chat ID "${id}". Must be a 5–20 digit integer (negative allowed for groups).`
        : `无效的 Telegram Chat ID「${id}」，须为 5–20 位纯数字（群组允许负号开头）。`
    }
  }

  if (form.enabled) {
    if (!form.botToken.trim() && !opts.hasExistingToken) {
      return isEn
        ? 'Bot Token is required before enabling Telegram Bot.'
        : '启用 Telegram Bot 前必须填写有效的 Bot Token。'
    }
    if (chatIds.length === 0) {
      return isEn
        ? 'Add at least one authorized Chat ID before enabling Telegram Bot.'
        : '启用 Telegram Bot 前请至少配置一个授权 Chat ID 白名单，防止被陌生人控制。'
    }
    if (form.mode === 'webhook') {
      const url = form.webhookUrl.trim()
      if (!url) {
        return isEn
          ? 'Webhook URL is required in Webhook mode.'
          : 'Webhook 模式下必须填写公网可达的 HTTPS Webhook URL。'
      }
      if (!/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) {
        return isEn
          ? 'Telegram Webhook URL must start with https://.'
          : 'Telegram 官方要求 Webhook URL 必须使用 https:// 协议。'
      }
    }
  }

  if (form.dailyReportEnabled) {
    const hour = Number(form.dailyReportHour)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      return isEn
        ? 'Daily report hour must be an integer between 0 and 23.'
        : '每日播报小时必须为 0–23 之间的整数。'
    }
    if (!form.dailyReportTimezone.trim()) {
      return isEn
        ? 'Daily report timezone is required.'
        : '请选择每日播报时区。'
    }
  }

  return ''
}

/* ============================================================================
 * 5. Encrypted Backup Passphrase & Two-Phase Dry-Run -> RESTORE Gate
 * ========================================================================== */

export const BACKUP_MIN_PASSPHRASE_LEN = 12
export const BACKUP_RESTORE_PHRASE = 'RESTORE'

export interface PassphraseStrengthResult {
  valid: boolean
  length: number
  score: 0 | 1 | 2 | 3 | 4
  level: 'too-short' | 'weak' | 'fair' | 'strong'
  checks: {
    minLength: boolean
    upper: boolean
    lower: boolean
    digit: boolean
    symbol: boolean
  }
}

export function evaluatePassphraseStrength(passphrase: string): PassphraseStrengthResult {
  const value = passphrase || ''
  const length = value.length
  const checks = {
    minLength: length >= BACKUP_MIN_PASSPHRASE_LEN,
    upper: /[A-Z]/.test(value),
    lower: /[a-z]/.test(value),
    digit: /\d/.test(value),
    symbol: /[^A-Za-z0-9]/.test(value)
  }
  if (!checks.minLength) {
    return { valid: false, length, score: 0, level: 'too-short', checks }
  }
  const variety = [checks.upper, checks.lower, checks.digit, checks.symbol].filter(Boolean).length
  if (variety <= 1) return { valid: true, length, score: 1, level: 'weak', checks }
  if (variety === 2 || length < 16) {
    return { valid: true, length, score: variety >= 3 ? 3 : 2, level: variety >= 3 ? 'strong' : 'fair', checks }
  }
  return { valid: true, length, score: 4, level: 'strong', checks }
}

export function formatBackupFilename(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return `cf-oci-backup-${stamp}.enc.json`
}

export function parseBackupJsonText(raw: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || !raw.trim()) {
    return { ok: false, error: 'Empty backup file' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Backup root must be a JSON object' }
    }
    return { ok: true, data: parsed as Record<string, unknown> }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' }
  }
}

export interface BackupRestoreGateResult {
  allowed: boolean
  reason: string
}

export function evaluateBackupRestoreGate(opts: {
  dryRun: BackupDryRunResultDTO | null
  mode: BackupRestoreMode
  acknowledged: boolean
  confirmPhrase: string
  lang?: Lang
}): BackupRestoreGateResult {
  const isEn = opts.lang === 'en'
  if (!opts.dryRun || !opts.dryRun.ok) {
    return {
      allowed: false,
      reason: isEn
        ? 'Run Step 1 dry-run verification first and confirm no blocking errors.'
        : '请先完成第 1 步 Dry-Run 预校验并确认无阻断错误后，再执行恢复。'
    }
  }
  if (opts.dryRun.mode && opts.dryRun.mode !== opts.mode) {
    return {
      allowed: false,
      reason: isEn
        ? 'Restore mode changed since last dry-run. Please re-run Step 1 dry-run.'
        : '恢复模式已变更，请重新执行第 1 步 Dry-Run 预校验。'
    }
  }
  if (!opts.acknowledged) {
    return {
      allowed: false,
      reason: isEn
        ? 'Confirm you have reviewed the dry-run entity counts and conflicts.'
        : '请先勾选确认已核对 Dry-Run 差异清单与警告项。'
    }
  }
  if (opts.confirmPhrase.trim() !== BACKUP_RESTORE_PHRASE) {
    return {
      allowed: false,
      reason: isEn
        ? `Type "${BACKUP_RESTORE_PHRASE}" to unlock atomic restore.`
        : `请输入确认词「${BACKUP_RESTORE_PHRASE}」以解锁原子恢复。`
    }
  }
  return { allowed: true, reason: '' }
}

const BACKUP_ENTITY_ZH: Record<string, string> = {
  // camelCase 复数（store.BackupCounts 主键）
  accounts: 'OCI 账号',
  proxies: '代理池条目',
  notifyChannels: '通知渠道',
  automationTasks: '自动化换 IP/升配任务',
  huntTasks: '抢机守候任务',
  capacityWatches: '容量监控任务',
  sshConnections: 'SSH 连接档案',
  settings: '系统设置项',
  auditLogs: '审计日志',
  instanceNotes: '实例备注',
  // camelCase 单数（backupsvc.ConflictItem.Entity）
  account: 'OCI 账号',
  proxy: '代理池条目',
  notifyChannel: '通知渠道',
  automationTask: '自动化换 IP/升配任务',
  huntTask: '抢机守候任务',
  capacityWatch: '容量监控任务',
  sshConnection: 'SSH 连接档案',
  setting: '系统设置项',
  auditLog: '审计日志',
  // snake_case 历史兼容
  notification_channels: '通知渠道',
  notification_channel: '通知渠道',
  automation_tasks: '自动化换 IP/升配任务',
  automation_task: '自动化换 IP/升配任务',
  hunt_tasks: '抢机守候任务',
  hunt_task: '抢机守候任务',
  capacity_watches: '容量监控任务',
  capacity_watch: '容量监控任务',
  ssh_connections: 'SSH 连接档案',
  ssh_connection: 'SSH 连接档案',
  audit_logs: '审计日志',
  audit_log: '审计日志',
  instance_notes: '实例备注'
}

const BACKUP_ENTITY_EN: Record<string, string> = {
  accounts: 'OCI Accounts',
  proxies: 'Proxy Pool Items',
  notifyChannels: 'Notification Channels',
  automationTasks: 'Automation Tasks',
  huntTasks: 'Hunt Tasks',
  capacityWatches: 'Capacity Watches',
  sshConnections: 'SSH Connections',
  settings: 'Settings Entries',
  auditLogs: 'Audit Logs',
  instanceNotes: 'Instance Notes',
  account: 'OCI Account',
  proxy: 'Proxy Pool Item',
  notifyChannel: 'Notification Channel',
  automationTask: 'Automation Task',
  huntTask: 'Hunt Task',
  capacityWatch: 'Capacity Watch',
  sshConnection: 'SSH Connection',
  setting: 'Setting Entry',
  auditLog: 'Audit Log',
  notification_channels: 'Notification Channels',
  notification_channel: 'Notification Channel',
  automation_tasks: 'Automation Tasks',
  automation_task: 'Automation Task',
  hunt_tasks: 'Hunt Tasks',
  hunt_task: 'Hunt Task',
  capacity_watches: 'Capacity Watches',
  capacity_watch: 'Capacity Watch',
  ssh_connections: 'SSH Connections',
  ssh_connection: 'SSH Connection',
  audit_logs: 'Audit Logs',
  audit_log: 'Audit Log',
  instance_notes: 'Instance Notes'
}

export function formatBackupEntityLabel(key: string, lang: Lang = 'zh-CN'): string {
  const map = lang === 'en' ? BACKUP_ENTITY_EN : BACKUP_ENTITY_ZH
  return map[key] ?? key
}

export interface NormalizedBackupConflict {
  entity: string
  entityLabel: string
  key: string
  action: string
  actionLabel: string
  tone: 'warning' | 'danger' | 'muted'
  isStructured: boolean
}

export function formatBackupConflictAction(
  action: string,
  lang: Lang = 'zh-CN'
): { label: string; tone: 'warning' | 'danger' | 'muted' } {
  const isEn = lang === 'en'
  const norm = String(action || '').trim().toLowerCase()
  if (norm === 'overwrite') {
    return { label: isEn ? 'Overwrite' : '覆盖', tone: 'warning' }
  }
  if (norm === 'replace') {
    return { label: isEn ? 'Replace' : '替换', tone: 'danger' }
  }
  if (norm === 'skip') {
    return { label: isEn ? 'Skip' : '跳过', tone: 'muted' }
  }
  return { label: action || (isEn ? 'Conflict' : '冲突'), tone: 'warning' }
}

export function normalizeBackupConflict(
  item: BackupConflictItemDTO | string,
  lang: Lang = 'zh-CN'
): NormalizedBackupConflict {
  if (typeof item === 'string') {
    return {
      entity: '',
      entityLabel: lang === 'en' ? 'Notice' : '冲突项',
      key: item,
      action: '',
      actionLabel: '',
      tone: 'warning',
      isStructured: false
    }
  }
  const entity = String(item.entity ?? '').trim()
  const key = String(item.key ?? '').trim()
  const action = String(item.action ?? '').trim()
  const act = formatBackupConflictAction(action, lang)
  return {
    entity,
    entityLabel: entity ? formatBackupEntityLabel(entity, lang) : (lang === 'en' ? 'Item' : '条目'),
    key: key || '—',
    action,
    actionLabel: act.label,
    tone: act.tone,
    isStructured: true
  }
}
