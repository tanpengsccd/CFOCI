import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  newId,
  randomBase64Url,
  utf8Encode,
} from '../crypto/tokens';
import { ensureSchema, nowUnixSec } from '../db';
import { unixSecToIso, unixSecToIsoRequired } from '../eco/helpers';
import { isProxyHeadersTrusted } from '../eco/sessionAuth';
import type { Env } from '../types/env';

export const PASSKEY_RP_NAME = 'CFOCI';
export const PASSKEY_CHALLENGE_TTL_SEC = 5 * 60;
const CHALLENGE_KEY_PREFIX = 'webauthn.challenge.';

export type PasskeyErrorCode =
  | 'passkey_invalid_origin'
  | 'passkey_bare_ip_not_supported'
  | 'passkey_challenge_invalid'
  | 'passkey_unknown_credential'
  | 'passkey_verify_failed'
  | 'passkey_unavailable';

export class PasskeyServiceError extends Error {
  readonly code: PasskeyErrorCode;
  readonly status: number;

  constructor(code: PasskeyErrorCode, status: number, message: string) {
    super(message);
    this.name = 'PasskeyServiceError';
    this.code = code;
    this.status = status;
  }
}

export interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  attestation: string;
  sign_count: number;
  transports: string;
  name: string;
  backup_eligible: number;
  backup_state: number;
  last_used_at: number | null;
  created_at: number;
}

export interface PasskeyDTO {
  id: string;
  name: string;
  transports: string[];
  backupEligible: boolean;
  backupState: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface DerivedRP {
  supported: boolean;
  rpId: string;
  origins: string[];
  host: string;
  hostname: string;
  scheme: string;
  bareIp: boolean;
  reason: string;
}

interface StoredChallenge {
  kind: 'register' | 'login';
  userId: string;
  challenge: string;
  rpId: string;
  origins: string[];
  expiresAt: number;
  createdAt: number;
}

export function parseTransports(raw: string | null | undefined): AuthenticatorTransportFuture[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (t): t is AuthenticatorTransportFuture => typeof t === 'string' && t.trim().length > 0,
      );
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

export function toPasskeyDTO(row: PasskeyRow): PasskeyDTO {
  return {
    id: row.id,
    name: row.name,
    transports: parseTransports(row.transports),
    backupEligible: row.backup_eligible === 1,
    backupState: row.backup_state === 1,
    lastUsedAt: unixSecToIso(row.last_used_at),
    createdAt: unixSecToIsoRequired(row.created_at),
  };
}

/**
 * 检测主机名是否为裸 IPv4 / IPv6 字面量（如 127.0.0.1、::1、[::1]、198.51.100.10）。
 * WebAuthn 规范严禁把裸 IP 作为合法 RP ID。
 */
export function isBareIpHostname(rawHost: string | null | undefined): boolean {
  const cleaned = (rawHost ?? '').trim().replace(/^\[|\]$/g, '');
  if (!cleaned) {
    return false;
  }
  // IPv6 字面量必含冒号；合法域名不含冒号
  if (cleaned.includes(':')) {
    return true;
  }
  // 点分十进制 IPv4
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(cleaned)) {
    return cleaned.split('.').every((part) => {
      const n = Number(part);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  // 纯整数或十六进制 IPv4 表示
  if (/^\d+$/.test(cleaned) || /^0x[0-9a-f]+$/i.test(cleaned)) {
    return true;
  }
  return false;
}

function splitHostAndPort(rawHost: string): { hostname: string; port: string } {
  const trimmed = rawHost.trim();
  if (!trimmed) {
    return { hostname: '', port: '' };
  }
  if (trimmed.startsWith('[')) {
    const endIdx = trimmed.indexOf(']');
    if (endIdx > 0) {
      const hostname = trimmed.slice(1, endIdx);
      const rest = trimmed.slice(endIdx + 1);
      const port = rest.startsWith(':') ? rest.slice(1) : '';
      return { hostname, port };
    }
    return { hostname: trimmed.replace(/^\[|\]$/g, ''), port: '' };
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  // 多个冒号且未加方括号视为裸 IPv6（如 ::1）
  if (firstColon !== -1 && firstColon !== lastColon) {
    return { hostname: trimmed, port: '' };
  }
  if (lastColon > 0) {
    return { hostname: trimmed.slice(0, lastColon), port: trimmed.slice(lastColon + 1) };
  }
  return { hostname: trimmed, port: '' };
}

/**
 * 从当前 HTTP 请求推断 WebAuthn RP ID 与允许的 Origins。
 * 严格拦截裸 IP 主机名（包括 127.0.0.1 / ::1 / 公网裸 IP），绝不把裸 IP 作为合法 rpID，
 * 并给出引导使用 localhost 或 HTTPS 域名的明确提示。
 */
export function inspectWebAuthnHost(
  req: Request,
  env?: Pick<Env, 'PUBLIC_ORIGIN' | 'TRUST_PROXY_HEADERS'>,
): DerivedRP {
  let scheme: string;
  let host: string;

  const configuredOrigin = env?.PUBLIC_ORIGIN?.trim();
  if (configuredOrigin) {
    try {
      const parsed = new URL(configuredOrigin);
      scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
      host = parsed.host;
    } catch {
      const url = new URL(req.url);
      scheme = url.protocol.replace(/:$/, '').toLowerCase();
      host = url.host;
    }
  } else {
    const url = new URL(req.url);
    scheme = url.protocol.replace(/:$/, '').toLowerCase();
    host = url.host;
    if (isProxyHeadersTrusted(env)) {
      const xfProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      if (xfProto === 'https' || xfProto === 'http') {
        scheme = xfProto;
      }
      const xfHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
      if (xfHost) {
        host = xfHost;
      }
    }
  }

  const { hostname, port } = splitHostAndPort(host);
  const lowerHost = hostname.toLowerCase();

  if (!lowerHost) {
    return {
      supported: false,
      rpId: '',
      origins: [],
      host,
      hostname: '',
      scheme,
      bareIp: false,
      reason: '无法识别当前访问主机名，请通过 localhost 或 HTTPS 域名访问后再使用 Passkey。',
    };
  }

  if (isBareIpHostname(lowerHost)) {
    const suggestedLocal = port ? `http://localhost:${port}` : 'http://localhost';
    return {
      supported: false,
      rpId: '',
      origins: [],
      host,
      hostname: lowerHost,
      scheme,
      bareIp: true,
      reason: `WebAuthn Passkey 不支持裸 IP 主机名（${lowerHost}），请改用 ${suggestedLocal} 或 HTTPS 域名访问。`,
    };
  }

  const isLocalhost = lowerHost === 'localhost' || lowerHost.endsWith('.localhost');
  if (scheme !== 'https' && !isLocalhost) {
    return {
      supported: false,
      rpId: '',
      origins: [],
      host,
      hostname: lowerHost,
      scheme,
      bareIp: false,
      reason: `当前访问协议为 ${scheme}://${host}，WebAuthn Passkey 需要 HTTPS 域名或 localhost 安全上下文。`,
    };
  }

  const origins: string[] = [];
  const addOrigin = (candidate: string) => {
    const clean = candidate.trim();
    if (clean && !origins.includes(clean)) {
      origins.push(clean);
    }
  };

  addOrigin(`${scheme}://${host}`);

  const reqOrigin = req.headers.get('origin')?.trim();
  if (reqOrigin) {
    try {
      const parsed = new URL(reqOrigin);
      const origScheme = parsed.protocol.replace(/:$/, '').toLowerCase();
      const origHost = parsed.hostname.toLowerCase();
      if (
        !isBareIpHostname(origHost) &&
        (origScheme === 'https' || (origScheme === 'http' && (origHost === 'localhost' || origHost.endsWith('.localhost')))) &&
        origHost === lowerHost
      ) {
        addOrigin(`${origScheme}://${parsed.host}`);
      }
    } catch {
      // ignore invalid origin header
    }
  }

  return {
    supported: true,
    rpId: lowerHost,
    origins,
    host,
    hostname: lowerHost,
    scheme,
    bareIp: false,
    reason: '',
  };
}

export function deriveValidRPOrThrow(
  req: Request,
  env?: Pick<Env, 'PUBLIC_ORIGIN' | 'TRUST_PROXY_HEADERS'>,
): DerivedRP {
  const info = inspectWebAuthnHost(req, env);
  if (!info.supported) {
    throw new PasskeyServiceError(
      info.bareIp ? 'passkey_invalid_origin' : 'passkey_invalid_origin',
      400,
      info.reason,
    );
  }
  return info;
}

/* ---------- D1 Challenge Persistence (Single-Use Anti-Replay) ---------- */

async function saveChallenge(db: D1Database, rec: StoredChallenge): Promise<string> {
  await ensureSchema(db);
  const challengeId = randomBase64Url(24);
  const key = `${CHALLENGE_KEY_PREFIX}${challengeId}`;
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(key, JSON.stringify(rec), rec.createdAt)
    .run();

  // 顺手清理过期超过 10 分钟的陈旧挑战记录（走 PRIMARY KEY 范围索引，零全表 SCAN）
  await db
    .prepare(
      "DELETE FROM settings WHERE key >= 'webauthn.challenge.' AND key < 'webauthn.challenge/' AND updated_at < ?",
    )
    .bind(rec.createdAt - PASSKEY_CHALLENGE_TTL_SEC * 2)
    .run();

  return challengeId;
}

async function consumeChallenge(
  db: D1Database,
  challengeId: string,
  expectedKind: 'register' | 'login',
  expectedUserId?: string,
  nowSec = nowUnixSec(),
): Promise<StoredChallenge> {
  await ensureSchema(db);
  const cleanId = challengeId.trim();
  if (!cleanId) {
    throw new PasskeyServiceError(
      'passkey_challenge_invalid',
      400,
      'Passkey 挑战已过期或已被使用，请重试',
    );
  }

  const key = `${CHALLENGE_KEY_PREFIX}${cleanId}`;
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();

  if (!row) {
    throw new PasskeyServiceError(
      'passkey_challenge_invalid',
      400,
      'Passkey 挑战已过期或已被使用，请重试',
    );
  }

  // 原子单次消费：仅在删除生效 (changes === 1) 时放行，防并发重放
  const delRes = await db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
  if ((delRes.meta.changes ?? 0) !== 1) {
    throw new PasskeyServiceError(
      'passkey_challenge_invalid',
      400,
      'Passkey 挑战已过期或已被使用，请重试',
    );
  }

  let parsed: StoredChallenge;
  try {
    parsed = JSON.parse(row.value) as StoredChallenge;
  } catch {
    throw new PasskeyServiceError(
      'passkey_challenge_invalid',
      400,
      'Passkey 挑战记录损坏，请重试',
    );
  }

  if (
    parsed.kind !== expectedKind ||
    parsed.expiresAt <= nowSec ||
    (expectedUserId && parsed.userId !== expectedUserId)
  ) {
    throw new PasskeyServiceError(
      'passkey_challenge_invalid',
      400,
      'Passkey 挑战已过期或已被使用，请重试',
    );
  }

  return parsed;
}

/* ---------- Registration Flow ---------- */

export async function beginPasskeyRegistration(
  db: D1Database,
  req: Request,
  user: { id: string; username: string },
  existing: PasskeyRow[],
  env?: Pick<Env, 'PUBLIC_ORIGIN' | 'TRUST_PROXY_HEADERS'>,
): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
  const rp = deriveValidRPOrThrow(req, env);
  const options = await generateRegistrationOptions({
    rpName: PASSKEY_RP_NAME,
    rpID: rp.rpId,
    userName: user.username,
    userDisplayName: user.username,
    userID: utf8Encode(user.id),
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: existing.map((cred) => ({
      id: cred.credential_id,
      transports: parseTransports(cred.transports),
    })),
  });

  const now = nowUnixSec();
  const challengeId = await saveChallenge(db, {
    kind: 'register',
    userId: user.id,
    challenge: options.challenge,
    rpId: rp.rpId,
    origins: rp.origins,
    expiresAt: now + PASSKEY_CHALLENGE_TTL_SEC,
    createdAt: now,
  });

  return { challengeId, options };
}

export async function finishPasskeyRegistration(
  db: D1Database,
  params: {
    userId: string;
    challengeId: string;
    name: string;
    credential: RegistrationResponseJSON;
  },
): Promise<PasskeyRow> {
  const challenge = await consumeChallenge(db, params.challengeId, 'register', params.userId);

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: params.credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origins,
      expectedRPID: challenge.rpId,
      requireUserVerification: false,
    });
  } catch (err) {
    throw new PasskeyServiceError(
      'passkey_verify_failed',
      401,
      `Passkey 注册签名校验失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw new PasskeyServiceError('passkey_verify_failed', 401, 'Passkey 注册签名校验失败');
  }

  const info = verification.registrationInfo;
  const now = nowUnixSec();
  const id = newId();
  const displayName = params.name.trim() || 'Passkey';
  const transports = info.credential.transports ?? params.credential.response.transports ?? [];
  const backupEligible = info.credentialDeviceType === 'multiDevice' ? 1 : 0;
  const backupState = info.credentialBackedUp ? 1 : 0;
  const publicKeyB64 = bytesToBase64Url(info.credential.publicKey);

  await db
    .prepare(
      `INSERT INTO passkey_credentials
       (id, user_id, credential_id, public_key, attestation, sign_count, transports, name, backup_eligible, backup_state, last_used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(
      id,
      params.userId,
      info.credential.id,
      publicKeyB64,
      info.fmt ?? 'none',
      info.credential.counter ?? 0,
      JSON.stringify(transports),
      displayName,
      backupEligible,
      backupState,
      now,
    )
    .run();

  const saved = await db
    .prepare('SELECT * FROM passkey_credentials WHERE id = ?')
    .bind(id)
    .first<PasskeyRow>();
  if (!saved) {
    throw new Error('passkey: 保存凭据失败');
  }
  return saved;
}

/* ---------- Login Flow ---------- */

export async function beginPasskeyLogin(
  db: D1Database,
  req: Request,
  activeCreds: PasskeyRow[],
  env?: Pick<Env, 'PUBLIC_ORIGIN' | 'TRUST_PROXY_HEADERS'>,
): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  const rp = deriveValidRPOrThrow(req, env);
  if (activeCreds.length === 0) {
    throw new PasskeyServiceError('passkey_unavailable', 404, '当前尚未注册可用的 Passkey');
  }

  const options = await generateAuthenticationOptions({
    rpID: rp.rpId,
    userVerification: 'required',
    allowCredentials: activeCreds.map((cred) => ({
      id: cred.credential_id,
      transports: parseTransports(cred.transports),
    })),
  });

  const now = nowUnixSec();
  const challengeId = await saveChallenge(db, {
    kind: 'login',
    userId: '',
    challenge: options.challenge,
    rpId: rp.rpId,
    origins: rp.origins,
    expiresAt: now + PASSKEY_CHALLENGE_TTL_SEC,
    createdAt: now,
  });

  return { challengeId, options };
}

export interface VerifiedPasskeyLogin {
  user: {
    id: string;
    username: string;
    role: string;
    disabled: boolean;
    totpEnabled: boolean;
    createdAt: number;
  };
  credential: PasskeyRow;
  userVerified: boolean;
}

export async function finishPasskeyLogin(
  db: D1Database,
  params: {
    challengeId: string;
    credential: AuthenticationResponseJSON;
  },
): Promise<VerifiedPasskeyLogin> {
  const challenge = await consumeChallenge(db, params.challengeId, 'login');

  const credId = params.credential?.id?.trim() ?? '';
  if (!credId) {
    throw new PasskeyServiceError('passkey_verify_failed', 401, 'Passkey 凭据格式无效');
  }

  const stored = await db
    .prepare('SELECT * FROM passkey_credentials WHERE credential_id = ?')
    .bind(credId)
    .first<PasskeyRow>();
  if (!stored) {
    throw new PasskeyServiceError(
      'passkey_unknown_credential',
      401,
      '未找到匹配的 Passkey 凭据或账号已禁用',
    );
  }

  const user = await db
    .prepare('SELECT id, username, role, disabled, totp_enabled, created_at FROM users WHERE id = ?')
    .bind(stored.user_id)
    .first<{
      id: string;
      username: string;
      role: string;
      disabled: number;
      totp_enabled: number;
      created_at: number;
    }>();
  if (!user || user.disabled !== 0) {
    throw new PasskeyServiceError(
      'passkey_unknown_credential',
      401,
      '未找到匹配的 Passkey 凭据或账号已禁用',
    );
  }

  // 若断言带 userHandle，严格解码并核对与凭据所属 userId 一致（畸形编码失败关闭，绝不吞错放行）
  const rawUserHandle = params.credential.response?.userHandle;
  if (rawUserHandle !== undefined && rawUserHandle !== null && rawUserHandle !== '') {
    if (typeof rawUserHandle !== 'string' || !/^[A-Za-z0-9_-]+$/.test(rawUserHandle)) {
      throw new PasskeyServiceError('passkey_verify_failed', 401, 'Passkey 用户句柄格式无效');
    }
    let decodedHandle: string;
    try {
      decodedHandle = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        base64UrlToBytes(rawUserHandle),
      );
    } catch {
      throw new PasskeyServiceError('passkey_verify_failed', 401, 'Passkey 用户句柄格式无效');
    }
    if (decodedHandle && decodedHandle !== stored.user_id) {
      throw new PasskeyServiceError(
        'passkey_unknown_credential',
        401,
        'Passkey 用户句柄不匹配',
      );
    }
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: params.credential,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origins,
      expectedRPID: challenge.rpId,
      requireUserVerification: true,
      credential: {
        id: stored.credential_id,
        publicKey: base64UrlToBytes(stored.public_key),
        counter: stored.sign_count,
        transports: parseTransports(stored.transports),
      },
    });
  } catch (err) {
    throw new PasskeyServiceError(
      'passkey_verify_failed',
      401,
      `Passkey 签名验证失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!verification.verified) {
    throw new PasskeyServiceError('passkey_verify_failed', 401, 'Passkey 签名验证失败');
  }

  const authInfo = verification.authenticationInfo;
  const now = nowUnixSec();
  await db
    .prepare(
      `UPDATE passkey_credentials
       SET sign_count = ?, backup_eligible = ?, backup_state = ?, last_used_at = ?
       WHERE id = ?`,
    )
    .bind(
      authInfo.newCounter,
      authInfo.credentialDeviceType === 'multiDevice' ? 1 : stored.backup_eligible,
      authInfo.credentialBackedUp ? 1 : stored.backup_state,
      now,
      stored.id,
    )
    .run();

  return {
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      disabled: false,
      totpEnabled: user.totp_enabled === 1,
      createdAt: user.created_at,
    },
    credential: {
      ...stored,
      sign_count: authInfo.newCounter,
      last_used_at: now,
    },
    userVerified: Boolean(authInfo.userVerified),
  };
}
