-- CFOCI v3 L2 D1 工作台持久化快照缓存（幂等迁移）
-- 抵抗 Cloudflare Workers 无状态冷启动，支持跨实例冷却限流、429 退避与部分超时字段级保底。
-- 时间字段（synced_at / quota_synced_at / last_attempt_at / cooldown_until）均存储 Unix 毫秒时间戳（INTEGER）。

CREATE TABLE IF NOT EXISTS workspace_snapshots (
    account_id      TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    payload_json    TEXT NOT NULL DEFAULT '{}',
    synced_at       INTEGER NOT NULL DEFAULT 0,
    quota_synced_at INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER NOT NULL DEFAULT 0,
    cooldown_until  INTEGER NOT NULL DEFAULT 0,
    sync_warning    TEXT NOT NULL DEFAULT '',
    sync_state      TEXT NOT NULL DEFAULT 'fresh' CHECK (sync_state IN ('fresh', 'cached', 'partial', 'cooldown'))
);
