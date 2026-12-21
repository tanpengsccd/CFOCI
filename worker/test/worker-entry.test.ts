import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { app } from '../src/index';
import type { Env } from '../src/types/env';

describe('Worker Entry Skeleton (/api/health)', () => {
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

  it('returns { ok: true, runtime: "cloudflare-workers" } and initializes D1 schema', async () => {
    const resp = await app.request(
      '/api/health',
      { method: 'GET' },
      { DB: db } as unknown as Env,
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { ok: boolean; runtime: string; version: string };
    expect(body.ok).toBe(true);
    expect(body.runtime).toBe('cloudflare-workers');

    const tables = await db
      .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type = 'table' AND name = 'accounts'")
      .first<{ cnt: number }>();
    expect(tables?.cnt).toBe(1);
  });
});
