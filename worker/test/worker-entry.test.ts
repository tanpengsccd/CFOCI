import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import rootPkg from '../../package.json';
import { app } from '../src/index';
import { resolveBuildInfo } from '../src/lib/buildInfo';
import type { Env } from '../src/types/env';

describe('Worker Entry Skeleton (/api/health & build metadata)', () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: ['DB'],
    });
    db = await mf.getD1Database('DB');
  });

  afterAll(async () => {
    await mf.dispose();
  });

  it('returns { ok: true, runtime: "cloudflare-workers", version, channel } and initializes D1 schema', async () => {
    const resp = await app.request(
      '/api/health',
      { method: 'GET' },
      { DB: db } as unknown as Env,
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      ok: boolean;
      runtime: string;
      version: string;
      channel: string;
      commit?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.runtime).toBe('cloudflare-workers');
    expect(body.version).toBe(rootPkg.version);
    expect(body.channel).toBe('stable');
    expect(body.commit).toBeUndefined();

    const tables = await db
      .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type = 'table' AND name = 'accounts'")
      .first<{ cnt: number }>();
    expect(tables?.cnt).toBe(1);
  });

  it('exposes beta channel and 7-char commit hash on /api/health and /api/status, omitting unknown commits', async () => {
    const betaEnv = {
      DB: db,
      APP_VERSION: '3.0.0',
      CFOCI_CHANNEL: 'beta',
      CFOCI_COMMIT_SHA: 'ABCDEF1234567890',
    } as unknown as Env;

    const healthResp = await app.request('/api/health', { method: 'GET' }, betaEnv);
    expect(healthResp.status).toBe(200);
    const health = (await healthResp.json()) as Record<string, unknown>;
    expect(health.version).toBe('3.0.0');
    expect(health.channel).toBe('beta');
    expect(health.commit).toBe('abcdef1');

    const statusResp = await app.request('/api/status', { method: 'GET' }, betaEnv);
    expect(statusResp.status).toBe(200);
    const status = (await statusResp.json()) as Record<string, unknown>;
    expect(status.version).toBe('3.0.0');
    expect(status.channel).toBe('beta');
    expect(status.commit).toBe('abcdef1');

    // WORKERS_CI_BRANCH=beta fallback & invalid/unknown commit omitted
    const ciInfo = resolveBuildInfo({
      WORKERS_CI_BRANCH: 'beta',
      WORKERS_CI_COMMIT_SHA: 'unknown',
    });
    expect(ciInfo).toEqual({
      version: rootPkg.version,
      channel: 'beta',
      commit: '',
    });

    // Prerelease semver auto-maps to beta channel
    const preInfo = resolveBuildInfo({ APP_VERSION: '3.1.0-beta.1' });
    expect(preInfo.channel).toBe('beta');
    expect(preInfo.version).toBe('3.1.0-beta.1');

    // Live Fix #3: 构建期注入（Cloudflare Workers Builds / Docker esbuild define）与运行期 env 覆盖优先级
    const buildBeta = resolveBuildInfo(
      {},
      { version: '3.0.0', channel: 'beta', commit: '144386795bb4ab2e3082760a4825571c2ec3dace' },
    );
    expect(buildBeta).toEqual({
      version: '3.0.0',
      channel: 'beta',
      commit: '1443867',
    });

    const buildMain = resolveBuildInfo(
      { WORKERS_CI_BRANCH: 'main', WORKERS_CI_COMMIT_SHA: 'cb77e8ad257b6bee0da25f37c765270e248c8930' },
      { version: '3.0.0', channel: 'beta', commit: '1443867' },
    );
    expect(buildMain).toEqual({
      version: '3.0.0',
      channel: 'stable',
      commit: 'cb77e8a',
    });

    const envOverride = resolveBuildInfo(
      { CFOCI_CHANNEL: 'stable', CFOCI_COMMIT_SHA: 'abc1234567' },
      { version: '3.0.0', channel: 'beta', commit: '1443867' },
    );
    expect(envOverride).toEqual({
      version: '3.0.0',
      channel: 'stable',
      commit: 'abc1234',
    });
  });
});
