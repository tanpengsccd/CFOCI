import { invalidateWorkspace } from './workspace';
import type { Hono } from 'hono';
import {
  ALLOW_ALL_INGRESS_RULE, checkVersion, normalizeEgress, normalizeIngress, publicAllKey, replacementRules, rulesVersion, type RuleVersion,
} from './securityRules';
import { assertOwned, guardedOci, writeRegion } from './resourceGuard';
import { writeAudit } from '../db';
import {
  ApiHttpError,
  ensureDangerTotp,
  getClientIp,
  parseJsonBody,
  requireAdmin,
  requireAuth,
  requireDangerTotp,
  resolveCryptoBox,
  type OpsAppEnv,
  type OpsContext,
} from '../middleware';
import {
  PUBLIC_IP_RESERVED,
  SubrequestBudget,
  attachVnic,
  createPrivateIp,
  createPublicIp,
  deleteIpv6,
  deletePrivateIp,
  deletePublicIp,
  deleteSubnet,
  deleteVcn,
  detachVnic,
  getPublicIpByPrivateIp,
  getSecurityList,
  getVnic,
  listIpv6s,
  listPublicIps,
  listSecurityLists,
  listSubnets,
  listVcns,
  listVnicAttachments,
  normalizeRegion,
  updatePublicIp,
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
  securityRuleTemplates,
  unassignInstancePublicIp,
} from '../services/instancesvc';
import { createJob, publishEvent, updateJob, type JobStepDTO } from '../services/jobsvc';
import {
  IPV6_ASSIGN_CONCURRENCY,
  IPV6_ASSIGN_SUBREQUEST_BUDGET,
  IPV6_STEP_TIMEOUT_MS,
  Ipv6ProvisionError,
  assignInstanceIpv6,
  ensureExistingSubnetIpv6Ready,
  ensurePublicSubnet,
  mergeIpv6Csv,
  removeIpv6Csv,
  sameIpv6Address,
  toIpv6ProvisionError,
} from '../services/networksvc';
import { getRuntimeIpv6PollDelayMs, runtimeNowSec } from '../services/runtime';

async function resolveAccountTarget(
  c: OpsContext,
  accountIdOverride?: string,
  regionOverride?: string,
  clientOpts?: Parameters<typeof buildOciClientForAccount>[3],
) {
  const accountId = (accountIdOverride ?? c.req.query('accountId') ?? '').trim();
  if (!accountId) throw new ApiHttpError(400, 'missing_account', '缺少 accountId 参数');
  const acc = await getAccountRow(c.env.DB, accountId);
  if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
  const box = await resolveCryptoBox(c.env);
  const client = await buildOciClientForAccount(c.env, box, acc, clientOpts);
  const region = normalizeRegion(regionOverride || c.req.query('region') || '') || acc.default_region;
  return { acc, client, region, compartmentId: acc.compartment_ocid || acc.tenancy_ocid };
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

  app.delete('/api/accounts/:id/vcns/:vcnId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'));
    const vcnId = c.req.param('vcnId').trim();
    await deleteVcn(client, region, vcnId);
    await invalidateWorkspace(c.env.DB, acc.id);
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

  app.delete('/api/accounts/:id/subnets/:subnetId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'));
    const subnetId = c.req.param('subnetId').trim();
    await deleteSubnet(client, region, subnetId);
    await invalidateWorkspace(c.env.DB, acc.id);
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

  app.put('/api/network/security-lists/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c);
    const body = await parseJsonBody<{
      expectedEtag?: string;
      expectedRulesVersion?: string;
      ingress?: OciIngressSecurityRule[];
      egress?: OciEgressSecurityRule[];
      confirm?: boolean;
      dryRun?: boolean;
      dry_run?: boolean;
    }>(c);
    const dryRun = isDryRun(c, Boolean(body.dryRun || body.dry_run));
    writeRegion(acc, c.req.query('region'));
    const id = c.req.param('id').trim();
    const current = await guardedOci(getSecurityList(client, region, id));
    assertOwned(acc, id, current);
    await checkVersion(current, body, c.req.header('If-Match'), { requireAnchor: !dryRun });
    const { ingress, egress } = replacementRules(current, body);
    const dangerous = ingress.filter(isAllowAllIngressRule).length;
    const confirmed = c.req.query('confirm') === 'true' || body.confirm === true;
    if (dryRun) return c.json({
      dryRun: true, valid: true, expectedEtag: current.etag, ingressCount: ingress.length, egressCount: egress.length,
      confirmRequired: dangerous > 0 || !egress.length,
    });
    if ((dangerous > 0 || !egress.length) && !confirmed) {
      throw new ApiHttpError(400, 'confirm_required', dangerous > 0
        ? '检测到向全网放行所有端口的高危规则，请确认后提交'
        : '出站规则为空将导致子网实例无法访问外网，请确认后提交');
    }
    const updated = await guardedOci(updateSecurityList(client, region, id, ingress, egress, current.etag));
    await invalidateWorkspace(c.env.DB, acc.id);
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
  app.post('/api/accounts/:id/security-lists/:listId/rules', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      region?: string;
      direction?: string;
      preset?: string;
      ingressRule?: OciIngressSecurityRule;
      egressRule?: OciEgressSecurityRule;
      confirm?: boolean;
      dryRun?: boolean;
      dry_run?: boolean;
      expectedEtag?: string;
      expectedRulesVersion?: string;
    }>(c);

    const dryRun = isDryRun(c, Boolean(body.dryRun || body.dry_run));
    const { acc, client, region } = await resolveAccountTarget(c, c.req.param('id'), body.region);
    const listId = c.req.param('listId').trim();
    if (!listId) throw new ApiHttpError(422, 'invalid_list_id', '缺少安全列表 ID');

    const preset = (body.preset ?? '').trim().toLowerCase();
    if (preset) {
      if (body.ingressRule !== undefined || body.egressRule !== undefined) {
        throw new ApiHttpError(
          422,
          'conflicting_rule_input',
          '不能同时提供 preset 与自定义 ingressRule/egressRule',
        );
      }
      if (preset !== 'allow_all_in' && preset !== 'allow_all_ingress') {
        throw new ApiHttpError(422, 'invalid_preset', '不支持的安全规则预设，当前仅支持 allow_all_in');
      }
      if (!body.direction) body.direction = 'ingress';
      if (body.direction.trim().toLowerCase() !== 'ingress') {
        throw new ApiHttpError(422, 'invalid_direction', 'allow_all_in 预设仅可用于 ingress 入站方向');
      }
      body.ingressRule = { ...ALLOW_ALL_INGRESS_RULE };
    }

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
      body.ingressRule = normalizeIngress(body.ingressRule);
    } else {
      if (!body.egressRule) throw new ApiHttpError(422, 'missing_rule', 'egress 方向必须提供 egressRule');
      body.egressRule = normalizeEgress(body.egressRule);
    }
    writeRegion(acc, body.region || c.req.query('region'));
    const cur = await guardedOci(getSecurityList(client, region, listId));
    assertOwned(acc, listId, cur);
    await checkVersion(cur, body, c.req.header('If-Match'), { requireAnchor: !dryRun });
    const curIngress = cur.ingressSecurityRules;
    const curEgress = cur.egressSecurityRules;
    const key = dir === 'ingress' && publicAllKey(body.ingressRule!);
    const unchanged = !!key && curIngress.some(r => publicAllKey(r) === key);

    if (dryRun) {
      const warnings: Array<{ code: string; severity: 'high' | 'medium'; message: string }> = [];
      let ingressCount = curIngress.length;
      let egressCount = curEgress.length;
      if (dir === 'ingress') {
        if (!unchanged) ingressCount++;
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
        if (key ? unchanged : curIngress.some((r) => sameIngress(r, rule))) {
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
        expectedEtag: cur.etag,
        rulesVersion: await rulesVersion(cur),
        valid: true,
        action: 'add',
        unchanged,
        direction: dir,
        warnings,
        summary: `预检通过：拟新增 ${unchanged ? 0 : 1} 条${dir === 'ingress' ? '入站' : '出站'}规则（执行后共 ${ingressCount} 条入站、${egressCount} 条出站），检测到 ${warnings.length} 项风险提示`,
        ingressCount,
        egressCount,
      });
    }

    await ensureDangerTotp(c);
    const confirmed = c.req.query('confirm') === 'true' || body.confirm === true;
    if (dir === 'ingress' && isAllowAllIngressRule(body.ingressRule!) && !confirmed) {
      throw new ApiHttpError(400, 'confirm_required', '向全网开放全部端口的高危规则需要显式确认');
    }

    if (unchanged) return c.json({ ...await versionedList(cur), unchanged });
    const nextIngress = dir === 'ingress' ? [...curIngress, body.ingressRule!] : curIngress;
    const nextEgress = dir === 'egress' ? [...curEgress, body.egressRule!] : curEgress;
    const updated = await guardedOci(updateSecurityList(client, region, listId, nextIngress, nextEgress, cur.etag));

    await invalidateWorkspace(c.env.DB, acc.id);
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
    return c.json({ ...await versionedList(updated), unchanged });
  });

  // DELETE /api/accounts/:id/security-lists/:listId/rules（完整保留 dry_run + 删 22 端口/末条规则告警与强制版本锚点）
  app.delete('/api/accounts/:id/security-lists/:listId/rules', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const body = await parseJsonBody<{
      region?: string;
      direction?: string;
      index?: number;
      confirm?: boolean;
      dryRun?: boolean;
      dry_run?: boolean;
      expectedEtag?: string;
      expectedRulesVersion?: string;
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

    writeRegion(acc, regionInput || undefined);
    const cur = await guardedOci(getSecurityList(client, region, listId));
    assertOwned(acc, listId, cur);
    const versionExpected: RuleVersion = {
      expectedEtag: body.expectedEtag ?? c.req.query('expectedEtag'),
      expectedRulesVersion: body.expectedRulesVersion ?? c.req.query('expectedRulesVersion'),
    };
    await checkVersion(cur, versionExpected, c.req.header('If-Match'), { requireAnchor: !dryRun });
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

    const deletingLastSsh =
      dir === 'ingress' &&
      Boolean(deletedIngress && ingressCoversPort(deletedIngress, 22)) &&
      !ingress.some((r) => ingressCoversPort(r, 22));
    const deletingLastIngress = dir === 'ingress' && ingress.length === 0;
    const deletingLastEgress = dir === 'egress' && egress.length === 0;

    if (dryRun) {
      const warnings: Array<{ code: string; severity: 'high' | 'medium'; message: string }> = [];
      if (dir === 'ingress' && deletedIngress) {
        if (ingressCoversPort(deletedIngress, 22)) {
          warnings.push({
            code: 'delete_ssh_rule',
            severity: 'high',
            message: !deletingLastSsh
              ? '将删除包含 SSH（22 端口）的入站规则，请确认其余规则仍覆盖当前运维来源网段'
              : '将删除最后一条允许 SSH（22 端口）的入站规则，执行后可能导致无法通过 SSH 连接实例',
          });
        }
        if (deletingLastIngress) {
          warnings.push({
            code: 'last_ingress_rule',
            severity: 'high',
            message: '将删除最后一条入站规则，执行后外部将无法发起任何入站连接',
          });
        }
      } else if (deletingLastEgress) {
        warnings.push({
          code: 'last_egress_rule',
          severity: 'high',
          message: '将删除最后一条出站规则，执行后子网内实例将完全断网（无法解析 DNS 或访问外网）',
        });
      }

      return c.json({
        dryRun: true,
        expectedEtag: cur.etag,
        rulesVersion: await rulesVersion(cur),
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
    const confirmed = c.req.query('confirm') === 'true' || body.confirm === true;
    if (!confirmed) {
      if (deletingLastEgress) {
        throw new ApiHttpError(400, 'confirm_required', '删除最后一条出站规则将导致断网，请确认后提交');
      }
      if (deletingLastIngress) {
        throw new ApiHttpError(400, 'confirm_required', '删除最后一条入站规则将阻断全部外部入站连接，请确认后提交');
      }
      if (deletingLastSsh) {
        throw new ApiHttpError(400, 'confirm_required', '删除最后一条覆盖 SSH（22 端口）的入站规则可能导致失联，请确认后提交');
      }
    }

    const updated = await guardedOci(updateSecurityList(client, region, listId, ingress, egress, cur.etag));
    await invalidateWorkspace(c.env.DB, acc.id);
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
    return c.json(await versionedList(updated));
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

  app.post('/api/network/reserved-ips', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region, compartmentId } = await resolveAccountTarget(c);
    const body = await parseJsonBody<{ displayName?: string }>(c, true);
    const created = await createPublicIp(client, region, {
      compartmentId,
      lifetime: PUBLIC_IP_RESERVED,
      displayName: body.displayName?.trim() || undefined,
    });
    await invalidateWorkspace(c.env.DB, acc.id);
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

  app.delete('/api/network/reserved-ips/:id', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c);
    const ipId = c.req.param('id').trim();
    await deletePublicIp(client, region, ipId);
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'reserved_ip_delete',
      accountId: acc.id,
      target: ipId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ ok: true });
  });

  app.post('/api/network/reserved-ips/:id/unbind', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const { acc, client, region } = await resolveAccountTarget(c);
    const ipId = c.req.param('id').trim();
    const updated = await updatePublicIp(client, region, ipId, { privateIpId: '' });
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'reserved_ip_unbind',
      accountId: acc.id,
      target: updated.ipAddress || ipId,
      detail: `region=${region}`,
      ip: getClientIp(c),
      result: 'ok',
    });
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

  app.post('/api/network/ensure', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
    const budget = new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
    const { acc, client, region, compartmentId } = await resolveAccountTarget(c, undefined, undefined, {
      subrequestBudget: budget,
      maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
      maxRetries: 0,
      timeoutMs: IPV6_STEP_TIMEOUT_MS,
    });
    const enableIpv6 = c.req.query('ipv6') === 'true';
    const job = await createJob(c.env, {
      kind: 'network.ensure',
      title: `自动准备公网子网 (${region})`,
      accountId: acc.id,
      status: 'running',
      progress: 20,
      budget,
    });

    try {
      const result = await ensurePublicSubnet(client, region, compartmentId, enableIpv6, {
        budget,
        timeoutMs: IPV6_STEP_TIMEOUT_MS,
      });
      await invalidateWorkspace(c.env.DB, acc.id);
      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        summary: `公网子网 ${result.subnetName} 已就绪`,
        result,
        budget,
      }))!;
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'network_ensure',
        accountId: acc.id,
        target: result.subnetId,
        detail: `region=${region} created=${result.created} ipv6=${enableIpv6}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ job: done }, 202);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await updateJob(c.env, job.id, {
        status: 'failed',
        progress: 100,
        summary: '准备公网子网失败',
        error: errMsg,
        budget,
      }).catch(() => undefined);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'network_ensure',
        accountId: acc.id,
        target: region,
        detail: errMsg,
        ip: getClientIp(c),
        result: 'fail',
      }).catch(() => undefined);
      throw err;
    }
  });

  // 实例级网络操作：换 IP、绑定预留 IP、切回临时 IP、解绑 IP、辅助私网 IP、IPv6、附属网卡
  app.post('/api/instances/:id/change-ip', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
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
    await invalidateWorkspace(c.env.DB, acc.id);
    await publishEvent(c.env, {
      type: 'instance.network',
      accountId: acc.id,
      instanceId: inst.id,
      state: 'IP_CHANGED',
      data: res,
    });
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

  app.post('/api/instances/:id/bind-reserved-ip', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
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
    await invalidateWorkspace(c.env.DB, acc.id);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已绑定预留 IP ${res.newIp}`,
      result: res,
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_bind_reserved_ip',
      accountId: acc.id,
      target: inst.display_name,
      detail: `${res.oldIp || '-'} -> ${res.newIp}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.post('/api/instances/:id/switch-ephemeral-ip', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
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
    await invalidateWorkspace(c.env.DB, acc.id);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: `已切回临时公网 IP ${res.newIp}`,
      result: res,
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_switch_ephemeral_ip',
      accountId: acc.id,
      target: inst.display_name,
      detail: `${res.oldIp || '-'} -> ${res.newIp}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });

  app.post('/api/instances/:id/unassign-ip', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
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
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_unassign_ip',
      accountId: acc.id,
      target: inst.display_name,
      detail: `oldIp=${res.oldIp} lifetime=${res.lifetime}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json(res);
  });

  app.post('/api/instances/:id/vnics/:vnicId/private-ips', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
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
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'private_ip_create',
      accountId: acc.id,
      target: inst.display_name,
      detail: `vnic=${vnicId} ip=${created.ipAddress}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({
      privateIpId: created.id,
      privateIp: created.ipAddress,
      vnicId: created.vnicId,
      displayName: created.displayName,
    }, 201);
  });

  app.delete('/api/instances/:id/vnics/:vnicId/private-ips/:privateIpId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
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
    await invalidateWorkspace(c.env.DB, acc.id);
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'private_ip_delete',
      accountId: acc.id,
      target: inst.display_name,
      detail: `privateIpId=${privateIpId}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({
      privateIpId,
      privateIp: '',
      unboundPublicIp: pub?.ipAddress,
      publicIpLifetime: pub?.lifetime,
    });
  });

  const addIpv6Handler = async (c: OpsContext, vnicIdOverride?: string) => {
    const user = c.get('user')!;
    const inst = await getInstanceRow(c.env.DB, (c.req.param('id') ?? '').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const body = await parseJsonBody<{
      ipv6SubnetCidr?: string;
      ipAddress?: string;
      displayName?: string;
    }>(c, true);
    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      subrequestBudget: budget,
      maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
      maxRetries: 0,
      timeoutMs: IPV6_STEP_TIMEOUT_MS,
    });
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const job = await createJob(c.env, {
      kind: 'instance.enable_ipv6',
      title: `分配 IPv6 地址（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 20,
      budget,
    });

    try {
      const res = await assignInstanceIpv6({
        client,
        region: inst.region,
        instanceId: inst.id,
        compartmentId: comp,
        vnicId: vnicIdOverride?.trim() || undefined,
        cachedVnicId: vnicIdOverride?.trim() ? undefined : inst.vnic_id || undefined,
        ipv6SubnetCidr: body.ipv6SubnetCidr?.trim() || undefined,
        ipAddress: body.ipAddress?.trim() || undefined,
        displayName: body.displayName?.trim() || undefined,
        budget,
        pollDelayMs: getRuntimeIpv6PollDelayMs(),
      });

      const now = runtimeNowSec();
      if (res.isPrimaryVnic) {
        const nextIpv6 = mergeIpv6Csv(inst.ipv6, res.existingIpv6Addresses, res.address);
        await c.env.DB.prepare(
          `UPDATE instances
           SET ipv6 = ?,
               vnic_id = ?,
               subnet_id = ?,
               synced_at = ?
           WHERE id = ?`,
        )
          .bind(nextIpv6, res.vnicId, res.subnetId, now, inst.id)
          .run();
      } else {
        const nextSecondary = mergeIpv6Csv(inst.secondary_ipv6, [], res.address);
        await c.env.DB.prepare('UPDATE instances SET secondary_ipv6 = ?, synced_at = ? WHERE id = ?')
          .bind(nextSecondary, now, inst.id)
          .run();
      }

      await invalidateWorkspace(c.env.DB, acc.id);
      await publishEvent(
        c.env,
        {
          type: 'instance.network',
          accountId: acc.id,
          instanceId: inst.id,
          state: 'IPV6_ASSIGNED',
          data: {
            address: res.address,
            vnicId: res.vnicId,
            subnetIpv6Cidr: res.subnetIpv6Cidr,
          },
        },
        { budget },
      );

      const stepDtos: JobStepDTO[] = res.steps.map((text) => ({
        at: new Date(now * 1000).toISOString(),
        text,
      }));
      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        steps: stepDtos,
        summary: res.osHint,
        result: {
          address: res.address,
          ipv6Id: res.ipv6Id,
          vnicId: res.vnicId,
          subnetId: res.subnetId,
          vcnId: res.vcnId,
          vcnIpv6Cidr: res.vcnIpv6Cidr,
          subnetIpv6Cidr: res.subnetIpv6Cidr,
          ...(res.vcnWorkRequestId ? { vcnWorkRequestId: res.vcnWorkRequestId } : {}),
          ...(res.subnetWorkRequestId ? { subnetWorkRequestId: res.subnetWorkRequestId } : {}),
          steps: res.steps,
          ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
          osHint: res.osHint,
          subrequestsUsed: res.subrequestsUsed,
        },
        budget,
      }))!;

      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_enable_ipv6',
        accountId: acc.id,
        target: inst.display_name,
        detail: `vnic=${res.vnicId} ipv6=${res.address} subnetCidr=${res.subnetIpv6Cidr}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ job: done }, 202);
    } catch (err) {
      const ipv6Err = toIpv6ProvisionError('create_ipv6', err, {
        completedSteps: [],
        warnings: [],
        mutatedCloudState: false,
      }).withJobId(job.id);

      if (ipv6Err.partialProgress.mutatedCloudState) {
        await invalidateWorkspace(c.env.DB, acc.id).catch(() => undefined);
      }

      const failAtIso = new Date(runtimeNowSec() * 1000).toISOString();
      const failSteps: JobStepDTO[] = [
        ...ipv6Err.partialProgress.completedSteps.map((text) => ({ at: failAtIso, text })),
        {
          at: failAtIso,
          text: `${ipv6Err.stepLabel}失败：${ipv6Err.ociMessage || ipv6Err.detailMessage || ipv6Err.message}`,
        },
      ];

      await updateJob(c.env, job.id, {
        status: 'failed',
        progress: 100,
        steps: failSteps,
        summary: `${ipv6Err.stepLabel}失败`,
        error: ipv6Err.message,
        result: {
          step: ipv6Err.step,
          stepLabel: ipv6Err.stepLabel,
          ociCode: ipv6Err.ociCode,
          ociStatus: ipv6Err.ociStatus,
          ociMessage: ipv6Err.ociMessage,
          hint: ipv6Err.hint,
          ...(ipv6Err.partialProgress.vcnWorkRequestId
            ? { vcnWorkRequestId: ipv6Err.partialProgress.vcnWorkRequestId }
            : {}),
          ...(ipv6Err.partialProgress.subnetWorkRequestId
            ? { subnetWorkRequestId: ipv6Err.partialProgress.subnetWorkRequestId }
            : {}),
          partialProgress: ipv6Err.partialProgress,
        },
        budget,
      }).catch(() => undefined);

      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_enable_ipv6',
        accountId: acc.id,
        target: inst.display_name,
        detail: `step=${ipv6Err.step} ociCode=${ipv6Err.ociCode ?? ''} ${ipv6Err.ociMessage ?? ipv6Err.message}`,
        ip: getClientIp(c),
        result: 'fail',
      }).catch(() => undefined);

      throw ipv6Err;
    }
  };
  app.post('/api/instances/:id/enable-ipv6', requireAuth, requireAdmin, requireDangerTotp, (c) => addIpv6Handler(c));
  app.post('/api/instances/:id/ipv6', requireAuth, requireAdmin, requireDangerTotp, (c) => addIpv6Handler(c));
  app.post('/api/instances/:id/vnics/:vnicId/ipv6', requireAuth, requireAdmin, requireDangerTotp, (c) =>
    addIpv6Handler(c, c.req.param('vnicId')),
  );

  app.delete('/api/instances/:id/ipv6', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
    const inst = await getInstanceRow(c.env.DB, c.req.param('id').trim());
    if (!inst) throw new ApiHttpError(404, 'not_found', '实例不存在');
    const acc = await getAccountRow(c.env.DB, inst.account_id);
    if (!acc) throw new ApiHttpError(404, 'not_found', '账号不存在');
    const address = (c.req.query('address') ?? '').trim();
    if (!address) throw new ApiHttpError(400, 'missing_fields', '缺少 address 参数');
    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(24);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      subrequestBudget: budget,
      maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
      maxRetries: 0,
      timeoutMs: IPV6_STEP_TIMEOUT_MS,
    });
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const atts = await listVnicAttachments(client, inst.region, comp, inst.id);
    let targetId = '';
    let matchedVnicId = '';
    let budgetExhausted = false;
    let listErr: unknown = null;
    for (const att of atts) {
      if (att.lifecycleState !== 'ATTACHED' || !att.vnicId) continue;
      if (!budget.canSpend(3)) {
        budgetExhausted = true;
        break;
      }
      let list: Awaited<ReturnType<typeof listIpv6s>>;
      try {
        list = await listIpv6s(client, inst.region, att.vnicId);
      } catch (err) {
        if (!listErr) listErr = err;
        continue;
      }
      const hit = list.find((x) => sameIpv6Address(x.ipAddress, address));
      if (hit) {
        targetId = hit.id;
        matchedVnicId = att.vnicId;
        break;
      }
    }
    if (!targetId) {
      if (budgetExhausted) {
        throw new ApiHttpError(
          503,
          'subrequest_budget_exceeded',
          'Workers 子请求预算余量不足，请稍后重试移除 IPv6',
        );
      }
      if (listErr) {
        throw listErr;
      }
      throw new ApiHttpError(404, 'not_found', `未找到 IPv6 地址 ${address}`);
    }
    if (!budget.canSpend(2)) {
      throw new ApiHttpError(
        503,
        'subrequest_budget_exceeded',
        'Workers 子请求预算余量不足，请稍后重试移除 IPv6',
      );
    }

    const job = await createJob(c.env, {
      kind: 'instance.remove_ipv6',
      title: `移除 IPv6（${address}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 50,
      budget,
    });
    try {
      await deleteIpv6(client, inst.region, targetId);
      const now = runtimeNowSec();
      const nextIpv6 = removeIpv6Csv(inst.ipv6, address);
      const nextSecondary = removeIpv6Csv(inst.secondary_ipv6, address);
      await c.env.DB.prepare(
        'UPDATE instances SET ipv6 = ?, secondary_ipv6 = ?, synced_at = ? WHERE id = ?',
      )
        .bind(nextIpv6, nextSecondary, now, inst.id)
        .run();
      await invalidateWorkspace(c.env.DB, acc.id);
      await publishEvent(
        c.env,
        {
          type: 'instance.network',
          accountId: acc.id,
          instanceId: inst.id,
          state: 'IPV6_REMOVED',
          data: {
            address,
            vnicId: matchedVnicId,
            ipv6Id: targetId,
          },
        },
        { budget },
      );
      const delStepIso = new Date(now * 1000).toISOString();
      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        steps: [
          { at: delStepIso, text: `已定位网卡 ${matchedVnicId} 上的目标 IPv6（${address}）` },
          { at: delStepIso, text: `已从 OCI 删除 IPv6 ${address} 并同步实例记录与工作台缓存` },
        ],
        summary: `已删除 IPv6 ${address}`,
        budget,
      }))!;
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_remove_ipv6',
        accountId: acc.id,
        target: inst.display_name,
        detail: `ipv6=${address}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ job: done });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await updateJob(c.env, job.id, {
        status: 'failed',
        progress: 100,
        summary: `移除 IPv6 失败`,
        error: errMsg,
        budget,
      }).catch(() => undefined);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_remove_ipv6',
        accountId: acc.id,
        target: inst.display_name,
        detail: `ipv6=${address} err=${errMsg}`,
        ip: getClientIp(c),
        result: 'fail',
      }).catch(() => undefined);
      throw err;
    }
  });

  app.post('/api/instances/:id/vnics', requireAuth, requireAdmin, async (c) => {
    const user = c.get('user')!;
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
    const subnetId = body.subnetId?.trim() || '';
    if (!subnetId) throw new ApiHttpError(400, 'missing_fields', '缺少 subnetId');
    const box = await resolveCryptoBox(c.env);
    const budget = new SubrequestBudget(IPV6_ASSIGN_SUBREQUEST_BUDGET);
    const client = await buildOciClientForAccount(c.env, box, acc, {
      subrequestBudget: budget,
      maxConcurrency: IPV6_ASSIGN_CONCURRENCY,
      maxRetries: 0,
      timeoutMs: IPV6_STEP_TIMEOUT_MS,
    });
    const comp = inst.compartment_id || acc.compartment_ocid || acc.tenancy_ocid;

    const job = await createJob(c.env, {
      kind: 'instance.attach_vnic',
      title: `附加辅助网卡（${inst.display_name}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 25,
      budget,
    });

    try {
      const steps: string[] = [];
      const warnings: string[] = [];
      let readyIpv6: Awaited<ReturnType<typeof ensureExistingSubnetIpv6Ready>> | null = null;
      if (Boolean(body.assignIpv6)) {
        readyIpv6 = await ensureExistingSubnetIpv6Ready(client, inst.region, subnetId, {
          fallbackCompartmentId: comp,
          budget,
          reserveBudgetForCaller: 4,
          pollDelayMs: getRuntimeIpv6PollDelayMs(),
          configureRouteAndSecurity: true,
          autoCreateIgw: false,
        });
        steps.push(...readyIpv6.progress.completedSteps);
        warnings.push(...readyIpv6.progress.warnings);
      }

      const att = await attachVnic(
        client,
        inst.region,
        inst.id,
        {
          subnetId,
          assignPublicIp: Boolean(body.assignPublicIp),
          assignIpv6Ip: Boolean(body.assignIpv6),
          displayName: body.displayName?.trim() || undefined,
        },
        body.displayName?.trim() || undefined,
      );
      steps.push(`已提交附加辅助网卡请求（attachment=${att.id}，state=${att.lifecycleState}）`);

      // 勾选 IPv6 且附加后已拿到 vnicId 时，尽力同步读取已分配的辅助网卡 IPv6 回写 D1
      const now = runtimeNowSec();
      const assignedSecondaryIpv6: string[] = [];
      if (Boolean(body.assignIpv6) && att.vnicId && budget.canSpend(3)) {
        const attachedVnic = await getVnic(client, inst.region, att.vnicId).catch(() => null);
        for (const addr of attachedVnic?.ipv6Addresses ?? []) {
          const clean = addr.trim();
          if (clean) assignedSecondaryIpv6.push(clean);
        }
        if (assignedSecondaryIpv6.length > 0) {
          let nextSecondary = inst.secondary_ipv6 || '';
          for (const addr of assignedSecondaryIpv6) {
            nextSecondary = mergeIpv6Csv(nextSecondary, [], addr);
          }
          await c.env.DB.prepare('UPDATE instances SET secondary_ipv6 = ?, synced_at = ? WHERE id = ?')
            .bind(nextSecondary, now, inst.id)
            .run();
          steps.push(`已同步辅助网卡 IPv6 至本地记录：${assignedSecondaryIpv6.join(', ')}`);
        }
      }

      await invalidateWorkspace(c.env.DB, acc.id);
      await publishEvent(
        c.env,
        {
          type: 'instance.network',
          accountId: acc.id,
          instanceId: inst.id,
          state: att.lifecycleState || 'ATTACHING',
          data: {
            attachmentId: att.id,
            vnicId: att.vnicId,
            ...(assignedSecondaryIpv6.length > 0 ? { ipv6: assignedSecondaryIpv6 } : {}),
          },
        },
        { budget },
      );

      const stepIso = new Date(now * 1000).toISOString();
      const done = (await updateJob(c.env, job.id, {
        status: 'succeeded',
        progress: 100,
        steps: steps.map((text) => ({ at: stepIso, text })),
        summary: '辅助网卡附加请求已提交',
        result: {
          attachmentId: att.id,
          state: att.lifecycleState,
          ...(att.vnicId ? { vnicId: att.vnicId } : {}),
          ...(readyIpv6
            ? {
                vcnId: readyIpv6.vcn.id,
                subnetId: readyIpv6.subnet.id,
                vcnIpv6Cidr: readyIpv6.vcnIpv6Cidrs[0] ?? '',
                subnetIpv6Cidr: readyIpv6.selectedSubnetCidr,
                ...(readyIpv6.progress.vcnWorkRequestId
                  ? { vcnWorkRequestId: readyIpv6.progress.vcnWorkRequestId }
                  : {}),
                ...(readyIpv6.progress.subnetWorkRequestId
                  ? { subnetWorkRequestId: readyIpv6.progress.subnetWorkRequestId }
                  : {}),
                steps,
              }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(assignedSecondaryIpv6.length > 0 ? { ipv6: assignedSecondaryIpv6 } : {}),
        },
        budget,
      }))!;
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_attach_vnic',
        accountId: acc.id,
        target: inst.display_name,
        detail: `subnet=${subnetId} attId=${att.id} ipv6=${Boolean(body.assignIpv6)}`,
        ip: getClientIp(c),
        result: 'ok',
      });
      return c.json({ job: done }, 202);
    } catch (err) {
      const failAtIso = new Date(runtimeNowSec() * 1000).toISOString();
      if (err instanceof Ipv6ProvisionError) {
        const ipv6Err = err.withJobId(job.id);
        if (ipv6Err.partialProgress.mutatedCloudState) {
          await invalidateWorkspace(c.env.DB, acc.id).catch(() => undefined);
        }
        await updateJob(c.env, job.id, {
          status: 'failed',
          progress: 100,
          steps: [
            ...ipv6Err.partialProgress.completedSteps.map((text) => ({ at: failAtIso, text })),
            {
              at: failAtIso,
              text: `${ipv6Err.stepLabel}失败：${ipv6Err.ociMessage || ipv6Err.detailMessage || ipv6Err.message}`,
            },
          ],
          summary: `附加辅助网卡（${ipv6Err.stepLabel}）失败`,
          error: ipv6Err.message,
          result: {
            step: ipv6Err.step,
            stepLabel: ipv6Err.stepLabel,
            ociCode: ipv6Err.ociCode,
            ociStatus: ipv6Err.ociStatus,
            ociMessage: ipv6Err.ociMessage,
            hint: ipv6Err.hint,
            partialProgress: ipv6Err.partialProgress,
          },
          budget,
        }).catch(() => undefined);
        await writeAudit(c.env.DB, {
          userId: user.id,
          actorKind: 'session',
          action: 'instance_attach_vnic',
          accountId: acc.id,
          target: inst.display_name,
          detail: `subnet=${subnetId} step=${ipv6Err.step} ociCode=${ipv6Err.ociCode ?? ''}`,
          ip: getClientIp(c),
          result: 'fail',
        }).catch(() => undefined);
        throw ipv6Err;
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      await updateJob(c.env, job.id, {
        status: 'failed',
        progress: 100,
        steps: [{ at: failAtIso, text: `附加辅助网卡失败：${errMsg}` }],
        summary: '附加辅助网卡失败',
        error: errMsg,
        budget,
      }).catch(() => undefined);
      await writeAudit(c.env.DB, {
        userId: user.id,
        actorKind: 'session',
        action: 'instance_attach_vnic',
        accountId: acc.id,
        target: inst.display_name,
        detail: `subnet=${subnetId} err=${errMsg}`,
        ip: getClientIp(c),
        result: 'fail',
      }).catch(() => undefined);
      throw err;
    }
  });

  app.delete('/api/instances/:id/vnics/:attachmentId', requireAuth, requireAdmin, requireDangerTotp, async (c) => {
    const user = c.get('user')!;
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
    await invalidateWorkspace(c.env.DB, acc.id);
    const done = (await updateJob(c.env, job.id, {
      status: 'succeeded',
      progress: 100,
      summary: '辅助网卡已分离',
    }))!;
    await writeAudit(c.env.DB, {
      userId: user.id,
      actorKind: 'session',
      action: 'instance_detach_vnic',
      accountId: acc.id,
      target: inst.display_name,
      detail: `attId=${attachmentId}`,
      ip: getClientIp(c),
      result: 'ok',
    });
    return c.json({ job: done }, 202);
  });
}
