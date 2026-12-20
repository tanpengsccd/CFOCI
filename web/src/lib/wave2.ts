import type {
  AutoRescueInput,
  CloudflareStatusDTO,
  Nlb500mStatusDTO,
  PermReportDTO,
  PermStatusDTO
} from '@/api/types'
import type { DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import { parseTagTokens, validateCidrToken, validateFqdnToken } from './tagChips'

export const DEFAULT_CF_TOKEN_URL = 'https://dash.cloudflare.com/profile/api-tokens'

export interface CloudflareGuardState {
  configured: boolean
  tokenVerified: boolean
  canReadZones: boolean
  canReadDns: boolean
  canWriteDns: boolean
  canManageDns: boolean
  missing: string[]
  chips: DepChipItem[]
  createTokenUrl: string
  dnsLockReason: string
}

export function evaluateCloudflareGuards(
  status: CloudflareStatusDTO | null | undefined,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): CloudflareGuardState {
  const isEn = lang === 'en'
  const configured = Boolean(status?.configured)
  const perms = status?.permissions ?? {
    tokenVerify: false,
    zonesRead: false,
    dnsRead: false,
    dnsWrite: false
  }
  const hasSnapshot = Boolean(status && (status.configured || status.lastCheckedAt || perms.tokenVerify))
  const missing = Array.isArray(status?.missing) ? status.missing.filter(Boolean) : []

  const statusOf = (ok: boolean): 'ok' | 'missing' | 'unknown' => {
    if (ok) return 'ok'
    return hasSnapshot ? 'missing' : 'unknown'
  }

  const chips: DepChipItem[] = [
    {
      key: 'tokenVerify',
      label: isEn ? 'Token Verify' : 'Token 校验',
      status: statusOf(perms.tokenVerify)
    },
    {
      key: 'zonesRead',
      label: isEn ? 'Zones:Read' : 'Zone 只读',
      status: statusOf(perms.zonesRead)
    },
    {
      key: 'dnsRead',
      label: isEn ? 'DNS:Read' : 'DNS 读取',
      status: statusOf(perms.dnsRead)
    },
    {
      key: 'dnsWrite',
      label: isEn ? 'DNS:Write' : 'DNS 写入',
      status: statusOf(perms.dnsWrite)
    }
  ]

  const canReadZones = Boolean(perms.tokenVerify && perms.zonesRead)
  const canReadDns = Boolean(canReadZones && perms.dnsRead)
  const canWriteDns = Boolean(canReadZones && perms.dnsWrite)
  const canManageDns = Boolean(configured && canReadZones && canReadDns && canWriteDns)

  let dnsLockReason = ''
  if (!configured) {
    dnsLockReason = isEn
      ? 'Cloudflare primary API Token is not configured. Configure and verify permissions in System Settings → Cloudflare Credentials.'
      : '尚未配置 Cloudflare 主凭据，请先前往「系统设置 → Cloudflare 凭据」配置并完成权限体检。'
  } else if (!canWriteDns || !canReadZones) {
    const missingNames: string[] = []
    if (!perms.tokenVerify) missingNames.push(isEn ? 'Token Verify' : 'Token 校验')
    if (!perms.zonesRead) missingNames.push('Zone:Read')
    if (!perms.dnsRead) missingNames.push('DNS:Read')
    if (!perms.dnsWrite) missingNames.push('DNS:Write')
    dnsLockReason = isEn
      ? `Cloudflare token lacks required permissions (${missingNames.join(', ')}). Update token permissions and re-check.`
      : `Cloudflare 主凭据缺少必要权限（${missingNames.join('、')}），请补齐权限并复检后解锁。`
  }

  return {
    configured,
    tokenVerified: Boolean(perms.tokenVerify),
    canReadZones,
    canReadDns,
    canWriteDns,
    canManageDns,
    missing,
    chips,
    createTokenUrl: status?.createTokenUrl || DEFAULT_CF_TOKEN_URL,
    dnsLockReason
  }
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
  if (!Number.isFinite(draft.intervalSec) || draft.intervalSec < 30 || draft.intervalSec > 86400) {
    errors.push(isEn ? 'Interval must be between 30 and 86400 seconds.' : '执行间隔需介于 30 到 86400 秒之间。')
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
  shape: string
  ocpus: number
  memoryGb: number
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
  if (!draft.shape.trim()) errors.push(isEn ? 'Please enter target shape.' : '请填写目标规格（Shape）。')
  if (!Number.isFinite(draft.ocpus) || draft.ocpus <= 0 || draft.ocpus > 128) {
    errors.push(isEn ? 'OCPUs must be between 0.5 and 128.' : 'OCPU 数量需在 0.5 到 128 之间。')
  }
  if (!Number.isFinite(draft.memoryGb) || draft.memoryGb <= 0 || draft.memoryGb > 1024) {
    errors.push(isEn ? 'Memory (GB) must be between 1 and 1024.' : '内存（GB）需在 1 到 1024 之间。')
  }
  if (!Number.isFinite(draft.intervalSec) || draft.intervalSec < 30 || draft.intervalSec > 86400) {
    errors.push(isEn ? 'Interval must be between 30 and 86400 seconds.' : '重试间隔需在 30 到 86400 秒之间。')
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
        "Allow group 'OCI Core' to manage domains in tenancy",
        "Allow group 'OCI Core' to manage users in tenancy"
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
