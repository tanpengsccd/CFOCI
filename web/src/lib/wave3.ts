/**
 * Wave 3 纯逻辑、校验器与格式化工具（零 DOM 强依赖，全覆盖单测）：
 * 1. Cloud Shell 区域直达与实例控制台连接命令解析
 * 2. 多粒度流量监控时间窗/粒度联动与字节/bps 格式化
 * 3. Telegram Bot（Cloudflare Workers 原生 Webhook 模式）表单校验、随机密钥与强依赖门禁
 * 4. PBKDF2-SHA256 + AES-256-GCM 加密备份口令强度校验与 dry-run -> RESTORE 两阶段门禁
 */
import type {
  BackupConflictItemDTO,
  BackupDryRunResultDTO,
  BackupRestoreMode,
  InstanceConsoleConnectionItemDTO,
  TrafficGranularity,
  TrafficWindow
} from '@/api/types'
import { formatBits, formatBytes } from './format'
import { parseTagTokens, validateChatIdToken } from './tagChips'

export type Lang = 'zh-CN' | 'en'

/* ============================================================================
 * 1. Cloud Shell & OCI Console Connection Rescue Helpers
 * ========================================================================== */

export function buildCloudShellUrl(region?: string): string {
  const r = (region || '').trim()
  if (!r) return 'https://cloud.oracle.com/?cloudshell=true'
  return `https://cloud.oracle.com/?region=${encodeURIComponent(r)}&cloudshell=true`
}

export interface ConsoleCommandPair {
  serialCommand: string
  vncCommand: string
}

export function resolveConsoleCommands(
  item: Pick<
    InstanceConsoleConnectionItemDTO,
    'serialConsoleCommand' | 'connectionString' | 'vncConsoleCommand' | 'vncConnectionString'
  > | null | undefined
): ConsoleCommandPair {
  if (!item) return { serialCommand: '', vncCommand: '' }
  return {
    serialCommand: (item.serialConsoleCommand || item.connectionString || '').trim(),
    vncCommand: (item.vncConsoleCommand || item.vncConnectionString || '').trim()
  }
}

export interface AccountCloudShellTarget {
  key: string
  accountId: string
  accountCode: string
  accountAlias: string
  colorIndex: number
  region: string
  url: string
}

export function buildAccountCloudShellTargets(
  accounts: ReadonlyArray<{
    id: string
    code: string
    alias: string
    colorIndex: number
    status?: string
    regions: readonly string[]
  }>
): AccountCloudShellTarget[] {
  const out: AccountCloudShellTarget[] = []
  for (const acc of accounts) {
    if (acc.status === 'disabled') continue
    const uniqueRegions = [...new Set((acc.regions ?? []).map(r => r.trim()).filter(Boolean))]
    for (const region of uniqueRegions) {
      out.push({
        key: `${acc.id}:${region}`,
        accountId: acc.id,
        accountCode: acc.code,
        accountAlias: acc.alias,
        colorIndex: acc.colorIndex,
        region,
        url: buildCloudShellUrl(region)
      })
    }
  }
  return out
}

/* ============================================================================
 * 2. Traffic Multi-Granularity Formatting & Window Constraints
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
 * 3. Telegram Bot Form Validation, Webhook Secret & Guards (Workers Webhook)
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
  botToken: string
  webhookSecret: string
  chatIdsText: string
  dailyReportEnabled: boolean
  dailyReportHour: number
  dailyReportTimezone: string
}

const WEBHOOK_SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'

/** 生成符合 Telegram Bot API secret_token 规范（A-Za-z0-9_-，长度 1–256）的随机验签密钥。 */
export function generateWebhookSecret(length = 32): string {
  const safeLen = Math.max(16, Math.min(128, Math.round(length)))
  const bytes = new Uint8Array(safeLen)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < safeLen; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  let out = ''
  for (let i = 0; i < safeLen; i++) {
    out += WEBHOOK_SECRET_ALPHABET[bytes[i]! % WEBHOOK_SECRET_ALPHABET.length]
  }
  return out
}

export function buildTgWebhookUrl(origin?: string): string {
  const raw = (origin ?? (typeof window !== 'undefined' ? window.location?.origin ?? '' : '')).trim().replace(/\/+$/, '')
  return raw ? `${raw}/api/tgbot/webhook` : 'https://example.com/api/tgbot/webhook'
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
  /** 是否允许一键注册 Webhook 到 Telegram */
  canRegisterWebhook: boolean
  registerWebhookLockReason: string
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
 * Telegram Bot 强依赖能力门禁（与 Workers 后端同源）：
 * - 启用双向控制、开启每日播报均依赖「有效 Bot Token（已保存或草稿已填）」且「至少 1 个合法白名单 Chat ID」；
 * - 注册 Webhook 依赖已保存 Bot Token 且已保存至少 1 个白名单 Chat ID（草稿未保存前提示先保存）；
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

  const canRegisterWebhook = hasSavedToken && hasSavedChatIds
  let registerWebhookLockReason = ''
  if (!hasEffectiveToken && !hasValidChatIds) {
    registerWebhookLockReason = isEn
      ? 'Configure and save Bot Token and at least one whitelisted Chat ID first to register Webhook with Telegram.'
      : '请先填写并保存 Bot Token 与至少一个白名单 Chat ID 后，再注册 Webhook 到 Telegram。'
  } else if (!hasEffectiveToken) {
    registerWebhookLockReason = isEn
      ? 'Fill in and save a valid Bot Token first to register Webhook with Telegram.'
      : '请先填写并保存有效的 Bot Token 后再注册 Webhook 到 Telegram。'
  } else if (!hasValidChatIds) {
    registerWebhookLockReason = isEn
      ? 'Add and save at least one valid numeric Chat ID first to register Webhook with Telegram.'
      : '请先添加并保存至少一个合法白名单 Chat ID 后再注册 Webhook 到 Telegram。'
  } else if (!canRegisterWebhook) {
    registerWebhookLockReason = isEn
      ? 'Save your Bot Token & Chat ID whitelist configuration below first, then click Register Webhook.'
      : '请先点击下方保存 Bot Token 与白名单配置，落库后再向 Telegram 注册 Webhook。'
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
    canRegisterWebhook,
    registerWebhookLockReason,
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

  const secret = form.webhookSecret.trim()
  if (secret && !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    return isEn
      ? 'Webhook Secret may only contain letters, digits, "_" and "-" (max 256 chars).'
      : 'Webhook 验签密钥仅允许包含字母、数字、下划线与连字符（1–256 位）。'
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
 * 4. Encrypted Backup Passphrase & Two-Phase Dry-Run -> RESTORE Gate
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
  return `cfoci-backup-${stamp}.enc.json`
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
  proxies: '历史代理条目',
  notifyChannels: '通知渠道',
  automationTasks: '自动化换 IP/升配任务',
  huntTasks: '抢机守候任务',
  capacityWatches: '容量监控任务',
  sshConnections: '历史 SSH 档案',
  settings: '系统设置项',
  auditLogs: '审计日志',
  instanceNotes: '实例备注',
  // camelCase 单数
  account: 'OCI 账号',
  proxy: '历史代理条目',
  notifyChannel: '通知渠道',
  automationTask: '自动化换 IP/升配任务',
  huntTask: '抢机守候任务',
  capacityWatch: '容量监控任务',
  sshConnection: '历史 SSH 档案',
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
  ssh_connections: '历史 SSH 档案',
  ssh_connection: '历史 SSH 档案',
  audit_logs: '审计日志',
  audit_log: '审计日志',
  instance_notes: '实例备注'
}

const BACKUP_ENTITY_EN: Record<string, string> = {
  accounts: 'OCI Accounts',
  proxies: 'Legacy Proxy Items',
  notifyChannels: 'Notification Channels',
  automationTasks: 'Automation Tasks',
  huntTasks: 'Hunt Tasks',
  capacityWatches: 'Capacity Watches',
  sshConnections: 'Legacy SSH Profiles',
  settings: 'Settings Entries',
  auditLogs: 'Audit Logs',
  instanceNotes: 'Instance Notes',
  account: 'OCI Account',
  proxy: 'Legacy Proxy Item',
  notifyChannel: 'Notification Channel',
  automationTask: 'Automation Task',
  huntTask: 'Hunt Task',
  capacityWatch: 'Capacity Watch',
  sshConnection: 'Legacy SSH Profile',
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
  ssh_connections: 'Legacy SSH Profiles',
  ssh_connection: 'Legacy SSH Profile',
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
