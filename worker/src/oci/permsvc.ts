import { SubrequestBudget, type OciClient } from './client';
import { isOciApiError, OciSubrequestBudgetError } from './errors';
import {
  listAuditEvents,
  listAvailabilityDomains,
  listCompartments,
  listDomainsLimit,
  listGroups,
  listPolicies,
  listUserGroupMemberships,
} from './identity';
import { createCapacityReport, listInstances } from './compute';
import { listVcnsLimit } from './vnet';
import { listVolumesLimit } from './blockstorage';
import { listNetworkLoadBalancersLimit } from './nlb';
import { LIMIT_ARM_CORES, LIMIT_SERVICE_COMPUTE, listLimitValuesLimit } from './limits';
import { NAMESPACE_VCN, summarizeMetrics } from './monitoring';
import { alignDayUtc, summarizeUsage } from './usage';

/* ---------- Types ---------- */

export type PermissionStatus = 'allowed' | 'denied' | 'unknown';
export type PermissionCategory = 'compute' | 'network' | 'storage' | 'account';
export type PolicyVerbName = 'inspect' | 'read' | 'use' | 'manage';

enum Verb {
  Inspect = 1,
  Read = 2,
  Use = 3,
  Manage = 4,
}

const VERB_NAMES: Record<Verb, PolicyVerbName> = {
  [Verb.Inspect]: 'inspect',
  [Verb.Read]: 'read',
  [Verb.Use]: 'use',
  [Verb.Manage]: 'manage',
};

function parseVerb(word: string): Verb | null {
  switch (word.toLowerCase()) {
    case 'inspect':
      return Verb.Inspect;
    case 'read':
      return Verb.Read;
    case 'use':
      return Verb.Use;
    case 'manage':
      return Verb.Manage;
    default:
      return null;
  }
}

export interface PermissionNeedSpec {
  readonly perm: string;
  readonly type: string;
  readonly verb: Verb;
  readonly tenancyOnly?: boolean;
}

export type ProbeName =
  | 'instances'
  | 'vcns'
  | 'volumes'
  | 'capacity'
  | 'limits'
  | 'usage'
  | 'audit'
  | 'nlb'
  | 'monitoring'
  | 'identity_domains';

export interface CapabilityDefinition {
  readonly key: string;
  readonly category: PermissionCategory;
  readonly label: string;
  readonly description: string;
  readonly needs: readonly PermissionNeedSpec[];
  readonly probe?: ProbeName;
}

export interface PermissionNeedResult {
  perm: string;
  type: string;
  verb: PolicyVerbName;
  status: PermissionStatus;
  source?: 'probe' | 'policy';
  via?: string;
  reason?: string;
}

export interface PermissionItem {
  key: string;
  category: PermissionCategory;
  label: string;
  description: string;
  status: PermissionStatus;
  reason?: string;
  fix?: string[];
  needs: PermissionNeedResult[];
}

export interface PermissionSummary {
  allowed: number;
  denied: number;
  unknown: number;
  total: number;
  checkedAt: string;
}

export interface PermissionReport {
  checkedAt: string;
  policy: 'ok' | 'partial' | 'unavailable';
  policyNote: string[];
  groups: string[];
  subrequestBudget: number;
  subrequestsUsed: number;
  summary: PermissionSummary;
  items: PermissionItem[];
  missingPolicyStatements: string[];
  missingPolicyText: string;
}

export interface CheckPermissionsOptions {
  compartmentOcid?: string;
  region?: string;
  /** 单次权限体检最大子请求预算（默认 30，硬上限 45，绝不触碰 Workers Free 50 子请求红线） */
  subrequestBudget?: number;
  /** 每批并行探测并发数（默认 4） */
  probeBatchSize?: number;
  /** 即使策略已判定为 allowed，是否仍强制运行所有只读探测（默认 false，按需探测节省预算） */
  forceProbes?: boolean;
}

/* ---------- Official OCI Permission Catalog (23 Capabilities) ---------- */

function need(perm: string, type: string, verb: Verb, tenancyOnly = false): PermissionNeedSpec {
  return { perm, type, verb, tenancyOnly };
}

const pInstanceInspect = need('INSTANCE_INSPECT', 'instances', Verb.Inspect);
const pInstanceRead = need('INSTANCE_READ', 'instances', Verb.Read);
const pInstancePower = need('INSTANCE_POWER_ACTIONS', 'instances', Verb.Use);
const pInstanceUpdate = need('INSTANCE_UPDATE', 'instances', Verb.Use);
const pInstanceCreate = need('INSTANCE_CREATE', 'instances', Verb.Manage);
const pInstanceDelete = need('INSTANCE_DELETE', 'instances', Verb.Manage);
const pInstanceAttachVN = need('INSTANCE_ATTACH_SECONDARY_VNIC', 'instances', Verb.Manage);
const pInstanceDetachVN = need('INSTANCE_DETACH_SECONDARY_VNIC', 'instances', Verb.Manage);
const pInstanceAttachVol = need('INSTANCE_ATTACH_VOLUME', 'instances', Verb.Use);
const pInstanceDetachVol = need('INSTANCE_DETACH_VOLUME', 'instances', Verb.Use);
const pImageInspect = need('INSTANCE_IMAGE_INSPECT', 'instance-images', Verb.Inspect);
const pImageRead = need('INSTANCE_IMAGE_READ', 'instance-images', Verb.Read);
const pConsoleCreate = need('INSTANCE_CONSOLE_CONNECTION_CREATE', 'instance-console-connection', Verb.Manage);
const pConsoleDelete = need('INSTANCE_CONSOLE_CONNECTION_DELETE', 'instance-console-connection', Verb.Manage);

const pVnicAttachmentRead = need('VNIC_ATTACHMENT_READ', 'vnic-attachments', Verb.Inspect);
const pVnicRead = need('VNIC_READ', 'vnics', Verb.Inspect);
const pVnicCreate = need('VNIC_CREATE', 'vnics', Verb.Use);
const pVnicDelete = need('VNIC_DELETE', 'vnics', Verb.Use);
const pVnicAttach = need('VNIC_ATTACH', 'vnics', Verb.Use);
const pVnicDetach = need('VNIC_DETACH', 'vnics', Verb.Use);
const pSubnetRead = need('SUBNET_READ', 'subnets', Verb.Inspect);
const pSubnetAttach = need('SUBNET_ATTACH', 'subnets', Verb.Use);
const pSubnetDetach = need('SUBNET_DETACH', 'subnets', Verb.Use);
const pVcnRead = need('VCN_READ', 'vcns', Verb.Inspect);
const pIGWRead = need('INTERNET_GATEWAY_READ', 'internet-gateways', Verb.Inspect);
const pRouteTableRead = need('ROUTE_TABLE_READ', 'route-tables', Verb.Inspect);
const pSecListRead = need('SECURITY_LIST_READ', 'security-lists', Verb.Inspect);
const pSecListUpdate = need('SECURITY_LIST_UPDATE', 'security-lists', Verb.Manage);
const pPrivateIPRead = need('PRIVATE_IP_READ', 'private-ips', Verb.Inspect);
const pPrivateIPAssignPub = need('PRIVATE_IP_ASSIGN_PUBLIC_IP', 'private-ips', Verb.Use);
const pPrivateIPUnassign = need('PRIVATE_IP_UNASSIGN_PUBLIC_IP', 'private-ips', Verb.Use);
const pIpv6Read = need('IPV6_READ', 'ipv6s', Verb.Read);
const pIpv6Create = need('IPV6_CREATE', 'ipv6s', Verb.Manage);
const pIpv6Delete = need('IPV6_DELETE', 'ipv6s', Verb.Manage);

const pVolumeInspect = need('VOLUME_INSPECT', 'volumes', Verb.Inspect);
const pVolumeUpdate = need('VOLUME_UPDATE', 'volumes', Verb.Use);
const pVolumeWrite = need('VOLUME_WRITE', 'volumes', Verb.Use);
const pVolumeDelete = need('VOLUME_DELETE', 'volumes', Verb.Manage);
const pVolAttachCreate = need('VOLUME_ATTACHMENT_CREATE', 'volume-attachments', Verb.Manage);
const pVolAttachDelete = need('VOLUME_ATTACHMENT_DELETE', 'volume-attachments', Verb.Manage);

const pCapacityReport = need('COMPUTE_CAPACITY_REPORT_CREATE', 'compute-capacity-reports', Verb.Manage, true);
const pLimitsInspect = need('inspect limits', 'limits', Verb.Inspect, true);
const pAvailRead = need('read resource-availability', 'resource-availability', Verb.Read);
const pMetricRead = need('METRIC_READ', 'metrics', Verb.Read);
const pUsageReportRead = need('read usage-report', 'usage-report', Verb.Read, true);
const pAuditEventsRead = need('AUDIT_EVENT_READ', 'audit-events', Verb.Read);

const pNLBInspect = need('NETWORK_LOAD_BALANCER_INSPECT', 'network-load-balancers', Verb.Inspect);
const pNLBCreate = need('NETWORK_LOAD_BALANCER_CREATE', 'network-load-balancers', Verb.Manage);
const pNLBDelete = need('NETWORK_LOAD_BALANCER_DELETE', 'network-load-balancers', Verb.Manage);

const pDomainInspect = need('DOMAIN_INSPECT', 'domains', Verb.Inspect, true);
const pDomainRead = need('DOMAIN_READ', 'domains', Verb.Read, true);
const pDomainUpdate = need('DOMAIN_UPDATE', 'domains', Verb.Use, true);

const RESOURCE_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  'instance-family': [
    'app-catalog-listing',
    'console-histories',
    'instances',
    'instance-console-connection',
    'instance-images',
    'volume-attachments',
  ],
  'virtual-network-family': [
    'byoiprange',
    'capture-filters',
    'cpes',
    'cross-connect-groups',
    'cross-connects',
    'dhcp-options',
    'drg-attachments',
    'drg-object',
    'drg-route-distributions',
    'drg-route-tables',
    'internet-gateways',
    'ipsec-connections',
    'ipv6s',
    'ipam',
    'local-peering-gateways',
    'nat-gateways',
    'network-security-groups',
    'private-ips',
    'publicippool',
    'public-ips',
    'remote-peering-connections',
    'route-tables',
    'security-lists',
    'service-gateways',
    'subnets',
    'vcns',
    'virtual-circuits',
    'vlans',
    'vnic-attachments',
    'vnics',
    'vtaps',
  ],
  'volume-family': [
    'volumes',
    'volume-attachments',
    'volume-backups',
    'boot-volume-backups',
    'backup-policies',
    'backup-policy-assignments',
    'volume-groups',
    'volume-group-backups',
  ],
};

const SUGGEST_FAMILY: Record<string, string> = {
  instances: 'instance-family',
  'instance-images': 'instance-family',
  'instance-console-connection': 'instance-family',
  volumes: 'volume-family',
  'volume-attachments': 'volume-family',
};
for (const member of RESOURCE_FAMILIES['virtual-network-family']!) {
  SUGGEST_FAMILY[member] = 'virtual-network-family';
}

function resourceCovers(written: string, targetType: string): boolean {
  if (written === targetType || written === 'all-resources') {
    return true;
  }
  const members = RESOURCE_FAMILIES[written];
  return members ? members.includes(targetType) : false;
}

export const PERMISSION_CATALOG: readonly CapabilityDefinition[] = [
  // Compute (7)
  {
    key: 'instance.view',
    category: 'compute',
    label: '查看实例列表与详情',
    description: '用于查看跨账号实例列表、详情与网卡信息。',
    probe: 'instances',
    needs: [pInstanceRead, pInstanceInspect, pVnicAttachmentRead, pVnicRead],
  },
  {
    key: 'instance.power',
    category: 'compute',
    label: '启动、停止、重启实例',
    description: '用于执行实例开机、关机、重启等电源操作。',
    needs: [pInstancePower],
  },
  {
    key: 'instance.update',
    category: 'compute',
    label: '修改实例配置',
    description: '用于修改实例名称、规格（OCPU/内存）与配置。',
    needs: [pInstanceUpdate],
  },
  {
    key: 'instance.launch',
    category: 'compute',
    label: '创建实例',
    description: '用于创建新实例及执行定时抢机队列。',
    needs: [
      pInstanceCreate,
      pImageRead,
      pImageInspect,
      pVnicCreate,
      pVnicAttach,
      pSubnetAttach,
      pInstanceInspect,
    ],
  },
  {
    key: 'instance.terminate',
    category: 'compute',
    label: '终止实例',
    description: '用于永久终止并销毁实例资源。',
    needs: [pInstanceDelete, pVnicDelete, pSubnetDetach],
  },
  {
    key: 'instance.console',
    category: 'compute',
    label: '创建与删除控制台连接',
    description: '用于创建/删除串行控制台连接与救砖隧道。',
    needs: [pConsoleCreate, pConsoleDelete, pInstanceRead],
  },
  {
    key: 'capacity.report',
    category: 'compute',
    label: '容量查询、容量监控与守候预检',
    description: '用于在租户级查询各可用域算力库存（只读，不占配额）。',
    probe: 'capacity',
    needs: [pCapacityReport],
  },

  // Network (6)
  {
    key: 'network.view',
    category: 'network',
    label: '查看 VCN、子网与安全列表',
    description: '用于查看 VCN、子网、安全列表、路由表与网关。',
    probe: 'vcns',
    needs: [pVcnRead, pSubnetRead, pSecListRead, pIGWRead, pRouteTableRead],
  },
  {
    key: 'network.rules',
    category: 'network',
    label: '修改安全规则',
    description: '用于修改 VCN 安全列表的入站/出站放行规则。',
    needs: [pSecListUpdate],
  },
  {
    key: 'network.publicip',
    category: 'network',
    label: '更换临时公网 IP',
    description: '用于为实例更换临时公网 IP 或管理预留公网 IP。',
    needs: [pPrivateIPRead, pPrivateIPAssignPub, pPrivateIPUnassign],
  },
  {
    key: 'network.ipv6',
    category: 'network',
    label: '添加与删除 IPv6 地址',
    description:
      '用于为实例网卡分配或移除 IPv6 地址；若存量纯 IPv4 VCN/子网首次自动开通 IPv6，另需 manage vcns 与 manage subnets 权限。',
    needs: [pIpv6Read, pIpv6Create, pIpv6Delete, pSubnetAttach, pSubnetDetach],
  },
  {
    key: 'network.vnic',
    category: 'network',
    label: '附加与分离辅助网卡',
    description: '用于为实例附加或分离辅助网卡（多 IP 场景）。',
    needs: [
      pInstanceAttachVN,
      pInstanceDetachVN,
      pVnicCreate,
      pVnicDelete,
      pVnicAttach,
      pVnicDetach,
      pSubnetAttach,
      pSubnetDetach,
    ],
  },
  {
    key: 'nlb',
    category: 'network',
    label: '网络负载均衡器 NLB（免费 AMD 500Mbps 解锁）',
    description: '用于创建与管理免费 OCI Network Load Balancer，实现 AMD 实例 500Mbps 带宽解锁。',
    probe: 'nlb',
    needs: [pNLBInspect, pNLBCreate, pNLBDelete],
  },

  // Storage (4)
  {
    key: 'storage.view',
    category: 'storage',
    label: '查看引导卷与块存储卷',
    description: '用于查看引导卷、块存储卷与孤儿卷列表。',
    probe: 'volumes',
    needs: [pVolumeInspect],
  },
  {
    key: 'storage.update',
    category: 'storage',
    label: '引导卷扩容与 VPU 调整',
    description: '用于扩容引导卷/块存储卷及调整性能等级（VPU）。',
    needs: [pVolumeUpdate],
  },
  {
    key: 'storage.attach',
    category: 'storage',
    label: '挂载与卸载块存储卷',
    description: '用于挂载/卸载块存储卷及执行救砖挂盘流程。',
    needs: [pVolAttachCreate, pVolAttachDelete, pVolumeWrite, pInstanceAttachVol, pInstanceDetachVol],
  },
  {
    key: 'storage.delete',
    category: 'storage',
    label: '删除引导卷与块存储卷',
    description: '用于删除引导卷或清理孤儿块存储卷。',
    needs: [pVolumeDelete],
  },

  // Account (6)
  {
    key: 'account.quota',
    category: 'account',
    label: '查看配额与用量',
    description: '用于查询各区域服务限额（ARM/AMD 核数等）与可用余额。',
    probe: 'limits',
    needs: [pLimitsInspect, pAvailRead],
  },
  {
    key: 'account.metrics',
    category: 'account',
    label: '查看监控指标',
    description: '用于查看实例 CPU/内存/磁盘与网络监控曲线。',
    probe: 'monitoring',
    needs: [pMetricRead],
  },
  {
    key: 'monitoring',
    category: 'account',
    label: '监控指标与分钟级 VCN 流量查询（Monitoring）',
    description: '用于调用 OCI Monitoring（SummarizeMetricsData）拉取分钟级 VCN 流量与实例指标。',
    probe: 'monitoring',
    needs: [pMetricRead],
  },
  {
    key: 'account.billing',
    category: 'account',
    label: '查看账单与出站流量',
    description: '用于读取租户级 Usage API 账单费用与免费出站流量统计。',
    probe: 'usage',
    needs: [pUsageReportRead],
  },
  {
    key: 'account.audit',
    category: 'account',
    label: '查看 OCI 云端审计日志',
    description: '用于读取 OCI 云端审计事件流，排查账号异常操作。',
    probe: 'audit',
    needs: [pAuditEventsRead],
  },
  {
    key: 'identity_domains',
    category: 'account',
    label: '身份域与密码策略管理（Identity Domains）',
    description: '用于读取与管理 OCI Identity Domains 身份域用户及密码永不过期策略。',
    probe: 'identity_domains',
    needs: [pDomainInspect, pDomainRead, pDomainUpdate],
  },
];

const PROBE_PROVES: Record<ProbeName, PermissionNeedSpec> = {
  instances: pInstanceRead,
  vcns: pVcnRead,
  volumes: pVolumeInspect,
  capacity: pCapacityReport,
  limits: pLimitsInspect,
  usage: pUsageReportRead,
  audit: pAuditEventsRead,
  nlb: pNLBInspect,
  monitoring: pMetricRead,
  identity_domains: pDomainInspect,
};

const PROBE_API_NAMES: Record<ProbeName, string> = {
  instances: 'ListInstances',
  vcns: 'ListVcns',
  volumes: 'ListVolumes',
  capacity: 'CreateComputeCapacityReport',
  limits: 'ListLimitValues',
  usage: 'RequestSummarizedUsages',
  audit: 'ListEvents',
  nlb: 'ListNetworkLoadBalancers',
  monitoring: 'SummarizeMetricsData',
  identity_domains: 'ListDomains',
};

const PROBE_SUBREQUEST_COST: Record<ProbeName, number> = {
  instances: 1,
  vcns: 1,
  volumes: 1,
  capacity: 2, // ListAvailabilityDomains + CreateComputeCapacityReport
  limits: 1,
  usage: 1,
  audit: 1,
  nlb: 1,
  monitoring: 1,
  identity_domains: 1,
};

const ALL_PROBES: readonly ProbeName[] = [
  'instances',
  'vcns',
  'volumes',
  'nlb',
  'monitoring',
  'limits',
  'usage',
  'audit',
  'identity_domains',
  'capacity',
];

/* ---------- Official OCI Policy Parser & Semantic Evaluator ---------- */

interface GroupRef {
  id?: string;
  domain?: string;
  name?: string;
}

interface ParsedStatement {
  raw: string;
  deny: boolean;
  subject: 'groups' | 'any-user' | 'other';
  groups: GroupRef[];
  verb?: Verb;
  resourceType?: string;
  perms: string[];
  location: 'tenancy' | 'compartment-id' | 'compartment-name';
  locationRef: string;
  conditional: boolean;
}

function findKeyword(s: string, kw: string): number {
  let quote = '';
  let depth = 0;
  const n = kw.length;
  const lowerS = s.toLowerCase();
  const lowerKw = kw.toLowerCase();

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth++;
      continue;
    }
    if (ch === '}') {
      if (depth > 0) depth--;
      continue;
    }
    if (depth > 0 || i + n > s.length) continue;
    if (lowerS.slice(i, i + n) !== lowerKw) continue;
    const beforeOk = i === 0 || s[i - 1] === ' ';
    const afterOk = i + n === s.length || s[i + n] === ' ';
    if (beforeOk && afterOk) {
      return i;
    }
  }
  return -1;
}

function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let quote = '';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ',') {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(s.slice(start).trim());
  return parts;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && (t[0] === "'" || t[0] === '"') && t[t.length - 1] === t[0]) {
    return t.slice(1, -1);
  }
  return t;
}

function parseGroupName(raw: string): GroupRef | null {
  const s = raw.trim();
  if (!s) return null;
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '/') {
      return { domain: unquote(s.slice(0, i)), name: unquote(s.slice(i + 1)) };
    }
  }
  return { name: unquote(s) };
}

export function parsePolicyStatement(
  raw: string,
): { statement?: ParsedStatement; relevant: boolean; ok: boolean } {
  let s = raw.trim().replace(/\s+/g, ' ');
  const lower = s.toLowerCase();
  let deny = false;
  if (lower.startsWith('allow ')) {
    s = s.slice('allow '.length);
  } else if (lower.startsWith('deny ')) {
    deny = true;
    s = s.slice('deny '.length);
  } else {
    return { relevant: false, ok: false };
  }

  let conditional = false;
  const whereIdx = findKeyword(s, 'where');
  if (whereIdx >= 0) {
    conditional = true;
    s = s.slice(0, whereIdx).trim();
  }

  const toIdx = findKeyword(s, 'to');
  if (toIdx < 0) return { relevant: true, ok: false };
  const subjectStr = s.slice(0, toIdx).trim();
  const rest = s.slice(toIdx + 2).trim();
  const inIdx = findKeyword(rest, 'in');
  if (inIdx < 0) return { relevant: true, ok: false };
  const whatStr = rest.slice(0, inIdx).trim();
  const locStr = rest.slice(inIdx + 2).trim();

  // Parse subject
  const lowerSubj = subjectStr.toLowerCase();
  let subject: ParsedStatement['subject'] = 'groups';
  const groups: GroupRef[] = [];
  if (lowerSubj === 'any-user' || lowerSubj === 'any-group') {
    subject = 'any-user';
  } else if (
    lowerSubj.startsWith('dynamic-group ') ||
    lowerSubj.startsWith('service ') ||
    lowerSubj.startsWith('resource ')
  ) {
    subject = 'other';
  } else if (lowerSubj.startsWith('group ')) {
    for (let part of splitTopLevel(subjectStr)) {
      if (part.toLowerCase().startsWith('group ')) {
        part = part.slice(6).trim();
      }
      if (part.toLowerCase().startsWith('id ')) {
        groups.push({ id: part.slice(3).trim() });
        continue;
      }
      const ref = parseGroupName(part);
      if (!ref) return { relevant: true, ok: false };
      groups.push(ref);
    }
    if (groups.length === 0) return { relevant: true, ok: false };
  } else {
    return { relevant: true, ok: false };
  }

  // Parse what
  const perms: string[] = [];
  let verb: Verb | undefined;
  let resourceType: string | undefined;
  if (whatStr.startsWith('{')) {
    if (!whatStr.endsWith('}')) return { relevant: true, ok: false };
    for (const p of splitTopLevel(whatStr.slice(1, -1))) {
      if (p) perms.push(p.toUpperCase());
    }
    if (perms.length === 0) return { relevant: true, ok: false };
  } else {
    const fields = whatStr.toLowerCase().split(/\s+/);
    if (fields.length !== 2) return { relevant: true, ok: false };
    const parsedVerb = parseVerb(fields[0]!);
    if (!parsedVerb) return { relevant: true, ok: false };
    verb = parsedVerb;
    resourceType = fields[1]!;
  }

  // Parse location
  const lowerLoc = locStr.toLowerCase();
  let location: ParsedStatement['location'];
  let locationRef = '';
  if (lowerLoc === 'tenancy') {
    location = 'tenancy';
  } else if (lowerLoc.startsWith('compartment id ')) {
    location = 'compartment-id';
    locationRef = locStr.slice('compartment id '.length).trim();
  } else if (lowerLoc.startsWith('compartment ')) {
    location = 'compartment-name';
    locationRef = unquote(locStr.slice('compartment '.length));
  } else {
    return { relevant: true, ok: false };
  }
  if (location !== 'tenancy' && !locationRef) {
    return { relevant: true, ok: false };
  }

  return {
    relevant: true,
    ok: true,
    statement: {
      raw,
      deny,
      subject,
      groups,
      verb,
      resourceType,
      perms,
      location,
      locationRef,
      conditional,
    },
  };
}

function statementGrants(st: ParsedStatement, target: PermissionNeedSpec): boolean {
  if (st.perms.length > 0) {
    return st.perms.includes(target.perm);
  }
  return Boolean(st.verb && st.resourceType && st.verb >= target.verb && resourceCovers(st.resourceType, target.type));
}

interface PolicyView {
  statements: ParsedStatement[];
  unparsed: number;
  groups: Array<{ id: string; name: string }>;
  groupsKnown: boolean;
  tenancyOcid: string;
  compartmentOcid: string;
  compartmentName: string;
  compartmentComplete: boolean;
}

function subjectMatches(pv: PolicyView, st: ParsedStatement): [boolean, boolean] {
  if (st.subject === 'any-user') return [true, true];
  if (st.subject === 'other') return [false, true];
  if (!pv.groupsKnown) return [false, false];

  for (const ref of st.groups) {
    for (const g of pv.groups) {
      if (ref.id) {
        if (ref.id.toLowerCase() === g.id.toLowerCase()) return [true, true];
        continue;
      }
      if (ref.domain && ref.domain.toLowerCase() !== 'default') {
        continue;
      }
      if (ref.name && ref.name.toLowerCase() === g.name.toLowerCase()) {
        return [true, true];
      }
    }
  }
  return [false, true];
}

function locationApplies(
  pv: PolicyView,
  st: ParsedStatement,
  tenancyOnly: boolean,
): [boolean, boolean] {
  if (st.location === 'tenancy') return [true, true];
  if (tenancyOnly || !pv.compartmentOcid || pv.compartmentOcid === pv.tenancyOcid) {
    return [false, true];
  }
  if (st.location === 'compartment-id') {
    if (st.locationRef.toLowerCase() === pv.compartmentOcid.toLowerCase()) {
      return [true, true];
    }
  } else if (st.location === 'compartment-name') {
    const parts = st.locationRef.split(':');
    const tail = parts[parts.length - 1] ?? '';
    if (pv.compartmentName && tail.toLowerCase() === pv.compartmentName.toLowerCase()) {
      return [true, true];
    }
  }
  return [false, false];
}

function evaluatePolicyNeed(
  pv: PolicyView,
  target: PermissionNeedSpec,
): { status: PermissionStatus; via?: string; reason?: string } {
  let granted: ParsedStatement | undefined;
  let conditional: ParsedStatement | undefined;
  let denied: ParsedStatement | undefined;
  let uncertain = false;

  for (const st of pv.statements) {
    if (st.deny) {
      if (
        !(
          statementGrants(st, target) ||
          (st.resourceType && resourceCovers(st.resourceType, target.type))
        )
      ) {
        continue;
      }
      const [subj, subjSure] = subjectMatches(pv, st);
      const [loc, locSure] = locationApplies(pv, st, Boolean(target.tenancyOnly));
      if ((subj || !subjSure) && (loc || !locSure)) {
        denied = st;
      }
      continue;
    }

    if (!statementGrants(st, target)) continue;
    const [subj, subjSure] = subjectMatches(pv, st);
    const [loc, locSure] = locationApplies(pv, st, Boolean(target.tenancyOnly));
    if (subj && loc && !st.conditional) {
      if (!granted) granted = st;
    } else if (subj && loc) {
      conditional = st;
    } else if (!subjSure || !locSure) {
      uncertain = true;
    }
  }

  if (denied) {
    return { status: 'unknown', via: denied.raw, reason: '存在可能否决该权限的 Deny 语句。' };
  }
  if (granted) {
    return { status: 'allowed', via: granted.raw };
  }
  if (conditional) {
    return {
      status: 'unknown',
      via: conditional.raw,
      reason: '授予该权限的语句带有 where 条件，是否生效取决于请求内容。',
    };
  }
  if (!pv.groupsKnown) {
    return { status: 'unknown', reason: '无法确定该用户所在的组，只能识别对 any-user 生效的语句。' };
  }
  if (uncertain) {
    return { status: 'unknown', reason: '授权语句作用于其他区间，无法确定是否覆盖本账号使用的区间。' };
  }
  if (pv.unparsed > 0) {
    return { status: 'unknown', reason: '部分策略语句无法解析，不能确定其中没有授予该权限。' };
  }
  if (!target.tenancyOnly && !pv.compartmentComplete) {
    return { status: 'unknown', reason: '子区间链路上部分策略未读全，无法确定授权状态。' };
  }
  return { status: 'denied', reason: '没有任何适用于该用户的策略语句授予此权限。' };
}

/* ---------- Fix Statement Generator ---------- */

function buildFixStatements(missing: Map<string, Verb>, groups: string[]): string[] {
  let group = '<group-name>';
  if (groups.length === 1 && groups[0]) {
    group = /[\s]/.test(groups[0]) ? `'${groups[0]}'` : groups[0];
  }
  return Array.from(missing.keys())
    .sort()
    .map((resType) => `Allow group ${group} to ${VERB_NAMES[missing.get(resType)!]} ${resType} in tenancy`);
}

/* ---------- Phase 1: Policy Loader ---------- */

async function loadPoliciesWithBudget(
  client: OciClient,
  budget: SubrequestBudget,
  tenancyOcid: string,
  compartmentOcid: string,
): Promise<{ pv: PolicyView; notes: string[]; policyOk: boolean; groupsOk: boolean }> {
  const pv: PolicyView = {
    statements: [],
    unparsed: 0,
    groups: [],
    groupsKnown: false,
    tenancyOcid,
    compartmentOcid,
    compartmentName: '',
    compartmentComplete: compartmentOcid === tenancyOcid,
  };
  const notes: string[] = [];

  // 1. Groups (1-2 subrequests)
  let groupsOk = false;
  if (budget.canSpend(1)) {
    try {
      const memberships = await listUserGroupMemberships(client);
      if (memberships.length === 0) {
        notes.push('在默认身份域中未找到该用户所属的组，按组授予的语句无法完全识别。');
      } else if (budget.canSpend(1)) {
        const groups = await listGroups(client);
        const nameMap = new Map(groups.map((g) => [g.id, g.name]));
        for (const m of memberships) {
          if (m.lifecycleState && m.lifecycleState !== 'ACTIVE') continue;
          pv.groups.push({ id: m.groupId, name: nameMap.get(m.groupId) ?? '' });
        }
        pv.groups.sort((a, b) => a.name.localeCompare(b.name));
        groupsOk = true;
      }
    } catch {
      notes.push('无法读取用户所属用户组（需要 inspect users 与 inspect groups）。');
    }
  }
  pv.groupsKnown = groupsOk;

  // 2. Policies (1-3 subrequests)
  const compartments = [tenancyOcid];
  if (compartmentOcid !== tenancyOcid) {
    compartments.push(compartmentOcid);
    if (budget.canSpend(1)) {
      try {
        const children = await listCompartments(client, tenancyOcid);
        const found = children.find((c) => c.id === compartmentOcid);
        if (found) {
          pv.compartmentName = found.name;
          pv.compartmentComplete = true;
        }
      } catch {
        // ignore, remains incomplete
      }
    }
    if (!pv.compartmentComplete) {
      notes.push('本账号使用的区间不是根区间的直接下级，中间层区间的策略未读取。');
    }
  }

  let policyOk = true;
  for (const comp of compartments) {
    if (!budget.canSpend(1)) {
      if (comp === tenancyOcid) policyOk = false;
      else pv.compartmentComplete = false;
      notes.push('子请求预算不足，部分区间策略未读取。');
      break;
    }
    try {
      const policies = await listPolicies(client, comp);
      for (const p of policies) {
        if (p.lifecycleState && p.lifecycleState !== 'ACTIVE') continue;
        for (const raw of p.statements ?? []) {
          const parsed = parsePolicyStatement(raw);
          if (!parsed.relevant) continue;
          if (!parsed.ok || !parsed.statement) {
            pv.unparsed++;
          } else {
            pv.statements.push(parsed.statement);
          }
        }
      }
    } catch {
      if (comp === tenancyOcid) {
        policyOk = false;
        notes.push('无法读取根区间策略（需要 inspect policies in tenancy），将主要依据只读探测判断。');
        break;
      }
      pv.compartmentComplete = false;
    }
  }

  if (pv.unparsed > 0) {
    notes.push(`有 ${pv.unparsed} 条策略语句无法解析。`);
  }

  return { pv, notes, policyOk, groupsOk };
}

/* ---------- Phase 2: Read-Only Probes ---------- */

interface ProbeOutcome {
  status: PermissionStatus;
  detail?: string;
}

function classifyProbeError(err: unknown): ProbeOutcome {
  if (err instanceof OciSubrequestBudgetError) {
    return { status: 'unknown', detail: 'BUDGET_EXHAUSTED' };
  }
  if (isOciApiError(err)) {
    if (err.errorClass === 'NotAuthorized' && err.status !== 401) {
      return { status: 'denied', detail: err.code || `HTTP${err.status}` };
    }
    return { status: 'unknown', detail: err.code || `HTTP${err.status}` };
  }
  return { status: 'unknown', detail: err instanceof Error ? err.message : String(err) };
}

async function runSingleProbe(
  name: ProbeName,
  client: OciClient,
  tenancyOcid: string,
  compartmentOcid: string,
  region?: string,
): Promise<ProbeOutcome> {
  try {
    switch (name) {
      case 'instances':
        await listInstances(client, { compartmentId: compartmentOcid, region, limit: 1, singlePage: true });
        return { status: 'allowed' };
      case 'vcns':
        await listVcnsLimit(client, region, compartmentOcid, 1);
        return { status: 'allowed' };
      case 'volumes':
        await listVolumesLimit(client, region, compartmentOcid, 1);
        return { status: 'allowed' };
      case 'capacity': {
        const ads = await listAvailabilityDomains(client, region, tenancyOcid);
        if (ads.length === 0) {
          return { status: 'unknown', detail: 'NO_AD' };
        }
        await createCapacityReport(client, region, ads[0]!.name, [
          { instanceShape: 'VM.Standard.E2.1.Micro' },
        ]);
        return { status: 'allowed' };
      }
      case 'limits':
        await listLimitValuesLimit(client, region, tenancyOcid, LIMIT_SERVICE_COMPUTE, LIMIT_ARM_CORES, 1);
        return { status: 'allowed' };
      case 'usage': {
        const today = alignDayUtc(new Date());
        const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
        await summarizeUsage(client, {
          tenantId: tenancyOcid,
          region,
          start: today,
          end: tomorrow,
          granularity: 'TOTAL',
        });
        return { status: 'allowed' };
      }
      case 'audit': {
        const now = new Date();
        const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);
        await listAuditEvents(client, {
          region,
          compartmentId: compartmentOcid,
          startTime: fiveMinAgo,
          endTime: now,
        });
        return { status: 'allowed' };
      }
      case 'nlb':
        await listNetworkLoadBalancersLimit(client, region, compartmentOcid, 1);
        return { status: 'allowed' };
      case 'monitoring': {
        const now = new Date();
        const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);
        await summarizeMetrics(client, {
          compartmentId: compartmentOcid,
          region,
          namespace: NAMESPACE_VCN,
          query: 'VnicToNetworkBytes[1m].sum()',
          startTime: fiveMinAgo,
          endTime: now,
          resolution: '1m',
        });
        return { status: 'allowed' };
      }
      case 'identity_domains':
        await listDomainsLimit(client, region, tenancyOcid, 1);
        return { status: 'allowed' };
    }
  } catch (err) {
    return classifyProbeError(err);
  }
}

/* ---------- Public Entrypoint ---------- */

/**
 * 执行全部 23 项 OCI 权限体检：
 * 1. 先执行官方 IAM Policy 语义解析；
 * 2. 再按 subrequestBudget（默认 ≤ 30，硬上限 45，绝不触碰 Workers Free 50 子请求红线）分批并行只读探测未定项；
 * 3. 返回三态（allowed / denied / unknown）PermissionReport 与去重后的缺失补权 IAM Policy 文本。
 */
export async function checkPermissions(
  client: OciClient,
  options: CheckPermissionsOptions = {},
): Promise<PermissionReport> {
  const budgetLimit = Math.min(Math.max(Math.floor(options.subrequestBudget ?? 30), 1), 45);
  const batchSize = Math.min(Math.max(Math.floor(options.probeBatchSize ?? 4), 1), 6);
  const budget = new SubrequestBudget(budgetLimit);
  const scopedClient = client.withSubrequestBudget(budget, 0);

  const tenancyOcid = client.tenancyOcid;
  const compartmentOcid = options.compartmentOcid?.trim() || tenancyOcid;
  const region = options.region;

  // Phase 1: Policy semantic analysis
  const { pv, notes, policyOk, groupsOk } = await loadPoliciesWithBudget(
    scopedClient,
    budget,
    tenancyOcid,
    compartmentOcid,
  );

  // Determine which probes are still needed (skip probes whose target permission is already conclusively allowed by policy)
  const pendingProbes: ProbeName[] = [];
  for (const probeName of ALL_PROBES) {
    if (options.forceProbes || !policyOk) {
      pendingProbes.push(probeName);
      continue;
    }
    const targetNeed = PROBE_PROVES[probeName];
    const policyRes = evaluatePolicyNeed(pv, targetNeed);
    if (policyRes.status !== 'allowed') {
      pendingProbes.push(probeName);
    }
  }

  // Phase 2: Batched parallel read-only probes strictly honoring subrequestBudget
  const probeResults = new Map<ProbeName, ProbeOutcome>();
  let skippedByBudget = 0;
  let idx = 0;

  while (idx < pendingProbes.length) {
    const batch: ProbeName[] = [];
    let batchReservedCost = 0;

    while (idx < pendingProbes.length && batch.length < batchSize) {
      const probeName = pendingProbes[idx]!;
      const cost = PROBE_SUBREQUEST_COST[probeName];
      if (budget.remaining - batchReservedCost < cost) {
        skippedByBudget++;
        idx++;
        continue;
      }
      batch.push(probeName);
      batchReservedCost += cost;
      idx++;
    }

    if (batch.length === 0) {
      break;
    }

    const settled = await Promise.all(
      batch.map(async (name) => ({
        name,
        outcome: await runSingleProbe(name, scopedClient, tenancyOcid, compartmentOcid, region),
      })),
    );
    for (const { name, outcome } of settled) {
      probeResults.set(name, outcome);
    }
  }

  if (skippedByBudget > 0) {
    notes.push(`因达到单次子请求预算上限（${budgetLimit}），跳过 ${skippedByBudget} 项只读探测。`);
  }

  // Merge policy + probe verdicts into 23-item PermissionReport
  const groupNames = pv.groups.map((g) => g.name).filter(Boolean);
  const globalMissing = new Map<string, Verb>();
  const items: PermissionItem[] = [];

  let allowedCount = 0;
  let deniedCount = 0;
  let unknownCount = 0;

  for (const cap of PERMISSION_CATALOG) {
    const capMissing = new Map<string, Verb>();
    const needResults: PermissionNeedResult[] = [];
    let allAllowed = true;
    let anyDenied = false;
    let firstReason = '';
    let firstDeniedReason = '';

    for (const n of cap.needs) {
      const nr: PermissionNeedResult = {
        perm: n.perm,
        type: n.type,
        verb: VERB_NAMES[n.verb],
        status: 'unknown',
      };

      let decidedByProbe = false;
      for (const [probeName, provenNeed] of Object.entries(PROBE_PROVES) as Array<
        [ProbeName, PermissionNeedSpec]
      >) {
        if (provenNeed.perm !== n.perm) continue;
        const outcome = probeResults.get(probeName);
        if (outcome && outcome.status !== 'unknown') {
          nr.status = outcome.status;
          nr.source = 'probe';
          nr.via = PROBE_API_NAMES[probeName];
          if (outcome.status === 'denied') {
            nr.reason = `只读探测 ${PROBE_API_NAMES[probeName]} 返回无权限（${outcome.detail ?? 'NotAuthorizedOrNotFound'}）。`;
          }
          decidedByProbe = true;
          break;
        }
      }

      if (!decidedByProbe) {
        if (policyOk) {
          const pvRes = evaluatePolicyNeed(pv, n);
          nr.status = pvRes.status;
          nr.source = 'policy';
          nr.via = pvRes.via;
          nr.reason = pvRes.reason;
        } else {
          nr.reason = '无法读取策略，且没有覆盖此权限的只读探测，无法判断。';
        }
      }

      if (nr.status === 'denied') {
        anyDenied = true;
        allAllowed = false;
        if (!firstDeniedReason && nr.reason) firstDeniedReason = nr.reason;
        const fam = SUGGEST_FAMILY[n.type] ?? n.type;
        if ((capMissing.get(fam) ?? 0) < n.verb) {
          capMissing.set(fam, n.verb);
        }
      } else if (nr.status === 'unknown') {
        allAllowed = false;
        if (!firstReason && nr.reason) firstReason = nr.reason;
      }

      needResults.push(nr);
    }

    let itemStatus: PermissionStatus;
    let itemReason: string | undefined;
    let fix: string[] | undefined;

    if (anyDenied) {
      // 若仅靠只读探测发现某资源类型缺失，自动补齐该能力在同一资源类型上的最高动词。
      for (const n of cap.needs) {
        const fam = SUGGEST_FAMILY[n.type] ?? n.type;
        const cur = capMissing.get(fam);
        if (cur !== undefined && cur < n.verb) {
          capMissing.set(fam, n.verb);
        }
      }
      for (const [fam, v] of capMissing.entries()) {
        if ((globalMissing.get(fam) ?? 0) < v) {
          globalMissing.set(fam, v);
        }
      }
      itemStatus = 'denied';
      itemReason = firstDeniedReason || undefined;
      fix = buildFixStatements(capMissing, groupNames);
      deniedCount++;
    } else if (allAllowed) {
      itemStatus = 'allowed';
      allowedCount++;
    } else {
      itemStatus = 'unknown';
      const probePassed = needResults.find((nr) => nr.source === 'probe' && nr.status === 'allowed');
      itemReason = probePassed
        ? `只读探测 ${probePassed.via} 证实了部分所需权限，其余写权限无法仅凭探测判断。`
        : firstReason || undefined;
      unknownCount++;
    }

    items.push({
      key: cap.key,
      category: cap.category,
      label: cap.label,
      description: cap.description,
      status: itemStatus,
      ...(itemReason ? { reason: itemReason } : {}),
      ...(fix && fix.length > 0 ? { fix } : {}),
      needs: needResults,
    });
  }

  const checkedAt = new Date().toISOString();
  const missingPolicyStatements = buildFixStatements(globalMissing, groupNames);
  const policyState: PermissionReport['policy'] =
    policyOk && groupsOk && pv.unparsed === 0
      ? 'ok'
      : policyOk
        ? 'partial'
        : 'unavailable';

  return {
    checkedAt,
    policy: policyState,
    policyNote: notes,
    groups: groupNames,
    subrequestBudget: budgetLimit,
    subrequestsUsed: budget.consumed,
    summary: {
      allowed: allowedCount,
      denied: deniedCount,
      unknown: unknownCount,
      total: items.length,
      checkedAt,
    },
    items,
    missingPolicyStatements,
    missingPolicyText: missingPolicyStatements.join('\n'),
  };
}
