-- 历史单向迁移（由 Cloudflare D1 `d1_migrations` 一次性追踪执行，切勿在新迁移中复刻重复列名子查询技巧）。
-- SQLite 不支持 ALTER TABLE ... ADD COLUMN IF NOT EXISTS，因此本历史迁移通过重建表为 v2 存量库补充 target_count 等列；
-- 运行期全新建库与缺列自补均由 worker/src/db/schema.ts 的 ensureSchema 幂等处理。
CREATE TABLE hunt_tasks_v3 (
    id                TEXT PRIMARY KEY,
    account_id        TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    region            TEXT NOT NULL,
    name              TEXT NOT NULL DEFAULT '',
    spec              TEXT NOT NULL,
    ads               TEXT NOT NULL DEFAULT '',
    state             TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('pending', 'running', 'paused', 'succeeded', 'failed', 'expired', 'cancelled')),
    attempts          INTEGER NOT NULL DEFAULT 0,
    interval_seconds  INTEGER NOT NULL DEFAULT 60,
    precheck_capacity INTEGER NOT NULL DEFAULT 1,
    last_class        TEXT NOT NULL DEFAULT '',
    last_error        TEXT NOT NULL DEFAULT '',
    last_ad           TEXT NOT NULL DEFAULT '',
    last_try_at       INTEGER NOT NULL DEFAULT 0,
    next_at           INTEGER NOT NULL DEFAULT 0,
    locked_until      INTEGER NOT NULL DEFAULT 0,
    instance_id       TEXT NOT NULL DEFAULT '',
    max_attempts      INTEGER NOT NULL DEFAULT 0,
    expires_at        INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    target_count INTEGER NOT NULL DEFAULT 1 CHECK (typeof(target_count) = 'integer' AND target_count BETWEEN 1 AND 20),
    succeeded_count INTEGER NOT NULL DEFAULT 0 CHECK (succeeded_count BETWEEN 0 AND target_count),
    created_instance_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(created_instance_ids) AND json_type(created_instance_ids) = 'array')
  );
INSERT INTO hunt_tasks_v3
SELECT id, account_id, region, name, spec, ads, state, attempts, interval_seconds,
       precheck_capacity, last_class, last_error, last_ad, last_try_at, next_at, locked_until,
       instance_id, max_attempts, expires_at, created_at, updated_at,
       target_count, succeeded_count, created_instance_ids
  FROM (SELECT *, 1 AS target_count, 0 AS succeeded_count, '[]' AS created_instance_ids FROM hunt_tasks);
DROP TABLE hunt_tasks;
ALTER TABLE hunt_tasks_v3 RENAME TO hunt_tasks;
CREATE INDEX IF NOT EXISTS idx_hunt_due ON hunt_tasks(state, next_at);
CREATE INDEX IF NOT EXISTS idx_hunt_account ON hunt_tasks(account_id);
DROP INDEX IF EXISTS idx_hunt_active_account;
CREATE INDEX IF NOT EXISTS idx_hunt_running ON hunt_tasks(state, account_id);
CREATE INDEX IF NOT EXISTS idx_instance_name ON instances(account_id, display_name);
CREATE TABLE IF NOT EXISTS hunt_launch_names (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    base_name TEXT NOT NULL,
    suffix INTEGER NOT NULL,
    display_name TEXT NOT NULL,
    retry_token TEXT NOT NULL DEFAULT '',
    token_minted_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, display_name),
    UNIQUE (task_id, ordinal)
  );
CREATE INDEX IF NOT EXISTS idx_hunt_suffix ON hunt_launch_names(account_id, base_name, suffix);
UPDATE hunt_tasks
   SET succeeded_count = 1,
       state = CASE WHEN target_count = 1 THEN 'succeeded' ELSE state END,
       created_instance_ids = CASE WHEN instance_id = '' THEN '[]' ELSE
         json_array(json_object('id', instance_id, 'displayName',
           COALESCE((SELECT NULLIF(display_name, '') FROM instances WHERE id = hunt_tasks.instance_id),
                    CASE WHEN json_valid(spec) THEN json_extract(spec, '$.displayName') END, name))) END
 WHERE succeeded_count = 0 AND (state = 'succeeded' OR instance_id != '');

-- 兼容启用新版本前已成功且本地实例缓存已清空的任务。
INSERT OR IGNORE INTO hunt_launch_names (account_id, task_id, ordinal, base_name, suffix, display_name)
SELECT t.account_id, t.id, j.key + 1, j.value ->> '$.displayName', 1, j.value ->> '$.displayName'
  FROM hunt_tasks t, json_each(t.created_instance_ids) j
 WHERE t.succeeded_count > 0 AND j.type = 'object' AND (j.value ->> '$.displayName') != '';
