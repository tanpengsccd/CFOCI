import { invalidateWorkspace } from '../routes/workspace';
import { assertOwned, guardedOci, writeRegion } from '../routes/resourceGuard';
import { checkVersion, replacementRules } from '../routes/securityRules';
import { ApiHttpError } from '../middleware/errors';
import { cloneHuntTaskRow, createHuntTaskRow, getHuntTaskRow, huntTarget, toggleHunt } from '../services/huntsvc';
import {
  MIN_AUTOMATION_INTERVAL_SEC,
  claimAutomationTaskForRun,
  normalizeAutomationSpec,
  runAutomationTaskOnce,
  type AutomationTaskRow as ServiceAutomationTaskRow,
} from '../services/autosvc';
import { ALWAYS_FREE_LIMITS } from '../services/freeTier';
import { isAllowAllIngressRule, syncAllInstances } from '../services/instancesvc';
import { publishEvent } from '../services/jobsvc';
import { getAppSettings } from '../services/settings';
import type { Context } from 'hono';
import { CryptoBox } from '../crypto/cryptobox';
import { newId } from '../crypto/tokens';
import { decryptChannelConfig, scrubChannelError, sendViaChannelConfig } from '../services/notify';
import { ensureSchema, listAuditLogs, nowUnixSec, writeAudit, type AuditActorKind } from '../db';
import {
  computeWeakEtag,
  defaultBillingSummary,
  defaultChangeInstanceIp,
  defaultCheckAccount,
  defaultCheckCloudflareToken,
  defaultCheckPermissions,
  defaultQuotaForAccount,
  defaultSyncCloudflareDns,
  defaultToggleNlb500m,
  defaultTrafficForInstance,
  getAccountById,
  getInstanceById,
  getOciClient,
  listAllAccounts,
  matchesIfNoneMatch,
  normalizeRegionOrDefault,
  parseJsonBodySafe,
  parseSubscribedRegions,
  queryInstancesFiltered,
  toAutomationTaskDTO,
  toCapacityWatchDTO,
  toHuntTaskDTO,
  toInstanceDTO,
  toJobDTO,
  toSanitizedAccount,
  unixSecToIso,
  unixSecToIsoRequired,
  type AccountRow,
  type AutomationTaskRow,
  type CapacityWatchRow,
  type EcoHooks,
  type HuntTaskRow,
  type JobRow,
} from '../eco/helpers';
import {
  deriveCanonicalOrigin,
  ensureRequestId,
  extractClientIp,
  type EcoHonoEnv,
} from '../eco/sessionAuth';
import {
  instanceAction as ociInstanceAction,
  listPublicIps as ociListPublicIps,
  listSecurityLists as ociListSecurityLists,
  listVcns as ociListVcns,
  terminateInstance as ociTerminateInstance,
  getSecurityList,
  updateSecurityList as ociUpdateSecurityList,
  type InstanceActionType,
  type OciEgressSecurityRule,
  type OciIngressSecurityRule,
} from '../oci';
import {
  CREDENTIAL_MODIFICATION_FORBIDDEN_BODY,
  HEADER_TOKEN_SCOPE,
  TokenAuthError,
  authenticateApiToken,
  extractRawApiToken,
  isCredentialModificationPath,
  principalActorKind,
  principalAllowsAccount,
  principalHasFullScope,
  type TokenPrincipal,
} from './auth';
import { resolveBuildInfo } from '../lib/buildInfo';
import { buildOpenApiSpec } from './openapi';

export const ALLOWED_POWER_ACTIONS = new Set<InstanceActionType>([
  'START',
  'STOP',
  'SOFTSTOP',
  'RESET',
  'SOFTRESET',
]);

export function applyV1CorsHeaders(c: Context<EcoHonoEnv>): void {
  ensureRequestId(c);
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  const reqHdr =
    c.req.header('access-control-request-headers') ||
    'Authorization, X-API-Key, Content-Type, Accept, If-None-Match, X-Request-Id';
  c.header('Access-Control-Allow-Headers', reqHdr);
  c.header('Access-Control-Expose-Headers', `${HEADER_TOKEN_SCOPE}, ETag, X-Request-Id`);
  c.header('Access-Control-Max-Age', '86400');
}

export function v1Ok(
  c: Context<EcoHonoEnv>,
  data: unknown,
  status: 200 | 201 = 200,
): Response {
  applyV1CorsHeaders(c);
  return c.json({ ok: true, data }, status);
}

export async function v1OkWithETag(
  c: Context<EcoHonoEnv>,
  data: unknown,
): Promise<Response> {
  applyV1CorsHeaders(c);
  const raw = JSON.stringify({ ok: true, data });
  const etag = await computeWeakEtag(raw);
  c.header('ETag', etag);
  c.header('Cache-Control', 'no-cache');

  if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
    return c.body(null, 304);
  }
  return c.body(raw, 200, { 'Content-Type': 'application/json; charset=utf-8' });
}

export function v1Error(
  c: Context<EcoHonoEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 412 | 422 | 500 | 501 | 502,
  code: string,
  error: string,
): Response {
  applyV1CorsHeaders(c);
  return c.json({ ok: false, code, error }, status);
}

export async function authenticateV1(
  c: Context<EcoHonoEnv>,
  requireFull: boolean,
): Promise<{ ok: true; principal: TokenPrincipal } | { ok: false; response: Response }> {
  applyV1CorsHeaders(c);

  const raw = extractRawApiToken(c.req.raw);
  if (!raw) {
    return {
      ok: false,
      response: v1Error(
        c,
        401,
        'unauthorized',
        '缺少访问令牌（请通过 Authorization: Bearer 或 X-API-Key 传入）',
      ),
    };
  }

  let principal: TokenPrincipal;
  try {
    const origin = deriveCanonicalOrigin(c.req.raw, c.env);
    principal = await authenticateApiToken(
      c.env.DB,
      raw,
      extractClientIp(c.req.raw, c.env),
      undefined,
      {
        env: c.env,
        expectedResources: [origin, `${origin}/api/v1`, `${origin}/mcp`, `${origin}/api/mcp`],
      },
    );
  } catch (err) {
    if (err instanceof TokenAuthError) {
      return {
        ok: false,
        response: v1Error(c, 401, err.code, err.message),
      };
    }
    return {
      ok: false,
      response: v1Error(c, 401, 'invalid_token', '访问令牌无效、已过期或已吊销'),
    };
  }

  c.header(HEADER_TOKEN_SCOPE, principal.scope);

  const pathname = new URL(c.req.url).pathname;
  if (isCredentialModificationPath(pathname)) {
    return {
      ok: false,
      response: c.json(CREDENTIAL_MODIFICATION_FORBIDDEN_BODY, 403),
    };
  }

  if (requireFull && !principalHasFullScope(principal)) {
    return {
      ok: false,
      response: v1Error(
        c,
        403,
        'insufficient_scope',
        '当前令牌为只读作用域（read），执行写操作需要 full 权限',
      ),
    };
  }

  return { ok: true, principal };
}

async function auditV1(
  c: Context<EcoHonoEnv>,
  p: TokenPrincipal,
  action: string,
  accountId: string,
  target: string,
  detail: string,
  result: 'ok' | 'fail' = 'ok',
): Promise<void> {
  await writeAudit(c.env.DB, {
    userId: p.userId,
    actorKind: principalActorKind(p),
    tokenId: p.tokenId,
    action,
    accountId,
    target,
    detail,
    ip: extractClientIp(c.req.raw, c.env),
    result,
  });
}

function collectCsvQueryParams(url: URL, ...keys: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    for (const raw of url.searchParams.getAll(key)) {
      for (const part of raw.split(',')) {
        const clean = part.trim();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      }
    }
  }
  return out;
}

function checkAccountAllowed(
  c: Context<EcoHonoEnv>,
  p: TokenPrincipal,
  accountId: string,
): Response | null {
  if (!principalAllowsAccount(p, accountId)) {
    return v1Error(c, 403, 'account_not_allowed', '当前令牌无权访问指定账号');
  }
  return null;
}

export class ApiV1Handlers {
  private readonly hooks?: EcoHooks;

  constructor(hooks?: EcoHooks) {
    this.hooks = hooks;
  }

  handleOpenApi(c: Context<EcoHonoEnv>): Response {
    applyV1CorsHeaders(c);
    c.header('Cache-Control', 'no-cache');
    const origin = deriveCanonicalOrigin(c.req.raw, c.env);
    const version = resolveBuildInfo(c.env).version;
    return c.json(buildOpenApiSpec(origin, version), 200);
  }

  async handleMe(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const caps = [
      'overview',
      'accounts:read',
      'instances:read',
      'network:read',
      'automation:read',
      'billing:read',
      'audit:read',
    ];
    if (principalHasFullScope(p)) {
      caps.push(
        'accounts:check',
        'instances:write',
        'network:write',
        'automation:write',
        'cloudflare:write',
        'notifications:test',
      );
    }
    const build = resolveBuildInfo(c.env);
    return v1Ok(c, {
      tokenId: p.tokenId,
      name: p.name,
      tokenPrefix: p.tokenPrefix,
      kind: p.kind,
      scope: p.scope,
      accountIds: p.accountIds,
      clientId: p.clientId,
      expiresAt: unixSecToIso(p.expiresAt),
      version: build.version,
      channel: build.channel,
      ...(build.commit ? { commit: build.commit } : {}),
      capabilities: caps,
    });
  }

  async handleOverview(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const accounts = await listAllAccounts(c.env.DB);
    const allowedSet = new Set<string>();
    const regionSet = new Set<string>();
    let total = 0;
    let okCnt = 0;
    let errCnt = 0;
    let disabledCnt = 0;

    for (const acc of accounts) {
      if (!principalAllowsAccount(p, acc.id)) {
        continue;
      }
      total++;
      allowedSet.add(acc.id);
      if (acc.enabled !== 1) disabledCnt++;
      else if (acc.status === 'error') errCnt++;
      else if (acc.status === 'ok') okCnt++;
      for (const rg of parseSubscribedRegions(acc.subscribed_regions)) {
        regionSet.add(rg);
      }
    }

    const instances = await queryInstancesFiltered(c.env.DB, {
      accountIds: p.accountIds.length > 0 ? p.accountIds : undefined,
    });
    const byState: Record<string, number> = {};
    let instTotal = 0;
    for (const inst of instances) {
      if (!allowedSet.has(inst.account_id)) continue;
      instTotal++;
      byState[inst.lifecycle_state] = (byState[inst.lifecycle_state] ?? 0) + 1;
    }

    return v1OkWithETag(c, {
      accounts: { total, ok: okCnt, error: errCnt, disabled: disabledCnt },
      instances: { total: instTotal, byState },
      regions: Array.from(regionSet).sort(),
    });
  }

  async handleListAccounts(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const accounts = await listAllAccounts(c.env.DB);
    const filtered = accounts
      .filter((a) => principalAllowsAccount(p, a.id))
      .map(toSanitizedAccount);
    return v1OkWithETag(c, { accounts: filtered });
  }

  async handleGetAccount(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const denied = checkAccountAllowed(c, p, id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }
    return v1Ok(c, toSanitizedAccount(acc));
  }

  async handleCheckAccount(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const denied = checkAccountAllowed(c, p, id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }

    try {
      const check = this.hooks?.checkAccount
        ? await this.hooks.checkAccount(c.env, acc)
        : await defaultCheckAccount(c.env, acc, this.hooks);
      await auditV1(c, p, 'account_check', acc.id, acc.alias, '', 'ok');
      return v1Ok(c, { accountId: acc.id, check });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, 'account_check', acc.id, acc.alias, msg, 'fail');
      return v1Error(c, 502, 'check_failed', msg);
    }
  }

  async handleGetAccountPermissions(
    c: Context<EcoHonoEnv>,
    p: TokenPrincipal,
  ): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const denied = checkAccountAllowed(c, p, id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }

    if (c.req.query('refresh') === 'true') {
      try {
        const report = this.hooks?.checkPermissions
          ? await this.hooks.checkPermissions(c.env, acc)
          : await defaultCheckPermissions(c.env, acc, this.hooks);
        return v1Ok(c, { accountId: id, report });
      } catch (err) {
        return v1Error(
          c,
          502,
          'credentials',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    let report: unknown = null;
    if (acc.perm_report) {
      try {
        report = JSON.parse(acc.perm_report);
      } catch {
        report = null;
      }
    }
    return v1Ok(c, { accountId: id, report });
  }

  async handleGetAccountQuota(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const denied = checkAccountAllowed(c, p, id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }

    const refresh = c.req.query('refresh') === 'true';
    try {
      const quota = this.hooks?.quotaForAccount
        ? await this.hooks.quotaForAccount(c.env, acc, refresh)
        : await defaultQuotaForAccount(c.env, acc, this.hooks);
      return v1Ok(c, quota);
    } catch (err) {
      return v1Error(
        c,
        502,
        'quota_failed',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async handleListInstances(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const url = new URL(c.req.url);
    let accountIds = collectCsvQueryParams(url, 'accountIds', 'accountId');
    if (accountIds.length > 0) {
      for (const accId of accountIds) {
        const denied = checkAccountAllowed(c, p, accId);
        if (denied) return denied;
      }
    } else if (p.accountIds.length > 0) {
      accountIds = p.accountIds;
    }

    // 同时兼容单数 region/state 与复数 regions/states
    const regions = collectCsvQueryParams(url, 'regions', 'region');
    const states = collectCsvQueryParams(url, 'states', 'state');
    const search = url.searchParams.get('search') ?? '';
    const includeTerminated = url.searchParams.get('includeTerminated') === 'true';

    const rows = await queryInstancesFiltered(c.env.DB, {
      accountIds: accountIds.length > 0 ? accountIds : undefined,
      regions: regions.length > 0 ? regions : undefined,
      states: states.length > 0 ? states : undefined,
      search,
      includeTerminated,
    });

    return v1OkWithETag(c, { instances: rows.map(toInstanceDTO) });
  }

  async handleGetInstance(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const inst = await getInstanceById(c.env.DB, id);
    if (!inst) {
      return v1Error(c, 404, 'not_found', '实例不存在');
    }
    const denied = checkAccountAllowed(c, p, inst.account_id);
    if (denied) return denied;

    return v1Ok(c, toInstanceDTO(inst));
  }

  async handleSyncInstances(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const parsed = await parseJsonBodySafe<{ accountId?: string }>(c, true);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }
    const accountId = parsed.data.accountId?.trim() || c.req.query('accountId')?.trim() || '';
    if (accountId) {
      const denied = checkAccountAllowed(c, p, accountId);
      if (denied) return denied;
    }

    const targetIds = accountId
      ? [accountId]
      : p.accountIds.length > 0
        ? p.accountIds
        : undefined;

    try {
      if (this.hooks?.syncInstances) {
        const res = await this.hooks.syncInstances(c.env, targetIds);
        if (targetIds && targetIds.length > 0) {
          for (const id of targetIds) await invalidateWorkspace(c.env.DB, id);
        } else {
          await invalidateWorkspace(c.env.DB);
        }
        await auditV1(c, p, 'instances_sync', accountId, accountId || 'all', '', 'ok');
        return v1Ok(c, res);
      }

      const box = await CryptoBox.resolve(c.env, c.env.DB);
      const report = await syncAllInstances(
        c.env,
        box,
        targetIds,
        this.hooks?.ociForAccount
          ? { clientFactory: (acc) => this.hooks!.ociForAccount!(c.env, acc as AccountRow) }
          : undefined,
      );
      if (targetIds && targetIds.length > 0) {
        for (const id of targetIds) await invalidateWorkspace(c.env.DB, id);
      } else {
        await invalidateWorkspace(c.env.DB);
      }
      await auditV1(
        c,
        p,
        'instances_sync',
        accountId,
        accountId || 'all',
        `instances=${report.instances}`,
        'ok',
      );
      return v1Ok(c, report);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, 'instances_sync', accountId, accountId || 'all', msg, 'fail');
      return v1Error(c, 502, 'sync_failed', msg);
    }
  }

  async handleInstanceAction(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const parsed = await parseJsonBodySafe<{ action?: string }>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }
    const action = (parsed.data.action ?? '').trim().toUpperCase() as InstanceActionType;
    if (!ALLOWED_POWER_ACTIONS.has(action)) {
      return v1Error(
        c,
        422,
        'invalid_action',
        'action 仅支持 START / STOP / SOFTSTOP / RESET / SOFTRESET',
      );
    }

    const inst = await getInstanceById(c.env.DB, id);
    if (!inst) {
      return v1Error(c, 404, 'not_found', '实例不存在');
    }
    const denied = checkAccountAllowed(c, p, inst.account_id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, inst.account_id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '关联账号不存在');
    }

    try {
      let updated: Record<string, unknown>;
      if (this.hooks?.instanceAction) {
        updated = await this.hooks.instanceAction(c.env, acc, inst, action);
      } else {
        const client = await getOciClient(c.env, acc, this.hooks);
        const ociInst = await ociInstanceAction(client, inst.region, inst.id, action);
        await c.env.DB.prepare('UPDATE instances SET lifecycle_state = ?, synced_at = ? WHERE id = ?')
          .bind(ociInst.lifecycleState, nowUnixSec(), inst.id)
          .run();
        updated = { ...toInstanceDTO(inst), lifecycleState: ociInst.lifecycleState };
      }
      await invalidateWorkspace(c.env.DB, inst.account_id);
      await publishEvent(c.env, {
        type: 'instance.updated',
        accountId: inst.account_id,
        instanceId: inst.id,
        state: String(updated.lifecycleState ?? ''),
      });
      await auditV1(c, p, 'instance_action', inst.account_id, inst.display_name, action, 'ok');
      return v1Ok(c, { instance: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(
        c,
        p,
        'instance_action',
        inst.account_id,
        inst.display_name,
        `${action}: ${msg}`,
        'fail',
      );
      return v1Error(c, 502, 'instance_action_failed', msg);
    }
  }

  async handleChangeInstanceIp(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const inst = await getInstanceById(c.env.DB, id);
    if (!inst) {
      return v1Error(c, 404, 'not_found', '实例不存在');
    }
    const denied = checkAccountAllowed(c, p, inst.account_id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, inst.account_id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '关联账号不存在');
    }

    try {
      const res = this.hooks?.changeInstanceIp
        ? await this.hooks.changeInstanceIp(c.env, acc, inst)
        : await defaultChangeInstanceIp(c.env, acc, inst, this.hooks);
      await invalidateWorkspace(c.env.DB, inst.account_id);
      await auditV1(
        c,
        p,
        'instance_change_ip',
        inst.account_id,
        inst.display_name,
        `${String(res.oldIp ?? '')} -> ${String(res.newIp ?? '')}`,
        'ok',
      );
      return v1Ok(c, res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, 'instance_change_ip', inst.account_id, inst.display_name, msg, 'fail');
      return v1Error(c, 502, 'change_ip_failed', msg);
    }
  }

  async handleNlb500m(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const parsed = await parseJsonBodySafe<{
      action?: string;
      enable?: boolean;
      sshPort?: number;
      allowPaidFallback?: boolean;
    }>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }

    let enable: boolean;
    const rawAction = (parsed.data.action ?? '').trim().toLowerCase();
    if (rawAction === 'enable') enable = true;
    else if (rawAction === 'disable') enable = false;
    else if (rawAction === '' && typeof parsed.data.enable === 'boolean') {
      enable = parsed.data.enable;
    } else {
      return v1Error(
        c,
        422,
        'invalid_input',
        '请指定 action (enable/disable) 或 enable 布尔字段',
      );
    }

    const inst = await getInstanceById(c.env.DB, id);
    if (!inst) {
      return v1Error(c, 404, 'not_found', '实例不存在');
    }
    const denied = checkAccountAllowed(c, p, inst.account_id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, inst.account_id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '关联账号不存在');
    }

    const auditAct = enable ? 'nlb_500m_enable' : 'nlb_500m_disable';
    try {
      const res = this.hooks?.toggleNlb500m
        ? await this.hooks.toggleNlb500m(
            c.env,
            acc,
            inst,
            enable,
            parsed.data.sshPort ?? 22,
            Boolean(parsed.data.allowPaidFallback),
          )
        : await defaultToggleNlb500m(
            c.env,
            acc,
            inst,
            enable,
            parsed.data.sshPort ?? 22,
            Boolean(parsed.data.allowPaidFallback),
            this.hooks,
          );
      await invalidateWorkspace(c.env.DB, inst.account_id);
      await auditV1(c, p, auditAct, inst.account_id, inst.display_name, '', 'ok');
      return v1Ok(c, res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, auditAct, inst.account_id, inst.display_name, msg, 'fail');
      if ((err as Error & { code?: string })?.code === 'nlb_free_quota_exceeded') {
        return v1Error(c, 422, 'nlb_free_quota_exceeded', msg);
      }
      return v1Error(c, 502, 'nlb_failed', msg);
    }
  }

  async handleTerminateInstance(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const parsed = await parseJsonBodySafe<{
      confirm?: boolean;
      preserveBootVolume?: boolean;
    }>(c, true);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }

    const confirmed =
      parsed.data.confirm === true ||
      (c.req.query('confirm') ?? '').trim().toLowerCase() === 'true';
    if (!confirmed) {
      return v1Error(
        c,
        422,
        'confirm_required',
        '终止实例为不可逆高危操作，必须显式传入 confirm=true',
      );
    }

    const appSettings = await getAppSettings(c.env.DB);
    if (!appSettings.allowTerminate) {
      return v1Error(c, 403, 'terminate_disabled', '系统策略已禁用终止实例操作');
    }

    const inst = await getInstanceById(c.env.DB, id);
    if (!inst) {
      return v1Error(c, 404, 'not_found', '实例不存在');
    }
    const denied = checkAccountAllowed(c, p, inst.account_id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, inst.account_id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '关联账号不存在');
    }

    const preserveBoot =
      parsed.data.preserveBootVolume === true ||
      (c.req.query('preserveBootVolume') ?? '').trim().toLowerCase() === 'true';

    try {
      if (this.hooks?.terminateInstance) {
        await this.hooks.terminateInstance(c.env, acc, inst, preserveBoot);
      } else {
        const client = await getOciClient(c.env, acc, this.hooks);
        await ociTerminateInstance(client, inst.region, inst.id, preserveBoot);
      }
      await c.env.DB.prepare(
        `UPDATE instances SET lifecycle_state = 'TERMINATING', synced_at = ? WHERE id = ?`,
      )
        .bind(nowUnixSec(), inst.id)
        .run();
      await invalidateWorkspace(c.env.DB, inst.account_id);
      await publishEvent(c.env, {
        type: 'instance.removed',
        accountId: inst.account_id,
        instanceId: inst.id,
      });
      await auditV1(
        c,
        p,
        'instance_terminate',
        inst.account_id,
        inst.display_name,
        `preserveBootVolume=${preserveBoot}`,
        'ok',
      );
      return v1Ok(c, { terminated: true, instanceId: inst.id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, 'instance_terminate', inst.account_id, inst.display_name, msg, 'fail');
      return v1Error(c, 502, 'terminate_failed', msg);
    }
  }

  private async resolveNetworkContext(
    c: Context<EcoHonoEnv>,
    p: TokenPrincipal,
    accountIdInput?: string,
    regionInput?: string,
  ): Promise<
    | { ok: true; account: AccountRow; region: string }
    | { ok: false; response: Response }
  > {
    const accountId = (accountIdInput ?? c.req.query('accountId') ?? '').trim();
    if (!accountId) {
      return { ok: false, response: v1Error(c, 400, 'missing_account', '缺少 accountId 查询参数') };
    }
    const denied = checkAccountAllowed(c, p, accountId);
    if (denied) return { ok: false, response: denied };

    const acc = await getAccountById(c.env.DB, accountId);
    if (!acc) {
      return { ok: false, response: v1Error(c, 404, 'not_found', '账号不存在') };
    }
    const region = normalizeRegionOrDefault(
      regionInput ?? c.req.query('region'),
      acc.default_region,
    );
    return { ok: true, account: acc, region };
  }

  async handleListVcns(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const ctx = await this.resolveNetworkContext(c, p);
    if (!ctx.ok) return ctx.response;
    try {
      const client = await getOciClient(c.env, ctx.account, this.hooks);
      const vcns = await ociListVcns(
        client,
        ctx.region,
        ctx.account.compartment_ocid || ctx.account.tenancy_ocid,
      );
      return v1OkWithETag(c, { accountId: ctx.account.id, region: ctx.region, vcns });
    } catch (err) {
      return v1Error(c, 502, 'oci_error', err instanceof Error ? err.message : String(err));
    }
  }

  async handleListPublicIps(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const ctx = await this.resolveNetworkContext(c, p);
    if (!ctx.ok) return ctx.response;
    const rawScope = (c.req.query('scope') ?? 'REGION').trim().toUpperCase();
    const scope: 'REGION' | 'AVAILABILITY_DOMAIN' =
      rawScope === 'AVAILABILITY_DOMAIN' ? 'AVAILABILITY_DOMAIN' : 'REGION';
    try {
      const client = await getOciClient(c.env, ctx.account, this.hooks);
      const publicIps = await ociListPublicIps(
        client,
        ctx.region,
        ctx.account.compartment_ocid || ctx.account.tenancy_ocid,
        scope,
        c.req.query('availabilityDomain')?.trim() || undefined,
      );
      return v1OkWithETag(c, { accountId: ctx.account.id, region: ctx.region, publicIps });
    } catch (err) {
      return v1Error(c, 502, 'oci_error', err instanceof Error ? err.message : String(err));
    }
  }

  async handleListSecurityLists(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const ctx = await this.resolveNetworkContext(c, p);
    if (!ctx.ok) return ctx.response;
    try {
      const client = await getOciClient(c.env, ctx.account, this.hooks);
      const securityLists = await ociListSecurityLists(
        client,
        ctx.region,
        ctx.account.compartment_ocid || ctx.account.tenancy_ocid,
        c.req.query('vcnId')?.trim() || undefined,
      );
      return v1OkWithETag(c, { accountId: ctx.account.id, region: ctx.region, securityLists });
    } catch (err) {
      return v1Error(c, 502, 'oci_error', err instanceof Error ? err.message : String(err));
    }
  }

  async handleUpdateSecurityList(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const listId = c.req.param('id')?.trim() ?? '';
    const parsed = await parseJsonBodySafe<{
      accountId?: string;
      region?: string;
      expectedEtag?: string;
      expectedRulesVersion?: string;
      ingress?: OciIngressSecurityRule[];
      egress?: OciEgressSecurityRule[];
      confirm?: boolean;
      dryRun?: boolean;
      dry_run?: boolean;
    }>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }

    const ctx = await this.resolveNetworkContext(c, p, parsed.data.accountId, parsed.data.region);
    if (!ctx.ok) return ctx.response;

    const dryRun =
      Boolean(parsed.data.dryRun || parsed.data.dry_run) ||
      c.req.query('dry_run') === 'true' ||
      c.req.query('dryRun') === 'true';
    const confirmed = c.req.query('confirm') === 'true' || parsed.data.confirm === true;

    try {
      const region = writeRegion(ctx.account, parsed.data.region || c.req.query('region'));
      const client = await getOciClient(c.env, ctx.account, this.hooks);
      const current = await guardedOci(getSecurityList(client, region, listId));
      assertOwned(ctx.account, listId, current);
      await checkVersion(current, parsed.data, c.req.header('If-Match'), { requireAnchor: !dryRun });
      const { ingress, egress } = replacementRules(current, parsed.data);
      const dangerous = ingress.filter(isAllowAllIngressRule).length;
      if (dryRun) {
        return v1Ok(c, {
          dryRun: true,
          valid: true,
          expectedEtag: current.etag,
          ingressCount: ingress.length,
          egressCount: egress.length,
          confirmRequired: dangerous > 0 || egress.length === 0,
        });
      }
      if ((dangerous > 0 || egress.length === 0) && !confirmed) {
        return v1Error(
          c,
          400,
          'confirm_required',
          dangerous > 0
            ? '检测到向全网放行所有端口的高危规则，请显式传入 confirm=true 确认'
            : '出站规则为空将导致子网实例无法访问外网，请显式传入 confirm=true 确认',
        );
      }
      const updated = await guardedOci(ociUpdateSecurityList(client, region, listId, ingress, egress, current.etag));
      await invalidateWorkspace(c.env.DB, ctx.account.id);
      await auditV1(
        c,
        p,
        'security_list_update',
        ctx.account.id,
        listId,
        `ingress=${ingress.length} egress=${egress.length}`,
        'ok',
      );
      return v1Ok(c, { securityList: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, 'security_list_update', ctx.account.id, listId, msg, 'fail');
      if (err instanceof ApiHttpError) {
        const status =
          err.status === 400 || err.status === 403 || err.status === 404 || err.status === 409 || err.status === 422
            ? err.status
            : 502;
        return v1Error(c, status, err.code, msg);
      }
      return v1Error(c, 502, 'oci_error', msg);
    }
  }

  async handleCfTokenCheck(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    if (p.accountIds.length > 0) {
      return v1Error(c, 403, 'account_scope_restricted', '账号受限令牌无权访问全局 Cloudflare 凭据接口');
    }
    try {
      const st = this.hooks?.checkCloudflareToken
        ? await this.hooks.checkCloudflareToken(c.env)
        : await defaultCheckCloudflareToken(c.env);
      return v1Ok(c, st);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'cf_not_configured' || (err as Error & { code?: string })?.code === 'cf_not_configured') {
        return v1Error(c, 412, 'cf_not_configured', '尚未配置 Cloudflare API Token');
      }
      return v1Error(c, 502, 'cf_error', msg);
    }
  }

  async handleCfDnsSync(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    if (p.accountIds.length > 0) {
      return v1Error(c, 403, 'account_scope_restricted', '账号受限令牌无权调用全局 Cloudflare DNS 同步接口');
    }
    const parsed = await parseJsonBodySafe<{
      recordName?: string;
      name?: string;
      ip?: string;
      content?: string;
      ipVersion?: string;
      type?: string;
      zoneId?: string;
      proxied?: boolean;
      ttl?: number;
    }>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }

    const recordName = (parsed.data.recordName || parsed.data.name || '').trim();
    const ip = (parsed.data.ip || parsed.data.content || '').trim();
    if (!recordName || !ip) {
      return v1Error(c, 422, 'invalid_input', '缺少 recordName/name 或 ip/content');
    }

    let ipVersion: 'ipv4' | 'ipv6' | '' = '';
    if (parsed.data.ipVersion === 'ipv4' || parsed.data.ipVersion === 'ipv6') {
      ipVersion = parsed.data.ipVersion;
    } else if (parsed.data.type?.toUpperCase() === 'AAAA') {
      ipVersion = 'ipv6';
    } else if (parsed.data.type?.toUpperCase() === 'A') {
      ipVersion = 'ipv4';
    }

    try {
      const res = this.hooks?.syncCloudflareDns
        ? await this.hooks.syncCloudflareDns(c.env, {
            zoneId: parsed.data.zoneId,
            recordName,
            ip,
            ipVersion,
            proxied: parsed.data.proxied,
            ttl: parsed.data.ttl,
          })
        : await defaultSyncCloudflareDns(c.env, {
            zoneId: parsed.data.zoneId,
            recordName,
            ip,
            ipVersion,
            proxied: parsed.data.proxied,
            ttl: parsed.data.ttl,
          });
      await auditV1(c, p, 'cf_dns_sync', '', recordName, `${String(res.action ?? 'synced')} -> ${ip}`, 'ok');
      return v1Ok(c, res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await auditV1(c, p, 'cf_dns_sync', '', recordName, msg, 'fail');
      if (msg === 'cf_not_configured' || (err as Error & { code?: string })?.code === 'cf_not_configured') {
        return v1Error(c, 412, 'cf_not_configured', '尚未配置 Cloudflare API Token');
      }
      return v1Error(c, 502, 'cf_sync_failed', msg);
    }
  }

  /* ---- Automation: Hunt, IP Tasks, Capacity, Jobs ---- */

  async handleListHunt(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const res = await c.env.DB.prepare(
      'SELECT * FROM hunt_tasks WHERE created_at >= 0 ORDER BY created_at DESC',
    ).all<HuntTaskRow>();
    const tasks = res.results
      .filter((t) => principalAllowsAccount(p, t.account_id))
      .map(toHuntTaskDTO);
    return v1OkWithETag(c, { tasks });
  }

  async handleGetHunt(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const row = await getHuntTaskRow(c.env.DB, c.req.param('id') ?? '');
    if (!row) return v1Error(c, 404, 'not_found', '抢机任务不存在');
    const denied = checkAccountAllowed(c, p, row.account_id);
    return denied ?? v1OkWithETag(c, { task: toHuntTaskDTO(row) });
  }

  async handleCreateHunt(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const parsed = await parseJsonBodySafe<Record<string, unknown>>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }
    const body = parsed.data;
    const accountId = String(body.accountId ?? '').trim();
    const shape = String(body.shape ?? '').trim();
    const imageId = String(body.imageId ?? '').trim();
    if (!accountId || !shape || !imageId) {
      return v1Error(c, 422, 'missing_fields', '缺少 accountId、shape 或 imageId');
    }
    const denied = checkAccountAllowed(c, p, accountId);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, accountId);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }

    const region = normalizeRegionOrDefault(String(body.region ?? ''), acc.default_region);
    const interval = Number(body.intervalSeconds ?? body.interval_seconds) || 60;
    const expHours = Math.max(1, Number(body.expiresInHours) || 7 * 24);
    const displayName =
      String(body.displayName ?? '').trim() || String(body.name ?? '').trim() || 'cfoci-hunt';
    const ads = Array.isArray(body.availabilityDomains)
      ? body.availabilityDomains.map((v) => String(v).trim()).filter(Boolean).join(',')
      : '';
    const isFlexShape = shape.toLowerCase().includes('.flex');
    const rawOcpus = body.ocpus ?? body.ocpu;
    const rawMem = body.memoryInGbs ?? body.memoryInGBs ?? body.memoryGb;
    const hasExplicitOcpus = rawOcpus !== undefined && rawOcpus !== null && rawOcpus !== '';
    const hasExplicitMem = rawMem !== undefined && rawMem !== null && rawMem !== '';
    const spec = {
      displayName,
      shape,
      ocpus: hasExplicitOcpus ? Number(rawOcpus) || 0 : isFlexShape ? ALWAYS_FREE_LIMITS.armOcpus : 0,
      memoryInGbs: hasExplicitMem ? Number(rawMem) || 0 : isFlexShape ? ALWAYS_FREE_LIMITS.armMemoryGb : 0,
      imageId,
      bootVolumeGb: Number(body.bootVolumeGb) || 0,
      baselineOcpuUtilization: String(body.baselineOcpuUtilization ?? ''),
      subnetId: String(body.subnetId ?? '').trim() || undefined,
      autoCreateNetwork: body.autoCreateNetwork !== false,
      assignPublicIp: body.assignPublicIp !== false,
      enableIpv6: Boolean(body.enableIpv6),
      sshPublicKey: String(body.sshPublicKey ?? ''),
      cloudInit: String(body.cloudInit ?? ''),
    };

    try {
      const created = await createHuntTaskRow(c.env.DB, {
        accountId: acc.id, region, name: String(body.name ?? '').trim() || displayName,
        spec: { ...spec, vpu: (body.vpu ?? body.bootVolumeVpus) as number | undefined }, ads: ads ? ads.split(',') : [],
        intervalSeconds: interval, precheckCapacity: body.precheckCapacity !== false,
        maxAttempts: Number(body.maxAttempts) || 0, expiresInHours: expHours, targetCount: huntTarget(body),
      });
      await auditV1(c, p, 'hunt_create', acc.id, created.name, region, 'ok');
      return v1Ok(c, { task: toHuntTaskDTO(created) }, 201);
    } catch (err) {
      if (err instanceof ApiHttpError) return v1Error(c, 422, err.code, err.message);
      throw err;
    }
  }

  async handleCloneHunt(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const source = await getHuntTaskRow(c.env.DB, c.req.param('id')?.trim() ?? '');
    if (!source) return v1Error(c, 404, 'not_found', '抢机任务不存在');
    const denied = checkAccountAllowed(c, p, source.account_id);
    if (denied) return denied;

    const parsed = await parseJsonBodySafe<Record<string, unknown>>(c, true);
    if (!parsed.ok) return v1Error(c, 400, 'bad_request', parsed.error);

    try {
      const created = await cloneHuntTaskRow(c.env.DB, source, parsed.data);
      await auditV1(c, p, 'hunt_clone', source.account_id, created.id, `source=${source.id} target=${created.target_count}`, 'ok');
      return v1Ok(c, { task: toHuntTaskDTO(created) }, 201);
    } catch (err) {
      if (err instanceof ApiHttpError) return v1Error(c, 422, err.code, err.message);
      throw err;
    }
  }

  async handleToggleHunt(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const id = c.req.param('id')?.trim() ?? '';
    const action = (c.req.param('action') ?? '').trim().toLowerCase();
    let nextState: 'paused' | 'running';
    if (action === 'pause') nextState = 'paused';
    else if (action === 'resume' || action === 'start') nextState = 'running';
    else return v1Error(c, 422, 'invalid_action', 'action 仅支持 pause 或 resume');

    const existing = await c.env.DB.prepare('SELECT * FROM hunt_tasks WHERE id = ?')
      .bind(id)
      .first<HuntTaskRow>();
    if (!existing) {
      return v1Error(c, 404, 'not_found', '抢机任务不存在');
    }
    const denied = checkAccountAllowed(c, p, existing.account_id);
    if (denied) return denied;

    const updated = await toggleHunt(c.env.DB, id, nextState);
    if (!updated) return v1Error(c, 409, 'invalid_state', '任务执行中或已完成');
    await auditV1(c, p, `hunt_${action}`, updated!.account_id, updated!.name, nextState, 'ok');
    return v1Ok(c, { task: toHuntTaskDTO(updated!) });
  }

  async handleListIpTasks(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const kind = c.req.query('kind')?.trim() || 'ip_rotate';
    const accountId = c.req.query('accountId')?.trim() || '';
    const state = c.req.query('state')?.trim() || '';

    const clauses = ['kind = ?', 'created_at >= 0'];
    const params: unknown[] = [kind];
    if (accountId) {
      clauses.push('account_id = ?');
      params.push(accountId);
    }
    if (state) {
      clauses.push('state = ?');
      params.push(state);
    }

    const res = await c.env.DB.prepare(
      `SELECT * FROM automation_tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`,
    )
      .bind(...params)
      .all<AutomationTaskRow>();

    const tasks = res.results
      .filter((t) => principalAllowsAccount(p, t.account_id))
      .map(toAutomationTaskDTO);
    return v1OkWithETag(c, { tasks });
  }

  async handleCreateIpTask(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const parsed = await parseJsonBodySafe<{
      accountId?: string;
      region?: string;
      instanceId?: string;
      instanceName?: string;
      state?: string;
      spec?: Record<string, unknown>;
      intervalSec?: number;
    }>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }

    const accountId = parsed.data.accountId?.trim() ?? '';
    const instanceId = parsed.data.instanceId?.trim() ?? '';
    if (!accountId || !instanceId) {
      return v1Error(c, 422, 'invalid_input', '缺少 accountId 或 instanceId');
    }
    const denied = checkAccountAllowed(c, p, accountId);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, accountId);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }
    const region = normalizeRegionOrDefault(parsed.data.region, acc.default_region);
    const intervalSec = Math.max(MIN_AUTOMATION_INTERVAL_SEC, Number(parsed.data.intervalSec) || 60);
    const state = parsed.data.state === 'paused' ? 'paused' : 'running';
    let specJson: string;
    try {
      specJson = normalizeAutomationSpec('ip_rotate', instanceId, parsed.data.spec);
    } catch (err) {
      if (err instanceof ApiHttpError) return v1Error(c, 422, err.code, err.message);
      throw err;
    }
    const now = nowUnixSec();
    const id = newId();

    await c.env.DB.prepare(
      `INSERT INTO automation_tasks
       (id, kind, account_id, region, instance_id, instance_name, state, spec_json, interval_sec, next_run_at, created_at, updated_at)
       VALUES (?, 'ip_rotate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        acc.id,
        region,
        instanceId,
        parsed.data.instanceName?.trim() || instanceId,
        state,
        specJson,
        intervalSec,
        now,
        now,
        now,
      )
      .run();

    const created = await c.env.DB.prepare('SELECT * FROM automation_tasks WHERE id = ?')
      .bind(id)
      .first<AutomationTaskRow>();
    await auditV1(c, p, 'ip_task_create', acc.id, created!.instance_name, created!.id, 'ok');
    return v1Ok(c, { task: toAutomationTaskDTO(created!) }, 201);
  }

  async handleToggleIpTask(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const id = c.req.param('id')?.trim() ?? '';
    const action = (c.req.param('action') ?? '').trim().toLowerCase();
    if (!['pause', 'resume', 'start', 'run'].includes(action)) {
      return v1Error(c, 422, 'invalid_action', 'action 仅支持 pause、resume、start 或 run');
    }

    const existing = await c.env.DB.prepare('SELECT * FROM automation_tasks WHERE id = ?')
      .bind(id)
      .first<AutomationTaskRow>();
    if (!existing) {
      return v1Error(c, 404, 'not_found', '自动化任务不存在');
    }
    const denied = checkAccountAllowed(c, p, existing.account_id);
    if (denied) return denied;

    const now = nowUnixSec();
    if (action === 'run') {
      let claimed: ServiceAutomationTaskRow;
      try {
        claimed = await claimAutomationTaskForRun(c.env.DB, id);
      } catch (err) {
        if (err instanceof ApiHttpError) {
          return v1Error(c, err.status === 404 ? 404 : 409, err.code, err.message);
        }
        throw err;
      }
      try {
        let updated: AutomationTaskRow;
        if (this.hooks?.runIpTaskNow) {
          try {
            updated = await this.hooks.runIpTaskNow(c.env, claimed);
          } finally {
            await c.env.DB.prepare(
              'UPDATE automation_tasks SET locked_until = 0 WHERE id = ? AND locked_until = ?',
            )
              .bind(id, claimed.locked_until)
              .run()
              .catch(() => undefined);
          }
        } else {
          const box = await CryptoBox.resolve(c.env, c.env.DB);
          updated = await runAutomationTaskOnce(c.env, box, claimed);
        }
        await auditV1(
          c,
          p,
          'ip_task_run',
          updated.account_id,
          updated.instance_name,
          `state=${updated.state} attempts=${updated.attempts}`,
          'ok',
        );
        return v1Ok(c, { task: toAutomationTaskDTO(updated) });
      } catch (err) {
        await c.env.DB.prepare(
          'UPDATE automation_tasks SET locked_until = 0 WHERE id = ? AND locked_until = ?',
        )
          .bind(id, claimed.locked_until)
          .run()
          .catch(() => undefined);
        const msg = err instanceof Error ? err.message : String(err);
        await auditV1(c, p, 'ip_task_run', existing.account_id, existing.instance_name, msg, 'fail');
        return v1Error(c, 502, 'task_run_failed', msg);
      }
    }

    const nextState = action === 'pause' ? 'paused' : 'running';
    const upd = await c.env.DB.prepare(
      `UPDATE automation_tasks
       SET state = ?, next_run_at = CASE WHEN ? = 'running' THEN ? ELSE next_run_at END, updated_at = ?
       WHERE id = ? AND locked_until <= ? AND state IN ('running', 'paused')`,
    )
      .bind(nextState, nextState, now, now, id, now)
      .run();
    if (Number(upd.meta.changes ?? 0) !== 1) {
      return v1Error(c, 409, 'task_locked', '任务正在执行中或已结束');
    }

    const updated = await c.env.DB.prepare('SELECT * FROM automation_tasks WHERE id = ?')
      .bind(id)
      .first<AutomationTaskRow>();
    await auditV1(
      c,
      p,
      `ip_task_${action}`,
      updated!.account_id,
      updated!.instance_name,
      nextState,
      'ok',
    );
    return v1Ok(c, { task: toAutomationTaskDTO(updated!) });
  }

  async handleListCapacity(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const res = await c.env.DB.prepare(
      'SELECT * FROM capacity_watches WHERE created_at >= 0 ORDER BY created_at DESC',
    ).all<CapacityWatchRow>();
    const watches = res.results
      .filter((w) => principalAllowsAccount(p, w.account_id))
      .map(toCapacityWatchDTO);
    return v1OkWithETag(c, { watches });
  }

  async handleCreateCapacity(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const parsed = await parseJsonBodySafe<{
      accountId?: string;
      region?: string;
      availabilityDomain?: string;
      shape?: string;
      ocpus?: number;
      memoryGb?: number;
    }>(c, false);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }
    const accountId = parsed.data.accountId?.trim() ?? '';
    const ad = parsed.data.availabilityDomain?.trim() ?? '';
    const shape = parsed.data.shape?.trim() ?? '';
    if (!accountId || !ad || !shape) {
      return v1Error(c, 422, 'missing_fields', '缺少 accountId、availabilityDomain 或 shape');
    }
    const denied = checkAccountAllowed(c, p, accountId);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, accountId);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '账号不存在');
    }
    const region = normalizeRegionOrDefault(parsed.data.region, acc.default_region);
    const now = nowUnixSec();
    const id = newId();

    try {
      await c.env.DB.prepare(
        `INSERT INTO capacity_watches
         (id, account_id, region, availability_domain, shape, ocpus, memory_gb, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
        .bind(id, acc.id, region, ad, shape, Number(parsed.data.ocpus) || 0, Number(parsed.data.memoryGb) || 0, now, now)
        .run();
    } catch (err) {
      return v1Error(
        c,
        409,
        'conflict',
        `相同的容量监控已存在: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const created = await c.env.DB.prepare('SELECT * FROM capacity_watches WHERE id = ?')
      .bind(id)
      .first<CapacityWatchRow>();
    await auditV1(c, p, 'capacity_watch_create', acc.id, shape, region, 'ok');
    return v1Ok(c, { watch: toCapacityWatchDTO(created!) }, 201);
  }

  async handleListJobs(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    await ensureSchema(c.env.DB);
    const activeOnly = c.req.query('status') === 'active';
    const rawLimit = Number(c.req.query('limit') ?? 100);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 300) : 100;

    const sql = activeOnly
      ? `SELECT * FROM jobs WHERE status = 'queued' AND created_at >= 0 UNION ALL SELECT * FROM jobs WHERE status = 'running' AND created_at >= 0 ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM jobs WHERE created_at >= 0 ORDER BY created_at DESC LIMIT ?`;

    const res = await c.env.DB.prepare(sql).bind(limit).all<JobRow>();
    const restricted = p.accountIds.length > 0;
    const jobs = res.results
      .filter((j) =>
        restricted
          ? Boolean(j.account_id) && principalAllowsAccount(p, j.account_id)
          : !j.account_id || principalAllowsAccount(p, j.account_id),
      )
      .map(toJobDTO);
    return v1OkWithETag(c, { jobs });
  }

  /* ---- Traffic, Billing, Audit Logs, Notifications ---- */

  async handleInstanceTraffic(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const id = c.req.param('id')?.trim() ?? '';
    const inst = await getInstanceById(c.env.DB, id);
    if (!inst) {
      return v1Error(c, 404, 'not_found', '实例不存在');
    }
    const denied = checkAccountAllowed(c, p, inst.account_id);
    if (denied) return denied;

    const acc = await getAccountById(c.env.DB, inst.account_id);
    if (!acc) {
      return v1Error(c, 404, 'not_found', '关联账号不存在');
    }

    try {
      const traffic = this.hooks?.trafficForInstance
        ? await this.hooks.trafficForInstance(c.env, acc, inst)
        : await defaultTrafficForInstance(c.env, acc, inst, this.hooks);
      return v1Ok(c, traffic);
    } catch (err) {
      return v1Error(c, 502, 'traffic_failed', err instanceof Error ? err.message : String(err));
    }
  }

  async handleBilling(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const refresh = c.req.query('refresh') === 'true';
    const accId = c.req.query('accountId')?.trim() || '';
    let accounts: AccountRow[];
    if (accId) {
      const denied = checkAccountAllowed(c, p, accId);
      if (denied) return denied;
      const acc = await getAccountById(c.env.DB, accId);
      if (!acc) {
        return v1Error(c, 404, 'not_found', '账号不存在');
      }
      accounts = [acc];
    } else {
      accounts = (await listAllAccounts(c.env.DB)).filter((a) => principalAllowsAccount(p, a.id));
    }

    const summaries = this.hooks?.billingSummary
      ? await this.hooks.billingSummary(c.env, accounts, refresh)
      : await defaultBillingSummary(c.env, accounts, this.hooks);

    return v1Ok(c, { summaries });
  }

  async handleAuditLogs(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    const accId = c.req.query('accountId')?.trim() || '';
    if (accId) {
      const denied = checkAccountAllowed(c, p, accId);
      if (denied) return denied;
    }

    const rawLimit = Number(c.req.query('limit') ?? 100);
    const beforeId = Number(c.req.query('beforeId') ?? 0);
    const actorKind = c.req.query('actorKind')?.trim() || undefined;
    const action = c.req.query('action')?.trim() || undefined;

    const res = await listAuditLogs(c.env.DB, {
      accountId: accId || undefined,
      actorKind: actorKind as AuditActorKind | undefined,
      action,
      beforeId: Number.isFinite(beforeId) && beforeId > 0 ? beforeId : undefined,
      limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100,
    });

    const restricted = p.accountIds.length > 0;
    const entries = res.entries
      .filter((e) =>
        restricted
          ? Boolean(e.accountId) && principalAllowsAccount(p, e.accountId)
          : !e.accountId || principalAllowsAccount(p, e.accountId),
      )
      .map((e) => ({
        ...e,
        createdAt: unixSecToIsoRequired(e.createdAt),
      }));

    return v1OkWithETag(c, { entries, hasMore: res.hasMore });
  }

  async handleTestNotification(c: Context<EcoHonoEnv>, p: TokenPrincipal): Promise<Response> {
    if (p.accountIds.length > 0) {
      return v1Error(c, 403, 'account_scope_restricted', '账号受限令牌无权调用全局通知测试接口');
    }
    await ensureSchema(c.env.DB);
    const parsed = await parseJsonBodySafe<{
      channelId?: string;
      title?: string;
      body?: string;
    }>(c, true);
    if (!parsed.ok) {
      return v1Error(c, 400, 'bad_request', parsed.error);
    }

    const title = parsed.data.title?.trim() || 'CFOCI API 测试通知';
    const body = parsed.data.body?.trim() || '这是一条由 REST API v1 / MCP 触发的连通性测试消息。';
    const channelId = parsed.data.channelId?.trim() || '';

    type ChannelRow = {
      id: string;
      kind: string;
      name: string;
      config: string;
      enabled: number;
    };

    let channels: ChannelRow[];
    if (channelId) {
      const ch = await c.env.DB.prepare(
        'SELECT id, kind, name, config, enabled FROM notification_channels WHERE id = ?',
      )
        .bind(channelId)
        .first<ChannelRow>();
      if (!ch) {
        return v1Error(c, 404, 'not_found', '通知渠道不存在');
      }
      channels = [ch];
    } else {
      const res = await c.env.DB.prepare(
        'SELECT id, kind, name, config, enabled FROM notification_channels WHERE enabled = 1 ORDER BY created_at ASC',
      ).all<ChannelRow>();
      channels = res.results;
    }

    if (channels.length === 0) {
      return v1Error(c, 412, 'no_notification_channel', '尚未配置可用的通知渠道');
    }

    const results: Array<{
      channelId: string;
      name: string;
      kind: string;
      ok: boolean;
      error: string;
    }> = [];
    const now = nowUnixSec();

    let resolvedBox: CryptoBox | undefined;
    for (const ch of channels) {
      let cfg: Record<string, string>;
      try {
        if (ch.config.trim().startsWith('v2.') && !resolvedBox) {
          resolvedBox = await CryptoBox.resolve(c.env, c.env.DB);
        }
        cfg = await decryptChannelConfig(resolvedBox, ch.id, ch.config);
      } catch {
        const errMsg = '通知渠道凭据解密失败，请核对主密钥或重新保存渠道配置';
        await c.env.DB.prepare(
          'UPDATE notification_channels SET last_error = ?, last_sent_at = NULL, updated_at = ? WHERE id = ?',
        )
          .bind(errMsg, now, ch.id)
          .run();
        results.push({
          channelId: ch.id,
          name: ch.name,
          kind: ch.kind,
          ok: false,
          error: errMsg,
        });
        continue;
      }
      let errMsg = '';
      try {
        if (this.hooks?.sendTestNotification) {
          await this.hooks.sendTestNotification(
            c.env,
            { id: ch.id, kind: ch.kind, name: ch.name, config: cfg },
            { title, body },
          );
        } else {
          await sendViaChannelConfig(ch.kind, cfg, { event: 'test', title, body });
        }
      } catch (err) {
        errMsg = scrubChannelError(err instanceof Error ? err.message : String(err), cfg);
      }
      await c.env.DB.prepare(
        'UPDATE notification_channels SET last_error = ?, last_sent_at = ?, updated_at = ? WHERE id = ?',
      )
        .bind(errMsg, errMsg ? null : now, now, ch.id)
        .run();
      results.push({
        channelId: ch.id,
        name: ch.name,
        kind: ch.kind,
        ok: errMsg === '',
        error: errMsg,
      });
    }

    await auditV1(c, p, 'notification_test', '', `${results.length} channels`, '', 'ok');
    return v1Ok(c, { results });
  }
}
