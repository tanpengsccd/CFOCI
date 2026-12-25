-- CFOCI v3 盲审整改增量迁移（单向执行，由 Cloudflare D1 `d1_migrations` 追踪；运行期缺列幂等自补由 `ensureSchema` 负责）
-- 1. 预置 Stage 2 所需的 3 个新列：
--    - jobs.locked_until（自动救砖 DO Alarm + Cron 双驱动租约锁）
--    - hunt_launch_names.token_minted_at（抢机 LaunchUncertain 24h retry_token 时效检查）
--    - oauth_codes.resource（OAuth 2.1 RFC 8707 资源受众强绑定）
-- 2. 补齐热路径复合索引，消除隐式全表 SCAN 与临时排序。

ALTER TABLE jobs ADD COLUMN locked_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hunt_launch_names ADD COLUMN token_minted_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE oauth_codes ADD COLUMN resource TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_accounts_created ON accounts(created_at ASC);
CREATE INDEX IF NOT EXISTS idx_accounts_alias_id ON accounts(alias ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_api_tokens_kind_created ON api_tokens(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_tokens_created ON api_tokens(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_instances_account_created ON instances(account_id, time_created DESC, display_name ASC);
CREATE INDEX IF NOT EXISTS idx_instances_created ON instances(time_created DESC, display_name ASC);
CREATE INDEX IF NOT EXISTS idx_instances_display_name ON instances(display_name ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_users_disabled ON users(disabled);
CREATE INDEX IF NOT EXISTS idx_passkey_user_created ON passkey_credentials(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hunt_created ON hunt_tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auto_tasks_created ON automation_tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notify_channels_created ON notification_channels(created_at ASC);
CREATE INDEX IF NOT EXISTS idx_jobs_status_locked ON jobs(status, locked_until);
