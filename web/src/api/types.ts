/**
 * 后端返回的原始数据结构（DTO）。字段名与 Go 侧的 json tag 一一对应。
 *
 * 刻意与 @/types 里的视图模型分开：视图模型是为了渲染方便而设计的
 * （预格式化的 uptime、扁平的 quota），DTO 是后端的契约。
 * 两者之间的转换集中在 @/lib/adapt。
 */

export type LifecycleState =
  | 'RUNNING'
  | 'STOPPED'
  | 'PROVISIONING'
  | 'STARTING'
  | 'STOPPING'
  | 'TERMINATING'
  | 'TERMINATED'
  | 'CREATING_IMAGE'
  | 'MOVING'

export type AccountStatusDTO = 'unchecked' | 'ok' | 'error'

export interface StatusDTO {
  setupRequired: boolean
  setupTokenRequired?: boolean
  authenticated: boolean
  totpRequired: boolean
  totpEnabled: boolean
  username?: string
  version: string
  channel?: 'stable' | 'beta'
  commit?: string
}

export interface MeDTO {
  passwordVerifiedUntil?: number
  username: string
  totpEnabled: boolean
  createdAt: string
}

export interface LoginResultDTO {
  totpRequired: boolean
  totpEnabled: boolean
}

export interface TotpSetupDTO {
  secret: string
  uri: string
}

export interface AccountDTO {
  id: string
  alias: string
  code: string
  colorIndex: number
  tenancyOcid: string
  userOcid: string
  fingerprint: string
  defaultRegion: string
  compartmentOcid: string
  enabled: boolean
  status: AccountStatusDTO
  statusMessage: string
  accountMayBeInvalid?: boolean
  lastCheckedAt: string | null
  /** FREE_TRIAL / PAYG / PAY_AS_YOU_GO，取不到时为空 */
  paymentModel?: string
  subscriptionState?: string
  /** 试用订阅上就是试用到期日 */
  /** 甲骨文账号开户时刻。注意与 createdAt（接进本面板的时刻）不是一回事 */
  subscriptionStartsAt?: string | null
  subscriptionEndsAt?: string | null
  subscribedRegions: string[] | null
  homeRegion: string
  email: string
  tenancyName: string
  createdAt: string
  updatedAt: string
  /** 最近一次权限自检的概要；从未自检时没有这个字段 */
  permissions?: PermSummaryDTO | null
}

/* ---------- 权限自检 ---------- */

export type PermStatusDTO = 'ok' | 'missing' | 'unknown'

export interface PermSummaryDTO {
  ok: number
  missing: number
  unknown: number
  checkedAt: string
}

export interface PermNeedDTO {
  /** 官方权限名，例如 SECURITY_LIST_UPDATE */
  perm: string
  /** 单项资源类型，例如 security-lists */
  type: string
  /** 包含该权限的最低动词 */
  verb: string
  status: PermStatusDTO
  /** 结论来源：probe 只读探测 / policy 策略解析 */
  source?: 'probe' | 'policy'
  /** 依据：探测的接口名，或授予它的策略语句原文 */
  via?: string
  reason?: string
}

export interface PermItemDTO {
  key: string
  category: 'compute' | 'network' | 'storage' | 'account'
  label: string
  status: PermStatusDTO
  reason?: string
  /** 补齐缺失权限的策略语句 */
  fix?: string[]
  needs: PermNeedDTO[]
}

export interface PermReportDTO {
  checkedAt: string
  policy: 'ok' | 'partial' | 'unavailable'
  policyNote?: string[]
  groups: string[]
  summary: PermSummaryDTO
  items: PermItemDTO[]
}

export interface InstanceDTO {
  id: string
  accountId: string
  region: string
  compartmentId: string
  displayName: string
  availabilityDomain: string
  faultDomain: string
  shape: string
  ocpus: number
  memoryGb: number
  /** 突发基线；空串或 BASELINE_1_1 表示不突发 */
  baselineOcpuUtilization: string
  lifecycleState: LifecycleState
  imageId: string
  /** 镜像的操作系统名，如 "Canonical Ubuntu"；取不到为空串 */
  imageOs: string
  publicIp: string
  privateIp: string
  /** 主网卡上的全部 IPv6，逗号分隔；未启用为空串 */
  ipv6: string
  /** 附属网卡上的公网 IPv4，逗号分隔 */
  secondaryIpv4?: string
  /** 附属网卡上的全部 IPv6，逗号分隔 */
  secondaryIpv6?: string
  vnicId: string
  subnetId: string
  bootVolumeId: string
  bootVolumeGb: number
  bootVolumeVpus: number
  timeCreated: string
  /** 面板观测到进入 RUNNING 的时刻，null 表示首次同步时它就已经在跑了 */
  runningSince: string | null
  /** 用户手写的备注，不来自 Oracle */
  note: string
  syncedAt: string
  /** 最近一次操作失败的原因，非空时该行浮出错误条 */
  lastError: string
  accountAlias: string
  accountCode: string
  accountColorIndex: number
}

export interface SyncStatusDTO {
  syncing: boolean
  lastSync: string
}

export interface RegionErrorDTO {
  accountId: string
  accountAlias: string
  region: string
  message: string
  ociCode?: string
  advice?: string
}

export interface SyncReportDTO {
  startedAt: string
  durationMs: number
  accounts: number
  regions: number
  instances: number
  /** 已终止实例数。界面各处不显示它们，因此不计入 instances */
  terminated: number
  pruned: number
  errors: RegionErrorDTO[] | null
}

export interface CheckStepDTO {
  key: string
  label: string
  ok: boolean
  detail: string
}

export interface CheckResultDTO {
  accountMayBeInvalid?: boolean
  ok: boolean
  steps: CheckStepDTO[]
  userName?: string
  userEmail?: string
  tenancyName?: string
  regions?: string[]
  homeRegion?: string
  errorCode?: string
  errorText?: string
  advice?: string
  accountFatal: boolean
}

export interface ConfigProfileDTO {
  name: string
  userOcid: string
  fingerprint: string
  tenancyOcid: string
  region: string
  keyFile: string
  hasPassPhrase: boolean
  complete: boolean
  missing: string[] | null
  suggestedCode: string
}

export interface QuotaItemDTO {
  /** 稳定的语义标识，UI 按它取值——不要匹配 name，那是会变的 OCI 限额名 */
  key: 'ocpu' | 'memory' | 'block' | 'micro' | string
  name: string
  label: string
  used: number
  limit: number
  /** false 表示这项没查到，UI 必须显示"未知"而不是 0 */
  known: boolean
  /** 没查到时的原因，供排障用 */
  error?: string
  /** true 表示没有实际上限（升级号的 ARM 限额 Oracle 返回一亿，那是哨兵值） */
  unlimited?: boolean
}

export interface AccountQuotaDTO {
  accountId: string
  region: string
  items: QuotaItemDTO[] | null
  error?: string
  fetchedAt: string
}

export interface SecondaryIPInfoDTO {
  privateIpId: string
  privateIp: string
  displayName?: string
  publicIpId?: string
  publicIp?: string
  publicIpType?: string
  publicIpUnknown?: boolean
}

export interface VnicInfoDTO {
  attachmentId: string
  vnicId: string
  displayName: string
  isPrimary: boolean
  nicIndex: number
  privateIp: string
  publicIp: string
  publicIpId?: string
  publicIpType?: string
  publicIpUnknown?: boolean
  privateIpId?: string
  secondaryIps?: SecondaryIPInfoDTO[]
  ipv6: string[] | null
  /** 与 ipv6 一一对应，多带创建时间（旧后端没有这个字段） */
  ipv6Info?: { address: string; timeCreated?: string }[] | null
  /** listIpv6s 遇 429/超时/权限受限降级，已回退采用 VNIC 快照与本地缓存 */
  ipv6Degraded?: boolean
  ipv6FetchError?: string
  macAddress: string
  subnetId: string
  subnetName?: string
  vcnId?: string
  vcnName?: string
}

export interface VolumeInfoDTO {
  volumeId: string
  attachmentId: string
  displayName: string
  sizeInGbs: number
  vpusPerGb: number
  device: string
  isReadOnly: boolean
  state: string
}

export interface BootVolumeDTO {
  id: string
  compartmentId: string
  displayName: string
  availabilityDomain: string
  sizeInGBs: number
  vpusPerGB: number
  lifecycleState: string
  imageId: string
  isHydrated: boolean
  timeCreated: string
}

export interface VolumeDTO {
  id: string
  compartmentId: string
  displayName: string
  availabilityDomain: string
  sizeInGBs: number
  vpusPerGB: number
  lifecycleState: string
  timeCreated: string
  imageId?: string
  isHydrated?: boolean
}

export interface InstanceDetailDTO {
  instance: InstanceDTO
  vnics: VnicInfoDTO[] | null
  bootVolume: BootVolumeDTO | null
  /** 挂载关系 OCID，不是卷 OCID。分离引导卷用的是这个 */
  bootVolumeAttachmentId: string
  blockVolumes: VolumeInfoDTO[] | null
  metadata: Record<string, string> | null
  /** 当前规格与配置允许的网卡数上限；0 表示读不到 */
  maxVnics?: number
  /** 存在至少一张网卡实时读取 IPv6 列表降级（已回退快照与本地缓存） */
  ipv6Degraded?: boolean
  ipv6FetchError?: string
  warnings?: string[]
}

export interface AttachVnicRequest {
  subnetId: string
  displayName?: string
  assignPublicIp: boolean
  assignIpv6: boolean
}

export interface AttachVnicResultDTO {
  attachmentId: string
  state: string
  vnicId?: string
  vcnId?: string
  subnetId?: string
  vcnIpv6Cidr?: string
  subnetIpv6Cidr?: string
  vcnWorkRequestId?: string
  subnetWorkRequestId?: string
  steps?: string[]
  ipv6?: string[]
  warnings?: string[]
}

export interface MetricSeriesDTO {
  metric: string
  aggregation: string
  datapoints: { timestamp: string; value: number }[] | null
  error?: string
}

export interface MetricsDTO {
  instanceId: string
  start: string
  end: string
  resolution: string
  series: MetricSeriesDTO[]
  notice: string
}

/** 实例本月（UTC 自然月）的已用流量，取自 VCN 网卡指标 */
export interface InstanceTrafficDTO {
  instanceId: string
  /** YYYY-MM */
  month: string
  start: string
  end: string
  /** 参与统计的网卡数 */
  vnics: number
  outBytes: number
  inBytes: number
  last24hOutBytes: number
  last24hInBytes: number
  series: { date: string; outBytes: number; inBytes: number }[]
  /** 部分网卡查询失败时的错误；数字仍是其余网卡的 */
  error?: string
  notice: string
}

export interface AttentionItemDTO {
  kind: string
  accountId?: string
  target: string
  message: string
  severity: 'warning' | 'danger'
}

export interface OverviewDTO {
  accounts: { total: number; ok: number; error: number; disabled: number }
  instances: { total: number; byState: Record<string, number> }
  distribution: { accountId: string; region: string; count: number }[] | null
  regions: string[] | null
  sync: SyncStatusDTO
  attention: AttentionItemDTO[] | null
}

export interface VerifyPasswordResultDTO {
  ok: boolean
  verified_until?: number
  ttl_seconds?: number
}

export interface SettingsDTO {
  allowTerminate: boolean
  allowBulkActions: boolean
  requireTotpForDanger: boolean
  confirmForceRestart?: boolean
  syncIntervalMinutes: number
  /** 自动重跑凭据校验的间隔，0 为关闭 */
  checkIntervalHours: number
  /** 审计日志保留天数，0 为永久保留 */
  auditRetentionDays: number
  /** 通知与后台任务文案的语言（zh-CN / en）。旧后端没有这个字段 */
  language?: string
  /** 全局管理员高危操作延迟撤回秒数（默认 10，范围 0..60） */
  admin_action_delay_secs?: number
  adminActionDelaySecs?: number
}

export interface SettingsUpdateInput extends Partial<SettingsDTO> {
  /** Tier 2 高危设置（如 admin_action_delay_secs）内联二次验密口令 */
  admin_password?: string
  adminPassword?: string
}

export interface ChannelDTO {
  id: string
  kind: string
  name: string
  /** 机密字段已被后端打码，形如 1234••••••••WXYZ */
  config: Record<string, string>
  events: string[]
  enabled: boolean
  lastError: string
  lastSentAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ChannelFieldDTO {
  key: string
  label: string
  required: boolean
  secret: boolean
  hint?: string
  /** 非空时渲染为下拉选择 */
  options?: { value: string; label: string }[]
}

export interface ChannelKindDTO {
  kind: string
  label: string
  fields: ChannelFieldDTO[]
}

export interface NotifyEventDTO {
  key: string
  label: string
  description: string
}

export interface AuditEntryDTO {
  id: number
  userId: string
  actorKind?: string
  tokenId?: string
  action: string
  accountId: string
  target: string
  detail: string
  ip: string
  result: string
  createdAt: string
}

export interface ShapeDTO {
  shape: string
  processorDescription: string
  ocpus: number
  memoryInGBs: number
  isFlexible: boolean
  /** 支持的突发基线（BASELINE_1_8 等），为空表示不支持突发 */
  baselineOcpuUtilizations: string[] | null
  ocpuOptions: { min: number; max: number } | null
  memoryOptions: {
    minInGBs: number
    maxInGBs: number
    minPerOcpuInGBs: number
    maxPerOcpuInGBs: number
  } | null
}

export interface ImageDTO {
  id: string
  displayName: string
  operatingSystem: string
  operatingSystemVersion: string
  timeCreated: string
}

export interface AvailabilityDomainDTO {
  id: string
  name: string
  compartmentId: string
}

export interface LaunchPresetDTO {
  key: string
  label: string
  shape: string
  ocpus: number
  memoryInGbs: number
  bootGb: number
  description: string
  freeTier: boolean
}

/** 后台任务状态。interrupted 是服务重启时还没跑完的任务，实际结果需要去对应页面确认 */
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted'

export interface JobStepDTO {
  at: string
  text: string
}

export interface JobDTO {
  id: string
  /** instance.launch / instance.change_ip / instance.reshape / … 见后端 httpapi/jobs.go */
  kind: string
  title: string
  accountId?: string
  instanceId?: string
  status: JobStatus
  /** 0–100，只增不减；100 只在成功时出现 */
  progress: number
  steps: JobStepDTO[]
  summary?: string
  error?: string
  /** 结构化结果，形状随 kind 而定（如换 IP 是 ChangeIpDTO） */
  result?: unknown
  createdAt: string
  startedAt?: string
  finishedAt?: string
}

export interface RescueJobResultDTO {
  passwordClaimable?: boolean
  passwordClaimed?: boolean
  passwordRevealed?: boolean
  generatedPassword?: string
  authMode?: 'ssh_key' | 'random_password'
  targetBootSizeGb?: number
  backupVolumeId?: string
}

export interface RevealRescuePasswordDTO {
  password: string
}

/** 长耗时操作受理后的响应（HTTP 202） */
export interface JobAcceptedDTO {
  job: JobDTO
}

export interface VcnDTO {
  id: string
  displayName: string
  cidrBlock: string
  ipv6CidrBlocks: string[] | null
  lifecycleState: string
  defaultSecurityListId: string
  defaultRouteTableId: string
}

export interface SubnetDTO {
  id: string
  vcnId: string
  displayName: string
  cidrBlock: string
  ipv6CidrBlock: string
  availabilityDomain: string
  prohibitPublicIpOnVnic: boolean
  lifecycleState: string
}

export interface PortRange { min: number; max: number }

export interface IngressRuleDTO {
  protocol: string
  source: string
  sourceType?: string
  isStateless?: boolean
  tcpOptions?: { destinationPortRange?: PortRange; sourcePortRange?: PortRange }
  udpOptions?: { destinationPortRange?: PortRange; sourcePortRange?: PortRange }
  icmpOptions?: { type: number; code?: number }
  description?: string
}

export interface EgressRuleDTO {
  protocol: string
  destination: string
  destinationType?: string
  isStateless?: boolean
  tcpOptions?: { destinationPortRange?: PortRange; sourcePortRange?: PortRange }
  udpOptions?: { destinationPortRange?: PortRange; sourcePortRange?: PortRange }
  icmpOptions?: { type: number; code?: number }
  description?: string
}

export interface SecurityListDTO {
  etag?: string
  rulesVersion?: string
  id: string
  vcnId: string
  displayName: string
  ingressSecurityRules: IngressRuleDTO[] | null
  egressSecurityRules: EgressRuleDTO[] | null
  lifecycleState: string
  /** 后端标出的"等同全放行"规则下标，UI 需显著警示 */
  allowAllRules: number[] | null
  /** 一条出站规则都没有——该子网无法访问外网，UI 需主动提示 */
  noEgress?: boolean
}

export interface SecurityRuleDryRunWarningDTO {
  code: string
  severity: 'high' | 'medium'
  message: string
}

export interface SecurityRuleDryRunDTO {
  dryRun: true
  expectedEtag?: string
  valid: boolean
  action: 'add' | 'delete'
  unchanged?: boolean
  direction: RuleDirection
  warnings: SecurityRuleDryRunWarningDTO[]
  summary: string
  ingressCount: number
  egressCount: number
}

export interface AddSecurityRuleInput {
  region: string
  direction?: RuleDirection
  preset?: 'allow_all_in' | 'allow_all_ingress'
  ingressRule?: IngressRuleDTO
  egressRule?: EgressRuleDTO
  confirm?: boolean
  dryRun?: boolean
  dry_run?: boolean
  expectedEtag?: string
  expectedRulesVersion?: string
}

export interface DeleteSecurityRuleInput {
  region: string
  direction: RuleDirection
  index: number
  confirm?: boolean
  dryRun?: boolean
  dry_run?: boolean
  expectedEtag?: string
  expectedRulesVersion?: string
}

export interface SecurityRuleMutationDTO extends SecurityListDTO {
  unchanged?: boolean
}

export type WorkspaceSyncStateDTO = 'fresh' | 'cached' | 'partial' | 'cooldown'

export interface WorkspaceSummaryMetaDTO {
  cached: boolean
  syncedAt: number | null
  cooldownRemainingSec: number
  rateLimited: boolean
  warnings: string[]
  refreshedAccountId?: string | null
}

export interface WorkspaceAccountSummaryDTO extends AccountDTO {
  name: string
  color: number
  regions: string[]
  activeHuntCount: number
  lastError: string
  permScore: number | null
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
  syncState?: WorkspaceSyncStateDTO
  syncWarning?: string
  syncedAt?: number | null
  quotaSyncedAt?: number | null
  cooldownUntil?: number | null
  cooldownRemainingSec?: number
  rateLimited?: boolean
  pendingRefresh?: boolean
}

export interface WorkspaceInstanceSummaryDTO extends InstanceDTO {
  accountName: string
  accountColor: number
  memoryInGBs: number
  vpu: number
  createdAt: string
  monthlyEgressGb: number | null
  openPorts: string[]
  openPortsKnown: boolean
  securityListId: string | null
  securityListName: string | null
  securityListIds: string[]
  sharedSubnetInstanceCount: number | null
}

export interface WorkspaceSummaryDTO {
  accounts: WorkspaceAccountSummaryDTO[]
  instances: WorkspaceInstanceSummaryDTO[]
  meta?: WorkspaceSummaryMetaDTO
}

export type RuleDirection = 'ingress' | 'egress'

export interface RuleTemplateDTO {
  key: string
  label: string
  /** 模板作用的方向。后端固定下发，前端据此决定追加到哪个数组 */
  direction: RuleDirection
  protocol: string
  port: number
  description: string
  dangerous: boolean
}

export interface PublicIpDTO {
  id: string
  displayName: string
  ipAddress: string
  lifetime: string
  scope: string
  privateIpId: string
  lifecycleState: string
  assignedEntityId?: string
  instanceId?: string
  instanceName?: string
  instanceState?: string
  vnicId?: string
  vnicName?: string
  isPrimaryVnic?: boolean
  privateIp?: string
  isPrimaryPrivateIp?: boolean
}

export interface EnsureNetworkDTO {
  vcnId: string
  vcnName: string
  subnetId: string
  subnetName: string
  created: boolean
  steps: string[] | null
}

export interface ChangeIpDTO {
  oldIp: string
  newIp: string
  lifetime?: string
  privateIp?: string
  isPrimary?: boolean
  isPrimaryVnic?: boolean
}

export interface BindReservedIpDTO {
  oldIp?: string
  oldLifetime?: string
  newIp: string
  publicIpId: string
  privateIp?: string
  isPrimary?: boolean
}

export interface SwitchEphemeralIpDTO {
  oldIp?: string
  oldLifetime?: string
  newIp: string
  lifetime: string
  privateIp?: string
  isPrimary?: boolean
}

export interface UnassignIpDTO {
  oldIp: string
  lifetime: string
  publicIpId: string
  privateIp?: string
  isPrimary?: boolean
}

export interface CreatePrivateIpDTO {
  privateIpId: string
  privateIp: string
  vnicId: string
  displayName?: string
}

export interface DeletePrivateIpDTO {
  privateIpId: string
  privateIp: string
  unboundPublicIp?: string
  publicIpLifetime?: string
}

export interface Ipv6PartialProgressDTO {
  completedSteps?: string[]
  warnings?: string[]
  vnicId?: string
  subnetId?: string
  vcnId?: string
  vcnIpv6Cidr?: string
  subnetIpv6Cidr?: string
  vcnWorkRequestId?: string
  subnetWorkRequestId?: string
  mutatedCloudState?: boolean
}

export interface EnableIpv6DTO {
  address: string
  ipv6Id?: string
  vnicId?: string
  subnetId?: string
  vcnId?: string
  vcnIpv6Cidr?: string
  subnetIpv6Cidr?: string
  vcnWorkRequestId?: string
  subnetWorkRequestId?: string
  steps: string[] | null
  warnings?: string[]
  osHint?: string
  subrequestsUsed?: number
}

export interface Ipv6JobResultDTO {
  address?: string
  ipv6Id?: string
  vnicId?: string
  subnetId?: string
  vcnId?: string
  vcnIpv6Cidr?: string
  subnetIpv6Cidr?: string
  vcnWorkRequestId?: string
  subnetWorkRequestId?: string
  steps?: string[] | null
  warnings?: string[]
  osHint?: string
  subrequestsUsed?: number
  step?: string
  stepLabel?: string
  ociCode?: string
  ociStatus?: number
  ociMessage?: string
  hint?: string
  advice?: string
  partialProgress?: Ipv6PartialProgressDTO
}

export interface ConsoleConnectionDTO {
  id: string
  instanceId: string
  lifecycleState: string
  serialConsoleCommand: string
  vncConsoleCommand: string
  notice: string
  replaced?: boolean
  /** 两层 ssh 都要指定私钥，Oracle 给的命令串里没有 -i */
  keyHint?: string
}

/* ---------- 容量守候（抢机） ---------- */

export interface HuntCreatedInstanceDTO {
  id: string
  displayName: string
}

export interface HuntTaskDTO {
  id: string
  accountId: string
  region: string
  name: string
  /** running / paused / succeeded / failed / expired */
  state: string
  status?: string
  targetCount?: number
  succeededCount?: number
  createdInstanceIds?: HuntCreatedInstanceDTO[]
  attempts: number
  intervalSeconds: number
  /** 每轮先查容量报告，说没货就跳过、不发创建请求 */
  precheckCapacity: boolean
  lastClass: string
  lastError: string
  lastAd: string
  lastTryAt: string
  nextAt: string
  instanceId: string
  maxAttempts: number
  expiresAt: string
  createdAt: string
  updatedAt: string

  shape: string
  ocpus: number
  memoryGb: number
  bootVolumeGb?: number
  vpu?: number
  displayName: string
  ads: string[] | null
}

export interface HuntLimitsDTO {
  maxTargetCount?: number
  /** 允许配置的最小间隔，硬下限 */
  minIntervalSeconds: number
  defaultIntervalSeconds: number
  /** 低于它前端必须给出限流风险警告 */
  warnIntervalSeconds: number
}

export interface CreateHuntInput {
  accountId: string
  region?: string
  name?: string
  targetCount?: number
  availabilityDomains?: string[]
  intervalSeconds: number
  precheckCapacity?: boolean
  maxAttempts?: number
  expiresInHours?: number

  displayName: string
  shape: string
  ocpus?: number
  memoryInGbs?: number
  baselineOcpuUtilization?: string
  imageId: string
  bootVolumeGb?: number
  vpu?: number
  subnetId?: string
  autoCreateNetwork?: boolean
  assignPublicIp?: boolean
  enableIpv6?: boolean
  sshPublicKey?: string
  cloudInit?: string
}

export interface CloneHuntInput {
  targetCount?: number
  displayName?: string
  startImmediately?: boolean
}

/* ---------- 容量监控 ---------- */

export interface CapacityWatchDTO {
  id: string
  accountId: string
  region: string
  availabilityDomain: string
  availabilityDomainShort: string
  shape: string
  ocpus: number
  memoryGb: number
  enabled: boolean
  /** AVAILABLE / OUT_OF_HOST_CAPACITY / HARDWARE_NOT_SUPPORTED */
  lastStatus: string
  statusText: string
  lastCount: number
  lastError: string
  lastCheckedAt: string
  lastChangedAt: string
  createdAt: string
  updatedAt: string
}

export interface CapacityProbeRow {
  availabilityDomain: string
  short: string
  status: string
  statusText: string
  availableCount: number
  error?: string
}

export interface CapacityProbeResult {
  region: string
  shape: string
  results: CapacityProbeRow[]
  notice: string
}

export interface CapacityProbeInput {
  accountId: string
  region?: string
  /** 留空表示查该区域全部可用域 */
  availabilityDomain?: string
  shape: string
  ocpus?: number
  memoryGb?: number
}

/* ---------- 账单 ---------- */

/**
 * 账单状态。
 *
 * free 与 no_permission 都不是错误，但含义完全相反：前者是"确实没花钱"，
 * 后者是"不知道花没花钱"。合成一个状态会让用户误以为账号免费。
 */
export type BillingStatusDTO = 'ok' | 'free' | 'no_permission' | 'disabled' | 'error'

export interface BillingSummaryDTO {
  accountId: string
  status: BillingStatusDTO
  /** Oracle 返回的币种。免费号常常为空 */
  currency: string
  thisMonth: number
  lastMonth: number
  region: string
  error?: string
  fetchedAt: string
}

/** 按币种分开的跨账号合计。不同币种绝不相加 */
export interface BillingCurrencyTotalDTO {
  currency: string
  thisMonth: number
  lastMonth: number
  accounts: number
}

export interface BillingListDTO {
  summaries: BillingSummaryDTO[]
  totals: BillingCurrencyTotalDTO[]
  countedAccounts: number
  noPermissionCount: number
  notice: string
}

/** 按维度（服务 / 区域）分组的一项 */
export interface BillingBucketDTO {
  key: string
  amount: number
  /** 用量视角的数字，免费号只有这一半有内容 */
  quantity: number
  unit: string
}

export interface BillingDayDTO {
  /** UTC 日期，YYYY-MM-DD */
  date: string
  amount: number
}

export interface BillingDetailDTO {
  accountId: string
  status: BillingStatusDTO
  currency: string
  region: string
  start: string
  end: string
  days: number
  total: number
  series: BillingDayDTO[] | null
  services: BillingBucketDTO[] | null
  regions: BillingBucketDTO[] | null
  usage: BillingBucketDTO[] | null
  /** 按计费项分组的用量与金额 */
  skus: BillingBucketDTO[] | null
  /** 出站流量合计（Outbound Data Transfer 各 Zone 相加）；没有这类计费项时缺省 */
  egress?: BillingBucketDTO
  error?: string
  fetchedAt: string
}

/** 账号本月（UTC 自然月）的计费出站流量，对比每月 10 TB 免费额度 */
export interface BillingEgressDTO {
  accountId: string
  status: BillingStatusDTO
  region: string
  /** YYYY-MM */
  month: string
  usedGb: number
  freeGb: number
  /** Oracle 原始返回的单位 */
  unit: string
  series: { date: string; gb: number }[] | null
  amount: number
  currency: string
  error?: string
  fetchedAt: string
}

/* ---------- 身份域密码策略 ---------- */

export interface PasswordPolicyDTO {
  accountId: string
  /** false 表示该租户没有身份域，压根没有「密码有效期」这回事 */
  supported: boolean
  domainName?: string
  domainUrl?: string
  policyId?: string
  policyName?: string
  /** null 表示该属性不存在。按 Oracle 语义应当就是不过期，但官方没有明文 */
  expiresAfterDays: number | null
  warnBeforeDays?: number | null
  minLength?: number | null
  error?: string
}

export interface PasswordPolicyResultDTO {
  policy: PasswordPolicyDTO
  notice: string
}

/* ---------- 资源页 ---------- */

export interface ResourceRefDTO {
  instanceId: string
  /** 实例缓存里查不到时为空（例如别的工具刚建的） */
  name: string
}

export interface ResourceVolumeDTO {
  id: string
  kind: 'boot' | 'block'
  displayName: string
  region: string
  availabilityDomain: string
  sizeInGbs: number
  vpusPerGb: number
  lifecycleState: string
  timeCreated: string
  /** 空数组表示未挂载 */
  attachedTo: ResourceRefDTO[]
}

export interface ResourcePublicIpDTO {
  id: string
  ipAddress: string
  region: string
  lifetime: 'EPHEMERAL' | 'RESERVED' | string
  lifecycleState: string
  displayName: string
  assigned: boolean
  instance?: ResourceRefDTO
}

export interface ResourceConsoleDTO {
  id: string
  region: string
  lifecycleState: string
  fingerprint: string
  instance: ResourceRefDTO
}

export interface ResourceVcnDTO {
  id: string
  displayName: string
  region: string
  cidrBlocks: string[]
  ipv6CidrBlocks: string[]
  lifecycleState: string
  subnets: number
  /** null 表示 VCN 里没有互联网网关 */
  internetGateway: { id: string; name: string; isEnabled: boolean } | null
}

export interface ResourceInstanceDTO {
  id: string
  name: string
  region: string
  shape: string
  lifecycleState: string
  ocpus: number
  memoryGb: number
  bootVolumeGb: number
}

export interface AccountResourcesDTO {
  accountId: string
  regions: string[]
  instances: ResourceInstanceDTO[]
  volumes: ResourceVolumeDTO[]
  publicIps: ResourcePublicIpDTO[]
  consoleConnections: ResourceConsoleDTO[]
  vcns: ResourceVcnDTO[]
  /** 按所选区域的资源清单算出的用量 */
  usage: { armOcpus: number; armMemoryGb: number; microInstances: number; storageGb: number }
  /** 永久免费参考额度与核对日期 */
  freeTier: {
    /** free 免费号 / paid 升级号（ARM 4/24）/ unknown 未识别（按免费号对照） */
    tier: 'free' | 'paid' | 'unknown'
    armOcpus: number; armMemoryGb: number; microInstances: number; storageGb: number; checkedAt: string
  }
  /** Oracle 给这个账号的真实限额（主区域） */
  quota: AccountQuotaDTO
  errors?: { region: string; part: string; error: string }[]
  fetchedAt: string
}

/* ---------- OCI 云端审计日志 ---------- */

export interface CompartmentDTO {
  id: string
  name: string
  path?: string
  isRoot: boolean
  lifecycleState: string
}

export interface AccountCompartmentsDTO {
  compartments: CompartmentDTO[]
  defaultCompartmentId?: string
  partial: boolean
}

export interface CloudAuditEventDetailDTO {
  cloudEventsVersion?: string
  eventTypeVersion?: string
  contentType?: string
  requestParameters?: Record<string, string[] | unknown>
  requestHeaders?: Record<string, string[] | unknown>
  responseHeaders?: Record<string, string[] | unknown>
  responsePayload?: unknown
  stateChange?: { previous?: unknown; current?: unknown }
  additionalDetails?: Record<string, unknown>
  [key: string]: unknown
}

export interface CloudAuditEventDTO {
  eventId: string
  eventTime: string
  eventType: string
  eventName: string
  source: string
  compartmentId: string
  compartmentName: string
  resourceId: string
  resourceName: string
  availabilityDomain: string
  eventGroupingId: string
  action: string
  path: string
  requestId: string
  isWrite: boolean
  status: string
  statusCode: number
  isError: boolean
  message: string
  responseTime: string
  principalId: string
  principalName: string
  callerId: string
  callerName: string
  authType: string
  ipAddress: string
  userAgent: string
  detail?: CloudAuditEventDetailDTO
}

export interface CloudAuditResponseDTO {
  accountId: string
  region: string
  homeRegion: string
  isHomeRegion: boolean
  compartmentId: string
  startTime: string
  endTime: string
  retentionDays: number
  maxSpanDays: number
  order: 'asc' | 'desc' | string
  nextPage: string
  hasMore: boolean
  notice: string
  events: CloudAuditEventDTO[]
}

/* ---------- Wave 2: Cloudflare 凭据与 DNS 管理 ---------- */

export type CloudflarePermissionStatus = 'ok' | 'missing' | 'unknown' | 'error'

export interface CloudflarePermissionItemDTO {
  key: string
  status: CloudflarePermissionStatus
  detail?: string
}

export type CloudflarePermissionValue = boolean | CloudflarePermissionItemDTO

export interface CloudflarePermissionsDTO {
  tokenVerify: CloudflarePermissionValue
  zonesRead: CloudflarePermissionValue
  dnsRead: CloudflarePermissionValue
  dnsWrite: CloudflarePermissionValue
}

export interface CloudflareStatusDTO {
  configured: boolean
  tokenHint: string
  defaultZoneId: string
  lastCheckedAt: string | null
  permissions: CloudflarePermissionsDTO
  missing: string[]
  createTokenUrl: string
}

export interface CloudflareConfigInput {
  apiToken?: string
  defaultZoneId?: string
  clearToken?: boolean
  dryRun?: boolean
  admin_password: string
}

export interface CloudflareZoneDTO {
  id: string
  name: string
  status: string
}

export interface CloudflareDnsRecordDTO {
  id: string
  zoneId: string
  type: string
  name: string
  content: string
  ttl: number
  proxied: boolean
  modifiedOn?: string
}

export interface CloudflareDnsRecordInput {
  type: string
  name: string
  content: string
  ttl?: number
  proxied?: boolean
}

export interface CloudflareDnsSyncInput {
  recordName: string
  ip: string
  ipVersion: 'ipv4' | 'ipv6'
  zoneId?: string
  proxied?: boolean
  ttl?: number
}

export interface CloudflareDnsSyncResultDTO {
  ok?: boolean
  action?: string
  zoneId?: string
  record?: CloudflareDnsRecordDTO
  message?: string
}

/* ---------- Wave 2: OCI CIDR 与自动化任务（换 IP / 定时升配） ---------- */

export interface OciCidrsDTO {
  region: string
  cidrs: string[]
  fetchedAt: string
  stale?: boolean
}

export type AutomationTaskKind = 'ip_rotate' | 'resize'
export type AutomationTaskState = 'running' | 'paused' | 'succeeded' | 'failed'

export interface IpRotateSpecDTO {
  ipVersion: 'ipv4' | 'ipv6' | 'reserved'
  cidrList: string[]
  reservedIpId?: string
  dnsRecord?: string
  dnsZoneId?: string
  dnsProxied?: boolean
  maxAttempts?: number
}

export interface ResizeSpecDTO {
  targetShape: string
  targetOcpus: number
  targetMemoryGb: number
  baselineOcpuUtilization?: string
  targetCount?: number
  completedCount?: number
}

export interface AutomationTaskDTO {
  id: string
  kind: AutomationTaskKind
  accountId: string
  region: string
  instanceId: string
  instanceName: string
  state: AutomationTaskState
  intervalSec: number
  spec: IpRotateSpecDTO | ResizeSpecDTO | Record<string, unknown>
  attempts: number
  lastIp: string
  lastMessage: string
  lastError: string
  nextRunAt: string | number | null
  createdAt?: string
  updatedAt?: string
}

export interface CreateAutomationTaskInput {
  kind: AutomationTaskKind
  accountId: string
  region: string
  instanceId: string
  instanceName: string
  intervalSec: number
  spec: IpRotateSpecDTO | ResizeSpecDTO
}

export interface UpdateAutomationTaskInput {
  state?: AutomationTaskState
  intervalSec?: number
  instanceName?: string
  spec?: IpRotateSpecDTO | ResizeSpecDTO
}

/* ---------- Wave 2: 免费 AMD 500Mbps NLB 解锁与一键自动救砖 ---------- */

export interface NlbIpAddressDTO {
  ipAddress: string
  isPublic?: boolean
  ipVersion?: string
}

export interface Nlb500mActiveDTO {
  id: string
  displayName: string
  ipAddresses: Array<NlbIpAddressDTO | string>
  lifecycleState: string
}

export interface Nlb500mStatusDTO {
  enabled: boolean
  existingNlbCount: number
  freeQuotaAvailable: boolean
  activeNlb?: Nlb500mActiveDTO | null
  instancePrivateIp: string
  subnetId: string
}

export interface EnableNlb500mInput {
  region: string
  sshPort?: number
  allowPaidFallback?: boolean
}

export interface DisableNlb500mInput {
  region: string
  nlbId: string
}

export interface AutoRescueInput {
  region: string
  targetBootSizeGb: number
  authMode: 'ssh_key' | 'random_password'
  sshPublicKey?: string
  keepBackupVolume: boolean
  tempShape?: string
  confirmInstanceName: string
}

export interface AsyncJobRefDTO {
  jobId: string
  job?: JobDTO
}

/* ---------- Wave 2: IDCS 身份域管理 & 批量抢机 ---------- */

export interface IamUserDTO {
  id: string
  userName: string
  displayName?: string
  email?: string
  active: boolean
  domainName?: string
  timeCreated?: string
}

export interface IamUserActionInput {
  region: string
  action: 'reset_password' | 'enable' | 'disable'
}

export interface IamUserActionResultDTO {
  ok: boolean
  message?: string
  temporaryPassword?: string
  password?: string
}

export interface IamSettingsDTO {
  region?: string
  domainName?: string
  policyId?: string
  passwordExpiresAfter?: number | null
  passwordNeverExpires: boolean
  notificationRecipients: string[]
  supported?: boolean
  notice?: string
}

export interface BatchHuntResultDTO {
  items?: HuntTaskDTO[]
  tasks?: HuntTaskDTO[]
  created?: HuntTaskDTO[]
  errors?: { index?: number; accountId?: string; message?: string; error?: string }[]
  notice?: string
}

/* ---------- Cloud Shell 与 OCI 实例控制台连接 ---------- */

export interface InstanceConsoleConnectionItemDTO {
  id: string
  instanceId: string
  compartmentId?: string
  lifecycleState: string
  fingerprint?: string
  connectionString?: string
  vncConnectionString?: string
  serialConsoleCommand?: string
  vncConsoleCommand?: string
  timeCreated?: string
}

export interface InstanceConsoleListDTO {
  items: InstanceConsoleConnectionItemDTO[]
  cloudShellUrl: string
}

export interface CreateConsoleConnectionResultDTO {
  item: InstanceConsoleConnectionItemDTO
}

/* ---------- Wave 3: 分钟级多粒度流量监控 ---------- */

export type TrafficGranularity = '1m' | '5m' | '1h' | '1d'
export type TrafficWindow = '1h' | '6h' | '24h' | '7d' | '30d'
export type TrafficSummaryWindow = '24h' | '7d' | '30d'

export interface TrafficPointDTO {
  ts: string
  inBytes: number
  outBytes: number
}

export interface TrafficSeriesDTO {
  accountId: string
  region: string
  instanceId: string
  granularity: TrafficGranularity
  window: TrafficWindow
  points: TrafficPointDTO[]
  totalInBytes: number
  totalOutBytes: number
  peakInBps: number
  peakOutBps: number
}

export interface TrafficSummaryItemDTO {
  accountId: string
  accountName: string
  region: string
  instanceId: string
  instanceName: string
  inBytes: number
  outBytes: number
}

export interface TrafficSummaryDTO {
  window: TrafficSummaryWindow
  totalInBytes: number
  totalOutBytes: number
  freeQuotaBytes: number
  items: TrafficSummaryItemDTO[]
}

/* ---------- Wave 3: Telegram Bot 双向控制与每日播报（Workers Webhook 模式） ---------- */

export type TgBotMode = 'webhook'

export interface TgBotConfigDTO {
  enabled: boolean
  mode?: TgBotMode
  hasBotToken: boolean
  tokenHint: string
  webhookUrl: string
  hasWebhookSecret: boolean
  chatIds: string[]
  running: boolean
  lastUpdateAt: string | null
  lastError: string
  dailyReportEnabled: boolean
  dailyReportHour: number
  dailyReportTimezone: string
}

export interface TgBotConfigUpdateInput {
  enabled: boolean
  mode: 'webhook'
  botToken?: string
  webhookUrl?: string
  webhookSecret?: string
  chatIds: string[]
  dailyReportEnabled: boolean
  dailyReportHour: number
  dailyReportTimezone: string
  admin_password: string
}

export interface TgBotRegisterWebhookResultDTO {
  ok: boolean
  webhookUrl?: string
  description?: string
  error?: string
}

export interface TgBotTestResultDTO {
  ok: boolean
  sent?: number
  botUsername?: string
  error?: string
}

export interface TgBotDailyReportRunDTO {
  ok: boolean
  sent?: number
  report?: string
  message?: string
}

/* ---------- Wave 3: AES-256-GCM 加密备份与 dry-run 恢复 ---------- */

export type BackupRestoreMode = 'merge' | 'replace'

export interface BackupExportInput {
  passphrase: string
  includeAuditLogs: boolean
  admin_password: string
}

export type BackupEnvelopeDTO = Record<string, unknown>

export interface BackupDryRunInput {
  backup: BackupEnvelopeDTO
  passphrase: string
  mode: BackupRestoreMode
}

export interface BackupConflictItemDTO {
  entity: string
  key: string
  action: 'overwrite' | 'replace' | 'skip' | string
}

export interface BackupDryRunResultDTO {
  ok: boolean
  version: string
  exportedAt: string
  mode: BackupRestoreMode | string
  counts: Record<string, number>
  conflicts: Array<BackupConflictItemDTO | string>
  warnings: string[]
}

export interface BackupImportInput {
  backup: BackupEnvelopeDTO
  passphrase: string
  mode: BackupRestoreMode
  confirmPhrase: 'RESTORE'
  admin_password: string
}

export interface BackupImportResultDTO {
  ok: boolean
  restored: Record<string, number>
}

/* ---------- Wave 4: WebAuthn Passkey ---------- */

export interface PasskeyStatusDTO {
  rpSupported?: boolean
  available: boolean
  count: number
}

export interface PasskeyChallengeOptionsDTO {
  challengeId: string
  options: Record<string, unknown>
}

export interface PasskeyLoginVerifyResultDTO {
  ok: boolean
  user?: {
    id?: string
    username?: string
    role?: string
  }
}

export interface PasskeyCredentialDTO {
  id: string
  name: string
  transports: string[]
  backupEligible: boolean
  backupState: boolean
  lastUsedAt?: string | null
  createdAt: string
}

/* ---------- Wave 4: API Token & /api-mcp 控制台 ---------- */

export type ApiTokenKind = 'static' | 'oauth'
export type ApiTokenScope = 'read' | 'full'

export interface ApiTokenDTO {
  id: string
  name: string
  tokenPrefix: string
  kind: ApiTokenKind
  scope: ApiTokenScope
  accountIds: string[]
  clientId: string
  expiresAt?: string | null
  revokedAt?: string | null
  lastUsedAt?: string | null
  lastUsedIp: string
  createdBy: string
  createdAt: string
  active: boolean
}

export interface CreateApiTokenInput {
  name: string
  scope: ApiTokenScope
  accountIds?: string[]
  expiresInDays?: number
  admin_password?: string
}

export interface CreateApiTokenResultDTO {
  item: ApiTokenDTO
  token: string
}

export interface McpToolInfoDTO {
  name: string
  scope: string
  description: string
}

export interface McpResourceInfoDTO {
  uri: string
  name: string
  description: string
}

export interface McpPromptInfoDTO {
  name: string
  description: string
}

export interface ApiMcpInfoDTO {
  version: string
  mcpEndpoint: string
  openapiUrl: string
  oauthProtectedResourceUrl: string
  oauthAuthServerUrl: string
  toolCount: number
  resourceCount: number
  promptCount: number
  tools: McpToolInfoDTO[]
  resources: McpResourceInfoDTO[]
  prompts: McpPromptInfoDTO[]
}
