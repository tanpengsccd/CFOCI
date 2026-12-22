import {
  base64ToBytes,
  bytesToBase64,
  randomBytes,
  sha256Hex,
  timingSafeEqualStrings,
  toArrayBuffer,
  utf8Encode,
} from './tokens';

const LEGACY_FORMAT = 'cf-oci-backup-v2';
export const BACKUP_FORMAT_V2 = 'cfoci-backup-v2';
export const BACKUP_KDF_PBKDF2 = 'pbkdf2-sha256';
export const BACKUP_PBKDF2_ITERATIONS = 100_000;
export const MIN_BACKUP_PASSPHRASE_LENGTH = 12;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const decoder = new TextDecoder();

export class BackupCryptoError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackupCryptoError';
    this.code = code;
  }
}

export interface EncryptedBackupEnvelope {
  version: 2;
  format: typeof BACKUP_FORMAT_V2 | typeof LEGACY_FORMAT;
  kdf: typeof BACKUP_KDF_PBKDF2;
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  checksum: string;
  exportedAt: string;
  meta?: Record<string, unknown>;
}

async function deriveBackupAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    utf8Encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      iterations,
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function computeEnvelopeChecksum(
  format: string,
  salt: string,
  iv: string,
  ciphertext: string,
): Promise<string> {
  return sha256Hex(`${format}|${salt}|${iv}|${ciphertext}`);
}

export async function encryptBackupPayload<T>(
  payload: T,
  passphrase: string,
  meta?: Record<string, unknown>,
): Promise<EncryptedBackupEnvelope> {
  if ([...passphrase].length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupCryptoError(
      'WEAK_PASSPHRASE',
      `备份口令长度不能少于 ${MIN_BACKUP_PASSPHRASE_LENGTH} 个字符`,
    );
  }

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveBackupAesKey(passphrase, salt, BACKUP_PBKDF2_ITERATIONS);
  const plainBytes = utf8Encode(JSON.stringify(payload));
  const encryptedBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: utf8Encode(BACKUP_FORMAT_V2),
    },
    key,
    plainBytes,
  );

  const saltB64 = bytesToBase64(salt);
  const ivB64 = bytesToBase64(iv);
  const ctB64 = bytesToBase64(new Uint8Array(encryptedBuf));
  const checksum = await computeEnvelopeChecksum(BACKUP_FORMAT_V2, saltB64, ivB64, ctB64);

  return {
    version: 2,
    format: BACKUP_FORMAT_V2,
    kdf: BACKUP_KDF_PBKDF2,
    iterations: BACKUP_PBKDF2_ITERATIONS,
    salt: saltB64,
    iv: ivB64,
    ciphertext: ctB64,
    checksum,
    exportedAt: new Date().toISOString(),
    ...(meta ? { meta } : {}),
  };
}

export async function decryptBackupPayload<T = unknown>(
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
): Promise<T> {
  if (!envelope || !passphrase) {
    throw new BackupCryptoError('INVALID_BACKUP', '备份解密口令错误或文件已损坏');
  }
  if (
    envelope.version !== 2 ||
    (envelope.format !== BACKUP_FORMAT_V2 && envelope.format !== LEGACY_FORMAT) ||
    envelope.kdf !== BACKUP_KDF_PBKDF2
  ) {
    throw new BackupCryptoError('UNSUPPORTED_FORMAT', '不支持的备份文件格式或版本');
  }
  if (
    !Number.isInteger(envelope.iterations) ||
    envelope.iterations < 10_000 ||
    envelope.iterations > 600_000
  ) {
    throw new BackupCryptoError('INVALID_ITERATIONS', '备份 KDF 参数无效');
  }

  const expectedChecksum = await computeEnvelopeChecksum(
    envelope.format,
    envelope.salt,
    envelope.iv,
    envelope.ciphertext,
  );
  if (
    typeof envelope.checksum !== 'string' ||
    !timingSafeEqualStrings(envelope.checksum.toLowerCase(), expectedChecksum.toLowerCase())
  ) {
    throw new BackupCryptoError('CHECKSUM_MISMATCH', '备份文件校验和异常，文件可能已被篡改');
  }

  let salt: Uint8Array<ArrayBuffer>;
  let iv: Uint8Array<ArrayBuffer>;
  let ct: Uint8Array<ArrayBuffer>;
  try {
    salt = base64ToBytes(envelope.salt);
    iv = base64ToBytes(envelope.iv);
    ct = base64ToBytes(envelope.ciphertext);
  } catch {
    throw new BackupCryptoError('INVALID_ENCODING', '备份文件编码损坏');
  }

  if (salt.byteLength !== SALT_BYTES || iv.byteLength !== IV_BYTES || ct.byteLength < 16) {
    throw new BackupCryptoError('INVALID_LENGTH', '备份密文参数长度无效');
  }

  const key = await deriveBackupAesKey(passphrase, salt, envelope.iterations);
  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: utf8Encode(envelope.format),
      },
      key,
      ct,
    );
  } catch {
    throw new BackupCryptoError('DECRYPT_FAILED', '备份解密口令错误或文件已损坏');
  }

  try {
    return JSON.parse(decoder.decode(new Uint8Array(plainBuf))) as T;
  } catch {
    throw new BackupCryptoError('INVALID_JSON', '备份内容 JSON 解析失败');
  }
}
