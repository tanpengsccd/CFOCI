import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { ensureSchema } from '../src/db';
import { computeOciKeyFingerprint } from '../src/oci';
import { createOpsApp } from '../src/routes/registerOpsRoutes';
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

function extractCookie(resp: Response): string {
  const setCookie = resp.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(/cfoci_session=[^;]+/);
  return match ? match[0] : '';
}

describe('Ops Notifications, TG Bot Pure Webhook & Anti-Replay, and PBKDF2 Encrypted Backup/Restore', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;
  let cookie: string;
  let accountId: string;
  const app = createOpsApp();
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
      ENCRYPTION_SECRET: 'test-master-secret-ops-tg-backup',
    };

    await app.request(
      '/api/setup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    const loginResp = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
      },
      env,
    );
    cookie = extractCookie(loginResp);

    const accResp = await app.request(
      '/api/accounts',
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alias: 'Backup-Acc',
          code: 'BKP',
          tenancyOcid: 'ocid1.tenancy.oc1..bkp1',
          userOcid: 'ocid1.user.oc1..bkp1',
          fingerprint: rsa.fingerprint,
          privateKeyPem: rsa.pem,
          defaultRegion: 'ap-tokyo-1',
          skipCheck: true,
        }),
      },
      env,
    );
    accountId = ((await accResp.json()) as { account: { id: string } }).account.id;

    await db
      .prepare(
        `INSERT INTO instances (id, account_id, region, compartment_id, display_name, availability_domain, shape, lifecycle_state, public_ip, private_ip, vnic_id, subnet_id, time_created, synced_at)
         VALUES ('ocid1.instance.oc1..tg1', ?, 'ap-tokyo-1', 'ocid1.tenancy.oc1..bkp1', 'tokyo-node', 'AD-1', 'VM.Standard.A1.Flex', 'RUNNING', '198.51.100.77', '10.0.0.77', 'vnic-tg1', 'subnet-tg1', 1760000000, 1760000000)`,
      )
      .bind(accountId)
      .run();
  });

  afterEach(() => {
    resetOpsRuntimeOverrides();
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('supports multi-channel notification CRUD, secret masking, and draft test', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    const eventsRes = await app.request('/api/notifications/events', { headers }, env);
    const { events } = await eventsRes.json() as { events: Array<{ key: string }> };
    expect(events.map(e => e.key)).toEqual(expect.arrayContaining([
      'ip_rotate.succeeded', 'ip_rotate.failed', 'resize.succeeded', 'resize.failed', 'quota.exceeded',
    ]));
    let webhookHit = 0;

    setOpsRuntimeOverrides({
      fetchImpl: async () => {
        webhookHit++;
        return Response.json({ ok: true });
      },
    });

    const draftTest = await app.request(
      '/api/notifications/test',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'feishu',
          name: 'Feishu Alert',
          config: { webhook: 'https://example.com/feishu-hook' },
        }),
      },
      env,
    );
    expect(draftTest.status).toBe(200);
    expect(((await draftTest.json()) as { ok: boolean }).ok).toBe(true);
    expect(webhookHit).toBe(1);

    const createCh = await app.request(
      '/api/notifications/channels',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'bark',
          name: 'My Bark',
          config: { url: 'https://example.com/bark-secret-key-123456', group: 'OCI' },
          events: ['hunt.succeeded'],
        }),
      },
      env,
    );
    expect(createCh.status).toBe(201);
    const ch = (await createCh.json()) as { id: string; config: { url: string } };
    expect(ch.config.url).toContain('••••••••');
    expect(ch.config.url).not.toContain('bark-secret-key');
  });

  it('hard-blocks enabling TG Bot without token/chatIds, registers webhook, and enforces 60s anti-replay confirmation', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };

    // 1. Enabling without Bot Token is hard-blocked 422 (mirroring frontend LockedControlGuard)
    const noToken = await app.request(
      '/api/tgbot/config',
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          enabled: true,
          mode: 'webhook',
          chatIds: ['123456'],
          dailyReportEnabled: false,
          dailyReportHour: 9,
          dailyReportTimezone: 'Asia/Shanghai',
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(noToken.status).toBe(422);

    // 2. Enabling daily report without chatIds is also hard-blocked 422
    const noChats = await app.request(
      '/api/tgbot/config',
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          enabled: false,
          mode: 'webhook',
          botToken: '123456:demo_tg_token_placeholder',
          chatIds: [],
          dailyReportEnabled: true,
          dailyReportHour: 9,
          dailyReportTimezone: 'Asia/Shanghai',
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(noChats.status).toBe(422);

    // 3. Save valid pure webhook config
    const saveOk = await app.request(
      '/api/tgbot/config',
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          enabled: true,
          mode: 'webhook',
          botToken: '123456:demo_tg_token_placeholder',
          webhookSecret: 'super-secret-webhook-token',
          chatIds: ['99887766'],
          dailyReportEnabled: true,
          dailyReportHour: 9,
          dailyReportTimezone: 'Asia/Shanghai',
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(saveOk.status).toBe(200);

    let setWebhookPayload: Record<string, unknown> | null = null;
    const sentMessages: Array<Record<string, unknown>> = [];
    let changeIpCalls = 0;

    setOpsRuntimeOverrides({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/setWebhook')) {
          setWebhookPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return Response.json({ ok: true, result: true, description: 'Webhook was set' });
        }
        if (url.includes('/sendMessage')) {
          sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        if (url.includes('/answerCallbackQuery')) {
          return Response.json({ ok: true, result: true });
        }
        // OCI change-ip mocks
        if (url.includes('/vnicAttachments')) {
          return Response.json([{ id: 'va-tg', vnicId: 'vnic-tg1', lifecycleState: 'ATTACHED' }]);
        }
        if (url.includes('/privateIps')) {
          return Response.json([{ id: 'pip-tg1', ipAddress: '10.0.0.77', isPrimary: true }]);
        }
        if (url.includes('/publicIps/actions/getByPrivateIpId')) {
          return Response.json({ id: 'pub-tg-old', ipAddress: '198.51.100.77', lifetime: 'EPHEMERAL' });
        }
        if (url.includes('/publicIps/pub-tg-old') && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (url.includes('/publicIps') && method === 'POST') {
          changeIpCalls++;
          return Response.json({ id: 'pub-tg-new', ipAddress: '203.0.113.99', lifetime: 'EPHEMERAL' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // 4. Register webhook binds secret_token
    const regResp = await app.request(
      'https://panel.example.com/api/tgbot/register-webhook',
      { method: 'POST', headers, body: JSON.stringify({}) },
      env,
    );
    expect(regResp.status).toBe(200);
    expect(setWebhookPayload).toMatchObject({
      url: 'https://panel.example.com/api/tgbot/webhook',
      secret_token: 'super-secret-webhook-token',
    });

    // 5. Daily report test endpoint returns { ok: true, sent: 1 }
    const reportResp = await app.request(
      '/api/tgbot/daily-report/test',
      { method: 'POST', headers },
      env,
    );
    expect(reportResp.status).toBe(200);
    expect(await reportResp.json()).toMatchObject({ ok: true, sent: 1 });

    // 6. Webhook rejects wrong secret with 403
    const badSec = await app.request(
      '/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
        },
        body: JSON.stringify({ message: { message_id: 1, chat: { id: 99887766 }, text: '/status' } }),
      },
      env,
    );
    expect(badSec.status).toBe(403);

    // 7. Webhook /ip triggers confirmation inline keyboard, first confirm executes, replay is blocked!
    const ipCmd = await app.request(
      '/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
        },
        body: JSON.stringify({
          message: { message_id: 2, chat: { id: 99887766 }, text: '/ip tokyo-node' },
        }),
      },
      env,
    );
    expect(ipCmd.status).toBe(200);

    const lastMsg = sentMessages[sentMessages.length - 1] as {
      reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    const confirmData = lastMsg.reply_markup!.inline_keyboard[0]![0]!.callback_data;
    expect(confirmData.startsWith('confirm:')).toBe(true);

    // First click executes change_ip
    const firstClick = await app.request(
      '/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cq-1',
            from: { id: 99887766 },
            message: { message_id: 2, chat: { id: 99887766 } },
            data: confirmData,
          },
        }),
      },
      env,
    );
    expect(firstClick.status).toBe(200);
    expect(changeIpCalls).toBe(1);

    // Replay click must NOT re-execute change_ip
    const replayClick = await app.request(
      '/api/tgbot/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'super-secret-webhook-token',
        },
        body: JSON.stringify({
          callback_query: {
            id: 'cq-2',
            from: { id: 99887766 },
            message: { message_id: 2, chat: { id: 99887766 } },
            data: confirmData,
          },
        }),
      },
      env,
    );
    expect(replayClick.status).toBe(200);
    expect(changeIpCalls).toBe(1);

    // Verify tgbot audit entry written with actor_kind='tgbot'
    const tgAudit = await db
      .prepare("SELECT action, actor_kind FROM audit_logs WHERE actor_kind = 'tgbot'")
      .first<{ action: string; actor_kind: string }>();
    expect(tgAudit?.actor_kind).toBe('tgbot');
    expect(tgAudit?.action).toBe('tgbot_change_ip');
  });

  it('exports PBKDF2-AES-256-GCM backup, runs dry-run conflicts, and restores while preserving active admin session', async () => {
    const headers = { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' };
    const passphrase = 'BackupPassphrase#2026!';

    // 1. Weak passphrase (< 12) rejected with 422
    const weakExport = await app.request(
      '/api/backup/export',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          passphrase: 'short',
          includeAuditLogs: false,
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(weakExport.status).toBe(422);

    // 2. Valid export contains zero plaintext PEM / botToken
    const expResp = await app.request(
      '/api/backup/export',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          passphrase,
          includeAuditLogs: true,
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(expResp.status).toBe(200);
    const envelopeText = await expResp.text();
    expect(envelopeText).not.toContain('BEGIN PRIVATE KEY');
    expect(envelopeText).not.toContain('demo_tg_token_placeholder');
    const envelope = JSON.parse(envelopeText) as Record<string, unknown>;
    expect(envelope.format).toBe('cfoci-backup-v2');
    expect(envelope.kdf).toBe('pbkdf2-sha256');

    // 3. Dry-run returns structured counts and conflicts
    const dryResp = await app.request(
      '/api/backup/import/dry-run',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ backup: envelope, passphrase, mode: 'replace' }),
      },
      env,
    );
    expect(dryResp.status).toBe(200);
    const dryData = (await dryResp.json()) as {
      ok: boolean;
      counts: { accounts: number };
      conflicts: Array<{ entity: string; key: string; action: string }>;
    };
    expect(dryData.ok).toBe(true);
    expect(dryData.counts.accounts).toBe(1);
    expect(dryData.conflicts.some((c) => c.entity === 'account' && c.action === 'replace')).toBe(true);

    // 4. Restore without RESTORE confirmPhrase is blocked 422
    const badConfirm = await app.request(
      '/api/backup/import/restore',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          backup: envelope,
          passphrase,
          mode: 'replace',
          confirmPhrase: 'WRONG',
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(badConfirm.status).toBe(422);
    expect(((await badConfirm.json()) as { code: string }).code).toBe('confirm_phrase_mismatch');

    // 5. Full replace restore succeeds AND keeps current admin session valid (Tier 0 anti-self-lockout)
    const restoreResp = await app.request(
      '/api/backup/import/restore',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          backup: envelope,
          passphrase,
          mode: 'replace',
          confirmPhrase: 'RESTORE',
          admin_password: 'AdminPassword123!',
        }),
      },
      env,
    );
    expect(restoreResp.status).toBe(200);
    const restoreData = (await restoreResp.json()) as { ok: boolean; restored: { accounts: number } };
    expect(restoreData.ok).toBe(true);
    expect(restoreData.restored.accounts).toBe(1);

    // Current admin cookie still works!
    const meStillOk = await app.request('/api/auth/me', { headers: { Cookie: cookie } }, env);
    expect(meStillOk.status).toBe(200);
    expect(((await meStillOk.json()) as { username: string }).username).toBe('admin');
  });
});
