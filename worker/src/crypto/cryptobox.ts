import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  randomBytes,
  sha256Bytes,
  toArrayBuffer,
  utf8Encode,
} from './tokens';

const CRYPTOBOX_PREFIX = 'v2';
// 历史 v2 密文依赖此固定派生域。
const HKDF_INFO = utf8Encode('cf-oci:cryptobox:v2');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const MASTER_KEY_BYTES = 32;

export const SETTING_AUTO_MASTER_KEY = 'security.auto_master_key';

export type MasterKeySource = 'env' | 'auto_db';

export interface MasterKeyEnv {
  ENCRYPTION_SECRET?: string;
  CFOCI_MASTER_KEY?: string;
  CF_OCI_MASTER_KEY?: string;
  KEY_SECRET?: string;
}

export class CryptoBoxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CryptoBoxError';
    this.code = code;
  }
}

const decoder = new TextDecoder();

/**
 * 原生 WebCrypto HKDF-SHA256 + AES-256-GCM 行绑定 AAD 加密盒。
 * 密文格式：v2.<b64url(salt)>.<b64url(iv)>.<b64url(ct)>
 */
export class CryptoBox {
  private readonly hkdfKeyPromise: Promise<CryptoKey>;
  readonly masterKeySource: MasterKeySource;

  private constructor(masterKey: Uint8Array, source: MasterKeySource) {
    if (masterKey.byteLength !== MASTER_KEY_BYTES) {
      throw new CryptoBoxError(
        'INVALID_MASTER_KEY',
        `cryptobox: 主密钥长度必须为 ${MASTER_KEY_BYTES} 字节，实际为 ${masterKey.byteLength}`,
      );
    }
    this.masterKeySource = source;
    this.hkdfKeyPromise = crypto.subtle.importKey(
      'raw',
      toArrayBuffer(masterKey),
      'HKDF',
      false,
      ['deriveKey'],
    );
  }

  static fromRawKey(masterKey: Uint8Array, source: MasterKeySource = 'env'): CryptoBox {
    return new CryptoBox(masterKey, source);
  }

  static async fromSecret(secret: string, source: MasterKeySource = 'env'): Promise<CryptoBox> {
    const trimmed = secret.trim();
    if (!trimmed) {
      throw new CryptoBoxError('EMPTY_SECRET', 'cryptobox: 密钥不能为空');
    }
    const rawKey = await normalizeSecretToKeyBytes(trimmed);
    return new CryptoBox(rawKey, source);
  }

  /**
   * 解析主密钥来源：
   * 1. 优先读取 env.ENCRYPTION_SECRET（依次回退 CFOCI_MASTER_KEY / CF_OCI_MASTER_KEY / KEY_SECRET）
   * 2. 若未配置 secret（如 Deploy to Cloudflare 首次一键部署），自动生成 32B 随机主密钥写入 D1 settings
   *    （键 security.auto_master_key）并标记 masterKeySource = 'auto_db'。
   */
  static async resolve(env: MasterKeyEnv, db?: D1Database): Promise<CryptoBox> {
    const envSecret =
      env.ENCRYPTION_SECRET?.trim() ||
      env.CFOCI_MASTER_KEY?.trim() ||
      env.CF_OCI_MASTER_KEY?.trim() ||
      env.KEY_SECRET?.trim() ||
      '';

    if (envSecret) {
      return CryptoBox.fromSecret(envSecret, 'env');
    }

    if (!db) {
      throw new CryptoBoxError(
        'MISSING_MASTER_KEY',
        'cryptobox: 未配置 ENCRYPTION_SECRET 且未提供 D1 数据库实例',
      );
    }

    const existing = await db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind(SETTING_AUTO_MASTER_KEY)
      .first<{ value: string }>();

    if (existing?.value?.trim()) {
      return CryptoBox.fromSecret(existing.value, 'auto_db');
    }

    const generatedHex = bytesToHex(randomBytes(MASTER_KEY_BYTES));
    const now = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
      )
      .bind(SETTING_AUTO_MASTER_KEY, generatedHex, now)
      .run();

    // 并发冷启动时再次回读，确保所有 Isolate 使用同一把持久化主密钥。
    const persisted = await db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .bind(SETTING_AUTO_MASTER_KEY)
      .first<{ value: string }>();

    const finalHex = persisted?.value?.trim() || generatedHex;
    return CryptoBox.fromSecret(finalHex, 'auto_db');
  }

  private async deriveAesKey(salt: Uint8Array): Promise<CryptoKey> {
    const hkdfKey = await this.hkdfKeyPromise;
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: HKDF_INFO,
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async encrypt(plaintext: string | Uint8Array, aad: string): Promise<string> {
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const aesKey = await this.deriveAesKey(salt);
    const data = typeof plaintext === 'string' ? utf8Encode(plaintext) : toArrayBuffer(plaintext);
    const encrypted = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: utf8Encode(aad),
      },
      aesKey,
      data,
    );
    return `${CRYPTOBOX_PREFIX}.${bytesToBase64Url(salt)}.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
  }

  async decryptBytes(token: string, aad: string): Promise<Uint8Array<ArrayBuffer>> {
    const parts = token.trim().split('.');
    if (parts.length !== 4 || parts[0] !== CRYPTOBOX_PREFIX) {
      throw new CryptoBoxError('INVALID_FORMAT', 'cryptobox: 密文格式无效');
    }

    let salt: Uint8Array<ArrayBuffer>;
    let iv: Uint8Array<ArrayBuffer>;
    let ct: Uint8Array<ArrayBuffer>;
    try {
      salt = base64UrlToBytes(parts[1]!);
      iv = base64UrlToBytes(parts[2]!);
      ct = base64UrlToBytes(parts[3]!);
    } catch {
      throw new CryptoBoxError('INVALID_ENCODING', 'cryptobox: 密文 Base64URL 解码失败');
    }

    if (salt.byteLength !== SALT_BYTES || iv.byteLength !== IV_BYTES || ct.byteLength < 16) {
      throw new CryptoBoxError('INVALID_LENGTH', 'cryptobox: 密文段长度不合法');
    }

    const aesKey = await this.deriveAesKey(salt);
    try {
      const plainBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: utf8Encode(aad),
        },
        aesKey,
        ct,
      );
      return new Uint8Array(plainBuf);
    } catch {
      throw new CryptoBoxError(
        'DECRYPT_FAILED',
        'cryptobox: 解密认证失败，主密钥已更换、AAD 不匹配或密文已被篡改',
      );
    }
  }

  async decrypt(token: string, aad: string): Promise<string> {
    const bytes = await this.decryptBytes(token, aad);
    return decoder.decode(bytes);
  }
}

async function normalizeSecretToKeyBytes(secret: string): Promise<Uint8Array<ArrayBuffer>> {
  if (/^[0-9a-fA-F]{64}$/.test(secret)) {
    return hexToBytes(secret);
  }
  return sha256Bytes(secret);
}
