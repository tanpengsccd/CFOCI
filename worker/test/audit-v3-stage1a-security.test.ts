import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import {
  SETTING_OAUTH_SIGNING_SECRET,
  authenticateApiToken,
  getOrCreateOAuthSigningSecret,
} from '../src/apiv1/auth';
import {
  CryptoBox,
  SETTING_AUTO_MASTER_KEY,
  decryptBackupPayload,
  generateTotpCode,
  generateTotpSecret,
  randomBase64Url,
  sha256Base64Url,
} from '../src/crypto';
import { runScheduledTick } from '../src/cron/scheduler';
import { ensureSchema, getSetting, nowUnixSec, setSetting } from '../src/db';
import { app as fullApp } from '../src/index';
import {
  deleteUserAdminSafe,
  parseCookie,
  updateUserAdminSafe,
} from '../src/middleware/auth';
import { OAUTH_CSRF_COOKIE_NAME } from '../src/oauth21/server';
import { computeOciKeyFingerprint, SubrequestBudget } from '../src/oci';
import {
  dryRunBackupImport,
  exportEncryptedBackup,
  restoreEncryptedBackup,
  type BackupSnapshotPayload,
} from '../src/services/backupsvc';
import { decryptChannelConfig, sendViaChannelConfig } from '../src/services/notify';
import { resetOpsRuntimeOverrides, setOpsRuntimeOverrides } from '../src/services/runtime';
import type { Env } from '../src/types/env';

function generateTestRsaKey(): { pem: string; fingerprint: string } {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const pem = String(privateKey);
  return { pem, fingerprint: computeOciKeyFingerprint(pem) };
}

function extractCookie(resp: Response, name = 'cfoci_session'): string {
  const setCookie = resp.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(new RegExp(`${name}=([^;]+)`));
  return match ? `${name}=${match[1]}` : '';
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`);
  const match = html.match(re);
  return match ? match[1]! : '';
}

describe('CFOCI v3 Stage 1A 后端核心安全整改回归测试（P0 / P1 / P2）', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let adminCookie: string;
  let viewerCookie: string;
  let adminId: string;
  let viewerId: string;
  const adminPassword = 'RootAdminPassword!2026';
  const viewerPassword = 'ReadOnlyViewerPwd!2026';
  const rsa = generateTestRsaKey();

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
      ENCRYPTION_SECRET: 'stage1a-security-test-master-secret',
      APP_VERSION: '3.0.0-test',
    };

    // 初始化主管理员
    const setupRes = await fullApp.request(
      'https://panel.example.com/api/setup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'rootadmin', password: adminPassword }),
      },
      env,
    );
    expect(setupRes.status).toBe(201);

    const loginAdmin = await fullApp.request(
      'https://panel.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'rootadmin', password: adminPassword }),
      },
      env,
    );
    expect(loginAdmin.status).toBe(200);
    adminCookie = extractCookie(loginAdmin);

    const meAdmin = (await (
      await fullApp.request(
        'https://panel.example.com/api/auth/me',
        { headers: { Cookie: adminCookie } },
        env,
      )
    ).json()) as { id: string };
    adminId = meAdmin.id;

    // 创建只读 viewer 账号并登录
    const createViewer = await fullApp.request(
      'https://panel.example.com/api/users',
      {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'X-OCI-Tools': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'readonly_viewer',
          password: viewerPassword,
          role: 'viewer',
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(createViewer.status).toBe(201);
    viewerId = ((await createViewer.json()) as { user: { id: string } }).user.id;

    const loginViewer = await fullApp.request(
      'https://panel.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'readonly_viewer', password: viewerPassword }),
      },
      env,
    );
    expect(loginViewer.status).toBe(200);
    viewerCookie = extractCookie(loginViewer);
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('M-P0-01: viewer 越权负向矩阵全部返回 403 admin_required，且关闭自身 TOTP 绝不改动全局 requireTotpForDanger', async () => {
    const vHeaders = {
      Cookie: viewerCookie,
      'X-OCI-Tools': '1',
      'Content-Type': 'application/json',
    };

    // 1. Tier 2 验密接口必须拒绝 viewer（即使传入 viewer 自己的正确密码）
    const verifyPwRes = await fullApp.request(
      'https://panel.example.com/api/auth/verify-password',
      { method: 'POST', headers: vHeaders, body: JSON.stringify({ password: viewerPassword }) },
      env,
    );
    expect(verifyPwRes.status).toBe(403);
    expect(((await verifyPwRes.json()) as { code: string }).code).toBe('admin_required');

    // 2. 备份导出 / 恢复 / dry-run、TG Bot、Cloudflare、通知写/测、系统设置写端点全量拦截
    const forbiddenCalls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [
      {
        method: 'POST',
        path: '/api/backup/export',
        body: { passphrase: 'BackupPassphrase#1234', admin_password: viewerPassword },
      },
      {
        method: 'POST',
        path: '/api/backup/import/dry-run',
        body: { backup: {}, passphrase: 'BackupPassphrase#1234' },
      },
      {
        method: 'POST',
        path: '/api/backup/import',
        body: { backup: {}, passphrase: 'BackupPassphrase#1234', confirmPhrase: 'RESTORE', admin_password: viewerPassword },
      },
      {
        method: 'POST',
        path: '/api/backup/import/restore',
        body: { backup: {}, passphrase: 'BackupPassphrase#1234', confirmPhrase: 'RESTORE', admin_password: viewerPassword },
      },
      { method: 'GET', path: '/api/tgbot/config' },
      { method: 'PUT', path: '/api/tgbot/config', body: { enabled: false, admin_password: viewerPassword } },
      { method: 'POST', path: '/api/tgbot/register-webhook', body: { admin_password: viewerPassword } },
      { method: 'POST', path: '/api/tgbot/test', body: {} },
      { method: 'POST', path: '/api/tgbot/daily-report/test', body: {} },
      { method: 'PUT', path: '/api/cloudflare/config', body: { clearToken: true, admin_password: viewerPassword } },
      { method: 'POST', path: '/api/cloudflare/check', body: {} },
      { method: 'POST', path: '/api/cloudflare/zones/z1/records', body: { type: 'A', name: 'a.example.com', content: '198.51.100.1' } },
      { method: 'PUT', path: '/api/cloudflare/zones/z1/records/r1', body: { type: 'A', name: 'a.example.com', content: '198.51.100.1' } },
      { method: 'DELETE', path: '/api/cloudflare/zones/z1/records/r1' },
      { method: 'POST', path: '/api/cloudflare/dns/sync', body: { recordName: 'a.example.com', ip: '198.51.100.1' } },
      { method: 'POST', path: '/api/notifications/channels', body: { kind: 'webhook', name: 'x', config: { url: 'https://example.com/hook' } } },
      { method: 'PATCH', path: '/api/notifications/channels/ch1', body: { name: 'y' } },
      { method: 'DELETE', path: '/api/notifications/channels/ch1' },
      { method: 'POST', path: '/api/notifications/channels/ch1/test', body: {} },
      { method: 'POST', path: '/api/notifications/test', body: { kind: 'webhook', config: { url: 'https://example.com/hook' } } },
      { method: 'PATCH', path: '/api/settings', body: { allowTerminate: true, admin_password: viewerPassword } },
    ];

    for (const reqSpec of forbiddenCalls) {
      const res = await fullApp.request(
        `https://panel.example.com${reqSpec.path}`,
        {
          method: reqSpec.method,
          headers: vHeaders,
          ...(reqSpec.body !== undefined ? { body: JSON.stringify(reqSpec.body) } : {}),
        },
        env,
      );
      expect(res.status, `${reqSpec.method} ${reqSpec.path}`).toBe(403);
      expect(((await res.json()) as { code: string }).code, `${reqSpec.method} ${reqSpec.path}`).toBe(
        'admin_required',
      );
    }

    // 3. 全局 policy.require_totp_for_danger 开启时，viewer 绑定再关闭自身 TOTP 绝不修改全局开关
    await setSetting(db, 'policy.require_totp_for_danger', 'true');
    const setupViewerTotp = await fullApp.request(
      'https://panel.example.com/api/auth/totp/setup',
      { method: 'POST', headers: vHeaders },
      env,
    );
    expect(setupViewerTotp.status).toBe(200);
    const { secret: viewerTotpSecret } = (await setupViewerTotp.json()) as { secret: string };

    // 顺便校验 M-P2-02：users.totp_secret 已以 v2. 密文落库而非明文 Base32
    const storedSecretRow = await db
      .prepare('SELECT totp_secret FROM users WHERE id = ?')
      .bind(viewerId)
      .first<{ totp_secret: string }>();
    expect(storedSecretRow?.totp_secret.startsWith('v2.')).toBe(true);
    expect(storedSecretRow?.totp_secret).not.toContain(viewerTotpSecret);

    const enableViewerTotp = await fullApp.request(
      'https://panel.example.com/api/auth/totp/enable',
      {
        method: 'POST',
        headers: vHeaders,
        body: JSON.stringify({ code: await generateTotpCode(viewerTotpSecret) }),
      },
      env,
    );
    expect(enableViewerTotp.status).toBe(200);
    viewerCookie = extractCookie(enableViewerTotp);

    const disableViewerTotp = await fullApp.request(
      'https://panel.example.com/api/auth/totp/disable',
      {
        method: 'POST',
        headers: { ...vHeaders, Cookie: viewerCookie },
        body: JSON.stringify({
          password: viewerPassword,
          code: await generateTotpCode(viewerTotpSecret, Date.now() + 30_000),
        }),
      },
      env,
    );
    expect(disableViewerTotp.status).toBe(200);
    viewerCookie = extractCookie(disableViewerTotp);

    // 全局 require_totp_for_danger 必须依然保持 'true'！
    expect(await getSetting(db, 'policy.require_totp_for_danger')).toBe('true');

    // 4. 存在另一名开启 TOTP 的活跃管理员时，管理员关闭自身 TOTP 同样不得回退全局开关；仅无其他 TOTP 管理员时才安全回退
    const secondAdminPwd = 'TotpGuardAdmin!2026';
    const createGuardAdmin = await fullApp.request(
      'https://panel.example.com/api/users',
      {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'X-OCI-Tools': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'totp_guard_admin',
          password: secondAdminPwd,
          role: 'admin',
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(createGuardAdmin.status).toBe(201);
    const guardAdminId = ((await createGuardAdmin.json()) as { user: { id: string } }).user.id;
    await db
      .prepare('UPDATE users SET totp_enabled = 1, totp_secret = ? WHERE id = ?')
      .bind(generateTotpSecret(), guardAdminId)
      .run();

    const adminTotpSetup = await fullApp.request(
      'https://panel.example.com/api/auth/totp/setup',
      { method: 'POST', headers: { Cookie: adminCookie, 'X-OCI-Tools': '1' } },
      env,
    );
    const { secret: adminTotpSecret } = (await adminTotpSetup.json()) as { secret: string };
    const adminTotpEn = await fullApp.request(
      'https://panel.example.com/api/auth/totp/enable',
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: await generateTotpCode(adminTotpSecret) }),
      },
      env,
    );
    expect(adminTotpEn.status).toBe(200);
    adminCookie = extractCookie(adminTotpEn);

    // 仍有另一名 TOTP 活跃管理员 → rootadmin 关闭 TOTP 不改全局 require_totp_for_danger
    const adminTotpDis1 = await fullApp.request(
      'https://panel.example.com/api/auth/totp/disable',
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: adminPassword,
          code: await generateTotpCode(adminTotpSecret, Date.now() + 30_000),
        }),
      },
      env,
    );
    expect(adminTotpDis1.status).toBe(200);
    adminCookie = extractCookie(adminTotpDis1);
    expect(await getSetting(db, 'policy.require_totp_for_danger')).toBe('true');

    // 删除另一名管理员后，rootadmin 作为唯一 TOTP 管理员关闭自身 TOTP → 安全回退为 'false'
    await deleteUserAdminSafe(db, adminId, guardAdminId, { ip: '192.0.2.1' });
    const adminTotpSetup2 = await fullApp.request(
      'https://panel.example.com/api/auth/totp/setup',
      { method: 'POST', headers: { Cookie: adminCookie, 'X-OCI-Tools': '1' } },
      env,
    );
    const { secret: adminTotpSecret2 } = (await adminTotpSetup2.json()) as { secret: string };
    const adminTotpEn2 = await fullApp.request(
      'https://panel.example.com/api/auth/totp/enable',
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: await generateTotpCode(adminTotpSecret2) }),
      },
      env,
    );
    expect(adminTotpEn2.status).toBe(200);
    adminCookie = extractCookie(adminTotpEn2);
    const adminTotpDis2 = await fullApp.request(
      'https://panel.example.com/api/auth/totp/disable',
      {
        method: 'POST',
        headers: { Cookie: adminCookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: adminPassword,
          code: await generateTotpCode(adminTotpSecret2, Date.now() + 30_000),
        }),
      },
      env,
    );
    expect(adminTotpDis2.status).toBe(200);
    adminCookie = extractCookie(adminTotpDis2);
    expect(await getSetting(db, 'policy.require_totp_for_danger')).toBe('false');
  });

  it('M-P1-01 & M-P1-02: 管理员降权立即吊销 API/OAuth 令牌并拒签刷新；Tier 0 并发 changes=0 不踢最后管理员也不写虚假审计', async () => {
    const aHeaders = {
      Cookie: adminCookie,
      'X-OCI-Tools': '1',
      'Content-Type': 'application/json',
    };

    // 创建第二名管理员 admin_demote
    const demotePwd = 'SecondAdminPwd!2026';
    const createRes = await fullApp.request(
      'https://panel.example.com/api/users',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          username: 'admin_demote',
          password: demotePwd,
          role: 'admin',
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(createRes.status).toBe(201);
    const admin2Id = ((await createRes.json()) as { user: { id: string } }).user.id;

    const login2 = await fullApp.request(
      'https://panel.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin_demote', password: demotePwd }),
      },
      env,
    );
    const admin2Cookie = extractCookie(login2);

    // admin_demote 签发一枚静态 full API Token
    const tokRes = await fullApp.request(
      'https://panel.example.com/api/api-mcp/tokens',
      {
        method: 'POST',
        headers: {
          Cookie: admin2Cookie,
          'X-OCI-Tools': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Admin2 Static',
          scope: 'full',
          admin_password: demotePwd,
        }),
      },
      env,
    );
    expect(tokRes.status).toBe(201);
    const staticTok = ((await tokRes.json()) as { token: string }).token;

    // admin_demote 完成一次 OAuth 2.1 授权获取 access + refresh token
    const dcrRes = await fullApp.request(
      'https://panel.example.com/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Demote Test Client',
          redirect_uris: ['https://client.example.com/cb'],
          token_endpoint_auth_method: 'none',
        }),
      },
      env,
    );
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };
    const verifier = randomBase64Url(48);
    const challenge = await sha256Base64Url(verifier);
    const authzGet = await fullApp.request(
      `https://panel.example.com/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://client.example.com/cb')}&scope=mcp:full&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { method: 'GET' },
      env,
    );
    const csrfCookie = extractCookie(authzGet, OAUTH_CSRF_COOKIE_NAME);
    const csrfToken = extractHiddenInput(await authzGet.text(), 'csrf_token');
    const authzPost = await fullApp.request(
      'https://panel.example.com/oauth/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'https://client.example.com/cb',
          scope: 'mcp:full',
          granted_scope: 'mcp:full',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          username: 'admin_demote',
          password: demotePwd,
          decision: 'approve',
        }).toString(),
      },
      env,
    );
    const code = new URL(authzPost.headers.get('location')!).searchParams.get('code')!;
    const oauthTokRes = await fullApp.request(
      'https://panel.example.com/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://client.example.com/cb',
          client_id: clientId,
          code_verifier: verifier,
        }).toString(),
      },
      env,
    );
    expect(oauthTokRes.status).toBe(200);
    const oauthTokens = (await oauthTokRes.json()) as {
      access_token: string;
      refresh_token: string;
    };

    // 降权前两类令牌均可正常访问
    expect(
      (
        await fullApp.request(
          'https://panel.example.com/api/v1/me',
          { headers: { Authorization: `Bearer ${staticTok}` } },
          env,
        )
      ).status,
    ).toBe(200);

    // 主管理员将 admin_demote 降权为 viewer
    const demoteRes = await fullApp.request(
      `https://panel.example.com/api/users/${admin2Id}`,
      {
        method: 'PATCH',
        headers: aHeaders,
        body: JSON.stringify({ role: 'viewer', admin_password: adminPassword }),
      },
      env,
    );
    expect(demoteRes.status).toBe(200);

    // 静态 Token、OAuth Access Token、OAuth Refresh Token 与会话立即全部失效
    expect(
      (
        await fullApp.request(
          'https://panel.example.com/api/v1/me',
          { headers: { Authorization: `Bearer ${staticTok}` } },
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await fullApp.request(
          'https://panel.example.com/mcp',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${oauthTokens.access_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
          },
          env,
        )
      ).status,
    ).toBe(401);
    const refreshAfterDemote = await fullApp.request(
      'https://panel.example.com/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: oauthTokens.refresh_token,
          client_id: clientId,
        }).toString(),
      },
      env,
    );
    expect(refreshAfterDemote.status).toBe(400);

    // 即使人工把 revoked_at 清空，isCreatorActive 与 handleRefreshTokenGrant 也因 role != 'admin' 硬拒绝
    await db
      .prepare('UPDATE api_tokens SET revoked_at = NULL WHERE created_by = ?')
      .bind(admin2Id)
      .run();
    await expect(
      authenticateApiToken(db, staticTok, '192.0.2.1', undefined, { env }),
    ).rejects.toThrow();
    const refreshStillBlocked = await fullApp.request(
      'https://panel.example.com/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: oauthTokens.refresh_token,
          client_id: clientId,
        }).toString(),
      },
      env,
    );
    expect(refreshStillBlocked.status).toBe(400);

    // M-P1-02: Tier 0 并发互禁/互删导致 changes === 0 时，绝不误踢最后管理员会话、不吊销其令牌、不写虚假 ok 审计
    // 重新把 admin_demote 提权回 admin 以便做双管理员并发互禁测试
    await fullApp.request(
      `https://panel.example.com/api/users/${admin2Id}`,
      {
        method: 'PATCH',
        headers: aHeaders,
        body: JSON.stringify({ role: 'admin', admin_password: adminPassword }),
      },
      env,
    );
    // 为 rootadmin 创建一枚未吊销的静态 API Token
    const rootTokRes = await fullApp.request(
      'https://panel.example.com/api/api-mcp/tokens',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({ name: 'Root Guard Token', scope: 'read', admin_password: adminPassword }),
      },
      env,
    );
    expect(rootTokRes.status).toBe(201);
    const rootTokId = ((await rootTokRes.json()) as { item: { id: string } }).item.id;

    // 并发互禁：仅能成功 1 个，另 1 个必抛 last_admin_protected (422)
    const [resA, resB] = await Promise.allSettled([
      updateUserAdminSafe(db, adminId, admin2Id, { disabled: true }, { ip: '192.0.2.1', detail: 'race_a' }),
      updateUserAdminSafe(db, admin2Id, adminId, { disabled: true }, { ip: '192.0.2.2', detail: 'race_b' }),
    ]);
    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // 确认幸存管理员仍保持活跃；若是 rootadmin 幸存，其会话、令牌与审计完全完好
    const survivor = await db
      .prepare("SELECT id, username FROM users WHERE role = 'admin' AND disabled = 0")
      .first<{ id: string; username: string }>();
    expect(survivor).toBeTruthy();
    if (survivor!.id === adminId) {
      const rootMe = await fullApp.request(
        'https://panel.example.com/api/auth/me',
        { headers: { Cookie: adminCookie } },
        env,
      );
      expect(rootMe.status).toBe(200);
      const rootTokRow = await db
        .prepare('SELECT revoked_at FROM api_tokens WHERE id = ?')
        .bind(rootTokId)
        .first<{ revoked_at: number | null }>();
      expect(rootTokRow?.revoked_at).toBeNull();
      const fakeAudit = await db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'user_update' AND target = 'rootadmin' AND detail = 'race_b'")
        .first<{ cnt: number }>();
      expect(fakeAudit?.cnt).toBe(0);
    } else {
      // 若 admin2 先赢导致 rootadmin 被禁，恢复 rootadmin 以便后续测试继续使用
      await db
        .prepare("UPDATE users SET disabled = 0, role = 'admin' WHERE id = ?")
        .bind(adminId)
        .run();
      await db.prepare('UPDATE api_tokens SET revoked_at = NULL WHERE id = ?').bind(rootTokId).run();
      const relogin = await fullApp.request(
        'https://panel.example.com/api/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'rootadmin', password: adminPassword }),
        },
        env,
      );
      adminCookie = extractCookie(relogin);
    }

    // 清理测试管理员（确认最后管理员不可删除且不误删会话/令牌/写假审计）
    await deleteUserAdminSafe(db, adminId, admin2Id, { ip: '192.0.2.1' }).catch(() => undefined);
    // 尝试删除唯一幸存管理员：必须 422 且会话与令牌完好
    await expect(
      deleteUserAdminSafe(db, 'other_actor', adminId, { ip: '192.0.2.9' }),
    ).rejects.toMatchObject({ status: 422, code: 'last_admin_protected' });
    const rootMeFinal = await fullApp.request(
      'https://panel.example.com/api/auth/me',
      { headers: { Cookie: adminCookie } },
      env,
    );
    expect(rootMeFinal.status).toBe(200);
  });

  it('M-P1-03 & M-P2-02: 备份隔离 oauth.signing_secret / webauthn.challenge.*，完整备份恢复 capacity_watches 与 instance_notes，并清旧工作台快照', async () => {
    const box = await CryptoBox.resolve(env, db);
    const now = nowUnixSec();

    // 确保 oauth.signing_secret 已初始化并验证以 v2. 密文落库
    const signingSecretBefore = await getOrCreateOAuthSigningSecret(db, env);
    const rawSecretInDb = await getSetting(db, SETTING_OAUTH_SIGNING_SECRET);
    expect(rawSecretInDb?.startsWith('v2.')).toBe(true);
    expect(rawSecretInDb).not.toContain(signingSecretBefore);

    // 写入瞬态 webauthn.challenge.*、security.danger_elev:*、加密通知渠道、账号、capacity_watches、instance_notes 与 workspace_snapshots
    await setSetting(db, 'webauthn.challenge.transient123', '{"kind":"login"}', now);
    await setSetting(db, 'security.danger_elev:sesshash', String(now + 300), now);

    const aHeaders = {
      Cookie: adminCookie,
      'X-OCI-Tools': '1',
      'Content-Type': 'application/json',
    };
    const createAcc = await fullApp.request(
      'https://panel.example.com/api/accounts',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          alias: 'BkpFullAcc',
          code: 'BKF',
          tenancyOcid: 'ocid1.tenancy.oc1..bkf1',
          userOcid: 'ocid1.user.oc1..bkf1',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'ap-tokyo-1',
          skipCheck: true,
        }),
      },
      env,
    );
    expect(createAcc.status).toBe(201);
    const accId = ((await createAcc.json()) as { account: { id: string } }).account.id;

    // 创建通知渠道并验证 D1 中 config 为 v2. 密文
    const createCh = await fullApp.request(
      'https://panel.example.com/api/notifications/channels',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          kind: 'telegram',
          name: 'Enc TG Channel',
          config: { token: '987654:secret_channel_bot_token', chatId: '112233' },
          events: ['hunt.succeeded'],
        }),
      },
      env,
    );
    expect(createCh.status).toBe(201);
    const chId = ((await createCh.json()) as { id: string }).id;
    const rawChInDb = await db
      .prepare('SELECT config FROM notification_channels WHERE id = ?')
      .bind(chId)
      .first<{ config: string }>();
    expect(rawChInDb?.config.startsWith('v2.')).toBe(true);
    expect(rawChInDb?.config).not.toContain('secret_channel_bot_token');

    await db
      .prepare(
        `INSERT INTO capacity_watches (id, account_id, region, availability_domain, shape, ocpus, memory_gb, enabled, created_at, updated_at)
         VALUES ('cw_bkp_1', ?, 'ap-tokyo-1', 'AD-1', 'VM.Standard.A1.Flex', 4, 24, 1, ?, ?)`,
      )
      .bind(accId, now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO instance_notes (instance_id, note, updated_at)
         VALUES ('ocid1.instance.oc1..note1', 'production edge node', ?)`,
      )
      .bind(now)
      .run();
    await db
      .prepare(
        `INSERT OR REPLACE INTO workspace_snapshots (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
         VALUES (?, '{"v":1}', 1000, 1000, 1000, 9999999999999, '', 'fresh')`,
      )
      .bind(accId)
      .run();

    // 导出加密备份并解密核对内部快照
    const passphrase = 'StrongBackupPass#2026!';
    const envelope = await exportEncryptedBackup(db, box, {
      passphrase,
      version: '3.0.0',
      includeAuditLogs: false,
    });
    const decrypted = await decryptBackupPayload<BackupSnapshotPayload>(envelope, passphrase);
    const exportedKeys = decrypted.settings.map((s) => s.key);
    expect(exportedKeys).not.toContain(SETTING_OAUTH_SIGNING_SECRET);
    expect(exportedKeys).not.toContain(SETTING_AUTO_MASTER_KEY);
    expect(exportedKeys.some((k) => k.startsWith('webauthn.challenge.'))).toBe(false);
    expect(exportedKeys.some((k) => k.startsWith('security.danger_elev:'))).toBe(false);
    expect(decrypted.capacityWatches).toHaveLength(1);
    expect(decrypted.instanceNotes).toHaveLength(1);

    // dry-run replace 报告 capacityWatches & instanceNotes 数量与警告
    const dry = await dryRunBackupImport(db, envelope, passphrase, 'replace');
    expect(dry.counts.capacityWatches).toBe(1);
    expect(dry.counts.instanceNotes).toBe(1);
    expect(dry.warnings.some((w) => w.includes('容量监控'))).toBe(true);

    // replace 恢复：保持 oauth.signing_secret 完好无损、恢复 capacity_watches & instance_notes、并清空旧 workspace_snapshots
    const restoredReplace = await restoreEncryptedBackup(db, box, envelope, passphrase, 'replace');
    expect(restoredReplace.capacityWatches).toBe(1);
    expect(restoredReplace.instanceNotes).toBe(1);
    expect(await getOrCreateOAuthSigningSecret(db, env)).toBe(signingSecretBefore);
    expect(await getSetting(db, 'webauthn.challenge.transient123')).toBe('{"kind":"login"}');

    const watchAfter = await db
      .prepare('SELECT id, shape FROM capacity_watches WHERE id = ?')
      .bind('cw_bkp_1')
      .first<{ id: string; shape: string }>();
    expect(watchAfter).toEqual({ id: 'cw_bkp_1', shape: 'VM.Standard.A1.Flex' });
    const noteAfter = await db
      .prepare('SELECT note FROM instance_notes WHERE instance_id = ?')
      .bind('ocid1.instance.oc1..note1')
      .first<{ note: string }>();
    expect(noteAfter?.note).toBe('production edge node');
    const snapAfterReplace = await db
      .prepare('SELECT COUNT(*) AS cnt FROM workspace_snapshots')
      .first<{ cnt: number }>();
    expect(snapAfterReplace?.cnt).toBe(0);

    // merge 恢复同样必须清空旧 workspace_snapshots，且重加密后的通知渠道可正常读取
    await db
      .prepare(
        `INSERT OR REPLACE INTO workspace_snapshots (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
         VALUES (?, '{"v":1}', 1000, 1000, 1000, 9999999999999, '', 'fresh')`,
      )
      .bind(accId)
      .run();
    await restoreEncryptedBackup(db, box, envelope, passphrase, 'merge');
    const snapAfterMerge = await db
      .prepare('SELECT COUNT(*) AS cnt FROM workspace_snapshots')
      .first<{ cnt: number }>();
    expect(snapAfterMerge?.cnt).toBe(0);

    // 通知渠道配置仍为 v2. 密文且经接口返回脱敏明文
    const listChRes = await fullApp.request(
      'https://panel.example.com/api/notifications/channels',
      { headers: { Cookie: adminCookie } },
      env,
    );
    expect(listChRes.status).toBe(200);
    const listChJson = (await listChRes.json()) as {
      channels: Array<{ id: string; config: Record<string, string> }>;
    };
    const chDto = listChJson.channels.find((c) => c.id === chId)!;
    expect(chDto.config.chatId).toBe('112233');
    expect(chDto.config.token).toContain('••••••••');

    // 验证历史明文 oauth.signing_secret 与 notification_channels.config 透明向后兼容读取
    const savedEncryptedSigning = await getSetting(db, SETTING_OAUTH_SIGNING_SECRET);
    await setSetting(db, SETTING_OAUTH_SIGNING_SECRET, 'legacy_plain_oauth_signing_secret_value');
    expect(await getOrCreateOAuthSigningSecret(db, env)).toBe('legacy_plain_oauth_signing_secret_value');
    await setSetting(db, SETTING_OAUTH_SIGNING_SECRET, savedEncryptedSigning!);

    const legacyCfg = await decryptChannelConfig(
      box,
      'legacy-ch-id',
      JSON.stringify({ url: 'https://hooks.example.com/legacy', secret: 'legacy_plain_secret' }),
    );
    expect(legacyCfg.url).toBe('https://hooks.example.com/legacy');
    expect(legacyCfg.secret).toBe('legacy_plain_secret');

    // 验证 sendViaChannelConfig 计入 SubrequestBudget 且支持超时
    const notifyBudget = new SubrequestBudget(1);
    await sendViaChannelConfig(
      'webhook',
      { url: 'https://hooks.example.com/ok' },
      { event: 'test', title: 't', body: 'b' },
      {
        budget: notifyBudget,
        fetchImpl: async () => Response.json({ ok: true }),
      },
    );
    expect(notifyBudget.consumed).toBe(1);
    await expect(
      sendViaChannelConfig(
        'webhook',
        { url: 'https://hooks.example.com/slow' },
        { event: 'test', title: 't', body: 'b' },
        {
          timeoutMs: 40,
          fetchImpl: (_url, init) =>
            new Promise((_res, rej) => {
              init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
            }),
        },
      ),
    ).rejects.toThrow(/超时|aborted/);
  });

  it('M-P1-04 & M-P2-04 & M-P2-05: /oauth/authorize 防点击劫持头、忽略恶意 X-Forwarded-Host、resource/aud 绑定与机密客户端 /oauth/revoke 认证', async () => {
    const origin = 'https://panel.example.com';

    // 1. Discovery 元数据默认忽略恶意 X-Forwarded-Host
    const discPoison = await fullApp.request(
      `${origin}/.well-known/oauth-authorization-server`,
      { headers: { 'X-Forwarded-Host': 'evil.example.net', 'X-Forwarded-Proto': 'http' } },
      env,
    );
    expect(discPoison.status).toBe(200);
    const discBody = (await discPoison.json()) as { issuer: string; authorization_endpoint: string };
    expect(discBody.issuer).toBe(origin);
    expect(discBody.authorization_endpoint).toBe(`${origin}/oauth/authorize`);

    // 显式配置 PUBLIC_ORIGIN 时以 PUBLIC_ORIGIN 为准
    const discPublic = await fullApp.request(
      'http://internal.local/.well-known/oauth-protected-resource',
      { headers: { 'X-Forwarded-Host': 'evil.example.net' } },
      { ...env, PUBLIC_ORIGIN: 'https://public.example.com' },
    );
    expect(((await discPublic.json()) as { resource: string }).resource).toBe(
      'https://public.example.com/mcp',
    );

    // 2. 注册机密客户端 (client_secret_post)
    const dcrRes = await fullApp.request(
      `${origin}/oauth/register`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Confidential Client',
          redirect_uris: ['https://app.example.com/cb'],
          token_endpoint_auth_method: 'client_secret_post',
        }),
      },
      env,
    );
    expect(dcrRes.status).toBe(201);
    const dcr = (await dcrRes.json()) as { client_id: string; client_secret: string };
    expect(dcr.client_secret.startsWith('cfoci_cs_')).toBe(true);

    // 3. /oauth/authorize 拒绝非本服务 resource 且响应携带完整防点击劫持安全头
    const verifier = randomBase64Url(48);
    const challenge = await sha256Base64Url(verifier);
    const badResourceRes = await fullApp.request(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('https://app.example.com/cb')}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent('https://evil.example.com/mcp')}`,
      { method: 'GET' },
      env,
    );
    expect(badResourceRes.status).toBe(400);
    expect(badResourceRes.headers.get('X-Frame-Options')).toBe('DENY');
    expect(badResourceRes.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(badResourceRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(badResourceRes.headers.get('Referrer-Policy')).toBe('no-referrer');

    // 合法 resource=/api/v1：GET 授权页必须含完整防点击劫持安全头
    const v1Resource = `${origin}/api/v1`;
    const authzGet = await fullApp.request(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('https://app.example.com/cb')}&scope=mcp:read&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent(v1Resource)}`,
      { method: 'GET' },
      env,
    );
    expect(authzGet.status).toBe(200);
    expect(authzGet.headers.get('X-Frame-Options')).toBe('DENY');
    expect(authzGet.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    const csrfCookie = extractCookie(authzGet, OAUTH_CSRF_COOKIE_NAME);
    const csrfToken = extractHiddenInput(await authzGet.text(), 'csrf_token');

    const authzPost = await fullApp.request(
      `${origin}/oauth/authorize`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          response_type: 'code',
          client_id: dcr.client_id,
          redirect_uri: 'https://app.example.com/cb',
          scope: 'mcp:read',
          granted_scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource: v1Resource,
          username: 'rootadmin',
          password: adminPassword,
          decision: 'approve',
        }).toString(),
      },
      env,
    );
    expect(authzPost.status).toBe(302);
    const authCode = new URL(authzPost.headers.get('location')!).searchParams.get('code')!;

    // /oauth/token 换票传入不一致的 resource (/mcp vs /api/v1) 必须被拒绝
    const mismatchRes = await fullApp.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          redirect_uri: 'https://app.example.com/cb',
          client_id: dcr.client_id,
          client_secret: dcr.client_secret,
          code_verifier: verifier,
          resource: `${origin}/mcp`,
        }).toString(),
      },
      env,
    );
    expect(mismatchRes.status).toBe(400);
    expect(((await mismatchRes.json()) as { error: string }).error).toBe('invalid_target');

    // 重新授权并签发绑定 aud=/api/v1 的令牌
    const authzGet2 = await fullApp.request(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('https://app.example.com/cb')}&scope=mcp:read&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent(v1Resource)}`,
      { method: 'GET' },
      env,
    );
    const csrfCookie2 = extractCookie(authzGet2, OAUTH_CSRF_COOKIE_NAME);
    const csrfToken2 = extractHiddenInput(await authzGet2.text(), 'csrf_token');
    const authzPost2 = await fullApp.request(
      `${origin}/oauth/authorize`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie2 },
        body: new URLSearchParams({
          csrf_token: csrfToken2,
          response_type: 'code',
          client_id: dcr.client_id,
          redirect_uri: 'https://app.example.com/cb',
          scope: 'mcp:read',
          granted_scope: 'mcp:read',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource: v1Resource,
          username: 'rootadmin',
          password: adminPassword,
          decision: 'approve',
        }).toString(),
      },
      env,
    );
    const authCode2 = new URL(authzPost2.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await fullApp.request(
      `${origin}/oauth/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode2,
          redirect_uri: 'https://app.example.com/cb',
          client_id: dcr.client_id,
          client_secret: dcr.client_secret,
          code_verifier: verifier,
          resource: v1Resource,
        }).toString(),
      },
      env,
    );
    expect(tokRes.status).toBe(200);
    const issued = (await tokRes.json()) as { access_token: string };

    // aud=/api/v1 的令牌访问 /api/v1/me 成功，但访问 /mcp 必须因 aud 不匹配返回 401
    expect(
      (
        await fullApp.request(
          `${origin}/api/v1/me`,
          { headers: { Authorization: `Bearer ${issued.access_token}` } },
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fullApp.request(
          `${origin}/mcp`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${issued.access_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
          },
          env,
        )
      ).status,
    ).toBe(401);

    // 4. 机密客户端 /oauth/revoke 缺少 client_secret 必须返回 401 且不得吊销令牌
    const unauthRevoke = await fullApp.request(
      `${origin}/oauth/revoke`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: issued.access_token }).toString(),
      },
      env,
    );
    expect(unauthRevoke.status).toBe(401);
    expect(
      (
        await fullApp.request(
          `${origin}/api/v1/me`,
          { headers: { Authorization: `Bearer ${issued.access_token}` } },
          env,
        )
      ).status,
    ).toBe(200);

    // 凭有效 client_id + client_secret 吊销成功
    const authRevoke = await fullApp.request(
      `${origin}/oauth/revoke`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: issued.access_token,
          client_id: dcr.client_id,
          client_secret: dcr.client_secret,
        }).toString(),
      },
      env,
    );
    expect(authRevoke.status).toBe(200);
    expect(
      (
        await fullApp.request(
          `${origin}/api/v1/me`,
          { headers: { Authorization: `Bearer ${issued.access_token}` } },
          env,
        )
      ).status,
    ).toBe(401);
  });

  it('M-P2-04 & M-P2-06 & M-P2-07: parseCookie 畸形编码不 500、限频补齐、Cron 清理过期键、TG Webhook 强校验与群聊发件人校验', async () => {
    // 1. parseCookie 畸形编码安全返回空串，/api/status 返回 200 而非 500
    expect(parseCookie('cfoci_session=%E0%A4%A', 'cfoci_session')).toBe('');
    const badCookieRes = await fullApp.request(
      'https://panel.example.com/api/status',
      { headers: { Cookie: 'cfoci_session=%E0%A4%A' } },
      env,
    );
    expect(badCookieRes.status).toBe(200);

    // 2. 登录按账号维度限频，轮换伪造 X-Forwarded-For 无法绕过
    for (let i = 0; i < 5; i++) {
      const failLogin = await fullApp.request(
        'https://panel.example.com/api/auth/login',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `198.51.100.${10 + i}`,
          },
          body: JSON.stringify({ username: 'victim_user', password: 'WrongPassword123' }),
        },
        env,
      );
      expect(failLogin.status).toBe(401);
    }
    const sixthLogin = await fullApp.request(
      'https://panel.example.com/api/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.99',
        },
        body: JSON.stringify({ username: 'victim_user', password: 'WrongPassword123' }),
      },
      env,
    );
    expect(sixthLogin.status).toBe(429);

    // 3. 历史明文 totp_secret 透明兼容 + /api/auth/danger-elevate 限频 429
    const legacyPlainSecret = generateTotpSecret();
    await db
      .prepare('UPDATE users SET totp_secret = ?, totp_enabled = 1, totp_last_counter = 0 WHERE id = ?')
      .bind(legacyPlainSecret, adminId)
      .run();
    await db.prepare("DELETE FROM rate_limits WHERE bucket_key LIKE 'totp%'").run();

    for (let i = 0; i < 5; i++) {
      const badElev = await fullApp.request(
        'https://panel.example.com/api/auth/danger-elevate',
        {
          method: 'POST',
          headers: {
            Cookie: adminCookie,
            'X-OCI-Tools': '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ code: '000000' }),
        },
        env,
      );
      expect(badElev.status).toBe(403);
    }
    const sixthElev = await fullApp.request(
      'https://panel.example.com/api/auth/danger-elevate',
      {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'X-OCI-Tools': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: await generateTotpCode(legacyPlainSecret) }),
      },
      env,
    );
    expect(sixthElev.status).toBe(429);

    // 清理限频后验证明文历史密钥仍可正常通过
    await db.prepare("DELETE FROM rate_limits WHERE bucket_key LIKE 'totp%'").run();
    const okElev = await fullApp.request(
      'https://panel.example.com/api/auth/danger-elevate',
      {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'X-OCI-Tools': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: await generateTotpCode(legacyPlainSecret) }),
      },
      env,
    );
    expect(okElev.status).toBe(200);
    await db
      .prepare("UPDATE users SET totp_secret = '', totp_enabled = 0 WHERE id = ?")
      .bind(adminId)
      .run();

    // 4. TG Webhook 注册加固（弱 Secret 拒绝、缺 Tier 2 拒绝、非 HTTPS / 非法路径 / 跨主机需 confirmCrossHost）
    const aHeaders = {
      Cookie: adminCookie,
      'X-OCI-Tools': '1',
      'Content-Type': 'application/json',
    };
    const weakSecRes = await fullApp.request(
      'https://panel.example.com/api/tgbot/config',
      {
        method: 'PUT',
        headers: aHeaders,
        body: JSON.stringify({
          enabled: true,
          mode: 'webhook',
          botToken: '123456:tg_test_token',
          webhookSecret: 'too-short',
          chatIds: ['778899'],
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(weakSecRes.status).toBe(422);

    const saveTg = await fullApp.request(
      'https://panel.example.com/api/tgbot/config',
      {
        method: 'PUT',
        headers: aHeaders,
        body: JSON.stringify({
          enabled: true,
          mode: 'webhook',
          botToken: '123456:tg_test_token',
          webhookSecret: 'valid_webhook_secret_token_2026',
          chatIds: ['778899'],
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(saveTg.status).toBe(200);

    // 清掉会话 password_verified_until，验证 /api/tgbot/register-webhook 强制要求 Tier 2
    await db.prepare('UPDATE sessions SET password_verified_until = 0').run();
    const noTier2Reg = await fullApp.request(
      'https://panel.example.com/api/tgbot/register-webhook',
      { method: 'POST', headers: aHeaders, body: JSON.stringify({}) },
      env,
    );
    expect(noTier2Reg.status).toBe(403);

    setOpsRuntimeOverrides({
      fetchImpl: async () => Response.json({ ok: true, result: true, description: 'ok' }),
    });

    // 非 https 拒绝
    const httpReg = await fullApp.request(
      'https://panel.example.com/api/tgbot/register-webhook',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          webhookUrl: 'http://panel.example.com/api/tgbot/webhook',
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(httpReg.status).toBe(422);

    // 非法路径拒绝
    const badPathReg = await fullApp.request(
      'https://panel.example.com/api/tgbot/register-webhook',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          webhookUrl: 'https://panel.example.com/evil-hook',
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(badPathReg.status).toBe(422);

    // 跨主机未显式 confirmCrossHost 拒绝，显式确认后通过
    const crossHostDeny = await fullApp.request(
      'https://panel.example.com/api/tgbot/register-webhook',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          webhookUrl: 'https://other.example.com/api/tgbot/webhook',
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(crossHostDeny.status).toBe(422);
    expect(((await crossHostDeny.json()) as { code: string }).code).toBe(
      'cross_host_webhook_confirm_required',
    );

    const crossHostOk = await fullApp.request(
      'https://panel.example.com/api/tgbot/register-webhook',
      {
        method: 'POST',
        headers: aHeaders,
        body: JSON.stringify({
          webhookUrl: 'https://other.example.com/api/tgbot/webhook',
          confirmCrossHost: true,
          admin_password: adminPassword,
        }),
      },
      env,
    );
    expect(crossHostOk.status).toBe(200);

    // 5. TG Webhook 失败路径 IP 限频 (15 次后 429)
    await db.prepare("DELETE FROM rate_limits WHERE bucket_key LIKE 'tgbot-webhook-fail:%'").run();
    for (let i = 0; i < 15; i++) {
      const badHook = await fullApp.request(
        'https://panel.example.com/api/tgbot/webhook',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
          },
          body: JSON.stringify({ message: { message_id: 1, chat: { id: 778899 }, text: '/status' } }),
        },
        env,
      );
      expect(badHook.status).toBe(403);
    }
    const throttledHook = await fullApp.request(
      'https://panel.example.com/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
        },
        body: JSON.stringify({ message: { message_id: 1, chat: { id: 778899 }, text: '/status' } }),
      },
      env,
    );
    expect(throttledHook.status).toBe(429);

    // 5b. 群聊回调发件人校验（M-P3-02）与确认执行更新 instances.lifecycle_state + 局部失效工作台缓存（M-P2-07）
    await db.prepare("DELETE FROM rate_limits WHERE bucket_key LIKE 'tgbot-webhook-fail:%'").run();
    const accRow = await db.prepare('SELECT id FROM accounts LIMIT 1').first<{ id: string }>();
    const tgInstId = 'ocid1.instance.oc1..tg_stop_target';
    await db
      .prepare(
        `INSERT OR REPLACE INTO instances (id, account_id, region, compartment_id, display_name, lifecycle_state, synced_at)
         VALUES (?, ?, 'ap-tokyo-1', 'ocid1.tenancy.oc1..bkf1', 'tg-demo-vm', 'RUNNING', ?)`,
      )
      .bind(tgInstId, accRow!.id, nowUnixSec())
      .run();
    await db
      .prepare(
        `INSERT OR REPLACE INTO workspace_snapshots (account_id, payload_json, synced_at, quota_synced_at, last_attempt_at, cooldown_until, sync_warning, sync_state)
         VALUES (?, '{"v":1,"dirty":false}', 1000, 1000, 1000, 9999999999999, '', 'fresh')`,
      )
      .bind(accRow!.id)
      .run();

    const pendingToken = 'tg_confirm_tok_01';
    const nowSec = nowUnixSec();
    await db
      .prepare(
        `INSERT OR REPLACE INTO tgbot_confirmations (token, chat_id, user_id, action, payload_json, status, expires_at, created_at)
         VALUES (?, '778899', '10001', 'SOFTSTOP', ?, 'pending', ?, ?)`,
      )
      .bind(pendingToken, JSON.stringify({ instanceId: tgInstId, instanceName: 'tg-demo-vm' }), nowSec + 60, nowSec)
      .run();

    const tgApiCalls: string[] = [];
    setOpsRuntimeOverrides({
      fetchImpl: async (input) => {
        const u = String(input);
        tgApiCalls.push(u);
        if (u.includes('api.telegram.org')) {
          return Response.json({ ok: true, result: true });
        }
        return Response.json({ id: tgInstId, lifecycleState: 'STOPPING' });
      },
    });

    // 非发起人 (99999 != 10001) 点击确认按钮必须被拒绝，且确认记录保持 pending、实例仍为 RUNNING
    const wrongSenderCb = await fullApp.request(
      'https://panel.example.com/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'valid_webhook_secret_token_2026',
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cq_wrong',
            from: { id: 99999 },
            message: { message_id: 10, chat: { id: 778899 } },
            data: `confirm:${pendingToken}`,
          },
        }),
      },
      env,
    );
    expect(wrongSenderCb.status).toBe(200);
    const instStillRunning = await db
      .prepare('SELECT lifecycle_state FROM instances WHERE id = ?')
      .bind(tgInstId)
      .first<{ lifecycle_state: string }>();
    expect(instStillRunning?.lifecycle_state).toBe('RUNNING');

    // 原始发起人 (10001) 点击确认按钮 → 执行 SOFTSTOP、更新实例状态为 STOPPING、并触发 invalidateWorkspace
    const rightSenderCb = await fullApp.request(
      'https://panel.example.com/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'valid_webhook_secret_token_2026',
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cq_right',
            from: { id: 10001 },
            message: { message_id: 10, chat: { id: 778899 } },
            data: `confirm:${pendingToken}`,
          },
        }),
      },
      env,
    );
    expect(rightSenderCb.status).toBe(200);
    const instAfterStop = await db
      .prepare('SELECT lifecycle_state FROM instances WHERE id = ?')
      .bind(tgInstId)
      .first<{ lifecycle_state: string }>();
    expect(instAfterStop?.lifecycle_state).toBe('STOPPING');
    const snapAfterTg = await db
      .prepare('SELECT cooldown_until, payload_json FROM workspace_snapshots WHERE account_id = ?')
      .bind(accRow!.id)
      .first<{ cooldown_until: number; payload_json: string }>();
    expect(snapAfterTg?.cooldown_until).toBe(0);
    expect(JSON.parse(snapAfterTg!.payload_json).dirty).toBe(true);
    expect(tgApiCalls.some((u) => u.includes('/instances/') && u.includes('action=SOFTSTOP'))).toBe(true);

    // 6. Cron 定时清理过期 oauth_codes 与 security.danger_elev:* 残留键
    const expiredAt = nowUnixSec() - 100;
    await db
      .prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, user_id, used, expires_at, created_at, resource)
         VALUES ('expired_code_hash', 'cid', 'https://app.example.com/cb', 'mcp:read', 'ch', ?, 0, ?, ?, '')`,
      )
      .bind(adminId, expiredAt, expiredAt - 60)
      .run();
    await setSetting(db, 'security.danger_elev:expired_sess', String(expiredAt), expiredAt);
    const tick = await runScheduledTick(env, { maxHuntsPerTick: 0, maxAutosPerTick: 0 });
    expect(tick.expiredOAuthCodesPurged).toBeGreaterThanOrEqual(1);
    expect(tick.expiredDangerElevPurged).toBeGreaterThanOrEqual(1);
    expect(await getSetting(db, 'security.danger_elev:expired_sess')).toBeNull();
  });
});
