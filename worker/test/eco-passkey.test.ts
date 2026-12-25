import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { Miniflare } from 'miniflare';
import { hashPassword } from '../src/crypto/password';
import { bytesToBase64Url, newId, sha256Bytes, utf8Encode } from '../src/crypto/tokens';
import { ensureSchema, nowUnixSec } from '../src/db';
import { registerEcoRoutes, type EcoHonoEnv } from '../src/eco/registerEcoRoutes';
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  SESSION_COOKIE_NAME,
  createSession,
} from '../src/eco/sessionAuth';
import { inspectWebAuthnHost } from '../src/passkey/service';
import type { Env } from '../src/types/env';

/* ---------- Minimal CBOR + WebCrypto ECDSA P-256 Virtual Authenticator ---------- */

function cborEncodeUint(major: number, val: number): Uint8Array {
  const prefix = major << 5;
  if (val < 24) return Uint8Array.from([prefix | val]);
  if (val < 0x100) return Uint8Array.from([prefix | 24, val]);
  if (val < 0x10000) return Uint8Array.from([prefix | 25, (val >> 8) & 0xff, val & 0xff]);
  return Uint8Array.from([
    prefix | 26,
    (val >>> 24) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ]);
}

function cborEncodeInt(val: number): Uint8Array {
  if (val >= 0) return cborEncodeUint(0, val);
  return cborEncodeUint(1, -1 - val);
}

function cborEncodeBytes(bytes: Uint8Array): Uint8Array {
  const head = cborEncodeUint(2, bytes.length);
  const out = new Uint8Array(head.length + bytes.length);
  out.set(head, 0);
  out.set(bytes, head.length);
  return out;
}

function cborEncodeText(str: string): Uint8Array {
  const bytes = utf8Encode(str);
  const head = cborEncodeUint(3, bytes.length);
  const out = new Uint8Array(head.length + bytes.length);
  out.set(head, 0);
  out.set(bytes, head.length);
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function cborEncodeMap(entries: Array<[Uint8Array, Uint8Array]>): Uint8Array {
  return concatBytes(
    cborEncodeUint(5, entries.length),
    ...entries.flatMap(([k, v]) => [k, v]),
  );
}

function p1363ToDer(sig: Uint8Array): Uint8Array {
  const half = sig.length / 2;
  const encodeInt = (raw: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < raw.length - 1 && raw[start] === 0) start++;
    let slice = raw.subarray(start);
    if ((slice[0]! & 0x80) !== 0) {
      const padded = new Uint8Array(slice.length + 1);
      padded[0] = 0;
      padded.set(slice, 1);
      slice = padded;
    }
    return concatBytes(Uint8Array.from([0x02, slice.length]), slice);
  };
  const r = encodeInt(sig.subarray(0, half));
  const s = encodeInt(sig.subarray(half));
  const body = concatBytes(r, s);
  return concatBytes(Uint8Array.from([0x30, body.length]), body);
}

function base64UrlDecode(b64u: string): Uint8Array {
  const pad = b64u.length % 4 === 0 ? '' : '='.repeat(4 - (b64u.length % 4));
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function createVirtualAuthenticator(rpId: string, origin: string) {
  const keyPair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
  const x = base64UrlDecode(jwk.x!);
  const y = base64UrlDecode(jwk.y!);

  // COSE EC2 P-256 ES256 public key map
  const coseKey = cborEncodeMap([
    [cborEncodeInt(1), cborEncodeInt(2)], // kty: EC2
    [cborEncodeInt(3), cborEncodeInt(-7)], // alg: ES256
    [cborEncodeInt(-1), cborEncodeInt(1)], // crv: P-256
    [cborEncodeInt(-2), cborEncodeBytes(x)],
    [cborEncodeInt(-3), cborEncodeBytes(y)],
  ]);

  const credIdBytes = crypto.getRandomValues(new Uint8Array(32));
  const credIdB64 = bytesToBase64Url(credIdBytes);
  const rpIdHash = await sha256Bytes(rpId);
  let signCount = 0;

  return {
    credIdB64,
    async buildRegistrationResponse(challenge: string) {
      const clientData = JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin: false,
      });
      const clientDataBytes = utf8Encode(clientData);
      const aaguid = new Uint8Array(16);
      const lenBytes = Uint8Array.from([(credIdBytes.length >> 8) & 0xff, credIdBytes.length & 0xff]);
      const flags = 0x45; // UP (0x01) | UV (0x04) | AT (0x40)
      const counterBuf = new Uint8Array(4);
      const authData = concatBytes(
        rpIdHash,
        Uint8Array.from([flags]),
        counterBuf,
        aaguid,
        lenBytes,
        credIdBytes,
        coseKey,
      );
      const attestationObject = cborEncodeMap([
        [cborEncodeText('fmt'), cborEncodeText('none')],
        [cborEncodeText('attStmt'), cborEncodeMap([])],
        [cborEncodeText('authData'), cborEncodeBytes(authData)],
      ]);

      return {
        id: credIdB64,
        rawId: credIdB64,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: bytesToBase64Url(clientDataBytes),
          attestationObject: bytesToBase64Url(attestationObject),
          transports: ['internal'],
        },
      };
    },

    async buildAuthenticationResponse(
      challenge: string,
      userId?: string,
      opts?: { userVerified?: boolean; rawUserHandle?: string },
    ) {
      signCount += 1;
      const clientData = JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      });
      const clientDataBytes = utf8Encode(clientData);
      const clientDataHash = await sha256Bytes(clientDataBytes);
      const uvFlag = opts?.userVerified === false ? 0x00 : 0x04;
      const flags = 0x01 | uvFlag; // UP (0x01) | optional UV (0x04)
      const counterBuf = new Uint8Array(4);
      new DataView(counterBuf.buffer).setUint32(0, signCount, false);
      const authData = concatBytes(rpIdHash, Uint8Array.from([flags]), counterBuf);
      const toSign = concatBytes(authData, clientDataHash);
      const rawSig = new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          keyPair.privateKey,
          toSign,
        ),
      );
      const derSig = p1363ToDer(rawSig);

      return {
        id: credIdB64,
        rawId: credIdB64,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: bytesToBase64Url(clientDataBytes),
          authenticatorData: bytesToBase64Url(authData),
          signature: bytesToBase64Url(derSig),
          ...(opts?.rawUserHandle !== undefined
            ? { userHandle: opts.rawUserHandle }
            : userId
              ? { userHandle: bytesToBase64Url(utf8Encode(userId)) }
              : {}),
        },
      };
    },
  };
}

describe('W2-Eco: WebAuthn Passkey (@simplewebauthn/server) + Bare IP Block + Tier 2', () => {
  let mf: Miniflare;
  let db: D1Database;
  let app: Hono<EcoHonoEnv>;
  let env: Env;
  let adminUserId: string;
  let sessionCookie: string;
  const adminPassword = 'StrongAdminPassword!2026';

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
    await ensureSchema(db);

    env = {
      DB: db,
      EVENT_HUB: {} as DurableObjectNamespace,
      ENCRYPTION_SECRET: 'test-master-secret-key-for-eco-passkey',
      APP_VERSION: '2.0.0-test',
    };

    app = new Hono<EcoHonoEnv>();
    registerEcoRoutes(app);

    adminUserId = newId();
    const now = nowUnixSec();
    const pwHash = await hashPassword(adminPassword);
    await db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
         VALUES (?, 'admin', ?, 'admin', 0, ?, ?)`,
      )
      .bind(adminUserId, pwHash, now, now)
      .run();

    const sess = await createSession(db, {
      userId: adminUserId,
      totpVerified: true,
      ip: '192.0.2.10',
    });
    sessionCookie = `${SESSION_COOKIE_NAME}=${sess.rawToken}`;
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('blocks bare IP hostnames (127.0.0.1, ::1, public IPv4) on status & challenge generation with localhost/HTTPS guidance', async () => {
    for (const url of [
      'http://127.0.0.1:8787/api/auth/passkey/status',
      'http://[::1]:8787/api/auth/passkey/status',
      'https://198.51.100.10/api/auth/passkey/status',
    ]) {
      const res = await app.request(url, { method: 'GET' }, env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        available: boolean;
        rpSupported: boolean;
        bareIpBlocked: boolean;
        rpId: string | null;
        reason?: string;
      };
      expect(body.rpSupported).toBe(false);
      expect(body.bareIpBlocked).toBe(true);
      expect(body.available).toBe(false);
      expect(body.rpId).toBeNull();
      expect(body.reason).toContain('localhost');
    }

    // Bare IP must also be rejected when requesting registration options
    const regBare = await app.request(
      'http://127.0.0.1:8787/api/passkeys/register/options',
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_password: adminPassword }),
      },
      env,
    );
    expect(regBare.status).toBe(400);
    const errBody = (await regBare.json()) as { code: string; error: string };
    expect(errBody.code).toBe('passkey_invalid_origin');
    expect(errBody.error).toContain('localhost');
  });

  it('enforces CSRF header and Tier 2 admin password on registration options', async () => {
    // Missing CSRF header -> 403
    const noCsrf = await app.request(
      'https://oci.example.com/api/passkeys/register/options',
      {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_password: adminPassword }),
      },
      env,
    );
    expect(noCsrf.status).toBe(403);

    // Clear elevation on fresh session to verify Tier 2 requirement
    const freshSess = await createSession(db, { userId: adminUserId, totpVerified: true });
    const freshCookie = `${SESSION_COOKIE_NAME}=${freshSess.rawToken}`;

    const noPw = await app.request(
      'https://oci.example.com/api/passkeys/register/options',
      {
        method: 'POST',
        headers: {
          Cookie: freshCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
      env,
    );
    expect(noPw.status).toBe(403);
    expect(((await noPw.json()) as { code: string }).code).toBe('admin_password_required');

    const badPw = await app.request(
      'https://oci.example.com/api/passkeys/register/options',
      {
        method: 'POST',
        headers: {
          Cookie: freshCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_password: 'WrongPassword123' }),
      },
      env,
    );
    expect(badPw.status).toBe(403);
    expect(((await badPw.json()) as { code: string }).code).toBe('invalid_admin_password');
  });

  it('completes full WebAuthn registration, rename, passwordless login (actor_kind=passkey), anti-replay, and Tier 2 deletion', async () => {
    const origin = 'https://oci.example.com';
    const rpId = 'oci.example.com';
    const authenticator = await createVirtualAuthenticator(rpId, origin);

    // 1. Register options
    const regOptRes = await app.request(
      `${origin}/api/passkeys/register/options`,
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_password: adminPassword }),
      },
      env,
    );
    expect(regOptRes.status).toBe(200);
    const regOpt = (await regOptRes.json()) as {
      challengeId: string;
      options: { challenge: string; rp: { id: string } };
    };
    expect(regOpt.challengeId).toBeTruthy();
    expect(regOpt.options.rp.id).toBe(rpId);

    // 2. Register verify with real ECDSA P-256 attestation
    const regCredential = await authenticator.buildRegistrationResponse(regOpt.options.challenge);
    const regVerifyRes = await app.request(
      `${origin}/api/passkeys/register/verify`,
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          challengeId: regOpt.challengeId,
          name: 'MacBook Touch ID',
          credential: regCredential,
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(regVerifyRes.status).toBe(201);
    const created = (await regVerifyRes.json()) as {
      item: { id: string; name: string; transports: string[] };
    };
    expect(created.item.name).toBe('MacBook Touch ID');
    expect(created.item.transports).toContain('internal');

    // Replay of the same registration challenge must fail
    const regReplayRes = await app.request(
      `${origin}/api/passkeys/register/verify`,
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          challengeId: regOpt.challengeId,
          name: 'Replay Key',
          credential: regCredential,
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(regReplayRes.status).toBe(400);
    expect(((await regReplayRes.json()) as { code: string }).code).toBe('passkey_challenge_invalid');

    // 3. Status on HTTPS domain now reports available: true, count: 1
    const statusRes = await app.request(`${origin}/api/auth/passkey/status`, { method: 'GET' }, env);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      available: boolean;
      count: number;
      rpSupported: boolean;
      rpId: string;
    };
    expect(statusBody.available).toBe(true);
    expect(statusBody.count).toBe(1);
    expect(statusBody.rpSupported).toBe(true);
    expect(statusBody.rpId).toBe(rpId);

    // 4. List & Rename Passkey
    const listRes = await app.request(
      `${origin}/api/passkeys`,
      { method: 'GET', headers: { Cookie: sessionCookie } },
      env,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: Array<{ id: string; name: string }> };
    expect(listBody.items).toHaveLength(1);

    const renameRes = await app.request(
      `${origin}/api/passkeys/${created.item.id}`,
      {
        method: 'PATCH',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Workstation YubiKey' }),
      },
      env,
    );
    expect(renameRes.status).toBe(200);
    expect(((await renameRes.json()) as { item: { name: string } }).item.name).toBe(
      'Workstation YubiKey',
    );

    // 5. Passwordless Login flow
    const loginOptRes = await app.request(
      `${origin}/api/auth/passkey/login/options`,
      { method: 'POST' },
      env,
    );
    expect(loginOptRes.status).toBe(200);
    const loginOpt = (await loginOptRes.json()) as {
      challengeId: string;
      options: { challenge: string; rpId: string };
    };
    expect(loginOpt.options.rpId).toBe(rpId);

    const assertion = await authenticator.buildAuthenticationResponse(
      loginOpt.options.challenge,
      adminUserId,
    );
    const loginVerifyRes = await app.request(
      `${origin}/api/auth/passkey/login/verify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: loginOpt.challengeId,
          credential: assertion,
        }),
      },
      env,
    );
    expect(loginVerifyRes.status).toBe(200);
    const setCookieHeader = loginVerifyRes.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookieHeader.toLowerCase()).toContain('httponly');

    const loginBody = (await loginVerifyRes.json()) as {
      ok: boolean;
      user: { id: string; username: string };
    };
    expect(loginBody.ok).toBe(true);
    expect(loginBody.user.username).toBe('admin');

    // Verify audit log recorded actor_kind = 'passkey'
    const auditRow = await db
      .prepare(
        `SELECT actor_kind, action, result FROM audit_logs WHERE action = 'passkey_login' ORDER BY id DESC LIMIT 1`,
      )
      .first<{ actor_kind: string; action: string; result: string }>();
    expect(auditRow).toEqual({
      actor_kind: 'passkey',
      action: 'passkey_login',
      result: 'ok',
    });

    // Replay of login challenge must fail
    const loginReplayRes = await app.request(
      `${origin}/api/auth/passkey/login/verify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: loginOpt.challengeId,
          credential: assertion,
        }),
      },
      env,
    );
    expect(loginReplayRes.status).toBe(400);

    // 6. Delete Passkey with Tier 2 password
    const delRes = await app.request(
      `${origin}/api/passkeys/${created.item.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_password: adminPassword }),
      },
      env,
    );
    expect(delRes.status).toBe(200);

    const statusAfter = (await (
      await app.request(`${origin}/api/auth/passkey/status`, { method: 'GET' }, env)
    ).json()) as { count: number; available: boolean };
    expect(statusAfter.count).toBe(0);
    expect(statusAfter.available).toBe(false);
  });

  it('rejects UV=0 assertions (M-P2-03), rejects malformed userHandle (M-P3-02), and blocks X-Forwarded-Host / wildcard subdomain origin poisoning (M-P1-04)', async () => {
    const origin = 'https://oci.example.com';
    const rpId = 'oci.example.com';
    const authenticator = await createVirtualAuthenticator(rpId, origin);

    // 1. inspectWebAuthnHost 默认忽略 X-Forwarded-Host 且禁止泛子域 Origin
    const spoofBareReq = new Request('http://127.0.0.1:8787/api/auth/passkey/status', {
      headers: {
        'X-Forwarded-Host': 'fake.example.com',
        'X-Forwarded-Proto': 'https',
      },
    });
    const bareInspected = inspectWebAuthnHost(spoofBareReq);
    expect(bareInspected.supported).toBe(false);
    expect(bareInspected.bareIp).toBe(true);

    const wildcardOriginReq = new Request('https://example.com/api/auth/passkey/status', {
      headers: { Origin: 'https://untrusted.example.com' },
    });
    const wildcardInspected = inspectWebAuthnHost(wildcardOriginReq);
    expect(wildcardInspected.supported).toBe(true);
    expect(wildcardInspected.origins).toEqual(['https://example.com']);
    expect(wildcardInspected.origins).not.toContain('https://untrusted.example.com');

    // 2. 注册一枚 Passkey 后测试 UV=0 与畸形 userHandle 拦截
    const regOptRes = await app.request(
      `${origin}/api/passkeys/register/options`,
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_password: adminPassword }),
      },
      env,
    );
    const regOpt = (await regOptRes.json()) as {
      challengeId: string;
      options: { challenge: string };
    };
    const regCredential = await authenticator.buildRegistrationResponse(regOpt.options.challenge);
    const regVerifyRes = await app.request(
      `${origin}/api/passkeys/register/verify`,
      {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          challengeId: regOpt.challengeId,
          name: 'UV Test Key',
          credential: regCredential,
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(regVerifyRes.status).toBe(201);

    // 2a. 登录选项强制要求 userVerification: 'required'
    const opt1 = (await (
      await app.request(`${origin}/api/auth/passkey/login/options`, { method: 'POST' }, env)
    ).json()) as { challengeId: string; options: { challenge: string; userVerification?: string } };
    expect(opt1.options.userVerification).toBe('required');

    // 2b. UV=0 断言必须返回 401 passkey_verify_failed
    const uv0Assertion = await authenticator.buildAuthenticationResponse(
      opt1.options.challenge,
      adminUserId,
      { userVerified: false },
    );
    const uv0Res = await app.request(
      `${origin}/api/auth/passkey/login/verify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: opt1.challengeId, credential: uv0Assertion }),
      },
      env,
    );
    expect(uv0Res.status).toBe(401);
    expect(((await uv0Res.json()) as { code: string }).code).toBe('passkey_verify_failed');

    // 2c. 畸形 userHandle 必须失败关闭返回 401 passkey_verify_failed
    const opt2 = (await (
      await app.request(`${origin}/api/auth/passkey/login/options`, { method: 'POST' }, env)
    ).json()) as { challengeId: string; options: { challenge: string } };
    const badHandleAssertion = await authenticator.buildAuthenticationResponse(
      opt2.options.challenge,
      adminUserId,
      { rawUserHandle: '!!!invalid-base64!!!' },
    );
    const badHandleRes = await app.request(
      `${origin}/api/auth/passkey/login/verify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: opt2.challengeId, credential: badHandleAssertion }),
      },
      env,
    );
    expect(badHandleRes.status).toBe(401);
    expect(((await badHandleRes.json()) as { code: string }).code).toBe('passkey_verify_failed');
  });
});
