import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';
import { CryptoBox } from '../src/crypto/cryptobox';
import { app } from '../src/index';
import type { Env } from '../src/types/env';

// 固定样本由更名前的 v2 实现生成，防止新旧代码一起改变导致假阳性。
const passphrase = 'demo_token_placeholder';
const ciphertext = 'v2.9eDrKKG9klNCsbRmXn_XiA.Jbrl6n-li3_5d2FE.6TMWXJFLMJ6Jfx-k6MsuQLr5sVlDiA';
const backup = {
  "version": 2,
  "format": "cf-oci-backup-v2",
  "kdf": "pbkdf2-sha256",
  "iterations": 100000,
  "salt": "yOh8UvODBEXAkZTpRIUIUw==",
  "iv": "kjDfRn4ZBYXOjUiO",
  "ciphertext": "cnlVl60b8BVVycQyNLV2Imp6w8dYPzpfiF4yO92o3nTtkbVod7y40pyTRFwrAokYlRk8m8jpyXKE4p/vfNoZdIKjHOdKt0Sw1zLMbSGhzZhSktuFyO8M/2WRiaNmYrCVxSul5nTe1408vXe6HjjBJdvKnfqip4733DqaHKs8yludcKyJG537C9FcPnEXbzCu2ykQNcGpNOgCBqp2x5foDMyvAQhE21oB6QoKOwt89eORPzqOpeG8N0AVvBBT/TN3tCVud/rxKPG+8vodNB043gU=",
  "checksum": "4df165b59dd41604f654bdf8e9f5197ab8ca6ca99cb29b7b433f994b9ed283f8",
  "exportedAt": "2026-12-22T07:54:17.471Z"
};

it('按优先级解析新旧密钥并解密历史密文', async () => {
  for (const env of [
    { ENCRYPTION_SECRET: passphrase, CFOCI_MASTER_KEY: 'other' },
    { CFOCI_MASTER_KEY: passphrase, CF_OCI_MASTER_KEY: 'other' },
    { CF_OCI_MASTER_KEY: passphrase, KEY_SECRET: 'other' },
    { KEY_SECRET: passphrase },
  ]) {
    expect(await (await CryptoBox.resolve(env)).decrypt(ciphertext, 'test')).toBe('legacy');
  }
});

it('兼容历史会话与备份，预检不写入，恢复后登出清除所有 Cookie', async () => {
  const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
  try {
    const env = { DB: await mf.getD1Database('DB') } as unknown as Env;
    const credentials = { username: 'admin', password: crypto.randomUUID() };
    let cookie = '';
    const send = (path: string, body?: unknown) => app.request('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: cookie, 'X-OCI-Tools': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, env);
    expect((await send('setup', credentials)).status).toBe(201);
    const login = await send('auth/login', credentials);
    const issued = login.headers.get('set-cookie')!.split(';')[0]!;
    expect(issued).toMatch(/^cfoci_session=.+/);
    const names = ['cfoci_session', 'cf_oci_session', 'cf-oci-session', 'oci_session'];
    for (const name of names) {
      cookie = issued.replace('cfoci_session', name);
      expect((await send('accounts')).status).toBe(200);
    }
    const args = { backup, passphrase, mode: 'replace' };
    const readSetting = () => env.DB.prepare("SELECT value FROM settings WHERE key='demo_test'").first('value');
    expect((await send('backup/import/dry-run', args)).status).toBe(200);
    expect(await readSetting()).toBeNull();
    expect((await send('backup/import/restore', {
      ...args, confirmPhrase: 'RESTORE', admin_password: credentials.password,
    })).status).toBe(200);
    expect(await readSetting()).toBe('ok');
    const logout = await send('auth/logout', {});
    for (const name of names) {
      expect((logout.headers.get('set-cookie') ?? '').split(/,\s*/).some(v => v.startsWith(name + '=;') && v.includes('Max-Age=0'))).toBe(true);
    }
    expect((await send('accounts')).status).toBe(401);
  } finally {
    await mf.dispose();
  }
});

it('stdio 识别两代变量并优先使用当前配置', async () => {
  const bridge = '../../scripts/mcp-stdio-bridge.mjs';
  const { parseBridgeConfig } = await import(bridge);
  const legacy = { CF_OCI_URL: 'https://old.example.com', CF_OCI_API_TOKEN: passphrase, CF_OCI_MCP_TIMEOUT_MS: '1234' };
  expect(parseBridgeConfig([], legacy)).toMatchObject({ timeoutMs: 1234, sites: [{ token: passphrase }] });
  const current = { ...legacy, CFOCI_URL: 'https://example.com', CFOCI_API_TOKEN: 'new', CFOCI_MCP_TIMEOUT_MS: '5000' };
  expect(parseBridgeConfig([], current)).toMatchObject({ timeoutMs: 5000, sites: [{ token: 'new', baseUrl: current.CFOCI_URL }] });
  const sites = JSON.stringify([{ url: current.CFOCI_URL, token: passphrase }]);
  expect(parseBridgeConfig([], { CF_OCI_SITES: sites })).toEqual(parseBridgeConfig([], { CFOCI_SITES: sites }));
});

it('部署、文档和已构建的前端不显示旧品牌', () => {
  const files = ['wrangler.toml', 'Dockerfile', 'docker-compose.yml', 'package.json', 'package-lock.json',
    'web/package.json', 'web/package-lock.json', 'web/README.md', 'README.md', 'README.en.md', 'API.md', 'AGENTS.md',
    ...readdirSync('docs').filter(f => f.endsWith('.md')).map(f => 'docs/' + f),
    ...readdirSync('.github/workflows').map(f => '.github/workflows/' + f)];
  if (existsSync('dist/index.html')) {
    files.push(...readdirSync('dist', { recursive: true, encoding: 'utf8' })
      .filter(f => /\.(js|css|html)$/.test(f)).map(f => 'dist/' + f));
  }
  for (const file of files) {
    expect(readFileSync(file, 'utf8'), file).not.toMatch(/CF-OCI|tanpengsccd\/cf-oci/);
  }
});
