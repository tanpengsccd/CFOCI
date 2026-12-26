import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ApiHttpError } from '../middleware/errors';
import {
  OciSubrequestBudgetError,
  SubrequestBudget,
  addSubnetIpv6Cidr,
  addVcnIpv6Cidr,
  createInternetGateway,
  createIpv6,
  createSubnet,
  createVcn,
  extractSubnetIpv6Cidrs,
  getRouteTable,
  getSecurityList,
  getSubnet,
  getVcn,
  getVnic,
  isOciApiError,
  listInternetGateways,
  listSubnets,
  listVcns,
  listVnicAttachments,
  updateRouteTable,
  updateSecurityList,
  type OciClient,
  type OciEgressSecurityRule,
  type OciInternetGateway,
  type OciRouteRule,
  type OciSecurityList,
  type OciSubnet,
  type OciVcn,
  type OciVnic,
  type OciVnicAttachment,
} from '../oci';
import {
  deriveAvailableSubnetIpv6Cidr,
  isGlobalUnicastIpv6,
  parseIpv6Cidr,
  sameIpv6Address,
} from './ipv6Cidr';
import { getRuntimeIpv6PollDelayMs } from './runtime';

export {
  deriveAvailableSubnetIpv6Cidr,
  formatBigIntToIpv6,
  ipv6CidrsOverlap,
  isGlobalUnicastIpv6,
  parseIpv6Cidr,
  parseIpv6ToBigInt,
  sameIpv6Address,
} from './ipv6Cidr';

/** Cloudflare Workers 免费额度防击穿预算（单请求硬顶 50，IPv6 开通链路封顶 <= 36，并发 <= 2） */
export const IPV6_ASSIGN_SUBREQUEST_BUDGET = 36;
export const IPV6_ASSIGN_CONCURRENCY = 2;
/** IPv6 开通与网络准备单步 OCI 请求超时（8 秒，避免单步卡死击穿 Workers Cron 30s 墙钟上限） */
export const IPV6_STEP_TIMEOUT_MS = 8_000;
const DEFAULT_POLL_DELAY_MS = 1_000;
const DEFAULT_VCN_POLL_ATTEMPTS = 6;
const DEFAULT_SUBNET_POLL_ATTEMPTS = 5;
const VCN_POLL_DELAY_MULTIPLIERS = [1, 2, 2, 3, 3, 4] as const;
const SUBNET_POLL_DELAY_MULTIPLIERS = [1, 1.5, 2, 2, 2.5] as const;
const MAX_SECURITY_LISTS_TO_INSPECT = 5;

function resolvePollDelayMs(
  baseMs: number,
  multipliers: readonly number[],
  attempt1Based: number,
): number {
  if (baseMs <= 0) return 0;
  const idx = Math.min(Math.max(attempt1Based - 1, 0), multipliers.length - 1);
  return Math.round(baseMs * (multipliers[idx] ?? attempt1Based));
}

/**
 * 按 128-bit IPv6 语义合并去重逗号分隔列表（可选剔除已删除地址）。
 */
export function mergeIpv6Csv(
  existingCsv: string,
  extra: readonly string[],
  added: string,
  removed?: string,
): string {
  const out: string[] = [];
  const push = (raw: string, skipRemovedCheck = false) => {
    const clean = raw.trim();
    if (!clean) return;
    if (!skipRemovedCheck && removed && sameIpv6Address(clean, removed)) return;
    if (out.some((item) => sameIpv6Address(item, clean))) return;
    out.push(clean);
  };
  for (const part of (existingCsv || '').split(',')) push(part);
  for (const part of extra) push(part);
  push(added, true);
  return out.join(',');
}

/**
 * 按 128-bit IPv6 语义从逗号分隔列表中移除指定地址。
 */
export function removeIpv6Csv(existingCsv: string, target: string): string {
  return (existingCsv || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !sameIpv6Address(s, target))
    .join(',');
}

export type Ipv6StepKey =
  | 'resolve_vnic'
  | 'load_vnic'
  | 'load_subnet'
  | 'load_vcn'
  | 'enable_vcn_ipv6'
  | 'poll_vcn_ipv6'
  | 'list_sibling_subnets'
  | 'derive_subnet_cidr'
  | 'enable_subnet_ipv6'
  | 'poll_subnet_ipv6'
  | 'ensure_route_table'
  | 'ensure_security_list'
  | 'create_ipv6';

const STEP_LABELS: Record<Ipv6StepKey, string> = {
  resolve_vnic: '查找实例主网卡（VNIC）',
  load_vnic: '读取网卡（VNIC）详情',
  load_subnet: '读取网卡所属子网信息',
  load_vcn: '读取子网所属 VCN 信息',
  enable_vcn_ipv6: '为纯 IPv4 VCN 开通 Oracle GUA IPv6 /56 前缀',
  poll_vcn_ipv6: '等待 VCN IPv6 /56 前缀生效',
  list_sibling_subnets: '枚举同 VCN 兄弟子网以避开 /64 冲突',
  derive_subnet_cidr: '从 VCN IPv6 前缀推导空闲 /64 子网段',
  enable_subnet_ipv6: '为纯 IPv4 子网添加 IPv6 /64 前缀',
  poll_subnet_ipv6: '等待子网 IPv6 /64 前缀生效',
  ensure_route_table: '更新路由表 ::/0 -> IGW 规则',
  ensure_security_list: '更新安全列表 IPv6 出站 ::/0 规则',
  create_ipv6: '为网卡分配 IPv6 地址（POST /20160918/ipv6）',
};

export interface Ipv6PartialProgress {
  completedSteps: string[];
  warnings: string[];
  vnicId?: string;
  subnetId?: string;
  vcnId?: string;
  vcnIpv6Cidr?: string;
  subnetIpv6Cidr?: string;
  vcnWorkRequestId?: string;
  subnetWorkRequestId?: string;
  mutatedCloudState: boolean;
}

export interface Ipv6ProvisionErrorParams {
  status: ContentfulStatusCode;
  code: string;
  step: Ipv6StepKey;
  ociCode?: string;
  ociStatus?: number;
  ociMessage?: string;
  hint: string;
  partialProgress: Ipv6PartialProgress;
  detailMessage?: string;
  jobId?: string;
}

/**
 * IPv6 开通/分配全链路结构化错误：
 * - 继承 ApiHttpError，同时在 JSON 顶层输出 `error`、`message`、`code`、`step`、`ociCode`、
 *   `ociStatus`、`ociMessage`、`hint`、`advice`、`partialProgress`，兼容前端 Toast 与结构化诊断。
 */
export class Ipv6ProvisionError extends ApiHttpError {
  readonly step: Ipv6StepKey;
  readonly stepLabel: string;
  readonly ociStatus?: number;
  readonly ociMessage?: string;
  readonly detailMessage?: string;
  readonly hint: string;
  readonly partialProgress: Ipv6PartialProgress;
  readonly jobId?: string;

  constructor(params: Ipv6ProvisionErrorParams) {
    const stepLabel = STEP_LABELS[params.step];
    const ociTag = params.ociCode
      ? `OCI ${params.ociCode}${params.ociStatus ? ` (${params.ociStatus})` : ''}`
      : params.ociStatus
        ? `OCI HTTP ${params.ociStatus}`
        : '';
    const detail = (params.detailMessage || params.ociMessage || '').trim();
    const parts = [`步骤「${stepLabel}」失败`];
    if (ociTag) parts[0] += `（${ociTag}）`;
    if (detail) parts.push(detail);
    const headline = parts.join('：');
    const fullMessage = params.hint ? `${headline}。建议：${params.hint}` : headline;

    const progressSnapshot: Ipv6PartialProgress = {
      ...params.partialProgress,
      completedSteps: [...params.partialProgress.completedSteps],
      warnings: [...params.partialProgress.warnings],
    };

    super(params.status, params.code, fullMessage, {
      ociCode: params.ociCode,
      advice: params.hint,
      details: {
        step: params.step,
        stepLabel,
        ociStatus: params.ociStatus,
        ociMessage: params.ociMessage,
        hint: params.hint,
        partialProgress: progressSnapshot,
        ...(params.jobId ? { jobId: params.jobId } : {}),
      },
      extra: {
        error: fullMessage,
        step: params.step,
        stepLabel,
        ociStatus: params.ociStatus,
        ociMessage: params.ociMessage,
        hint: params.hint,
        partialProgress: progressSnapshot,
        ...(params.jobId ? { jobId: params.jobId } : {}),
      },
    });
    this.name = 'Ipv6ProvisionError';
    this.step = params.step;
    this.stepLabel = stepLabel;
    this.ociStatus = params.ociStatus;
    this.ociMessage = params.ociMessage;
    this.detailMessage = params.detailMessage;
    this.hint = params.hint;
    this.partialProgress = progressSnapshot;
    this.jobId = params.jobId;
  }

  withJobId(jobId: string): Ipv6ProvisionError {
    return new Ipv6ProvisionError({
      status: this.status,
      code: this.code,
      step: this.step,
      ociCode: this.ociCode,
      ociStatus: this.ociStatus,
      ociMessage: this.ociMessage,
      hint: this.hint,
      partialProgress: this.partialProgress,
      detailMessage: this.detailMessage,
      jobId,
    });
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAbortError(message = 'IPv6 操作已因超时或截止信号中止'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function mapOciStatusToHttp(ociStatus: number): ContentfulStatusCode {
  if (ociStatus === 401) return 502; // 避免触发前端会话 401 登出
  if (ociStatus === 400) return 400;
  if (ociStatus === 403) return 403;
  if (ociStatus === 404) return 404;
  if (ociStatus === 409) return 409;
  if (ociStatus === 412) return 409;
  if (ociStatus === 422) return 422;
  if (ociStatus === 429) return 429;
  if (ociStatus >= 400 && ociStatus < 500) return 400;
  return 502;
}

function buildHintForStep(
  step: Ipv6StepKey,
  ociStatus?: number,
  ociCode?: string,
  ociMessage?: string,
  isPrivateSubnet?: boolean,
): string {
  const lowerCode = (ociCode ?? '').toLowerCase();
  const lowerMsg = (ociMessage ?? '').toLowerCase();

  if (ociStatus === 401 || lowerCode === 'notauthenticated' || lowerCode === 'signaturedoesnotmatch') {
    return 'OCI API 认证失败，请核对账号私钥、指纹、用户状态及系统时钟';
  }
  if (ociStatus === 429 || lowerCode === 'toomanyrequests') {
    return '已触发 OCI 接口限流（429），已完成的前置网络配置会保留，请等待 30–60 秒后重试';
  }
  if (ociStatus === 409 || lowerCode === 'conflict' || lowerCode === 'incorrectstate') {
    return 'OCI 云端资源正处于状态同步或并发变更中，请等待 3–5 秒后重新点击分配（已生效的前置步骤将自动跳过）';
  }
  if (lowerCode === 'timeout' || lowerMsg.includes('timed out') || lowerMsg.includes('aborted')) {
    return 'OCI 请求超时或已触及本轮截止时限，已完成的前置网络配置会保留，请稍后重试';
  }

  const isAuthOrMissing =
    ociStatus === 403 ||
    ociStatus === 404 ||
    lowerCode === 'notauthorizedornotfound' ||
    lowerCode === 'notauthorized' ||
    lowerCode === 'notfound';

  switch (step) {
    case 'resolve_vnic':
    case 'load_vnic':
      if (isAuthOrMissing) {
        return '请确认实例未被终止且 IAM 策略具备读取网卡权限（Allow group <组名> to read virtual-network-family in tenancy）';
      }
      return '请刷新实例详情确认目标网卡处于 ATTACHED 可用状态后重试';

    case 'load_subnet':
    case 'load_vcn':
      if (isAuthOrMissing) {
        return '请确认 IAM 策略对子网和 VCN 所在区间（包含跨区间根分区）授予 read subnets / vcns 权限';
      }
      return '读取网络拓扑失败，请核对子网与 VCN 是否仍然存在';

    case 'enable_vcn_ipv6':
      if (isAuthOrMissing) {
        return '为纯 IPv4 VCN 开通 IPv6 /56 前缀需要 IAM 权限 manage vcns（推荐 Allow group <组名> to manage virtual-network-family in tenancy），也可在 OCI 控制台手动为 VCN 添加 Oracle GUA IPv6 CIDR 后重试';
      }
      if (lowerCode === 'limitexceeded' || lowerMsg.includes('limit') || lowerMsg.includes('maximum')) {
        return '当前 VCN 的 IPv6 前缀数量已达上限或受区域限制，请在 OCI 控制台检查 VCN IPv6 CIDR 列表';
      }
      return '请在 OCI 控制台检查该 VCN 是否允许添加 Oracle GUA IPv6 /56 前缀，或稍后重试';

    case 'poll_vcn_ipv6':
      return '已向 OCI 提交 VCN IPv6 /56 分配请求但云端异步传播尚未完成，请等待 5–10 秒后重新点击分配（下次将自动跳过 VCN 开通）';

    case 'list_sibling_subnets':
      if (isAuthOrMissing) {
        return '枚举同 VCN 下其他子网以避开 /64 冲突需要对 VCN 所在区间拥有 read subnets 权限，请检查跨区间 IAM 策略';
      }
      return '无法读取同 VCN 兄弟子网列表，请稍后重试或在 OCI 控制台手动为目标子网分配空闲 /64';

    case 'derive_subnet_cidr':
      return '该 VCN 的 IPv6 前缀（例如 /56 共 256 个 /64）已被现有子网全部占满，请在 OCI 控制台为 VCN 新增 IPv6 CIDR 或清理闲置子网';

    case 'enable_subnet_ipv6':
      if (isAuthOrMissing) {
        return '为纯 IPv4 子网添加 IPv6 /64 前缀需要 IAM 权限 manage subnets（或 manage virtual-network-family）';
      }
      if (lowerMsg.includes('overlap') || lowerMsg.includes('conflict') || lowerMsg.includes('in use')) {
        return '推导的 /64 与同 VCN 其他区间子网发生重叠，请在 OCI 控制台查看该 VCN 全部区间的子网 IPv6 前缀并手动分配空闲 /64';
      }
      if (isPrivateSubnet) {
        return '当前子网为私有子网，OCI 拒绝为其添加当前 IPv6 前缀；如需公网 IPv6 请改用公网子网或在控制台核对子网配置';
      }
      return '请核对 VCN IPv6 /56 前缀是否已生效、以及目标子网状态是否为 AVAILABLE 后重试';

    case 'poll_subnet_ipv6':
      return '已向 OCI 提交子网 IPv6 /64 分配请求但云端尚未传播完毕，请等待 3–5 秒后重新点击分配（下次将直接为网卡创建 IPv6）';

    case 'create_ipv6':
      if (isAuthOrMissing) {
        return '为网卡创建 IPv6 地址需要 IAM 权限 manage ipv6s 与 use subnets / vnics（Allow group <组名> to manage virtual-network-family in tenancy）';
      }
      if (lowerCode === 'limitexceeded' || lowerMsg.includes('limit') || lowerMsg.includes('maximum')) {
        return '该网卡可能已达到单 VNIC IPv6 地址上限（OCI 默认单网卡最多 32 个），请先移除闲置 IPv6 地址后再试';
      }
      if (isPrivateSubnet) {
        return '当前子网为私有子网且 OCI 拒绝分配 IPv6 地址，请核对子网 IPv6 前缀与私有子网策略';
      }
      return '请结合 OCI 原始错误信息核查子网 IPv6 前缀及网卡状态，稍后重试';

    case 'ensure_route_table':
      return '请前往 OCI 控制台检查子网路由表，确认存在指向互联网网关（IGW）的 ::/0 路由规则';

    case 'ensure_security_list':
      return '请前往 OCI 控制台检查子网安全列表，确认出站规则放行 ::/0（All Protocols）';
  }
}

export function toIpv6ProvisionError(
  step: Ipv6StepKey,
  err: unknown,
  progress: Ipv6PartialProgress,
  opts?: { isPrivateSubnet?: boolean },
): Ipv6ProvisionError {
  if (err instanceof Ipv6ProvisionError) return err;

  if (err instanceof OciSubrequestBudgetError) {
    return new Ipv6ProvisionError({
      status: 503,
      code: 'ipv6_budget_exceeded',
      step,
      detailMessage: `Workers 子请求预算已达安全上限（${err.used}/${err.budget}）`,
      hint: '已完成的前置步骤（如 VCN / 子网 IPv6 开通）已在云端生效，请直接再次点击分配 IPv6 即可继续完成剩余步骤',
      partialProgress: progress,
    });
  }

  if (isOciApiError(err)) {
    const ociCode = err.code || `HTTP${err.status}`;
    const ociMessage = err.rawMessage || err.message;
    return new Ipv6ProvisionError({
      status: mapOciStatusToHttp(err.status),
      code: `ipv6_${step}_failed`,
      step,
      ociCode,
      ociStatus: err.status || undefined,
      ociMessage,
      hint: buildHintForStep(step, err.status, ociCode, ociMessage, opts?.isPrivateSubnet),
      partialProgress: progress,
    });
  }

  if (err instanceof ApiHttpError) {
    return new Ipv6ProvisionError({
      status: err.status,
      code: err.code,
      step,
      ociCode: err.ociCode,
      detailMessage: err.message,
      hint: err.advice || buildHintForStep(step, undefined, err.ociCode, err.message, opts?.isPrivateSubnet),
      partialProgress: progress,
    });
  }

  const msg = err instanceof Error ? err.message : String(err);
  return new Ipv6ProvisionError({
    status: 502,
    code: `ipv6_${step}_failed`,
    step,
    detailMessage: msg,
    hint: buildHintForStep(step, undefined, undefined, msg, opts?.isPrivateSubnet),
    partialProgress: progress,
  });
}

/**
 * 从 `listVnicAttachments` 列表中精准选择实例主网卡（过滤 `lifecycleState === 'ATTACHED'`，优先 `nicIndex === 0`）。
 */
export function selectPrimaryVnicAttachment(
  attachments: readonly OciVnicAttachment[],
): OciVnicAttachment | undefined {
  const attached = attachments.filter(
    (a) => a.lifecycleState === 'ATTACHED' && Boolean(a.vnicId?.trim()),
  );
  if (attached.length === 0) return undefined;
  const sorted = [...attached].sort((a, b) => {
    const idxA =
      typeof a.nicIndex === 'number' && Number.isFinite(a.nicIndex)
        ? a.nicIndex
        : Number.MAX_SAFE_INTEGER;
    const idxB =
      typeof b.nicIndex === 'number' && Number.isFinite(b.nicIndex)
        ? b.nicIndex
        : Number.MAX_SAFE_INTEGER;
    return idxA - idxB;
  });
  return sorted[0];
}

/**
 * 清洗并完整保留既有路由规则：
 * - 将旧版 VCN 路由规则可能返回的弃用 `cidrBlock` 归一化为 `destination` + `destinationType`；
 * - 剥离 `cidrBlock` 字段防止 OCI `PUT /routeTables/{id}` 报 `400 InvalidParameter`（同时存在 cidrBlock 与 destination）。
 */
export function sanitizeRouteRules(rules: readonly OciRouteRule[]): OciRouteRule[] {
  return rules
    .map((rule) => {
      const destination = (rule.destination || rule.cidrBlock || '').trim();
      if (!destination || !rule.networkEntityId?.trim()) return null;
      const clean: OciRouteRule = {
        destination,
        destinationType: (rule.destinationType || 'CIDR_BLOCK').trim(),
        networkEntityId: rule.networkEntityId.trim(),
      };
      if (rule.description !== undefined && rule.description !== null) {
        clean.description = rule.description;
      }
      if (rule.routeType !== undefined && rule.routeType !== null) {
        clean.routeType = rule.routeType;
      }
      return clean;
    })
    .filter((r): r is OciRouteRule => r !== null);
}

function isIpv6DefaultDestination(dest: string | undefined): boolean {
  const clean = (dest ?? '').trim();
  if (!clean) return false;
  if (clean === '::/0') return true;
  return parseIpv6Cidr(clean)?.canonical === '::/0';
}

export function hasIpv6DefaultRoute(rules: readonly OciRouteRule[]): boolean {
  return rules.some((r) => isIpv6DefaultDestination(r.destination || r.cidrBlock));
}

export function hasIpv6AllowAllEgress(list: Pick<OciSecurityList, 'egressSecurityRules'>): boolean {
  return (list.egressSecurityRules ?? []).some((r) => {
    const proto = (r.protocol ?? '').trim().toLowerCase();
    if (proto !== 'all') return false;
    return isIpv6DefaultDestination(r.destination);
  });
}

function selectPreferredSubnetIpv6Cidr(cidrs: readonly string[]): string {
  const valid = cidrs
    .map((raw) => ({ raw: raw.trim(), parsed: parseIpv6Cidr(raw) }))
    .filter((item) => Boolean(item.raw));
  const gua = valid.find((item) => item.parsed && isGlobalUnicastIpv6(item.parsed.network));
  return gua?.raw ?? valid[0]?.raw ?? '';
}

function isPrivateOciSubnet(subnet: Pick<OciSubnet, 'prohibitInternetIngress' | 'prohibitPublicIpOnVnic'>): boolean {
  return Boolean(subnet.prohibitInternetIngress || subnet.prohibitPublicIpOnVnic);
}

function looksLikeCidrOverlapError(err: unknown): boolean {
  if (!isOciApiError(err)) return false;
  if (err.status !== 400 && err.status !== 409) return false;
  const text = `${err.code} ${err.rawMessage}`.toLowerCase();
  return (
    text.includes('overlap') ||
    text.includes('already in use') ||
    text.includes('already assigned') ||
    text.includes('conflicts with')
  );
}

function formatNonFatalWarningReason(err: unknown): string {
  if (err instanceof OciSubrequestBudgetError) {
    return `子请求预算紧凑（${err.used}/${err.budget}）`;
  }
  if (isOciApiError(err)) {
    const code = err.code || `HTTP${err.status}`;
    return `OCI ${code} (${err.status}): ${err.rawMessage || err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function canSpendWithReserve(budget: SubrequestBudget | undefined, cost: number, reserve: number): boolean {
  if (!budget) return true;
  return budget.canSpend(cost + reserve);
}

export interface EnsureSubnetIpv6ReadyOptions {
  vcn?: OciVcn;
  fallbackCompartmentId?: string;
  budget?: SubrequestBudget;
  reserveBudgetForCaller?: number;
  pollDelayMs?: number;
  vcnPollMaxAttempts?: number;
  subnetPollMaxAttempts?: number;
  configureRouteAndSecurity?: boolean;
  configureRouteTable?: boolean;
  configureSecurityList?: boolean;
  autoCreateIgw?: boolean;
  signal?: AbortSignal;
  progress?: Ipv6PartialProgress;
}

export interface EnsureSubnetIpv6ReadyResult {
  vcn: OciVcn;
  subnet: OciSubnet;
  vcnIpv6Cidrs: string[];
  subnetIpv6Cidrs: string[];
  selectedSubnetCidr: string;
  isPrivateSubnet: boolean;
  progress: Ipv6PartialProgress;
}

/**
 * 幂等确保指定子网（及其所属 VCN、路由表、安全列表）具备 IPv6 能力：
 * 1. 若 VCN 尚无 IPv6 `/56`：调用 `POST /20160918/vcns/{vcnId}/actions/addIpv6Cidr` 并有界短轮询生效；
 * 2. 若子网尚无 IPv6 `/64`（同时兼容 `subnet.ipv6CidrBlocks` 与旧字段 `subnet.ipv6CidrBlock`）：
 *    按 `vcn.compartmentId`（跨区间安全）枚举同 VCN 全部兄弟子网，用 128-bit 算术推导首个不冲突 `/64`，
 *    调用 `POST /20160918/subnets/{subnetId}/actions/addIpv6Cidr` 并有界短轮询就绪；
 * 3. 公网子网下按 `vcn.compartmentId` 查找已启用 IGW，无损保留既有路由规则并补全 `::/0 -> IGW`（私有子网/缺 IGW 安全跳过并提示）；
 * 4. 检查子网全部安全列表，无损保留既有出入站规则并补全 IPv6 出站 `::/0 (all)`（可选步骤失败或预算紧凑时优雅降级告警，不阻断 IPv6 地址分配）。
 */
export async function ensureSubnetIpv6Ready(
  client: OciClient,
  region: string,
  initialSubnet: OciSubnet,
  opts: EnsureSubnetIpv6ReadyOptions = {},
): Promise<EnsureSubnetIpv6ReadyResult> {
  const budget = opts.budget ?? client.subrequestBudget;
  const reserve = opts.reserveBudgetForCaller ?? 0;
  const pollDelayMs = opts.pollDelayMs ?? getRuntimeIpv6PollDelayMs() ?? DEFAULT_POLL_DELAY_MS;
  const vcnPollMax = Math.max(1, opts.vcnPollMaxAttempts ?? DEFAULT_VCN_POLL_ATTEMPTS);
  const subnetPollMax = Math.max(1, opts.subnetPollMaxAttempts ?? DEFAULT_SUBNET_POLL_ATTEMPTS);
  const configureRouteAndSecurity = opts.configureRouteAndSecurity ?? true;
  const configureRouteTable = opts.configureRouteTable ?? configureRouteAndSecurity;
  const configureSecurityList = opts.configureSecurityList ?? configureRouteAndSecurity;
  const signal = opts.signal;

  const progress: Ipv6PartialProgress = opts.progress ?? {
    completedSteps: [],
    warnings: [],
    mutatedCloudState: false,
  };
  let subnet = initialSubnet;
  progress.subnetId = subnet.id;
  progress.vcnId = subnet.vcnId;

  const isPrivateSubnet = isPrivateOciSubnet(subnet);

  // 1. 加载 VCN
  let vcn: OciVcn;
  if (opts.vcn && opts.vcn.id === subnet.vcnId) {
    vcn = opts.vcn;
  } else {
    try {
      vcn = await getVcn(client, region, subnet.vcnId);
    } catch (err) {
      throw toIpv6ProvisionError('load_vcn', err, progress, { isPrivateSubnet });
    }
  }
  progress.vcnId = vcn.id;

  // 跨区间关键：查询 VCN 下属子网与 IGW 必须使用 vcn.compartmentId，绝不可误用 instance.compartmentId！
  const vcnCompartmentId =
    vcn.compartmentId?.trim() ||
    subnet.compartmentId?.trim() ||
    opts.fallbackCompartmentId?.trim() ||
    client.tenancyOcid;
  const subnetCompartmentId = subnet.compartmentId?.trim() || vcnCompartmentId;

  // 2. 检查并按需为纯 IPv4 VCN 开通 Oracle GUA IPv6 /56
  let vcnIpv6Cidrs = (vcn.ipv6CidrBlocks ?? []).map((s) => s.trim()).filter(Boolean);
  if (vcnIpv6Cidrs.length === 0) {
    let deferredConflictErr: unknown = null;
    try {
      const receipt = await addVcnIpv6Cidr(client, region, vcn.id, { noConflictRetry: true });
      if (receipt.opcWorkRequestId) {
        progress.vcnWorkRequestId = receipt.opcWorkRequestId;
      }
      progress.mutatedCloudState = true;
    } catch (err) {
      if (isOciApiError(err) && err.status === 409) {
        // 并发请求或云端正在分配时可能返回 409，转入短暂轮询确认是否已就绪
        deferredConflictErr = err;
      } else {
        throw toIpv6ProvisionError('enable_vcn_ipv6', err, progress, { isPrivateSubnet });
      }
    }

    let vcnPollsRun = 0;
    for (let attempt = 1; attempt <= vcnPollMax; attempt++) {
      if (signal?.aborted || !canSpendWithReserve(budget, 1, reserve)) {
        break;
      }
      await sleep(resolvePollDelayMs(pollDelayMs, VCN_POLL_DELAY_MULTIPLIERS, attempt), signal);
      if (signal?.aborted || !canSpendWithReserve(budget, 1, reserve)) {
        break;
      }
      vcnPollsRun++;
      try {
        vcn = await getVcn(client, region, vcn.id);
      } catch (err) {
        throw toIpv6ProvisionError('poll_vcn_ipv6', err, progress, { isPrivateSubnet });
      }
      vcnIpv6Cidrs = (vcn.ipv6CidrBlocks ?? []).map((s) => s.trim()).filter(Boolean);
      if (vcnIpv6Cidrs.length > 0) {
        break;
      }
    }

    if (vcnIpv6Cidrs.length === 0) {
      if (signal?.aborted) {
        throw toIpv6ProvisionError('poll_vcn_ipv6', createAbortError(), progress, {
          isPrivateSubnet,
        });
      }
      if (deferredConflictErr) {
        throw toIpv6ProvisionError('enable_vcn_ipv6', deferredConflictErr, progress, {
          isPrivateSubnet,
        });
      }
      const wrTag = progress.vcnWorkRequestId
        ? `（opc-work-request-id: ${progress.vcnWorkRequestId}）`
        : '';
      const budgetSuffix = vcnPollsRun < vcnPollMax ? '（受单次请求安全预算约束提前收口）' : '';
      throw new Ipv6ProvisionError({
        status: 409,
        code: 'ipv6_vcn_cidr_pending',
        step: 'poll_vcn_ipv6',
        detailMessage: `已提交 VCN (${vcn.id}) IPv6 /56 开通请求${wrTag}，轮询 ${vcnPollsRun}/${vcnPollMax} 次后仍未返回 ipv6CidrBlocks${budgetSuffix}`,
        hint: buildHintForStep('poll_vcn_ipv6'),
        partialProgress: progress,
      });
    }

    progress.vcnIpv6Cidr = vcnIpv6Cidrs[0];
    const wrSuffix = progress.vcnWorkRequestId ? `（WorkRequest ${progress.vcnWorkRequestId}）` : '';
    progress.completedSteps.push(`已为 VCN ${vcn.displayName || vcn.id} 开通 IPv6 前缀 ${vcnIpv6Cidrs[0]}${wrSuffix}`);
  } else {
    progress.vcnIpv6Cidr = vcnIpv6Cidrs[0];
    progress.completedSteps.push(`VCN 已有 IPv6 前缀 ${vcnIpv6Cidrs[0]}（跳过重复开通）`);
  }

  // 3. 检查并按需为纯 IPv4 子网推导不冲突 /64 并开通（兼容 ipv6CidrBlocks 数组与 ipv6CidrBlock 旧字段）
  let subnetIpv6Cidrs = extractSubnetIpv6Cidrs(subnet);
  if (subnetIpv6Cidrs.length === 0) {
    const siblingSubnetsById = new Map<string, OciSubnet>();
    let vcnCompListErr: unknown = null;
    try {
      const inVcnComp = await listSubnets(client, region, vcnCompartmentId, vcn.id);
      for (const s of inVcnComp) siblingSubnetsById.set(s.id, s);
    } catch (err) {
      vcnCompListErr = err;
    }

    // 若目标子网位于不同于 VCN 的独立子区间，额外枚举子网所在区间（且在 VCN 区间无权时作为兜底）
    if (subnetCompartmentId !== vcnCompartmentId && canSpendWithReserve(budget, 1, reserve + 2)) {
      try {
        const inSubComp = await listSubnets(client, region, subnetCompartmentId, vcn.id);
        for (const s of inSubComp) siblingSubnetsById.set(s.id, s);
        if (vcnCompListErr) {
          progress.warnings.push(
            `VCN 所在区间枚举兄弟子网受限（${formatNonFatalWarningReason(vcnCompListErr)}），已回退仅枚举子网所在区间`,
          );
          vcnCompListErr = null;
        }
      } catch (subErr) {
        if (vcnCompListErr) {
          throw toIpv6ProvisionError('list_sibling_subnets', vcnCompListErr, progress, {
            isPrivateSubnet,
          });
        }
        // 主 VCN 区间已成功查询，子网区间受限时仅记温和提示
        progress.warnings.push(
          `子网所在区间补充枚举兄弟子网受限（${formatNonFatalWarningReason(subErr)}）`,
        );
      }
    } else if (vcnCompListErr) {
      throw toIpv6ProvisionError('list_sibling_subnets', vcnCompListErr, progress, {
        isPrivateSubnet,
      });
    }

    const usedCidrs: string[] = [];
    for (const s of siblingSubnetsById.values()) {
      usedCidrs.push(...extractSubnetIpv6Cidrs(s));
    }

    let addedCidr = '';
    const maxAddAttempts = 4;
    for (let tryIdx = 0; tryIdx < maxAddAttempts; tryIdx++) {
      const candidate = deriveAvailableSubnetIpv6Cidr(vcnIpv6Cidrs, usedCidrs);
      if (!candidate) {
        throw new Ipv6ProvisionError({
          status: 422,
          code: 'ipv6_cidr_exhausted',
          step: 'derive_subnet_cidr',
          detailMessage: `无法从 VCN IPv6 前缀（${vcnIpv6Cidrs.join(', ')}）推导出空闲 /64（已枚举 ${siblingSubnetsById.size} 个兄弟子网）`,
          hint: buildHintForStep('derive_subnet_cidr'),
          partialProgress: progress,
        });
      }

      try {
        const receipt = await addSubnetIpv6Cidr(client, region, subnet.id, candidate, {
          noConflictRetry: true,
        });
        if (receipt.opcWorkRequestId) {
          progress.subnetWorkRequestId = receipt.opcWorkRequestId;
        }
        progress.mutatedCloudState = true;
        addedCidr = candidate;
        break;
      } catch (err) {
        // 先检查是否已有并发请求抢先为当前子网绑定了 IPv6
        if (isOciApiError(err) && (err.status === 409 || err.status === 400)) {
          if (canSpendWithReserve(budget, 1, reserve + 1)) {
            const refreshed = await getSubnet(client, region, subnet.id).catch(() => null);
            const refreshedCidrs = extractSubnetIpv6Cidrs(refreshed);
            if (refreshed && refreshedCidrs.length > 0) {
              subnet = refreshed;
              subnetIpv6Cidrs = refreshedCidrs;
              addedCidr = refreshedCidrs[0]!;
              break;
            }
          }
          // 若 OCI 提示 CIDR 重叠，记入已占用列表并重试下一个空闲 /64
          if (
            looksLikeCidrOverlapError(err) &&
            tryIdx + 1 < maxAddAttempts &&
            canSpendWithReserve(budget, 1, reserve + 1)
          ) {
            usedCidrs.push(candidate);
            continue;
          }
          // 若 VCN IPv6 刚传播完毕导致瞬态 409 IncorrectState，短等待后同 CIDR 重试一次
          if (
            err.status === 409 &&
            tryIdx + 1 < maxAddAttempts &&
            !signal?.aborted &&
            canSpendWithReserve(budget, 1, reserve + 1)
          ) {
            await sleep(resolvePollDelayMs(pollDelayMs, SUBNET_POLL_DELAY_MULTIPLIERS, tryIdx + 1), signal);
            if (signal?.aborted) {
              throw toIpv6ProvisionError('enable_subnet_ipv6', createAbortError(), progress, {
                isPrivateSubnet,
              });
            }
            continue;
          }
        }
        throw toIpv6ProvisionError('enable_subnet_ipv6', err, progress, { isPrivateSubnet });
      }
    }

    // 有界退避轮询等待子网 IPv6 前缀在 OCI 侧落定（首次查询前也先等待，避免 0ms 空打浪费预算）
    let subnetPollsRun = 0;
    if (subnetIpv6Cidrs.length === 0) {
      for (let attempt = 1; attempt <= subnetPollMax; attempt++) {
        if (signal?.aborted || !canSpendWithReserve(budget, 1, reserve)) {
          break;
        }
        await sleep(resolvePollDelayMs(pollDelayMs, SUBNET_POLL_DELAY_MULTIPLIERS, attempt), signal);
        if (signal?.aborted || !canSpendWithReserve(budget, 1, reserve)) {
          break;
        }
        subnetPollsRun++;
        try {
          subnet = await getSubnet(client, region, subnet.id);
        } catch (err) {
          throw toIpv6ProvisionError('poll_subnet_ipv6', err, progress, { isPrivateSubnet });
        }
        subnetIpv6Cidrs = extractSubnetIpv6Cidrs(subnet);
        if (subnetIpv6Cidrs.length > 0) {
          break;
        }
      }
    }

    if (subnetIpv6Cidrs.length === 0) {
      if (signal?.aborted) {
        throw toIpv6ProvisionError('poll_subnet_ipv6', createAbortError(), progress, {
          isPrivateSubnet,
        });
      }
      const wrTag = progress.subnetWorkRequestId
        ? `（opc-work-request-id: ${progress.subnetWorkRequestId}）`
        : '';
      const budgetSuffix = subnetPollsRun < subnetPollMax ? '（受单次请求安全预算约束提前收口）' : '';
      throw new Ipv6ProvisionError({
        status: 409,
        code: 'ipv6_subnet_cidr_pending',
        step: 'poll_subnet_ipv6',
        detailMessage: `已提交子网 (${subnet.id}) 添加 IPv6 前缀 ${addedCidr}${wrTag}，轮询 ${subnetPollsRun}/${subnetPollMax} 次后尚未生效${budgetSuffix}`,
        hint: buildHintForStep('poll_subnet_ipv6'),
        partialProgress: progress,
      });
    }

    const chosen = selectPreferredSubnetIpv6Cidr(subnetIpv6Cidrs);
    progress.subnetIpv6Cidr = chosen;
    const subWrSuffix = progress.subnetWorkRequestId ? `（WorkRequest ${progress.subnetWorkRequestId}）` : '';
    progress.completedSteps.push(`已为子网 ${subnet.displayName || subnet.id} 分配 IPv6 前缀 ${chosen}${subWrSuffix}`);
  } else {
    const chosen = selectPreferredSubnetIpv6Cidr(subnetIpv6Cidrs);
    progress.subnetIpv6Cidr = chosen;
    progress.completedSteps.push(`子网已有 IPv6 前缀 ${chosen}（跳过重复分配）`);
  }

  // 4. 补全路由表 ::/0 -> IGW（私有子网/缺 IGW/受限 IAM 优雅降级并明确中文提示，绝不阻断 IPv6 分配）
  if (configureRouteTable && !signal?.aborted) {
    await ensureIpv6RouteTableBestEffort(
      client,
      region,
      vcn,
      subnet,
      vcnCompartmentId,
      subnetCompartmentId,
      isPrivateSubnet,
      {
        budget,
        reserve,
        autoCreateIgw: Boolean(opts.autoCreateIgw),
        progress,
      },
    );
  }

  // 5. 补全安全列表 IPv6 出站 ::/0（完整保留既有入/出站规则，可选失败优雅降级提示）
  if (configureSecurityList && !signal?.aborted) {
    await ensureIpv6SecurityListBestEffort(client, region, vcn, subnet, {
      budget,
      reserve,
      progress,
    });
  }

  return {
    vcn,
    subnet,
    vcnIpv6Cidrs,
    subnetIpv6Cidrs,
    selectedSubnetCidr: selectPreferredSubnetIpv6Cidr(subnetIpv6Cidrs),
    isPrivateSubnet,
    progress,
  };
}

async function ensureIpv6RouteTableBestEffort(
  client: OciClient,
  region: string,
  vcn: OciVcn,
  subnet: OciSubnet,
  vcnCompartmentId: string,
  subnetCompartmentId: string,
  isPrivateSubnet: boolean,
  opts: {
    budget?: SubrequestBudget;
    reserve: number;
    autoCreateIgw: boolean;
    progress: Ipv6PartialProgress;
  },
): Promise<void> {
  const { budget, reserve, progress } = opts;

  if (isPrivateSubnet) {
    const warn =
      '当前子网为私有子网（prohibitInternetIngress / prohibitPublicIpOnVnic 为 true），已跳过自动添加公网 IGW ::/0 路由；如需公网 IPv6 互通，请使用公网子网或在 OCI 控制台手动配置路由';
    progress.warnings.push(warn);
    progress.completedSteps.push('检测到私有子网，跳过自动修改公网 IGW 路由表');
    return;
  }

  const routeTableId = subnet.routeTableId?.trim() || vcn.defaultRouteTableId?.trim() || '';
  if (!routeTableId) {
    progress.warnings.push('子网与 VCN 均未关联路由表 ID，已跳过 ::/0 默认路由检查');
    return;
  }

  if (!canSpendWithReserve(budget, 2, reserve)) {
    progress.warnings.push('Workers 子请求预算余量紧凑，已优先保留额度给 IPv6 地址分配，跳过路由表 ::/0 自动检查');
    return;
  }

  try {
    // 跨区间关键：按 vcnCompartmentId 查找 IGW（若跨区间受限则回退尝试 subnetCompartmentId）
    let igws: OciInternetGateway[] = [];
    try {
      igws = await listInternetGateways(client, region, vcnCompartmentId, vcn.id);
    } catch (igwErr) {
      if (
        subnetCompartmentId !== vcnCompartmentId &&
        canSpendWithReserve(budget, 1, reserve + 1)
      ) {
        igws = await listInternetGateways(client, region, subnetCompartmentId, vcn.id);
      } else {
        throw igwErr;
      }
    }
    if (
      igws.length === 0 &&
      subnetCompartmentId !== vcnCompartmentId &&
      canSpendWithReserve(budget, 1, reserve + 1)
    ) {
      igws = await listInternetGateways(client, region, subnetCompartmentId, vcn.id).catch(() => []);
    }

    let igw: OciInternetGateway | undefined =
      igws.find((g) => g.lifecycleState === 'AVAILABLE' && g.isEnabled !== false) ??
      igws.find((g) => g.isEnabled !== false);
    const disabledIgw = !igw ? igws.find((g) => g.isEnabled === false) : undefined;

    if (!igw && opts.autoCreateIgw && !disabledIgw && canSpendWithReserve(budget, 2, reserve)) {
      igw = await createInternetGateway(client, region, vcnCompartmentId, vcn.id, 'cfoci-igw');
      progress.mutatedCloudState = true;
      progress.completedSteps.push(`已为 VCN 创建互联网网关 ${igw.displayName || igw.id}`);
    }

    if (!igw) {
      progress.warnings.push(
        disabledIgw
          ? '所属 VCN 的互联网网关（IGW）处于禁用状态，已跳过添加 ::/0 默认路由；请在 OCI 控制台启用 IGW 并检查路由表'
          : '所属 VCN 缺少互联网网关（IGW），已跳过添加 ::/0 默认路由；如需公网 IPv6 互通，请在 OCI 控制台创建 IGW 并配置 ::/0 路由',
      );
      return;
    }

    const rt = await getRouteTable(client, region, routeTableId);
    const cleanRules = sanitizeRouteRules(rt.routeRules ?? []);
    if (hasIpv6DefaultRoute(cleanRules)) {
      progress.completedSteps.push('路由表已存在 ::/0 路由规则（完整保留既有规则）');
      return;
    }

    if (!canSpendWithReserve(budget, 1, reserve)) {
      progress.warnings.push('Workers 子请求预算余量紧凑，已跳过写入路由表 ::/0，请在控制台补充 ::/0 -> IGW 路由');
      return;
    }

    const nextRules: OciRouteRule[] = [
      ...cleanRules,
      {
        destination: '::/0',
        destinationType: 'CIDR_BLOCK',
        networkEntityId: igw.id,
        description: 'CFOCI: IPv6 default route via Internet Gateway',
      },
    ];
    await updateRouteTable(client, region, rt.id, nextRules, rt.etag);
    progress.mutatedCloudState = true;
    progress.completedSteps.push(
      `已在路由表追加 ::/0 -> IGW 路由（完整保留 ${cleanRules.length} 条既有规则）`,
    );
  } catch (err) {
    progress.warnings.push(
      `自动更新路由表 ::/0 未完成（${formatNonFatalWarningReason(err)}），不影响 IPv6 地址分配；请确认路由表已配置 ::/0 -> IGW`,
    );
  }
}

async function ensureIpv6SecurityListBestEffort(
  client: OciClient,
  region: string,
  vcn: OciVcn,
  subnet: OciSubnet,
  opts: {
    budget?: SubrequestBudget;
    reserve: number;
    progress: Ipv6PartialProgress;
  },
): Promise<void> {
  const { budget, reserve, progress } = opts;
  const slIds = [
    ...new Set(
      (subnet.securityListIds ?? [])
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  if (slIds.length === 0 && vcn.defaultSecurityListId?.trim()) {
    slIds.push(vcn.defaultSecurityListId.trim());
  }
  if (slIds.length === 0) {
    progress.warnings.push('子网未绑定安全列表，已跳过 IPv6 出站 ::/0 检查（如使用 NSG 请确认已放行 ::/0 出站）');
    return;
  }

  try {
    let firstList: OciSecurityList | null = null;
    let alreadyAllowsIpv6Egress = false;
    const inspectCount = Math.min(slIds.length, MAX_SECURITY_LISTS_TO_INSPECT);

    for (let i = 0; i < inspectCount; i++) {
      if (!canSpendWithReserve(budget, 1, reserve)) {
        if (!firstList) {
          progress.warnings.push('Workers 子请求预算余量紧凑，已跳过安全列表 IPv6 出站检查');
          return;
        }
        break;
      }
      const sl = await getSecurityList(client, region, slIds[i]!);
      if (!firstList) firstList = sl;
      if (hasIpv6AllowAllEgress(sl)) {
        alreadyAllowsIpv6Egress = true;
        break;
      }
    }

    if (alreadyAllowsIpv6Egress) {
      progress.completedSteps.push('安全列表已放行 IPv6 出站 ::/0（保留全部既有出入站规则）');
      return;
    }

    if (!firstList) return;
    if (!canSpendWithReserve(budget, 1, reserve)) {
      progress.warnings.push(
        'Workers 子请求预算余量紧凑，未能自动追加安全列表 IPv6 出站 ::/0 规则，请在控制台手动添加出站 ::/0 (all)',
      );
      return;
    }

    const existingIngress = [...(firstList.ingressSecurityRules ?? [])];
    const existingEgress = [...(firstList.egressSecurityRules ?? [])];
    const nextEgress: OciEgressSecurityRule[] = [
      ...existingEgress,
      {
        protocol: 'all',
        destination: '::/0',
        destinationType: 'CIDR_BLOCK',
        isStateless: false,
        description: 'CFOCI: Allow all IPv6 egress',
      },
    ];

    await updateSecurityList(
      client,
      region,
      firstList.id,
      existingIngress,
      nextEgress,
      firstList.etag,
    );
    progress.mutatedCloudState = true;
    progress.completedSteps.push(
      `已在安全列表 ${firstList.displayName || firstList.id} 追加 IPv6 出站 ::/0 放行（完整保留 ${existingIngress.length} 条入站、${existingEgress.length} 条出站既有规则）`,
    );
  } catch (err) {
    progress.warnings.push(
      `安全列表自动放行 IPv6 出站 ::/0 未完成（${formatNonFatalWarningReason(err)}），不影响已分配的 IPv6 地址；请按需在控制台手动添加出站 ::/0 规则`,
    );
  }
}

export interface AssignInstanceIpv6Params {
  client: OciClient;
  region: string;
  instanceId: string;
  compartmentId: string;
  /** 显式指定的目标网卡 OCID（如 /instances/:id/vnics/:vnicId/ipv6） */
  vnicId?: string;
  /** 本地数据库缓存的主网卡 OCID（若失效将自动回源 listVnicAttachments 兜底） */
  cachedVnicId?: string;
  /** 可选显式指定子网 IPv6 /64 前缀 */
  ipv6SubnetCidr?: string;
  /** 可选显式指定目标 IPv6 地址 */
  ipAddress?: string;
  displayName?: string;
  budget?: SubrequestBudget;
  pollDelayMs?: number;
  /** 单步 OCI 请求超时（默认 8_000ms） */
  timeoutMs?: number;
  /** 可选整体取消信号（如 Cron 剩余 CRON_DEADLINE_MS 截止守卫） */
  signal?: AbortSignal;
}

export interface AssignInstanceIpv6Result {
  ipv6Id: string;
  address: string;
  vnicId: string;
  isPrimaryVnic: boolean;
  subnetId: string;
  vcnId: string;
  vcnIpv6Cidr: string;
  subnetIpv6Cidr: string;
  vcnWorkRequestId?: string;
  subnetWorkRequestId?: string;
  existingIpv6Addresses: string[];
  steps: string[];
  warnings: string[];
  osHint: string;
  subrequestsUsed: number;
}

/**
 * 面向次级入口（附加辅助网卡、建机选已有子网、抢机选已有子网）的统一前置开通助手：
 * 读取已有子网 OCID 并幂等调用 `ensureSubnetIpv6Ready`，共享预算、并发信号量与结构化报错。
 */
export async function ensureExistingSubnetIpv6Ready(
  rawClient: OciClient,
  region: string,
  subnetId: string,
  opts: Omit<EnsureSubnetIpv6ReadyOptions, 'vcn'> & { timeoutMs?: number } = {},
): Promise<EnsureSubnetIpv6ReadyResult> {
  const cleanSubnetId = subnetId.trim();
  const budget =
    opts.budget ??
    rawClient.subrequestBudget ??
    new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
  const signal = opts.signal;
  const client = rawClient.withOptions({
    subrequestBudget: budget,
    maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
    maxRetries: 0,
    timeoutMs: opts.timeoutMs ?? IPV6_STEP_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  const progress: Ipv6PartialProgress = opts.progress ?? {
    completedSteps: [],
    warnings: [],
    subnetId: cleanSubnetId,
    mutatedCloudState: false,
  };
  let subnet: OciSubnet;
  try {
    subnet = await getSubnet(client, region, cleanSubnetId);
  } catch (err) {
    throw toIpv6ProvisionError('load_subnet', err, progress);
  }
  return ensureSubnetIpv6Ready(client, region, subnet, {
    ...opts,
    budget,
    signal,
    progress,
  });
}

/**
 * 为实例网卡端到端开通并分配 IPv6 地址（兼容纯 IPv4 存量老机冷启动与已双栈实例幂等追加）：
 * 1. 解析目标/主 VNIC（ATTACHED 且优先 nicIndex=0 / isPrimary）；
 * 2. 读取子网与 VCN，自动按需开通 VCN /56、推导避重子网 /64（跨区间安全）、更新路由表 ::/0 与安全列表出站 ::/0；
 * 3. 严格按 OCI REST 契约调用 `POST /20160918/ipv6`（单前缀不强塞 `ipv6SubnetCidr`，多前缀精确优选 GUA，绝不混传 subnetId）；
 * 4. 全链路受 `SubrequestBudget(<=36)` 与并发 `<=2` 保护，失败返回结构化中文步骤错误与已推进进度。
 */
export async function assignInstanceIpv6(
  params: AssignInstanceIpv6Params,
): Promise<AssignInstanceIpv6Result> {
  const budget =
    params.budget ??
    params.client.subrequestBudget ??
    new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
  const startConsumed = budget.consumed;
  const stepTimeoutMs = params.timeoutMs ?? IPV6_STEP_TIMEOUT_MS;
  const signal = params.signal;
  const client = params.client.withOptions({
    subrequestBudget: budget,
    maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
    maxRetries: 0,
    timeoutMs: stepTimeoutMs,
    ...(signal ? { signal } : {}),
  });
  const pollDelayMs = params.pollDelayMs ?? getRuntimeIpv6PollDelayMs() ?? DEFAULT_POLL_DELAY_MS;

  const progress: Ipv6PartialProgress = {
    completedSteps: [],
    warnings: [],
    mutatedCloudState: false,
  };

  // 1. 解析并读取目标 VNIC
  const explicitVnicId = params.vnicId?.trim() || '';
  const cachedVnicId = !explicitVnicId ? params.cachedVnicId?.trim() || '' : '';
  let vnic: OciVnic | null = null;

  if (explicitVnicId) {
    try {
      vnic = await getVnic(client, params.region, explicitVnicId);
    } catch (err) {
      throw toIpv6ProvisionError('load_vnic', err, progress);
    }
  } else {
    if (cachedVnicId) {
      try {
        const candidate = await getVnic(client, params.region, cachedVnicId);
        if (candidate && candidate.lifecycleState !== 'TERMINATED') {
          vnic = candidate;
        }
      } catch (err) {
        // 缓存的 vnic_id 可能已失效（404），自动回源 listVnicAttachments 自愈；非 404 错误直接抛出
        if (!isOciApiError(err) || (err.status !== 404 && err.status !== 403)) {
          throw toIpv6ProvisionError('load_vnic', err, progress);
        }
      }
    }

    if (!vnic) {
      let atts: OciVnicAttachment[];
      try {
        atts = await listVnicAttachments(
          client,
          params.region,
          params.compartmentId,
          params.instanceId,
        );
      } catch (err) {
        throw toIpv6ProvisionError('resolve_vnic', err, progress);
      }

      const attached = atts.filter(
        (a) => a.lifecycleState === 'ATTACHED' && Boolean(a.vnicId?.trim()),
      );
      const primaryAtt = selectPrimaryVnicAttachment(attached);
      if (!primaryAtt?.vnicId) {
        throw new Ipv6ProvisionError({
          status: 422,
          code: 'vnic_not_found',
          step: 'resolve_vnic',
          detailMessage: `实例 ${params.instanceId} 当前没有处于 ATTACHED 状态的网卡`,
          hint: '请确认实例未被终止且已完成初始化后再尝试分配 IPv6',
          partialProgress: progress,
        });
      }

      try {
        vnic = await getVnic(client, params.region, primaryAtt.vnicId);
      } catch (err) {
        throw toIpv6ProvisionError('load_vnic', err, progress);
      }

      // 极端兜底：多网卡且接口未返回 nicIndex 时，若首个网卡并非 isPrimary，再扫描找主网卡
      const hasExplicitNicIndex = attached.some((a) => typeof a.nicIndex === 'number');
      if (!vnic.isPrimary && !hasExplicitNicIndex && attached.length > 1) {
        for (const other of attached) {
          if (other.vnicId === vnic.id || !canSpendWithReserve(budget, 1, 6)) continue;
          const candidate = await getVnic(client, params.region, other.vnicId).catch(() => null);
          if (candidate?.isPrimary) {
            vnic = candidate;
            break;
          }
        }
      }
    }
  }

  if (!vnic?.id || !vnic.subnetId) {
    throw new Ipv6ProvisionError({
      status: 422,
      code: 'vnic_invalid',
      step: 'load_vnic',
      detailMessage: '读取到的网卡缺少有效的 id 或 subnetId',
      hint: '请刷新实例详情核查网卡状态后重试',
      partialProgress: progress,
    });
  }
  progress.vnicId = vnic.id;
  progress.subnetId = vnic.subnetId;

  // 2. 加载子网
  let subnet: OciSubnet;
  try {
    subnet = await getSubnet(client, params.region, vnic.subnetId);
  } catch (err) {
    throw toIpv6ProvisionError('load_subnet', err, progress);
  }

  // 3. 幂等确保 VCN /56、子网 /64、路由表 ::/0、安全列表 IPv6 出站全部就绪（为最终 CreateIpv6 + 广播预留 4 次子请求预算）
  const ready = await ensureSubnetIpv6Ready(client, params.region, subnet, {
    fallbackCompartmentId: params.compartmentId,
    budget,
    reserveBudgetForCaller: 4,
    pollDelayMs,
    configureRouteAndSecurity: true,
    autoCreateIgw: false,
    signal,
    progress,
  });

  if (signal?.aborted) {
    throw toIpv6ProvisionError('create_ipv6', createAbortError(), progress, {
      isPrivateSubnet: ready.isPrivateSubnet,
    });
  }

  // 4. 调用 POST /20160918/ipv6 为 VNIC 分配 IPv6 地址（严守 oracle/oci-go-sdk CreateIpv6Details 契约）：
  // - 严格单数路径 /20160918/ipv6，绝不混传 subnetId；
  // - 单前缀子网默认不强塞 ipv6SubnetCidr（避免旧版/非弹性 CIDR 子网拒收报 400）；
  // - 多前缀子网或显式指定时精确传递优选 GUA ipv6SubnetCidr；遇 400 自动做双向兼容重试一次。
  const explicitSubnetCidr = params.ipv6SubnetCidr?.trim() || '';
  const targetSubnetCidr = explicitSubnetCidr || ready.selectedSubnetCidr;
  const isMultiPrefixSubnet = ready.subnetIpv6Cidrs.length > 1;
  let includeSubnetCidr = Boolean(explicitSubnetCidr || isMultiPrefixSubnet);
  let cidrFallbackUsed = false;
  let created: Awaited<ReturnType<typeof createIpv6>> | null = null;
  const maxCreateAttempts = 3;

  for (let attempt = 1; attempt <= maxCreateAttempts; attempt++) {
    try {
      created = await createIpv6(client, params.region, vnic.id, {
        ...(includeSubnetCidr && targetSubnetCidr ? { ipv6SubnetCidr: targetSubnetCidr } : {}),
        ...(params.ipAddress?.trim() ? { ipAddress: params.ipAddress.trim() } : {}),
        ...(params.displayName?.trim() ? { displayName: params.displayName.trim() } : {}),
        noConflictRetry: true,
      });
      progress.mutatedCloudState = true;
      break;
    } catch (err) {
      // 单/多前缀参数双向兼容回退：
      // (a) 单前缀默认省略 ipv6SubnetCidr 若遇 OCI 400 要求显式指定，则自动补传重试一次；
      // (b) 单前缀显式传了 ipv6SubnetCidr 若遇 OCI 400 拒收，则自动去掉参数重试一次。
      if (
        !cidrFallbackUsed &&
        isOciApiError(err) &&
        err.status === 400 &&
        attempt < maxCreateAttempts &&
        !signal?.aborted &&
        budget.canSpend(1)
      ) {
        if (!includeSubnetCidr && targetSubnetCidr) {
          cidrFallbackUsed = true;
          includeSubnetCidr = true;
          progress.warnings.push('OCI 要求显式指定 ipv6SubnetCidr，已自动附带子网 /64 前缀重试');
          continue;
        }
        if (includeSubnetCidr && !isMultiPrefixSubnet) {
          cidrFallbackUsed = true;
          includeSubnetCidr = false;
          progress.warnings.push('单前缀子网拒绝显式 ipv6SubnetCidr，已自动省略该字段兼容重试');
          continue;
        }
      }
      // 子网刚添加 /64 后 OCI 偶尔短瞬返回 409 Conflict / IncorrectState，做有界短退避重试
      if (
        isOciApiError(err) &&
        err.status === 409 &&
        attempt < maxCreateAttempts &&
        !signal?.aborted &&
        budget.canSpend(1)
      ) {
        await sleep(resolvePollDelayMs(pollDelayMs, SUBNET_POLL_DELAY_MULTIPLIERS, attempt), signal);
        if (signal?.aborted) {
          throw toIpv6ProvisionError('create_ipv6', createAbortError(), progress, {
            isPrivateSubnet: ready.isPrivateSubnet,
          });
        }
        continue;
      }
      throw toIpv6ProvisionError('create_ipv6', err, progress, {
        isPrivateSubnet: ready.isPrivateSubnet,
      });
    }
  }

  if (!created?.ipAddress) {
    throw new Ipv6ProvisionError({
      status: 502,
      code: 'ipv6_empty_response',
      step: 'create_ipv6',
      detailMessage: 'OCI CreateIpv6 未返回有效的 IPv6 地址',
      hint: '请刷新实例详情核查网卡 IPv6 列表是否已生成地址',
      partialProgress: progress,
    });
  }

  const osHint = `云端已分配 IPv6 地址 ${created.ipAddress}；如小鸡系统内尚未自动生效，需在实例内执行 DHCPv6 / dhclient -6 或重启网卡`;
  progress.completedSteps.push(`已为网卡 ${vnic.id} 分配 IPv6 地址 ${created.ipAddress}`);
  progress.completedSteps.push(osHint);

  return {
    ipv6Id: created.id,
    address: created.ipAddress,
    vnicId: vnic.id,
    isPrimaryVnic: Boolean(vnic.isPrimary),
    subnetId: ready.subnet.id,
    vcnId: ready.vcn.id,
    vcnIpv6Cidr: ready.vcnIpv6Cidrs[0] ?? '',
    subnetIpv6Cidr: targetSubnetCidr,
    ...(progress.vcnWorkRequestId ? { vcnWorkRequestId: progress.vcnWorkRequestId } : {}),
    ...(progress.subnetWorkRequestId ? { subnetWorkRequestId: progress.subnetWorkRequestId } : {}),
    existingIpv6Addresses: [...(vnic.ipv6Addresses ?? [])],
    steps: progress.completedSteps,
    warnings: progress.warnings,
    osHint,
    subrequestsUsed: budget.consumed - startConsumed,
  };
}

export interface EnsurePublicSubnetResult {
  vcnId: string;
  vcnName: string;
  subnetId: string;
  subnetName: string;
  created: boolean;
  steps: string[];
  warnings?: string[];
  vcnIpv6Cidr?: string;
  subnetIpv6Cidr?: string;
  vcnWorkRequestId?: string;
  subnetWorkRequestId?: string;
}

export interface EnsurePublicSubnetOptions {
  budget?: SubrequestBudget;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 幂等准备区域公网 VCN / IGW / 默认出网路由 / 公网子网（按需开通双栈 IPv6）。
 * 供面板 `/api/network/ensure`、抢机 `autoCreateNetwork: true` 与立即创建共享单源复用。
 */
export async function ensurePublicSubnet(
  rawClient: OciClient,
  region: string,
  compartmentId: string,
  enableIpv6 = false,
  opts: EnsurePublicSubnetOptions = {},
): Promise<EnsurePublicSubnetResult> {
  const budget =
    opts.budget ??
    rawClient.subrequestBudget ??
    new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
  const signal = opts.signal;
  const client = rawClient.withOptions({
    subrequestBudget: budget,
    maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
    maxRetries: 0,
    timeoutMs: opts.timeoutMs ?? IPV6_STEP_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });

  const steps: string[] = [];
  const warnings: string[] = [];
  const vcns = await listVcns(client, region, compartmentId);
  let vcn = vcns.find((v) => v.lifecycleState === 'AVAILABLE');
  let created = false;
  if (!vcn) {
    vcn = await createVcn(client, region, {
      compartmentId,
      cidrBlock: '10.0.0.0/16',
      displayName: 'cfoci-vcn',
      isIpv6Enabled: enableIpv6,
    });
    created = true;
    steps.push(`已创建 VCN ${vcn.displayName}`);
  }

  const vcnCompartmentId = vcn.compartmentId || compartmentId;
  const pollDelayMs = getRuntimeIpv6PollDelayMs() ?? DEFAULT_POLL_DELAY_MS;

  // 若开启 IPv6 且 VCN 尚无 IPv6 前缀，先开通并有界退避轮询直至拿到 /56（轮询前严格校验预算与截止信号）
  let vcnIpv6Cidrs = (vcn.ipv6CidrBlocks ?? []).map((s) => s.trim()).filter(Boolean);
  let vcnWorkRequestId: string | undefined;
  let subnetWorkRequestId: string | undefined;
  if (enableIpv6 && vcnIpv6Cidrs.length === 0) {
    try {
      const receipt = await addVcnIpv6Cidr(client, region, vcn.id, { noConflictRetry: true });
      if (receipt.opcWorkRequestId) {
        vcnWorkRequestId = receipt.opcWorkRequestId;
      }
    } catch (err) {
      if (!isOciApiError(err) || err.status !== 409) {
        throw toIpv6ProvisionError('enable_vcn_ipv6', err, {
          completedSteps: steps,
          warnings,
          vcnId: vcn.id,
          vcnWorkRequestId,
          mutatedCloudState: created,
        });
      }
    }
    let pollsRun = 0;
    for (let attempt = 1; attempt <= DEFAULT_VCN_POLL_ATTEMPTS; attempt++) {
      if (signal?.aborted || !budget.canSpend(1)) break;
      await sleep(resolvePollDelayMs(pollDelayMs, VCN_POLL_DELAY_MULTIPLIERS, attempt), signal);
      if (signal?.aborted || !budget.canSpend(1)) break;
      pollsRun++;
      try {
        vcn = await getVcn(client, region, vcn.id);
      } catch (err) {
        throw toIpv6ProvisionError('poll_vcn_ipv6', err, {
          completedSteps: steps,
          warnings,
          vcnId: vcn.id,
          vcnWorkRequestId,
          mutatedCloudState: true,
        });
      }
      vcnIpv6Cidrs = (vcn.ipv6CidrBlocks ?? []).map((s) => s.trim()).filter(Boolean);
      if (vcnIpv6Cidrs.length > 0) break;
    }
    if (vcnIpv6Cidrs.length === 0) {
      if (signal?.aborted) {
        throw toIpv6ProvisionError('poll_vcn_ipv6', createAbortError(), {
          completedSteps: steps,
          warnings,
          vcnId: vcn.id,
          vcnWorkRequestId,
          mutatedCloudState: true,
        });
      }
      const wrTag = vcnWorkRequestId ? `（opc-work-request-id: ${vcnWorkRequestId}）` : '';
      throw new Ipv6ProvisionError({
        status: 409,
        code: 'ipv6_vcn_cidr_pending',
        step: 'poll_vcn_ipv6',
        detailMessage: `已为 VCN (${vcn.id}) 提交 IPv6 /56 分配请求${wrTag}，轮询 ${pollsRun}/${DEFAULT_VCN_POLL_ATTEMPTS} 次后尚未传播就绪`,
        hint: buildHintForStep('poll_vcn_ipv6'),
        partialProgress: {
          completedSteps: steps,
          warnings,
          vcnId: vcn.id,
          vcnWorkRequestId,
          mutatedCloudState: true,
        },
      });
    }
    const wrSuffix = vcnWorkRequestId ? `（WorkRequest ${vcnWorkRequestId}）` : '';
    steps.push(`已为 VCN 分配 IPv6 前缀 ${vcnIpv6Cidrs[0]}${wrSuffix}`);
  }

  const igws = await listInternetGateways(client, region, vcnCompartmentId, vcn.id);
  let igw = igws.find((g) => g.lifecycleState === 'AVAILABLE' && g.isEnabled !== false) ?? igws[0];
  if (!igw) {
    igw = await createInternetGateway(client, region, vcnCompartmentId, vcn.id, 'cfoci-igw');
    steps.push('已创建互联网网关');
  }

  let defaultRouteTableIpv6Ready = false;
  if (vcn.defaultRouteTableId) {
    const rt = await getRouteTable(client, region, vcn.defaultRouteTableId);
    const cleanRules = sanitizeRouteRules(rt.routeRules ?? []);
    const nextRules = [...cleanRules];
    let routeChanged = false;
    if (!cleanRules.some((r) => r.destination === '0.0.0.0/0')) {
      nextRules.push({
        destination: '0.0.0.0/0',
        destinationType: 'CIDR_BLOCK',
        networkEntityId: igw.id,
      });
      routeChanged = true;
      steps.push('已添加默认出网路由 0.0.0.0/0');
    }
    if (enableIpv6 && !hasIpv6DefaultRoute(nextRules)) {
      nextRules.push({
        destination: '::/0',
        destinationType: 'CIDR_BLOCK',
        networkEntityId: igw.id,
        description: 'CFOCI: IPv6 default route via Internet Gateway',
      });
      routeChanged = true;
      steps.push('已添加 IPv6 默认出网路由 ::/0');
    }
    if (routeChanged) {
      await updateRouteTable(client, region, rt.id, nextRules, rt.etag);
    }
    defaultRouteTableIpv6Ready = enableIpv6 && hasIpv6DefaultRoute(nextRules);
  }

  const subnets = await listSubnets(client, region, vcnCompartmentId, vcn.id);
  let subnet = subnets.find((s) => !isPrivateOciSubnet(s));
  let subnetIpv6Cidr: string | undefined;

  if (!subnet) {
    let derivedIpv6: string | undefined;
    if (enableIpv6 && vcnIpv6Cidrs.length > 0) {
      const usedCidrs = subnets.flatMap((s) => extractSubnetIpv6Cidrs(s));
      derivedIpv6 = deriveAvailableSubnetIpv6Cidr(vcnIpv6Cidrs, usedCidrs) ?? undefined;
    }
    subnet = await createSubnet(client, region, {
      compartmentId: vcnCompartmentId,
      vcnId: vcn.id,
      cidrBlock: '10.0.0.0/24',
      ...(derivedIpv6 ? { ipv6CidrBlock: derivedIpv6 } : {}),
      displayName: 'cfoci-public-subnet',
      prohibitPublicIpOnVnic: false,
    });
    created = true;
    steps.push(`已创建公网子网 ${subnet.displayName}`);
    subnetIpv6Cidr = extractSubnetIpv6Cidrs(subnet)[0] ?? derivedIpv6;

    if (enableIpv6) {
      // 新建公网子网直接复用上面已核实并写好的 VCN 默认路由表与 IGW，跳过重复 IGW/RT 探测
      const ready = await ensureSubnetIpv6Ready(client, region, subnet, {
        vcn,
        fallbackCompartmentId: compartmentId,
        budget,
        pollDelayMs,
        configureRouteTable: !defaultRouteTableIpv6Ready,
        configureSecurityList: true,
        autoCreateIgw: true,
        signal,
      });
      subnet = ready.subnet;
      subnetIpv6Cidr = ready.selectedSubnetCidr || subnetIpv6Cidr;
      subnetWorkRequestId = ready.progress.subnetWorkRequestId ?? subnetWorkRequestId;
      vcnWorkRequestId = vcnWorkRequestId ?? ready.progress.vcnWorkRequestId;
      steps.push(...ready.progress.completedSteps);
      warnings.push(...ready.progress.warnings);
    }
  } else if (enableIpv6) {
    const usesDefaultRt =
      !subnet.routeTableId?.trim() || subnet.routeTableId.trim() === vcn.defaultRouteTableId?.trim();
    const ready = await ensureSubnetIpv6Ready(client, region, subnet, {
      vcn,
      fallbackCompartmentId: compartmentId,
      budget,
      pollDelayMs,
      configureRouteTable: !(defaultRouteTableIpv6Ready && usesDefaultRt),
      configureSecurityList: true,
      autoCreateIgw: true,
      signal,
    });
    subnet = ready.subnet;
    subnetIpv6Cidr = ready.selectedSubnetCidr || undefined;
    subnetWorkRequestId = ready.progress.subnetWorkRequestId ?? subnetWorkRequestId;
    vcnWorkRequestId = vcnWorkRequestId ?? ready.progress.vcnWorkRequestId;
    steps.push(...ready.progress.completedSteps);
    warnings.push(...ready.progress.warnings);
  }

  return {
    vcnId: vcn.id,
    vcnName: vcn.displayName,
    subnetId: subnet.id,
    subnetName: subnet.displayName,
    created,
    steps,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(vcnIpv6Cidrs[0] ? { vcnIpv6Cidr: vcnIpv6Cidrs[0] } : {}),
    ...(subnetIpv6Cidr ? { subnetIpv6Cidr } : {}),
    ...(vcnWorkRequestId ? { vcnWorkRequestId } : {}),
    ...(subnetWorkRequestId ? { subnetWorkRequestId } : {}),
  };
}
