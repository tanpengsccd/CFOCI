import { ApiHttpError } from '../middleware/errors';
import { resolveBuildInfo } from '../lib/buildInfo';
import { invalidateWorkspace } from '../routes/workspace';
import { createHuntTaskRow, huntTarget, toggleHunt } from '../services/huntsvc';
import {
  MIN_AUTOMATION_INTERVAL_SEC,
  claimAutomationTaskForRun,
  normalizeAutomationSpec,
  runAutomationTaskOnce,
  type AutomationTaskRow as ServiceAutomationTaskRow,
} from '../services/autosvc';
import { ALWAYS_FREE_LIMITS } from '../services/freeTier';
import { fetchInstanceDetail, syncAllInstances } from '../services/instancesvc';
import { publishEvent } from '../services/jobsvc';
import { getAppSettings } from '../services/settings';
import { CryptoBox } from '../crypto/cryptobox';
import { newId } from '../crypto/tokens';
import { decryptChannelConfig, scrubChannelError, sendViaChannelConfig } from '../services/notify';
import { ensureSchema, listAuditLogs, nowUnixSec, writeAudit, type AuditActorKind } from '../db';
import {
  principalActorKind,
  principalAllowsAccount,
  principalHasFullScope,
  type TokenPrincipal,
} from '../apiv1/auth';
import { ALLOWED_POWER_ACTIONS } from '../apiv1/handlers';
import {
  defaultBillingSummary,
  defaultChangeInstanceIp,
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
  normalizeRegionOrDefault,
  parseSubscribedRegions,
  queryInstancesFiltered,
  toAutomationTaskDTO,
  toCapacityWatchDTO,
  toHuntTaskDTO,
  toInstanceDTO,
  toJobDTO,
  toSanitizedAccount,
  unixSecToIsoRequired,
  type AccountRow,
  type AutomationTaskRow,
  type CapacityWatchRow,
  type EcoHooks,
  type HuntTaskRow,
  type JobRow,
} from '../eco/helpers';
import {
  instanceAction as ociInstanceAction,
  listPublicIps as ociListPublicIps,
  listSecurityLists as ociListSecurityLists,
  listVcns as ociListVcns,
  terminateInstance as ociTerminateInstance,
  type InstanceActionType,
} from '../oci';
import type { Env } from '../types/env';
import { MCP_PROMPTS, MCP_RESOURCES, MCP_TOOLS, MCP_TOOL_INDEX } from './catalog';

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const RPC_FORBIDDEN = -32003;

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: RpcError;
}

class RpcFail extends Error {
  readonly rpc: RpcError;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.rpc = data !== undefined ? { code, message, data } : { code, message };
  }
}

function strArg(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

function boolArg(args: Record<string, unknown>, key: string, fallback = false): boolean {
  const val = args[key];
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return fallback;
}

function numArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const val = args[key];
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function firstNonEmpty(...vals: string[]): string {
  for (const v of vals) {
    const trimmed = v.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function toolContent(data: unknown): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

export interface McpExecutionContext {
  env: Env;
  principal: TokenPrincipal;
  clientIp: string;
  hooks?: EcoHooks;
}

async function auditMcp(
  ctx: McpExecutionContext,
  action: string,
  accountId: string,
  target: string,
  detail: string,
  result: 'ok' | 'fail' = 'ok',
): Promise<void> {
  await writeAudit(ctx.env.DB, {
    userId: ctx.principal.userId,
    actorKind: principalActorKind(ctx.principal),
    tokenId: ctx.principal.tokenId,
    action,
    accountId,
    target,
    detail,
    ip: ctx.clientIp,
    result,
  });
}

async function buildOverviewData(ctx: McpExecutionContext): Promise<Record<string, unknown>> {
  const accounts = await listAllAccounts(ctx.env.DB);
  const allowedSet = new Set<string>();
  const regionSet = new Set<string>();
  let totalAcc = 0;
  let okCnt = 0;
  let errCnt = 0;
  let disabledCnt = 0;

  for (const acc of accounts) {
    if (!principalAllowsAccount(ctx.principal, acc.id)) continue;
    totalAcc++;
    allowedSet.add(acc.id);
    if (acc.enabled !== 1) disabledCnt++;
    else if (acc.status === 'error') errCnt++;
    else if (acc.status === 'ok') okCnt++;
    for (const rg of parseSubscribedRegions(acc.subscribed_regions)) {
      regionSet.add(rg);
    }
  }

  const instances = await queryInstancesFiltered(ctx.env.DB, {
    accountIds: ctx.principal.accountIds.length > 0 ? ctx.principal.accountIds : undefined,
  });
  const byState: Record<string, number> = {};
  let instTotal = 0;
  for (const inst of instances) {
    if (!allowedSet.has(inst.account_id)) continue;
    instTotal++;
    byState[inst.lifecycle_state] = (byState[inst.lifecycle_state] ?? 0) + 1;
  }

  return {
    accounts: { total: totalAcc, ok: okCnt, error: errCnt, disabled: disabledCnt },
    instances: { total: instTotal, byState },
    regions: Array.from(regionSet).sort(),
  };
}

export async function dispatchMcpRpc(
  ctx: McpExecutionContext,
  req: RpcRequest,
): Promise<RpcResponse | null> {
  if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method.trim()) {
    return {
      jsonrpc: '2.0',
      id: req?.id ?? null,
      error: { code: RPC_INVALID_REQUEST, message: 'Invalid JSON-RPC 2.0 Request' },
    };
  }

  // Notification without `id` -> Streamable HTTP 202 Accepted
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  if (!hasId) {
    return null;
  }

  const id = req.id ?? null;
  const method = req.method.trim();
  const params = req.params && typeof req.params === 'object' ? req.params : {};

  if (method.startsWith('notifications/')) {
    return { jsonrpc: '2.0', id, result: {} };
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
        const protocolVersion = (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: 'cfoci', version: resolveBuildInfo(ctx.env).version },
            instructions:
              'CFOCI Streamable HTTP MCP Server（支持 24 项 OCI 运维工具、5 项只读资源与 3 项审计提示词）。受凭据硬隔离保护，无法修改管理员密码或导出 OCI 私钥。',
          },
        };
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };

      case 'tools/call': {
        const result = await handleToolsCall(ctx, params);
        return { jsonrpc: '2.0', id, result };
      }

      case 'resources/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: MCP_RESOURCES.map(({ uri, name, description, mimeType }) => ({
              uri,
              name,
              description,
              mimeType,
            })),
          },
        };

      case 'resources/templates/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resourceTemplates: MCP_RESOURCES.filter((r) => r.template).map((r) => ({
              uriTemplate: r.uri,
              name: r.name,
              description: r.description,
              mimeType: r.mimeType,
            })),
          },
        };

      case 'resources/read': {
        const result = await handleResourcesRead(ctx, params);
        return { jsonrpc: '2.0', id, result };
      }

      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } };

      case 'prompts/get': {
        const result = handlePromptsGet(params);
        return { jsonrpc: '2.0', id, result };
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: RPC_METHOD_NOT_FOUND, message: `Method not found: ${method}` },
        };
    }
  } catch (err) {
    if (err instanceof RpcFail) {
      return { jsonrpc: '2.0', id, error: err.rpc };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: RPC_INTERNAL_ERROR,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

async function handleToolsCall(
  ctx: McpExecutionContext,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const toolName = typeof params.name === 'string' ? params.name.trim() : '';
  if (!toolName) {
    throw new RpcFail(RPC_INVALID_PARAMS, 'tools/call 缺少有效的 name 参数');
  }
  const def = MCP_TOOL_INDEX.get(toolName);
  if (!def) {
    throw new RpcFail(RPC_METHOD_NOT_FOUND, `未知的 MCP 工具: ${toolName}`);
  }
  if (def.scope === 'mcp:full' && !principalHasFullScope(ctx.principal)) {
    throw new RpcFail(
      RPC_FORBIDDEN,
      `权限不足：工具 ${toolName} 需要 mcp:full 作用域，当前令牌仅为 read`,
    );
  }
  const args =
    params.arguments && typeof params.arguments === 'object'
      ? (params.arguments as Record<string, unknown>)
      : {};

  const data = await executeTool(ctx, toolName, args);
  return toolContent(data);
}

async function executeTool(
  ctx: McpExecutionContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const db = ctx.env.DB;
  await ensureSchema(db);
  const p = ctx.principal;

  const assertAccount = (accountId: string) => {
    if (!principalAllowsAccount(p, accountId)) {
      throw new RpcFail(RPC_FORBIDDEN, '当前令牌无权访问指定账号');
    }
  };

  switch (name) {
    // ---- 12 只读工具（mcp:read）----
    case 'cfoci_get_overview':
      return buildOverviewData(ctx);

    case 'cfoci_list_accounts': {
      const accounts = (await listAllAccounts(db))
        .filter((a) => principalAllowsAccount(p, a.id))
        .map(toSanitizedAccount);
      return { accounts };
    }

    case 'cfoci_check_account_permissions': {
      const accId = strArg(args, 'account_id');
      if (!accId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 account_id');
      assertAccount(accId);
      const acc = await getAccountById(db, accId);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '账号不存在');
      if (boolArg(args, 'refresh')) {
        const rep = ctx.hooks?.checkPermissions
          ? await ctx.hooks.checkPermissions(ctx.env, acc)
          : await defaultCheckPermissions(ctx.env, acc, ctx.hooks);
        return { accountId: accId, report: rep };
      }
      let report: unknown = null;
      if (acc.perm_report) {
        try {
          report = JSON.parse(acc.perm_report);
        } catch {
          report = null;
        }
      }
      return { accountId: accId, report };
    }

    case 'cfoci_list_instances': {
      let accountIds: string[] | undefined;
      const singleAcc = strArg(args, 'account_id');
      if (singleAcc) {
        assertAccount(singleAcc);
        accountIds = [singleAcc];
      } else if (p.accountIds.length > 0) {
        accountIds = p.accountIds;
      }
      const rg = strArg(args, 'region');
      const st = strArg(args, 'state');
      const rows = await queryInstancesFiltered(db, {
        accountIds,
        regions: rg ? [rg] : undefined,
        states: st ? [st] : undefined,
        search: strArg(args, 'search'),
        includeTerminated: boolArg(args, 'include_terminated'),
      });
      return { instances: rows.map(toInstanceDTO) };
    }

    case 'cfoci_get_instance': {
      const instId = strArg(args, 'instance_id');
      if (!instId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 instance_id');
      const inst = await getInstanceById(db, instId);
      if (!inst) throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
      assertAccount(inst.account_id);
      if (boolArg(args, 'live')) {
        const acc = await getAccountById(db, inst.account_id);
        if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '关联账号不存在');
        const box = await CryptoBox.resolve(ctx.env, db);
        const clientOverride = ctx.hooks?.ociForAccount
          ? await ctx.hooks.ociForAccount(ctx.env, acc)
          : undefined;
        return fetchInstanceDetail(ctx.env, box, inst, acc, clientOverride);
      }
      return toInstanceDTO(inst);
    }

    case 'cfoci_get_instance_traffic': {
      const instId = strArg(args, 'instance_id');
      if (!instId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 instance_id');
      const inst = await getInstanceById(db, instId);
      if (!inst) throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
      assertAccount(inst.account_id);
      const acc = await getAccountById(db, inst.account_id);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '关联账号不存在');
      return ctx.hooks?.trafficForInstance
        ? ctx.hooks.trafficForInstance(ctx.env, acc, inst)
        : defaultTrafficForInstance(ctx.env, acc, inst, ctx.hooks);
    }

    case 'cfoci_get_billing_summary': {
      const refresh = boolArg(args, 'refresh');
      const accId = strArg(args, 'account_id');
      let accounts: AccountRow[];
      if (accId) {
        assertAccount(accId);
        const acc = await getAccountById(db, accId);
        if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '账号不存在');
        accounts = [acc];
      } else {
        accounts = (await listAllAccounts(db)).filter((a) => principalAllowsAccount(p, a.id));
      }
      const summaries = ctx.hooks?.billingSummary
        ? await ctx.hooks.billingSummary(ctx.env, accounts, refresh)
        : await defaultBillingSummary(ctx.env, accounts, ctx.hooks);
      return { summaries };
    }

    case 'cfoci_get_quota': {
      const accId = strArg(args, 'account_id');
      if (!accId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 account_id');
      assertAccount(accId);
      const acc = await getAccountById(db, accId);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '账号不存在');
      return ctx.hooks?.quotaForAccount
        ? ctx.hooks.quotaForAccount(ctx.env, acc, boolArg(args, 'refresh'))
        : defaultQuotaForAccount(ctx.env, acc, ctx.hooks);
    }

    case 'cfoci_list_network_resources': {
      const accId = strArg(args, 'account_id');
      if (!accId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 account_id');
      assertAccount(accId);
      const acc = await getAccountById(db, accId);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '账号不存在');
      const client = await getOciClient(ctx.env, acc, ctx.hooks);
      const region = normalizeRegionOrDefault(strArg(args, 'region'), acc.default_region);
      const comp = acc.compartment_ocid || acc.tenancy_ocid;
      const kind = strArg(args, 'kind') || 'all';
      const out: Record<string, unknown> = { accountId: acc.id, region };
      if (kind === 'all' || kind === 'vcns') {
        out.vcns = await ociListVcns(client, region, comp);
      }
      if (kind === 'all' || kind === 'public_ips') {
        out.publicIps = await ociListPublicIps(client, region, comp, 'REGION');
      }
      if (kind === 'all' || kind === 'security_lists') {
        out.securityLists = await ociListSecurityLists(client, region, comp);
      }
      return out;
    }

    case 'cfoci_list_automation_tasks': {
      const accId = strArg(args, 'account_id');
      if (accId) assertAccount(accId);
      const kind = strArg(args, 'kind') || 'all';
      const out: Record<string, unknown> = {};

      if (kind === 'all' || kind === 'hunt') {
        const res = await db
          .prepare('SELECT * FROM hunt_tasks WHERE created_at >= 0 ORDER BY created_at DESC')
          .all<HuntTaskRow>();
        out.huntTasks = res.results
          .filter((h) => principalAllowsAccount(p, h.account_id) && (!accId || h.account_id === accId))
          .map(toHuntTaskDTO);
      }
      if (kind === 'all' || kind === 'ip_rotate' || kind === 'resize') {
        const clauses: string[] = ['created_at >= 0'];
        const params: unknown[] = [];
        if (kind === 'ip_rotate' || kind === 'resize') {
          clauses.push('kind = ?');
          params.push(kind);
        }
        if (accId) {
          clauses.push('account_id = ?');
          params.push(accId);
        }
        const res = await db
          .prepare(`SELECT * FROM automation_tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
          .bind(...params)
          .all<AutomationTaskRow>();
        out.automationTasks = res.results
          .filter((t) => principalAllowsAccount(p, t.account_id))
          .map(toAutomationTaskDTO);
      }
      if (kind === 'all' || kind === 'capacity') {
        const res = await db
          .prepare('SELECT * FROM capacity_watches WHERE created_at >= 0 ORDER BY created_at DESC')
          .all<CapacityWatchRow>();
        out.capacityWatches = res.results
          .filter((w) => principalAllowsAccount(p, w.account_id) && (!accId || w.account_id === accId))
          .map(toCapacityWatchDTO);
      }
      return out;
    }

    case 'cfoci_list_jobs': {
      const activeOnly = boolArg(args, 'active_only');
      const limit = Math.min(Math.max(Math.floor(numArg(args, 'limit', 50)), 1), 300);
      const sql = activeOnly
        ? `SELECT * FROM jobs WHERE status = 'queued' AND created_at >= 0 UNION ALL SELECT * FROM jobs WHERE status = 'running' AND created_at >= 0 ORDER BY created_at DESC LIMIT ?`
        : `SELECT * FROM jobs WHERE created_at >= 0 ORDER BY created_at DESC LIMIT ?`;
      const res = await db.prepare(sql).bind(limit).all<JobRow>();
      const restricted = p.accountIds.length > 0;
      return {
        jobs: res.results
          .filter((j) =>
            restricted
              ? Boolean(j.account_id) && principalAllowsAccount(p, j.account_id)
              : !j.account_id || principalAllowsAccount(p, j.account_id),
          )
          .map(toJobDTO),
      };
    }

    case 'cfoci_list_audit_logs': {
      const accId = strArg(args, 'account_id');
      if (accId) assertAccount(accId);
      const limit = Math.min(Math.max(Math.floor(numArg(args, 'limit', 50)), 1), 500);
      const res = await listAuditLogs(db, {
        accountId: accId || undefined,
        actorKind: (strArg(args, 'actor_kind') || undefined) as AuditActorKind | undefined,
        action: strArg(args, 'action') || undefined,
        limit,
      });
      const restricted = p.accountIds.length > 0;
      const entries = res.entries
        .filter((e) =>
          restricted
            ? Boolean(e.accountId) && principalAllowsAccount(p, e.accountId)
            : !e.accountId || principalAllowsAccount(p, e.accountId),
        )
        .map((e) => ({ ...e, createdAt: unixSecToIsoRequired(e.createdAt) }));
      return { entries, hasMore: res.hasMore };
    }

    // ---- 12 运维写工具（mcp:full）----
    case 'cfoci_sync_instances': {
      const accId = strArg(args, 'account_id');
      if (accId) assertAccount(accId);
      const targetIds = accId ? [accId] : p.accountIds.length > 0 ? p.accountIds : undefined;
      try {
        if (ctx.hooks?.syncInstances) {
          const rep = await ctx.hooks.syncInstances(ctx.env, targetIds);
          if (targetIds && targetIds.length > 0) {
            for (const id of targetIds) await invalidateWorkspace(db, id);
          } else {
            await invalidateWorkspace(db);
          }
          await auditMcp(ctx, 'mcp_sync_instances', accId, accId || 'all', '', 'ok');
          return rep;
        }
        const box = await CryptoBox.resolve(ctx.env, db);
        const report = await syncAllInstances(
          ctx.env,
          box,
          targetIds,
          ctx.hooks?.ociForAccount
            ? { clientFactory: (acc) => ctx.hooks!.ociForAccount!(ctx.env, acc as AccountRow) }
            : undefined,
        );
        if (targetIds && targetIds.length > 0) {
          for (const id of targetIds) await invalidateWorkspace(db, id);
        } else {
          await invalidateWorkspace(db);
        }
        await auditMcp(ctx, 'mcp_sync_instances', accId, accId || 'all', `instances=${report.instances}`, 'ok');
        return report;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await auditMcp(ctx, 'mcp_sync_instances', accId, accId || 'all', msg, 'fail');
        throw new RpcFail(RPC_INTERNAL_ERROR, msg);
      }
    }

    case 'cfoci_instance_power_action': {
      const instId = strArg(args, 'instance_id');
      const action = strArg(args, 'action').toUpperCase() as InstanceActionType;
      if (!instId || !action) throw new RpcFail(RPC_INVALID_PARAMS, '缺少 instance_id 或 action');
      if (!ALLOWED_POWER_ACTIONS.has(action)) {
        throw new RpcFail(RPC_INVALID_PARAMS, '不支持的电源操作 action');
      }
      const inst = await getInstanceById(db, instId);
      if (!inst) throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
      assertAccount(inst.account_id);
      const acc = await getAccountById(db, inst.account_id);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '关联账号不存在');
      try {
        let updated: Record<string, unknown>;
        if (ctx.hooks?.instanceAction) {
          updated = await ctx.hooks.instanceAction(ctx.env, acc, inst, action);
        } else {
          const client = await getOciClient(ctx.env, acc, ctx.hooks);
          const ociInst = await ociInstanceAction(client, inst.region, inst.id, action);
          await db
            .prepare('UPDATE instances SET lifecycle_state = ?, synced_at = ? WHERE id = ?')
            .bind(ociInst.lifecycleState, nowUnixSec(), inst.id)
            .run();
          updated = { ...toInstanceDTO(inst), lifecycleState: ociInst.lifecycleState };
        }
        await invalidateWorkspace(db, inst.account_id);
        await publishEvent(ctx.env, {
          type: 'instance.updated',
          accountId: inst.account_id,
          instanceId: inst.id,
          state: String(updated.lifecycleState ?? ''),
        });
        await auditMcp(ctx, 'mcp_instance_power', inst.account_id, inst.display_name, action, 'ok');
        return { instance: updated };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await auditMcp(ctx, 'mcp_instance_power', inst.account_id, inst.display_name, `${action}: ${msg}`, 'fail');
        throw new RpcFail(RPC_INTERNAL_ERROR, msg);
      }
    }

    case 'cfoci_change_instance_ip': {
      const instId = strArg(args, 'instance_id');
      if (!instId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 instance_id');
      const inst = await getInstanceById(db, instId);
      if (!inst) throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
      assertAccount(inst.account_id);
      const acc = await getAccountById(db, inst.account_id);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '关联账号不存在');
      try {
        const res = ctx.hooks?.changeInstanceIp
          ? await ctx.hooks.changeInstanceIp(ctx.env, acc, inst)
          : await defaultChangeInstanceIp(ctx.env, acc, inst, ctx.hooks);
        await invalidateWorkspace(db, inst.account_id);
        await auditMcp(
          ctx,
          'mcp_change_ip',
          inst.account_id,
          inst.display_name,
          `${String(res.oldIp ?? '')} -> ${String(res.newIp ?? '')}`,
          'ok',
        );
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await auditMcp(ctx, 'mcp_change_ip', inst.account_id, inst.display_name, msg, 'fail');
        throw new RpcFail(RPC_INTERNAL_ERROR, msg);
      }
    }

    case 'cfoci_toggle_amd_500m': {
      const instId = strArg(args, 'instance_id');
      if (!instId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 instance_id');
      if (!Object.prototype.hasOwnProperty.call(args, 'enable')) {
        throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 enable');
      }
      const enable = boolArg(args, 'enable');
      const inst = await getInstanceById(db, instId);
      if (!inst) throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
      assertAccount(inst.account_id);
      const acc = await getAccountById(db, inst.account_id);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '关联账号不存在');
      try {
        const res = ctx.hooks?.toggleNlb500m
          ? await ctx.hooks.toggleNlb500m(
              ctx.env,
              acc,
              inst,
              enable,
              numArg(args, 'ssh_port', 22),
              boolArg(args, 'allow_paid_fallback'),
            )
          : await defaultToggleNlb500m(
              ctx.env,
              acc,
              inst,
              enable,
              numArg(args, 'ssh_port', 22),
              boolArg(args, 'allow_paid_fallback'),
              ctx.hooks,
            );
        await invalidateWorkspace(db, inst.account_id);
        await auditMcp(ctx, 'mcp_toggle_amd_500m', inst.account_id, inst.display_name, `enable=${enable}`, 'ok');
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await auditMcp(ctx, 'mcp_toggle_amd_500m', inst.account_id, inst.display_name, msg, 'fail');
        if ((err as Error & { code?: string })?.code === 'nlb_free_quota_exceeded') {
          throw new RpcFail(RPC_INVALID_PARAMS, msg);
        }
        throw new RpcFail(RPC_INTERNAL_ERROR, msg);
      }
    }

    case 'cfoci_create_hunt_task': {
      const accId = strArg(args, 'account_id');
      const shape = strArg(args, 'shape');
      const imageId = strArg(args, 'image_id');
      if (!accId || !shape || !imageId) {
        throw new RpcFail(RPC_INVALID_PARAMS, '缺少 account_id、shape 或 image_id');
      }
      assertAccount(accId);
      const acc = await getAccountById(db, accId);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '账号不存在');
      const region = normalizeRegionOrDefault(strArg(args, 'region'), acc.default_region);
      const interval = numArg(args, 'interval_seconds', 60);
      const displayName = firstNonEmpty(strArg(args, 'display_name'), strArg(args, 'name'), 'cfoci-hunt');
      const isFlexShape = shape.toLowerCase().includes('.flex');
      const hasExplicitOcpus = args.ocpus !== undefined && args.ocpus !== null && args.ocpus !== '';
      const hasExplicitMem =
        args.memory_in_gbs !== undefined && args.memory_in_gbs !== null && args.memory_in_gbs !== '';
      const spec = {
        displayName,
        shape,
        ocpus: hasExplicitOcpus ? numArg(args, 'ocpus', 0) : isFlexShape ? ALWAYS_FREE_LIMITS.armOcpus : 0,
        memoryInGbs: hasExplicitMem
          ? numArg(args, 'memory_in_gbs', 0)
          : isFlexShape
            ? ALWAYS_FREE_LIMITS.armMemoryGb
            : 0,
        imageId,
        subnetId: strArg(args, 'subnet_id') || undefined,
        autoCreateNetwork: boolArg(args, 'auto_create_network', true),
        assignPublicIp: true,
      };
      try {
        const created = await createHuntTaskRow(db, {
          accountId: acc.id, region, name: firstNonEmpty(strArg(args, 'name'), displayName),
          spec, ads: [], intervalSeconds: interval, precheckCapacity: true, maxAttempts: 0,
          targetCount: huntTarget(args),
        });
        await auditMcp(ctx, 'mcp_create_hunt', acc.id, created.name, region, 'ok');
        return { task: toHuntTaskDTO(created) };
      } catch (err) {
        if (err instanceof ApiHttpError) throw new RpcFail(RPC_INVALID_PARAMS, err.message);
        throw err;
      }
    }

    case 'cfoci_toggle_hunt_task': {
      const taskId = strArg(args, 'task_id');
      const action = strArg(args, 'action').toLowerCase();
      if (!taskId || (action !== 'pause' && action !== 'resume')) {
        throw new RpcFail(RPC_INVALID_PARAMS, 'task_id 必填且 action 仅支持 pause 或 resume');
      }
      const existing = await db.prepare('SELECT * FROM hunt_tasks WHERE id = ?').bind(taskId).first<HuntTaskRow>();
      if (!existing) throw new RpcFail(RPC_INVALID_PARAMS, '抢机任务不存在');
      assertAccount(existing.account_id);
      const nextState = action === 'pause' ? 'paused' : 'running';
      const updated = await toggleHunt(db, taskId, nextState);
      if (!updated) throw new RpcFail(RPC_INVALID_PARAMS, '任务执行中或已完成');
      await auditMcp(ctx, 'mcp_toggle_hunt', updated!.account_id, updated!.name, nextState, 'ok');
      return { task: toHuntTaskDTO(updated!) };
    }

    case 'cfoci_create_ip_rotate_task': {
      const accId = strArg(args, 'account_id');
      const instId = strArg(args, 'instance_id');
      if (!accId || !instId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少 account_id 或 instance_id');
      assertAccount(accId);
      const acc = await getAccountById(db, accId);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '账号不存在');
      const region = normalizeRegionOrDefault(strArg(args, 'region'), acc.default_region);
      const interval = Math.max(MIN_AUTOMATION_INTERVAL_SEC, Math.floor(numArg(args, 'interval_sec', 60)));
      let specJson: string;
      try {
        specJson = normalizeAutomationSpec(
          'ip_rotate',
          instId,
          args.spec && typeof args.spec === 'object' ? (args.spec as Record<string, unknown>) : undefined,
        );
      } catch (err) {
        if (err instanceof ApiHttpError) throw new RpcFail(RPC_INVALID_PARAMS, err.message);
        throw err;
      }
      const now = nowUnixSec();
      const id = newId();
      await db
        .prepare(
          `INSERT INTO automation_tasks (id, kind, account_id, region, instance_id, instance_name, state, spec_json, interval_sec, next_run_at, created_at, updated_at)
           VALUES (?, 'ip_rotate', ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
        )
        .bind(id, acc.id, region, instId, firstNonEmpty(strArg(args, 'instance_name'), instId), specJson, interval, now, now, now)
        .run();
      const created = await db.prepare('SELECT * FROM automation_tasks WHERE id = ?').bind(id).first<AutomationTaskRow>();
      await auditMcp(ctx, 'mcp_create_ip_rotate', acc.id, created!.instance_name, created!.id, 'ok');
      return { task: toAutomationTaskDTO(created!) };
    }

    case 'cfoci_toggle_ip_rotate_task': {
      const taskId = strArg(args, 'task_id');
      const action = strArg(args, 'action').toLowerCase();
      if (!taskId || !['pause', 'resume', 'start', 'run'].includes(action)) {
        throw new RpcFail(RPC_INVALID_PARAMS, 'action 仅支持 pause、resume 或 run');
      }
      const existing = await db
        .prepare('SELECT * FROM automation_tasks WHERE id = ?')
        .bind(taskId)
        .first<AutomationTaskRow>();
      if (!existing) throw new RpcFail(RPC_INVALID_PARAMS, '自动化任务不存在');
      assertAccount(existing.account_id);
      const now = nowUnixSec();

      if (action === 'run') {
        let claimed: ServiceAutomationTaskRow;
        try {
          claimed = await claimAutomationTaskForRun(db, taskId);
        } catch (err) {
          if (err instanceof ApiHttpError) throw new RpcFail(RPC_INVALID_PARAMS, err.message);
          throw err;
        }
        try {
          let updated: AutomationTaskRow;
          if (ctx.hooks?.runIpTaskNow) {
            try {
              updated = await ctx.hooks.runIpTaskNow(ctx.env, claimed);
            } finally {
              await db
                .prepare('UPDATE automation_tasks SET locked_until = 0 WHERE id = ? AND locked_until = ?')
                .bind(taskId, claimed.locked_until)
                .run()
                .catch(() => undefined);
            }
          } else {
            const box = await CryptoBox.resolve(ctx.env, db);
            updated = await runAutomationTaskOnce(ctx.env, box, claimed);
          }
          await auditMcp(
            ctx,
            'mcp_toggle_ip_rotate',
            updated.account_id,
            updated.instance_name,
            `action=run state=${updated.state} attempts=${updated.attempts}`,
            'ok',
          );
          return { task: toAutomationTaskDTO(updated) };
        } catch (err) {
          await db
            .prepare('UPDATE automation_tasks SET locked_until = 0 WHERE id = ? AND locked_until = ?')
            .bind(taskId, claimed.locked_until)
            .run()
            .catch(() => undefined);
          const msg = err instanceof Error ? err.message : String(err);
          await auditMcp(ctx, 'mcp_toggle_ip_rotate', existing.account_id, existing.instance_name, `run: ${msg}`, 'fail');
          throw new RpcFail(RPC_INTERNAL_ERROR, msg);
        }
      }

      const nextState = action === 'pause' ? 'paused' : 'running';
      const upd = await db
        .prepare(
          `UPDATE automation_tasks
           SET state = ?, next_run_at = CASE WHEN ? = 'running' THEN ? ELSE next_run_at END, updated_at = ?
           WHERE id = ? AND locked_until <= ? AND state IN ('running', 'paused')`,
        )
        .bind(nextState, nextState, now, now, taskId, now)
        .run();
      if (Number(upd.meta.changes ?? 0) !== 1) {
        throw new RpcFail(RPC_INVALID_PARAMS, '自动化任务正在执行中或已结束');
      }
      const updated = await db
        .prepare('SELECT * FROM automation_tasks WHERE id = ?')
        .bind(taskId)
        .first<AutomationTaskRow>();
      await auditMcp(ctx, 'mcp_toggle_ip_rotate', updated!.account_id, updated!.instance_name, nextState, 'ok');
      return { task: toAutomationTaskDTO(updated!) };
    }

    case 'cfoci_sync_cloudflare_dns': {
      if (p.accountIds.length > 0) {
        throw new RpcFail(RPC_FORBIDDEN, '账号受限令牌无权调用全局 Cloudflare DNS 同步工具 (account_scope_restricted)', {
          code: 'account_scope_restricted',
        });
      }
      const nameVal = firstNonEmpty(strArg(args, 'name'), strArg(args, 'record_name'));
      const contentVal = firstNonEmpty(strArg(args, 'content'), strArg(args, 'ip'));
      if (!nameVal || !contentVal) {
        throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 name 或 content');
      }
      const rawType = strArg(args, 'type').toUpperCase();
      const ipVersion: 'ipv4' | 'ipv6' | '' = rawType === 'AAAA' ? 'ipv6' : rawType === 'A' ? 'ipv4' : '';
      try {
        const res = ctx.hooks?.syncCloudflareDns
          ? await ctx.hooks.syncCloudflareDns(ctx.env, {
              zoneId: strArg(args, 'zone_id'),
              recordName: nameVal,
              ip: contentVal,
              ipVersion,
              proxied: Object.prototype.hasOwnProperty.call(args, 'proxied') ? boolArg(args, 'proxied') : undefined,
              ttl: numArg(args, 'ttl', 1),
            })
          : await defaultSyncCloudflareDns(ctx.env, {
              zoneId: strArg(args, 'zone_id'),
              recordName: nameVal,
              ip: contentVal,
              ipVersion,
              proxied: Object.prototype.hasOwnProperty.call(args, 'proxied') ? boolArg(args, 'proxied') : undefined,
              ttl: numArg(args, 'ttl', 1),
            });
        await auditMcp(ctx, 'mcp_cf_dns_sync', '', nameVal, `${String(res.action ?? 'synced')} -> ${contentVal}`, 'ok');
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await auditMcp(ctx, 'mcp_cf_dns_sync', '', nameVal, msg, 'fail');
        throw new RpcFail(RPC_INTERNAL_ERROR, msg);
      }
    }

    case 'cfoci_check_cloudflare_token': {
      if (p.accountIds.length > 0) {
        throw new RpcFail(RPC_FORBIDDEN, '账号受限令牌无权调用全局 Cloudflare 凭据检测工具 (account_scope_restricted)', {
          code: 'account_scope_restricted',
        });
      }
      try {
        const st = ctx.hooks?.checkCloudflareToken
          ? await ctx.hooks.checkCloudflareToken(ctx.env)
          : await defaultCheckCloudflareToken(ctx.env);
        await auditMcp(ctx, 'mcp_cf_token_check', '', 'cloudflare', '', 'ok');
        return st;
      } catch (err) {
        throw new RpcFail(RPC_INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
      }
    }

    case 'cfoci_terminate_instance': {
      const instId = strArg(args, 'instance_id');
      if (!instId) throw new RpcFail(RPC_INVALID_PARAMS, '缺少必填参数 instance_id');
      if (!boolArg(args, 'confirm')) {
        throw new RpcFail(RPC_INVALID_PARAMS, '终止实例为不可逆高危操作，必须显式传入 confirm: true');
      }
      const appSettings = await getAppSettings(db);
      if (!appSettings.allowTerminate) {
        throw new RpcFail(RPC_FORBIDDEN, '系统策略已禁用终止实例操作');
      }
      const inst = await getInstanceById(db, instId);
      if (!inst) throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
      assertAccount(inst.account_id);
      const acc = await getAccountById(db, inst.account_id);
      if (!acc) throw new RpcFail(RPC_INVALID_PARAMS, '关联账号不存在');
      const preserve = boolArg(args, 'preserve_boot_volume');
      try {
        if (ctx.hooks?.terminateInstance) {
          await ctx.hooks.terminateInstance(ctx.env, acc, inst, preserve);
        } else {
          const client = await getOciClient(ctx.env, acc, ctx.hooks);
          await ociTerminateInstance(client, inst.region, inst.id, preserve);
        }
        await db
          .prepare(`UPDATE instances SET lifecycle_state = 'TERMINATING', synced_at = ? WHERE id = ?`)
          .bind(nowUnixSec(), inst.id)
          .run();
        await invalidateWorkspace(db, inst.account_id);
        await publishEvent(ctx.env, {
          type: 'instance.removed',
          accountId: inst.account_id,
          instanceId: inst.id,
        });
        await auditMcp(ctx, 'mcp_terminate_instance', inst.account_id, inst.display_name, `preserveBoot=${preserve}`, 'ok');
        return { terminated: true, instanceId: inst.id };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await auditMcp(ctx, 'mcp_terminate_instance', inst.account_id, inst.display_name, msg, 'fail');
        throw new RpcFail(RPC_INTERNAL_ERROR, msg);
      }
    }

    case 'cfoci_send_test_notification': {
      if (p.accountIds.length > 0) {
        throw new RpcFail(RPC_FORBIDDEN, '账号受限令牌无权调用全局测试通知工具 (account_scope_restricted)', {
          code: 'account_scope_restricted',
        });
      }
      const title = firstNonEmpty(strArg(args, 'title'), 'CFOCI MCP 测试通知');
      const body = firstNonEmpty(
        strArg(args, 'body'),
        '这是一条由 Streamable HTTP /mcp 触发的连通性测试消息。',
      );
      const channelId = strArg(args, 'channel_id');
      type ChRow = { id: string; kind: string; name: string; config: string; enabled: number };
      let channels: ChRow[];
      if (channelId) {
        const ch = await db
          .prepare('SELECT id, kind, name, config, enabled FROM notification_channels WHERE id = ?')
          .bind(channelId)
          .first<ChRow>();
        if (!ch) throw new RpcFail(RPC_INVALID_PARAMS, '通知渠道不存在');
        channels = [ch];
      } else {
        const res = await db
          .prepare('SELECT id, kind, name, config, enabled FROM notification_channels WHERE enabled = 1 ORDER BY created_at ASC')
          .all<ChRow>();
        channels = res.results;
      }
      if (channels.length === 0) {
        throw new RpcFail(RPC_INVALID_PARAMS, '尚未配置可用的通知渠道');
      }
      const results: Array<{ channelId: string; name: string; kind: string; ok: boolean; error: string }> = [];
      const now = nowUnixSec();
      let resolvedBox: CryptoBox | undefined;
      for (const ch of channels) {
        let cfg: Record<string, string>;
        try {
          if (ch.config.trim().startsWith('v2.') && !resolvedBox) {
            resolvedBox = await CryptoBox.resolve(ctx.env, db);
          }
          cfg = await decryptChannelConfig(resolvedBox, ch.id, ch.config);
        } catch {
          const errMsg = '通知渠道凭据解密失败，请核对主密钥或重新保存渠道配置';
          await db
            .prepare('UPDATE notification_channels SET last_error = ?, last_sent_at = NULL, updated_at = ? WHERE id = ?')
            .bind(errMsg, now, ch.id)
            .run();
          results.push({ channelId: ch.id, name: ch.name, kind: ch.kind, ok: false, error: errMsg });
          continue;
        }
        let errMsg = '';
        try {
          if (ctx.hooks?.sendTestNotification) {
            await ctx.hooks.sendTestNotification(
              ctx.env,
              { id: ch.id, kind: ch.kind, name: ch.name, config: cfg },
              { title, body },
            );
          } else {
            await sendViaChannelConfig(ch.kind, cfg, { event: 'test', title, body });
          }
        } catch (err) {
          errMsg = scrubChannelError(err instanceof Error ? err.message : String(err), cfg);
        }
        await db
          .prepare('UPDATE notification_channels SET last_error = ?, last_sent_at = ?, updated_at = ? WHERE id = ?')
          .bind(errMsg, errMsg ? null : now, now, ch.id)
          .run();
        results.push({ channelId: ch.id, name: ch.name, kind: ch.kind, ok: errMsg === '', error: errMsg });
      }
      await auditMcp(ctx, 'mcp_notification_test', '', `${results.length} channels`, '', 'ok');
      return { results };
    }

    default:
      throw new RpcFail(RPC_METHOD_NOT_FOUND, `未实现的工具: ${name}`);
  }
}

async function handleResourcesRead(
  ctx: McpExecutionContext,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
  if (!uri) {
    throw new RpcFail(RPC_INVALID_PARAMS, 'resources/read 缺少 uri 参数');
  }
  const db = ctx.env.DB;
  await ensureSchema(db);
  const p = ctx.principal;

  let data: unknown;
  if (uri === 'cfoci://overview') {
    data = await buildOverviewData(ctx);
  } else if (uri === 'cfoci://accounts') {
    const accounts = (await listAllAccounts(db))
      .filter((a) => principalAllowsAccount(p, a.id))
      .map(toSanitizedAccount);
    data = { accounts };
  } else if (uri === 'cfoci://instances') {
    const rows = await queryInstancesFiltered(db, {
      accountIds: p.accountIds.length > 0 ? p.accountIds : undefined,
    });
    data = { instances: rows.map(toInstanceDTO) };
  } else if (uri === 'cfoci://audit-logs') {
    const res = await listAuditLogs(db, { limit: 100 });
    const restricted = p.accountIds.length > 0;
    const entries = res.entries
      .filter((e) =>
        restricted
          ? Boolean(e.accountId) && principalAllowsAccount(p, e.accountId)
          : !e.accountId || principalAllowsAccount(p, e.accountId),
      )
      .map((e) => ({ ...e, createdAt: unixSecToIsoRequired(e.createdAt) }));
    data = { entries, hasMore: res.hasMore };
  } else if (uri.startsWith('cfoci://instances/')) {
    const instId = uri.slice('cfoci://instances/'.length).trim();
    if (!instId || instId === '{id}') {
      throw new RpcFail(RPC_INVALID_PARAMS, '请在 URI 中提供具体的实例 OCID');
    }
    const inst = await getInstanceById(db, instId);
    if (!inst) {
      throw new RpcFail(RPC_INVALID_PARAMS, '实例不存在');
    }
    if (!principalAllowsAccount(p, inst.account_id)) {
      throw new RpcFail(RPC_FORBIDDEN, '当前令牌无权访问指定账号');
    }
    data = toInstanceDTO(inst);
  } else {
    throw new RpcFail(RPC_INVALID_PARAMS, `未知的资源 URI: ${uri}`);
  }

  return {
    contents: [
      {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function handlePromptsGet(params: Record<string, unknown>): Record<string, unknown> {
  const name = typeof params.name === 'string' ? params.name.trim() : '';
  if (!name) {
    throw new RpcFail(RPC_INVALID_PARAMS, 'prompts/get 缺少 name 参数');
  }
  const args =
    params.arguments && typeof params.arguments === 'object'
      ? (params.arguments as Record<string, unknown>)
      : {};

  switch (name) {
    case 'oci-fleet-health-audit': {
      const id = strArg(args, 'account_id');
      const scope = id ? `账号 ${id}` : '全部授权 OCI 账号';
      return {
        description: '跨账号 OCI 资产健康巡检',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `请针对 ${scope} 执行一次完整的健康巡检：1) 调用 cfoci_get_overview 与 cfoci_list_accounts 核对凭据状态；2) 调用 cfoci_list_instances 检查异常 STOPPED 实例；3) 调用 cfoci_list_jobs 与 cfoci_list_automation_tasks 检查失败或阻塞的后台任务；4) 输出按风险分级（P0/P1/P2）的中文整改清单。`,
            },
          },
        ],
      };
    }

    case 'oci-free-tier-quota-review': {
      const id = strArg(args, 'account_id');
      const scope = id ? `账号 ${id}` : '全部授权 OCI 账号';
      return {
        description: '永久免费额度与账单风控审查',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `请针对 ${scope} 审查免费额度与潜在计费风险：1) 调用 cfoci_list_accounts 区分 FREE_TRIAL 与 PAY_AS_YOU_GO；2) 逐个调用 cfoci_get_quota 与 cfoci_get_billing_summary 检查 ARM OCPU/内存、E2.1.Micro、块存储与本月费用；3) 对高流量实例调用 cfoci_get_instance_traffic 核对 10TB 免费出站余量；4) 给出防反薅与降本建议。`,
            },
          },
        ],
      };
    }

    case 'oci-network-exposure-audit': {
      const accId = strArg(args, 'account_id');
      if (!accId) {
        throw new RpcFail(RPC_INVALID_PARAMS, 'oci-network-exposure-audit 需要提供 account_id 参数');
      }
      const rg = strArg(args, 'region');
      const regionHint = rg ? `区域 ${rg}` : '默认区域';
      return {
        description: 'OCI 网络与安全列表暴露面审计',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `请审计账号 ${accId}（${regionHint}）的网络暴露面：1) 调用 cfoci_list_network_resources 拉取全部 VCN、公网 IP 与安全列表；2) 标出所有 0.0.0.0/0 全端口放通规则及高危管理端口（22/3389/5432/6379 等）暴露；3) 检查是否存在缺少出站规则导致实例失联的安全列表；4) 给出最小权限收紧方案。`,
            },
          },
        ],
      };
    }

    default:
      throw new RpcFail(RPC_INVALID_PARAMS, `未知的 Prompt: ${name}`);
  }
}
