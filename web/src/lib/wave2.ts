import type {
  AutoRescueInput,
  CloudflarePermissionStatus,
  CloudflarePermissionValue,
  CloudflareStatusDTO,
  Nlb500mStatusDTO,
  NlbIpAddressDTO,
  PermReportDTO,
  PermStatusDTO
} from '@/api/types'
import type { DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import { parseTagTokens, validateCidrToken, validateFqdnToken } from './tagChips'

export const CF_SCOPES = [
  { key: 'zone', type: 'read', label: 'Zone · Zone · Read', checks: ['zonesRead'] },
  { key: 'dns', type: 'edit', label: 'Zone · DNS · Edit', checks: ['dnsRead', 'dnsWrite'] }
]
const dashboard = 'https://dash.cloudflare.com/profile/api-tokens'
const groups = CF_SCOPES.map(({ key, type }) => ({ key, type }))
export const DEFAULT_CF_TOKEN_URL = dashboard + '?permissionGroupKeys=' +
  encodeURIComponent(JSON.stringify(groups)) + '&accountId=%2A&zoneId=all&name=CFOCI'

export interface CloudflareGuardState {
  configured: boolean
  tokenVerified: boolean
  canReadZones: boolean
  canReadDns: boolean
  canWriteDns: boolean
  dnsWriteUnverified: boolean
  canManageDns: boolean
  missing: string[]
  missingLabels: string[]
  chips: DepChipItem[]
  createTokenUrl: string
  dnsLockReason: string
}

export function formatCloudflarePermissionLabel(key: string, lang: 'zh-CN' | 'en' = 'zh-CN'): string {
  const isEn = lang === 'en'
  const mapZh: Record<string, string> = {
    tokenVerify: 'Token 校验',
    zonesRead: 'Zone 只读（Zone:Read）',
    dnsRead: 'DNS 读取（DNS:Read）',
    dnsWrite: 'DNS 写入（DNS:Edit）'
  }
  const mapEn: Record<string, string> = {
    tokenVerify: 'Token Verify',
    zonesRead: 'Zones:Read',
    dnsRead: 'DNS:Read',
    dnsWrite: 'DNS:Write'
  }
  return (isEn ? mapEn : mapZh)[key] ?? key
}

interface NormalizedCfPerm {
  status: CloudflarePermissionStatus
  detail: string
}

function normalizeCfPerm(
  raw: CloudflarePermissionValue | undefined,
  configured: boolean,
  hasSnapshot: boolean
): NormalizedCfPerm {
  if (!configured) {
    const detail = (raw && typeof raw === 'object' && typeof raw.detail === 'string') ? raw.detail : ''
    return { status: 'missing', detail }
  }
  if (raw && typeof raw === 'object') {
    const st = raw.status
    const validStatus: CloudflarePermissionStatus =
      st === 'ok' || st === 'missing' || st === 'unknown' || st === 'error' ? st : 'unknown'
    return {
      status: validStatus,
      detail: typeof raw.detail === 'string' ? raw.detail : ''
    }
  }
  if (typeof raw === 'boolean') {
    return {
      status: raw ? 'ok' : (hasSnapshot ? 'missing' : 'unknown'),
      detail: ''
    }
  }
  return { status: hasSnapshot ? 'missing' : 'unknown', detail: '' }
}

export function evaluateCloudflareGuards(
  status: CloudflareStatusDTO | null | undefined,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): CloudflareGuardState {
  const isEn = lang === 'en'
  const configured = Boolean(status?.configured)
  const hasSnapshot = Boolean(status && (status.configured || status.lastCheckedAt))

  const tokenVerify = normalizeCfPerm(status?.permissions?.tokenVerify, configured, hasSnapshot)
  const zonesRead = normalizeCfPerm(status?.permissions?.zonesRead, configured, hasSnapshot)
  const dnsRead = normalizeCfPerm(status?.permissions?.dnsRead, configured, hasSnapshot)
  const dnsWrite = normalizeCfPerm(status?.permissions?.dnsWrite, configured, hasSnapshot)

  const tokenVerified = configured && tokenVerify.status === 'ok'
  const canReadZones = tokenVerified && zonesRead.status === 'ok'
  const canReadDns = canReadZones && dnsRead.status === 'ok'
  // 无副作用只读体检无法直接发送写请求：当 tokenVerify/zonesRead/dnsRead 均通过且 dnsWrite 为 unknown 时，
  // 芯片展示中性提醒态（「待首次写入校验」），不误报绿也不误锁死用户。
  const dnsWriteUnverified = canReadDns && dnsWrite.status === 'unknown'
  const canWriteDns = canReadDns && (dnsWrite.status === 'ok' || dnsWriteUnverified)
  const canManageDns = Boolean(configured && canReadZones && canReadDns && canWriteDns)

  const rawMissing = Array.isArray(status?.missing) ? status.missing.filter(Boolean) : []
  const derivedMissing: string[] = []
  const entries: Array<[string, NormalizedCfPerm]> = [
    ['tokenVerify', tokenVerify],
    ['zonesRead', zonesRead],
    ['dnsRead', dnsRead],
    ['dnsWrite', dnsWrite]
  ]
  for (const [k, item] of entries) {
    if (item.status === 'missing' || item.status === 'error') {
      derivedMissing.push(k)
    }
  }
  const missing = [...new Set([...rawMissing, ...derivedMissing])]
  const missingLabels = missing.map(k => formatCloudflarePermissionLabel(k, lang))

  const chipStatusOf = (st: CloudflarePermissionStatus): DepChipItem['status'] => {
    if (st === 'ok') return 'ok'
    if (st === 'missing' || st === 'error') return 'missing'
    return 'unknown'
  }

  const chips: DepChipItem[] = [
    {
      key: 'tokenVerify',
      label: isEn ? 'Token Verify' : 'Token 校验',
      status: chipStatusOf(tokenVerify.status),
      title: tokenVerify.detail || undefined
    },
    {
      key: 'zonesRead',
      label: isEn ? 'Zones:Read' : 'Zone 只读',
      status: chipStatusOf(zonesRead.status),
      title: zonesRead.detail || undefined
    },
    {
      key: 'dnsRead',
      label: isEn ? 'DNS:Read' : 'DNS 读取',
      status: chipStatusOf(dnsRead.status),
      title: dnsRead.detail || undefined
    },
    {
      key: 'dnsWrite',
      label: dnsWriteUnverified
        ? (isEn ? 'DNS:Write (verify on first write)' : 'DNS 写入（待首次写入校验）')
        : (isEn ? 'DNS:Write' : 'DNS 写入'),
      status: dnsWriteUnverified ? 'unknown' : chipStatusOf(dnsWrite.status),
      title: dnsWrite.detail || (dnsWriteUnverified
        ? (isEn
          ? 'Read-only health checks do not send write requests; DNS write scope will be verified on first write.'
          : '无副作用只读体检不发送写请求，DNS 写权限将在首次创建或同步记录时校验。')
        : undefined)
    }
  ]

  let dnsLockReason = ''
  if (!configured) {
    dnsLockReason = isEn
      ? 'Cloudflare primary API Token is not configured. Configure and verify permissions in Settings → Integrations → Cloudflare Credentials.'
      : '尚未配置 Cloudflare 主凭据，请先前往「系统设置 → 外部集成 → Cloudflare 凭据」配置并完成权限体检。'
  } else if (!canReadZones || !canReadDns || !canWriteDns) {
    const lackLabels: string[] = []
    if (!tokenVerified) lackLabels.push(formatCloudflarePermissionLabel('tokenVerify', lang))
    if (zonesRead.status !== 'ok') lackLabels.push(formatCloudflarePermissionLabel('zonesRead', lang))
    if (dnsRead.status !== 'ok') lackLabels.push(formatCloudflarePermissionLabel('dnsRead', lang))
    if (!canWriteDns && dnsWrite.status !== 'ok') lackLabels.push(formatCloudflarePermissionLabel('dnsWrite', lang))
    const detailHints = [tokenVerify, zonesRead, dnsRead, dnsWrite]
      .filter(p => (p.status === 'error' || p.status === 'missing') && p.detail)
      .map(p => p.detail)
    const hintSuffix = detailHints.length > 0 ? (isEn ? ` (${detailHints[0]})` : `（${detailHints[0]}）`) : ''
    dnsLockReason = isEn
      ? `Cloudflare token lacks required permissions (${lackLabels.join(', ')}). Update token permissions and re-check.${hintSuffix}`
      : `Cloudflare 主凭据缺少或未通过必要权限（${lackLabels.join('、')}），请补齐权限并复检后解锁。${hintSuffix}`
  }

  return {
    configured,
    tokenVerified,
    canReadZones,
    canReadDns,
    canWriteDns,
    dnsWriteUnverified,
    canManageDns,
    missing,
    missingLabels,
    chips,
    createTokenUrl: status?.createTokenUrl && status.createTokenUrl !== dashboard ? status.createTokenUrl : DEFAULT_CF_TOKEN_URL,
    dnsLockReason
  }
}

export function formatNlbIpAddresses(
  ipAddresses: Array<NlbIpAddressDTO | string> | null | undefined
): string {
  if (!Array.isArray(ipAddresses) || ipAddresses.length === 0) return ''
  const publicIps: string[] = []
  const allIps: string[] = []
  const seenPublic = new Set<string>()
  const seenAll = new Set<string>()

  for (const item of ipAddresses) {
    if (typeof item === 'string') {
      const ip = item.trim()
      if (ip && !seenAll.has(ip)) {
        seenAll.add(ip)
        allIps.push(ip)
      }
      continue
    }
    if (item && typeof item === 'object' && typeof item.ipAddress === 'string') {
      const ip = item.ipAddress.trim()
      if (!ip) continue
      if (!seenAll.has(ip)) {
        seenAll.add(ip)
        allIps.push(ip)
      }
      if (item.isPublic && !seenPublic.has(ip)) {
        seenPublic.add(ip)
        publicIps.push(ip)
      }
    }
  }

  return (publicIps.length > 0 ? publicIps : allIps).join(', ')
}

export interface IpRotateFormDraft {
  accountId: string
  region: string
  instanceId: string
  instanceName: string
  intervalSec: number
  ipVersion: 'ipv4' | 'ipv6' | 'reserved'
  cidrRaw: string
  reservedIpId?: string
  enableDnsSync: boolean
  dnsRecord: string
  dnsZoneId?: string
  dnsProxied: boolean
  maxAttempts?: number
}

export interface ValidationResult {
  valid: boolean
  errors: string[]
  cidrs: string[]
}

export function validateIpRotateTaskForm(
  draft: IpRotateFormDraft,
  opts: { cfCanWriteDns: boolean; lang?: 'zh-CN' | 'en' } = { cfCanWriteDns: false }
): ValidationResult {
  const isEn = opts.lang === 'en'
  const errors: string[] = []

  if (!draft.accountId.trim()) {
    errors.push(isEn ? 'Please select an OCI account.' : '请选择目标 OCI 账号。')
  }
  if (!draft.region.trim()) {
    errors.push(isEn ? 'Please select a region.' : '请选择目标区域。')
  }
  if (!draft.instanceId.trim()) {
    errors.push(isEn ? 'Please select a target instance.' : '请选择目标实例。')
  }
  if (!Number.isFinite(draft.intervalSec) || draft.intervalSec < 60 || draft.intervalSec > 86400) {
    errors.push(isEn ? 'Interval must be between 60 and 86400 seconds (Cloudflare Workers Cron minimum granularity is 60s).' : '执行间隔需介于 60 到 86400 秒之间（Cloudflare Workers Cron 最小调度粒度为 60 秒）。')
  }
  if (!['ipv4', 'ipv6', 'reserved'].includes(draft.ipVersion)) {
    errors.push(isEn ? 'Invalid IP version selected.' : '无效的 IP 轮换类型。')
  }

  const cidrs = parseTagTokens(draft.cidrRaw)
  if (cidrs.length === 0) {
    errors.push(isEn ? 'Enter at least one target CIDR range.' : '请至少输入一个目标命中 CIDR 网段。')
  } else {
    for (const cidr of cidrs) {
      const err = validateCidrToken(cidr)
      if (err) {
        errors.push(isEn ? `Invalid CIDR "${cidr}": ${err}` : `无效 CIDR「${cidr}」：${err}`)
      }
    }
  }

  if (draft.maxAttempts !== undefined && draft.maxAttempts !== null && draft.maxAttempts !== 0) {
    if (!Number.isFinite(draft.maxAttempts) || draft.maxAttempts < 1 || draft.maxAttempts > 10000) {
      errors.push(isEn ? 'Max attempts must be between 1 and 10000 (or 0 for unlimited).' : '最大尝试次数需在 1–10000 之间（0 表示不限制）。')
    }
  }

  if (draft.enableDnsSync) {
    if (!opts.cfCanWriteDns) {
      errors.push(
        isEn
          ? 'Cloudflare DNS:Write permission is required to enable DNS auto-sync.'
          : '未通过 Cloudflare DNS 写入权限体检，无法开启 DNS 自动同步。'
      )
    } else if (!draft.dnsRecord.trim() || !validateFqdnToken(draft.dnsRecord.trim())) {
      errors.push(
        isEn
          ? 'Enter a valid DNS record FQDN (e.g. node.example.com).'
          : '请输入合法的 DNS 记录完整域名（如 node.example.com）。'
      )
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    cidrs
  }
}

export interface ResizeFormDraft {
  accountId: string
  region: string
  instanceId: string
  targetShape: string
  targetOcpus: number
  targetMemoryGb: number
  intervalSec: number
  targetCount?: number
}

export function validateResizeTaskForm(
  draft: ResizeFormDraft,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): { valid: boolean; errors: string[] } {
  const isEn = lang === 'en'
  const errors: string[] = []
  if (!draft.accountId.trim()) errors.push(isEn ? 'Please select an OCI account.' : '请选择目标账号。')
  if (!draft.region.trim()) errors.push(isEn ? 'Please select a region.' : '请选择区域。')
  if (!draft.instanceId.trim()) errors.push(isEn ? 'Please select a target instance.' : '请选择目标实例。')
  if (!draft.targetShape.trim()) errors.push(isEn ? 'Please enter target shape.' : '请填写目标规格（Shape）。')
  if (!Number.isFinite(draft.targetOcpus) || draft.targetOcpus <= 0 || draft.targetOcpus > 128) {
    errors.push(isEn ? 'OCPUs must be between 0.5 and 128.' : 'OCPU 数量需在 0.5 到 128 之间。')
  }
  if (!Number.isFinite(draft.targetMemoryGb) || draft.targetMemoryGb <= 0 || draft.targetMemoryGb > 1024) {
    errors.push(isEn ? 'Memory (GB) must be between 1 and 1024.' : '内存（GB）需在 1 到 1024 之间。')
  }
  if (!Number.isFinite(draft.intervalSec) || draft.intervalSec < 60 || draft.intervalSec > 86400) {
    errors.push(isEn ? 'Interval must be between 60 and 86400 seconds (Cloudflare Workers Cron minimum granularity is 60s).' : '重试间隔需在 60 到 86400 秒之间（Cloudflare Workers Cron 最小调度粒度为 60 秒）。')
  }
  if (draft.targetCount !== undefined && (!Number.isFinite(draft.targetCount) || draft.targetCount < 1 || draft.targetCount > 10)) {
    errors.push(isEn ? 'Target count must be between 1 and 10.' : '目标次数需在 1 到 10 之间。')
  }
  return { valid: errors.length === 0, errors }
}

export interface Nlb500mGuardState {
  chips: DepChipItem[]
  permMissing: boolean
  quotaExceeded: boolean
  canEnableDirectly: boolean
  needsPaidConfirm: boolean
  lockReason: string
}

export function extractPermItemStatus(report: PermReportDTO | null | undefined, keys: string[]): PermStatusDTO {
  if (!report?.items?.length) return 'unknown'
  const lowered = new Set(keys.map(k => k.toLowerCase()))
  const match = report.items.find(item => {
    const key = item.key.toLowerCase()
    if (lowered.has(key)) return true
    return [...lowered].some(k => key.includes(k))
  })
  return match?.status ?? 'unknown'
}

export function evaluateNlb500mGuard(
  status: Nlb500mStatusDTO | null | undefined,
  nlbPermStatus: PermStatusDTO = 'unknown',
  lang: 'zh-CN' | 'en' = 'zh-CN'
): Nlb500mGuardState {
  const isEn = lang === 'en'
  const permMissing = nlbPermStatus === 'missing'
  const knownStatus = Boolean(status)
  const quotaExceeded = Boolean(status && !status.enabled && !status.freeQuotaAvailable)

  const chips: DepChipItem[] = [
    {
      key: 'nlb-perm',
      label: isEn ? 'OCI NLB Permission' : 'OCI NLB 权限',
      status: nlbPermStatus
    },
    {
      key: 'nlb-quota',
      label: !knownStatus
        ? (isEn ? 'Free NLB Quota (Unchecked)' : '区域免费 NLB 配额（待检测）')
        : status!.enabled
          ? (isEn ? '500Mbps NLB Active' : '500Mbps NLB 已开启')
          : status!.freeQuotaAvailable
            ? (isEn ? `Free NLB Quota Available (${status!.existingNlbCount} used)` : `免费 NLB 配额可用（当前已有 ${status!.existingNlbCount} 个）`)
            : (isEn ? `Free NLB Quota Full (${status!.existingNlbCount} in use)` : `免费 NLB 配额已用尽（当前已有 ${status!.existingNlbCount} 个）`),
      status: !knownStatus
        ? 'unknown'
        : status!.enabled || status!.freeQuotaAvailable
          ? 'ok'
          : 'warning'
    }
  ]

  if (status?.instancePrivateIp) {
    chips.push({
      key: 'private-ip',
      label: `${isEn ? 'Private IP' : '私网 IP'} ${status.instancePrivateIp}`,
      status: 'ok'
    })
  }

  const lockReason = permMissing
    ? (isEn
      ? 'Account lacks OCI Network Load Balancer permissions (manage network-load-balancers). Update IAM policies and re-check permissions.'
      : '当前账号缺少 OCI 网络负载均衡器（NLB）权限，请补充 manage network-load-balancers 策略并复检权限。')
    : ''

  return {
    chips,
    permMissing,
    quotaExceeded,
    canEnableDirectly: Boolean(status && !status.enabled && status.freeQuotaAvailable && !permMissing),
    needsPaidConfirm: Boolean(quotaExceeded && !permMissing),
    lockReason
  }
}

export interface AutoRescueValidation {
  valid: boolean
  nameMatched: boolean
  errors: string[]
  sanitizedPayload: AutoRescueInput
}

export function createDefaultAutoRescueForm(region: string, existingSshKey = ''): AutoRescueInput {
  return {
    region,
    targetBootSizeGb: 47,
    authMode: existingSshKey.trim() ? 'ssh_key' : 'random_password',
    sshPublicKey: existingSshKey.trim(),
    keepBackupVolume: true,
    tempShape: '',
    confirmInstanceName: ''
  }
}

export function validateAutoRescueForm(
  draft: AutoRescueInput,
  expectedInstanceName: string,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): AutoRescueValidation {
  const isEn = lang === 'en'
  const errors: string[] = []
  const expected = expectedInstanceName.trim()
  const typed = draft.confirmInstanceName.trim()
  const nameMatched = expected.length > 0 && typed === expected

  if (!Number.isFinite(draft.targetBootSizeGb) || draft.targetBootSizeGb < 47 || draft.targetBootSizeGb > 200) {
    errors.push(
      isEn
        ? 'Target boot volume size must be between 47 GB and 200 GB.'
        : '目标引导卷容量需介于 47 GB 到 200 GB 之间（OCI 最小支持 47 GB）。'
    )
  }

  if (draft.authMode === 'ssh_key') {
    const key = (draft.sshPublicKey ?? '').trim()
    if (!key) {
      errors.push(isEn ? 'SSH public key is required in SSH key mode.' : '选择 SSH 公钥模式时必须填写有效的公钥。')
    } else if (!/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp\d+|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+\S+/.test(key)) {
      errors.push(isEn ? 'SSH public key format looks invalid (expected ssh-ed25519 / ssh-rsa ...).' : 'SSH 公钥格式无效（应以 ssh-ed25519 / ssh-rsa 等开头）。')
    }
  } else if (draft.authMode !== 'random_password') {
    errors.push(isEn ? 'Invalid rescue authentication mode.' : '无效的救砖登录鉴权模式。')
  }

  if (!nameMatched) {
    errors.push(
      isEn
        ? `Type the exact instance name "${expected}" to unlock auto-rescue.`
        : `请输入完整实例名「${expected}」以解锁提交。`
    )
  }

  // 自动剥离跨模式脏值：random_password 模式下不发送残留 sshPublicKey
  const sanitizedPayload: AutoRescueInput = {
    region: draft.region,
    targetBootSizeGb: Math.round(draft.targetBootSizeGb),
    authMode: draft.authMode,
    keepBackupVolume: Boolean(draft.keepBackupVolume),
    confirmInstanceName: typed,
    ...(draft.authMode === 'ssh_key' && draft.sshPublicKey?.trim()
      ? { sshPublicKey: draft.sshPublicKey.trim() }
      : {}),
    ...(draft.tempShape?.trim() ? { tempShape: draft.tempShape.trim() } : {})
  }

  return {
    valid: errors.length === 0,
    nameMatched,
    errors,
    sanitizedPayload
  }
}

export function validateEmailToken(token: string): boolean {
  if (!token || token.length > 254) return false
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(token)
}

export function evaluateIdentityDomainsGuard(
  report: PermReportDTO | null | undefined,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): { status: PermStatusDTO; locked: boolean; reason: string; fixStatements: string[]; chips: DepChipItem[] } {
  const isEn = lang === 'en'
  const status = extractPermItemStatus(report, ['identity_domains', 'identity-domains', 'idcs', 'iam'])
  const item = report?.items?.find(i =>
    ['identity_domains', 'identity-domains', 'idcs', 'iam'].some(k => i.key.toLowerCase().includes(k))
  )
  const locked = status === 'missing'
  const fixStatements = item?.fix?.length
    ? item.fix
    : [
        "Allow group 'CFOCI' to manage domains in tenancy",
        "Allow group 'CFOCI' to manage users in tenancy"
      ]
  const reason = locked
    ? (isEn
      ? 'Account lacks OCI Identity Domains (identity_domains) permission. Add the IAM policy below and re-run permission check to unlock.'
      : '当前账号缺少身份域（identity_domains）管理权限，请补充下方 IAM 策略并重新运行权限自检后解锁。')
    : ''

  const chips: DepChipItem[] = [
    {
      key: 'identity_domains',
      label: isEn ? 'Identity Domains (IAM) Permission' : '身份域（identity_domains）权限',
      status
    }
  ]

  return { status, locked, reason, fixStatements, chips }
}
