const HUNT_COLUMNS = [
  `target_count INTEGER NOT NULL DEFAULT 1 CHECK (typeof(target_count) = 'integer' AND target_count BETWEEN 1 AND 20)`,
  `succeeded_count INTEGER NOT NULL DEFAULT 0 CHECK (succeeded_count BETWEEN 0 AND target_count)`,
  `created_instance_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(created_instance_ids) AND json_type(created_instance_ids) = 'array')`,
] as const;

const WORKSPACE_SNAPSHOT_COLUMNS = [
  `payload_json TEXT NOT NULL DEFAULT '{}'`,
  `synced_at INTEGER NOT NULL DEFAULT 0`,
  `quota_synced_at INTEGER NOT NULL DEFAULT 0`,
  `last_attempt_at INTEGER NOT NULL DEFAULT 0`,
  `cooldown_until INTEGER NOT NULL DEFAULT 0`,
  `sync_warning TEXT NOT NULL DEFAULT ''`,
  `sync_state TEXT NOT NULL DEFAULT 'fresh' CHECK (sync_state IN ('fresh', 'cached', 'partial', 'cooldown'))`,
] as const;

const JOBS_EXTRA_COLUMNS = [
  `locked_until INTEGER NOT NULL DEFAULT 0`,
  `updated_at INTEGER`,
] as const;

const HUNT_LAUNCH_NAME_EXTRA_COLUMNS = [
  `token_minted_at INTEGER NOT NULL DEFAULT 0`,
] as const;

const OAUTH_CODE_EXTRA_COLUMNS = [
  `resource TEXT NOT NULL DEFAULT ''`,
] as const;

/**
 * D1 初始化与增量迁移同步，已有库仅补缺列。
 * 仅在初始化完成后于 WeakSet 记录已完成标志，绝不在多请求间共享在途 db.batch Promise（遵循 Workers I/O 隔离）。
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id                TEXT PRIMARY KEY,
    username          TEXT NOT NULL UNIQUE,
    password_hash     TEXT NOT NULL,
    totp_secret       TEXT NOT NULL DEFAULT '',
    totp_enabled      INTEGER NOT NULL DEFAULT 0,
    totp_last_counter INTEGER NOT NULL DEFAULT 0,
    role              TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'viewer')),
    disabled          INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_disabled ON users(disabled)`,
  `CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at ASC)`,

  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash              TEXT PRIMARY KEY,
    user_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    totp_verified           INTEGER NOT NULL DEFAULT 0,
    password_verified_until INTEGER NOT NULL DEFAULT 0,
    ip                      TEXT NOT NULL DEFAULT '',
    user_agent              TEXT NOT NULL DEFAULT '',
    created_at              INTEGER NOT NULL,
    expires_at              INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,

  `CREATE TABLE IF NOT EXISTS accounts (
    id                     TEXT PRIMARY KEY,
    alias                  TEXT NOT NULL,
    code                   TEXT NOT NULL UNIQUE,
    color_index            INTEGER NOT NULL,
    tenancy_ocid           TEXT NOT NULL UNIQUE,
    user_ocid              TEXT NOT NULL,
    fingerprint            TEXT NOT NULL,
    key_ciphertext         TEXT NOT NULL,
    key_nonce              TEXT NOT NULL DEFAULT '',
    default_region         TEXT NOT NULL,
    compartment_ocid       TEXT NOT NULL DEFAULT '',
    enabled                INTEGER NOT NULL DEFAULT 1,
    status                 TEXT NOT NULL DEFAULT 'unchecked' CHECK (status IN ('unchecked', 'ok', 'error')),
    status_message         TEXT NOT NULL DEFAULT '',
    last_checked_at        INTEGER,
    subscribed_regions     TEXT NOT NULL DEFAULT '',
    home_region            TEXT NOT NULL DEFAULT '',
    email                  TEXT NOT NULL DEFAULT '',
    tenancy_name           TEXT NOT NULL DEFAULT '',
    payment_model          TEXT NOT NULL DEFAULT '',
    subscription_state     TEXT NOT NULL DEFAULT '',
    subscription_starts_at INTEGER,
    subscription_ends_at   INTEGER,
    perm_summary           TEXT NOT NULL DEFAULT '',
    perm_report            TEXT NOT NULL DEFAULT '',
    created_at             INTEGER NOT NULL,
    updated_at             INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_created ON accounts(created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_alias_id ON accounts(alias ASC, id ASC)`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT NOT NULL DEFAULT '',
    actor_kind TEXT NOT NULL DEFAULT 'session',
    token_id   TEXT NOT NULL DEFAULT '',
    action     TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    target     TEXT NOT NULL DEFAULT '',
    detail     TEXT NOT NULL DEFAULT '',
    ip         TEXT NOT NULL DEFAULT '',
    result     TEXT NOT NULL DEFAULT 'ok' CHECK (result IN ('ok', 'fail')),
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_account ON audit_logs(account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_action_id ON audit_logs(action, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_actor_kind ON audit_logs(actor_kind, id DESC)`,

  `CREATE TABLE IF NOT EXISTS instances (
    id                  TEXT PRIMARY KEY,
    account_id          TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    region              TEXT NOT NULL,
    compartment_id      TEXT NOT NULL DEFAULT '',
    display_name        TEXT NOT NULL DEFAULT '',
    availability_domain TEXT NOT NULL DEFAULT '',
    fault_domain        TEXT NOT NULL DEFAULT '',
    shape               TEXT NOT NULL DEFAULT '',
    ocpus               REAL NOT NULL DEFAULT 0,
    memory_gb           REAL NOT NULL DEFAULT 0,
    baseline_ocpu       TEXT NOT NULL DEFAULT '',
    lifecycle_state     TEXT NOT NULL DEFAULT '',
    image_id            TEXT NOT NULL DEFAULT '',
    image_os            TEXT NOT NULL DEFAULT '',
    public_ip           TEXT NOT NULL DEFAULT '',
    private_ip          TEXT NOT NULL DEFAULT '',
    ipv6                TEXT NOT NULL DEFAULT '',
    secondary_ipv4      TEXT NOT NULL DEFAULT '',
    secondary_ipv6      TEXT NOT NULL DEFAULT '',
    vnic_id             TEXT NOT NULL DEFAULT '',
    subnet_id           TEXT NOT NULL DEFAULT '',
    boot_volume_id      TEXT NOT NULL DEFAULT '',
    boot_volume_gb      INTEGER NOT NULL DEFAULT 0,
    boot_volume_vpus    INTEGER NOT NULL DEFAULT 0,
    time_created        INTEGER NOT NULL DEFAULT 0,
    running_since       INTEGER,
    synced_at           INTEGER NOT NULL DEFAULT 0,
    last_error          TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_instances_account ON instances(account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_instances_region ON instances(region)`,
  `CREATE INDEX IF NOT EXISTS idx_instances_state ON instances(lifecycle_state)`,
  `CREATE INDEX IF NOT EXISTS idx_instances_boot_volume ON instances(boot_volume_id)`,
  `CREATE INDEX IF NOT EXISTS idx_instances_account_created ON instances(account_id, time_created DESC, display_name ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_instances_created ON instances(time_created DESC, display_name ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_instances_display_name ON instances(display_name ASC, id ASC)`,

  `CREATE TABLE IF NOT EXISTS instance_notes (
    instance_id TEXT PRIMARY KEY,
    note        TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS notification_channels (
    id           TEXT PRIMARY KEY,
    kind         TEXT NOT NULL,
    name         TEXT NOT NULL,
    config       TEXT NOT NULL DEFAULT '{}',
    events       TEXT NOT NULL DEFAULT '[]',
    enabled      INTEGER NOT NULL DEFAULT 1,
    last_error   TEXT NOT NULL DEFAULT '',
    last_sent_at INTEGER,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notify_channels_created ON notification_channels(created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_notify_channels_enabled_created ON notification_channels(enabled, created_at ASC)`,

  `CREATE TABLE IF NOT EXISTS hunt_tasks (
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
    ${HUNT_COLUMNS.join(',\n    ')}
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hunt_due ON hunt_tasks(state, next_at)`,
  `CREATE INDEX IF NOT EXISTS idx_hunt_account ON hunt_tasks(account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_hunt_created ON hunt_tasks(created_at DESC)`,
  `DROP INDEX IF EXISTS idx_hunt_active_account`,
  `CREATE INDEX IF NOT EXISTS idx_hunt_running ON hunt_tasks(state, account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_instance_name ON instances(account_id, display_name)`,
  `CREATE TABLE IF NOT EXISTS hunt_launch_names (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_hunt_suffix ON hunt_launch_names(account_id, base_name, suffix)`,

  `CREATE TABLE IF NOT EXISTS capacity_watches (
    id                  TEXT PRIMARY KEY,
    account_id          TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    region              TEXT NOT NULL,
    availability_domain TEXT NOT NULL,
    shape               TEXT NOT NULL,
    ocpus               REAL NOT NULL DEFAULT 0,
    memory_gb           REAL NOT NULL DEFAULT 0,
    enabled             INTEGER NOT NULL DEFAULT 1,
    last_status         TEXT NOT NULL DEFAULT '',
    last_count          INTEGER NOT NULL DEFAULT 0,
    last_error          TEXT NOT NULL DEFAULT '',
    last_checked_at     INTEGER NOT NULL DEFAULT 0,
    last_changed_at     INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    UNIQUE(account_id, availability_domain, shape, ocpus, memory_gb)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_capacity_enabled ON capacity_watches(enabled, last_checked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_capacity_watches_created ON capacity_watches(created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS jobs (
    id           TEXT PRIMARY KEY,
    kind         TEXT NOT NULL,
    title        TEXT NOT NULL,
    account_id   TEXT NOT NULL DEFAULT '',
    instance_id  TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL,
    progress     INTEGER NOT NULL DEFAULT 0,
    steps        TEXT NOT NULL DEFAULT '[]',
    summary      TEXT NOT NULL DEFAULT '',
    error        TEXT NOT NULL DEFAULT '',
    result       TEXT,
    locked_until INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    started_at   INTEGER,
    finished_at  INTEGER,
    updated_at   INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_rescue_instance ON jobs(instance_id) WHERE kind = 'instance.auto_rescue' AND status IN ('queued', 'running')`,

  `CREATE TABLE IF NOT EXISTS automation_tasks (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('ip_rotate', 'resize')),
    account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    region        TEXT NOT NULL,
    instance_id   TEXT NOT NULL DEFAULT '',
    instance_name TEXT NOT NULL DEFAULT '',
    state         TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'paused', 'succeeded', 'failed')),
    spec_json     TEXT NOT NULL DEFAULT '{}',
    interval_sec  INTEGER NOT NULL DEFAULT 60,
    attempts      INTEGER NOT NULL DEFAULT 0,
    last_ip       TEXT NOT NULL DEFAULT '',
    last_message  TEXT NOT NULL DEFAULT '',
    last_error    TEXT NOT NULL DEFAULT '',
    next_run_at   INTEGER NOT NULL DEFAULT 0,
    locked_until  INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auto_tasks_due ON automation_tasks(state, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_auto_tasks_acc ON automation_tasks(account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_auto_tasks_created ON automation_tasks(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_auto_tasks_kind_created ON automation_tasks(kind, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS api_tokens (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    kind         TEXT NOT NULL DEFAULT 'static' CHECK (kind IN ('static', 'oauth')),
    scope        TEXT NOT NULL DEFAULT 'read' CHECK (scope IN ('read', 'full')),
    account_ids  TEXT NOT NULL DEFAULT '[]',
    client_id    TEXT NOT NULL DEFAULT '',
    expires_at   INTEGER,
    revoked_at   INTEGER,
    last_used_at INTEGER,
    last_used_ip TEXT NOT NULL DEFAULT '',
    created_by   TEXT NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_active ON api_tokens(revoked_at, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_kind_created ON api_tokens(kind, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_created ON api_tokens(created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash      TEXT PRIMARY KEY,
    client_id      TEXT NOT NULL,
    redirect_uri   TEXT NOT NULL,
    scope          TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    used           INTEGER NOT NULL DEFAULT 0,
    expires_at     INTEGER NOT NULL,
    created_at     INTEGER NOT NULL,
    resource       TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at)`,

  `CREATE TABLE IF NOT EXISTS passkey_credentials (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id   TEXT NOT NULL UNIQUE,
    public_key      TEXT NOT NULL,
    attestation     TEXT NOT NULL DEFAULT '',
    sign_count      INTEGER NOT NULL DEFAULT 0,
    transports      TEXT NOT NULL DEFAULT '[]',
    name            TEXT NOT NULL DEFAULT '',
    backup_eligible INTEGER NOT NULL DEFAULT 0,
    backup_state    INTEGER NOT NULL DEFAULT 0,
    last_used_at    INTEGER,
    created_at      INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_passkey_user ON passkey_credentials(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_passkey_user_created ON passkey_credentials(user_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS oci_cidr_cache (
    region     TEXT NOT NULL,
    cidr       TEXT NOT NULL,
    tags       TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (region, cidr)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_oci_cidr_region ON oci_cidr_cache(region)`,

  `CREATE TABLE IF NOT EXISTS rate_limits (
    bucket_key   TEXT PRIMARY KEY,
    count        INTEGER NOT NULL DEFAULT 0,
    window_start INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires_at)`,

  `CREATE TABLE IF NOT EXISTS tgbot_confirmations (
    token        TEXT PRIMARY KEY,
    chat_id      TEXT NOT NULL,
    user_id      TEXT NOT NULL DEFAULT '',
    action       TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired')),
    expires_at   INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    resolved_at  INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tgbot_conf_expires ON tgbot_confirmations(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_tgbot_conf_chat ON tgbot_confirmations(chat_id, status)`,

  `CREATE TABLE IF NOT EXISTS workspace_snapshots (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    ${WORKSPACE_SNAPSHOT_COLUMNS.join(',\n    ')}
  )`,

  `INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('security.admin_action_delay_secs', '10', CAST(strftime('%s', 'now') AS INTEGER))`,
];

export const EXPECTED_TABLES = [
  'users',
  'sessions',
  'accounts',
  'audit_logs',
  'instances',
  'instance_notes',
  'settings',
  'notification_channels',
  'hunt_tasks',
  'hunt_launch_names',
  'capacity_watches',
  'jobs',
  'automation_tasks',
  'api_tokens',
  'oauth_codes',
  'passkey_credentials',
  'oci_cidr_cache',
  'rate_limits',
  'tgbot_confirmations',
  'workspace_snapshots',
] as const;

const BACKFILL_HUNTS = `UPDATE hunt_tasks
   SET succeeded_count = 1,
       state = CASE WHEN target_count = 1 THEN 'succeeded' ELSE state END,
       created_instance_ids = CASE WHEN instance_id = '' THEN '[]' ELSE
         json_array(json_object('id', instance_id, 'displayName',
           COALESCE((SELECT NULLIF(display_name, '') FROM instances WHERE id = hunt_tasks.instance_id),
                    CASE WHEN json_valid(spec) THEN json_extract(spec, '$.displayName') END, name))) END
 WHERE succeeded_count = 0 AND (state = 'succeeded' OR instance_id != '')`;

export const RESTORE_HUNT_NAMES = `INSERT OR IGNORE INTO hunt_launch_names (account_id, task_id, ordinal, base_name, suffix, display_name)
SELECT t.account_id, t.id, j.key + 1, j.value ->> '$.displayName', 1, j.value ->> '$.displayName'
  FROM hunt_tasks t, json_each(t.created_instance_ids) j
 WHERE t.succeeded_count > 0 AND j.type = 'object' AND (j.value ->> '$.displayName') != ''`;

const schemaReadyCache = new WeakSet<D1Database>();

async function ensureMissingColumns(
  db: D1Database,
  table: string,
  existingCols: Set<string>,
  definitions: readonly string[],
  postStmts: D1PreparedStatement[] = [],
): Promise<void> {
  const missing = definitions.filter((def) => !existingCols.has(def.split(' ')[0]!));
  if (!missing.length) return;
  try {
    await db.batch([
      ...missing.map((def) => db.prepare(`ALTER TABLE ${table} ADD COLUMN ${def}`)),
      ...postStmts,
    ]);
  } catch (err) {
    // 并发冷启动时，仅当另一事务已补齐所有列才接受重复列错误。
    if (!/duplicate column/i.test(String(err))) throw err;
    const current = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    if (missing.some((def) => !current.results.some((r) => r.name === def.split(' ')[0]!))) {
      throw err;
    }
    if (postStmts.length > 0) {
      await db.batch(postStmts);
    }
  }
}

/**
 * 幂等初始化 D1 全部业务表与索引。
 * 仅缓存已完成初始化的布尔状态，不在并发请求间共享在途 db.batch Promise（冷启动并发遇异常可独立安全重试）。
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReadyCache.has(db)) {
    return;
  }

  const batch = SCHEMA_STATEMENTS.map((sql) => db.prepare(sql));
  const results = await db.batch<{ name: string }>([
    ...batch,
    db.prepare('PRAGMA table_info(hunt_tasks)'),
    db.prepare('PRAGMA table_info(workspace_snapshots)'),
    db.prepare('PRAGMA table_info(jobs)'),
    db.prepare('PRAGMA table_info(hunt_launch_names)'),
    db.prepare('PRAGMA table_info(oauth_codes)'),
  ]);

  const huntCols = new Set(results.at(-5)!.results.map((row) => row.name));
  const snapCols = new Set(results.at(-4)!.results.map((row) => row.name));
  const jobCols = new Set(results.at(-3)!.results.map((row) => row.name));
  const launchNameCols = new Set(results.at(-2)!.results.map((row) => row.name));
  const oauthCodeCols = new Set(results.at(-1)!.results.map((row) => row.name));

  await ensureMissingColumns(db, 'hunt_tasks', huntCols, HUNT_COLUMNS, [
    db.prepare(BACKFILL_HUNTS),
    db.prepare(RESTORE_HUNT_NAMES),
  ]);
  await ensureMissingColumns(db, 'workspace_snapshots', snapCols, WORKSPACE_SNAPSHOT_COLUMNS);
  await ensureMissingColumns(db, 'jobs', jobCols, JOBS_EXTRA_COLUMNS);
  await ensureMissingColumns(db, 'hunt_launch_names', launchNameCols, HUNT_LAUNCH_NAME_EXTRA_COLUMNS);
  await ensureMissingColumns(db, 'oauth_codes', oauthCodeCols, OAUTH_CODE_EXTRA_COLUMNS);
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_jobs_status_locked ON jobs(status, locked_until)')
    .run();

  schemaReadyCache.add(db);
}

/** 仅用于测试重置缓存 */
export function resetSchemaCacheForTesting(db: D1Database): void {
  schemaReadyCache.delete(db);
}
