import { randomBytes, timingSafeEqualStrings, toArrayBuffer } from './tokens';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_DEFAULT_WINDOW = 1;
const TOTP_SECRET_BYTES = 20;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

export function base32Decode(input: string): Uint8Array<ArrayBuffer> {
  const clean = input.toUpperCase().replace(/[\s\-=]+/g, '');
  if (clean.length === 0) {
    throw new Error('totp: Base32 密钥为空');
  }
  const out = new Uint8Array(new ArrayBuffer(Math.floor((clean.length * 5) / 8)));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < clean.length; i++) {
    const charVal = BASE32_ALPHABET.indexOf(clean[i]!);
    if (charVal === -1) {
      throw new Error(`totp: 非法 Base32 字符 '${clean[i]}'`);
    }
    value = (value << 5) | charVal;
    bits += 5;
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  if (index === 0) {
    throw new Error('totp: Base32 解码结果为空');
  }
  return out.subarray(0, index) as Uint8Array<ArrayBuffer>;
}

export function generateTotpSecret(byteLength = TOTP_SECRET_BYTES): string {
  return base32Encode(randomBytes(byteLength));
}

export function buildTotpUri(params: {
  secret: string;
  accountName: string;
  issuer: string;
}): string {
  const label = `${params.issuer}:${params.accountName}`;
  const query = new URLSearchParams({
    secret: params.secret,
    issuer: params.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${query.toString()}`;
}

async function hotpCodeAtCounter(keyBytes: Uint8Array, counter: number): Promise<string> {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  const hi = Math.floor(counter / 0x100000000);
  const lo = counter >>> 0;
  view.setUint32(0, hi, false);
  view.setUint32(4, lo, false);

  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const mod = 10 ** TOTP_DIGITS;
  return String(binary % mod).padStart(TOTP_DIGITS, '0');
}

export async function generateTotpCode(secret: string, timestampMs = Date.now()): Promise<string> {
  const keyBytes = base32Decode(secret);
  const counter = Math.floor(timestampMs / 1000 / TOTP_PERIOD_SECONDS);
  return hotpCodeAtCounter(keyBytes, counter);
}

export interface VerifyTotpOptions {
  nowMs?: number;
  window?: number;
  lastCounter?: number;
}

export interface VerifyTotpResult {
  valid: boolean;
  counter: number;
}

/**
 * RFC 6238 TOTP 校验（默认 ±1 时间步容错，可选防重放 lastCounter 检查）。
 */
export async function verifyTotpCode(
  secret: string,
  code: string,
  options: VerifyTotpOptions = {},
): Promise<VerifyTotpResult> {
  const cleanCode = code.trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, counter: 0 };
  }

  let keyBytes: Uint8Array<ArrayBuffer>;
  try {
    keyBytes = base32Decode(secret);
  } catch {
    return { valid: false, counter: 0 };
  }

  const nowMs = options.nowMs ?? Date.now();
  const window = options.window ?? TOTP_DEFAULT_WINDOW;
  const baseCounter = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);

  for (let offset = -window; offset <= window; offset++) {
    const candidateCounter = baseCounter + offset;
    if (candidateCounter < 0) {
      continue;
    }
    const candidate = await hotpCodeAtCounter(keyBytes, candidateCounter);
    if (timingSafeEqualStrings(candidate, cleanCode)) {
      if (options.lastCounter !== undefined && candidateCounter <= options.lastCounter) {
        return { valid: false, counter: candidateCounter };
      }
      return { valid: true, counter: candidateCounter };
    }
  }
  return { valid: false, counter: 0 };
}
