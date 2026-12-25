-- CFOCI v3 盲审整改增量迁移（100% 幂等 CREATE [UNIQUE] INDEX IF NOT EXISTS，与运行期 ensureSchema 零冲突）
-- 说明：
--   - jobs.locked_until、hunt_launch_names.token_minted_at、oauth_codes.resource 新库由 0001_init.sql / 0002_hunt_repeat.sql 建表，
--     存量旧库由 worker/src/db/schema.ts 的 ensureSchema 通过 PRAGMA table_info 幂等补列，避免与 D1 迁移发生 duplicate column name 冲突。
--   - idx_jobs_status_locked 依赖新增列 jobs.locked_until，由 worker/src/db/schema.ts 的 ensureSchema 在 ensureMissingColumns 补齐该列后自动幂等创建，
--     确保未升级过 jobs.locked_until 的存量旧库直接执行本迁移时绝不报 no such column: locked_until。
--   - 补齐其余热路径复合索引与 9 步救砖同实例原子互斥唯一部分索引，消除隐式全表 SCAN 与临时排序。

CREATE INDEX IF NOT EXISTS idx_accounts_created ON accounts(created_at ASC);
CREATE INDEX IF NOT EXISTS idx_accounts_alias_id ON accounts(alias ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_api_tokens_kind_created ON api_tokens(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_tokens_created ON api_tokens(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_instances_account_created ON instances(account_id, time_created DESC, display_name ASC);
CREATE INDEX IF NOT EXISTS idx_instances_created ON instances(time_created DESC, display_name ASC);
CREATE INDEX IF NOT EXISTS idx_instances_display_name ON instances(display_name ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_users_disabled ON users(disabled);
CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at ASC);
CREATE INDEX IF NOT EXISTS idx_passkey_user_created ON passkey_credentials(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hunt_created ON hunt_tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capacity_watches_created ON capacity_watches(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auto_tasks_created ON automation_tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auto_tasks_kind_created ON automation_tasks(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notify_channels_created ON notification_channels(created_at ASC);
CREATE INDEX IF NOT EXISTS idx_notify_channels_enabled_created ON notification_channels(enabled, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_rescue_instance ON jobs(instance_id) WHERE kind = 'instance.auto_rescue' AND status IN ('queued', 'running');
