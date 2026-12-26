import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { BackupCryptoError, CryptoBoxError } from '../crypto';
import { OciApiError, OciKeyError, OciSubrequestBudgetError } from '../oci';
import type { Env } from '../types/env';

export interface ErrorPayload {
  code: string;
  message: string;
  error?: string;
  ociCode?: string;
  ociStatus?: number;
  ociMessage?: string;
  step?: string;
  hint?: string;
  advice?: string;
  partialProgress?: unknown;
  details?: unknown;
  [key: string]: unknown;
}

export class ApiHttpError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly ociCode?: string;
  readonly advice?: string;
  readonly details?: unknown;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    opts?: {
      ociCode?: string;
      advice?: string;
      details?: unknown;
      extra?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.ociCode = opts?.ociCode;
    this.advice = opts?.advice;
    this.details = opts?.details;
    this.extra = opts?.extra;
  }
}

export function jsonError(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  extra?: {
    ociCode?: string;
    advice?: string;
    details?: unknown;
    extra?: Record<string, unknown>;
  },
): Response {
  const body: ErrorPayload = { code, message };
  if (extra?.ociCode) body.ociCode = extra.ociCode;
  if (extra?.advice) body.advice = extra.advice;
  if (extra?.details !== undefined) body.details = extra.details;
  if (extra?.extra) {
    for (const [k, v] of Object.entries(extra.extra)) {
      if (v !== undefined) body[k] = v;
    }
  }
  return c.json(body, status);
}

export function renderError(c: Context, err: unknown): Response {
  if (err instanceof ApiHttpError) {
    return jsonError(c, err.status, err.code, err.message, {
      ociCode: err.ociCode,
      advice: err.advice,
      details: err.details,
      extra: err.extra,
    });
  }

  if (err instanceof OciApiError) {
    const status: ContentfulStatusCode =
      err.status === 401
        ? 502
        : err.status === 403 || err.status === 404
          ? 403
          : err.status === 409
            ? 409
            : err.status === 429
              ? 429
              : err.status >= 400 && err.status < 500
                ? 400
                : 502;
    return jsonError(c, status, 'oci_error', err.message, {
      ociCode: err.code || undefined,
      advice: err.advice || undefined,
    });
  }

  if (err instanceof OciSubrequestBudgetError) {
    return jsonError(
      c,
      503,
      'subrequest_budget_exceeded',
      '单次请求已达 Workers 子请求安全预算上限，请缩小查询范围或稍后重试',
    );
  }

  if (err instanceof OciKeyError) {
    return jsonError(c, 422, err.code.toLowerCase(), err.message);
  }

  if (err instanceof BackupCryptoError) {
    const code =
      err.code === 'WEAK_PASSPHRASE' ? 'weak_backup_passphrase' : 'invalid_backup_passphrase';
    return jsonError(c, 422, code, err.message);
  }

  if (err instanceof CryptoBoxError) {
    return jsonError(c, 500, 'crypto_error', err.message);
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('UNIQUE constraint failed')) {
    return jsonError(c, 409, 'conflict', '资源已存在或唯一键冲突');
  }
  const requestId = c.get('requestId') ?? '';
  console.error('[CFOCI internal error]', requestId, err);
  return jsonError(c, 500, 'internal', '服务器内部错误，请稍后重试');
}

export function getLang(c: Context): 'zh-CN' | 'en' {
  const q = c.req.query('lang')?.trim().toLowerCase();
  if (q === 'en' || q?.startsWith('en-')) return 'en';
  if (q === 'zh' || q?.startsWith('zh-')) return 'zh-CN';
  const hdr = (c.req.header('Accept-Language') ?? '').toLowerCase();
  if (hdr.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function msg(c: Context, zh: string, en: string): string {
  return getLang(c) === 'en' ? en : zh;
}

function trustsProxyHeaders(c: Context): boolean {
  const raw = (c.env as Partial<Env> | undefined)?.TRUST_PROXY_HEADERS?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

export function getClientIp(c: Context): string {
  const cfIp = c.req.header('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  if (trustsProxyHeaders(c)) {
    const xff = c.req.header('X-Forwarded-For')?.split(',')[0]?.trim();
    if (xff) return xff;
    const realIp = c.req.header('X-Real-IP')?.trim();
    if (realIp) return realIp;
  }
  return '127.0.0.1';
}

export function isSecureRequest(c: Context): boolean {
  if (trustsProxyHeaders(c)) {
    const proto = c.req.header('X-Forwarded-Proto')?.split(',')[0]?.trim().toLowerCase();
    if (proto === 'https') return true;
    if (proto === 'http') return false;
  }
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export async function parseJsonBody<T = Record<string, unknown>>(
  c: Context,
  optional = false,
): Promise<T> {
  const raw = await c.req.text();
  if (!raw.trim()) {
    if (optional) return {} as T;
    throw new ApiHttpError(400, 'invalid_json', '请求体不能为空');
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ApiHttpError(400, 'invalid_json', '请求体 JSON 格式无效');
  }
}

export const securityHeadersMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  if (isSecureRequest(c)) {
    c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }
};
