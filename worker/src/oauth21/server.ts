import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { verifyPassword } from '../crypto/password';
import {
  hmacSha256Sign,
  newId,
  randomBase64Url,
  randomHex,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqualStrings,
} from '../crypto/tokens';
import { verifyTotpCode } from '../crypto/totp';
import { checkRateLimit, ensureSchema, nowUnixSec, writeAudit } from '../db';
import {
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_CLIENT_ID_PREFIX,
  OAUTH_CLIENT_SECRET_PREFIX,
  OAUTH_CODE_PREFIX,
  OAUTH_CSRF_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
  allowedOAuthResources,
  getOrCreateOAuthSigningSecret,
  isApiTokenRowActive,
  normalizeOAuthResourceUri,
  signTaggedToken,
  verifyTaggedToken,
  type ApiTokenRow,
  type OAuthTokenClaims,
  type TokenScope,
} from '../apiv1/auth';
import {
  deriveCanonicalOrigin,
  extractClientIp,
  isSecureRequest,
  type EcoHonoEnv,
} from '../eco/sessionAuth';
import { decryptUserTotpSecret, resolveCryptoBox } from '../middleware';
import type { Env } from '../types/env';

export const OAUTH_ACCESS_TOKEN_TTL_SEC = 60 * 60; // 1 hour
export const OAUTH_REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60; // 90 days
export const OAUTH_AUTH_CODE_TTL_SEC = 5 * 60; // 5 minutes
export const OAUTH_CSRF_COOKIE_NAME = 'cfoci_oauth_csrf';
export const OAUTH_CSRF_TTL_SEC = 15 * 60; // 15 minutes

export interface ClientRegistrationPayload {
  n: string; // client_name
  r: string[]; // redirect_uris
  a: 'none' | 'client_secret_post' | 'client_secret_basic'; // token_endpoint_auth_method
  iat: number;
}

export interface AuthzParams {
  clientId: string;
  redirectUri: string;
  scope: 'mcp:read' | 'mcp:full';
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  client: ClientRegistrationPayload;
}

interface CsrfPayload {
  n: string;
  exp: number;
}

function toAsciiHeaderToken(raw: string): string {
  return raw
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/"/g, '')
    .trim();
}

export function buildWwwAuthenticateHeader(
  req: Request,
  errCode = '',
  errDesc = '',
  env?: Pick<Env, 'PUBLIC_ORIGIN' | 'TRUST_PROXY_HEADERS'>,
): string {
  const origin = deriveCanonicalOrigin(req, env);
  const metadataUrl = `${origin}/.well-known/oauth-protected-resource`;
  const parts = [
    `realm="CFOCI MCP"`,
    `resource_metadata="${metadataUrl}"`,
    `scope="mcp:read mcp:full"`,
  ];
  const safeCode = toAsciiHeaderToken(errCode);
  const safeDesc = toAsciiHeaderToken(errDesc);
  if (safeCode) {
    parts.push(`error="${safeCode}"`);
  }
  if (safeDesc) {
    parts.push(`error_description="${safeDesc}"`);
  }
  return `Bearer ${parts.join(', ')}`;
}

export function applyOAuthCorsHeaders(c: Context<EcoHonoEnv>): void {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  const reqHeaders =
    c.req.header('access-control-request-headers') ||
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, X-API-Key';
  c.header('Access-Control-Allow-Headers', reqHeaders);
  c.header(
    'Access-Control-Expose-Headers',
    'WWW-Authenticate, Mcp-Session-Id, X-CFOCI-Token-Scope, X-Request-Id',
  );
  c.header('Access-Control-Max-Age', '86400');
}

function oauthJson(
  c: Context<EcoHonoEnv>,
  status: 200 | 201 | 400 | 401 | 429 | 500,
  payload: unknown,
): Response {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json(payload, status);
}

function oauthError(
  c: Context<EcoHonoEnv>,
  status: 400 | 401 | 429 | 500,
  error: string,
  description: string,
): Response {
  return oauthJson(c, status, { error, error_description: description });
}

export function isSafeRedirectUri(raw: string): boolean {
  if (!raw || raw.length > 512) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:') {
    return parsed.hostname.length > 0;
  }
  if (proto === 'http:') {
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  }
  return false;
}

function sanitizeClientName(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, 64)
    .trim();
  return cleaned || 'MCP Client';
}

function formatOAuthTokenName(clientName: string, redirectUri: string): string {
  let host = '';
  try {
    host = new URL(redirectUri).hostname;
  } catch {
    host = '';
  }
  const base = sanitizeClientName(clientName);
  let label = `OAuth: ${base}`;
  if (host && !base.toLowerCase().includes(host.toLowerCase())) {
    label = `OAuth: ${base} (${host})`;
  }
  return label.slice(0, 80);
}

export function normalizeRequestedScope(raw: string | null | undefined): 'mcp:read' | 'mcp:full' {
  const fields = (raw ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (fields.length === 0) {
    return 'mcp:full';
  }
  let hasRead = false;
  let hasFull = false;
  for (const f of fields) {
    if (f === 'mcp:read' || f === 'read') hasRead = true;
    if (f === 'mcp:full' || f === 'full' || f === 'write' || f === 'admin') hasFull = true;
  }
  if (hasRead && !hasFull) {
    return 'mcp:read';
  }
  return 'mcp:full';
}

export function oauthScopeToInternal(scope: string): TokenScope {
  return normalizeRequestedScope(scope) === 'mcp:read' ? 'read' : 'full';
}

export function internalScopeToOAuth(scope: TokenScope): 'mcp:read' | 'mcp:full' {
  return scope === 'full' ? 'mcp:full' : 'mcp:read';
}

function isBase64Url(s: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(s);
}

export async function verifyPkceS256(verifier: string, challenge: string): Promise<boolean> {
  if (verifier.length < 43 || verifier.length > 128) {
    return false;
  }
  const computed = await sha256Base64Url(verifier);
  return timingSafeEqualStrings(computed, challenge);
}

async function deriveClientSecret(clientId: string, secret: string): Promise<string> {
  const sig = await hmacSha256Sign(secret, `client_secret:${clientId}`);
  return `${OAUTH_CLIENT_SECRET_PREFIX}${sig}`;
}

async function verifyClient(
  db: D1Database,
  clientId: string,
  env?: Partial<Env>,
): Promise<{ payload: ClientRegistrationPayload; secret: string } | null> {
  const secret = await getOrCreateOAuthSigningSecret(db, env);
  const payload = await verifyTaggedToken<ClientRegistrationPayload>(
    OAUTH_CLIENT_ID_PREFIX,
    clientId,
    secret,
  );
  if (!payload || !Array.isArray(payload.r) || payload.r.length === 0) {
    return null;
  }
  return { payload, secret };
}

async function verifyClientAuth(
  client: ClientRegistrationPayload,
  clientId: string,
  clientSecret: string,
  secret: string,
): Promise<boolean> {
  if (!client.a || client.a === 'none') {
    return true;
  }
  const expected = await deriveClientSecret(clientId, secret);
  return timingSafeEqualStrings(clientSecret, expected);
}

/* ---------- Discovery Handlers (RFC 9728 / RFC 8414) ---------- */

export function handleProtectedResourceMetadata(c: Context<EcoHonoEnv>): Response {
  applyOAuthCorsHeaders(c);
  const origin = deriveCanonicalOrigin(c.req.raw, c.env);
  const pathname = new URL(c.req.url).pathname;
  const resource = pathname.endsWith('/api/mcp') ? `${origin}/api/mcp` : `${origin}/mcp`;

  return oauthJson(c, 200, {
    resource,
    resource_name: 'CFOCI MCP',
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp:read', 'mcp:full'],
  });
}

export function handleAuthServerMetadata(c: Context<EcoHonoEnv>): Response {
  applyOAuthCorsHeaders(c);
  const origin = deriveCanonicalOrigin(c.req.raw, c.env);

  return oauthJson(c, 200, {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp:read', 'mcp:full'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: [
      'none',
      'client_secret_post',
      'client_secret_basic',
    ],
  });
}

/* ---------- Dynamic Client Registration (RFC 7591, 0 DB writes for client) ---------- */

export async function handleOAuthRegister(c: Context<EcoHonoEnv>): Promise<Response> {
  applyOAuthCorsHeaders(c);
  const db = c.env.DB;
  await ensureSchema(db);

  const ip = extractClientIp(c.req.raw, c.env);
  const rate = await checkRateLimit(db, `dcr:${ip}`, 30, 60);
  if (!rate.allowed) {
    return oauthError(c, 429, 'temporarily_unavailable', '客户端注册过于频繁，请稍后重试');
  }

  let body: {
    client_name?: string;
    redirect_uris?: unknown;
    token_endpoint_auth_method?: string;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return oauthError(c, 400, 'invalid_client_metadata', '请求体 JSON 格式无效');
  }

  const rawUris = body.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
    return oauthError(c, 400, 'invalid_redirect_uri', 'redirect_uris 必须包含 1 至 10 个合法回调地址');
  }

  const cleanUris: string[] = [];
  for (const item of rawUris) {
    if (typeof item !== 'string') {
      return oauthError(c, 400, 'invalid_redirect_uri', 'redirect_uris 项必须为字符串');
    }
    const u = item.trim();
    if (!isSafeRedirectUri(u)) {
      return oauthError(c, 400, 'invalid_redirect_uri', `不支持的回调地址: ${u}`);
    }
    cleanUris.push(u);
  }

  const authMethod = (body.token_endpoint_auth_method?.trim() || 'none') as
    | 'none'
    | 'client_secret_post'
    | 'client_secret_basic';
  if (
    authMethod !== 'none' &&
    authMethod !== 'client_secret_post' &&
    authMethod !== 'client_secret_basic'
  ) {
    return oauthError(c, 400, 'invalid_client_metadata', '不支持的 token_endpoint_auth_method');
  }

  const clientName = sanitizeClientName(body.client_name);
  const secret = await getOrCreateOAuthSigningSecret(db, c.env);
  const now = nowUnixSec();
  const payload: ClientRegistrationPayload = {
    n: clientName,
    r: cleanUris,
    a: authMethod,
    iat: now,
  };
  const clientId = await signTaggedToken(OAUTH_CLIENT_ID_PREFIX, payload, secret);

  const resp: Record<string, unknown> = {
    client_id: clientId,
    client_id_issued_at: now,
    client_name: clientName,
    redirect_uris: cleanUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
    scope: 'mcp:read mcp:full',
  };
  if (authMethod !== 'none') {
    resp.client_secret = await deriveClientSecret(clientId, secret);
    resp.client_secret_expires_at = 0;
  }

  return oauthJson(c, 201, resp);
}

/* ---------- Authorization Endpoint (/oauth/authorize) ---------- */

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function applyOAuthHtmlSecurityHeaders(c: Context<EcoHonoEnv>): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  c.header('X-Frame-Options', 'DENY');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  if (isSecureRequest(c.req.raw, c.env)) {
    c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }
}

function renderErrorHtml(
  c: Context<EcoHonoEnv>,
  status: 400 | 500,
  title: string,
  detail: string,
): Response {
  applyOAuthHtmlSecurityHeaders(c);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} - CFOCI OAuth</title>
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--card:#ffffff;--text:#0f172a;--muted:#64748b;--border:#e2e8f0;--danger:#dc2626;}
@media(prefers-color-scheme:dark){:root{--bg:#0b0f14;--card:#111827;--text:#f1f5f9;--muted:#94a3b8;--border:#1f2937;--danger:#f87171;}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;padding:24px;}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;}
h1{margin:0 0 10px;font-size:18px;color:var(--danger);}
p{margin:0;color:var(--muted);font-size:14px;line-height:1.6;word-break:break-word;}
</style>
</head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body>
</html>`;
  return c.html(html, status);
}

function renderConsentHtml(
  c: Context<EcoHonoEnv>,
  status: 200 | 401 | 403 | 429,
  params: AuthzParams,
  csrfToken: string,
  errBanner = '',
): Response {
  let redirectHost = params.redirectUri;
  try {
    const u = new URL(params.redirectUri);
    if (u.host) redirectHost = `${u.protocol}//${u.host}`;
  } catch {
    // keep original
  }
  const readChecked = params.scope === 'mcp:read' ? 'checked' : '';
  const fullChecked = params.scope === 'mcp:read' ? '' : 'checked';
  const errHtml = errBanner ? `<div class="alert">${escapeHtml(errBanner)}</div>` : '';

  applyOAuthHtmlSecurityHeaders(c);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权访问 - CFOCI</title>
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--card:#ffffff;--text:#0f172a;--muted:#64748b;--border:#e2e8f0;--primary:#059669;--primary-fg:#ffffff;--surface:#f1f5f9;--danger-bg:#fef2f2;--danger-fg:#b91c1c;--danger-bd:#fecaca;}
@media(prefers-color-scheme:dark){:root{--bg:#090d12;--card:#111820;--text:#f1f5f9;--muted:#94a3b8;--border:#1e293b;--primary:#34d399;--primary-fg:#052e23;--surface:#0f172a;--danger-bg:#2a1215;--danger-fg:#fca5a5;--danger-bd:#7f1d1d;}}
*{box-sizing:border-box;}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;padding:20px;}
.card{width:100%;max-width:460px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;background:color-mix(in srgb,var(--primary) 16%,transparent);color:var(--primary);margin-bottom:12px;}
h1{margin:0 0 6px;font-size:20px;}
.sub{margin:0 0 20px;color:var(--muted);font-size:13px;line-height:1.5;}
.meta{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-size:13px;margin-bottom:18px;}
.meta div{display:flex;justify-content:space-between;gap:12px;margin:4px 0;}
.meta span{color:var(--muted);}
.alert{background:var(--danger-bg);color:var(--danger-fg);border:1px solid var(--danger-bd);border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:16px;}
label.field{display:block;font-size:13px;font-weight:500;margin-bottom:12px;}
input[type=text],input[type=password]{width:100%;margin-top:6px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:14px;}
.scopes{display:grid;gap:8px;margin:14px 0 20px;}
.scope-opt{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;cursor:pointer;font-size:13px;}
.scope-opt small{display:block;color:var(--muted);margin-top:2px;}
.actions{display:flex;gap:10px;margin-top:8px;}
button{flex:1;padding:11px 14px;border-radius:10px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid var(--border);}
button.primary{background:var(--primary);color:var(--primary-fg);border-color:transparent;}
button.secondary{background:transparent;color:var(--text);}
.note{margin-top:14px;font-size:12px;color:var(--muted);line-height:1.5;}
</style>
</head>
<body>
<main class="card">
  <span class="badge">CFOCI · OAuth 2.1 + PKCE</span>
  <h1>确认客户端授权</h1>
  <p class="sub">外部 MCP 客户端正在请求访问您的 CFOCI 面板，授权后可随时在「API / MCP」页一键吊销。</p>
  <div class="meta">
    <div><span>客户端</span><strong>${escapeHtml(params.client.n)}</strong></div>
    <div><span>回调域</span><strong>${escapeHtml(redirectHost)}</strong></div>
  </div>
  ${errHtml}
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
    <input type="hidden" name="response_type" value="code">
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">
    <input type="hidden" name="scope" value="${escapeHtml(params.scope)}">
    <input type="hidden" name="state" value="${escapeHtml(params.state)}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">
    <input type="hidden" name="code_challenge_method" value="S256">
    <input type="hidden" name="resource" value="${escapeHtml(params.resource)}">
    <div class="scopes">
      <label class="scope-opt">
        <input type="radio" name="granted_scope" value="mcp:read" ${readChecked}>
        <div><strong>mcp:read（只读巡检）</strong><small>可查询账号摘要、实例、网络、流量、账单、配额、任务与审计日志。</small></div>
      </label>
      <label class="scope-opt">
        <input type="radio" name="granted_scope" value="mcp:full" ${fullChecked}>
        <div><strong>mcp:full（运维读写）</strong><small>包含只读能力及实例启停、换 IP、DNS 同步、抢机/换 IP 任务控制；仍硬禁止修改管理员凭据或系统恢复。</small></div>
      </label>
    </div>
    <label class="field">管理员用户名
      <input type="text" name="username" autocomplete="username" required>
    </label>
    <label class="field">管理员密码
      <input type="password" name="password" autocomplete="current-password" required>
    </label>
    <label class="field">TOTP 验证码（如已开启双因子）
      <input type="text" name="totp_code" inputmode="numeric" autocomplete="one-time-code" placeholder="未启用可留空">
    </label>
    <div class="actions">
      <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
      <button class="primary" type="submit" name="decision" value="approve">批准授权</button>
    </div>
  </form>
  <p class="note">安全边界：OAuth 令牌永不可导出 OCI 私钥、修改管理员密码、管理 Passkey/Token 或执行系统备份恢复。</p>
</main>
</body>
</html>`;
  return c.html(html, status);
}

async function parseAuthzParams(
  db: D1Database,
  getter: (key: string) => string | undefined,
  origin: string,
  env?: Partial<Env>,
): Promise<{ ok: true; params: AuthzParams } | { ok: false; error: string }> {
  const responseType = (getter('response_type') ?? '').trim();
  if (responseType !== 'code') {
    return { ok: false, error: 'unsupported_response_type: 仅支持 response_type=code' };
  }
  const clientId = (getter('client_id') ?? '').trim();
  const verified = await verifyClient(db, clientId, env);
  if (!verified) {
    return { ok: false, error: 'invalid_client: 无效或未注册的 client_id' };
  }
  const redirectUri = (getter('redirect_uri') ?? '').trim();
  if (!isSafeRedirectUri(redirectUri) || !verified.payload.r.includes(redirectUri)) {
    return { ok: false, error: 'invalid_request: redirect_uri 与客户端注册信息不匹配' };
  }
  const method = (getter('code_challenge_method') ?? '').trim();
  if (method !== 'S256') {
    return { ok: false, error: 'invalid_request: OAuth 2.1 强制要求 code_challenge_method=S256' };
  }
  const codeChallenge = (getter('code_challenge') ?? '').trim();
  if (codeChallenge.length < 43 || codeChallenge.length > 128 || !isBase64Url(codeChallenge)) {
    return { ok: false, error: 'invalid_request: code_challenge 格式无效（需 S256 Base64URL 编码）' };
  }

  const rawResource = (getter('resource') ?? '').trim();
  let normalizedResource = '';
  if (rawResource) {
    normalizedResource = normalizeOAuthResourceUri(rawResource);
    const allowed = allowedOAuthResources(origin);
    if (!normalizedResource || !allowed.includes(normalizedResource)) {
      return { ok: false, error: 'invalid_target: resource 参数不属于当前服务的受保护资源' };
    }
  }

  return {
    ok: true,
    params: {
      clientId,
      redirectUri,
      scope: normalizeRequestedScope(getter('scope')),
      state: (getter('state') ?? '').trim(),
      codeChallenge,
      codeChallengeMethod: 'S256',
      resource: normalizedResource,
      client: verified.payload,
    },
  };
}

async function issueOAuthCsrfCookie(c: Context<EcoHonoEnv>): Promise<string> {
  const secret = await getOrCreateOAuthSigningSecret(c.env.DB, c.env);
  const token = await signTaggedToken(
    OAUTH_CSRF_PREFIX,
    { n: randomHex(16), exp: nowUnixSec() + OAUTH_CSRF_TTL_SEC } satisfies CsrfPayload,
    secret,
  );
  setCookie(c, OAUTH_CSRF_COOKIE_NAME, token, {
    path: '/oauth/authorize',
    httpOnly: true,
    secure: isSecureRequest(c.req.raw, c.env),
    sameSite: 'Lax',
    maxAge: OAUTH_CSRF_TTL_SEC,
  });
  return token;
}

async function verifyOAuthCsrf(c: Context<EcoHonoEnv>, formToken: string): Promise<boolean> {
  const cookieVal = getCookie(c, OAUTH_CSRF_COOKIE_NAME)?.trim() ?? '';
  if (!cookieVal || !formToken || !timingSafeEqualStrings(cookieVal, formToken)) {
    return false;
  }
  const secret = await getOrCreateOAuthSigningSecret(c.env.DB, c.env);
  const payload = await verifyTaggedToken<CsrfPayload>(OAUTH_CSRF_PREFIX, formToken, secret);
  return Boolean(payload && payload.exp > nowUnixSec());
}

export async function handleOAuthAuthorizeGet(c: Context<EcoHonoEnv>): Promise<Response> {
  await ensureSchema(c.env.DB);
  const origin = deriveCanonicalOrigin(c.req.raw, c.env);
  const parsed = await parseAuthzParams(c.env.DB, (k) => c.req.query(k), origin, c.env);
  if (!parsed.ok) {
    return renderErrorHtml(c, 400, '授权请求参数无效', parsed.error);
  }
  const csrfToken = await issueOAuthCsrfCookie(c);
  return renderConsentHtml(c, 200, parsed.params, csrfToken);
}

export async function handleOAuthAuthorizePost(c: Context<EcoHonoEnv>): Promise<Response> {
  const db = c.env.DB;
  await ensureSchema(db);

  const formText = await c.req.text();
  const form = new URLSearchParams(formText);

  const origin = deriveCanonicalOrigin(c.req.raw, c.env);
  const parsed = await parseAuthzParams(db, (k) => form.get(k) ?? undefined, origin, c.env);
  if (!parsed.ok) {
    return renderErrorHtml(c, 400, '授权请求参数无效', parsed.error);
  }
  const params = parsed.params;

  const csrfForm = (form.get('csrf_token') ?? '').trim();
  if (!(await verifyOAuthCsrf(c, csrfForm))) {
    const freshCsrf = await issueOAuthCsrfCookie(c);
    return renderConsentHtml(c, 403, params, freshCsrf, '安全校验已过期，请重新确认授权');
  }

  const decision = (form.get('decision') ?? '').trim();
  if (decision === 'deny') {
    const redir = new URL(params.redirectUri);
    redir.searchParams.set('error', 'access_denied');
    redir.searchParams.set('error_description', '管理员拒绝了本次授权');
    if (params.state) redir.searchParams.set('state', params.state);
    return c.redirect(redir.toString(), 302);
  }

  const ip = extractClientIp(c.req.raw, c.env);
  const username = (form.get('username') ?? '').trim();
  const password = form.get('password') ?? '';
  const totpCode = (form.get('totp_code') ?? '').trim();

  const rate = await checkRateLimit(db, `oauth-authz:${ip}`, 10, 900);
  const userRate = username
    ? await checkRateLimit(db, `login-user:${username.toLowerCase()}`, 5, 900)
    : null;
  if (!rate.allowed || (userRate && !userRate.allowed)) {
    const freshCsrf = await issueOAuthCsrfCookie(c);
    return renderConsentHtml(c, 429, params, freshCsrf, '尝试次数过多，请稍后再试');
  }

  if (!username || !password) {
    const freshCsrf = await issueOAuthCsrfCookie(c);
    return renderConsentHtml(c, 401, params, freshCsrf, '请输入管理员用户名与登录密码');
  }

  const user = await db
    .prepare(
      'SELECT id, username, password_hash, totp_secret, totp_enabled, totp_last_counter, role, disabled FROM users WHERE username = ?',
    )
    .bind(username)
    .first<{
      id: string;
      username: string;
      password_hash: string;
      totp_secret: string;
      totp_enabled: number;
      totp_last_counter: number;
      role: string;
      disabled: number;
    }>();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    await writeAudit(db, {
      userId: user?.id ?? '',
      actorKind: 'oauth',
      action: 'oauth_authorize',
      target: params.client.n,
      detail: 'invalid_password',
      ip,
      result: 'fail',
    });
    const freshCsrf = await issueOAuthCsrfCookie(c);
    return renderConsentHtml(c, 401, params, freshCsrf, '管理员用户名或密码错误');
  }

  if (user.disabled !== 0 || user.role !== 'admin') {
    const freshCsrf = await issueOAuthCsrfCookie(c);
    return renderConsentHtml(c, 403, params, freshCsrf, '当前账号不具备活跃管理员授权资格');
  }

  if (user.totp_enabled === 1) {
    const box = await resolveCryptoBox(c.env);
    const plainTotpSecret = await decryptUserTotpSecret(box, user.id, user.totp_secret);
    const totpCheck = await verifyTotpCode(plainTotpSecret, totpCode, {
      lastCounter: user.totp_last_counter,
    });
    if (!totpCheck.valid) {
      const freshCsrf = await issueOAuthCsrfCookie(c);
      return renderConsentHtml(
        c,
        401,
        params,
        freshCsrf,
        '此管理员已启用 TOTP，请输入有效的 6 位验证码（不可重复使用）',
      );
    }
    const totpUpd = await db
      .prepare('UPDATE users SET totp_last_counter = ? WHERE id = ? AND totp_last_counter < ?')
      .bind(totpCheck.counter, user.id, totpCheck.counter)
      .run();
    if ((totpUpd.meta.changes ?? 0) !== 1) {
      const freshCsrf = await issueOAuthCsrfCookie(c);
      return renderConsentHtml(c, 401, params, freshCsrf, 'TOTP 验证码已被使用，请等待下一组验证码');
    }
  }

  const rawGranted = form.get('granted_scope');
  const grantedScope = rawGranted ? normalizeRequestedScope(rawGranted) : params.scope;

  const rawCode = `${OAUTH_CODE_PREFIX}${randomBase64Url(32)}`;
  const codeHash = await sha256Hex(rawCode);
  const now = nowUnixSec();

  await db
    .prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, user_id, used, expires_at, created_at, resource)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    )
    .bind(
      codeHash,
      params.clientId,
      params.redirectUri,
      grantedScope,
      params.codeChallenge,
      user.id,
      now + OAUTH_AUTH_CODE_TTL_SEC,
      now,
      params.resource,
    )
    .run();

  await db.batch([
    db.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`oauth-authz:${ip}`),
    db.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(`login-user:${username.toLowerCase()}`),
  ]);

  await writeAudit(db, {
    userId: user.id,
    actorKind: 'oauth',
    action: 'oauth_authorize',
    target: params.client.n,
    detail: `scope=${grantedScope} redirect=${params.redirectUri}`,
    ip,
    result: 'ok',
    createdAt: now,
  });

  setCookie(c, OAUTH_CSRF_COOKIE_NAME, '', {
    path: '/oauth/authorize',
    httpOnly: true,
    secure: isSecureRequest(c.req.raw, c.env),
    sameSite: 'Lax',
    maxAge: 0,
  });

  const redir = new URL(params.redirectUri);
  redir.searchParams.set('code', rawCode);
  if (params.state) {
    redir.searchParams.set('state', params.state);
  }
  return c.redirect(redir.toString(), 302);
}

/* ---------- Token Endpoint (/oauth/token) ---------- */

async function parseTokenRequestParams(req: Request): Promise<URLSearchParams | null> {
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  const text = await req.text();
  if (ct.includes('application/json')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(obj)) {
        if (v !== null && v !== undefined) {
          params.set(k, String(v));
        }
      }
      return params;
    } catch {
      return null;
    }
  }
  return new URLSearchParams(text);
}

function extractClientCredentials(
  req: Request,
  params: URLSearchParams,
): { clientId: string; clientSecret: string } {
  let clientId = '';
  let clientSecret = '';
  const authz = req.headers.get('authorization')?.trim() ?? '';
  if (authz.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = atob(authz.slice(6).trim());
      const colonIdx = decoded.indexOf(':');
      if (colonIdx >= 0) {
        clientId = decoded.slice(0, colonIdx).trim();
        clientSecret = decoded.slice(colonIdx + 1);
      }
    } catch {
      // ignore invalid basic auth
    }
  }
  const paramId = params.get('client_id')?.trim();
  if (paramId) clientId = paramId;
  const paramSec = params.get('client_secret');
  if (paramSec) clientSecret = paramSec;
  return { clientId, clientSecret };
}

const OAUTH_TOKEN_IP_LIMIT = 30;
const OAUTH_TOKEN_CLIENT_FAIL_LIMIT = 15;
const OAUTH_TOKEN_RATE_WINDOW_SEC = 5 * 60;

export async function handleOAuthToken(c: Context<EcoHonoEnv>): Promise<Response> {
  applyOAuthCorsHeaders(c);
  await ensureSchema(c.env.DB);

  const ip = extractClientIp(c.req.raw, c.env);
  const now = nowUnixSec();
  const ipRl = await checkRateLimit(
    c.env.DB,
    `oauth-token:${ip}`,
    OAUTH_TOKEN_IP_LIMIT,
    OAUTH_TOKEN_RATE_WINDOW_SEC,
    now,
  );
  if (!ipRl.allowed) {
    return oauthError(c, 429, 'rate_limited', '令牌请求过于频繁，请 5 分钟后再试');
  }

  const params = await parseTokenRequestParams(c.req.raw);
  if (!params) {
    return oauthError(c, 400, 'invalid_request', '请求体解析失败');
  }

  const { clientId, clientSecret } = extractClientCredentials(c.req.raw, params);
  if (clientId) {
    const clientFailRow = await c.env.DB.prepare(
      'SELECT count, expires_at FROM rate_limits WHERE bucket_key = ?',
    )
      .bind(`oauth-token-client:${clientId}`)
      .first<{ count: number; expires_at: number }>();
    if (
      clientFailRow &&
      clientFailRow.expires_at > now &&
      clientFailRow.count >= OAUTH_TOKEN_CLIENT_FAIL_LIMIT
    ) {
      return oauthError(c, 429, 'rate_limited', '该客户端令牌失败次数过多，请 5 分钟后再试');
    }
  }

  const grantType = (params.get('grant_type') ?? '').trim();
  let resp: Response;
  if (grantType === 'authorization_code') {
    resp = await handleAuthCodeGrant(c, params, clientId, clientSecret);
  } else if (grantType === 'refresh_token') {
    resp = await handleRefreshTokenGrant(c, params, clientId, clientSecret);
  } else {
    resp = oauthError(c, 400, 'unsupported_grant_type', '仅支持 authorization_code 与 refresh_token');
  }

  if (resp.status >= 400 && clientId) {
    const failRl = await checkRateLimit(
      c.env.DB,
      `oauth-token-client:${clientId}`,
      OAUTH_TOKEN_CLIENT_FAIL_LIMIT,
      OAUTH_TOKEN_RATE_WINDOW_SEC,
      now,
    );
    if (!failRl.allowed) {
      return oauthError(c, 429, 'rate_limited', '该客户端令牌失败次数过多，请 5 分钟后再试');
    }
  }

  return resp;
}

async function handleAuthCodeGrant(
  c: Context<EcoHonoEnv>,
  params: URLSearchParams,
  clientId: string,
  clientSecret: string,
): Promise<Response> {
  const db = c.env.DB;
  const code = (params.get('code') ?? '').trim();
  const redirectUri = (params.get('redirect_uri') ?? '').trim();
  const codeVerifier = (params.get('code_verifier') ?? '').trim();
  const resource = (params.get('resource') ?? '').trim();

  if (!code || !redirectUri || !clientId || !codeVerifier) {
    return oauthError(c, 400, 'invalid_request', '缺少 code、redirect_uri、client_id 或 code_verifier');
  }

  const verifiedClient = await verifyClient(db, clientId, c.env);
  if (!verifiedClient) {
    return oauthError(c, 401, 'invalid_client', '无效的 client_id');
  }
  if (!(await verifyClientAuth(verifiedClient.payload, clientId, clientSecret, verifiedClient.secret))) {
    return oauthError(c, 401, 'invalid_client', '客户端凭据校验失败');
  }

  const origin = deriveCanonicalOrigin(c.req.raw, c.env);
  let normalizedResource = '';
  if (resource) {
    normalizedResource = normalizeOAuthResourceUri(resource);
    const allowed = allowedOAuthResources(origin);
    if (!normalizedResource || !allowed.includes(normalizedResource)) {
      return oauthError(c, 400, 'invalid_target', 'resource 参数不属于当前服务的受保护资源');
    }
  }

  const now = nowUnixSec();
  const codeHash = await sha256Hex(code);

  // 原子单次消费授权码：严格防并发与二次重放
  const consumeRes = await db
    .prepare('UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?')
    .bind(codeHash, now)
    .run();
  if ((consumeRes.meta.changes ?? 0) !== 1) {
    return oauthError(c, 400, 'invalid_grant', '授权码无效、已过期或已被使用');
  }

  const codeRec = await db
    .prepare('SELECT * FROM oauth_codes WHERE code_hash = ?')
    .bind(codeHash)
    .first<{
      code_hash: string;
      client_id: string;
      redirect_uri: string;
      scope: string;
      code_challenge: string;
      user_id: string;
      resource?: string;
    }>();

  if (!codeRec || codeRec.client_id !== clientId || codeRec.redirect_uri !== redirectUri) {
    return oauthError(c, 400, 'invalid_grant', '授权码与 client_id 或 redirect_uri 不匹配');
  }

  const storedResource = normalizeOAuthResourceUri(codeRec.resource);
  if (normalizedResource && storedResource && normalizedResource !== storedResource) {
    return oauthError(c, 400, 'invalid_target', 'resource 与授权阶段声明的资源不一致');
  }

  if (!(await verifyPkceS256(codeVerifier, codeRec.code_challenge))) {
    return oauthError(c, 400, 'invalid_grant', 'PKCE S256 校验失败');
  }

  const user = await db
    .prepare('SELECT id, role, disabled FROM users WHERE id = ?')
    .bind(codeRec.user_id)
    .first<{ id: string; role: string; disabled: number }>();
  if (!user || user.disabled !== 0 || user.role !== 'admin') {
    return oauthError(c, 400, 'invalid_grant', '授权用户已禁用、已降权或不存在');
  }

  const internalScope = oauthScopeToInternal(codeRec.scope);
  const tokenName = formatOAuthTokenName(verifiedClient.payload.n, redirectUri);
  const aud = normalizedResource || storedResource || `${origin}/mcp`;
  const tokenId = newId();
  const accessExp = now + OAUTH_ACCESS_TOKEN_TTL_SEC;
  const refreshExp = now + OAUTH_REFRESH_TOKEN_TTL_SEC;

  const refreshToken = await signTaggedToken(
    OAUTH_REFRESH_TOKEN_PREFIX,
    {
      tid: tokenId,
      uid: user.id,
      cid: clientId,
      scp: internalScope,
      aud,
      iat: now,
      exp: refreshExp,
      jti: randomHex(8),
    } satisfies OAuthTokenClaims,
    verifiedClient.secret,
  );

  const accessToken = await signTaggedToken(
    OAUTH_ACCESS_TOKEN_PREFIX,
    {
      tid: tokenId,
      uid: user.id,
      cid: clientId,
      scp: internalScope,
      aud,
      iat: now,
      exp: accessExp,
      jti: randomHex(8),
    } satisfies OAuthTokenClaims,
    verifiedClient.secret,
  );

  const prefix = accessToken.slice(0, 18);
  const refreshHash = await sha256Hex(refreshToken);

  await db
    .prepare(
      `INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, client_id, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, 'oauth', ?, '[]', ?, ?, ?, ?)`,
    )
    .bind(tokenId, tokenName, prefix, refreshHash, internalScope, clientId, refreshExp, user.id, now)
    .run();

  await writeAudit(db, {
    userId: user.id,
    actorKind: 'oauth',
    tokenId,
    action: 'oauth_token_issue',
    target: tokenName,
    detail: `scope=${internalScope}`,
    ip: extractClientIp(c.req.raw, c.env),
    result: 'ok',
    createdAt: now,
  });

  return oauthJson(c, 200, {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope: internalScopeToOAuth(internalScope),
  });
}

async function handleRefreshTokenGrant(
  c: Context<EcoHonoEnv>,
  params: URLSearchParams,
  clientId: string,
  clientSecret: string,
): Promise<Response> {
  const db = c.env.DB;
  const rawRefresh = (params.get('refresh_token') ?? '').trim();
  if (!rawRefresh) {
    return oauthError(c, 400, 'invalid_request', '缺少 refresh_token');
  }

  const secret = await getOrCreateOAuthSigningSecret(db, c.env);
  const claims = await verifyTaggedToken<OAuthTokenClaims>(
    OAUTH_REFRESH_TOKEN_PREFIX,
    rawRefresh,
    secret,
  );
  const now = nowUnixSec();
  if (!claims || !claims.tid) {
    return oauthError(c, 400, 'invalid_grant', 'refresh_token 无效');
  }
  if (claims.exp <= now) {
    return oauthError(c, 400, 'invalid_grant', 'refresh_token 已过期');
  }
  if (clientId && clientId !== claims.cid) {
    return oauthError(c, 401, 'invalid_client', 'client_id 与 refresh_token 不匹配');
  }

  const effectiveClientId = claims.cid;
  const verifiedClient = await verifyClient(db, effectiveClientId, c.env);
  if (!verifiedClient) {
    return oauthError(c, 401, 'invalid_client', '无效的 client_id');
  }
  if (!(await verifyClientAuth(verifiedClient.payload, effectiveClientId, clientSecret, secret))) {
    return oauthError(c, 401, 'invalid_client', '客户端凭据校验失败');
  }

  const oldRow = await db
    .prepare('SELECT * FROM api_tokens WHERE id = ?')
    .bind(claims.tid)
    .first<ApiTokenRow>();
  const oldRefreshHash = await sha256Hex(rawRefresh);
  if (
    !oldRow ||
    oldRow.kind !== 'oauth' ||
    !isApiTokenRowActive(oldRow, now) ||
    !timingSafeEqualStrings(oldRow.token_hash, oldRefreshHash)
  ) {
    return oauthError(c, 400, 'invalid_grant', 'refresh_token 已失效、已轮换或已吊销');
  }

  const user = await db
    .prepare('SELECT id, role, disabled FROM users WHERE id = ?')
    .bind(oldRow.created_by)
    .first<{ id: string; role: string; disabled: number }>();
  if (!user || user.disabled !== 0 || user.role !== 'admin') {
    return oauthError(c, 400, 'invalid_grant', '关联管理员账号已禁用或已降权');
  }

  // 允许缩小作用域，禁止提权
  let scope: TokenScope = oldRow.scope;
  const reqScope = (params.get('scope') ?? '').trim();
  if (reqScope) {
    const requested = oauthScopeToInternal(reqScope);
    if (requested === 'full' && oldRow.scope !== 'full') {
      return oauthError(c, 400, 'invalid_scope', '不允许通过 refresh_token 提升作用域');
    }
    scope = requested;
  }

  // 原子吊销旧令牌（防并发双刷新）
  const revokeOld = await db
    .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND token_hash = ? AND revoked_at IS NULL')
    .bind(now, oldRow.id, oldRefreshHash)
    .run();
  if ((revokeOld.meta.changes ?? 0) !== 1) {
    return oauthError(c, 400, 'invalid_grant', 'refresh_token 已被轮换或撤销');
  }

  const newTokenId = newId();
  const newAccessExp = now + OAUTH_ACCESS_TOKEN_TTL_SEC;
  const newRefreshExp = now + OAUTH_REFRESH_TOKEN_TTL_SEC;

  const newRefreshToken = await signTaggedToken(
    OAUTH_REFRESH_TOKEN_PREFIX,
    {
      tid: newTokenId,
      uid: user.id,
      cid: effectiveClientId,
      scp: scope,
      aud: claims.aud,
      iat: now,
      exp: newRefreshExp,
      jti: randomHex(8),
    } satisfies OAuthTokenClaims,
    secret,
  );

  const newAccessToken = await signTaggedToken(
    OAUTH_ACCESS_TOKEN_PREFIX,
    {
      tid: newTokenId,
      uid: user.id,
      cid: effectiveClientId,
      scp: scope,
      aud: claims.aud,
      iat: now,
      exp: newAccessExp,
      jti: randomHex(8),
    } satisfies OAuthTokenClaims,
    secret,
  );

  const newRefreshHash = await sha256Hex(newRefreshToken);
  const prefix = newAccessToken.slice(0, 18);

  await db
    .prepare(
      `INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, account_ids, client_id, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, 'oauth', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newTokenId,
      oldRow.name,
      prefix,
      newRefreshHash,
      scope,
      oldRow.account_ids,
      effectiveClientId,
      newRefreshExp,
      user.id,
      now,
    )
    .run();

  await writeAudit(db, {
    userId: user.id,
    actorKind: 'oauth',
    tokenId: newTokenId,
    action: 'oauth_token_refresh',
    target: oldRow.name,
    detail: `rotated_from=${oldRow.id} scope=${scope}`,
    ip: extractClientIp(c.req.raw, c.env),
    result: 'ok',
    createdAt: now,
  });

  return oauthJson(c, 200, {
    access_token: newAccessToken,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TOKEN_TTL_SEC,
    refresh_token: newRefreshToken,
    scope: internalScopeToOAuth(scope),
  });
}

/* ---------- Token Revocation (RFC 7009 /oauth/revoke) ---------- */

export async function handleOAuthRevoke(c: Context<EcoHonoEnv>): Promise<Response> {
  applyOAuthCorsHeaders(c);
  const db = c.env.DB;
  await ensureSchema(db);

  const ip = extractClientIp(c.req.raw, c.env);
  const rate = await checkRateLimit(db, `oauth-revoke:${ip}`, 30, 60);
  if (!rate.allowed) {
    return oauthError(c, 429, 'temporarily_unavailable', '令牌吊销请求过于频繁，请稍后重试');
  }

  const params = await parseTokenRequestParams(c.req.raw);
  if (!params) {
    return oauthError(c, 400, 'invalid_request', '请求体解析失败');
  }
  const rawToken = (params.get('token') ?? '').trim();
  if (!rawToken) {
    return oauthError(c, 400, 'invalid_request', '缺少 token 参数');
  }

  const { clientId, clientSecret } = extractClientCredentials(c.req.raw, params);
  const secret = await getOrCreateOAuthSigningSecret(db, c.env);

  let authenticatedClientId = '';
  if (clientId) {
    const verifiedCaller = await verifyClient(db, clientId, c.env);
    if (
      !verifiedCaller ||
      !(await verifyClientAuth(verifiedCaller.payload, clientId, clientSecret, secret))
    ) {
      return oauthError(c, 401, 'invalid_client', '客户端凭据校验失败');
    }
    authenticatedClientId = clientId;
  }

  const now = nowUnixSec();

  const findById = async (tokenId: string): Promise<ApiTokenRow | null> => {
    const row = await db
      .prepare('SELECT * FROM api_tokens WHERE id = ?')
      .bind(tokenId)
      .first<ApiTokenRow>();
    return row ?? null;
  };

  const findByHash = async (raw: string): Promise<ApiTokenRow | null> => {
    const hash = await sha256Hex(raw);
    const row = await db
      .prepare('SELECT * FROM api_tokens WHERE token_hash = ?')
      .bind(hash)
      .first<ApiTokenRow>();
    return row ?? null;
  };

  let target: ApiTokenRow | null = null;
  if (rawToken.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
    const claims = await verifyTaggedToken<OAuthTokenClaims>(
      OAUTH_ACCESS_TOKEN_PREFIX,
      rawToken,
      secret,
    );
    if (claims?.tid) {
      target = await findById(claims.tid);
    }
  } else if (rawToken.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)) {
    const claims = await verifyTaggedToken<OAuthTokenClaims>(
      OAUTH_REFRESH_TOKEN_PREFIX,
      rawToken,
      secret,
    );
    if (claims?.tid) {
      target = await findById(claims.tid);
    }
    if (!target) {
      target = await findByHash(rawToken);
    }
  } else {
    target = await findByHash(rawToken);
  }

  if (target) {
    if (target.kind === 'oauth' && target.client_id) {
      const ownerClient = await verifyClient(db, target.client_id, c.env);
      const isConfidentialOwner = Boolean(ownerClient?.payload.a && ownerClient.payload.a !== 'none');
      if (isConfidentialOwner) {
        if (!authenticatedClientId || authenticatedClientId !== target.client_id) {
          return oauthError(c, 401, 'invalid_client', '机密客户端吊销令牌必须通过所属客户端凭据认证');
        }
      } else if (authenticatedClientId && authenticatedClientId !== target.client_id) {
        return oauthError(c, 401, 'invalid_client', '令牌不属于当前请求客户端');
      }
    }

    await db
      .prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
      .bind(now, target.id)
      .run();

    await writeAudit(db, {
      userId: target.created_by,
      actorKind: 'oauth',
      tokenId: target.id,
      action: 'oauth_token_revoke',
      target: target.name,
      detail: `kind=${target.kind}`,
      ip,
      result: 'ok',
      createdAt: now,
    });
  }

  // RFC 7009 §2.2：无论令牌是否存在，吊销端点统一返回 200 OK
  return oauthJson(c, 200, { ok: true });
}
