import type { Context } from 'hono';
import { newId } from '../crypto/tokens';
import {
  createSessionRecord, csrfGuard, renderError, requireAdmin, requireAuth,
  requireTier2AdminPassword, type OpsAppEnv,
} from '../middleware';

export {
  SESSION_COOKIE as SESSION_COOKIE_NAME, CSRF_HEADER as CSRF_HEADER_NAME,
  CSRF_VALUE as CSRF_HEADER_VALUE, setSessionCookie, extractInlineAdminPassword,
} from '../middleware';

export type EcoHonoEnv = OpsAppEnv;
export const requireAdminSession = [csrfGuard, requireAuth, requireAdmin] as const;

export function extractClientIp(req: Request): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) {
    return cfIp;
  }
  const xff = req.headers.get('x-forwarded-for')?.trim();
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) {
      return first;
    }
  }
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) {
    return realIp;
  }
  return '127.0.0.1';
}

export function isSecureRequest(req: Request): boolean {
  const xfProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (xfProto === 'https') {
    return true;
  }
  if (xfProto === 'http') {
    return false;
  }
  try {
    return new URL(req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function deriveCanonicalOrigin(req: Request): string {
  const url = new URL(req.url);
  let proto = url.protocol.replace(/:$/, '').toLowerCase();
  let host = req.headers.get('host')?.trim() || url.host;

  const xfProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (xfProto === 'https' || xfProto === 'http') {
    proto = xfProto;
  }
  const xfHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  if (xfHost) {
    host = xfHost;
  }
  if (!host) {
    host = 'localhost';
  }
  return `${proto}://${host}`;
}

export async function createSession(
  db: D1Database,
  params: { userId: string; totpVerified: boolean; ip?: string; userAgent?: string },
) {
  const { token, tokenHash, expiresAt } = await createSessionRecord(db, params.userId, {
    totpVerified: params.totpVerified, ip: params.ip ?? '', userAgent: params.userAgent ?? '',
  });
  return { rawToken: token, tokenHash, expiresAt };
}

export async function verifyTier2AdminPassword(c: Context<EcoHonoEnv>, inlinePassword?: string) {
  try {
    await requireTier2AdminPassword(c, inlinePassword);
    return { ok: true } as const;
  } catch (error) {
    return { ok: false, response: renderError(c, error) } as const;
  }
}

export function ensureRequestId(c: Context<EcoHonoEnv>): string {
  const existing = c.get('requestId');
  if (existing) {
    return existing;
  }
  const incoming = c.req.header('x-request-id')?.trim() ?? '';
  const sanitized = /^[A-Za-z0-9._-]{1,64}$/.test(incoming) ? incoming : newId();
  c.set('requestId', sanitized);
  c.header('X-Request-Id', sanitized);
  return sanitized;
}
