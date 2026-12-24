import { sha256Hex } from '../crypto';
import { ApiHttpError } from '../middleware';
import type { OciIngressSecurityRule, OciEgressSecurityRule, OciPortRange, OciSecurityList } from '../oci';
import { isValidIpv4OrIpv6Cidr } from '../services/instancesvc';
import { versionConflict } from './resourceGuard';

// 批量列表没有逐项 ETag。统一对象键顺序，保留规则数组顺序供按下标删除时校验。
export function rulesVersion(list: OciSecurityList) {
  return sha256Hex(JSON.stringify(
    [list.id, list.compartmentId, list.displayName, list.ingressSecurityRules, list.egressSecurityRules],
    (_, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value,
  ));
}

function normalizeProtocol(raw?: string): string | null {
  const p = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!p) return null;
  if (p === 'all') return 'all';
  if (/^\d+$/.test(p)) {
    const n = Number(p);
    if (n >= 0 && n <= 255) return String(n);
  }
  return null;
}

function validatePortRange(pr: OciPortRange | undefined, label: string): void {
  if (!pr) return;
  if (
    !Number.isInteger(pr.min) ||
    !Number.isInteger(pr.max) ||
    pr.min < 1 ||
    pr.min > 65535 ||
    pr.max < 1 ||
    pr.max > 65535 ||
    pr.min > pr.max
  ) {
    throw new ApiHttpError(422, 'invalid_port_range', `${label}端口区间无效（${pr.min}-${pr.max}），必须在 1–65535 之间且 min <= max`);
  }
}

function validateRuleCidr(cidr: string, rawType?: string): void {
  const t = (rawType || 'CIDR_BLOCK').trim().toUpperCase();
  if (t === 'CIDR_BLOCK') {
    if (!cidr || !isValidIpv4OrIpv6Cidr(cidr)) {
      throw new ApiHttpError(422, 'invalid_cidr', `CIDR 格式无效（"${cidr}"），请使用合法的 IPv4/IPv6 网段`);
    }
    return;
  }
  if (t === 'SERVICE_CIDR_BLOCK') {
    if (!cidr) throw new ApiHttpError(422, 'invalid_cidr', 'SERVICE_CIDR_BLOCK 不能为空');
    return;
  }
  throw new ApiHttpError(422, 'invalid_cidr_type', `不支持的网段类型 "${rawType}"`);
}

function validateRuleProtoOpts(
  proto: string,
  tcp?: { destinationPortRange?: OciPortRange; sourcePortRange?: OciPortRange },
  udp?: { destinationPortRange?: OciPortRange; sourcePortRange?: OciPortRange },
  icmp?: { type: number; code?: number },
): void {
  if (tcp) {
    if (proto !== '6') throw new ApiHttpError(422, 'invalid_protocol_options', '仅 TCP（protocol=6）规则允许配置 tcpOptions');
    validatePortRange(tcp.destinationPortRange, 'TCP 目标');
    validatePortRange(tcp.sourcePortRange, 'TCP 源');
  }
  if (udp) {
    if (proto !== '17') throw new ApiHttpError(422, 'invalid_protocol_options', '仅 UDP（protocol=17）规则允许配置 udpOptions');
    validatePortRange(udp.destinationPortRange, 'UDP 目标');
    validatePortRange(udp.sourcePortRange, 'UDP 源');
  }
  if (icmp) {
    if (proto !== '1' && proto !== '58') {
      throw new ApiHttpError(422, 'invalid_protocol_options', '仅 ICMP（protocol=1/58）规则允许配置 icmpOptions');
    }
    if (!Number.isInteger(icmp.type) || icmp.type < 0 || icmp.type > 255) {
      throw new ApiHttpError(422, 'invalid_icmp_options', 'ICMP type 必须在 0–255 之间');
    }
    if (icmp.code != null && (!Number.isInteger(icmp.code) || icmp.code < 0 || icmp.code > 255)) {
      throw new ApiHttpError(422, 'invalid_icmp_options', 'ICMP code 必须在 0–255 之间');
    }
  }
}

export const ALLOW_ALL_INGRESS_RULE: Readonly<OciIngressSecurityRule> = Object.freeze({
  source: '0.0.0.0/0',
  sourceType: 'CIDR_BLOCK',
  protocol: 'all',
  isStateless: false,
});

export interface RuleVersion {
  expectedEtag?: string;
  expectedRulesVersion?: string;
}

export async function checkVersion(list: OciSecurityList, expected: RuleVersion, ifMatch?: string) {
  const etag = list.etag?.trim();
  if (!etag || (ifMatch !== undefined && ifMatch.trim() !== etag) ||
      (expected.expectedEtag !== undefined && expected.expectedEtag.trim() !== etag) ||
      (expected.expectedRulesVersion !== undefined && expected.expectedRulesVersion !== await rulesVersion(list))) {
    throw versionConflict();
  }
  if (!Array.isArray(list.ingressSecurityRules) || !Array.isArray(list.egressSecurityRules)) {
    throw new ApiHttpError(502, 'incomplete_rules', '安全列表信息不完整，已取消更新');
  }
}

function normalizeOptions(rule: OciIngressSecurityRule | OciEgressSecurityRule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new ApiHttpError(422, 'invalid_rule', '安全规则必须为对象');
  }
  const protocol = normalizeProtocol(rule.protocol);
  if (!protocol) throw new ApiHttpError(422, 'invalid_protocol', '协议无效');
  if (rule.isStateless != null && typeof rule.isStateless !== 'boolean') {
    throw new ApiHttpError(422, 'invalid_stateless', 'isStateless 必须是布尔值');
  }
  const { tcpOptions, udpOptions, icmpOptions } = rule;
  if ([tcpOptions, udpOptions, icmpOptions].some(v => v != null && (typeof v !== 'object' || Array.isArray(v)))) {
    throw new ApiHttpError(422, 'invalid_protocol_options', '协议选项格式错误');
  }
  validateRuleProtoOpts(protocol, tcpOptions, udpOptions, icmpOptions);
  return {
    protocol, isStateless: rule.isStateless ?? false,
    ...(tcpOptions ? { tcpOptions } : {}),
    ...(udpOptions ? { udpOptions } : {}),
    ...(icmpOptions ? { icmpOptions } : {}),
    ...(rule.description != null ? { description: rule.description } : {}),
  };
}

export function normalizeIngress(rule: OciIngressSecurityRule): OciIngressSecurityRule {
  const options = normalizeOptions(rule);
  const source = String(rule.source ?? '').trim();
  const sourceType = String(rule.sourceType ?? 'CIDR_BLOCK').trim().toUpperCase();
  validateRuleCidr(source, sourceType);
  if (sourceType === 'CIDR_BLOCK' && /\/0+$/.test(source)) {
    return { ...options, sourceType, source: source.includes(':') ? '::/0' : '0.0.0.0/0' };
  }
  return { ...options, source, sourceType };
}

export function normalizeEgress(rule: OciEgressSecurityRule): OciEgressSecurityRule {
  const options = normalizeOptions(rule);
  const destination = String(rule.destination ?? '').trim();
  const destinationType = String(rule.destinationType ?? 'CIDR_BLOCK').trim().toUpperCase();
  validateRuleCidr(destination, destinationType);
  return { ...options, destination, destinationType };
}

// 描述不改变放行范围。保留不同来源类型、不同状态跟踪模式以及所有其他协议的规则。
export function publicAllKey(rule: OciIngressSecurityRule) {
  const proto = (rule?.protocol ?? '').trim().toLowerCase();
  const source = (rule?.source ?? '').trim();
  const sourceType = (rule?.sourceType ?? 'CIDR_BLOCK').trim().toUpperCase();
  if (proto !== 'all' || (source !== '0.0.0.0/0' && source !== '::/0') || sourceType !== 'CIDR_BLOCK') {
    return '';
  }
  return `${source}/${Boolean(rule.isStateless)}`;
}

export function replacementRules(list: OciSecurityList, body: {
  ingress?: OciIngressSecurityRule[]; egress?: OciEgressSecurityRule[];
}) {
  if ((body.ingress !== undefined && !Array.isArray(body.ingress)) ||
      (body.egress !== undefined && !Array.isArray(body.egress))) {
    throw new ApiHttpError(422, 'invalid_rules', '规则必须为数组');
  }
  const seen = new Set<string>();
  const ingress = body.ingress?.map(normalizeIngress).filter(rule => {
    const key = publicAllKey(rule);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }) ?? list.ingressSecurityRules;
  return { ingress, egress: body.egress?.map(normalizeEgress) ?? list.egressSecurityRules };
}
