import type { CryptoBox } from '../crypto';
import {
  deleteSetting,
  getEncryptedSetting,
  getSetting,
  getSettingJson,
  setEncryptedSetting,
  setSetting,
  setSettingJson,
} from '../db';
import { ApiHttpError } from '../middleware/errors';
import type { SubrequestBudget } from '../oci';
import { isValidIpv4Address, isValidIpv6Address } from './instancesvc';
import { getRuntimeCfBaseUrl, getRuntimeFetch } from './runtime';

export const CF_DEFAULT_TIMEOUT_MS = 6_000;

export const CF_CREATE_TOKEN_URL = 'https://dash.cloudflare.com/profile/api-tokens';
export const SETTING_CF_API_TOKEN_ENC = 'cf.api_token_enc';
export const SETTING_CF_DEFAULT_ZONE_ID = 'cf.default_zone_id';
export const SETTING_CF_PERM_SNAPSHOT = 'cf.perm_snapshot';

const TOKEN_CHAR_RE = /^[\x21-\x7E]{1,512}$/;
const ZONE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const HOSTNAME_RE = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]*$/;

export type CfPermissionStatus = 'ok' | 'missing' | 'unknown' | 'error';

export interface CfPermissionItem {
  key: 'tokenVerify' | 'zonesRead' | 'dnsRead' | 'dnsWrite';
  status: CfPermissionStatus;
  detail: string;
}

export interface CfStatusDTO {
  configured: boolean;
  tokenHint: string;
  defaultZoneId: string;
  lastCheckedAt: string | null;
  permissions: {
    tokenVerify: CfPermissionItem;
    zonesRead: CfPermissionItem;
    dnsRead: CfPermissionItem;
    dnsWrite: CfPermissionItem;
  };
  missing: string[];
  createTokenUrl: string;
}

export interface CfZoneDTO {
  id: string;
  name: string;
  status: string;
}

export interface CfDnsRecordDTO {
  id: string;
  zoneId: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  modifiedOn?: string;
}

export interface CfDnsRecordInput {
  type: string;
  name: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
}

export interface CfDnsSyncInput {
  recordName: string;
  ip: string;
  ipVersion?: 'ipv4' | 'ipv6' | '';
  zoneId?: string;
  proxied?: boolean;
  ttl?: number;
}

export interface CfDnsSyncResult {
  action: 'created' | 'updated';
  zoneId: string;
  record: CfDnsRecordDTO;
}

export class CfApiError extends Error {
  readonly statusCode: number;
  readonly cfCode: number;

  constructor(statusCode: number, cfCode: number, message: string) {
    super(cfCode > 0 ? `cloudflare: HTTP ${statusCode} (code ${cfCode}): ${message}` : `cloudflare: HTTP ${statusCode}: ${message}`);
    this.name = 'CfApiError';
    this.statusCode = statusCode;
    this.cfCode = cfCode;
  }

  isPermissionDenied(): boolean {
    if (this.statusCode === 401 || this.statusCode === 403) return true;
    // Cloudflare 对非法格式/无效 Authorization 头有时返回 400 + code 6003 / 6111
    if (
      this.cfCode === 10000 ||
      this.cfCode === 9109 ||
      this.cfCode === 6003 ||
      this.cfCode === 6111
    ) {
      return true;
    }
    const low = this.message.toLowerCase();
    return (
      low.includes('authentication') ||
      low.includes('unauthorized') ||
      low.includes('forbidden') ||
      low.includes('permission') ||
      low.includes('not authorized') ||
      low.includes('invalid request headers') ||
      low.includes('invalid token') ||
      low.includes('invalid format for authorization')
    );
  }
}

export function validateCfToken(token: string): void {
  const t = token.trim();
  if (!t || !TOKEN_CHAR_RE.test(t)) {
    throw new ApiHttpError(422, 'invalid_cf_token', 'Cloudflare API Token 格式非法（包含空白或控制字符）');
  }
}

export function cfTokenHint(token: string): string {
  const t = token.trim();
  if (!t) return '';
  if (t.length <= 8) return '****';
  const prefix = t.startsWith('cf_') && t.length > 7 ? 'cf_' : t.slice(0, 3);
  return `${prefix}****${t.slice(-4)}`;
}

export function unconfiguredCfStatus(): CfStatusDTO {
  return {
    configured: false,
    tokenHint: '',
    defaultZoneId: '',
    lastCheckedAt: null,
    permissions: {
      tokenVerify: { key: 'tokenVerify', status: 'missing', detail: '未配置 Cloudflare API Token' },
      zonesRead: { key: 'zonesRead', status: 'missing', detail: '未配置 Cloudflare API Token' },
      dnsRead: { key: 'dnsRead', status: 'missing', detail: '未配置 Cloudflare API Token' },
      dnsWrite: { key: 'dnsWrite', status: 'missing', detail: '未配置 Cloudflare API Token' },
    },
    missing: ['tokenVerify', 'zonesRead', 'dnsRead', 'dnsWrite'],
    createTokenUrl: CF_CREATE_TOKEN_URL,
  };
}

export function matchZoneByLongestSuffix(recordName: string, zones: CfZoneDTO[]): CfZoneDTO | null {
  const host = recordName.trim().replace(/\.+$/, '').toLowerCase();
  if (!host) return null;
  let best: CfZoneDTO | null = null;
  let bestLen = -1;
  for (const z of zones) {
    const zn = z.name.trim().replace(/\.+$/, '').toLowerCase();
    if (!zn) continue;
    if (host === zn || host.endsWith(`.${zn}`)) {
      if (zn.length > bestLen) {
        best = z;
        bestLen = zn.length;
      }
    }
  }
  return best;
}

interface CfEnvelope<T = unknown> {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
  result_info?: {
    page?: number;
    per_page?: number;
    total_pages?: number;
  };
}

interface CfRawRecord {
  id: string;
  zone_id?: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied?: boolean;
  modified_on?: string;
}

export class CfClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly budget?: SubrequestBudget;
  private readonly timeoutMs: number;

  constructor(
    token: string,
    opts?: {
      baseUrl?: string;
      fetchImpl?: typeof fetch;
      budget?: SubrequestBudget;
      timeoutMs?: number;
    },
  ) {
    validateCfToken(token);
    this.token = token.trim();
    this.baseUrl = (opts?.baseUrl ?? getRuntimeCfBaseUrl()).replace(/\/+$/, '');
    this.fetchImpl = opts?.fetchImpl ?? getRuntimeFetch();
    this.budget = opts?.budget;
    this.timeoutMs = opts?.timeoutMs ?? CF_DEFAULT_TIMEOUT_MS;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    query?: Record<string, string | number | undefined>,
    body?: unknown,
  ): Promise<CfEnvelope<T>> {
    if (this.budget) {
      this.budget.consume(1);
    }
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
      }
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resp: Response | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        resp?.body?.cancel?.().catch(() => undefined);
        const err = new Error(`Cloudflare API 请求超时 (${this.timeoutMs}ms)`);
        err.name = 'TimeoutError';
        reject(err);
      }, this.timeoutMs);
    });
    timeoutPromise.catch(() => undefined);

    let rawText = '';
    try {
      const work = (async () => {
        resp = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });
        rawText = await resp.text();
        return resp;
      })();
      resp = await Promise.race([work, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }

    let env: CfEnvelope<T> = {};
    try {
      env = JSON.parse(rawText) as CfEnvelope<T>;
    } catch {
      // non-JSON response
    }

    if (resp.status >= 400 || env.success === false) {
      const firstErr = env.errors?.[0];
      const cfCode = firstErr?.code ?? 0;
      const msg =
        firstErr?.message ||
        (rawText.trim().length > 0 && rawText.trim().length < 256 ? rawText.trim() : resp.statusText) ||
        `HTTP ${resp.status}`;
      throw new CfApiError(resp.status, cfCode, msg);
    }

    return env;
  }

  /**
   * 4 维严格无副作用只读权限体检（仅发 GET 请求，绝不发 POST/PUT/DELETE）。
   */
  async checkPermissions(defaultZoneId = ''): Promise<CfStatusDTO> {
    const cleanZoneId = defaultZoneId.trim();
    const st: CfStatusDTO = {
      configured: true,
      tokenHint: cfTokenHint(this.token),
      defaultZoneId: cleanZoneId,
      lastCheckedAt: new Date().toISOString(),
      permissions: {
        tokenVerify: { key: 'tokenVerify', status: 'unknown', detail: '' },
        zonesRead: { key: 'zonesRead', status: 'unknown', detail: '' },
        dnsRead: { key: 'dnsRead', status: 'unknown', detail: '' },
        dnsWrite: { key: 'dnsWrite', status: 'unknown', detail: '' },
      },
      missing: [],
      createTokenUrl: CF_CREATE_TOKEN_URL,
    };

    // 1. tokenVerify
    let explicitPerms: string[] = [];
    try {
      const env = await this.request<{ id?: string; status?: string; permissions?: string[] }>(
        'GET',
        '/user/tokens/verify',
      );
      const res = env.result ?? {};
      if (Array.isArray(res.permissions)) explicitPerms = res.permissions;
      if (!res.status || res.status.toLowerCase() === 'active') {
        st.permissions.tokenVerify = {
          key: 'tokenVerify',
          status: 'ok',
          detail: 'Token 有效（active）',
        };
      } else {
        st.permissions.tokenVerify = {
          key: 'tokenVerify',
          status: 'missing',
          detail: `Token 状态异常：${res.status}`,
        };
      }
    } catch (err) {
      if (err instanceof CfApiError && err.isPermissionDenied()) {
        st.permissions.tokenVerify = {
          key: 'tokenVerify',
          status: 'missing',
          detail: `Token 无效或已失效：${err.message}`,
        };
      } else {
        st.permissions.tokenVerify = {
          key: 'tokenVerify',
          status: 'error',
          detail: `Token 校验请求失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // 2. zonesRead
    let targetZoneId = '';
    if (cleanZoneId) {
      if (!ZONE_ID_RE.test(cleanZoneId)) {
        st.permissions.zonesRead = {
          key: 'zonesRead',
          status: 'error',
          detail: '默认 Zone ID 格式无效',
        };
      } else {
        try {
          const zEnv = await this.request<CfZoneDTO>('GET', `/zones/${encodeURIComponent(cleanZoneId)}`);
          if (zEnv.result?.id) {
            targetZoneId = zEnv.result.id;
            st.permissions.zonesRead = {
              key: 'zonesRead',
              status: 'ok',
              detail: `已验证默认 Zone：${zEnv.result.name}`,
            };
          } else {
            st.permissions.zonesRead = {
              key: 'zonesRead',
              status: 'error',
              detail: '未获取到指定 Zone 详情',
            };
          }
        } catch (err) {
          st.permissions.zonesRead = classifyZoneError(err);
        }
      }
    } else {
      try {
        const zEnv = await this.request<CfZoneDTO[]>('GET', '/zones', { per_page: 50 });
        const zones = Array.isArray(zEnv.result) ? zEnv.result : [];
        if (zones.length === 0) {
          st.permissions.zonesRead = {
            key: 'zonesRead',
            status: 'missing',
            detail: '未发现可访问的 Zone，请授予 Zone:Read 权限并勾选目标域名',
          };
        } else {
          targetZoneId = zones[0]!.id;
          st.permissions.zonesRead = {
            key: 'zonesRead',
            status: 'ok',
            detail: `可访问 ${zones.length} 个 Zone（首个：${zones[0]!.name}）`,
          };
        }
      } catch (err) {
        st.permissions.zonesRead = classifyZoneError(err);
      }
    }

    // 3. dnsRead
    if (!targetZoneId) {
      if (st.permissions.tokenVerify.status === 'missing' || st.permissions.zonesRead.status === 'missing') {
        st.permissions.dnsRead = {
          key: 'dnsRead',
          status: 'missing',
          detail: '因 Token 无效或缺少 Zone:Read，无法探测 DNS 读权限',
        };
      } else {
        st.permissions.dnsRead = {
          key: 'dnsRead',
          status: 'unknown',
          detail: '需先定位可访问的 Zone 后才能探测 DNS 读权限',
        };
      }
    } else {
      try {
        await this.request('GET', `/zones/${encodeURIComponent(targetZoneId)}/dns_records`, {
          per_page: 1,
        });
        st.permissions.dnsRead = {
          key: 'dnsRead',
          status: 'ok',
          detail: '已实测 Zone DNS 记录读取权限',
        };
      } catch (err) {
        if (err instanceof CfApiError && err.isPermissionDenied()) {
          st.permissions.dnsRead = {
            key: 'dnsRead',
            status: 'missing',
            detail: '缺少 Zone DNS:Read 权限',
          };
        } else {
          st.permissions.dnsRead = {
            key: 'dnsRead',
            status: 'error',
            detail: `DNS 读权限探测失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }

    // 4. dnsWrite（严格无副作用）
    st.permissions.dnsWrite = evaluateDnsWrite(
      st.permissions.tokenVerify,
      st.permissions.dnsRead,
      explicitPerms,
    );

    for (const item of [
      st.permissions.tokenVerify,
      st.permissions.zonesRead,
      st.permissions.dnsRead,
      st.permissions.dnsWrite,
    ]) {
      if (item.status === 'missing' || item.status === 'error') {
        st.missing.push(item.key);
      }
    }

    return st;
  }

  async listZones(): Promise<CfZoneDTO[]> {
    const all: CfZoneDTO[] = [];
    for (let page = 1; page <= 10; page++) {
      const env = await this.request<CfZoneDTO[]>('GET', '/zones', { per_page: 50, page });
      const batch = Array.isArray(env.result) ? env.result : [];
      all.push(...batch.map((z) => ({ id: z.id, name: z.name, status: z.status })));
      const totalPages = env.result_info?.total_pages ?? 1;
      if (page >= totalPages || batch.length === 0) break;
    }
    return all;
  }

  async listDnsRecords(zoneId: string, type?: string, name?: string): Promise<CfDnsRecordDTO[]> {
    const zid = zoneId.trim();
    if (!ZONE_ID_RE.test(zid)) {
      throw new ApiHttpError(422, 'invalid_input', '无效的 zoneId');
    }
    const all: CfDnsRecordDTO[] = [];
    for (let page = 1; page <= 10; page++) {
      const env = await this.request<CfRawRecord[]>(
        'GET',
        `/zones/${encodeURIComponent(zid)}/dns_records`,
        {
          per_page: 100,
          page,
          type: type?.trim().toUpperCase() || undefined,
          name: name?.trim() || undefined,
        },
      );
      const batch = Array.isArray(env.result) ? env.result : [];
      for (const r of batch) {
        all.push(mapRawRecord(r, zid));
      }
      const totalPages = env.result_info?.total_pages ?? 1;
      if (page >= totalPages || batch.length === 0) break;
    }
    return all;
  }

  async createDnsRecord(zoneId: string, input: CfDnsRecordInput): Promise<CfDnsRecordDTO> {
    const zid = zoneId.trim();
    if (!ZONE_ID_RE.test(zid)) {
      throw new ApiHttpError(422, 'invalid_input', '无效的 zoneId');
    }
    const payload = buildRecordPayload(input);
    const env = await this.request<CfRawRecord>(
      'POST',
      `/zones/${encodeURIComponent(zid)}/dns_records`,
      undefined,
      payload,
    );
    return mapRawRecord(env.result!, zid);
  }

  async updateDnsRecord(
    zoneId: string,
    recordId: string,
    input: CfDnsRecordInput,
  ): Promise<CfDnsRecordDTO> {
    const zid = zoneId.trim();
    const rid = recordId.trim();
    if (!ZONE_ID_RE.test(zid) || !ZONE_ID_RE.test(rid)) {
      throw new ApiHttpError(422, 'invalid_input', '无效的 zoneId 或 recordId');
    }
    const payload = buildRecordPayload(input);
    const env = await this.request<CfRawRecord>(
      'PUT',
      `/zones/${encodeURIComponent(zid)}/dns_records/${encodeURIComponent(rid)}`,
      undefined,
      payload,
    );
    return mapRawRecord(env.result!, zid);
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    const zid = zoneId.trim();
    const rid = recordId.trim();
    if (!ZONE_ID_RE.test(zid) || !ZONE_ID_RE.test(rid)) {
      throw new ApiHttpError(422, 'invalid_input', '无效的 zoneId 或 recordId');
    }
    await this.request('DELETE', `/zones/${encodeURIComponent(zid)}/dns_records/${encodeURIComponent(rid)}`);
  }

  async syncDnsRecord(input: CfDnsSyncInput): Promise<CfDnsSyncResult> {
    const recordName = input.recordName.trim().replace(/\.+$/, '').toLowerCase();
    if (!recordName || !HOSTNAME_RE.test(recordName)) {
      throw new ApiHttpError(422, 'invalid_input', `非法域名 "${input.recordName}"`);
    }
    const ip = input.ip.trim();
    const isV4 = isValidIpv4Address(ip);
    const isV6 = !isV4 && isValidIpv6Address(ip);
    if (!isV4 && !isV6) {
      throw new ApiHttpError(422, 'invalid_input', `非法 IP 地址 "${input.ip}"`);
    }

    const ver = (input.ipVersion ?? '').trim().toLowerCase();
    let recType: 'A' | 'AAAA' = isV6 ? 'AAAA' : 'A';
    if (ver === 'ipv4' || ver === '4' || ver === 'a') {
      if (!isV4) throw new ApiHttpError(422, 'invalid_input', 'ipVersion=ipv4 但提供的不是 IPv4 地址');
      recType = 'A';
    } else if (ver === 'ipv6' || ver === '6' || ver === 'aaaa') {
      if (!isV6) throw new ApiHttpError(422, 'invalid_input', 'ipVersion=ipv6 但提供的不是 IPv6 地址');
      recType = 'AAAA';
    }

    let zoneId = (input.zoneId ?? '').trim();
    if (!zoneId) {
      const zones = await this.listZones();
      const matched = matchZoneByLongestSuffix(recordName, zones);
      if (!matched) {
        throw new ApiHttpError(422, 'cf_zone_not_matched', `未找到与域名 ${recordName} 匹配的 Cloudflare Zone`);
      }
      zoneId = matched.id;
    }

    const existing = await this.listDnsRecords(zoneId, recType, recordName);
    const hit = existing.find((r) => r.name.toLowerCase() === recordName && r.type === recType);
    if (hit) {
      const updated = await this.updateDnsRecord(zoneId, hit.id, {
        type: recType,
        name: recordName,
        content: ip,
        ttl: input.ttl || hit.ttl || 1,
        proxied: input.proxied !== undefined ? input.proxied : hit.proxied,
      });
      return { action: 'updated', zoneId, record: updated };
    }

    const created = await this.createDnsRecord(zoneId, {
      type: recType,
      name: recordName,
      content: ip,
      ttl: input.ttl || 1,
      proxied: input.proxied ?? false,
    });
    return { action: 'created', zoneId, record: created };
  }
}

function classifyZoneError(err: unknown): CfPermissionItem {
  if (err instanceof CfApiError) {
    if (err.isPermissionDenied()) {
      return { key: 'zonesRead', status: 'missing', detail: 'Token 无效或缺少 Zone:Read 权限' };
    }
    if (err.statusCode === 404 || err.cfCode === 7003 || err.cfCode === 1001) {
      return { key: 'zonesRead', status: 'error', detail: '未找到指定 Zone，请检查默认 Zone ID' };
    }
  }
  return {
    key: 'zonesRead',
    status: 'error',
    detail: `Zone 列表探测失败：${err instanceof Error ? err.message : String(err)}`,
  };
}

function evaluateDnsWrite(
  tokenVerify: CfPermissionItem,
  dnsRead: CfPermissionItem,
  explicitPerms: string[],
): CfPermissionItem {
  if (tokenVerify.status === 'missing' || dnsRead.status === 'missing') {
    return { key: 'dnsWrite', status: 'missing', detail: '缺少 Zone DNS:Edit 写入权限' };
  }
  if (explicitPerms.length > 0) {
    const hasWrite = explicitPerms.some((p) => {
      const low = p.trim().toLowerCase();
      return low === 'dns:edit' || low === 'dns:write' || low === 'zone:dns:edit';
    });
    if (hasWrite) {
      return { key: 'dnsWrite', status: 'ok', detail: '已确认具备 Zone DNS:Edit 权限' };
    }
    return { key: 'dnsWrite', status: 'missing', detail: '令牌策略未包含 Zone DNS:Edit 写权限' };
  }
  if (dnsRead.status === 'ok') {
    return {
      key: 'dnsWrite',
      status: 'unknown',
      detail: '已实测 DNS 读权限；为保证体检无副作用，DNS 写权限（Zone:DNS:Edit）将在首次同步或修改记录时由 Cloudflare 校验',
    };
  }
  return {
    key: 'dnsWrite',
    status: 'unknown',
    detail: '尚无法评估 DNS 写权限，请先通过 Zone 与 DNS 读校验',
  };
}

function mapRawRecord(raw: CfRawRecord, fallbackZoneId: string): CfDnsRecordDTO {
  return {
    id: raw.id,
    zoneId: raw.zone_id || fallbackZoneId,
    type: raw.type,
    name: raw.name,
    content: raw.content,
    ttl: raw.ttl,
    proxied: Boolean(raw.proxied),
    modifiedOn: raw.modified_on,
  };
}

function buildRecordPayload(input: CfDnsRecordInput): Record<string, unknown> {
  const type = (input.type ?? '').trim().toUpperCase();
  const name = (input.name ?? '').trim().replace(/\.+$/, '');
  const content = (input.content ?? '').trim();
  if (!type || !name || !content) {
    throw new ApiHttpError(422, 'invalid_input', 'type、name 与 content 均为必填项');
  }
  const ttl = input.ttl && input.ttl > 0 ? input.ttl : 1;
  const body: Record<string, unknown> = { type, name, content, ttl };
  if (input.proxied !== undefined) body.proxied = Boolean(input.proxied);
  return body;
}

/* ---------- D1 Persistence Helpers ---------- */

export async function getSavedCfToken(db: D1Database, box: CryptoBox): Promise<string> {
  return (await getEncryptedSetting(db, box, SETTING_CF_API_TOKEN_ENC)) ?? '';
}

export async function saveCfToken(db: D1Database, box: CryptoBox, token: string): Promise<void> {
  await setEncryptedSetting(db, box, SETTING_CF_API_TOKEN_ENC, token.trim());
}

export async function clearCfConfig(db: D1Database): Promise<void> {
  await deleteSetting(db, SETTING_CF_API_TOKEN_ENC);
  await deleteSetting(db, SETTING_CF_DEFAULT_ZONE_ID);
  await deleteSetting(db, SETTING_CF_PERM_SNAPSHOT);
}

export async function loadCfStatusFromDb(db: D1Database, box: CryptoBox): Promise<CfStatusDTO> {
  const token = await getSavedCfToken(db, box);
  if (!token) return unconfiguredCfStatus();

  const defaultZoneId = ((await getSetting(db, SETTING_CF_DEFAULT_ZONE_ID)) ?? '').trim();
  const snap = await getSettingJson<CfStatusDTO>(db, SETTING_CF_PERM_SNAPSHOT);
  if (snap) {
    return {
      ...snap,
      configured: true,
      tokenHint: cfTokenHint(token),
      defaultZoneId,
      missing: snap.missing ?? [],
      createTokenUrl: snap.createTokenUrl || CF_CREATE_TOKEN_URL,
    };
  }
  return {
    configured: true,
    tokenHint: cfTokenHint(token),
    defaultZoneId,
    lastCheckedAt: null,
    permissions: {
      tokenVerify: { key: 'tokenVerify', status: 'unknown', detail: '尚未执行权限体检' },
      zonesRead: { key: 'zonesRead', status: 'unknown', detail: '尚未执行权限体检' },
      dnsRead: { key: 'dnsRead', status: 'unknown', detail: '尚未执行权限体检' },
      dnsWrite: { key: 'dnsWrite', status: 'unknown', detail: '尚未执行权限体检' },
    },
    missing: [],
    createTokenUrl: CF_CREATE_TOKEN_URL,
  };
}

export async function saveCfStatusSnapshot(db: D1Database, status: CfStatusDTO): Promise<void> {
  await setSettingJson(db, SETTING_CF_PERM_SNAPSHOT, status);
}

export async function saveCfDefaultZoneId(db: D1Database, zoneId: string): Promise<void> {
  if (!zoneId.trim()) {
    await deleteSetting(db, SETTING_CF_DEFAULT_ZONE_ID);
  } else {
    await setSetting(db, SETTING_CF_DEFAULT_ZONE_ID, zoneId.trim());
  }
}

export async function getSavedCfClient(
  db: D1Database,
  box: CryptoBox,
  opts?: { budget?: SubrequestBudget; timeoutMs?: number },
): Promise<{ client: CfClient; defaultZoneId: string }> {
  const token = await getSavedCfToken(db, box);
  if (!token) {
    throw new ApiHttpError(412, 'cf_not_configured', '尚未配置 Cloudflare API Token');
  }
  const defaultZoneId = ((await getSetting(db, SETTING_CF_DEFAULT_ZONE_ID)) ?? '').trim();
  return { client: new CfClient(token, opts), defaultZoneId };
}

export function mapCfErrorToHttp(err: unknown): never {
  if (err instanceof ApiHttpError) throw err;
  if (err instanceof CfApiError) {
    if (err.isPermissionDenied()) {
      throw new ApiHttpError(403, 'cf_permission_denied', err.message);
    }
    if (err.statusCode === 404) {
      throw new ApiHttpError(404, 'cf_not_found', err.message);
    }
    if (err.statusCode === 400 || err.statusCode === 422) {
      throw new ApiHttpError(422, 'cf_bad_request', err.message);
    }
    throw new ApiHttpError(502, 'cf_api_error', err.message);
  }
  throw new ApiHttpError(502, 'cf_network_error', err instanceof Error ? err.message : String(err));
}
