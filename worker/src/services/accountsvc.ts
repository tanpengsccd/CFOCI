import { suggestAccountCode } from '../accountIdentity';
export { suggestAccountCode };
import { newId, type CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { ApiHttpError } from '../middleware/errors';
import {
  OciClient,
  OciKeyError,
  OciSigner,
  checkPermissions,
  computeOciKeyFingerprint,
  getCurrentUser,
  getTenancy,
  isOciApiError,
  listRegionSubscriptions,
  listSubscriptions,
  normalizeRegion,
  pickPrimarySubscription,
  type OciClientOptions,
  type PermissionReport,
  type PermissionStatus,
} from '../oci';
import type { Env } from '../types/env';
import { getRuntimeFetch, runtimeNowSec } from './runtime';

export interface AccountRow {
  id: string;
  alias: string;
  code: string;
  color_index: number;
  tenancy_ocid: string;
  user_ocid: string;
  fingerprint: string;
  key_ciphertext: string;
  key_nonce: string;
  default_region: string;
  compartment_ocid: string;
  enabled: number;
  status: 'unchecked' | 'ok' | 'error';
  status_message: string;
  last_checked_at: number | null;
  subscribed_regions: string;
  home_region: string;
  email: string;
  tenancy_name: string;
  payment_model: string;
  subscription_state: string;
  subscription_starts_at: number | null;
  subscription_ends_at: number | null;
  perm_summary: string;
  perm_report: string;
  created_at: number;
  updated_at: number;
}

export interface PermSummaryDTO {
  ok: number;
  missing: number;
  unknown: number;
  checkedAt: string;
}

export interface PermNeedDTO {
  perm: string;
  type: string;
  verb: string;
  status: 'ok' | 'missing' | 'unknown';
  source?: 'probe' | 'policy';
  via?: string;
  reason?: string;
}

export interface PermItemDTO {
  key: string;
  category: 'compute' | 'network' | 'storage' | 'account';
  label: string;
  status: 'ok' | 'missing' | 'unknown';
  reason?: string;
  fix?: string[];
  needs: PermNeedDTO[];
}

export interface PermReportDTO {
  checkedAt: string;
  policy: 'ok' | 'partial' | 'unavailable';
  policyNote?: string[];
  groups: string[];
  summary: PermSummaryDTO;
  items: PermItemDTO[];
  missingPolicyStatements?: string[];
  missingPolicyText?: string;
}

export interface AccountDTO {
  id: string;
  alias: string;
  code: string;
  colorIndex: number;
  tenancyOcid: string;
  userOcid: string;
  fingerprint: string;
  defaultRegion: string;
  compartmentOcid: string;
  enabled: boolean;
  status: 'unchecked' | 'ok' | 'error';
  statusMessage: string;
  accountMayBeInvalid?: boolean;
  lastCheckedAt: string | null;
  paymentModel?: string;
  subscriptionState?: string;
  subscriptionStartsAt?: string | null;
  subscriptionEndsAt?: string | null;
  subscribedRegions: string[] | null;
  homeRegion: string;
  email: string;
  tenancyName: string;
  createdAt: string;
  updatedAt: string;
  permissions?: PermSummaryDTO | null;
}

export interface CheckStepDTO {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface CheckResultDTO {
  ok: boolean;
  steps: CheckStepDTO[];
  userName?: string;
  userEmail?: string;
  tenancyName?: string;
  regions?: string[];
  homeRegion?: string;
  paymentModel?: string;
  subscriptionState?: string;
  subscriptionStartsAt?: number | null;
  subscriptionEndsAt?: number | null;
  errorCode?: string;
  errorText?: string;
  advice?: string;
  accountMayBeInvalid?: boolean;
  accountFatal: boolean;
}

export function accountKeyAad(accountId: string): string {
  return `account:${accountId}:private_key`;
}

function mapPermStatus(s: PermissionStatus): 'ok' | 'missing' | 'unknown' {
  if (s === 'allowed') return 'ok';
  if (s === 'denied') return 'missing';
  return 'unknown';
}

export function mapPermReportToDto(report: PermissionReport): PermReportDTO {
  return {
    checkedAt: report.checkedAt,
    policy: report.policy,
    policyNote: report.policyNote,
    groups: report.groups,
    summary: {
      ok: report.summary.allowed,
      missing: report.summary.denied,
      unknown: report.summary.unknown,
      checkedAt: report.summary.checkedAt,
    },
    items: report.items.map((item) => ({
      key: item.key,
      category: item.category,
      label: item.label,
      status: mapPermStatus(item.status),
      reason: item.reason,
      fix: item.fix,
      needs: item.needs.map((n) => ({
        perm: n.perm,
        type: n.type,
        verb: n.verb,
        status: mapPermStatus(n.status),
        source: n.source,
        via: n.via,
        reason: n.reason,
      })),
    })),
    missingPolicyStatements: report.missingPolicyStatements,
    missingPolicyText: report.missingPolicyText,
  };
}

function unixToIsoOrNull(sec: number | null | undefined): string | null {
  if (!sec || sec <= 0) return null;
  return new Date(sec * 1000).toISOString();
}

export function rowToAccountDto(row: AccountRow): AccountDTO {
  const subscribedRegions = row.subscribed_regions
    ? row.subscribed_regions
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

  let permissions: PermSummaryDTO | null = null;
  if (row.perm_summary) {
    try {
      permissions = JSON.parse(row.perm_summary) as PermSummaryDTO;
    } catch {
      permissions = null;
    }
  }

  return {
    id: row.id,
    alias: row.alias,
    code: row.code,
    colorIndex: row.color_index,
    tenancyOcid: row.tenancy_ocid,
    userOcid: row.user_ocid,
    fingerprint: row.fingerprint,
    defaultRegion: row.default_region,
    compartmentOcid: row.compartment_ocid,
    enabled: row.enabled !== 0,
    status: row.status,
    statusMessage: row.status_message.replace(/^iam_auth_failed: /, ''),
    accountMayBeInvalid: row.status_message.startsWith('iam_auth_failed: '),
    lastCheckedAt: unixToIsoOrNull(row.last_checked_at),
    paymentModel: row.payment_model || undefined,
    subscriptionState: row.subscription_state || undefined,
    subscriptionStartsAt: unixToIsoOrNull(row.subscription_starts_at),
    subscriptionEndsAt: unixToIsoOrNull(row.subscription_ends_at),
    subscribedRegions,
    homeRegion: row.home_region,
    email: row.email,
    tenancyName: row.tenancy_name,
    createdAt: new Date(row.created_at * 1000).toISOString(),
    updatedAt: new Date(row.updated_at * 1000).toISOString(),
    permissions,
  };
}

export async function listAccounts(db: D1Database): Promise<AccountRow[]> {
  await ensureSchema(db);
  const res = await db
    .prepare('SELECT * FROM accounts WHERE created_at >= 0 ORDER BY created_at ASC')
    .all<AccountRow>();
  return res.results;
}

export async function getAccountRow(db: D1Database, id: string): Promise<AccountRow | null> {
  await ensureSchema(db);
  return db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first<AccountRow>();
}

export async function decryptAccountKey(box: CryptoBox, row: AccountRow): Promise<string> {
  return box.decrypt(row.key_ciphertext, accountKeyAad(row.id));
}

export async function buildOciClientForAccount(
  _env: Env,
  box: CryptoBox,
  row: AccountRow,
  opts: OciClientOptions = {},
): Promise<OciClient> {
  const privateKeyPem = await decryptAccountKey(box, row);
  return new OciClient(
    {
      tenancyOcid: row.tenancy_ocid,
      userOcid: row.user_ocid,
      fingerprint: row.fingerprint,
      region: row.default_region,
      privateKeyPem,
    },
    {
      fetchImpl: getRuntimeFetch(),
      skipOfflineValidation: true,
      ...opts,
    },
  );
}

export function buildOciClientFromDraft(
  draft: {
    tenancyOcid: string;
    userOcid: string;
    fingerprint: string;
    region: string;
    privateKeyPem: string;
  },
  opts: OciClientOptions = {},
): OciClient {
  return new OciClient(draft, {
    fetchImpl: getRuntimeFetch(),
    ...opts,
  });
}

export interface CreateAccountParams {
  alias: string;
  code?: string;
  colorIndex?: number;
  tenancyOcid: string;
  userOcid: string;
  fingerprint: string;
  privateKeyPem: string;
  defaultRegion: string;
  compartmentOcid?: string;
}

export async function createAccountRow(
  db: D1Database,
  box: CryptoBox,
  input: CreateAccountParams,
): Promise<AccountRow> {
  await ensureSchema(db);
  const alias = input.alias.trim();
  const explicit = input.code?.trim().toUpperCase();
  const tenancyOcid = input.tenancyOcid.trim();
  const userOcid = input.userOcid.trim();
  const region = normalizeRegion(input.defaultRegion);
  const privateKeyPem = input.privateKeyPem.trim();
  let fingerprint = input.fingerprint.trim().toLowerCase();

  if (!alias || !tenancyOcid || !userOcid || !region || !privateKeyPem) {
    throw new ApiHttpError(400, 'missing_fields', '请完整填写账号别名、OCID、区域与私钥');
  }

  // 自动校验私钥与指纹一致性（若指纹留空则自动计算）
  try {
    const computedFp = computeOciKeyFingerprint(privateKeyPem);
    if (!fingerprint) {
      fingerprint = computedFp;
    } else if (fingerprint !== computedFp) {
      throw new ApiHttpError(
        422,
        'fingerprint_mismatch',
        `公钥指纹与私钥不匹配（配置为 ${fingerprint}，实际私钥指纹为 ${computedFp}）`,
      );
    }
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    if (err instanceof OciKeyError) {
      throw new ApiHttpError(422, err.code.toLowerCase(), err.message);
    }
    throw err;
  }

  // 验证 OCID 格式
  new OciSigner({
    tenancyOcid,
    userOcid,
    fingerprint,
    region,
    privateKeyPem,
  }).validateOffline();

  const existingCount = await db
    .prepare('SELECT COUNT(*) AS cnt FROM accounts')
    .first<{ cnt: number }>();
  const colorIndex =
    typeof input.colorIndex === 'number' && Number.isInteger(input.colorIndex) && input.colorIndex >= 0
      ? input.colorIndex % 8
      : (existingCount?.cnt ?? 0) % 8;

  const id = newId();
  const now = runtimeNowSec();
  const ciphertext = await box.encrypt(privateKeyPem, accountKeyAad(id));
  const compartmentOcid = (input.compartmentOcid ?? '').trim() || tenancyOcid;

  // 并发占用时重新读取，显式代号始终尊重调用者。
  for (let attempt = 0; ; attempt++) {
    const code = explicit || suggestAccountCode('', region,
      (await db.prepare('SELECT code FROM accounts').all<{ code: string }>()).results.map(row => row.code));
    try {
      await db
        .prepare(
          `INSERT INTO accounts (
            id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint,
            key_ciphertext, key_nonce, default_region, compartment_ocid,
            enabled, status, status_message, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 1, 'unchecked', '', ?, ?)`,
        )
        .bind(
          id,
          alias,
          code,
          colorIndex,
          tenancyOcid,
          userOcid,
          fingerprint,
          ciphertext,
          region,
          compartmentOcid,
          now,
          now,
        )
        .run();
      break;
    } catch (err) {
      if (!/UNIQUE constraint failed: accounts[.]code/i.test(String(err))) throw err;
      if (explicit || attempt >= 4) throw new ApiHttpError(409, 'code_taken', '短代号已占用');
    }
  }

  return (await getAccountRow(db, id))!;
}

export async function runCredentialCheck(
  client: OciClient,
  regionOverride?: string,
): Promise<CheckResultDTO> {
  const steps: CheckStepDTO[] = [];
  const targetRegion = normalizeRegion(regionOverride || client.defaultRegion) || client.defaultRegion;

  try {
    client.signer.validateOffline();
    steps.push({ key: 'offline', label: '私钥与指纹离线核对', ok: true, detail: '格式与指纹一致' });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    steps.push({ key: 'offline', label: '私钥与指纹离线核对', ok: false, detail });
    return { ok: false, steps, errorCode: 'offline_invalid', errorText: detail, accountFatal: true };
  }

  let userName = '';
  let userEmail = '';
  try {
    const user = await getCurrentUser(client);
    userName = user.name;
    userEmail = user.email ?? '';
    steps.push({
      key: 'user',
      label: 'IAM 用户认证',
      ok: true,
      detail: `${user.name}${userEmail ? ` (${userEmail})` : ''}`,
    });
  } catch (err) {
    const ociErr = isOciApiError(err) ? err : null;
    const detail = err instanceof Error ? err.message : String(err);
    steps.push({ key: 'user', label: 'IAM 用户认证', ok: false, detail });
    return {
      ok: false,
      steps,
      errorCode: ociErr?.code || 'auth_failed',
      errorText: detail,
      ...(ociErr?.status === 401 || ociErr?.errorClass === 'AuthFailed'
        ? { accountMayBeInvalid: true, advice: '账号可能已失效。私钥与指纹一致，但 OCI 拒绝认证。请核查账号或用户是否停用、API 密钥是否已删除。' }
        : { advice: ociErr?.advice }),
      accountFatal: ociErr?.accountFatal ?? true,
    };
  }

  let tenancyName = '';
  try {
    const tenancy = await getTenancy(client);
    tenancyName = tenancy.name;
    steps.push({ key: 'tenancy', label: '租户信息读取', ok: true, detail: tenancy.name });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    steps.push({ key: 'tenancy', label: '租户信息读取', ok: false, detail });
  }

  let regions: string[] = [];
  let homeRegion = '';
  try {
    const subs = await listRegionSubscriptions(client);
    regions = subs.map((s) => s.regionName).filter(Boolean);
    homeRegion = subs.find((s) => s.isHomeRegion)?.regionName ?? regions[0] ?? targetRegion;
    steps.push({
      key: 'regions',
      label: '已订阅区域读取',
      ok: true,
      detail: `共 ${regions.length} 个区域（主区域：${homeRegion}）`,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    steps.push({ key: 'regions', label: '已订阅区域读取', ok: false, detail });
  }

  let paymentModel = '';
  let subscriptionState = '';
  let subscriptionStartsAt: number | null = null;
  let subscriptionEndsAt: number | null = null;
  try {
    const subs = await listSubscriptions(client, homeRegion || targetRegion);
    const primary = pickPrimarySubscription(subs);
    if (primary) {
      paymentModel = primary.paymentModel ?? '';
      subscriptionState = primary.lifecycleState ?? '';
      if (primary.startDate) {
        const ms = Date.parse(primary.startDate);
        if (!Number.isNaN(ms)) subscriptionStartsAt = Math.floor(ms / 1000);
      }
      if (primary.endDate) {
        const ms = Date.parse(primary.endDate);
        if (!Number.isNaN(ms)) subscriptionEndsAt = Math.floor(ms / 1000);
      }
    }
  } catch {
    // 部分子用户无 Organizations 订阅读权限，不影响认证体检结果。
  }

  return {
    ok: true,
    steps,
    userName,
    userEmail,
    tenancyName,
    regions,
    homeRegion,
    paymentModel,
    subscriptionState,
    subscriptionStartsAt,
    subscriptionEndsAt,
    accountFatal: false,
  };
}

export async function saveAccountCheckResult(
  db: D1Database,
  accountId: string,
  result: CheckResultDTO,
): Promise<AccountRow> {
  const now = runtimeNowSec();
  await db
    .prepare(
      `UPDATE accounts
       SET status = ?,
           status_message = ?,
           last_checked_at = ?,
           subscribed_regions = CASE WHEN ? != '' THEN ? ELSE subscribed_regions END,
           home_region = CASE WHEN ? != '' THEN ? ELSE home_region END,
           email = CASE WHEN ? != '' THEN ? ELSE email END,
           tenancy_name = CASE WHEN ? != '' THEN ? ELSE tenancy_name END,
           payment_model = CASE WHEN ? != '' THEN ? ELSE payment_model END,
           subscription_state = CASE WHEN ? != '' THEN ? ELSE subscription_state END,
           subscription_starts_at = COALESCE(?, subscription_starts_at),
           subscription_ends_at = COALESCE(?, subscription_ends_at),
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      result.ok ? 'ok' : 'error',
      result.ok ? '' : (result.accountMayBeInvalid ? 'iam_auth_failed: ' : '') + (result.errorText ?? '认证检查失败'),
      now,
      (result.regions ?? []).join(','),
      (result.regions ?? []).join(','),
      result.homeRegion ?? '',
      result.homeRegion ?? '',
      result.userEmail ?? '',
      result.userEmail ?? '',
      result.tenancyName ?? '',
      result.tenancyName ?? '',
      result.paymentModel ?? '',
      result.paymentModel ?? '',
      result.subscriptionState ?? '',
      result.subscriptionState ?? '',
      result.subscriptionStartsAt ?? null,
      result.subscriptionEndsAt ?? null,
      now,
      accountId,
    )
    .run();

  return (await getAccountRow(db, accountId))!;
}

export async function runAndSaveAccountPermissions(
  env: Env,
  box: CryptoBox,
  row: AccountRow,
): Promise<PermReportDTO> {
  const client = await buildOciClientForAccount(env, box, row);
  const report = await checkPermissions(client, {
    compartmentOcid: row.compartment_ocid || row.tenancy_ocid,
    region: row.default_region,
  });
  const dto = mapPermReportToDto(report);
  const now = runtimeNowSec();
  await env.DB.prepare(
    `UPDATE accounts SET perm_summary = ?, perm_report = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(JSON.stringify(dto.summary), JSON.stringify(dto), now, row.id)
    .run();
  return dto;
}
