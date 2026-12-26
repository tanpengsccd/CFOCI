import { SETTING_OAUTH_SIGNING_SECRET } from '../apiv1/auth';
import { PACKAGE_VERSION } from '../lib/buildInfo';
import {
  SETTING_AUTO_MASTER_KEY,
  decryptBackupPayload,
  encryptBackupPayload,
  type CryptoBox,
  type EncryptedBackupEnvelope,
} from '../crypto';
import { RESTORE_HUNT_NAMES } from '../db/schema';
import { ensureSchema, listRawSettings } from '../db';
import { ApiHttpError } from '../middleware/errors';
import { clearWorkspaceSnapshot } from '../routes/workspace';
import { accountKeyAad, decryptAccountKey, listAccounts } from './accountsvc';
import { listAutomationTasks } from './autosvc';
import { huntTarget, listHuntTasks, type CapacityWatchRow } from './huntsvc';
import { encryptChannelConfig, listChannels } from './notify';
import { runtimeNowSec } from './runtime';

export interface BackupAccountPayload {
  id: string;
  alias: string;
  code: string;
  colorIndex: number;
  tenancyOcid: string;
  userOcid: string;
  fingerprint: string;
  privateKeyPem: string;
  defaultRegion: string;
  compartmentOcid: string;
  enabled: boolean;
  homeRegion: string;
  subscribedRegions: string;
  email: string;
  tenancyName: string;
}

export interface BackupChannelPayload {
  id: string;
  kind: string;
  name: string;
  config: string;
  events: string;
  enabled: boolean;
}

export interface BackupAutomationPayload {
  id: string;
  kind: string;
  accountId: string;
  region: string;
  instanceId: string;
  instanceName: string;
  state: string;
  specJson: string;
  intervalSec: number;
}

export interface BackupHuntPayload {
  id: string;
  accountId: string;
  region: string;
  name: string;
  spec: string;
  ads: string;
  state: string;
  targetCount?: number;
  succeededCount?: number;
  createdInstanceIds?: Array<{ id: string; displayName: string }>;
  instanceId?: string;
  attempts?: number;
  nextAt?: number;
  intervalSeconds: number;
  precheckCapacity: boolean;
  maxAttempts: number;
  expiresAt: number;
}

export interface BackupSettingPayload {
  key: string;
  value: string;
  encrypted?: boolean;
}

export interface BackupCapacityWatchPayload {
  id: string;
  accountId: string;
  region: string;
  availabilityDomain: string;
  shape: string;
  ocpus: number;
  memoryGb: number;
  enabled: boolean;
}

export interface BackupInstanceNotePayload {
  instanceId: string;
  note: string;
  updatedAt?: number;
}

export interface BackupSnapshotPayload {
  version: string;
  exportedAt: string;
  accounts: BackupAccountPayload[];
  notifyChannels: BackupChannelPayload[];
  automationTasks: BackupAutomationPayload[];
  huntTasks: BackupHuntPayload[];
  capacityWatches?: BackupCapacityWatchPayload[];
  instanceNotes?: BackupInstanceNotePayload[];
  settings: BackupSettingPayload[];
  auditLogs?: Array<{
    userId: string;
    actorKind: string;
    tokenId: string;
    action: string;
    accountId: string;
    target: string;
    detail: string;
    ip: string;
    result: string;
    createdAt: number;
  }>;
}

export interface BackupConflictItemDTO {
  entity: string;
  key: string;
  action: 'overwrite' | 'replace' | 'skip';
}

export interface BackupDryRunResultDTO {
  ok: boolean;
  version: string;
  exportedAt: string;
  mode: 'merge' | 'replace';
  counts: Record<string, number>;
  conflicts: BackupConflictItemDTO[];
  warnings: string[];
}

const ENCRYPTED_SETTING_KEYS = new Set([
  'cf.api_token_enc',
  'tgbot.bot_token_enc',
  'tgbot.webhook_secret_enc',
]);

/**
 * 实例本机私密/瞬态设置键集合：在导出、replace 清空保护、restore 写入三处严格一致排除。
 */
export function isInstanceLocalSettingKey(key: string): boolean {
  return (
    key === SETTING_AUTO_MASTER_KEY ||
    key === SETTING_OAUTH_SIGNING_SECRET ||
    key.startsWith('security.danger_elev:') ||
    key.startsWith('webauthn.challenge.')
  );
}

interface InstanceNoteRow {
  instance_id: string;
  note: string;
  updated_at: number;
}

async function listCapacityWatchesRaw(db: D1Database): Promise<CapacityWatchRow[]> {
  const res = await db
    .prepare("SELECT * FROM capacity_watches WHERE id > '' ORDER BY created_at ASC")
    .all<CapacityWatchRow>();
  return res.results;
}

async function listInstanceNotesRaw(db: D1Database): Promise<InstanceNoteRow[]> {
  const res = await db
    .prepare("SELECT instance_id, note, updated_at FROM instance_notes WHERE instance_id > '' ORDER BY instance_id ASC")
    .all<InstanceNoteRow>();
  return res.results;
}

function countSnapshot(snap: BackupSnapshotPayload): Record<string, number> {
  return {
    accounts: snap.accounts.length,
    notifyChannels: snap.notifyChannels.length,
    automationTasks: snap.automationTasks.length,
    huntTasks: snap.huntTasks.length,
    capacityWatches: snap.capacityWatches?.length ?? 0,
    instanceNotes: snap.instanceNotes?.length ?? 0,
    settings: snap.settings.length,
    auditLogs: snap.auditLogs?.length ?? 0,
  };
}

export async function exportEncryptedBackup(
  db: D1Database,
  box: CryptoBox,
  opts: { passphrase: string; version: string; includeAuditLogs: boolean },
): Promise<EncryptedBackupEnvelope> {
  await ensureSchema(db);
  const exportedAt = new Date().toISOString();

  const [accRows, chRows, autoRows, huntRows, watchRows, noteRows, rawSettings] = await Promise.all([
    listAccounts(db),
    listChannels(db, box),
    listAutomationTasks(db),
    listHuntTasks(db),
    listCapacityWatchesRaw(db),
    listInstanceNotesRaw(db),
    listRawSettings(db),
  ]);

  const accounts: BackupAccountPayload[] = [];
  for (const a of accRows) {
    const privateKeyPem = await decryptAccountKey(box, a);
    accounts.push({
      id: a.id,
      alias: a.alias,
      code: a.code,
      colorIndex: a.color_index,
      tenancyOcid: a.tenancy_ocid,
      userOcid: a.user_ocid,
      fingerprint: a.fingerprint,
      privateKeyPem,
      defaultRegion: a.default_region,
      compartmentOcid: a.compartment_ocid,
      enabled: a.enabled !== 0,
      homeRegion: a.home_region,
      subscribedRegions: a.subscribed_regions,
      email: a.email,
      tenancyName: a.tenancy_name,
    });
  }

  const settings: BackupSettingPayload[] = [];
  for (const [key, value] of Object.entries(rawSettings)) {
    // 绝不导出本机主密钥、OAuth 签名密钥、临时提权态或 WebAuthn 挑战
    if (isInstanceLocalSettingKey(key)) continue;
    if (ENCRYPTED_SETTING_KEYS.has(key) && value) {
      try {
        const plain = await box.decrypt(value, `setting:${key}`);
        settings.push({ key, value: plain, encrypted: true });
      } catch {
        // 无法解密的陈旧键跳过
      }
    } else {
      settings.push({ key, value, encrypted: false });
    }
  }

  let auditLogs: BackupSnapshotPayload['auditLogs'] = undefined;
  if (opts.includeAuditLogs) {
    const rows = await db
      .prepare('SELECT user_id, actor_kind, token_id, action, account_id, target, detail, ip, result, created_at FROM audit_logs ORDER BY id DESC LIMIT 2000')
      .all<{
        user_id: string;
        actor_kind: string;
        token_id: string;
        action: string;
        account_id: string;
        target: string;
        detail: string;
        ip: string;
        result: string;
        created_at: number;
      }>();
    auditLogs = rows.results.map((r) => ({
      userId: r.user_id,
      actorKind: r.actor_kind,
      tokenId: r.token_id,
      action: r.action,
      accountId: r.account_id,
      target: r.target,
      detail: r.detail,
      ip: r.ip,
      result: r.result,
      createdAt: r.created_at,
    }));
  }

  const snapshot: BackupSnapshotPayload = {
    version: opts.version || PACKAGE_VERSION,
    exportedAt,
    accounts,
    notifyChannels: chRows.map((c) => ({
      id: c.id,
      kind: c.kind,
      name: c.name,
      config: c.config,
      events: c.events,
      enabled: c.enabled !== 0,
    })),
    automationTasks: autoRows.map((t) => ({
      id: t.id,
      kind: t.kind,
      accountId: t.account_id,
      region: t.region,
      instanceId: t.instance_id,
      instanceName: t.instance_name,
      state: t.state,
      specJson: t.spec_json,
      intervalSec: t.interval_sec,
    })),
    huntTasks: huntRows.map((h) => ({
      id: h.id,
      accountId: h.account_id,
      region: h.region,
      name: h.name,
      spec: h.spec,
      ads: h.ads,
      state: h.state,
      targetCount: h.target_count,
      succeededCount: h.succeeded_count,
      createdInstanceIds: JSON.parse(h.created_instance_ids),
      instanceId: h.instance_id,
      attempts: h.attempts,
      nextAt: h.next_at,
      intervalSeconds: h.interval_seconds,
      precheckCapacity: h.precheck_capacity !== 0,
      maxAttempts: h.max_attempts,
      expiresAt: h.expires_at,
    })),
    capacityWatches: watchRows.map((w) => ({
      id: w.id,
      accountId: w.account_id,
      region: w.region,
      availabilityDomain: w.availability_domain,
      shape: w.shape,
      ocpus: w.ocpus,
      memoryGb: w.memory_gb,
      enabled: w.enabled !== 0,
    })),
    instanceNotes: noteRows.map((n) => ({
      instanceId: n.instance_id,
      note: n.note,
      updatedAt: n.updated_at,
    })),
    settings,
    ...(auditLogs ? { auditLogs } : {}),
  };

  return encryptBackupPayload(snapshot, opts.passphrase, {
    exportedAt,
    version: snapshot.version,
    counts: countSnapshot(snapshot),
  });
}

function normalizeRestoreMode(mode?: string): 'merge' | 'replace' {
  const m = (mode ?? 'merge').trim().toLowerCase();
  if (m !== 'merge' && m !== 'replace') {
    throw new ApiHttpError(422, 'invalid_restore_mode', '恢复模式仅支持 merge 或 replace');
  }
  return m;
}

export async function dryRunBackupImport(
  db: D1Database,
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
  rawMode?: string,
): Promise<BackupDryRunResultDTO> {
  await ensureSchema(db);
  const mode = normalizeRestoreMode(rawMode);
  const snap = await decryptBackupPayload<BackupSnapshotPayload>(envelope, passphrase);

  const [
    existingAccounts,
    existingChannels,
    existingAuto,
    existingHunts,
    existingWatches,
    existingNotes,
    existingSettings,
  ] = await Promise.all([
    listAccounts(db),
    listChannels(db),
    listAutomationTasks(db),
    listHuntTasks(db),
    listCapacityWatchesRaw(db),
    listInstanceNotesRaw(db),
    listRawSettings(db),
  ]);

  const conflicts: BackupConflictItemDTO[] = [];
  const warnings: string[] = [];
  const action: 'overwrite' | 'replace' = mode === 'replace' ? 'replace' : 'overwrite';

  if (mode === 'replace' && existingAccounts.length > 0) {
    warnings.push(
      `replace 模式将替换当前库中的 ${existingAccounts.length} 个账号及关联资源；管理员账户与活跃会话保持不变（Tier 0 保护）`,
    );
  }
  if (mode === 'replace' && (existingWatches.length > 0 || existingNotes.length > 0)) {
    warnings.push(
      `replace 模式将替换当前库中的 ${existingWatches.length} 条容量监控与 ${existingNotes.length} 条实例备注`,
    );
  }

  const accById = new Set(existingAccounts.map((a) => a.id));
  const accByCode = new Set(existingAccounts.map((a) => a.code));
  const accByTenancy = new Set(existingAccounts.map((a) => a.tenancy_ocid));

  for (const a of snap.accounts ?? []) {
    if (accById.has(a.id)) {
      conflicts.push({ entity: 'account', key: `${a.alias} (${a.code})`, action });
    } else if (mode === 'merge') {
      if (accByCode.has(a.code)) {
        conflicts.push({ entity: 'account', key: `code:${a.code}`, action: 'skip' });
        warnings.push(`账号短代号 ${a.code} 已存在且 ID 不同，merge 模式将跳过该条目`);
      } else if (accByTenancy.has(a.tenancyOcid)) {
        conflicts.push({ entity: 'account', key: `tenancy:${a.code}`, action: 'skip' });
        warnings.push(`账号 ${a.alias} 对应的租户已存在且 ID 不同，merge 模式将跳过该条目`);
      }
    }
  }

  const chIds = new Set(existingChannels.map((c) => c.id));
  for (const c of snap.notifyChannels ?? []) {
    if (chIds.has(c.id)) conflicts.push({ entity: 'notifyChannel', key: c.name, action });
  }

  const autoIds = new Set(existingAuto.map((t) => t.id));
  for (const t of snap.automationTasks ?? []) {
    if (autoIds.has(t.id)) conflicts.push({ entity: 'automationTask', key: t.id, action });
  }

  const huntIds = new Set(existingHunts.map((h) => h.id));
  for (const h of snap.huntTasks ?? []) {
    if (huntIds.has(h.id)) conflicts.push({ entity: 'huntTask', key: h.name, action });
  }

  const watchIds = new Set(existingWatches.map((w) => w.id));
  for (const w of snap.capacityWatches ?? []) {
    if (watchIds.has(w.id)) {
      conflicts.push({ entity: 'capacityWatch', key: `${w.shape}@${w.availabilityDomain}`, action });
    }
  }

  const noteIds = new Set(existingNotes.map((n) => n.instance_id));
  for (const n of snap.instanceNotes ?? []) {
    if (noteIds.has(n.instanceId)) {
      conflicts.push({ entity: 'instanceNote', key: n.instanceId, action });
    }
  }

  for (const s of snap.settings ?? []) {
    if (isInstanceLocalSettingKey(s.key)) continue;
    if (Object.prototype.hasOwnProperty.call(existingSettings, s.key)) {
      conflicts.push({ entity: 'setting', key: s.key, action });
    }
  }

  return {
    ok: true,
    version: snap.version || PACKAGE_VERSION,
    exportedAt: snap.exportedAt || envelope.exportedAt,
    mode,
    counts: countSnapshot(snap),
    conflicts,
    warnings,
  };
}

/**
 * 恢复加密备份：在 D1 batch 事务内原子写入，使用目标实例 CryptoBox 重加密私钥与凭据。
 * Tier 0 硬规则：绝对不触碰 `users` 与 `sessions` 表，确保当前管理员会话永不自锁！
 */
export async function restoreEncryptedBackup(
  db: D1Database,
  box: CryptoBox,
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
  rawMode?: string,
): Promise<Record<string, number>> {
  await ensureSchema(db);
  const mode = normalizeRestoreMode(rawMode);
  const snap = await decryptBackupPayload<BackupSnapshotPayload>(envelope, passphrase);
  const now = runtimeNowSec();

  const [existingAccounts, existingWatches] = await Promise.all([
    listAccounts(db),
    listCapacityWatchesRaw(db),
  ]);
  const existingCodeToId = new Map(existingAccounts.map((a) => [a.code, a.id]));
  const existingTenancyToId = new Map(existingAccounts.map((a) => [a.tenancy_ocid, a.id]));
  const watchTupleKey = (w: {
    accountId: string;
    availabilityDomain: string;
    shape: string;
    ocpus: number;
    memoryGb: number;
  }) => `${w.accountId}|${w.availabilityDomain}|${w.shape}|${w.ocpus}|${w.memoryGb}`;
  const existingWatchTupleToId = new Map(
    existingWatches.map((w) => [
      watchTupleKey({
        accountId: w.account_id,
        availabilityDomain: w.availability_domain,
        shape: w.shape,
        ocpus: w.ocpus,
        memoryGb: w.memory_gb,
      }),
      w.id,
    ]),
  );

  const stmts: D1PreparedStatement[] = [];
  if (mode === 'replace') {
    // 严格只清业务表，绝对不触碰 users / sessions / passkey_credentials / api_tokens 及实例本机私密设置！
    stmts.push(
      db.prepare('DELETE FROM workspace_snapshots'),
      db.prepare('DELETE FROM capacity_watches'),
      db.prepare('DELETE FROM instance_notes'),
      db.prepare('DELETE FROM automation_tasks'),
      db.prepare('DELETE FROM hunt_tasks'),
      db.prepare('DELETE FROM notification_channels'),
      db.prepare('DELETE FROM accounts'),
      db
        .prepare(
          `DELETE FROM settings
           WHERE key != ?
             AND key != ?
             AND NOT (key >= 'security.danger_elev:' AND key < 'security.danger_elev;')
             AND NOT (key >= 'webauthn.challenge.' AND key < 'webauthn.challenge/')`,
        )
        .bind(SETTING_AUTO_MASTER_KEY, SETTING_OAUTH_SIGNING_SECRET),
    );
  }

  let restoredAccounts = 0;
  const restoredAccIds = new Set<string>(mode === 'replace' ? [] : existingAccounts.map((a) => a.id));

  for (const a of snap.accounts ?? []) {
    if (mode === 'merge') {
      const codeOwner = existingCodeToId.get(a.code);
      if (codeOwner && codeOwner !== a.id) continue;
      const tenancyOwner = existingTenancyToId.get(a.tenancyOcid);
      if (tenancyOwner && tenancyOwner !== a.id) continue;
    }
    const sealedKey = await box.encrypt(a.privateKeyPem, accountKeyAad(a.id));
    stmts.push(
      db
        .prepare(
          `INSERT INTO accounts (
            id, alias, code, color_index, tenancy_ocid, user_ocid, fingerprint,
            key_ciphertext, key_nonce, default_region, compartment_ocid, enabled,
            status, status_message, subscribed_regions, home_region, email, tenancy_name,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 'unchecked', '', ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            alias = excluded.alias,
            code = excluded.code,
            color_index = excluded.color_index,
            tenancy_ocid = excluded.tenancy_ocid,
            user_ocid = excluded.user_ocid,
            fingerprint = excluded.fingerprint,
            key_ciphertext = excluded.key_ciphertext,
            default_region = excluded.default_region,
            compartment_ocid = excluded.compartment_ocid,
            enabled = excluded.enabled,
            subscribed_regions = excluded.subscribed_regions,
            home_region = excluded.home_region,
            email = excluded.email,
            tenancy_name = excluded.tenancy_name,
            updated_at = excluded.updated_at`,
        )
        .bind(
          a.id,
          a.alias,
          a.code,
          a.colorIndex ?? 0,
          a.tenancyOcid,
          a.userOcid,
          a.fingerprint,
          sealedKey,
          a.defaultRegion,
          a.compartmentOcid || a.tenancyOcid,
          a.enabled ? 1 : 0,
          a.subscribedRegions ?? '',
          a.homeRegion ?? '',
          a.email ?? '',
          a.tenancyName ?? '',
          now,
          now,
        ),
    );
    restoredAccIds.add(a.id);
    restoredAccounts++;
  }

  let restoredChannels = 0;
  for (const c of snap.notifyChannels ?? []) {
    let parsedConfig: Record<string, string> = {};
    try {
      const raw = JSON.parse(c.config || '{}');
      if (raw && typeof raw === 'object') parsedConfig = raw as Record<string, string>;
    } catch {
      parsedConfig = {};
    }
    const sealedConfig = await encryptChannelConfig(box, c.id, parsedConfig);
    stmts.push(
      db
        .prepare(
          `INSERT INTO notification_channels (id, kind, name, config, events, enabled, last_error, last_sent_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '', NULL, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             kind = excluded.kind, name = excluded.name, config = excluded.config,
             events = excluded.events, enabled = excluded.enabled, updated_at = excluded.updated_at`,
        )
        .bind(c.id, c.kind, c.name, sealedConfig, c.events, c.enabled ? 1 : 0, now, now),
    );
    restoredChannels++;
  }

  let restoredAuto = 0;
  for (const t of snap.automationTasks ?? []) {
    if (!restoredAccIds.has(t.accountId)) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO automation_tasks (
            id, kind, account_id, region, instance_id, instance_name, state, spec_json,
            interval_sec, attempts, last_ip, last_message, last_error, next_run_at, locked_until, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', '', '', 0, 0, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            state = excluded.state, spec_json = excluded.spec_json,
            interval_sec = excluded.interval_sec, updated_at = excluded.updated_at`,
        )
        .bind(
          t.id,
          t.kind,
          t.accountId,
          t.region,
          t.instanceId,
          t.instanceName,
          t.state === 'running' ? 'paused' : t.state, // 恢复后默认暂停避免立即发请求
          t.specJson,
          Math.max(60, t.intervalSec || 60),
          now,
          now,
        ),
    );
    restoredAuto++;
  }

  let restoredHunts = 0;
  for (const h of snap.huntTasks ?? []) {
    if (!restoredAccIds.has(h.accountId)) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO hunt_tasks (
            id, account_id, region, name, spec, ads, state, attempts, interval_seconds,
            precheck_capacity, last_class, last_error, last_ad, last_try_at, next_at,
            locked_until, instance_id, max_attempts, expires_at, created_at, updated_at,
            target_count, succeeded_count, created_instance_ids
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name, spec = excluded.spec, ads = excluded.ads,
            target_count = excluded.target_count, succeeded_count = excluded.succeeded_count,
            created_instance_ids = excluded.created_instance_ids, instance_id = excluded.instance_id,
            attempts = excluded.attempts, next_at = excluded.next_at, precheck_capacity = excluded.precheck_capacity,
            max_attempts = excluded.max_attempts, expires_at = excluded.expires_at,
            state = excluded.state, interval_seconds = excluded.interval_seconds, updated_at = excluded.updated_at`,
        )
        .bind(
          h.id,
          h.accountId,
          h.region,
          h.name,
          h.spec,
          h.ads,
          h.state === 'running' ? 'paused' : h.state,
          h.attempts ?? 0,
          Math.max(60, h.intervalSeconds || 60),
          h.precheckCapacity ? 1 : 0,
          h.nextAt ?? 0,
          h.instanceId ?? '',
          h.maxAttempts ?? 0,
          h.expiresAt ?? 0,
          now,
          now,
          huntTarget(h),
          h.succeededCount ?? (h.state === 'succeeded' ? 1 : 0),
          JSON.stringify(h.createdInstanceIds ?? []),
        ),
    );
    restoredHunts++;
  }

  if (restoredHunts > 0) stmts.push(db.prepare(RESTORE_HUNT_NAMES));

  let restoredWatches = 0;
  for (const w of snap.capacityWatches ?? []) {
    if (!restoredAccIds.has(w.accountId)) continue;
    if (mode === 'merge') {
      const existingOwner = existingWatchTupleToId.get(watchTupleKey(w));
      if (existingOwner && existingOwner !== w.id) continue;
    }
    stmts.push(
      db
        .prepare(
          `INSERT INTO capacity_watches (
            id, account_id, region, availability_domain, shape, ocpus, memory_gb,
            enabled, last_status, last_count, last_error, last_checked_at, last_changed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0, '', 0, 0, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            region = excluded.region,
            availability_domain = excluded.availability_domain,
            shape = excluded.shape,
            ocpus = excluded.ocpus,
            memory_gb = excluded.memory_gb,
            enabled = excluded.enabled,
            updated_at = excluded.updated_at`,
        )
        .bind(
          w.id,
          w.accountId,
          w.region,
          w.availabilityDomain,
          w.shape,
          w.ocpus ?? 0,
          w.memoryGb ?? 0,
          w.enabled ? 1 : 0,
          now,
          now,
        ),
    );
    restoredWatches++;
  }

  let restoredNotes = 0;
  for (const n of snap.instanceNotes ?? []) {
    if (!n.instanceId) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO instance_notes (instance_id, note, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(instance_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at`,
        )
        .bind(n.instanceId, n.note ?? '', n.updatedAt || now),
    );
    restoredNotes++;
  }

  let restoredSettings = 0;
  for (const s of snap.settings ?? []) {
    if (isInstanceLocalSettingKey(s.key)) continue;
    let valueToStore = s.value;
    if (s.encrypted || ENCRYPTED_SETTING_KEYS.has(s.key)) {
      valueToStore = s.value ? await box.encrypt(s.value, `setting:${s.key}`) : '';
    }
    if (!valueToStore && ENCRYPTED_SETTING_KEYS.has(s.key)) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(s.key, valueToStore, now),
    );
    restoredSettings++;
  }

  if (stmts.length > 0) {
    await db.batch(stmts);
  }

  // 无论 replace 还是 merge 恢复完成后，统一清理工作台旧快照，防止展示恢复前陈旧数据
  await clearWorkspaceSnapshot(db);

  return {
    accounts: restoredAccounts,
    notifyChannels: restoredChannels,
    automationTasks: restoredAuto,
    huntTasks: restoredHunts,
    capacityWatches: restoredWatches,
    instanceNotes: restoredNotes,
    settings: restoredSettings,
  };
}
