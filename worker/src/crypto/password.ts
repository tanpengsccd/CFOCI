import {
  base64ToBytes,
  bytesToBase64,
  randomBytes,
  timingSafeEqual,
  toArrayBuffer,
  utf8Encode,
} from './tokens';

export const PBKDF2_ALGORITHM = 'pbkdf2_sha256';
export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const DERIVED_BITS = 256;

async function derivePbkdf2Bits(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    utf8Encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      iterations,
    },
    keyMaterial,
    DERIVED_BITS,
  );
  return new Uint8Array(bits);
}

/**
 * 原生 WebCrypto PBKDF2-SHA256 密码哈希（100,000 次迭代，16B 随机盐）。
 * 格式：pbkdf2_sha256$100000$<b64salt>$<b64hash>
 */
export async function hashPassword(password: string): Promise<string> {
  if (!password) {
    throw new Error('password: 密码不能为空');
  }
  const salt = randomBytes(SALT_BYTES);
  const hash = await derivePbkdf2Bits(password, salt, PBKDF2_ITERATIONS);
  return `${PBKDF2_ALGORITHM}$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

/**
 * 常量时间密码校验。支持自定义迭代次数解析，限制在安全区间 [10_000, 600_000] 防止 DoS。
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) {
    return false;
  }
  const parts = storedHash.trim().split('$');
  if (parts.length !== 4 || parts[0] !== PBKDF2_ALGORITHM) {
    return false;
  }

  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 600_000) {
    return false;
  }

  let salt: Uint8Array<ArrayBuffer>;
  let expected: Uint8Array<ArrayBuffer>;
  try {
    salt = base64ToBytes(parts[2]!);
    expected = base64ToBytes(parts[3]!);
  } catch {
    return false;
  }

  if (salt.byteLength < 8 || expected.byteLength !== DERIVED_BITS / 8) {
    return false;
  }

  const actual = await derivePbkdf2Bits(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}
