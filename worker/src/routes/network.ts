import type { Hono } from 'hono';
import { sha256Hex } from '../crypto';
import { assertOwned, guardedOci, versionConflict, writeRegion } from './resourceGuard';
import { writeAudit } from '../db';
import {
  ApiHttpError,
  ensureDangerTotp,
  getClientIp,
  parseJsonBody,
  requireAuth,
  requireDangerTotp,
  resolveCryptoBox,
  type OpsAppEnv,
  type OpsContext,
} from '../middleware';
import {
  PUBLIC_IP_RESERVED,
  addSubnetIpv6Cidr,
  addVcnIpv6Cidr,
  attachVnic,
  createInternetGateway,
  createIpv6,
  createPrivateIp,
  createPublicIp,
  createSubnet,
  createVcn,
  deleteIpv6,
  deletePrivateIp,
  deletePublicIp,
  deleteSubnet,
  deleteVcn,
  detachVnic,
  getPublicIpByPrivateIp,
  getRouteTable,
  getSecurityList,
  listInternetGateways,
  listIpv6s,
  listPublicIps,
  listSecurityLists,
  listSubnets,
  listVcns,
  listVnicAttachments,
  normalizeRegion,
  updatePublicIp,
  updateRouteTable,
  updateSecurityList,
  type OciEgressSecurityRule,
  type OciIngressSecurityRule,
  type OciPortRange,
  type OciSecurityList,
} from '../oci';
import { buildOciClientForAccount, getAccountRow } from '../services/accountsvc';
import {
  annotateSecurityList,
  bindReservedIpToInstance,
  changeInstancePublicIp,
  getInstanceRow,
  isAllowAllIngressRule,
  isValidIpv4OrIpv6Cidr,
  securityRuleTemplates,
  unassignInstancePublicIp,
} from '../services/instancesvc';
import { createJob, publishEvent, updateJob } from '../services/jobsvc';
import { runtimeNowSec } from '../services/runtime';

async function resolveAccountTarget(c: OpsContext, accountIdOverride?: string, regionOverride?: string) {
  const accountId = (accountIdOverride ?? c.req.query('accountId') ?? '').trim();
  if (!accountId) throw new ApiHttpError(400, 'missing_account', '缺少 accountId 参数');
  const acc = await getAccountRow(c.env.DB, accountId);
  if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
  const box = await resolveCryptoBox(c.env);
  const client = await buildOciClientForAccount(c.env, box, acc);
  const region = normalizeRegion(regionOverride || c.req.query('region') || '') || acc.default_region;
  return { acc, client, region, compartmentId: acc.compartment_ocid || acc.tenancy_ocid };
}

// 批量列表没有逐项 ETag。统一对象键顺序，保留规则数组顺序供按下标删除时校验。
function rulesVersion(list: OciSecurityList) {
  return sha256Hex(JSON.stringify(
    [list.id, list.compartmentId, list.displayName, list.ingressSecurityRules, list.egressSecurityRules],
    (_, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value,
  ));
}

async function versionedList(list: OciSecurityList) {
  return { ...annotateSecurityList(list), rulesVersion: await rulesVersion(list) };
}

function isDryRun(c: OpsContext, bodyFlag?: boolean): boolean {
  if (bodyFlag) return true;
  const q1 = (c.req.query('dry_run') ?? '').trim().toLowerCase();
  const q2 = (c.req.query('dryRun') ?? '').trim().toLowerCase();
  return q1 === 'true' || q1 === '1' || q2 === 'true' || q2 === '1';
}

function normalizeProtocol(raw?: string): string | null {
  const p = (raw ?? '').trim().toLowerCase();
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
    if (icmp.type < 0 || icmp.type > 255) {
      throw new ApiHttpError(422, 'invalid_icmp_options', 'ICMP type 必须在 0–255 之间');
    }
    if (icmp.code !== undefined && (icmp.code < 0 || icmp.code > 255)) {
      throw new ApiHttpError(422, 'invalid_icmp_options', 'ICMP code 必须在 0–255 之间');
    }
  }
}

function ingressCoversPort(rule: OciIngressSecurityRule, port: number): boolean {
  const proto = (rule.protocol ?? '').trim().toLowerCase();
  if (proto === 'all') return true;
  if (proto !== '6') return false;
  const pr = rule.tcpOptions?.destinationPortRange;
  if (!pr) return true;
  return pr.min <= port && port <= pr.max;
}

function sameRange(a?: OciPortRange, b?: OciPortRange): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.min === b.min && a.max === b.max;
}

function sameIngress(a: OciIngressSecurityRule, b: OciIngressSecurityRule): boolean {
  return (
    a.protocol.toLowerCase() === b.protocol.toLowerCase() &&
    a.source.trim() === b.source.trim() &&
    sameRange(a.tcpOptions?.destinationPortRange, b.tcpOptions?.destinationPortRange) &&
    sameRange(a.udpOptions?.destinationPortRange, b.udpOptions?.destinationPortRange)
  );
}

function sameEgress(a: OciEgressSecurityRule, b: OciEgressSecurityRule): boolean {
  return (
    a.protocol.toLowerCase() === b.protocol.toLowerCase() &&
    a.destination.trim() === b.destination.trim() &&
    sameRange(a.tcpOptions?.destinationPortRange, b.tcpOptions?.destinationPortRange) &&
    sameRange(a.udpOptions?.destinationPortRange, b.udpOptions?.destinationPortRange)
  );
}

export function registerNetworkRoutes(app: Hono<OpsAppEnv>): void {
  // VCNs & Subnets
  app.get('/api/network/vcns', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveAccountTarget(c);
    const vcns = await listVcns(client, region, compartmentId);
    return c.json({ vcns });
  });

  app.delete('/api/accounts/:id/vcns/:vcnId', requireAuth, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'));
    const vcnId = c.req.param('vcnId').trim();
    await deleteVcn(client, region, vcnId);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'vcn_delete',
      accountId: acc.id,
      target: vcnId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, vcnId });
  });

  app.get('/api/network/subnets', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveAccountTarget(c);
    const subnets = await listSubnets(client, region, compartmentId, c.req.query('vcnId')?.trim() || undefined);
    return c.json({ subnets });
  });

  app.delete('/api/accounts/:id/subnets/:subnetId', requireAuth, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'));
    const subnetId = c.req.param('subnetId').trim();
    await deleteSubnet(client, region, subnetId);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'subnet_delete',
      accountId: acc.id,
      target: subnetId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true, subnetId });
  });

  // Security Lists & dry_run
  app.get('/api/network/security-lists', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveAccountTarget(c);
    const lists = await listSecurityLists(client, region, compartmentId, c.req.query('vcnId')?.trim() || undefined);
    return c.json({ securityLists: await Promise.all(lists.map(versionedList)) });
  });

  app.put('/api/network/security-lists/:id', requireAuth, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c);
    const body = await parseJsonBody<{
      expectedEtag?: string;
      expectedRulesVersion?: string;
      ingress?: OciIngressSecurityRule[];
      egress?: OciEgressSecurityRule[];
      confirm?: boolean;
    }>(c);
    const ingress = body.ingress ?? [];
    const egress = body.egress ?? [];
    const dangerous = ingress.filter(isAllowAllIngressRule).length;
    const confirmed = c.req.query('confirm') === 'true' || Boolean(body.confirm);

    if ((dangerous > 0 || egress.length === 0) && !confirmed) {
      const msg =
        dangerous > 0
          ? `检测到 ${dangerous} 条向全网放行所有端口的高危规则，请确认后提交`
          : '出站规则为空将导致子网实例无法访问外网，请确认后提交';
      throw new ApiHttpError(400, 'confirm_required', msg);
    }

    writeRegion(acc, c.req.query('region'));
    const id = c.req.param('id').trim();
    const current = await guardedOci(getSecurityList(client, region, id));
    assertOwned(acc, id, current);
    if (!current.etag || (body.expectedEtag !== undefined && body.expectedEtag !== current.etag) ||
        (body.expectedRulesVersion !== undefined && body.expectedRulesVersion !== await rulesVersion(current))) {
      throw versionConflict();
    }
    const updated = await guardedOci(updateSecurityList(client, region, id, ingress, egress, current.etag));
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'security_list_update',
      accountId: acc.id,
      target: updated.displayName || updated.id,
      detail: `ingress=${ingress.length} egress=${egress.length}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(await versionedList(updated));
  });

  // POST /api/accounts/:id/security-lists/:listId/rules（完整保留 dry_run / dryRun 无副作用预校验）
  app.post('/api/accounts/:id/security-lists/:listId/rules', requireAuth, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      region?: string;
      direction?: string;
      ingressRule?: OciIngressSecurityRule;
      egressRule?: OciEgressSecurityRule;
      confirm?: boolean;
      dryRun?: boolean;
      dry_run?: boolean;
    }>(c);

    const dryRun = isDryRun(c, Boolean(body.dryRun || body.dry_run));
    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'), body.region);
    const listId = c.req.param('listId').trim();
    if (!listId) throw new ApiHttpError(422, 'invalid_list_id', '缺少安全列表 ID');

    let dir = (body.direction ?? '').trim().toLowerCase();
    if (!dir) {
      if (body.ingressRule) dir = 'ingress';
      else if (body.egressRule) dir = 'egress';
    }
    if (dir !== 'ingress' && dir !== 'egress') {
      throw new ApiHttpError(422, 'invalid_direction', 'direction 必须为 ingress 或 egress');
    }

    if (dir === 'ingress') {
      if (!body.ingressRule) throw new ApiHttpError(422, 'missing_rule', 'ingress 方向必须提供 ingressRule');
      const proto = normalizeProtocol(body.ingressRule.protocol);
      if (!proto) throw new ApiHttpError(422, 'invalid_protocol', `协议无效 "${body.ingressRule.protocol}"`);
      body.ingressRule.protocol = proto;
      body.ingressRule.source = (body.ingressRule.source ?? '').trim();
      validateRuleCidr(body.ingressRule.source, body.ingressRule.sourceType);
      validateRuleProtoOpts(proto, body.ingressRule.tcpOptions, body.ingressRule.udpOptions, body.ingressRule.icmpOptions);
    } else {
      if (!body.egressRule) throw new ApiHttpError(422, 'missing_rule', 'egress 方向必须提供 egressRule');
      const proto = normalizeProtocol(body.egressRule.protocol);
      if (!proto) throw new ApiHttpError(422, 'invalid_protocol', `协议无效 "${body.egressRule.protocol}"`);
      body.egressRule.protocol = proto;
      body.egressRule.destination = (body.egressRule.destination ?? '').trim();
      validateRuleCidr(body.egressRule.destination, body.egressRule.destinationType);
      validateRuleProtoOpts(proto, body.egressRule.tcpOptions, body.egressRule.udpOptions, body.egressRule.icmpOptions);
    }

    const cur = await getSecurityList(client, region, listId);
    const curIngress = cur.ingressSecurityRules ?? [];
    const curEgress = cur.egressSecurityRules ?? [];

    if (dryRun) {
      const warnings: Array<{ code: string; severity: 'high' | 'medium'; message: string }> = [];
      let ingressCount = curIngress.length;
      let egressCount = curEgress.length;
      if (dir === 'ingress') {
        ingressCount++;
        const rule = body.ingressRule!;
        if (isAllowAllIngressRule(rule)) {
          warnings.push({
            code: 'public_allow_all',
            severity: 'high',
            message: '该入站规则向公网（0.0.0.0/0 或 ::/0）开放全部端口，存在高暴露面风险，真实提交需确认',
          });
        } else if ((rule.source === '0.0.0.0/0' || rule.source === '::/0') && ingressCoversPort(rule, 22)) {
          warnings.push({
            code: 'public_ssh_exposed',
            severity: 'medium',
            message: '该入站规则向全网开放 SSH（22 端口），建议收窄来源 CIDR',
          });
        }
        if (curIngress.some((r) => sameIngress(r, rule))) {
          warnings.push({
            code: 'duplicate_rule',
            severity: 'medium',
            message: '安全列表中已存在相同协议、来源 CIDR 与目标端口范围的入站规则',
          });
        }
      } else {
        egressCount++;
        const rule = body.egressRule!;
        if (curEgress.some((r) => sameEgress(r, rule))) {
          warnings.push({
            code: 'duplicate_rule',
            severity: 'medium',
            message: '安全列表中已存在相同协议、目标 CIDR 与目标端口范围的出站规则',
          });
        }
      }
      return c.json({
        dryRun: true,
        valid: true,
        action: 'add',
        direction: dir,
        warnings,
        summary: `预检通过：拟新增 1 条${dir === 'ingress' ? '入站' : '出站'}规则（执行后共 ${ingressCount} 条入站、${egressCount} 条出站），检测到 ${warnings.length} 项风险提示`,
        ingressCount,
        egressCount,
      });
    }

    await ensureDangerTotp(c);
    const confirmed = c.req.query('confirm') === 'true' || Boolean(body.confirm);
    if (dir === 'ingress' && isAllowAllIngressRule(body.ingressRule!) && !confirmed) {
      throw new ApiHttpError(400, 'confirm_required', '向全网开放全部端口的高危规则需要显式确认');
    }

    const nextIngress = dir === 'ingress' ? [...curIngress, body.ingressRule!] : curIngress;
    const nextEgress = dir === 'egress' ? [...curEgress, body.egressRule!] : curEgress;
    const updated = await updateSecurityList(client, region, listId, nextIngress, nextEgress, cur.etag);

    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'security_list_rule_add',
      accountId: acc.id,
      target: updated.displayName || listId,
      detail: `direction=${dir} ingress=${nextIngress.length} egress=${nextEgress.length}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(annotateSecurityList(updated));
  });

  // DELETE /api/accounts/:id/security-lists/:listId/rules（完整保留 dry_run + 删 22 端口/末条规则告警）
  app.delete('/api/accounts/:id/security-lists/:listId/rules', requireAuth, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      region?: string;
      direction?: string;
      index?: number;
      confirm?: boolean;
      dryRun?: boolean;
      dry_run?: boolean;
    }>(c, true);

    const regionInput = body.region || c.req.query('region') || '';
    const dir = (body.direction || c.req.query('direction') || '').trim().toLowerCase();
    const indexRaw = body.index !== undefined ? body.index : Number(c.req.query('index'));
    const dryRun = isDryRun(c, Boolean(body.dryRun || body.dry_run));

    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'), regionInput);
    const listId = c.req.param('listId').trim();
    if (!listId) throw new ApiHttpError(422, 'invalid_list_id', '缺少安全列表 ID');
    if (dir !== 'ingress' && dir !== 'egress') {
      throw new ApiHttpError(422, 'invalid_direction', 'direction 必须为 ingress 或 egress');
    }
    if (!Number.isInteger(indexRaw) || indexRaw < 0) {
      throw new ApiHttpError(422, 'invalid_index', '必须提供合法的规则 index');
    }

    const cur = await getSecurityList(client, region, listId);
    const ingress = [...(cur.ingressSecurityRules ?? [])];
    const egress = [...(cur.egressSecurityRules ?? [])];

    let deletedIngress: OciIngressSecurityRule | undefined;
    if (dir === 'ingress') {
      if (indexRaw >= ingress.length) {
        throw new ApiHttpError(422, 'index_out_of_range', '入站规则下标越界');
      }
      deletedIngress = ingress.splice(indexRaw, 1)[0];
    } else {
      if (indexRaw >= egress.length) {
        throw new ApiHttpError(422, 'index_out_of_range', '出站规则下标越界');
      }
      egress.splice(indexRaw, 1);
    }

    if (dryRun) {
      const warnings: Array<{ code: string; severity: 'high' | 'medium'; message: string }> = [];
      if (dir === 'ingress' && deletedIngress) {
        if (ingressCoversPort(deletedIngress, 22)) {
          const stillAllowsSsh = ingress.some((r) => ingressCoversPort(r, 22));
          warnings.push({
            code: 'delete_ssh_rule',
            severity: 'high',
            message: stillAllowsSsh
              ? '将删除包含 SSH（22 端口）的入站规则，请确认其余规则仍覆盖当前运维来源网段'
              : '将删除最后一条允许 SSH（22 端口）的入站规则，执行后可能导致无法通过 SSH 连接实例',
          });
        }
        if (ingress.length === 0) {
          warnings.push({
            code: 'last_ingress_rule',
            severity: 'high',
            message: '将删除最后一条入站规则，执行后外部将无法发起任何入站连接',
          });
        }
      } else if (dir === 'egress' && egress.length === 0) {
        warnings.push({
          code: 'last_egress_rule',
          severity: 'high',
          message: '将删除最后一条出站规则，执行后子网内实例将完全断网（无法解析 DNS 或访问外网）',
        });
      }

      return c.json({
        dryRun: true,
        valid: true,
        action: 'delete',
        direction: dir,
        warnings,
        summary: `预检通过：拟删除 1 条${dir === 'ingress' ? '入站' : '出站'}规则（执行后共 ${ingress.length} 条入站、${egress.length} 条出站），检测到 ${warnings.length} 项风险提示`,
        ingressCount: ingress.length,
        egressCount: egress.length,
      });
    }

    await ensureDangerTotp(c);
    const confirmed = c.req.query('confirm') === 'true' || Boolean(body.confirm);
    if (dir === 'egress' && egress.length === 0 && !confirmed) {
      throw new ApiHttpError(400, 'confirm_required', '删除最后一条出站规则将导致断网，请确认后提交');
    }

    const updated = await updateSecurityList(client, region, listId, ingress, egress, cur.etag);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'security_list_rule_delete',
      accountId: acc.id,
      target: updated.displayName || listId,
      detail: `direction=${dir} index=${indexRaw}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(annotateSecurityList(updated));
  });

  app.get('/api/network/rule-templates', requireAuth, (c) => {
    return c.json({ templates: securityRuleTemplates() });
  });

  // Public IPs, Reserved IPs, IPv6 Prefixes, Ensure Network
  app.get('/api/network/public-ips', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveAccountTarget(c);
    const scope = c.req.query('scope') === 'AVAILABILITY_DOMAIN' ? 'AVAILABILITY_DOMAIN' : 'REGION';
    const publicIps = await listPublicIps(client, region, compartmentId, scope);
    return c.json({ publicIps });
  });

  app.get('/api/network/reserved-ips', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveAccountTarget(c);
    const all = await listPublicIps(client, region, compartmentId, 'REGION');
    return c.json({ reservedIps: all.filter((p) => p.lifetime === PUBLIC_IP_RESERVED) });
  });

  app.post('/api/network/reserved-ips', requireAuth, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region, compartmentId } = await resolveAccountTarget(c);
    const body = await parseJsonBody<{ displayName?: string }>(c, true);
    const created = await createPublicIp(client, region, {
      compartmentId,
      lifetime: PUBLIC_IP_RESERVED,
      displayName: body.displayName?.trim() || undefined,
    });
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'reserved_ip_create',
      accountId: acc.id,
      target: created.ipAddress,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(created, 201);
  });

  app.delete('/api/network/reserved-ips/:id', requireAuth, requireDangerTotp, async (c) => {
    const { client, region } = await resolveAccountTarget(c);
    await deletePublicIp(client, region, c.req.param('id').trim());
    return c.json({ ok: true });
  });

  app.post('/api/network/reserved-ips/:id/unbind', requireAuth, requireDangerTotp, async (c) => {
    const { client, region } = await resolveAccountTarget(c);
    const updated = await updatePublicIp(client, region, c.req.param('id').trim(), { privateIpId: '' });
    return c.json(updated);
  });

  app.get('/api/network/ipv6-prefixes', requireAuth, async (c) => {
    const { client, region, compartmentId } = await resolveAccountTarget(c);
    const vcns = await listVcns(client, region, compartmentId);
    const prefixes = vcns.flatMap((v) =>
      (v.ipv6CidrBlocks ?? []).map((cidr) => ({ vcnId: v.id, vcnName: v.displayName, cidr })),
    );
    return c.json({ prefixes });
  });

  app.post('/api/network/ensure', requireAuth, async (c) => {
    const { acc, client, region, compartmentId } = await resolveAccountTarget(c);
    const enableIpv6 = c.req.query('ipv6') === 'true';
    const job = await createJob(c.env, {
      kind: 'network.ensure',
      title: `自动准备公网子网 (${region})`,
      accountId: acc.id,
      status: 'running',
      progress: 20,
    });

    const steps: string[] = [];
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
    } else if (enableIpv6 && (!vcn.ipv6CidrBlocks || vcn.ipv6CidrBlocks.length === 0)) {
      await addVcnIpv6Cidr(client, region, vcn.id);
      steps.push('已为现有 VCN 分配 IPv6 CIDR');
    }

    const igws = await listInternetGateways(client, region, compartmentId, vcn.id);
    let igw = igws[0];
    if (!igw) {
      igw = await createInternetGateway(client, region, compartmentId, vcn.id, 'cfoci-igw');
      steps.push('已创建互联网网关');
    }

    if (vcn.defaultRouteTableId) {
      const rt = await getRouteTable(client, region, vcn.defaultRouteTableId);
      const hasDefaultRoute = (rt.routeRules ?? []).some((r) => r.destination === '0.0.0.0/0');
      if (!hasDefaultRoute) {
        await updateRouteTable(
          client,
          region,
          rt.id,
          [...(rt.routeRules ?? []), { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: igw.id }],
          rt.etag,
        );
        steps.push('已添加默认出网路由 0.0.0.0/0');
      }
    }

    const subnets = await listSubnets(client, region, compartmentId, vcn.id);
    let subnet = subnets.find((s) => !s.prohibitPublicIpOnVnic);
    if (!subnet) {
      subnet = await createSubnet(client, region, {
        compartmentId,
        vcnId: vcn.id,
        cidrBlock: '10.0.0.0/24',
        displayName: 'cfoci-public-subnet',
        prohibitPublicIpOnVnic: false,
      });
      created = true;
      steps.push(`已创建公网子网 ${subnet.displayName}`);
    } else if (enableIpv6 && !subnet.ipv6CidrBlock) {
      await addSubnetIpv6Cidr(client, region, subnet.id).catch(() => undefined);
      steps.push('已为公网子网分配 IPv6 CIDR');
    }

    const result = {
      vcnId: vcn.id,
      vcnName: vcn.displayName,
      subnetId: subnet.id,
      subnetName: subnet.displayName,
      created,
      steps,
    };
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `公网子网 ${subnet.displayName} 已就绪`,
      result,
    }))!;
    return c.json({ job: done }, 202);
  });

  // 实例级网络操作：换 IP、绑定预留 IP、切回临时 IP、解绑 IP、辅助私网 IP、IPv6、附属网卡
  app.post('/api/instances/:id/change-ip', requireAuth, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const job = await createJob(c.env, {
      kind: 'instance.change_ip',
      title: `更换公网 IP（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 30,
    });
    const res = await changeInstancePublicIp(client, inst.region, comp, inst.id, {
      vnicId: c.req.query('vnicId')?.trim() || undefined,
      privateIpId: c.req.query('privateIpId')?.trim() || undefined,
      allowReserved: c.req.query('allowReserved') === 'true',
    });
    if (res.isPrimary && res.isPrimaryVnic) {
      await c.env.DB.prepare('UPDATE instances SET public_ip = ?, synced_at = ? WHERE id = ?')
        .bind(res.newIp, runtimeNowSec(), inst.id)
        .run();
    }
    await publishEvent(c.env, { type: 'instance.network', accountId: acc.id, instanceId: inst.id, data: res });
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已更换公网 IP：${res.oldIp || '-'} → ${res.newIp}`,
      result: res,
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_change_ip',
      accountId: acc.id,
      target: inst.display_name,
      detail: `${res.oldIp || '-'} -> ${res.newIp}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.post('/api/instances/:id/bind-reserved-ip', requireAuth, requireDangerTotp, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const body = await parseJsonBody<{ reservedIpId?: string; vnicId?: string; privateIpId?: string }>(c);
    if (!body.reservedIpId?.trim()) throw new ApiHttpError(400, 'missing_fields', '缺少 reservedIpId');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const job = await createJob(c.env, {
      kind: 'instance.bind_reserved_ip',
      title: `绑定预留 IP（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 40,
    });
    const res = await bindReservedIpToInstance(client, inst.region, comp, inst.id, {
      reservedIpId: body.reservedIpId.trim(),
      vnicId: body.vnicId,
      privateIpId: body.privateIpId,
    });
    if (res.isPrimary) {
      await c.env.DB.prepare('UPDATE instances SET public_ip = ?, synced_at = ? WHERE id = ?')
        .bind(res.newIp, runtimeNowSec(), inst.id)
        .run();
    }
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已绑定预留 IP ${res.newIp}`,
      result: res,
    }))!;
    return c.json({ job: done }, 202);
  });

  app.post('/api/instances/:id/switch-ephemeral-ip', requireAuth, requireDangerTotp, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const body = await parseJsonBody<{ vnicId?: string; privateIpId?: string }>(c, true);
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const job = await createJob(c.env, {
      kind: 'instance.switch_ephemeral_ip',
      title: `切回临时 IP（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 40,
    });
    const res = await changeInstancePublicIp(client, inst.region, comp, inst.id, {
      vnicId: body.vnicId,
      privateIpId: body.privateIpId,
      allowReserved: true,
    });
    if (res.isPrimary) {
      await c.env.DB.prepare('UPDATE instances SET public_ip = ?, synced_at = ? WHERE id = ?')
        .bind(res.newIp, runtimeNowSec(), inst.id)
        .run();
    }
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已切回临时公网 IP ${res.newIp}`,
      result: res,
    }))!;
    return c.json({ job: done }, 202);
  });

  app.post('/api/instances/:id/unassign-ip', requireAuth, requireDangerTotp, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const body = await parseJsonBody<{ vnicId?: string; privateIpId?: string }>(c, true);
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;
    const res = await unassignInstancePublicIp(client, inst.region, comp, inst.id, body);
    if (res.isPrimary) {
      await c.env.DB.prepare("UPDATE instances SET public_ip = '', synced_at = ? WHERE id = ?")
        .bind(runtimeNowSec(), inst.id)
        .run();
    }
    return c.json(res);
  });

  app.post('/api/instances/:id/vnics/:vnicId/private-ips', requireAuth, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const body = await parseJsonBody<{ displayName?: string; ipAddress?: string }>(c, true);
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const vnicId = c.req.param('vnicId').trim();
    const created = await createPrivateIp(client, inst.region, {
      vnicId,
      displayName: body.displayName?.trim() || undefined,
      ipAddress: body.ipAddress?.trim() || undefined,
    });
    return c.json({
      privateIpId: created.id,
      privateIp: created.ipAddress,
      vnicId: created.vnicId,
      displayName: created.displayName,
    }, 201);
  });

  app.delete('/api/instances/:id/vnics/:vnicId/private-ips/:privateIpId', requireAuth, requireDangerTotp, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const privateIpId = c.req.param('privateIpId').trim();

    const pub = await getPublicIpByPrivateIp(client, inst.region, privateIpId).catch(() => null);
    if (pub && pub.lifetime === PUBLIC_IP_RESERVED) {
      await updatePublicIp(client, inst.region, pub.id, { privateIpId: '' });
    }
    await deletePrivateIp(client, inst.region, privateIpId);
    return c.json({
      privateIpId,
      privateIp: '',
      unboundPublicIp: pub?.ipAddress,
      publicIpLifetime: pub?.lifetime,
    });
  });

  const addIpv6Handler = async (c: OpsContext, vnicIdOverride?: string) => {
    const inst = await getInstanceRow(c.env.DB, (c.req.param('id') ?? '').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    let vnicId = vnicIdOverride?.trim() || inst.vnic_id;
    if (!vnicId) {
      const atts = await listVnicAttachments(client, inst.region, comp, inst.id);
      vnicId = atts.find((a) => a.lifecycleState === 'ATTACHED')?.vnicId ?? '';
    }
    if (!vnicId) throw new ApiHttpError(422, 'vnic_not_found', '未找到实例已挂载网卡');

    const job = await createJob(c.env, {
      kind: 'instance.enable_ipv6',
      title: `分配 IPv6 地址（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 40,
    });
    const created = await createIpv6(client, inst.region, vnicId);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已分配 IPv6 ${created.ipAddress}`,
      result: { address: created.ipAddress, steps: [`已为网卡 ${vnicId} 分配 IPv6 ${created.ipAddress}`] },
    }))!;
    return c.json({ job: done }, 202);
  };
  app.post('/api/instances/:id/enable-ipv6', requireAuth, requireDangerTotp, (c) => addIpv6Handler(c));
  app.post('/api/instances/:id/ipv6', requireAuth, requireDangerTotp, (c) => addIpv6Handler(c));
  app.post('/api/instances/:id/vnics/:vnicId/ipv6', requireAuth, requireDangerTotp, (c) =>
    addIpv6Handler(c, c.req.param('vnicId')),
  );

  app.delete('/api/instances/:id/ipv6', requireAuth, requireDangerTotp, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const address = (c.req.query('address') ?? '').trim();
    if (!address) throw new ApiHttpError(400, 'missing_fields', '缺少 address 参数');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const atts = await listVnicAttachments(client, inst.region, comp, inst.id);
    let targetId = '';
    for (const att of atts) {
      if (!att.vnicId) continue;
      const list = await listIpv6s(client, inst.region, att.vnicId).catch(() => []);
      const hit = list.find((x) => x.ipAddress === address);
      if (hit) {
        targetId = hit.id;
        break;
      }
    }
    if (!targetId) throw new ApiHttpError(404, 'not_found', `未找到 IPv6 地址 ${address}`);

    const job = await createJob(c.env, {
      kind: 'instance.remove_ipv6',
      title: `移除 IPv6（${address}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 50,
    });
    await deleteIpv6(client, inst.region, targetId);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已删除 IPv6 ${address}`,
    }))!;
    return c.json({ job: done });
  });

  app.post('/api/instances/:id/vnics', requireAuth, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const body = await parseJsonBody<{
      subnetId?: string;
      displayName?: string;
      assignPublicIp?: boolean;
      assignIpv6?: boolean;
    }>(c);
    if (!body.subnetId?.trim()) throw new ApiHttpError(400, 'missing_fields', '缺少 subnetId');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);

    const job = await createJob(c.env, {
      kind: 'instance.attach_vnic',
      title: `附加辅助网卡（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 40,
    });
    const att = await attachVnic(
      client,
      inst.region,
      inst.id,
      {
        subnetId: body.subnetId.trim(),
        assignPublicIp: Boolean(body.assignPublicIp),
        assignIpv6Ip: Boolean(body.assignIpv6),
        displayName: body.displayName?.trim() || undefined,
      },
      body.displayName?.trim() || undefined,
    );
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '辅助网卡附加请求已提交',
      result: { attachmentId: att.id, state: att.lifecycleState },
    }))!;
    return c.json({ job: done }, 202);
  });

  app.delete('/api/instances/:id/vnics/:attachmentId', requireAuth, requireDangerTotp, async (c) => {
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const box = await resolveCryptoBox(c.env);
    const client = await buildOciClientForAccount(c.env, box, acc);
    const attachmentId = c.req.param('attachmentId').trim();

    const job = await createJob(c.env, {
      kind: 'instance.detach_vnic',
      title: `分离辅助网卡（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 50,
    });
    await detachVnic(client, inst.region, attachmentId);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '辅助网卡已分离',
    }))!;
    return c.json({ job: done }, 202);
  });
}
