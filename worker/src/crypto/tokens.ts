const encoder = new TextEncoder();

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function utf8Encode(input: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(input);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`randomBytes: invalid length ${length}`);
  }
  const buf = new Uint8Array(new ArrayBuffer(length));
  if (length > 0) {
    crypto.getRandomValues(buf);
  }
  return buf;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('hexToBytes: invalid hex string');
  }
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(encoder.encode(text));
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const trimmed = b64url.trim();
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(trimmed)) {
    throw new Error('base64UrlToBytes: invalid base64url string');
  }
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  if (pad === 1) {
    throw new Error('base64UrlToBytes: invalid base64url length');
  }
  const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad);
  return base64ToBytes(padded);
}

export function randomHex(byteLength = 16): string {
  return bytesToHex(randomBytes(byteLength));
}

export function randomBase64Url(byteLength = 32): string {
  return bytesToBase64Url(randomBytes(byteLength));
}

/** 16-char hex ID (64 bits of entropy), aligned with Go store.newID() */
export function newId(): string {
  return randomHex(8);
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  return timingSafeEqual(utf8Encode(a), utf8Encode(b));
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const data = typeof input === 'string' ? utf8Encode(input) : toArrayBuffer(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  return bytesToBase64Url(await sha256Bytes(input));
}

export async function sha256Base64(input: string | Uint8Array): Promise<string> {
  return bytesToBase64(await sha256Bytes(input));
}

export async function hmacSha256Sign(
  secret: string | Uint8Array,
  message: string | Uint8Array,
): Promise<string> {
  const keyBytes = typeof secret === 'string' ? utf8Encode(secret) : toArrayBuffer(secret);
  const msgBytes = typeof message === 'string' ? utf8Encode(message) : toArrayBuffer(message);
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, msgBytes);
  return bytesToBase64Url(new Uint8Array(sig));
}

export async function hmacSha256Verify(
  secret: string | Uint8Array,
  message: string | Uint8Array,
  signatureBase64Url: string,
): Promise<boolean> {
  try {
    const expected = base64UrlToBytes(await hmacSha256Sign(secret, message));
    const actual = base64UrlToBytes(signatureBase64Url);
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const RESCUE_ALPHABET = UPPER + LOWER + DIGITS;

function randomIndex(maxExclusive: number): number {
  const limit = 256 - (256 % maxExclusive);
  const buf = new Uint8Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const val = buf[0]!;
    if (val < limit) {
      return val % maxExclusive;
    }
  }
}

/**
 * 生成高熵随机救砖密码（默认 20 位，保证含大写字母、小写字母与数字，零硬编码密码）。
 */
export function generateRescuePassword(length = 20): string {
  if (!Number.isInteger(length) || length < 12 || length > 128) {
    throw new RangeError('救砖密码长度必须在 12 到 128 之间');
  }
  const chars: string[] = [
    UPPER[randomIndex(UPPER.length)]!,
    LOWER[randomIndex(LOWER.length)]!,
    DIGITS[randomIndex(DIGITS.length)]!,
  ];
  while (chars.length < length) {
    chars.push(RESCUE_ALPHABET[randomIndex(RESCUE_ALPHABET.length)]!);
  }
  // Fisher-Yates shuffle using CSPRNG
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    const tmp = chars[i]!;
    chars[i] = chars[j]!;
    chars[j] = tmp;
  }
  return chars.join('');
}
