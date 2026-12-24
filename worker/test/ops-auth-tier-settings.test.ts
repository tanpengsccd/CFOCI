import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { generateTotpCode } from '../src/crypto';
import { ensureSchema } from '../src/db';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
import type { Env } from '../src/types/env';

function extractCookie(resp: Response): string {
  const setCookie = resp.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(/cfoci_session=[^;]+/);
  return match ? match[0] : '';
}

describe('Ops Auth, CSRF, TOTP, Tier 0/1/2, Settings, Audit & Overview', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  const app = createOpsApp();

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
      EVENT_HUB: undefined as unknown as DurableObjectNamespace,
      APP_VERSION: '2.0.0-test',
    };
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('completes setup, login, CSRF enforcement, me, overview, and SSE fallback', async () => {
    // 1. Initial status shows setupRequired
    const st0 = await app.request('/api/auth/status', { method: 'GET' }, env);
    expect(st0.status).toBe(200);
    const st0Json = (await st0.json()) as { setupRequired: boolean; authenticated: boolean };
    expect(st0Json.setupRequired).toBe(true);
    expect(st0Json.authenticated).toBe(false);

    // 2. Setup with short password fails 400
    const badSetup = await app.request(
      '/api/auth/setup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'short' }),
      },
      env,
    );
    expect(badSetup.status).toBe(400);

    // 3. Setup succeeds (public endpoint exempt from CSRF)
    const setupResp = await app.request(
      '/api/setup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    expect(setupResp.status).toBe(201);

    // 4. Duplicate setup returns 409
    const dupSetup = await app.request(
      '/api/setup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin2', password: 'AdminPassword123!' }),
      },
      env,
    );
    expect(dupSetup.status).toBe(409);

    // 5. Login succeeds and returns HttpOnly SameSite=Lax cookie
    const loginResp = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    expect(loginResp.status).toBe(200);
    const setCookieHdr = loginResp.headers.get('Set-Cookie') ?? '';
    expect(setCookieHdr).toContain('HttpOnly');
    expect(setCookieHdr).toContain('SameSite=Lax');
    const cookie = extractCookie(loginResp);
    expect(cookie).toContain('cfoci_session=');

    // 6. Mutation without X-OCI-Tools: 1 header is rejected with 403 csrf
    const noCsrf = await app.request(
      '/api/settings',
      {
        method: 'PATCH',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: 'en' }),
      },
      env,
    );
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { code: string }).code).toBe('csrf');

    // 7. GET /api/auth/me, /api/overview, /api/events work with session cookie
    const meResp = await app.request('/api/auth/me', { headers: { Cookie: cookie } }, env);
    expect(meResp.status).toBe(200);
    expect(((await meResp.json()) as { username: string }).username).toBe('admin');

    const ovResp = await app.request('/api/overview', { headers: { Cookie: cookie } }, env);
    expect(ovResp.status).toBe(200);
    const ov = (await ovResp.json()) as { accounts: { total: number }; instances: { total: number } };
    expect(ov.accounts.total).toBe(0);
    expect(ov.instances.total).toBe(0);

    const sseResp = await app.request('/api/events', { headers: { Cookie: cookie } }, env);
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get('Content-Type')).toContain('text/event-stream');
    expect(await sseResp.text()).toContain(': connected');
  });

  it('enforces Tier 2 password verification, settings delay range, and Tier 0 anti-self-lockout', async () => {
    const loginResp = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    const cookie = extractCookie(loginResp);
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };

    // GET /api/settings exposes masterKeySource='auto_db' when ENCRYPTION_SECRET is unset
    const getSet = await app.request('/api/settings', { headers: { Cookie: cookie } }, env);
    expect(getSet.status).toBe(200);
    const setJson = (await getSet.json()) as { admin_action_delay_secs: number; masterKeySource: string };
    expect(setJson.admin_action_delay_secs).toBe(10);
    expect(setJson.masterKeySource).toBe('auto_db');

    // Out-of-range admin_action_delay_secs returns 422 invalid_delay_secs
    const badDelay = await app.request(
      '/api/settings',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ admin_action_delay_secs: 65, admin_password: 'AdminPassword123!' }),
      },
      env,
    );
    expect(badDelay.status).toBe(422);
    expect(((await badDelay.json()) as { code: string }).code).toBe('invalid_delay_secs');

    // Changing delay without Tier 2 password fails 403 admin_password_required
    const noTier2 = await app.request(
      '/api/settings',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ admin_action_delay_secs: 15 }),
      },
      env,
    );
    expect(noTier2.status).toBe(403);
    expect(((await noTier2.json()) as { code: string }).code).toBe('admin_password_required');

    // Verify password via /api/auth/verify-password unlocks 5-minute Tier 2 session elevation
    const vpBad = await app.request(
      '/api/auth/verify-password',
      { method: 'POST', headers, body: JSON.stringify({ password: 'WrongPassword!' }) },
      env,
    );
    expect(vpBad.status).toBe(403);

    const vpOk = await app.request(
      '/api/auth/verify-password',
      { method: 'POST', headers, body: JSON.stringify({ password: 'AdminPassword123!' }) },
      env,
    );
    expect(vpOk.status).toBe(200);
    const vpData = (await vpOk.json()) as { ok: boolean; verified_until: number; ttl_seconds: number };
    expect(vpData.ok).toBe(true);
    expect(vpData.ttl_seconds).toBe(300);

    // Elevated session can update delay without repeating admin_password
    const okDelay = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ admin_action_delay_secs: 20 }) },
      env,
    );
    expect(okDelay.status).toBe(200);
    expect(
      ((await okDelay.json()) as { settings: { admin_action_delay_secs: number } }).settings
        .admin_action_delay_secs,
    ).toBe(20);

    // Tier 0: cannot disable, demote, or delete self
    const me = (await (
      await app.request('/api/auth/me', { headers: { Cookie: cookie } }, env)
    ).json()) as { id: string };

    const disableSelf = await app.request(
      `/api/users/${me.id}`,
      { method: 'PATCH', headers, body: JSON.stringify({ disabled: true }) },
      env,
    );
    expect(disableSelf.status).toBe(422);
    expect(((await disableSelf.json()) as { code: string }).code).toBe('self_lockout_blocked');

    const demoteSelf = await app.request(
      `/api/users/${me.id}`,
      { method: 'PATCH', headers, body: JSON.stringify({ role: 'viewer' }) },
      env,
    );
    expect(demoteSelf.status).toBe(422);
    expect(((await demoteSelf.json()) as { code: string }).code).toBe('self_lockout_blocked');

    const deleteSelf = await app.request(`/api/users/${me.id}`, { method: 'DELETE', headers }, env);
    expect(deleteSelf.status).toBe(422);
    expect(((await deleteSelf.json()) as { code: string }).code).toBe('self_lockout_blocked');

    // Create a second admin, login as them, insert an API token, then disable them from admin #1
    const createU2 = await app.request(
      '/api/users',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: 'admin2', password: 'SecondAdminPassword123!', role: 'admin' }),
      },
      env,
    );
    expect(createU2.status).toBe(201);
    const u2Id = ((await createU2.json()) as { user: { id: string } }).user.id;

    const u2Login = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin2', password: 'SecondAdminPassword123!' }),
      },
      env,
    );
    const u2Cookie = extractCookie(u2Login);
    await db
      .prepare(
        `INSERT INTO api_tokens (id, name, token_prefix, token_hash, kind, scope, created_by, created_at)
         VALUES ('tok_u2', 'test', 'cfoci_', 'hash_u2', 'static', 'read', ?, 1760000000)`,
      )
      .bind(u2Id)
      .run();

    // Disabling admin2 succeeds and revokes admin2's session + api_tokens
    const disableU2 = await app.request(
      `/api/users/${u2Id}`,
      { method: 'PATCH', headers, body: JSON.stringify({ disabled: true }) },
      env,
    );
    expect(disableU2.status).toBe(200);

    const u2MeAfter = await app.request('/api/auth/me', { headers: { Cookie: u2Cookie } }, env);
    expect(u2MeAfter.status).toBe(401);

    const tokRow = await db
      .prepare('SELECT revoked_at FROM api_tokens WHERE id = ?')
      .bind('tok_u2')
      .first<{ revoked_at: number | null }>();
    expect(tokRow?.revoked_at).not.toBeNull();

    // Audit log list & CSV/JSON export
    const auditResp = await app.request('/api/audit-logs?limit=20', { headers: { Cookie: cookie } }, env);
    expect(auditResp.status).toBe(200);
    const auditData = (await auditResp.json()) as { entries: Array<{ action: string }> };
    expect(auditData.entries.some((e) => e.action === 'user_update')).toBe(true);

    const csvResp = await app.request('/api/audit-logs/export?format=csv', { headers: { Cookie: cookie } }, env);
    expect(csvResp.status).toBe(200);
    expect(csvResp.headers.get('Content-Type')).toContain('text/csv');
    expect(await csvResp.text()).toContain('user_update');
  });

  it('requires Tier 2 admin password when loosening confirmForceRestart or guardrails without TOTP (M-P1-01)', async () => {
    // Fresh login so session is not Tier 2 password-elevated yet
    const loginResp = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    const cookie = extractCookie(loginResp);
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };

    // Tightening allowTerminate=false does NOT require Tier 2 password
    const tighten = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ allowTerminate: false }) },
      env,
    );
    expect(tighten.status).toBe(200);

    // Loosening confirmForceRestart=false without TOTP bound MUST fail with 403 admin_password_required
    const loosenConfirmFail = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ confirmForceRestart: false }) },
      env,
    );
    expect(loosenConfirmFail.status).toBe(403);
    expect(((await loosenConfirmFail.json()) as { code: string }).code).toBe('admin_password_required');

    // Loosening allowTerminate=true without TOTP bound MUST fail with 403 admin_password_required
    const loosenTermFail = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ allowTerminate: true }) },
      env,
    );
    expect(loosenTermFail.status).toBe(403);
    expect(((await loosenTermFail.json()) as { code: string }).code).toBe('admin_password_required');

    // Providing wrong inline admin_password fails 403 invalid_admin_password
    const wrongPwd = await app.request(
      '/api/settings',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ confirmForceRestart: false, admin_password: 'WrongPassword!' }),
      },
      env,
    );
    expect(wrongPwd.status).toBe(403);
    expect(((await wrongPwd.json()) as { code: string }).code).toBe('invalid_admin_password');

    // Providing valid inline admin_password succeeds and updates confirmForceRestart & allowTerminate
    const okLoosen = await app.request(
      '/api/settings',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          confirmForceRestart: false,
          allowTerminate: true,
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(okLoosen.status).toBe(200);
    const okBody = (await okLoosen.json()) as {
      settings: { confirmForceRestart: boolean; allowTerminate: boolean };
    };
    expect(okBody.settings.confirmForceRestart).toBe(false);
    expect(okBody.settings.allowTerminate).toBe(true);

    // Restore confirmForceRestart=true (tightening)
    const restore = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ confirmForceRestart: true }) },
      env,
    );
    expect(restore.status).toBe(200);
  });

  it('enforces TOTP enrollment, anti-replay, and danger elevation', async () => {
    const loginResp = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    let cookie = extractCookie(loginResp);

    const setupTotp = await app.request(
      '/api/auth/totp/setup',
      { method: 'POST', headers: { Cookie: cookie, 'X-OCI-Tools': '1' } },
      env,
    );
    expect(setupTotp.status).toBe(200);
    const { secret, uri } = (await setupTotp.json()) as { secret: string; uri: string };
    expect(uri).toContain('otpauth://totp/');

    const code = await generateTotpCode(secret);
    const enableResp = await app.request(
      '/api/auth/totp/enable',
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      },
      env,
    );
    expect(enableResp.status).toBe(200);
    cookie = extractCookie(enableResp);

    // Reusing the same TOTP code immediately for danger-elevate must be rejected
    const reuseResp = await app.request(
      '/api/auth/danger-elevate',
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      },
      env,
    );
    expect(reuseResp.status).toBe(403);
    expect(((await reuseResp.json()) as { code: string }).code).toBe('danger_totp_reused');

    // A future time-step code succeeds
    const nextCode = await generateTotpCode(secret, Date.now() + 30_000);
    const elevResp = await app.request(
      '/api/auth/danger-elevate',
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: nextCode }),
      },
      env,
    );
    expect(elevResp.status).toBe(200);
    expect(((await elevResp.json()) as { ok: boolean }).ok).toBe(true);

    // Enable requireTotpForDanger and verify loosening confirmForceRestart enforces TOTP when not elevated
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    const enableDangerTotp = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ requireTotpForDanger: true }) },
      env,
    );
    expect(enableDangerTotp.status).toBe(200);

    // Clear the 5-min danger elevation row & replay counter so ensureDangerTotp verifies a valid ±30s TOTP code
    await db.prepare(`DELETE FROM settings WHERE key LIKE 'security.danger_elev:%'`).run();
    await db.prepare(`UPDATE users SET totp_last_counter = 0 WHERE username = 'admin'`).run();

    const loosenWithoutTotp = await app.request(
      '/api/settings',
      { method: 'PATCH', headers, body: JSON.stringify({ confirmForceRestart: false }) },
      env,
    );
    expect(loosenWithoutTotp.status).toBe(403);
    expect(((await loosenWithoutTotp.json()) as { code: string }).code).toBe('danger_totp_required');

    const freshTotp = await generateTotpCode(secret);
    const loosenWithTotp = await app.request(
      '/api/settings',
      {
        method: 'PATCH',
        headers: { ...headers, 'X-OCI-TOTP-Code': freshTotp },
        body: JSON.stringify({ confirmForceRestart: false }),
      },
      env,
    );
    expect(loosenWithTotp.status).toBe(200);
  });
});
