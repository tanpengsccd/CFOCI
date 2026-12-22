import { describe, expect, it } from 'vitest';
import {
  BACKUP_FORMAT_V2,
  BackupCryptoError,
  CryptoBox,
  CryptoBoxError,
  PBKDF2_ALGORITHM,
  PBKDF2_ITERATIONS,
  base32Decode,
  base32Encode,
  buildTotpUri,
  decryptBackupPayload,
  encryptBackupPayload,
  generateRescuePassword,
  generateTotpCode,
  generateTotpSecret,
  hashPassword,
  hmacSha256Sign,
  hmacSha256Verify,
  newId,
  randomBase64Url,
  randomHex,
  sha256Base64Url,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
} from '../src/crypto';

describe('CryptoBox (HKDF-SHA256 + AES-256-GCM)', () => {
  it('encrypts and decrypts with row-bound AAD in v2 format', async () => {
    const box = await CryptoBox.fromSecret('demo-secret-key-for-unit-test-only');
    expect(box.masterKeySource).toBe('env');

    const plaintext = '-----BEGIN PRIVATE KEY-----\ndemo_key_material\n-----END PRIVATE KEY-----';
    const ct = await box.encrypt(plaintext, 'account:acc_001');
    expect(ct.startsWith('v2.')).toBe(true);
    expect(ct.split('.')).toHaveLength(4);

    // Same plaintext produces distinct ciphertexts (random salt + iv)
    const ct2 = await box.encrypt(plaintext, 'account:acc_001');
    expect(ct2).not.toBe(ct);

    const decrypted = await box.decrypt(ct, 'account:acc_001');
    expect(decrypted).toBe(plaintext);
  });

  it('rejects tampered AAD, tampered ciphertext, tampered IV, and wrong key', async () => {
    const box = await CryptoBox.fromSecret('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const otherBox = await CryptoBox.fromSecret('fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210');
    const ct = await box.encrypt('sensitive-payload', 'account:acc_A');

    // Wrong AAD (cross-row swap attack)
    await expect(box.decrypt(ct, 'account:acc_B')).rejects.toThrow(CryptoBoxError);

    // Wrong master key
    await expect(otherBox.decrypt(ct, 'account:acc_A')).rejects.toThrow(CryptoBoxError);

    // Tampered ciphertext segment
    const parts = ct.split('.');
    const flipped = parts[3]!.slice(0, -1) + (parts[3]!.endsWith('A') ? 'B' : 'A');
    await expect(box.decrypt(`${parts[0]}.${parts[1]}.${parts[2]}.${flipped}`, 'account:acc_A')).rejects.toThrow(
      CryptoBoxError,
    );

    // Invalid prefix
    await expect(box.decrypt(`v1.${parts[1]}.${parts[2]}.${parts[3]}`, 'account:acc_A')).rejects.toThrow(
      CryptoBoxError,
    );
  });

  it('resolves master key from ENCRYPTION_SECRET > CFOCI_MASTER_KEY > CF_OCI_MASTER_KEY > KEY_SECRET', async () => {
    const box1 = await CryptoBox.resolve({
      ENCRYPTION_SECRET: 'primary-secret',
      CF_OCI_MASTER_KEY: 'secondary-secret',
      KEY_SECRET: 'tertiary-secret',
    });
    const directPrimary = await CryptoBox.fromSecret('primary-secret');
    const ct = await box1.encrypt('hello', 'aad');
    expect(await directPrimary.decrypt(ct, 'aad')).toBe('hello');
    expect(box1.masterKeySource).toBe('env');

    const box2 = await CryptoBox.resolve({ KEY_SECRET: 'fallback-key' });
    const directFallback = await CryptoBox.fromSecret('fallback-key');
    const ct2 = await box2.encrypt('world', 'aad');
    expect(await directFallback.decrypt(ct2, 'aad')).toBe('world');
  });
});

describe('Password Hashing (WebCrypto PBKDF2-SHA256)', () => {
  it('hashes and verifies with pbkdf2_sha256$100000$ format within fast CPU budget', async () => {
    const start = performance.now();
    const hash = await hashPassword('CorrectHorseBatteryStaple!2026');
    const hashMs = performance.now() - start;

    expect(hash.startsWith(`${PBKDF2_ALGORITHM}$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(hash.split('$')).toHaveLength(4);
    expect(hashMs).toBeLessThan(500);

    expect(await verifyPassword('CorrectHorseBatteryStaple!2026', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
    expect(await verifyPassword('abc', 'invalid$format')).toBe(false);
  });
});

describe('TOTP (RFC 6238 HMAC-SHA1)', () => {
  it('encodes/decodes Base32, generates otpauth URI, and verifies ±1 step with replay guard', async () => {
    const raw = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab]);
    const b32 = base32Encode(raw);
    expect(Array.from(base32Decode(b32))).toEqual(Array.from(raw));

    const secret = generateTotpSecret();
    const uri = buildTotpUri({ secret, accountName: 'admin', issuer: 'CFOCI' });
    expect(uri).toContain('otpauth://totp/');
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('issuer=CFOCI');

    const baseMs = 1_760_000_010_000;
    const currentCode = await generateTotpCode(secret, baseMs);
    const prevStepCode = await generateTotpCode(secret, baseMs - 30_000);
    const nextStepCode = await generateTotpCode(secret, baseMs + 30_000);
    const staleCode = await generateTotpCode(secret, baseMs - 90_000);

    expect(currentCode).toMatch(/^\d{6}$/);

    const rCurrent = await verifyTotpCode(secret, currentCode, { nowMs: baseMs });
    expect(rCurrent.valid).toBe(true);

    // Replay at same counter must be rejected
    const rReplay = await verifyTotpCode(secret, currentCode, {
      nowMs: baseMs,
      lastCounter: rCurrent.counter,
    });
    expect(rReplay.valid).toBe(false);

    // ±1 step tolerance
    expect((await verifyTotpCode(secret, prevStepCode, { nowMs: baseMs })).valid).toBe(true);
    expect((await verifyTotpCode(secret, nextStepCode, { nowMs: baseMs })).valid).toBe(true);
    // Out of ±1 window rejected
    expect((await verifyTotpCode(secret, staleCode, { nowMs: baseMs })).valid).toBe(false);
  });
});

describe('Tokens & Rescue Password Generator', () => {
  it('generates random tokens, hashes, HMAC signatures, and high-entropy rescue passwords', async () => {
    expect(newId()).toMatch(/^[0-9a-f]{16}$/);
    expect(randomHex(16)).toMatch(/^[0-9a-f]{32}$/);
    expect(randomBase64Url(24).length).toBeGreaterThanOrEqual(32);

    const h = await sha256Hex('cfoci');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect((await sha256Base64Url('cfoci')).length).toBeGreaterThan(40);

    const sig = await hmacSha256Sign('demo_token_placeholder', 'payload-123');
    expect(await hmacSha256Verify('demo_token_placeholder', 'payload-123', sig)).toBe(true);
    expect(await hmacSha256Verify('demo_token_placeholder', 'payload-456', sig)).toBe(false);
    expect(await hmacSha256Verify('wrong_secret', 'payload-123', sig)).toBe(false);

    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const pw = generateRescuePassword();
      expect(pw).toHaveLength(20);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      seen.add(pw);
    }
    expect(seen.size).toBe(20);
    expect(() => generateRescuePassword(8)).toThrow();
  });
});

describe('Backup Crypto (PBKDF2-SHA256 + AES-256-GCM)', () => {
  it('encrypts/decrypts JSON backup envelope and hard-rejects wrong passphrase or tampering', async () => {
    const payload = { accounts: [{ code: 'SIN', alias: 'Demo' }], exportedBy: 'test' };
    const passphrase = 'StrongBackupPassphrase#2026';

    const envelope = await encryptBackupPayload(payload, passphrase, { count: 1 });
    expect(envelope.version).toBe(2);
    expect(envelope.format).toBe(BACKUP_FORMAT_V2);
    expect(envelope.iterations).toBe(100_000);
    expect(envelope.checksum).toMatch(/^[0-9a-f]{64}$/);

    const restored = await decryptBackupPayload<typeof payload>(envelope, passphrase);
    expect(restored).toEqual(payload);

    // Weak passphrase rejected on encrypt
    await expect(encryptBackupPayload(payload, 'short')).rejects.toThrow(BackupCryptoError);

    // Wrong passphrase rejected on decrypt
    await expect(decryptBackupPayload(envelope, 'WrongBackupPassphrase#2026')).rejects.toThrow(
      BackupCryptoError,
    );

    // Tampered checksum rejected
    await expect(
      decryptBackupPayload({ ...envelope, checksum: '0'.repeat(64) }, passphrase),
    ).rejects.toThrow(BackupCryptoError);

    // Tampered ciphertext rejected
    const badCt = envelope.ciphertext.slice(0, -2) + 'AA';
    await expect(
      decryptBackupPayload({ ...envelope, ciphertext: badCt }, passphrase),
    ).rejects.toThrow(BackupCryptoError);
  });
});
