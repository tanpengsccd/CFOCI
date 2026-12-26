<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, ref, watch } from 'vue'
import { backup as backupApi, errorText } from '@/api'
import type {
  BackupDryRunResultDTO,
  BackupEnvelopeDTO,
  BackupImportResultDTO,
  BackupRestoreMode
} from '@/api/types'
import { fmtDateTime, locale } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { clearAllPageCaches, markWorkspaceDirty } from '@/composables/usePageCache'
import { formatBytes } from '@/lib/format'
import {
  BACKUP_MIN_PASSPHRASE_LEN,
  BACKUP_RESTORE_PHRASE,
  evaluateBackupRestoreGate,
  evaluatePassphraseStrength,
  formatBackupEntityLabel,
  formatBackupFilename,
  normalizeBackupConflict,
  parseBackupJsonText
} from '@/lib/wave3'
import SectionCard from '@/components/SectionCard.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips from '@/components/cfsmx/DependencyChips.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const { toast, toastError, loadAll } = useStore()
const isEn = computed(() => locale.value === 'en')

/* ---------- 1. 加密全量导出 ---------- */

const exportPassphrase = ref('')
const exportConfirmPassphrase = ref('')
const includeAuditLogs = ref(false)
const exporting = ref(false)
const exportError = ref('')

const strength = computed(() => evaluatePassphraseStrength(exportPassphrase.value))
const passphraseMatches = computed(() =>
  exportPassphrase.value.length > 0 && exportPassphrase.value === exportConfirmPassphrase.value
)

const strengthLabel = computed(() => {
  if (strength.value.length === 0) {
    return isEn.value
      ? `Enter a passphrase of at least ${BACKUP_MIN_PASSPHRASE_LEN} characters`
      : `请设置至少 ${BACKUP_MIN_PASSPHRASE_LEN} 位加密口令`
  }
  switch (strength.value.level) {
    case 'too-short':
      return isEn.value
        ? `Too short (${strength.value.length}/${BACKUP_MIN_PASSPHRASE_LEN} chars minimum)`
        : `长度不足（当前 ${strength.value.length} 位，至少需要 ${BACKUP_MIN_PASSPHRASE_LEN} 位）`
    case 'weak':
      return isEn.value ? 'Weak — mix uppercase, digits, and symbols' : '较弱 — 建议混用大小写字母、数字与符号'
    case 'fair':
      return isEn.value ? 'Fair — acceptable, adding symbols improves entropy' : '中等 — 满足最低要求，增加字符种类更安全'
    case 'strong':
      return isEn.value ? 'Strong passphrase' : '强口令'
  }
})

const strengthTextClass = computed(() => {
  if (strength.value.length === 0) return 'text-muted-foreground'
  if (!strength.value.valid) return 'font-medium text-warning'
  return 'font-medium text-success'
})

const strengthBarColor = computed(() => {
  switch (strength.value.level) {
    case 'too-short': return 'bg-destructive'
    case 'weak': return 'bg-warning'
    case 'fair': return 'bg-blue-500'
    case 'strong': return 'bg-success'
  }
})

function triggerJsonDownload(payload: BackupEnvelopeDTO, filename: string) {
  const text = JSON.stringify(payload, null, 2)
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 5000)
}

async function runEncryptedExport() {
  exportError.value = ''
  if (!strength.value.valid) {
    exportError.value = isEn.value
      ? `Encryption passphrase must be at least ${BACKUP_MIN_PASSPHRASE_LEN} characters.`
      : `加密口令长度不得少于 ${BACKUP_MIN_PASSPHRASE_LEN} 位。`
    return
  }
  if (!passphraseMatches.value) {
    exportError.value = isEn.value
      ? 'The two passphrase entries do not match.'
      : '两次输入的加密口令不一致。'
    return
  }

  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Export Encrypted Backup (Tier 2)' : '导出加密全量备份（Tier 2 验密）',
    description: isEn.value
      ? 'Exporting the encrypted full backup archive requires Tier 2 administrator password verification.'
      : '导出包含账号与系统配置的全量加密备份包需先验证当前管理员登录密码。',
    force: true
  })
  if (!verified.verified || !verified.password) return

  exporting.value = true
  try {
    const envelope = await backupApi.exportEncrypted({
      passphrase: exportPassphrase.value,
      includeAuditLogs: includeAuditLogs.value,
      admin_password: verified.password
    })
    const filename = formatBackupFilename()
    triggerJsonDownload(envelope, filename)
    exportPassphrase.value = ''
    exportConfirmPassphrase.value = ''
    toast({
      tone: 'success',
      title: isEn.value ? 'Encrypted backup downloaded' : '加密备份包已导出下载',
      body: filename
    })
  } catch (err) {
    exportError.value = errorText(err)
    toastError(isEn.value ? 'Backup export failed' : '加密备份导出失败', err)
  } finally {
    exporting.value = false
  }
}

/* ---------- 2. 两阶段 Dry-Run 预检恢复 ---------- */

const fileInputRef = ref<HTMLInputElement | null>(null)
const restoreFileName = ref('')
const restoreFileSize = ref(0)
const restoreBackupPayload = ref<BackupEnvelopeDTO | null>(null)
const restoreFileError = ref('')
const restorePassphrase = ref('')
const restoreMode = ref<BackupRestoreMode>('merge')

const dryRunning = ref(false)
const dryRunError = ref('')
const dryRunResult = ref<BackupDryRunResultDTO | null>(null)

const acknowledged = ref(false)
const confirmPhrase = ref('')
const restoring = ref(false)
const restoreError = ref('')
const restoreResult = ref<BackupImportResultDTO | null>(null)

function resetRestoreForm() {
  restoreFileName.value = ''
  restoreFileSize.value = 0
  restoreBackupPayload.value = null
  restoreFileError.value = ''
  restorePassphrase.value = ''
  dryRunResult.value = null
  dryRunError.value = ''
  acknowledged.value = false
  confirmPhrase.value = ''
  restoreError.value = ''
  restoreResult.value = null
  if (fileInputRef.value) fileInputRef.value.value = ''
}

const modeOptions = computed(() => [
  { value: 'merge', label: isEn.value ? 'Merge (Keep Existing)' : '合并恢复 (merge)' },
  { value: 'replace', label: isEn.value ? 'Replace (Overwrite)' : '全量覆盖 (replace)' }
])

const restoreGate = computed(() => evaluateBackupRestoreGate({
  dryRun: dryRunResult.value,
  mode: restoreMode.value,
  acknowledged: acknowledged.value,
  confirmPhrase: confirmPhrase.value,
  lang: locale.value
}))

const dryRunReady = computed(() => Boolean(dryRunResult.value?.ok && dryRunResult.value.mode === restoreMode.value))

const dryRunCountEntries = computed(() =>
  Object.entries(dryRunResult.value?.counts ?? {})
)

const normalizedConflicts = computed(() =>
  (dryRunResult.value?.conflicts ?? []).map(item => normalizeBackupConflict(item, locale.value))
)

const restoredEntries = computed(() =>
  Object.entries(restoreResult.value?.restored ?? {})
)

// 文件、口令或恢复模式变更后自动作废旧 dry-run 结果，确保两阶段严格一致
watch([restoreBackupPayload, restorePassphrase, restoreMode], () => {
  dryRunResult.value = null
  dryRunError.value = ''
  acknowledged.value = false
  confirmPhrase.value = ''
  restoreError.value = ''
})

async function onBackupFileChange(ev: Event) {
  const input = ev.target as HTMLInputElement | null
  const file = input?.files?.[0]
  // 切换或重选备份文件时，原子清空旧文件的口令、Dry-Run 差异预览与旧报错
  restoreFileError.value = ''
  restorePassphrase.value = ''
  dryRunResult.value = null
  dryRunError.value = ''
  restoreError.value = ''
  restoreResult.value = null
  acknowledged.value = false
  confirmPhrase.value = ''
  if (!file) {
    restoreFileName.value = ''
    restoreFileSize.value = 0
    restoreBackupPayload.value = null
    return
  }
  restoreFileName.value = file.name
  restoreFileSize.value = file.size
  try {
    const text = await file.text()
    const parsed = parseBackupJsonText(text)
    if (!parsed.ok) {
      restoreBackupPayload.value = null
      restoreFileError.value = isEn.value
        ? `Invalid backup JSON: ${parsed.error}`
        : `备份文件 JSON 格式无效：${parsed.error}`
      return
    }
    restoreBackupPayload.value = parsed.data
  } catch (err) {
    restoreBackupPayload.value = null
    restoreFileError.value = errorText(err)
  }
}

function formatIso(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : fmtDateTime(d).replace(/\//g, '-')
}

function entityLabel(key: string): string {
  return formatBackupEntityLabel(key, locale.value)
}

function conflictActionBadgeClass(tone: 'warning' | 'danger' | 'muted'): string {
  if (tone === 'danger') {
    return 'border-destructive/30 bg-destructive/10 text-destructive'
  }
  if (tone === 'muted') {
    return 'border-border bg-muted text-muted-foreground'
  }
  return 'border-warning/35 bg-warning/12 text-warning'
}

async function runDryRun() {
  dryRunError.value = ''
  restoreResult.value = null
  if (!restoreBackupPayload.value) {
    dryRunError.value = isEn.value ? 'Please select an encrypted backup (.enc.json) file first.' : '请先选择加密备份文件（.enc.json）。'
    return
  }
  if (!restorePassphrase.value) {
    dryRunError.value = isEn.value ? 'Please enter the decryption passphrase.' : '请输入备份解密口令。'
    return
  }
  dryRunning.value = true
  try {
    const res = await backupApi.dryRunImport({
      backup: restoreBackupPayload.value,
      passphrase: restorePassphrase.value,
      mode: restoreMode.value
    })
    dryRunResult.value = res
    if (res.ok) {
      toast({
        tone: 'success',
        title: isEn.value ? 'Step 1 dry-run passed' : '第 1 步 Dry-Run 预校验通过',
        body: isEn.value ? 'Review entity counts and conflicts below before restoring.' : '请核对下方待恢复实体数量、冲突项与警告后再执行第 2 步。'
      })
    } else {
      dryRunError.value = isEn.value
        ? 'Dry-run detected blocking errors. Check conflicts/warnings below.'
        : 'Dry-Run 预校验未通过，请查看下方冲突与警告明细。'
    }
  } catch (err) {
    dryRunResult.value = null
    dryRunError.value = errorText(err)
  } finally {
    dryRunning.value = false
  }
}

async function executeRestore() {
  restoreError.value = ''
  if (!restoreGate.value.allowed || !restoreBackupPayload.value) {
    restoreError.value = restoreGate.value.reason
    return
  }

  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Execute Atomic Backup Restore (Tier 2)' : '执行加密备份原子恢复（Tier 2 验密）',
    description: isEn.value
      ? `Restoring backup in "${restoreMode.value}" mode requires Tier 2 administrator password verification. Your current admin session will be preserved.`
      : `将以「${restoreMode.value === 'replace' ? '全量覆盖' : '合并'}」模式执行原子恢复（绝不破坏当前管理员会话），请先验证管理员密码。`,
    force: true
  })
  if (!verified.verified || !verified.password) return

  restoring.value = true
  try {
    const res = await backupApi.importEncrypted({
      backup: restoreBackupPayload.value,
      passphrase: restorePassphrase.value,
      mode: restoreMode.value,
      confirmPhrase: BACKUP_RESTORE_PHRASE,
      admin_password: verified.password
    })
    restoreResult.value = res
    restorePassphrase.value = ''
    confirmPhrase.value = ''
    acknowledged.value = false
    dryRunResult.value = null
    clearAllPageCaches()
    markWorkspaceDirty()
    toast({
      tone: 'success',
      title: isEn.value ? 'Backup restored successfully' : '加密备份原子恢复完成',
      body: isEn.value ? 'Current administrator session preserved. Reloading panel state…' : '当前管理员会话已保持有效，正在刷新面板数据…'
    })
    void loadAll()
  } catch (err) {
    restoreError.value = errorText(err)
    toastError(isEn.value ? 'Backup restore failed' : '备份恢复失败', err)
  } finally {
    restoring.value = false
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- 卡片 1：AES-256-GCM 加密导出 -->
    <SectionCard
      data-setting-id="setting-backup-export"
      :title="isEn ? 'Encrypted Full Backup Export' : 'AES-256-GCM 加密全量备份导出'"
      :note="isEn ? 'PBKDF2-SHA256 + AES-256-GCM · Private keys are never exported in plaintext' : '用户口令经 PBKDF2-SHA256 派生密钥并以 AES-256-GCM 加密封装，绝不裸导 OCI 私钥与敏感凭据'"
    >
      <div class="space-y-4 p-4 sm:p-5">
        <DependencyChips
          :items="[
            { key: 'cipher', label: 'PBKDF2-SHA256 + AES-256-GCM', ok: true },
            { key: 'tier2', label: isEn ? 'Tier 2 Password Required' : 'Tier 2 管理员二次验密', ok: true }
          ]"
        />

        <form class="max-w-[600px] space-y-4" @submit.prevent="runEncryptedExport">
          <div class="field">
            <label for="backup-export-pass">{{ isEn ? 'Encryption Passphrase (min 12 chars)' : '备份加密口令（至少 12 位）' }}</label>
            <input
              id="backup-export-pass"
              v-model="exportPassphrase"
              type="password"
              class="input mono"
              autocomplete="new-password"
              :placeholder="isEn ? 'At least 12 characters with mixed symbols' : '请输入至少 12 位高强度加密口令'"
            >
            <p class="field-help">
              {{ isEn
                ? 'This passphrase is never stored on the server. Keep it safe—without it the backup archive cannot be decrypted.'
                : '此口令仅用于本次导出加密派生，服务端绝不保存；若遗失口令，该加密备份文件将无法解密恢复。' }}
            </p>
            <!-- 口令强度条 -->
            <div class="mt-2 space-y-1">
              <div class="grid grid-cols-4 gap-1">
                <span
                  v-for="idx in 4"
                  :key="idx"
                  class="h-1.5 rounded-full transition-colors"
                  :class="idx <= strength.score ? strengthBarColor : 'bg-muted'"
                />
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span :class="strengthTextClass">
                  {{ strengthLabel }}
                </span>
                <span class="mono text-muted-foreground tabular-nums">
                  {{ strength.length }} / {{ BACKUP_MIN_PASSPHRASE_LEN }}+
                </span>
              </div>
            </div>
          </div>

          <div class="field">
            <label for="backup-export-pass2">{{ isEn ? 'Confirm Passphrase' : '确认加密口令' }}</label>
            <input
              id="backup-export-pass2"
              v-model="exportConfirmPassphrase"
              type="password"
              class="input mono"
              autocomplete="new-password"
              :placeholder="isEn ? 'Re-enter passphrase to prevent typos' : '再次输入加密口令防止拼写错误'"
            >
          </div>

          <Checkbox v-model="includeAuditLogs">
            <span>{{ isEn ? 'Include panel audit logs in backup archive' : '在加密备份包中包含历史审计日志' }}</span>
          </Checkbox>

          <div
            v-if="exportError"
            role="alert"
            class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {{ exportError }}
          </div>

          <button
            type="submit"
            class="btn btn--primary"
            :disabled="exporting || !strength.valid || !passphraseMatches"
          >
            <Icon icon="tabler:download" width="16" height="16" />
            <span>{{ exporting ? (isEn ? 'Encrypting & Downloading…' : '正在加密导出…') : (isEn ? 'Verify & Export Encrypted Backup' : 'Tier 2 验密并导出加密备份') }}</span>
          </button>
        </form>
      </div>
    </SectionCard>

    <!-- 卡片 2：两阶段预检恢复 -->
    <SectionCard
      data-setting-id="setting-backup-restore"
      :title="isEn ? 'Two-Phase Dry-Run Verified Restore' : '两阶段预检恢复（Dry-Run → 原子恢复）'"
      :note="isEn ? 'Step 1 dry-run diff preview → Step 2 RESTORE phrase + Tier 2 password · Preserves current admin session' : '先执行第 1 步 Dry-Run 差异预检，再输 RESTORE + Tier 2 验密执行原子恢复'"
    >
      <div class="space-y-5 p-4 sm:p-5">
        <!-- Step 1: 上传、解密口令、模式与 Dry-Run -->
        <div class="max-w-[640px] space-y-4">
          <div class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-primary">
            <span class="inline-flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground">1</span>
            <span>{{ isEn ? 'Step 1 · Select Archive & Run Dry-Run Precheck' : '第 1 步 · 选择备份包并执行 Dry-Run 预校验' }}</span>
          </div>

          <div class="field">
            <div class="flex items-center justify-between gap-2">
              <label for="backup-file-input">{{ isEn ? 'Encrypted Backup File (.enc.json)' : '加密备份文件（.enc.json）' }}</label>
              <button
                v-if="restoreFileName || restorePassphrase || dryRunResult || restoreFileError || dryRunError"
                type="button"
                class="btn btn--xs btn--ghost"
                data-backup-reset-btn
                @click="resetRestoreForm"
              >
                {{ isEn ? 'Reset' : '清空重选' }}
              </button>
            </div>
            <input
              id="backup-file-input"
              ref="fileInputRef"
              type="file"
              accept=".json,.enc.json,application/json"
              class="input py-1.5 text-xs"
              @change="onBackupFileChange"
            >
            <p v-if="restoreFileName && !restoreFileError" class="mono m-0 mt-1 inline-flex items-center gap-1 text-xs text-success">
              <Icon icon="tabler:check" width="13" height="13" class="shrink-0" aria-hidden="true" />
              <span>{{ restoreFileName }} ({{ formatBytes(restoreFileSize) }})</span>
            </p>
            <p v-if="restoreFileError" role="alert" class="m-0 mt-1 text-xs text-destructive">
              {{ restoreFileError }}
            </p>
          </div>

          <div class="field">
            <label for="backup-restore-pass">{{ isEn ? 'Decryption Passphrase' : '备份解密口令' }}</label>
            <input
              id="backup-restore-pass"
              v-model="restorePassphrase"
              type="password"
              class="input mono"
              autocomplete="off"
              :placeholder="isEn ? 'Enter the passphrase used during export' : '输入导出该备份时设置的加密口令'"
            >
          </div>

          <div class="field">
            <label>{{ isEn ? 'Restore Mode' : '恢复模式' }}</label>
            <SegmentedControl
              :model-value="restoreMode"
              :options="modeOptions"
              :aria-label="isEn ? 'Backup restore mode' : '备份恢复模式'"
              @update:model-value="v => restoreMode = String(v) as BackupRestoreMode"
            />
            <p class="field-help">
              {{ isEn
                ? 'merge inserts missing records and keeps existing ones; replace overwrites backed-up tables atomically while keeping your active admin session.'
                : 'merge 模式增量合并并保留现有记录；replace 模式按事务全量覆盖业务表，且绝不破坏当前管理员会话。' }}
            </p>
          </div>

          <div
            v-if="dryRunError"
            role="alert"
            class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {{ dryRunError }}
          </div>

          <button
            type="button"
            class="btn"
            :disabled="dryRunning || !restoreBackupPayload || !restorePassphrase"
            @click="runDryRun"
          >
            <Icon icon="tabler:file-search" width="15" height="15" />
            <span>{{ dryRunning ? (isEn ? 'Running Dry-Run…' : '正在解密预检…') : (isEn ? 'Run Step 1 Dry-Run Check' : '执行第 1 步 Dry-Run 预校验') }}</span>
          </button>
        </div>

        <!-- Dry-Run 结构化差异结果表 -->
        <div
          v-if="dryRunResult"
          class="space-y-3 rounded-xl border p-4"
          :class="dryRunResult.ok
            ? 'border-primary/35 bg-success/5'
            : 'border-destructive/35 bg-destructive/5'"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-sm font-semibold">
              <Icon
                :icon="dryRunResult.ok ? 'tabler:circle-check' : 'tabler:alert-triangle'"
                width="18"
                height="18"
                :class="dryRunResult.ok ? 'text-success' : 'text-destructive'"
              />
              <span>
                {{ dryRunResult.ok
                  ? (isEn ? 'Dry-Run Precheck Passed' : 'Dry-Run 预校验通过，可核对以下差异清单')
                  : (isEn ? 'Dry-Run Precheck Failed' : 'Dry-Run 预校验未通过') }}
              </span>
            </div>
            <span class="mono text-xs text-muted-foreground">
              v{{ dryRunResult.version || '1' }} · {{ formatIso(dryRunResult.exportedAt) }} · {{ dryRunResult.mode }}
            </span>
          </div>

          <!-- 实体数量表 -->
          <div v-if="dryRunCountEntries.length > 0" class="overflow-x-auto rounded-lg border border-border bg-card">
            <table class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="border-b border-border bg-muted/50 text-muted-foreground">
                  <th class="px-3.5 py-2 font-medium">{{ isEn ? 'Entity' : '数据实体' }}</th>
                  <th class="px-3.5 py-2 text-right font-medium">{{ isEn ? 'Records to Restore' : '待恢复条目数' }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="[key, count] in dryRunCountEntries"
                  :key="key"
                  class="border-b border-border/60 last:border-b-0"
                >
                  <td class="px-3.5 py-2 font-medium text-foreground">{{ entityLabel(key) }}</td>
                  <td class="mono px-3.5 py-2 text-right font-semibold tabular-nums text-foreground">{{ count }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-if="normalizedConflicts.length > 0" class="space-y-1.5">
            <div class="text-xs font-semibold text-destructive">
              {{ isEn ? `Conflicts (${normalizedConflicts.length})` : `冲突项（${normalizedConflicts.length}）` }}
            </div>
            <div class="overflow-hidden rounded-lg border border-destructive/25 bg-card">
              <ul class="m-0 divide-y divide-border/70 p-0 list-none">
                <li
                  v-for="(item, i) in normalizedConflicts"
                  :key="`${item.entity}-${item.key}-${i}`"
                  class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <span class="shrink-0 rounded border border-border bg-muted/70 px-1.5 py-0.5 font-medium text-foreground">
                      {{ item.entityLabel }}
                    </span>
                    <span class="mono min-w-0 break-all text-foreground">{{ item.key }}</span>
                  </div>
                  <span
                    v-if="item.isStructured && item.actionLabel"
                    class="shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium"
                    :class="conflictActionBadgeClass(item.tone)"
                  >
                    {{ item.actionLabel }}
                  </span>
                </li>
              </ul>
            </div>
          </div>

          <div v-if="(dryRunResult.warnings?.length ?? 0) > 0" class="space-y-1">
            <div class="text-xs font-semibold text-warning">
              {{ isEn ? `Warnings (${dryRunResult.warnings.length})` : `注意事项（${dryRunResult.warnings.length}）` }}
            </div>
            <ul class="m-0 list-disc space-y-1 pl-5 text-xs text-warning">
              <li v-for="(item, i) in dryRunResult.warnings" :key="i">{{ item }}</li>
            </ul>
          </div>
        </div>

        <!-- Step 2: 原子恢复门禁（未过 Dry-Run 严格锁定） -->
        <div class="max-w-[640px] space-y-3 border-t border-border pt-4">
          <div class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-foreground">
            <span class="inline-flex size-5 items-center justify-center rounded-full bg-destructive text-destructive-foreground">2</span>
            <span>{{ isEn ? 'Step 2 · Confirm RESTORE & Execute Atomic Import' : '第 2 步 · 确认 RESTORE 并执行原子恢复' }}</span>
          </div>

          <div class="rounded-lg border border-primary/30 bg-success/8 px-3 py-2 text-xs text-success">
            <Icon icon="tabler:shield-check" width="14" height="14" class="mr-1 inline-block align-text-bottom" />
            {{ isEn
              ? 'Session Safety Guarantee: Atomic restore preserves your current administrator user and active login session (Tier 0 anti-lockout).'
              : '会话安全承诺：事务恢复过程自动保护当前管理员账号与活跃登录会话，绝不会导致管理员自锁死或踢下线。' }}
          </div>

          <LockedControlGuard
            :locked="!dryRunReady"
            :reason="isEn
              ? 'Complete Step 1 Dry-Run verification with ok=true first to unlock Step 2 atomic restore.'
              : '请先完成第 1 步 Dry-Run 预校验并通过后再解锁第 2 步原子恢复操作。'"
          >
            <div class="space-y-3 rounded-xl border border-border bg-muted/25 p-4">
              <Checkbox v-model="acknowledged" align="start">
                <span>
                  {{ isEn
                    ? 'I have reviewed the dry-run entity counts, conflicts, and warnings and understand this writes to the panel database.'
                    : '我已核对上方 Dry-Run 待恢复实体清单、冲突项与警告，确认立即写入面板数据库。' }}
                </span>
              </Checkbox>

              <div class="field">
                <label for="backup-confirm-phrase">
                  {{ isEn ? `Type "${BACKUP_RESTORE_PHRASE}" to confirm` : `请输入确认词「${BACKUP_RESTORE_PHRASE}」以解锁提交` }}
                </label>
                <input
                  id="backup-confirm-phrase"
                  v-model="confirmPhrase"
                  type="text"
                  class="input mono"
                  autocomplete="off"
                  spellcheck="false"
                  :placeholder="BACKUP_RESTORE_PHRASE"
                >
              </div>

              <div
                v-if="restoreError"
                role="alert"
                class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {{ restoreError }}
              </div>

              <p
                v-if="dryRunReady && !restoreGate.allowed && restoreGate.reason"
                class="m-0 text-xs text-warning"
              >
                {{ restoreGate.reason }}
              </p>

              <button
                type="button"
                class="btn btn--danger"
                :disabled="restoring || !restoreGate.allowed"
                @click="executeRestore"
              >
                <Icon icon="tabler:database-import" width="15" height="15" />
                <span>{{ restoring ? (isEn ? 'Restoring…' : '正在原子恢复…') : (isEn ? 'Verify Tier 2 & Execute Restore' : 'Tier 2 验密并执行原子恢复') }}</span>
              </button>
            </div>
          </LockedControlGuard>

          <!-- 恢复完成回执 -->
          <div
            v-if="restoreResult?.ok"
            class="rounded-xl border border-primary/35 bg-success/10 p-3.5 text-xs"
          >
            <div class="font-semibold text-success">
              {{ isEn ? 'Restore Completed Successfully' : '加密备份恢复成功' }}
            </div>
            <div v-if="restoredEntries.length > 0" class="mt-2 flex flex-wrap gap-2">
              <span
                v-for="[k, v] in restoredEntries"
                :key="k"
                class="mono rounded-md border border-primary/25 bg-card px-2 py-0.5 text-foreground tabular-nums"
              >
                {{ entityLabel(k) }}: {{ v }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </SectionCard>

    <!-- 低频加密格式说明默认折叠 -->
    <CollapsibleSection
      id="setting-backup-spec"
      :title="isEn ? 'Encryption Format & Restore Safety Notes' : '加密封装格式与事务恢复说明（默认折叠）'"
      icon="tabler:lock-check"
      :default-open="false"
    >
      <ul class="m-0 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
        <li>{{ isEn ? 'Export files derive an encryption key from your ≥12-char passphrase via WebCrypto PBKDF2-SHA256 and seal the payload with AES-256-GCM.' : '导出文件使用 ≥12 位用户口令经 WebCrypto PBKDF2-SHA256 派生密钥，并以 AES-256-GCM 认证加密封装，服务端不保存导出密码。' }}</li>
        <li>{{ isEn ? 'Wrong passphrases or tampered ciphertext fail AEAD tag verification immediately during dry-run with zero database mutations.' : '口令错误或文件被篡改会在第 1 步 Dry-Run 认证标签校验阶段直接拒收，绝不触碰数据库。' }}</li>
        <li>{{ isEn ? 'Both export and restore operations are logged into immutable audit_logs (backup_export / backup_import).' : '加密导出与恢复操作均强制经 Tier 2 管理员密码校验并写入不可变审计日志（backup_export / backup_import）。' }}</li>
      </ul>
    </CollapsibleSection>
  </div>
</template>
