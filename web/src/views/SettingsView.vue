<script setup lang="ts">
/**
 * 系统设置（CFSMX 6 个三级深链子域，主切换完全由左侧导航树承接，不再重复顶栏主 Tab）：
 * - general: 常规与安全策略（含 admin_action_delay_secs、三态主题、语言、密度与低频关于折叠）
 * - auth: 账号安全与认证（TOTP、Tier 2 二次验密改密、会话吊销、Tier 0 自锁保护与 Passkey 就绪卡）
 * - cloudflare: Cloudflare 单一主凭据与多维权限体检（Wave 2 就绪）
 * - notify: 通知渠道矩阵 + Telegram Bot 双向控制（Wave 3 就绪）
 * - backup: AES-256-GCM 加密备份与 dry-run 恢复（Wave 3 就绪）
 * - audit: 面板审计日志 + OCI 官方云端审计日志
 */
import { Icon } from '@iconify/vue'
import { computed, defineAsyncComponent, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t, fmtDateTime, locale, setLocale, LOCALES, type Locale } from '@/i18n'
import { useStore } from '@/store'
import { updateAdminActionDelay } from '@/store/data'
import { useTheme, type ThemeMode } from '@/composables/useTheme'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { focusSettingTarget, normalizeSettingsSection, type SettingsSectionId } from '@/lib/navigation'
import { validateChatIdToken } from '@/lib/tagChips'
import { acctColor, copy } from '@/lib/format'
import { auth, insights, http, type AuditEntryDTO } from '@/api'
import { actionLabel, auditDetail, auditTarget } from '@/lib/audit'
import MaskedText from '@/components/MaskedText.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SectionCard from '@/components/SectionCard.vue'
import SwitchRow from '@/components/SwitchRow.vue'
import KeyValueList from '@/components/KeyValueList.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import QrCode from '@/components/QrCode.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import TagChipInput from '@/components/cfsmx/TagChipInput.vue'

const CloudAuditPanel = defineAsyncComponent(() => import('@/components/CloudAuditPanel.vue'))
const NotificationsView = defineAsyncComponent(() => import('@/views/NotificationsView.vue'))

const route = useRoute()
const router = useRouter()
const { state, ask, toast, toastError, updateOptions, logout } = useStore()
const { themeMode, setThemeMode } = useTheme()

const isEn = computed(() => locale.value === 'en')
const section = computed<SettingsSectionId>(() => normalizeSettingsSection(route.query.section))

const sectionMeta = computed(() => {
  const map: Record<SettingsSectionId, { title: string; sub: string }> = {
    general: {
      title: isEn.value ? 'General & Safety Policy' : '常规与安全策略',
      sub: isEn.value
        ? 'Global undo delay, destructive action guardrails, tri-state theme, language, and background sync intervals.'
        : '配置全局延迟撤回秒数、高危操作防呆、三态外观与 Dark Reader 协同、语言及后台同步间隔。'
    },
    auth: {
      title: isEn.value ? 'Auth & Security' : '账号安全与认证',
      sub: isEn.value
        ? 'TOTP 2FA enrollment, Tier 2 password verification, active session revocation, and Tier 0 self-lockout protection.'
        : '管理两步验证（TOTP）、Tier 2 二次验密口令修改、活跃会话吊销与 Tier 0 管理员防自锁死保护。'
    },
    cloudflare: {
      title: isEn.value ? 'Cloudflare Credentials' : 'Cloudflare 凭据与权限体检',
      sub: isEn.value
        ? 'Single primary API Token with read-only multi-dimensional permission checks for DDNS & DNS sync.'
        : '极简单一主凭据架构：无副作用多维只读权限体检、缺失权限芯片外显与按缺权一键补权闭环。'
    },
    notify: {
      title: isEn.value ? 'Notifications & TG Bot' : '通知渠道与 TG Bot',
      sub: isEn.value
        ? 'Notification channel matrix, event subscriptions, and optional Telegram Bot bidirectional commands.'
        : '多渠道告警矩阵、事件订阅配置，以及可选 Telegram Bot 双向指令与每日定时播报。'
    },
    backup: {
      title: isEn.value ? 'Backup & Data Restore' : '备份与数据恢复',
      sub: isEn.value
        ? 'Passphrase-encrypted full export (HKDF + AES-256-GCM) and dry-run verified transactional restore.'
        : '支持导出口令 HKDF + AES-256-GCM 全量加密备份（绝不裸导私钥）与 dry-run 差异预检恢复。'
    },
    audit: {
      title: isEn.value ? 'Audit Logs' : '审计日志',
      sub: isEn.value
        ? 'Immutable panel operation trail with full CSV export and read-only OCI Cloud Audit events.'
        : '不可变面板操作审计日志（支持按账号/动作筛选与全量 CSV 导出）及 OCI 官方云端审计。'
    }
  }
  return map[section.value]
})

/* ---------- 常规与安全策略：延迟撤回秒数 ---------- */

const delayDraft = ref(state.options.adminActionDelaySecs)
const savingDelay = ref(false)
watch(() => state.options.adminActionDelaySecs, (v) => {
  delayDraft.value = v
})

const delayPresets = [0, 5, 10, 15, 30]

async function saveDelaySecs(nextVal?: number) {
  const target = nextVal !== undefined ? nextVal : Number(delayDraft.value)
  if (!Number.isFinite(target) || target < 0 || target > 60) {
    delayDraft.value = state.options.adminActionDelaySecs
    toast({
      tone: 'danger',
      title: isEn.value ? 'Delay must be between 0 and 60 seconds' : '延迟撤回秒数必须介于 0 到 60 秒之间'
    })
    return
  }
  const clamped = Math.round(target)
  if (clamped === state.options.adminActionDelaySecs) {
    delayDraft.value = clamped
    return
  }
  delayDraft.value = clamped
  savingDelay.value = true
  try {
    const res = await updateAdminActionDelay(clamped, {
      title: isEn.value ? 'Verify Admin Password (Tier 2)' : '修改延迟撤回秒数（Tier 2 二次验密）',
      description: isEn.value
        ? `Changing global danger action undo delay to ${clamped}s requires Tier 2 administrator password verification.`
        : `将高危操作全局延迟撤回秒数调整为 ${clamped} 秒需先完成 Tier 2 管理员密码二次验证。`
    })
    if (!res.saved) {
      delayDraft.value = state.options.adminActionDelaySecs
    }
  } finally {
    savingDelay.value = false
  }
}

const themeOptions = computed(() => [
  { value: 'system', label: isEn.value ? 'System' : '跟随系统' },
  { value: 'light', label: isEn.value ? 'Light' : '浅色' },
  { value: 'dark', label: isEn.value ? 'Dark' : '深色' }
])

function onThemeSelect(val: string | number | boolean) {
  setThemeMode(String(val) as ThemeMode)
  state.theme = String(val) as 'system' | 'light' | 'dark'
}

const languageGroups = [{ label: '', options: LOCALES.map(l => ({ value: l.value, label: l.label })) }]

const retentionGroups = computed(() => [{
  label: '',
  options: [
    { value: '0', label: t.settingsPage.keepForever },
    { value: '30', label: t.settingsPage.nDays(30) },
    { value: '90', label: t.settingsPage.nDays(90) },
    { value: '180', label: t.settingsPage.nDays(180) },
    { value: '365', label: t.settingsPage.oneYear }
  ]
}])

function confirmRetention(days: number) {
  if (days === state.options.auditRetentionDays) return
  if (days === 0) {
    void updateOptions({ auditRetentionDays: 0 })
    return
  }
  ask({
    level: 2,
    title: t.settingsPage.retentionTitle(days),
    body: t.settingsPage.retentionBody(days),
    okLabel: t.settingsPage.setDays(days),
    onConfirm: async () => { await updateOptions({ auditRetentionDays: days }) }
  })
}

const checkIntervalGroups = computed(() => [{
  label: '',
  options: [
    { value: '0', label: t.settingsPage.off },
    { value: '1', label: t.settingsPage.hourly },
    { value: '6', label: t.settingsPage.everyNHours(6) },
    { value: '12', label: t.settingsPage.everyNHours(12) },
    { value: '24', label: t.settingsPage.daily },
    { value: '72', label: t.settingsPage.every3Days },
    { value: '168', label: t.settingsPage.weekly }
  ]
}])

const syncIntervalGroups = computed(() => [{
  label: '',
  options: [
    { value: '2', label: t.settingsPage.everyNMin(2) },
    { value: '5', label: t.settingsPage.everyNMin(5) },
    { value: '10', label: t.settingsPage.everyNMin(10) },
    { value: '30', label: t.settingsPage.everyNMin(30) },
    { value: '60', label: t.settingsPage.hourly },
    { value: '360', label: t.settingsPage.everyNHours(6) },
    { value: '1440', label: t.settingsPage.daily }
  ]
}])

const aboutItems = computed(() => [
  { k: t.settingsPage.kVersion, v: state.version || 'dev', mono: true },
  { k: t.settingsPage.kHome, v: 'github.com/jsongmax/oci-core', href: 'https://github.com/jsongmax/oci-core', mono: true },
  { k: t.settingsPage.kFrontend, v: 'Vue 3 + Tailwind CSS v4 (CFSMX Emerald)' },
  { k: t.settingsPage.kDb, v: 'SQLite (WAL)', mono: true },
  { k: t.settingsPage.kSync, v: t.settingsPage.vSync(state.options.syncIntervalMinutes) },
  {
    k: t.settingsPage.kCheck,
    v: state.options.checkIntervalHours > 0
      ? t.settingsPage.vCheck(state.options.checkIntervalHours)
      : t.settingsPage.vCheckOff
  },
  { k: t.settingsPage.kLive, v: state.live ? t.settingsPage.vLiveOk : t.settingsPage.vLiveDown, tone: state.live ? 'var(--success)' : 'var(--warning)' }
])

/* ---------- 账号安全与认证（TOTP / Tier 2 / Tier 0） ---------- */

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const changingPassword = ref(false)
const totpEnabled = ref(state.totpEnabled)
const reauthToggleLocked = computed(() => !totpEnabled.value && !state.options.reauthForDanger)

function goBindTotp() {
  void router.push({ path: '/settings', query: { section: 'auth', focus: 'setting-totp' } })
}

async function loadMe() {
  try {
    const me = await auth.me()
    totpEnabled.value = me.totpEnabled
    state.totpEnabled = me.totpEnabled
  } catch {
    // ignore
  }
}

const totpBusy = ref(false)
const totpSecret = ref('')
const totpUri = ref('')
const enrollCode = ref('')
const disablePassword = ref('')
const disableCode = ref('')
const showDisable = ref(false)

const secretChunks = computed(() =>
  totpSecret.value.replace(/\s+/g, '').match(/.{1,4}/g) ?? []
)

async function startEnroll() {
  totpBusy.value = true
  try {
    const setup = await auth.totpSetup()
    totpSecret.value = setup.secret
    totpUri.value = setup.uri
    enrollCode.value = ''
  } catch (err) {
    toastError(t.settingsPage.secretFailed, err)
  } finally {
    totpBusy.value = false
  }
}

async function confirmEnroll() {
  if (enrollCode.value.trim().length !== 6) {
    toast({ tone: 'danger', title: t.settingsPage.need6 })
    return
  }
  totpBusy.value = true
  try {
    await auth.totpEnable(enrollCode.value.trim())
    totpSecret.value = ''
    totpUri.value = ''
    enrollCode.value = ''
    await loadMe()
    toast({ tone: 'success', title: t.settingsPage.totpEnabled })
  } catch (err) {
    toastError(t.settingsPage.bindFailed, err)
  } finally {
    totpBusy.value = false
  }
}

function askDisable() {
  ask({
    level: 2,
    title: t.settingsPage.disableTitle,
    body: t.settingsPage.disableBody,
    okLabel: t.settingsPage.continueDisable,
    undoable: false,
    onConfirm: () => { showDisable.value = true }
  })
}

async function confirmDisable() {
  if (!disablePassword.value || disableCode.value.trim().length !== 6) {
    toast({ tone: 'danger', title: t.settingsPage.needPwAndCode })
    return
  }
  totpBusy.value = true
  try {
    const result = await auth.totpDisable(disablePassword.value, disableCode.value.trim())
    showDisable.value = false
    disablePassword.value = ''
    disableCode.value = ''
    await loadMe()
    toast({ tone: 'warning', title: t.settingsPage.totpDisabled, body: result.message }, 9000)
  } catch (err) {
    toastError(t.settingsPage.disableFailed, err)
  } finally {
    totpBusy.value = false
  }
}

async function changePassword() {
  if (newPassword.value.length < 10) {
    toast({ tone: 'danger', title: t.settingsPage.pwTooShort })
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    toast({ tone: 'danger', title: t.settingsPage.pwMismatch })
    return
  }

  // Tier 2 二次密码校验（先走 /api/auth/verify-password，校验通过后附带 admin_password）
  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Verify Admin Password (Tier 2)' : '修改管理员密码（Tier 2 二次验密）',
    description: isEn.value
      ? 'Changing the administrator password revokes all active sessions. Verify your current password first.'
      : '修改管理员登录密码将吊销全部活跃会话，请先通过 Tier 2 二次验密确认当前身份。',
    force: true
  })
  if (!verified.verified) return

  changingPassword.value = true
  try {
    const result = await auth.changePassword(currentPassword.value || verified.password || '', newPassword.value, verified.password)
    toast({ tone: 'success', title: t.settingsPage.pwUpdated, body: result.message })
    await logout()
    await router.push('/login')
  } catch (err) {
    toastError(t.settingsPage.pwFailed, err)
  } finally {
    changingPassword.value = false
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
  }
}

function revokeAll() {
  ask({
    level: 2,
    title: t.settingsPage.revokeTitle,
    body: t.settingsPage.revokeBody,
    target: state.username || 'admin',
    okLabel: t.settingsPage.revokeAll,
    onConfirm: async () => {
      try {
        await http.post('/api/auth/sessions/revoke-all')
        toast({ tone: 'warning', title: t.settingsPage.revoked })
        await logout()
        await router.push('/login')
      } catch (err) {
        toastError(t.settingsPage.actionFailed, err)
      }
    }
  })
}

async function testTier2Now() {
  const res = await requestSecondaryPassword({
    title: isEn.value ? 'Tier 2 Password Check' : 'Tier 2 管理员二次验密测试',
    description: isEn.value
      ? 'Calls POST /api/auth/verify-password to validate your administrator session.'
      : '调用 POST /api/auth/verify-password 验证当前管理员密码并刷新提权窗口。',
    force: true
  })
  if (res.verified) {
    toast({
      tone: 'success',
      title: isEn.value ? 'Tier 2 verification succeeded' : 'Tier 2 管理员密码校验通过'
    })
  }
}

/* ---------- Cloudflare / TG Bot / Backup 就绪态数据 ---------- */

const cfDepChips = computed<DepChipItem[]>(() => [
  { key: 'cf-token', label: isEn.value ? 'Primary CF Token Not Configured' : '未配置 Cloudflare 主凭据', status: 'missing' },
  { key: 'cf-dns', label: isEn.value ? 'Zone DNS:Edit' : 'Zone DNS:Edit 权限', status: 'unknown' },
  { key: 'cf-zone', label: isEn.value ? 'Zone:Read' : 'Zone:Read 权限', status: 'unknown' }
])

const tgAllowedChats = ref('')

async function testBackupTier2() {
  const res = await requestSecondaryPassword({
    title: isEn.value ? 'Verify Password for Encrypted Backup' : '备份恢复二次验密（Tier 2）',
    description: isEn.value
      ? 'Full backup restore requires Tier 2 administrator password verification and dry-run diff review.'
      : '全量加密备份恢复前强制要求 Tier 2 管理员密码校验与 dry-run 差异核对。'
  })
  if (res.verified) {
    toast({
      tone: 'info',
      title: isEn.value ? 'Tier 2 gate passed' : 'Tier 2 验密已通过',
      body: isEn.value ? 'Encrypted backup & dry-run restore endpoints land in Wave 3.' : 'Wave 3 接入 backupsvc 后即可直接导出/预检恢复加密包。'
    })
  }
}

/* ---------- 审计日志 ---------- */

const auditSource = ref<'panel' | 'cloud'>('panel')
const audit = ref<AuditEntryDTO[]>([])
const auditLoading = ref(false)
const auditMore = ref(false)
const auditTotal = ref<number | null>(null)
const auditAccountFilter = ref('')
const auditActionFilter = ref('')

const AUDIT_PAGE = 100

const auditAccountGroups = computed(() => [{
  label: '',
  options: [
    { value: '', label: t.settingsPage.allAccounts },
    ...state.accounts.map(a => ({
      value: a.id,
      label: `${a.code} · ${a.alias}`,
      dot: acctColor(a.colorIndex)
    }))
  ]
}])

const auditActionGroups = computed(() => [{
  label: '',
  options: [
    { value: '', label: t.settingsPage.allActions },
    ...Object.entries(t.enums.audit).map(([key, label]) => ({ value: key, label }))
  ]
}])

const hasAuditFilter = computed(() => !!auditAccountFilter.value || !!auditActionFilter.value)
function clearAuditFilters() {
  auditAccountFilter.value = ''
  auditActionFilter.value = ''
}

let auditSeq = 0
async function loadAudit(append = false) {
  const seq = ++auditSeq
  auditLoading.value = true
  try {
    const lastEntry = append ? audit.value[audit.value.length - 1] : undefined
    const beforeId = lastEntry?.id
    const res = await insights.audit({
      accountId: auditAccountFilter.value || undefined,
      action: auditActionFilter.value || undefined,
      limit: AUDIT_PAGE,
      beforeId
    })
    if (seq !== auditSeq) return
    audit.value = append ? [...audit.value, ...res.entries] : res.entries
    auditMore.value = res.hasMore
    auditTotal.value = res.total ?? null
  } catch (err) {
    if (seq === auditSeq) toastError(t.settingsPage.auditFailed, err)
  } finally {
    if (seq === auditSeq) auditLoading.value = false
  }
}

watch([auditAccountFilter, auditActionFilter], () => { void loadAudit(false) })

const codeOf = (id: string) => (id ? state.accounts.find(a => a.id === id)?.code ?? '—' : '—')
const colorOf = (id: string) => {
  const a = id ? state.accounts.find(x => x.id === id) : undefined
  return a ? acctColor(a.colorIndex) : 'var(--border-default)'
}
const auditTime = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : fmtDateTime(d).replace(/\//g, '-')
}

function exportCsv() {
  if (audit.value.length === 0) {
    toast({ tone: 'warning', title: t.settingsPage.nothingToExport })
    return
  }
  if (import.meta.env.VITE_DEMO === 'true') {
    toast({ tone: 'info', title: t.settingsPage.demoNoExport, body: t.settingsPage.demoNoExportBody })
    return
  }
  window.location.href = `/api/audit/export?lang=${encodeURIComponent(locale.value)}`
}

const auditNote = computed(() => {
  const loaded = audit.value.length
  if (auditTotal.value === null) return t.settingsPage.auditLoaded(loaded)
  if (auditTotal.value <= loaded) return t.settingsPage.auditAll(loaded)
  return t.settingsPage.auditPartial(loaded, auditTotal.value)
})

async function consumeFocusParam() {
  const focusId = typeof route.query.focus === 'string' ? route.query.focus : ''
  if (!focusId) return
  await nextTick()
  setTimeout(() => focusSettingTarget(focusId), 80)
  const nextQuery = { ...route.query }
  delete nextQuery.focus
  void router.replace({ path: route.path, query: nextQuery })
}

onMounted(() => {
  void loadMe()
  if (section.value === 'audit') void loadAudit()
  void consumeFocusParam()
})

watch(section, (sec) => {
  if (sec === 'audit') void loadAudit()
})
watch(() => route.query.focus, () => { void consumeFocusParam() })
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div>
        <h1 class="page-title m-0">{{ sectionMeta.title }}</h1>
        <p class="page-sub">{{ sectionMeta.sub }}</p>
      </div>
    </header>

    <Transition name="swap" mode="out-in">
      <div :key="section" class="space-y-4">
        <!-- 1. 常规与安全策略 -->
        <template v-if="section === 'general'">
          <SectionCard :title="t.settingsPage.dangerOps" :note="t.settingsPage.dangerOpsNote">
            <!-- 全局延迟撤回秒数（admin_action_delay_secs） -->
            <div data-setting-id="setting-admin-delay" class="chk border-b border-border">
              <div class="chk__text">
                <div class="flex items-center gap-1.5">
                  <span class="chk__title">
                    {{ isEn ? 'Global Danger Action Undo Delay (admin_action_delay_secs)' : '高危操作全局延迟撤回秒数' }}
                  </span>
                  <FieldHelpTip
                    :text="isEn
                      ? 'Range 0–60s (default 10s). When > 0, confirmed Tier 1 actions enter the global BottomStack countdown bar before executing. When 0, actions execute immediately with no undo promise.'
                      : '范围 0–60 秒（默认 10 秒）。大于 0 时，Tier 1 高危确认后进入跨页全局浮动撤回条；设为 0 时确认后立即执行且不承诺可撤回。'"
                  />
                </div>
                <div class="chk__sub">
                  {{ isEn
                    ? `Current: ${state.options.adminActionDelaySecs}s. Applies across all views via the global BottomStack bar.`
                    : `当前生效：${state.options.adminActionDelaySecs} 秒（0 表示立即执行）。修改后跨全站高危确认框即时生效。` }}
                </div>
                <div class="mt-2 flex flex-wrap items-center gap-1.5">
                  <button
                    v-for="preset in delayPresets"
                    :key="preset"
                    type="button"
                    class="pill"
                    :class="{ 'is-active': state.options.adminActionDelaySecs === preset }"
                    :disabled="savingDelay"
                    @click="saveDelaySecs(preset)"
                  >
                    {{ preset === 0 ? (isEn ? '0s (Immediate)' : '0 秒（立即）') : `${preset}s` }}
                  </button>
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-2">
                <input
                  v-model.number="delayDraft"
                  type="number"
                  min="0"
                  max="60"
                  step="1"
                  class="input mono w-20 text-right tabular-nums"
                  :aria-label="isEn ? 'Undo delay seconds' : '延迟撤回秒数'"
                  @keydown.enter.prevent="saveDelaySecs()"
                >
                <button
                  type="button"
                  class="btn btn--sm btn--primary"
                  :disabled="savingDelay || delayDraft === state.options.adminActionDelaySecs"
                  @click="saveDelaySecs()"
                >
                  {{ savingDelay ? t.common.saving : t.common.save }}
                </button>
              </div>
            </div>

            <SwitchRow
              :model-value="state.options.allowTerminate"
              :title="t.settingsPage.allowTerminate"
              :sub="t.settingsPage.allowTerminateSub"
              @update:model-value="v => updateOptions({ allowTerminate: v })"
            />
            <SwitchRow
              :model-value="state.options.allowBulk"
              :title="t.settingsPage.allowBulk"
              :sub="t.settingsPage.allowBulkSub"
              @update:model-value="v => updateOptions({ allowBulkActions: v })"
            />
            <div class="swrow-guard" :class="{ 'is-locked': reauthToggleLocked }">
              <LockedControlGuard
                :locked="reauthToggleLocked"
                :reason="isEn
                  ? 'Bind Two-Factor Auth (TOTP) first before enabling danger-action TOTP re-verification.'
                  : '未绑定两步验证（TOTP），请先完成绑定再开启危险操作二次验码保护。'"
                :action-label="isEn ? 'Bind TOTP in Auth & Security' : '前往「账号安全与认证」绑定 TOTP'"
                :action="goBindTotp"
              >
                <SwitchRow
                  :model-value="state.options.reauthForDanger"
                  :title="t.settingsPage.reauth"
                  :sub="t.settingsPage.reauthSub"
                  @update:model-value="v => updateOptions({ requireTotpForDanger: v })"
                />
              </LockedControlGuard>
            </div>
            <SwitchRow
              :model-value="state.options.confirmForceRestart"
              :title="t.settingsPage.confirmForce"
              :sub="t.settingsPage.confirmForceSub"
              @update:model-value="v => updateOptions({ confirmForceRestart: v })"
            />
          </SectionCard>

          <SectionCard :title="t.settingsPage.themeDensity">
            <div data-setting-id="setting-theme-mode" class="chk border-b border-border">
              <div class="chk__text">
                <div class="flex items-center gap-1.5">
                  <span class="chk__title">{{ isEn ? 'Appearance Theme (Local)' : '本机外观主题（三态）' }}</span>
                  <FieldHelpTip
                    :text="isEn
                      ? 'Follows Dark Reader official protocol: dark mode locks darkreader-lock (1 meta), light mode removes it (0 meta).'
                      : '遵循 Dark Reader 官方协议：深色态注入唯一 darkreader-lock 防二次反色，浅色态彻底移除以尊重扩展用户。'"
                  />
                </div>
                <div class="chk__sub">
                  {{ isEn ? 'System / Light / Dark synced with OKLCH Emerald tokens.' : '支持跟随系统 / 浅色翡翠 / 深邃墨色，首屏零闪屏切换。' }}
                </div>
              </div>
              <SegmentedControl
                :model-value="themeMode"
                :options="themeOptions"
                :aria-label="isEn ? 'Theme mode' : '外观主题模式'"
                @update:model-value="onThemeSelect"
              />
            </div>

            <SwitchRow
              :model-value="state.density === 'compact'"
              :title="t.settingsPage.compact"
              :sub="t.settingsPage.compactSub"
              :value="state.density === 'comfy' ? '56px' : '44px'"
              @update:model-value="state.density = state.density === 'comfy' ? 'compact' : 'comfy'"
            />
            <SwitchRow
              v-model="state.options.reduceMotion"
              :title="t.settingsPage.reduceMotion"
              :sub="t.settingsPage.reduceMotionSub"
            />
            <SwitchRow
              v-model="state.privacyMode"
              :title="t.settingsPage.privacyMask"
              :sub="t.settingsPage.privacyMaskSub"
            />
          </SectionCard>

          <SectionCard :title="t.settingsPage.language" :note="t.settingsPage.languageNote">
            <div class="chk border-b border-border">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.uiLanguage }}</div>
                <div class="chk__sub">{{ t.settingsPage.uiLanguageSub }}</div>
              </div>
              <SelectMenu
                class="chk__select"
                :model-value="locale"
                :groups="languageGroups"
                :min-width="128"
                :aria-label="t.settingsPage.uiLanguage"
                @update:model-value="v => setLocale(v as Locale)"
              />
            </div>
            <div class="chk">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.notifyLanguage }}</div>
                <div class="chk__sub">{{ t.settingsPage.notifyLanguageSub }}</div>
              </div>
              <SelectMenu
                class="chk__select"
                :model-value="state.options.notifyLanguage"
                :groups="languageGroups"
                :min-width="128"
                :aria-label="t.settingsPage.notifyLanguage"
                @update:model-value="v => updateOptions({ language: String(v) })"
              />
            </div>
          </SectionCard>

          <SectionCard :title="t.settingsPage.bgSync" :note="t.settingsPage.bgSyncNote">
            <div class="chk border-b border-border">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.syncInterval }}</div>
                <div class="chk__sub">{{ t.settingsPage.syncIntervalSub }}</div>
              </div>
              <SelectMenu
                class="chk__select"
                :model-value="String(state.options.syncIntervalMinutes)"
                :groups="syncIntervalGroups"
                :min-width="128"
                :aria-label="t.settingsPage.syncIntervalLabel"
                @update:model-value="v => updateOptions({ syncIntervalMinutes: Number(v) })"
              />
            </div>
            <div class="chk border-b border-border">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.checkInterval }}</div>
                <div class="chk__sub">{{ t.settingsPage.checkIntervalSub }}</div>
              </div>
              <SelectMenu
                class="chk__select"
                :model-value="String(state.options.checkIntervalHours)"
                :groups="checkIntervalGroups"
                :min-width="128"
                :aria-label="t.settingsPage.checkIntervalLabel"
                @update:model-value="v => updateOptions({ checkIntervalHours: Number(v) })"
              />
            </div>
            <div class="chk">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.retentionPeriod }}</div>
                <div class="chk__sub">{{ t.settingsPage.retentionSub }}</div>
              </div>
              <SelectMenu
                class="chk__select"
                :model-value="String(state.options.auditRetentionDays)"
                :groups="retentionGroups"
                :min-width="128"
                :aria-label="t.settingsPage.retentionLabel"
                @update:model-value="v => confirmRetention(Number(v))"
              />
            </div>
          </SectionCard>

          <!-- 低频系统信息默认折叠 -->
          <CollapsibleSection
            id="setting-about"
            :title="t.settingsPage.about"
            :subtitle="isEn ? 'Runtime version, storage engine, and SSE stream status' : '版本信息、存储引擎与实时通道状态（低频信息默认折叠）'"
            icon="tabler:info-circle"
            :badge="state.version || 'dev'"
            :default-open="false"
          >
            <KeyValueList :items="aboutItems" />
          </CollapsibleSection>
        </template>

        <!-- 2. 账号安全与认证 -->
        <template v-else-if="section === 'auth'">
          <SectionCard data-setting-id="setting-totp" :title="t.settingsPage.totp">
            <div class="pad space-y-3">
              <p class="m-0 text-sm">
                {{ t.settingsPage.currentStatus }}
                <strong :style="{ color: totpEnabled ? 'var(--success)' : 'var(--warning)' }">
                  {{ totpEnabled ? t.settingsPage.enabled : t.settingsPage.notEnabled }}
                </strong>
              </p>

              <template v-if="totpEnabled">
                <template v-if="!showDisable">
                  <p class="m-0 text-xs text-muted-foreground">{{ t.settingsPage.totpOnHint }}</p>
                  <button type="button" class="btn btn--sm btn--danger" @click="askDisable()">
                    {{ t.settingsPage.disableTitle }}
                  </button>
                </template>

                <form v-else class="sub-form" @submit.prevent="confirmDisable">
                  <p class="m-0 text-xs text-muted-foreground">{{ t.settingsPage.disableHint }}</p>
                  <div class="field">
                    <label for="dp">{{ t.settingsPage.currentPw }}</label>
                    <input id="dp" v-model="disablePassword" type="password" class="input" autocomplete="current-password">
                  </div>
                  <div class="field">
                    <label for="disable-totp-code">{{ t.settingsPage.code }}</label>
                    <input
                      id="disable-totp-code"
                      v-model="disableCode"
                      name="totp"
                      type="text"
                      class="input mono"
                      maxlength="6"
                      inputmode="numeric"
                      pattern="[0-9]*"
                      autocomplete="one-time-code"
                      spellcheck="false"
                      autocapitalize="off"
                      :placeholder="t.settingsPage.sixDigits"
                      @paste.prevent="disableCode = ($event.clipboardData?.getData('text') ?? '').replace(/\D/g, '').slice(0, 6)"
                    >
                  </div>
                  <div class="sub-form__foot">
                    <button type="button" class="btn btn--sm" @click="showDisable = false">{{ t.common.cancel }}</button>
                    <button type="submit" class="btn btn--sm btn--danger" :disabled="totpBusy">
                      {{ totpBusy ? t.common.submitting : t.settingsPage.confirmDisable }}
                    </button>
                  </div>
                </form>
              </template>

              <template v-else>
                <p class="m-0 text-xs text-muted-foreground">{{ t.settingsPage.totpOffHint }}</p>
                <button v-if="!totpSecret" type="button" class="btn btn--sm btn--primary" :disabled="totpBusy" @click="startEnroll()">
                  {{ totpBusy ? t.settingsPage.generating : t.settingsPage.startEnroll }}
                </button>

                <form v-else class="sub-form" @submit.prevent="confirmEnroll">
                  <p class="m-0 text-xs text-muted-foreground">{{ t.settingsPage.enrollHint }}</p>
                  <QrCode v-if="totpUri" :value="totpUri" :label="t.settingsPage.enrollQr" />
                  <div class="secret">
                    <code class="secret__value mono">
                      <span v-for="(chunk, idx) in secretChunks" :key="idx" class="whitespace-nowrap">{{ chunk }}</span>
                    </code>
                    <button type="button" class="btn btn--sm" @click="copy(totpSecret)">{{ t.common.copy }}</button>
                  </div>
                  <a class="text-xs text-primary" :href="totpUri">{{ t.settingsPage.openInApp }}</a>
                  <div class="field">
                    <label for="enroll-totp-code">{{ t.settingsPage.code }}</label>
                    <input
                      id="enroll-totp-code"
                      v-model="enrollCode"
                      name="totp"
                      type="text"
                      class="input mono"
                      maxlength="6"
                      inputmode="numeric"
                      pattern="[0-9]*"
                      autocomplete="one-time-code"
                      spellcheck="false"
                      autocapitalize="off"
                      :placeholder="t.settingsPage.sixDigits"
                      @paste.prevent="enrollCode = ($event.clipboardData?.getData('text') ?? '').replace(/\D/g, '').slice(0, 6)"
                    >
                  </div>
                  <div class="sub-form__foot">
                    <button type="button" class="btn btn--sm" @click="totpSecret = ''">{{ t.common.cancel }}</button>
                    <button type="submit" class="btn btn--sm btn--primary" :disabled="totpBusy">
                      {{ totpBusy ? t.common.submitting : t.settingsPage.finishEnroll }}
                    </button>
                  </div>
                </form>
              </template>
            </div>
          </SectionCard>

          <SectionCard data-setting-id="setting-password" :title="t.settingsPage.changePw" :note="t.settingsPage.changePwNote">
            <template #action>
              <button type="button" class="btn btn--sm" @click="testTier2Now">
                <Icon icon="tabler:shield-lock" width="14" height="14" />
                <span>{{ isEn ? 'Verify Tier 2' : 'Tier 2 验密自测' }}</span>
              </button>
            </template>
            <form class="pad form" @submit.prevent="changePassword">
              <div class="field">
                <label for="cur">{{ t.settingsPage.currentPw }}</label>
                <input id="cur" v-model="currentPassword" type="password" class="input" autocomplete="current-password">
              </div>
              <div class="field">
                <label for="np">{{ t.settingsPage.newPw }}</label>
                <input id="np" v-model="newPassword" type="password" class="input" autocomplete="new-password">
              </div>
              <div class="field">
                <label for="np2">{{ t.settingsPage.confirmNewPw }}</label>
                <input id="np2" v-model="confirmPassword" type="password" class="input" autocomplete="new-password">
              </div>
              <button
                class="btn"
                :class="{ 'btn--primary': totpEnabled }"
                type="submit"
                :disabled="changingPassword"
              >
                {{ changingPassword ? t.common.submitting : t.settingsPage.changePw }}
              </button>
            </form>
          </SectionCard>

          <!-- Tier 0 防自锁死保护展示与交互验证 -->
          <SectionCard
            :title="isEn ? 'Current Admin & Tier 0 Self-Lockout Guard' : '当前管理员与 Tier 0 防自锁死保护'"
            :note="isEn ? 'Backend transaction + frontend LockedControlGuard dual protection' : '前后端双层拦截：禁止封禁、删除或降权当前登录管理员与最后一个活跃管理员'"
          >
            <div class="pad space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 p-3.5">
                <div class="space-y-0.5">
                  <div class="flex items-center gap-2 text-sm font-semibold">
                    <span class="mono">{{ state.username || 'admin' }}</span>
                    <span class="rounded-md bg-emerald-500/12 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                      {{ isEn ? 'Active Admin (Self)' : '当前活跃管理员' }}
                    </span>
                  </div>
                  <p class="m-0 text-xs text-muted-foreground">
                    {{ isEn
                      ? 'Protected by HTTP 422 self_lockout_blocked & last_admin_protected.'
                      : '受后端 HTTP 422 self_lockout_blocked / last_admin_protected 事务锁保护。' }}
                  </p>
                </div>

                <LockedControlGuard
                  :locked="true"
                  :block="false"
                  :reason="isEn
                    ? 'Tier 0 Protection: Cannot disable, delete, or demote your own or the last active admin account.'
                    : 'Tier 0 防自锁死保护：不可禁用、删除或降权当前登录管理员或最后一个活跃管理员。'"
                >
                  <div class="flex items-center gap-2">
                    <button type="button" class="btn btn--sm btn--danger">{{ isEn ? 'Disable Admin' : '封禁账号' }}</button>
                    <button type="button" class="btn btn--sm btn--danger">{{ isEn ? 'Delete Admin' : '删除账号' }}</button>
                  </div>
                </LockedControlGuard>
              </div>
            </div>
          </SectionCard>

          <SectionCard :title="t.settingsPage.sessions" :note="t.settingsPage.sessionsNote">
            <div class="pad space-y-3">
              <p class="m-0 text-xs text-muted-foreground">{{ t.settingsPage.sessionsHint }}</p>
              <button type="button" class="btn btn--danger" @click="revokeAll">{{ t.settingsPage.revokeButton }}</button>
            </div>
          </SectionCard>

          <CollapsibleSection
            id="setting-passkey"
            :title="isEn ? 'WebAuthn Passkeys (Wave 4)' : 'WebAuthn Passkey 通行密钥（Wave 4 就绪）'"
            :subtitle="isEn ? 'Touch ID / Face ID / hardware security keys' : '支持指纹 / 面容 / 硬件安全密钥免密登录'"
            icon="tabler:fingerprint"
            badge="Wave 4"
            :default-open="false"
          >
            <p class="m-0 text-xs leading-5 text-muted-foreground">
              {{ isEn
                ? 'Passkey registration and challenge endpoints (go-webauthn) will be unlocked in Wave 4 with Tier 2 password verification.'
                : 'Wave 4 将接入 go-webauthn 凭据注册与多设备管理，新增/移除 Passkey 同样受 Tier 2 二次验密保护。' }}
            </p>
          </CollapsibleSection>
        </template>

        <!-- 3. Cloudflare 凭据（Wave 2 就绪） -->
        <template v-else-if="section === 'cloudflare'">
          <SectionCard
            :title="isEn ? 'Single Primary Cloudflare API Token' : 'Cloudflare 单一主凭据配置'"
            :note="isEn ? 'One primary token + default zone for DDNS & DNS sync, verified by read-only permission checks' : '极简复用一套主凭据与默认区域，绝不拆分多套冗余 Token'"
          >
            <div class="pad space-y-4">
              <DependencyChips :items="cfDepChips" />

              <LockedControlGuard
                :locked="true"
                :reason="isEn
                  ? 'Cloudflare API v4 read-only permission check backend (cfclient) activates in Wave 2.'
                  : 'Cloudflare 无副作用多维只读权限体检后端（Wave 2 cfclient）接入完成后即可保存并测通主凭据。'"
                :action-label="isEn ? 'Open Cloudflare Token Console' : '前往 Cloudflare 生成最小权限 Token'"
                href="https://dash.cloudflare.com/profile/api-tokens"
              >
                <div class="max-w-[34rem] space-y-3">
                  <div class="field">
                    <label>{{ isEn ? 'Primary API Token' : 'Cloudflare 主 API Token' }}</label>
                    <input type="password" class="input mono" placeholder="demo_token_placeholder">
                  </div>
                  <div class="field">
                    <label>{{ isEn ? 'Default Zone ID' : '默认 Zone ID（可选）' }}</label>
                    <input type="text" class="input mono" placeholder="023e105f4ecef8ad9ca31a8372d0c353">
                  </div>
                </div>
              </LockedControlGuard>
            </div>
          </SectionCard>

          <CollapsibleSection
            id="cf-ddns-dependent-block"
            :title="isEn ? 'DDNS Auto-Sync Advanced Settings' : 'DDNS 自动同步高阶配置'"
            :subtitle="isEn ? 'Requires verified Zone:Read + DNS:Edit permissions' : '需先通过 Cloudflare 主凭据权限体检才可展开'"
            icon="tabler:world-cog"
            :locked="true"
            :lock-reason="isEn ? 'Missing verified Cloudflare DNS:Edit permission.' : '尚未检测到有效的 Cloudflare DNS:Edit 权限，已自动锁定展开。'"
            :dep-chips="cfDepChips"
            :default-open="false"
          >
            <p class="m-0 text-xs text-muted-foreground">DDNS TTL & proxy defaults.</p>
          </CollapsibleSection>
        </template>

        <!-- 4. 通知渠道与 TG Bot -->
        <template v-else-if="section === 'notify'">
          <NotificationsView embedded />

          <CollapsibleSection
            id="setting-tgbot"
            :title="isEn ? 'Telegram Bot Bidirectional Control & Daily Report (Wave 3)' : 'Telegram Bot 双向指令与每日播报（Wave 3 就绪）'"
            :subtitle="isEn ? 'Long-Polling / Webhook dual mode with proxy support and danger confirmation buttons' : '支持长轮询 / Webhook 双模、独立代理出网与高危按钮二次确认'"
            icon="tabler:brand-telegram"
            badge="Wave 3"
            :default-open="false"
          >
            <LockedControlGuard
              :locked="true"
              :reason="isEn ? 'Telegram Bot worker (internal/tgbot) lands in Wave 3. Existing Telegram push channel above works today.' : 'TG Bot 双向指令引擎将在 Wave 3 落地；上方既有 Telegram 单向通知渠道已可立即使用。'"
            >
              <div class="max-w-[34rem] space-y-3">
                <div class="field">
                  <label>{{ isEn ? 'Allowed Telegram Chat IDs' : '允许操作指令的 Chat ID 白名单' }}</label>
                  <TagChipInput
                    v-model="tgAllowedChats"
                    :validate="validateChatIdToken"
                    :placeholder="isEn ? 'Enter numeric Chat ID and press Enter' : '输入数字 Chat ID 后按回车生成胶囊'"
                  />
                </div>
              </div>
            </LockedControlGuard>
          </CollapsibleSection>
        </template>

        <!-- 5. 备份与数据恢复（Wave 3 就绪） -->
        <template v-else-if="section === 'backup'">
          <SectionCard
            :title="isEn ? 'Encrypted Backup Export & Dry-Run Restore' : '全量加密备份导出与 Dry-Run 预检恢复'"
            :note="isEn ? 'HKDF + AES-256-GCM passphrase encryption; private keys are never exported in plaintext' : '强制用户口令 HKDF + AES-256-GCM 加密封装，恢复前必过 dry-run 差异核对与 Tier 2 验密'"
          >
            <div class="pad space-y-4">
              <DependencyChips
                :items="[
                  { key: 'tier2', label: isEn ? 'Tier 2 Password Gate Ready' : 'Tier 2 恢复验密已就绪', ok: true },
                  { key: 'tier0', label: isEn ? 'Self-Lockout Guard Active' : '防自锁保护生效', ok: true },
                  { key: 'backupsvc', label: isEn ? 'backupsvc Engine (Wave 3)' : '加密备份引擎（Wave 3）', status: 'warning' }
                ]"
              />
              <div class="flex flex-wrap gap-2">
                <button type="button" class="btn btn--primary" @click="testBackupTier2">
                  <Icon icon="tabler:shield-lock" width="16" height="16" />
                  <span>{{ isEn ? 'Verify Tier 2 Gate' : '验证 Tier 2 恢复门禁' }}</span>
                </button>
              </div>
            </div>
          </SectionCard>

          <CollapsibleSection
            id="setting-backup-spec"
            :title="isEn ? 'Encryption & Dry-Run Verification Format' : '加密封装格式与 Dry-Run 校验规范（默认折叠）'"
            icon="tabler:lock-check"
            :default-open="false"
          >
            <ul class="m-0 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
              <li>{{ isEn ? 'Export files are encrypted with a user-supplied passphrase via HKDF-SHA256 + AES-256-GCM.' : '导出包使用用户口令经 HKDF-SHA256 派生密钥并以 AES-256-GCM 加密，绝不输出明文 OCI 私钥。' }}</li>
              <li>{{ isEn ? 'Restore runs dry_run=true first to report record counts, conflicts, and schema compatibility before writing.' : '导入恢复先执行 dry_run=true 预校验并展示差异清单，确认无误再走事务写入。' }}</li>
            </ul>
          </CollapsibleSection>
        </template>

        <!-- 6. 审计日志 -->
        <template v-else-if="section === 'audit'">
          <div class="audit-switch" role="tablist">
            <button
              type="button"
              class="pill"
              role="tab"
              :aria-selected="auditSource === 'panel'"
              :class="{ 'is-active': auditSource === 'panel' }"
              @click="auditSource = 'panel'"
            >
              {{ t.settingsPage.auditPanelTab }}
            </button>
            <button
              type="button"
              class="pill"
              role="tab"
              :aria-selected="auditSource === 'cloud'"
              :class="{ 'is-active': auditSource === 'cloud' }"
              @click="auditSource = 'cloud'"
            >
              {{ t.settingsPage.auditCloudTab }}
            </button>
          </div>

          <SectionCard v-if="auditSource === 'panel'" :title="t.settingsPage.audit" :note="auditNote">
            <template #action>
              <button type="button" class="btn btn--sm" :disabled="auditLoading" @click="loadAudit(false)">{{ t.common.refresh }}</button>
              <button type="button" class="btn btn--sm" @click="exportCsv">{{ t.settingsPage.exportCsv }}</button>
            </template>

            <div class="audit-filters">
              <SelectMenu
                :model-value="auditAccountFilter"
                :groups="auditAccountGroups"
                :min-width="180"
                :aria-label="t.settingsPage.colAccount"
                @update:model-value="v => auditAccountFilter = String(v)"
              />
              <SelectMenu
                :model-value="auditActionFilter"
                :groups="auditActionGroups"
                :min-width="180"
                :aria-label="t.settingsPage.colAction"
                @update:model-value="v => auditActionFilter = String(v)"
              />
              <button v-if="hasAuditFilter" type="button" class="btn btn--sm btn--ghost" @click="clearAuditFilters">
                {{ t.settingsPage.clearFilters }}
              </button>
            </div>

            <SkeletonRows v-if="auditLoading && audit.length === 0" :rows="6" />
            <EmptyState
              v-else-if="audit.length === 0"
              :title="t.settingsPage.noAudit"
              :sub="t.settingsPage.noAuditBody"
              :action-label="hasAuditFilter ? t.settingsPage.clearFilters : undefined"
              @action="clearAuditFilters"
            />
            <template v-else>
              <div class="table-scroll">
                <div class="table-scroll__inner" style="min-width: 780px">
                  <div class="head cols-audit">
                    <span>{{ t.settingsPage.colTime }}</span>
                    <span>{{ t.settingsPage.colAction }}</span>
                    <span>{{ t.settingsPage.colAccount }}</span>
                    <span>{{ t.settingsPage.colTarget }}</span>
                    <span>{{ t.settingsPage.colDetail }}</span>
                    <span>{{ t.settingsPage.colIp }}</span>
                    <span class="num-col">{{ t.settingsPage.colResult }}</span>
                  </div>
                  <div v-for="r in audit" :key="r.id" class="row cols-audit">
                    <span class="acct-bar" :style="{ background: colorOf(r.accountId) }" />
                    <span class="mono t-xs dim tabular-nums">{{ auditTime(r.createdAt) }}</span>
                    <span class="t-xs">{{ actionLabel(r.action) }}</span>
                    <span class="mono t-xs" :style="{ color: colorOf(r.accountId), fontWeight: 600 }">{{ codeOf(r.accountId) }}</span>
                    <span class="mono t-xs dim" :title="r.target">{{ r.target ? auditTarget(r.target) : '—' }}</span>
                    <span class="t-xs dim-3" :title="auditDetail(r.detail)">{{ auditDetail(r.detail) }}</span>
                    <span class="mono t-xs dim-3"><MaskedText :value="r.ip || '—'" kind="ip" /></span>
                    <span
                      class="t-xs num-col"
                      :style="{ color: r.result === 'ok' ? 'var(--success)' : 'var(--danger)', fontWeight: 600 }"
                    >
                      {{ r.result === 'ok' ? t.settingsPage.ok : t.settingsPage.failed }}
                    </span>
                  </div>
                </div>
              </div>

              <div class="more">
                <button v-if="auditMore" type="button" class="btn btn--sm" :disabled="auditLoading" @click="loadAudit(true)">
                  <span v-if="auditLoading" class="btn-spin" aria-hidden="true" />
                  {{ auditLoading ? t.settingsPage.loadingShort : t.settingsPage.loadEarlier(AUDIT_PAGE) }}
                </button>
                <span v-else class="t-2xs dim-3">{{ t.settingsPage.earliest }}</span>
              </div>
            </template>
          </SectionCard>

          <CloudAuditPanel v-else />
        </template>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.chk { display: flex; align-items: center; gap: 16px; padding: 14px 18px; }
.chk__text { flex: 1 1 auto; min-width: 0; }
.chk__title { font-size: 13px; font-weight: 600; color: var(--foreground); }
.chk__sub { margin-top: 4px; font-size: 12px; color: var(--muted-foreground); line-height: 1.6; }
.chk__select { flex: 0 0 auto; width: 136px; }

.pad { padding: 16px 20px; }
.form { display: flex; flex-direction: column; gap: 14px; max-width: 380px; }
.sub-form {
  display: flex; flex-direction: column; gap: 12px; max-width: 380px;
  padding: 14px; border-radius: var(--radius-md);
  border: 1px solid var(--border); background: var(--bg-inset);
}
.sub-form__foot { display: flex; gap: 8px; }
.secret {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 11px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--card);
}
.secret__value {
  flex: 1 1 auto; display: flex; flex-wrap: wrap; gap: 2px 8px;
  font-size: 12px; letter-spacing: 0.05em; line-height: 1.5;
}
.swrow-guard.is-locked {
  border-bottom: 1px solid var(--border-subtle);
  padding: 0 20px 12px;
}
.swrow-guard.is-locked :deep(.swrow) {
  padding: 14px 0 8px;
  border-bottom: 0;
}

.head, .row { display: grid; align-items: center; gap: 12px; padding: 0 20px 0 14px; }
.head { height: 36px; background: var(--bg-inset); border-bottom: 1px solid var(--border); font-size: 12px; color: var(--muted-foreground); }
.row { min-height: 46px; border-bottom: 1px solid var(--border-subtle); position: relative; }
.row:hover { background: var(--bg-hover); }
.row > span:not(.acct-bar), .head > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cols-audit { grid-template-columns: 156px 136px 72px minmax(130px, 1fr) minmax(120px, 1fr) 114px 72px; }

.more { display: flex; align-items: center; justify-content: center; padding: 14px 0 4px; }
.audit-switch { display: flex; gap: 8px; flex-wrap: wrap; }
.audit-filters {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 16px; border-bottom: 1px solid var(--border-subtle);
}

@media (max-width: 767px) {
  .pad { padding: 14px; }
  .form, .sub-form { max-width: none; }
  .chk { flex-direction: column; align-items: stretch; gap: 10px; padding: 14px; }
  .swrow-guard.is-locked { padding: 0 14px 12px; }
  .chk__select { width: 100%; }
  .chk__select :deep(.sm__trigger) { width: 100%; }
}
</style>
