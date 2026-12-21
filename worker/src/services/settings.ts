import { ensureSchema, getSetting, setSetting } from '../db';
import { ApiHttpError } from '../middleware/errors';
import { runtimeNowSec } from './runtime';

export const MIN_ADMIN_ACTION_DELAY_SECS = 0;
export const MAX_ADMIN_ACTION_DELAY_SECS = 60;
export const DEFAULT_ADMIN_ACTION_DELAY_SECS = 10;

export const SETTING_KEYS = {
  allowTerminate: 'policy.allow_terminate',
  allowBulkActions: 'policy.allow_bulk_actions',
  requireTotpForDanger: 'policy.require_totp_for_danger',
  confirmForceRestart: 'policy.confirm_force_restart',
  syncIntervalMinutes: 'sync.interval_minutes',
  checkIntervalHours: 'check.interval_hours',
  auditRetentionDays: 'audit.retention_days',
  language: 'ui.language',
  adminActionDelaySecs: 'security.admin_action_delay_secs',
} as const;

export interface AppSettings {
  allowTerminate: boolean;
  allowBulkActions: boolean;
  requireTotpForDanger: boolean;
  confirmForceRestart: boolean;
  syncIntervalMinutes: number;
  checkIntervalHours: number;
  auditRetentionDays: number;
  language: string;
  admin_action_delay_secs: number;
  adminActionDelaySecs: number;
}

export interface AppSettingsPatch {
  allowTerminate?: boolean;
  allowBulkActions?: boolean;
  requireTotpForDanger?: boolean;
  confirmForceRestart?: boolean;
  syncIntervalMinutes?: number;
  checkIntervalHours?: number;
  auditRetentionDays?: number;
  language?: string;
  adminActionDelaySecs?: number;
}

function parseBool(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  return raw === 'true' || raw === '1';
}

function parseIntSetting(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export async function getAppSettings(db: D1Database): Promise<AppSettings> {
  await ensureSchema(db);
  const keys = Object.values(SETTING_KEYS);
  const placeholders = keys.map(() => '?').join(',');
  const rows = await db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
    .bind(...keys)
    .all<{ key: string; value: string }>();

  const map = new Map<string, string>();
  for (const r of rows.results) {
    map.set(r.key, r.value);
  }

  const delay = Math.min(
    MAX_ADMIN_ACTION_DELAY_SECS,
    Math.max(
      MIN_ADMIN_ACTION_DELAY_SECS,
      parseIntSetting(map.get(SETTING_KEYS.adminActionDelaySecs) ?? null, DEFAULT_ADMIN_ACTION_DELAY_SECS),
    ),
  );

  return {
    allowTerminate: parseBool(map.get(SETTING_KEYS.allowTerminate) ?? null, true),
    allowBulkActions: parseBool(map.get(SETTING_KEYS.allowBulkActions) ?? null, true),
    requireTotpForDanger: parseBool(map.get(SETTING_KEYS.requireTotpForDanger) ?? null, false),
    confirmForceRestart: parseBool(map.get(SETTING_KEYS.confirmForceRestart) ?? null, true),
    syncIntervalMinutes: parseIntSetting(map.get(SETTING_KEYS.syncIntervalMinutes) ?? null, 5),
    checkIntervalHours: parseIntSetting(map.get(SETTING_KEYS.checkIntervalHours) ?? null, 0),
    auditRetentionDays: parseIntSetting(map.get(SETTING_KEYS.auditRetentionDays) ?? null, 90),
    language: map.get(SETTING_KEYS.language) ?? 'zh-CN',
    admin_action_delay_secs: delay,
    adminActionDelaySecs: delay,
  };
}

export async function updateAppSettings(
  db: D1Database,
  patch: AppSettingsPatch,
): Promise<AppSettings> {
  await ensureSchema(db);
  const now = runtimeNowSec();

  if (patch.adminActionDelaySecs !== undefined) {
    if (
      !Number.isInteger(patch.adminActionDelaySecs) ||
      patch.adminActionDelaySecs < MIN_ADMIN_ACTION_DELAY_SECS ||
      patch.adminActionDelaySecs > MAX_ADMIN_ACTION_DELAY_SECS
    ) {
      throw new ApiHttpError(
        422,
        'invalid_delay_secs',
        `高危操作延迟撤回秒数必须在 ${MIN_ADMIN_ACTION_DELAY_SECS}–${MAX_ADMIN_ACTION_DELAY_SECS} 之间`,
      );
    }
    await setSetting(db, SETTING_KEYS.adminActionDelaySecs, String(patch.adminActionDelaySecs), now);
  }
  if (patch.allowTerminate !== undefined) {
    await setSetting(db, SETTING_KEYS.allowTerminate, String(patch.allowTerminate), now);
  }
  if (patch.allowBulkActions !== undefined) {
    await setSetting(db, SETTING_KEYS.allowBulkActions, String(patch.allowBulkActions), now);
  }
  if (patch.requireTotpForDanger !== undefined) {
    await setSetting(db, SETTING_KEYS.requireTotpForDanger, String(patch.requireTotpForDanger), now);
  }
  if (patch.confirmForceRestart !== undefined) {
    await setSetting(db, SETTING_KEYS.confirmForceRestart, String(patch.confirmForceRestart), now);
  }
  if (patch.syncIntervalMinutes !== undefined) {
    if (!Number.isInteger(patch.syncIntervalMinutes) || patch.syncIntervalMinutes < 0 || patch.syncIntervalMinutes > 1440) {
      throw new ApiHttpError(400, 'invalid_sync_interval', '同步间隔必须在 0–1440 分钟之间');
    }
    await setSetting(db, SETTING_KEYS.syncIntervalMinutes, String(patch.syncIntervalMinutes), now);
  }
  if (patch.checkIntervalHours !== undefined) {
    if (!Number.isInteger(patch.checkIntervalHours) || patch.checkIntervalHours < 0 || patch.checkIntervalHours > 720) {
      throw new ApiHttpError(400, 'invalid_check_interval', '巡检间隔必须在 0–720 小时之间');
    }
    await setSetting(db, SETTING_KEYS.checkIntervalHours, String(patch.checkIntervalHours), now);
  }
  if (patch.auditRetentionDays !== undefined) {
    if (!Number.isInteger(patch.auditRetentionDays) || patch.auditRetentionDays < 0 || patch.auditRetentionDays > 3650) {
      throw new ApiHttpError(400, 'invalid_audit_retention', '审计日志保留天数必须在 0–3650 之间');
    }
    await setSetting(db, SETTING_KEYS.auditRetentionDays, String(patch.auditRetentionDays), now);
  }
  if (patch.language !== undefined) {
    const lang = patch.language.trim();
    if (lang !== 'zh-CN' && lang !== 'en') {
      throw new ApiHttpError(400, 'invalid_language', '仅支持 zh-CN 或 en 语言');
    }
    await setSetting(db, SETTING_KEYS.language, lang, now);
  }

  return getAppSettings(db);
}

export async function getAdminActionDelaySecs(db: D1Database): Promise<number> {
  const raw = await getSetting(db, SETTING_KEYS.adminActionDelaySecs);
  const parsed = parseIntSetting(raw, DEFAULT_ADMIN_ACTION_DELAY_SECS);
  return Math.min(MAX_ADMIN_ACTION_DELAY_SECS, Math.max(MIN_ADMIN_ACTION_DELAY_SECS, parsed));
}
