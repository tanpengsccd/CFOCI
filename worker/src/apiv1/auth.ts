import { CryptoBox } from '../crypto/cryptobox';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hmacSha256Sign,
  hmacSha256Verify,
  randomBytes,
  sha256Hex,
  utf8Encode,
} from '../crypto/tokens';
import { ensureSchema, nowUnixSec, type AuditActorKind } from '../db';
import type { Env } from '../types/env';

export const STATIC_TOKEN_PREFIX = 'cfoci_';
export const OAUTH_ACCESS_TOKEN_PREFIX = 'cfoci_oat.';
export const OAUTH_REFRESH_TOKEN_PREFIX = 'cfoci_ort.';
export const OAUTH_CLIENT_ID_PREFIX = 'cfoci_cid.';
export const OAUTH_CLIENT_SECRET_PREFIX = 'cfoci_cs_';
export const OAUTH_CODE_PREFIX = 'cfoci_code.';
export const OAUTH_CSRF_PREFIX = 'cfoci_ocsrf.';

export const HEADER_TOKEN_SCOPE = 'X-CFOCI-Token-Scope';
export const SETTING_OAUTH_SIGNING_SECRET = 'oauth.signing_secret';
export const OAUTH_SIGNING_SECRET_AAD = `setting:${SETTING_OAUTH_SIGNING_SECRET}`;

export function normalizeOAuthResourceUri(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.hash) {
    return '';
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function allowedOAuthResources(origin: string): string[] {
  const base = normalizeOAuthResourceUri(origin);
  if (!base) return [];
  return [base, `${base}/mcp`, `${base}/api/mcp`, `${base}/api/v1`];
}

export type TokenKind = 'static' | 'oauth';
export type TokenScope = 'read' | 'full';

export interface OAuthTokenClaims {
  tid: string;
  uid: string;
  cid: string;
  scp: TokenScope;
  aud?: string;
  iat: number;
  exp: number;
  jti?: string;
}

export interface TokenPrincipal {
  tokenId: string;
  name: string;
  tokenPrefix: string;
  kind: TokenKind;
  scope: TokenScope;
  accountIds: string[];
  userId: string;
  clientId: string;
  expiresAt: number | null;
  audience?: string;
}

export type TokenAuthErrorCode = 'missing_token' | 'invalid_token_type' | 'invalid_token';

export class TokenAuthError extends Error {
  readonly code: TokenAuthErrorCode;

  constructor(code: TokenAuthErrorCode, message: string) {
    super(message);
    this.name = 'TokenAuthError';
    this.code = code;
  }
}

export function isValidTokenScope(scope: string): scope is TokenScope {
  return scope === 'read' || scope === 'full';
}

export function principalHasFullScope(p: TokenPrincipal | null | undefined): boolean {
  return Boolean(p && p.scope === 'full');
}

export function principalActorKind(p: TokenPrincipal | null | undefined): AuditActorKind {
  return p?.kind === 'oauth' ? 'oauth' : 'api_token';
}

export function principalAllowsAccount(
  p: TokenPrincipal | null | undefined,
  accountId: string,
): boolean {
  if (!p) {
    return false;
  }
  if (!p.accountIds || p.accountIds.length === 0) {
    return true;
  }
  const target = accountId.trim();
  return p.accountIds.includes(target);
}

const decoder = new TextDecoder();

function isCryptoBox(v: unknown): v is CryptoBox {
  return Boolean(v && typeof v === 'object' && typeof (v as CryptoBox).encrypt === 'function');
}

async function resolveOAuthCryptoBox(
  db: D1Database,
  envOrBox?: Partial<Env> | CryptoBox,
): Promise<CryptoBox> {
  if (isCryptoBox(envOrBox)) {
    return envOrBox;
  }
  return CryptoBox.resolve(envOrBox ?? {}, db);
}

/**
 * 加载或原子初始化 OAuth 2.1 HMAC 签名主密钥（以 CryptoBox 加密存储在 D1 settings 表，透明兼容历史明文）。
 */
export async function getOrCreateOAuthSigningSecret(
  db: D1Database,
  envOrBox?: Partial<Env> | CryptoBox,
): Promise<string> {
  await ensureSchema(db);
  const box = await resolveOAuthCryptoBox(db, envOrBox);
  const existing = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(SETTING_OAUTH_SIGNING_SECRET)
    .first<{ value: string }>();
  if (existing?.value?.trim()) {
    const stored = existing.value.trim();
    if (stored.startsWith('v2.')) {
      return box.decrypt(stored, OAUTH_SIGNING_SECRET_AAD);
    }
    // 兼容历史明文落库密钥
    return stored;
  }

  const generated = bytesToHex(randomBytes(32));
  const sealed = await box.encrypt(generated, OAUTH_SIGNING_SECRET_AAD);
  const now = nowUnixSec();
  await db
    .prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(SETTING_OAUTH_SIGNING_SECRET, sealed, now)
    .run();

  const persisted = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(SETTING_OAUTH_SIGNING_SECRET)
    .first<{ value: string }>();
  const raw = persisted?.value?.trim();
  if (!raw) return generated;
  return raw.startsWith('v2.') ? box.decrypt(raw, OAUTH_SIGNING_SECRET_AAD) : raw;
}

/**
 * 生成高熵静态 API Token（前缀 cfoci_），同步返回展示前缀与 SHA-256 十六进制哈希。
 */
export async function generateStaticApiToken(): Promise<{
  raw: string;
  prefix: string;
  hash: string;
}> {
  const raw = STATIC_TOKEN_PREFIX + bytesToBase64Url(randomBytes(30));
  const prefix = raw.length > 14 ? raw.slice(0, 14) : raw;
  const hash = await sha256Hex(raw);
  return { raw, prefix, hash };
}

/**
 * 使用 HMAC-SHA256 签发带前缀的无状态结构化令牌：`<prefix><b64url(json)>.<b64url(sig)>`。
 */
export async function signTaggedToken(
  prefix: string,
  payload: unknown,
  secret: string,
): Promise<string> {
  const encodedPayload = bytesToBase64Url(utf8Encode(JSON.stringify(payload)));
  const signingInput = `${prefix}${encodedPayload}`;
  const sig = await hmacSha256Sign(secret, signingInput);
  return `${signingInput}.${sig}`;
}

/**
 * 校验带前缀的 HMAC-SHA256 令牌并返回反序列化载荷；签名不匹配或格式错误返回 null。
 */
export async function verifyTaggedToken<T>(
  prefix: string,
  raw: string,
  secret: string,
): Promise<T | null> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const rest = trimmed.slice(prefix.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx <= 0 || dotIdx === rest.length - 1) {
    return null;
  }
  const encodedPayload = rest.slice(0, dotIdx);
  const encodedSig = rest.slice(dotIdx + 1);
  if (encodedSig.includes('.')) {
    return null;
  }

  const signingInput = `${prefix}${encodedPayload}`;
  const valid = await hmacSha256Verify(secret, signingInput, encodedSig);
  if (!valid) {
    return null;
  }

  try {
    const jsonBytes = base64UrlToBytes(encodedPayload);
    return JSON.parse(decoder.decode(jsonBytes)) as T;
  } catch {
    return null;
  }
}

/**
 * 从 Authorization: Bearer 或 X-API-Key 请求头中提取原始令牌。
 */
export function extractRawApiToken(req: Request): string | null {
  const authz = req.headers.get('authorization')?.trim();
  if (authz && authz.length > 7 && authz.slice(0, 7).toLowerCase() === 'bearer ') {
    const tok = authz.slice(7).trim();
    if (tok) {
      return tok;
    }
  }
  const apiKey = req.headers.get('x-api-key')?.trim();
  if (apiKey) {
    return apiKey;
  }
  return null;
}

export interface ApiTokenRow {
  id: string;
  name: string;
  token_prefix: string;
  token_hash: string;
  kind: TokenKind;
  scope: TokenScope;
  account_ids: string;
  client_id: string;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  last_used_ip: string;
  created_by: string;
  created_at: number;
}

export function parseAccountIdsJson(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

export function isApiTokenRowActive(row: ApiTokenRow, nowSec = nowUnixSec()): boolean {
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    return false;
  }
  if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at <= nowSec) {
    return false;
  }
  return true;
}

async function isCreatorActive(db: D1Database, userId: string): Promise<boolean> {
  const cleanId = userId.trim();
  if (!cleanId) {
    return false;
  }
  const user = await db
    .prepare('SELECT role, disabled FROM users WHERE id = ?')
    .bind(cleanId)
    .first<{ role: string; disabled: number }>();
  return Boolean(user && user.disabled === 0 && user.role === 'admin');
}

async function touchTokenUsage(
  db: D1Database,
  tokenId: string,
  clientIp: string,
  nowSec: number,
): Promise<void> {
  await db
    .prepare('UPDATE api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?')
    .bind(nowSec, clientIp, tokenId)
    .run();
}

export interface AuthenticateApiTokenOptions {
  env?: Partial<Env>;
  box?: CryptoBox;
  /** 允许接受的 OAuth 2.1 资源受众列表（兼容无 aud 历史令牌；存在 aud 时须精确匹配其中之一） */
  expectedResources?: string[];
}

/**
 * 双轨令牌鉴权：
 * 1. 显式拒收 `cfoci_ort.*`（Refresh Token 不可作为 Bearer 使用）；
 * 2. 校验 OAuth Access Token (`cfoci_oat.*`) 签名、过期、aud 受众、DB 实时吊销态及签发管理员活跃态；
 * 3. 校验静态 API Token (`cfoci_*`) SHA-256 哈希、DB 活跃态及签发管理员活跃态。
 */
export async function authenticateApiToken(
  db: D1Database,
  rawToken: string,
  clientIp: string,
  nowSec = nowUnixSec(),
  opts?: AuthenticateApiTokenOptions,
): Promise<TokenPrincipal> {
  await ensureSchema(db);
  const trimmed = rawToken.trim();
  if (!trimmed) {
    throw new TokenAuthError('missing_token', '缺少访问令牌');
  }

  if (trimmed.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)) {
    throw new TokenAuthError(
      'invalid_token_type',
      'Refresh Token 不可直接作为 Bearer 访问令牌使用',
    );
  }

  // 1. OAuth 2.1 Access Token (cfoci_oat.*)
  if (trimmed.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
    const secret = await getOrCreateOAuthSigningSecret(db, opts?.box ?? opts?.env);
    const claims = await verifyTaggedToken<OAuthTokenClaims>(
      OAUTH_ACCESS_TOKEN_PREFIX,
      trimmed,
      secret,
    );
    if (!claims || !claims.tid || !Number.isFinite(claims.exp) || claims.exp <= nowSec) {
      throw new TokenAuthError('invalid_token', '访问令牌无效、已过期或已吊销');
    }

    if (claims.aud && opts?.expectedResources && opts.expectedResources.length > 0) {
      const normalizedAud = normalizeOAuthResourceUri(claims.aud);
      const allowed = new Set(
        opts.expectedResources.map((r) => normalizeOAuthResourceUri(r)).filter(Boolean),
      );
      if (!normalizedAud || !allowed.has(normalizedAud)) {
        throw new TokenAuthError('invalid_token', '访问令牌受众 (aud) 与当前受保护资源不匹配');
      }
    }

    const row = await db
      .prepare('SELECT * FROM api_tokens WHERE id = ?')
      .bind(claims.tid)
      .first<ApiTokenRow>();

    if (!row || row.kind !== 'oauth' || !isApiTokenRowActive(row, nowSec)) {
      throw new TokenAuthError('invalid_token', '访问令牌无效、已过期或已吊销');
    }

    const userId = claims.uid || row.created_by;
    if (!(await isCreatorActive(db, userId))) {
      throw new TokenAuthError('invalid_token', '关联管理员账号已禁用或已降权');
    }

    await touchTokenUsage(db, row.id, clientIp, nowSec);
    return {
      tokenId: row.id,
      name: row.name,
      tokenPrefix: row.token_prefix,
      kind: 'oauth',
      scope: row.scope,
      accountIds: parseAccountIdsJson(row.account_ids),
      userId: row.created_by,
      clientId: row.client_id,
      expiresAt: claims.exp,
      audience: claims.aud,
    };
  }

  // 2. 静态 API Token (cfoci_*)
  if (!trimmed.startsWith(STATIC_TOKEN_PREFIX)) {
    throw new TokenAuthError('invalid_token', '访问令牌无效、已过期或已吊销');
  }

  const hash = await sha256Hex(trimmed);
  const row = await db
    .prepare('SELECT * FROM api_tokens WHERE token_hash = ?')
    .bind(hash)
    .first<ApiTokenRow>();

  if (!row || row.kind !== 'static' || !isApiTokenRowActive(row, nowSec)) {
    throw new TokenAuthError('invalid_token', '访问令牌无效、已过期或已吊销');
  }

  if (!(await isCreatorActive(db, row.created_by))) {
    throw new TokenAuthError('invalid_token', '关联管理员账号已禁用或已降权');
  }

  await touchTokenUsage(db, row.id, clientIp, nowSec);
  return {
    tokenId: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    kind: 'static',
    scope: row.scope,
    accountIds: parseAccountIdsJson(row.account_ids),
    userId: row.created_by,
    clientId: row.client_id,
    expiresAt: row.expires_at ?? null,
  };
}

/**
 * 凭据硬隔离路径判定：无论静态 Token 还是 OAuth Token（即使 scope=full），
 * 访问管理员密码、TOTP、Passkey、API Token、OAuth 客户端管理、用户管理、账号私钥导出或系统恢复路径一律返回 403。
 */
export function isCredentialModificationPath(rawPath: string): boolean {
  let p = rawPath.trim();
  if (!p) {
    return false;
  }
  const qIdx = p.indexOf('?');
  if (qIdx >= 0) {
    p = p.slice(0, qIdx);
  }
  if (p.length > 1) {
    p = p.replace(/\/+$/, '');
  }

  const prefixes = [
    '/api/auth/password',
    '/api/auth/passkey',
    '/api/auth/totp',
    '/api/auth/sessions',
    '/api/auth/verify-password',
    '/api/passkeys',
    '/api/tokens',
    '/api/api-mcp/tokens',
    '/api/api-mcp/oauth-clients',
    '/api/users',
    '/api/backup',
    '/api/v1/auth',
    '/api/v1/password',
    '/api/v1/passkeys',
    '/api/v1/tokens',
    '/api/v1/users',
    '/api/v1/backup',
    '/api/v1/admin',
    '/api/v1/totp',
    '/api/v1/restore',
  ];

  for (const pref of prefixes) {
    if (p === pref || p.startsWith(`${pref}/`)) {
      return true;
    }
  }

  // 禁止任何私钥导出或恢复子路径
  const lower = p.toLowerCase();
  if (
    lower.includes('/private-key') ||
    lower.includes('/export-key') ||
    lower.endsWith('/restore')
  ) {
    return true;
  }

  return false;
}

export const CREDENTIAL_MODIFICATION_FORBIDDEN_BODY = {
  ok: false,
  code: 'credential_modification_forbidden',
  error: 'API/OAuth 令牌禁止修改管理员凭据、管理令牌、导出私钥或执行系统恢复',
} as const;
