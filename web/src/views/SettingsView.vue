<script setup lang="ts">
/**
 * 系统设置（CFSMX 6 个三级深链子域，主切换完全由左侧导航树承接，不再重复顶栏主 Tab）：
 * - general: 常规与策略（含 admin_action_delay_secs、三态主题、语言、密度与低频关于折叠）
 * - auth: 安全与认证（TOTP、Tier 2 二次验密改密、会话吊销、Tier 0 自锁保护与 Passkey 就绪卡）
 * - cloudflare: Cloudflare 单一主凭据与多维权限体检（Wave 2 就绪）
 * - notify: 通知渠道矩阵 + Telegram Bot 双向控制（Wave 3 就绪）
 * - backup: AES-256-GCM 加密备份与 dry-run 恢复（Wave 3 就绪）
 * - audit: 面板审计日志 + OCI 官方云端审计日志
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t, fmtDateTime, locale, setLocale, LOCALES, type Locale } from '@/i18n'
import { useStore } from '@/store'
import { updateAdminActionDelay } from '@/store/data'
import { useTheme, type ThemeMode } from '@/composables/useTheme'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { focusSettingTarget, normalizeSettingsSection, type SettingsSectionId } from '@/lib/navigation'
import { defineTrackedAsyncView } from '@/lib/asyncView'
import { pulseTabSwitch } from '@/lib/progress'
import { prefetchSubTab } from '@/router/prefetch'
import { acctColor, copy, formatDisplayVersion, selectElementText } from '@/lib/format'
import { formatReleaseVersion, RELEASES_URL } from '@/lib/buildInfo'
import { auth, insights, http, type AuditEntryDTO } from '@/api'
import { actionLabel, actorKindLabel, auditDetail, auditTarget } from '@/lib/audit'
import MaskedText from '@/components/MaskedText.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SectionCard from '@/components/SectionCard.vue'
import SwitchRow from '@/components/SwitchRow.vue'
import KeyValueList from '@/components/KeyValueList.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import QrCode from '@/components/QrCode.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const CloudAuditPanel = defineTrackedAsyncView(() => import('@/components/CloudAuditPanel.vue'), { compact: true })
const NotificationsView = defineTrackedAsyncView(() => import('@/views/NotificationsView.vue'), { compact: true })
const CloudflareSettingsPanel = defineTrackedAsyncView(() => import('@/features/settings/CloudflareSettingsPanel.vue'), { compact: true })
const TgBotSettingsPanel = defineTrackedAsyncView(() => import('@/features/settings/TgBotSettingsPanel.vue'), { compact: true })
const BackupRestorePanel = defineTrackedAsyncView(() => import('@/features/settings/BackupRestorePanel.vue'), { compact: true })
const PasskeySettingsPanel = defineTrackedAsyncView(() => import('@/features/settings/PasskeySettingsPanel.vue'), { compact: true })

const route = useRoute()
const router = useRouter()
const { state, ask, toast, toastError, updateOptions, logout } = useStore()
const { themeMode, setThemeMode } = useTheme()

const isEn = computed(() => locale.value === 'en')
const section = computed<SettingsSectionId>(() => normalizeSettingsSection(route.query.section))

const sectionMeta = computed(() => {
  const map: Record<SettingsSectionId, { title: string; sub: string }> = {
    general: {
      title: isEn.value ? 'General & Policy' : '常规与策略',
      sub: isEn.value
        ? 'Global undo delay, destructive action guardrails, tri-state theme, language, and background sync intervals.'
        : '配置全局延迟撤回秒数、高危操作防呆、三态外观与 Dark Reader 协同、语言及后台同步间隔。'
    },
    auth: {
      title: isEn.value ? 'Security & Auth' : '安全与认证',
      sub: isEn.value
        ? 'TOTP 2FA enrollment, Tier 2 password verification, active session revocation, and Tier 0 self-lockout protection.'
        : '管理两步验证（TOTP）、Tier 2 二次验密口令修改、活跃会话吊销与 Tier 0 管理员防自锁死保护。'
    },
    integrations: {
      title: isEn.value ? 'Integrations' : '外部集成',
      sub: isEn.value ? 'Cloudflare, notifications and Telegram Bot' : 'Cloudflare 凭据、通知渠道与 Telegram Bot'
    },
    maintenance: {
      title: isEn.value ? 'Backup & Logs' : '备份与日志',
      sub: isEn.value ? 'Encrypted backups, audit logs and background jobs' : '加密备份与恢复、面板审计与后台作业'
    }
  }
  return map[section.value]
})

/* ---------- 常规与策略：延迟撤回秒数 ---------- */

const delayDraft = ref(state.options.adminActionDelaySecs)
const savingDelay = ref(false)
watch(() => state.options.adminActionDelaySecs, (v) => {
  delayDraft.value = v
})

const delayPresets = [0, 5, 10, 15, 30]

/* ---------- 常规与策略：4 项安全护栏草稿态 + 放宽验密 ---------- */

const policyDraft = reactive({
  allowTerminate: state.options.allowTerminate,
  allowBulk: state.options.allowBulk,
  reauthForDanger: state.options.reauthForDanger,
  confirmForceRestart: state.options.confirmForceRestart
})
const savingPolicy = ref(false)

watch(
  () => [
    state.options.allowTerminate,
    state.options.allowBulk,
    state.options.reauthForDanger,
    state.options.confirmForceRestart
  ] as const,
  ([allowTerminate, allowBulk, reauthForDanger, confirmForceRestart]) => {
    policyDraft.allowTerminate = allowTerminate
    policyDraft.allowBulk = allowBulk
    policyDraft.reauthForDanger = reauthForDanger
    policyDraft.confirmForceRestart = confirmForceRestart
  }
)

const policyDirty = computed(() =>
  policyDraft.allowTerminate !== state.options.allowTerminate ||
  policyDraft.allowBulk !== state.options.allowBulk ||
  policyDraft.reauthForDanger !== state.options.reauthForDanger ||
  policyDraft.confirmForceRestart !== state.options.confirmForceRestart
)

const policyLoosens = computed(() =>
  (!state.options.allowTerminate && policyDraft.allowTerminate) ||
  (!state.options.allowBulk && policyDraft.allowBulk) ||
  (state.options.reauthForDanger && !policyDraft.reauthForDanger) ||
  (state.options.confirmForceRestart && !policyDraft.confirmForceRestart)
)

function resetPolicyDraft() {
  policyDraft.allowTerminate = state.options.allowTerminate
  policyDraft.allowBulk = state.options.allowBulk
  policyDraft.reauthForDanger = state.options.reauthForDanger
  policyDraft.confirmForceRestart = state.options.confirmForceRestart
}

async function savePolicyDraft() {
  if (!policyDirty.value || savingPolicy.value) return
  const patch: Record<string, unknown> = {}
  if (policyDraft.allowTerminate !== state.options.allowTerminate) patch.allowTerminate = policyDraft.allowTerminate
  if (policyDraft.allowBulk !== state.options.allowBulk) patch.allowBulkActions = policyDraft.allowBulk
  if (policyDraft.reauthForDanger !== state.options.reauthForDanger) patch.requireTotpForDanger = policyDraft.reauthForDanger
  if (policyDraft.confirmForceRestart !== state.options.confirmForceRestart) patch.confirmForceRestart = policyDraft.confirmForceRestart

  if (policyLoosens.value) {
    const hasActiveDangerTotp = totpEnabled.value && state.options.reauthForDanger
    if (hasActiveDangerTotp) {
      ask({
        level: 2,
        undoable: false,
        title: isEn.value ? 'Confirm Relaxing Safety Guardrails' : '确认放宽安全护栏',
        body: isEn.value
          ? 'This change weakens panel safety protections and requires TOTP danger re-verification.'
          : '本次修改包含放宽安全护栏操作，保存时将触发两步验证（TOTP）危险复核。',
        okLabel: isEn.value ? 'Verify & Save' : '验证并保存',
        onConfirm: async () => {
          savingPolicy.value = true
          try {
            await updateOptions(patch)
          } finally {
            savingPolicy.value = false
          }
        }
      })
      return
    }
    const verified = await requestSecondaryPassword({
      title: isEn.value ? 'Verify Admin Password to Relax Guardrails (Tier 2)' : '放宽安全护栏（Tier 2 二次验密）',
      description: isEn.value
        ? 'Relaxing safety policy guardrails without active TOTP danger re-auth requires administrator password verification.'
        : '当前未启用两步验证危险复核，放宽任何安全护栏开关前须先验证当前管理员登录密码。',
      force: true
    })
    if (!verified.verified) return
    if (verified.password) patch.admin_password = verified.password
  }

  savingPolicy.value = true
  try {
    await updateOptions(patch)
  } finally {
    savingPolicy.value = false
  }
}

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

const sectionOptions = computed(() => [
  { value: 'general', label: isEn.value ? 'General & Policy' : '常规与策略' },
  { value: 'auth', label: isEn.value ? 'Security & Auth' : '安全与认证' },
  { value: 'integrations', label: isEn.value ? 'Integrations' : '外部集成' },
  { value: 'maintenance', label: isEn.value ? 'Backup & Audit' : '备份与审计' }
])

function switchSection(next: string | number | boolean) {
  const sec = normalizeSettingsSection(String(next))
  if (sec === section.value) return
  pulseTabSwitch()
  const nextQuery = { ...route.query }
  if (sec === 'general') delete nextQuery.section
  else nextQuery.section = sec
  void router.replace({ path: '/settings', query: nextQuery })
}

function onHoverSection(val: string | number | boolean) {
  prefetchSubTab('/settings', normalizeSettingsSection(String(val)))
}

const advancedToolLinks = computed(() => [
  { to: '/accounts', icon: 'tabler:id-badge-2', label: isEn.value ? 'Accounts & 23-Perm Audit' : 'OCI 账号与 23 项权限体检' },
  { to: '/quotas', icon: 'tabler:gauge', label: isEn.value ? 'Quotas & Idle Cleanup' : '配额与闲置清理' },
  { to: '/billing', icon: 'tabler:receipt-2', label: isEn.value ? 'Billing & Egress' : '流量与账单' },
  { to: '/network', icon: 'tabler:network', label: isEn.value ? 'Network & Firewall' : '网络与安全列表' },
  { to: '/storage', icon: 'tabler:database', label: isEn.value ? 'Block Storage' : '块存储卷' },
  { to: '/terminal', icon: 'tabler:terminal-2', label: isEn.value ? 'Cloud Shell & Rescue' : 'Cloud Shell / 串口救砖' },
  { to: '/iam', icon: 'tabler:users-group', label: isEn.value ? 'IAM Identity Domain' : 'IAM 身份域' }
])

const languageRadioOptions = LOCALES.map(l => ({ value: l.value, label: l.label }))

const retentionRadioOptions = computed(() => [
  { value: '0', label: t.settingsPage.keepForever },
  { value: '30', label: t.settingsPage.nDays(30) },
  { value: '90', label: t.settingsPage.nDays(90) },
  { value: '180', label: t.settingsPage.nDays(180) },
  { value: '365', label: t.settingsPage.oneYear }
])

const checkIntervalRadioOptions = computed(() => [
  { value: '0', label: t.settingsPage.off },
  { value: '1', label: t.settingsPage.hourly },
  { value: '6', label: t.settingsPage.everyNHours(6) },
  { value: '12', label: t.settingsPage.everyNHours(12) },
  { value: '24', label: t.settingsPage.daily },
  { value: '72', label: t.settingsPage.every3Days },
  { value: '168', label: t.settingsPage.weekly }
])

const syncIntervalRadioOptions = computed(() => [
  { value: '2', label: t.settingsPage.everyNMin(2) },
  { value: '5', label: t.settingsPage.everyNMin(5) },
  { value: '10', label: t.settingsPage.everyNMin(10) },
  { value: '30', label: t.settingsPage.everyNMin(30) },
  { value: '60', label: t.settingsPage.hourly },
  { value: '360', label: t.settingsPage.everyNHours(6) },
  { value: '1440', label: t.settingsPage.daily }
])

function confirmRetention(days: number) {
  if (days === state.options.auditRetentionDays) return
  const apply = async () => {
    const hasActiveDangerTotp = totpEnabled.value && state.options.reauthForDanger
    if (!hasActiveDangerTotp) {
      const verified = await requestSecondaryPassword({
        title: isEn.value ? 'Verify Admin Password (Tier 2)' : '修改审计保留期（Tier 2 二次验密）',
        description: isEn.value
          ? 'Changing audit log retention requires Tier 2 administrator password verification.'
          : '修改审计日志保留周期属于安全策略变更，请先验证管理员密码。',
        force: true
      })
      if (!verified.verified) return
      await updateOptions({ auditRetentionDays: days, ...(verified.password ? { admin_password: verified.password } : {}) })
      return
    }
    await updateOptions({ auditRetentionDays: days })
  }
  if (days === 0) {
    void apply()
    return
  }
  ask({
    level: 2,
    undoable: false,
    title: t.settingsPage.retentionTitle(days),
    body: t.settingsPage.retentionBody(days),
    okLabel: t.settingsPage.setDays(days),
    onConfirm: apply
  })
}

const displayVersion = computed(() => formatDisplayVersion(state.version))
const releaseVersionLabel = computed(() => formatReleaseVersion(state.version))
const fullVersionLabel = computed(() =>
  releaseVersionLabel.value ? `CFOCI ${releaseVersionLabel.value}` : (isEn.value ? 'Self-Hosted' : '自托管发行版')
)
const isBetaChannel = computed(() => state.channel === 'beta')
const aboutBadgeText = computed(() => {
  if (!releaseVersionLabel.value) return isEn.value ? 'Self-Hosted' : '自托管'
  return isBetaChannel.value ? `CFOCI ${releaseVersionLabel.value} · Beta` : `CFOCI ${releaseVersionLabel.value}`
})

const aboutItems = computed(() => [
  { k: t.settingsPage.kVersion, v: fullVersionLabel.value, mono: Boolean(displayVersion.value), copyable: Boolean(displayVersion.value) },
  {
    k: t.settingsPage.kChannel,
    v: isBetaChannel.value ? t.settingsPage.vChannelBeta : t.settingsPage.vChannelStable,
    tone: isBetaChannel.value ? 'var(--warning)' : 'var(--success)'
  },
  ...(state.commit ? [{ k: t.settingsPage.kCommit, v: state.commit, mono: true, copyable: true }] : []),
  { k: t.settingsPage.kReleases, v: 'GitHub Releases', href: RELEASES_URL },
  { k: isEn.value ? 'Tech Stack' : '技术栈', v: 'Cloudflare Workers + D1 + Vue 3 (Emerald)' },
  { k: t.settingsPage.kDb, v: 'Cloudflare D1', mono: true },
  { k: t.settingsPage.kSync, v: t.settingsPage.vSync(state.options.syncIntervalMinutes) },
  {
    k: t.settingsPage.kCheck,
    v: state.options.checkIntervalHours > 0
      ? t.settingsPage.vCheck(state.options.checkIntervalHours)
      : t.settingsPage.vCheckOff
  },
  { k: t.settingsPage.kLive, v: state.live ? t.settingsPage.vLiveOk : t.settingsPage.vLiveDown, tone: state.live ? 'var(--success)' : 'var(--warning)' }
])

/* ---------- 安全与认证（TOTP / Tier 2 / Tier 0） ---------- */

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
const totpSecretEl = ref<HTMLElement | null>(null)
const enrollCode = ref('')
const disablePassword = ref('')
const disableCode = ref('')
const showDisable = ref(false)

async function copyTotpSecret() {
  const ok = await copy(totpSecret.value)
  if (ok) {
    toast({ tone: 'success', title: t.common.copied })
  } else {
    selectElementText(totpSecretEl.value)
    toast({
      tone: 'warning',
      title: isEn.value ? 'Copy failed — text selected for manual copy' : '复制失败，已自动选中密钥请手动复制'
    })
  }
}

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

/* ---------- 审计日志 ---------- */

const cloudOpen = ref(false)
const JobsView = defineTrackedAsyncView(() => import('./JobsView.vue'), { compact: true })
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
  return a ? acctColor(a.colorIndex) : 'var(--border)'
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
  const params = new URLSearchParams({ lang: locale.value })
  if (auditAccountFilter.value) params.set('accountId', auditAccountFilter.value)
  if (auditActionFilter.value) params.set('action', auditActionFilter.value)
  window.location.href = `/api/audit/export?${params.toString()}`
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
  if (!/^[a-z0-9-]+$/.test(focusId)) return
  for (let retry = 0; retry < 40; retry++) {
    if (route.query.focus !== focusId) return
    const el = document.querySelector(`[data-setting-id="${focusId}"]`)
    if (el?.childElementCount) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (route.query.focus !== focusId) return
  focusSettingTarget(focusId)
  const nextQuery = { ...route.query }
  delete nextQuery.focus
  void router.replace({ path: route.path, query: nextQuery })
}

onMounted(() => {
  void loadMe()
  if (section.value === 'maintenance') void loadAudit()
  void consumeFocusParam()
})

watch(section, (sec) => {
  if (sec === 'maintenance') void loadAudit()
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
      <SegmentedControl
        :model-value="section"
        :options="sectionOptions"
        wrap
        :aria-label="isEn ? 'Settings section' : '设置分类'"
        data-settings-section-switcher
        @hover-option="onHoverSection"
        @update:model-value="switchSection"
      />
    </header>

    <div :key="section" class="space-y-4">
        <!-- 1. 常规与策略 -->
        <template v-if="section === 'general'">
          <SectionCard :title="t.settingsPage.dangerOps" :note="t.settingsPage.dangerOpsNote">
            <!-- 全局延迟撤回秒数（admin_action_delay_secs） -->
            <div data-setting-id="setting-admin-delay" class="chk border-b border-border">
              <div class="chk__text">
                <div class="chk__title">
                  {{ isEn ? 'Global Danger Action Undo Delay (admin_action_delay_secs)' : '高危操作全局延迟撤回秒数' }}
                </div>
                <div class="chk__sub">
                  {{ isEn
                    ? `Current: ${state.options.adminActionDelaySecs}s (range 0–60s, default 10s). When > 0, confirmed Tier 1 actions enter the global BottomStack countdown bar; 0 executes immediately with no undo.`
                    : `当前生效：${state.options.adminActionDelaySecs} 秒（范围 0–60 秒，默认 10 秒）。大于 0 时高危确认进入跨页全局撤回条；设为 0 则立即执行且不可撤回。` }}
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
                  class="btn btn--primary"
                  :disabled="savingDelay || delayDraft === state.options.adminActionDelaySecs"
                  @click="saveDelaySecs()"
                >
                  {{ savingDelay ? t.common.saving : t.common.save }}
                </button>
              </div>
            </div>

            <SwitchRow
              :model-value="policyDraft.allowTerminate"
              :title="t.settingsPage.allowTerminate"
              :sub="t.settingsPage.allowTerminateSub"
              @update:model-value="v => { policyDraft.allowTerminate = v }"
            />
            <SwitchRow
              :model-value="policyDraft.allowBulk"
              :title="t.settingsPage.allowBulk"
              :sub="t.settingsPage.allowBulkSub"
              @update:model-value="v => { policyDraft.allowBulk = v }"
            />
            <div class="swrow-guard" :class="{ 'is-locked': reauthToggleLocked }">
              <LockedControlGuard
                :locked="reauthToggleLocked"
                :reason="isEn
                  ? 'Bind Two-Factor Auth (TOTP) first before enabling danger-action TOTP re-verification.'
                  : '未绑定两步验证（TOTP），请先完成绑定再开启危险操作二次验码保护。'"
                :action-label="isEn ? 'Bind TOTP in Security & Auth' : '前往「安全与认证」绑定 TOTP'"
                :action="goBindTotp"
              >
                <SwitchRow
                  :model-value="policyDraft.reauthForDanger"
                  :title="t.settingsPage.reauth"
                  :sub="t.settingsPage.reauthSub"
                  @update:model-value="v => { policyDraft.reauthForDanger = v }"
                />
              </LockedControlGuard>
            </div>
            <SwitchRow
              :model-value="policyDraft.confirmForceRestart"
              :title="t.settingsPage.confirmForce"
              :sub="t.settingsPage.confirmForceSub"
              @update:model-value="v => { policyDraft.confirmForceRestart = v }"
            />

            <div
              v-if="policyDirty"
              data-policy-save-bar
              class="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 text-xs"
              :class="policyLoosens ? 'bg-warning/10 text-amber-950 dark:text-amber-200' : 'bg-muted/40 text-foreground'"
            >
              <div class="flex min-w-0 items-center gap-2">
                <Icon
                  :icon="policyLoosens ? 'tabler:shield-exclamation' : 'tabler:shield-check'"
                  width="16"
                  height="16"
                  class="shrink-0"
                />
                <span>
                  {{ policyLoosens
                    ? (isEn
                      ? 'Pending changes relax safety guardrails — saving requires administrator verification.'
                      : '待保存变更包含放宽安全护栏操作，点击保存后将触发管理员二次验证。')
                    : (isEn
                      ? 'Safety policy changes pending — save to apply.'
                      : '有待保存的安全策略更改，点击右侧按钮确认生效。') }}
                </span>
              </div>
              <div class="flex shrink-0 items-center gap-2">
                <button type="button" class="btn btn--sm" :disabled="savingPolicy" @click="resetPolicyDraft">
                  {{ isEn ? 'Discard' : '还原' }}
                </button>
                <button
                  type="button"
                  data-policy-save-btn
                  class="btn btn--sm"
                  :class="policyLoosens ? 'btn--warning' : 'btn--primary'"
                  :disabled="savingPolicy"
                  @click="savePolicyDraft"
                >
                  <span v-if="savingPolicy" class="btn-spin" aria-hidden="true" />
                  {{ policyLoosens
                    ? (isEn ? 'Verify & Save Policy' : '验证并保存策略')
                    : (isEn ? 'Save Policy' : '保存安全策略') }}
                </button>
              </div>
            </div>
          </SectionCard>

          <SectionCard :title="t.settingsPage.themeDensity">
            <div data-setting-id="setting-theme-mode" class="chk border-b border-border">
              <div class="chk__text">
                <div class="chk__title">{{ isEn ? 'Appearance Theme (Local)' : '本机外观主题（三态）' }}</div>
                <div class="chk__sub">
                  {{ isEn
                    ? 'System / Light / Dark synced with OKLCH Emerald tokens. Follows Dark Reader protocol (dark locks darkreader-lock, light removes it).'
                    : '支持跟随系统 / 浅色翡翠 / 深邃墨色，遵循 Dark Reader 协议（深色自动防反色，浅色移除锁以尊重扩展）。' }}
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
              <SegmentedControl
                :model-value="locale"
                :options="languageRadioOptions"
                :aria-label="t.settingsPage.uiLanguage"
                @update:model-value="v => setLocale(v as Locale)"
              />
            </div>
            <div class="chk">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.notifyLanguage }}</div>
                <div class="chk__sub">{{ t.settingsPage.notifyLanguageSub }}</div>
              </div>
              <SegmentedControl
                :model-value="state.options.notifyLanguage"
                :options="languageRadioOptions"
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
              <SegmentedControl
                :model-value="String(state.options.syncIntervalMinutes)"
                :options="syncIntervalRadioOptions"
                size="sm"
                wrap
                :aria-label="t.settingsPage.syncIntervalLabel"
                @update:model-value="v => updateOptions({ syncIntervalMinutes: Number(v) })"
              />
            </div>
            <div class="chk border-b border-border">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.checkInterval }}</div>
                <div class="chk__sub">{{ t.settingsPage.checkIntervalSub }}</div>
              </div>
              <SegmentedControl
                :model-value="String(state.options.checkIntervalHours)"
                :options="checkIntervalRadioOptions"
                size="sm"
                wrap
                :aria-label="t.settingsPage.checkIntervalLabel"
                @update:model-value="v => updateOptions({ checkIntervalHours: Number(v) })"
              />
            </div>
            <div class="chk">
              <div class="chk__text">
                <div class="chk__title">{{ t.settingsPage.retentionPeriod }}</div>
                <div class="chk__sub">{{ t.settingsPage.retentionSub }}</div>
              </div>
              <SegmentedControl
                :model-value="String(state.options.auditRetentionDays)"
                :options="retentionRadioOptions"
                size="sm"
                wrap
                :aria-label="t.settingsPage.retentionLabel"
                @update:model-value="v => confirmRetention(Number(v))"
              />
            </div>
          </SectionCard>

          <!-- 高级工具与 v2 全量页面直达入口（低频默认折叠） -->
          <SectionCard
            :default-collapsed="true"
            :title="isEn ? 'Advanced Tools & Classic Views' : '高级运维工具与全量页面直达'"
            :note="isEn ? 'All v2 panels remain 100% accessible via direct links or Cmd+K' : '所有高阶能力均保留直达入口与 ⌘K 快捷搜索'"
          >
            <div class="adv-links" data-settings-advanced-links>
              <RouterLink
                v-for="item in advancedToolLinks"
                :key="item.to"
                :to="item.to"
                class="adv-link"
              >
                <Icon :icon="item.icon" width="16" height="16" class="text-primary shrink-0" />
                <span class="t-xs font-medium">{{ item.label }}</span>
                <Icon icon="tabler:chevron-right" width="14" height="14" class="dim ml-auto shrink-0" />
              </RouterLink>
            </div>
          </SectionCard>

          <!-- 低频系统信息默认折叠 -->
          <CollapsibleSection
            id="setting-about"
            :title="t.settingsPage.about"
            :subtitle="isEn ? 'Runtime version, release channel, storage engine, and live stream status' : '版本与发布通道、存储引擎与实时通道状态（低频信息默认折叠）'"
            icon="tabler:info-circle"
            :badge="aboutBadgeText"
            :default-open="false"
          >
            <div class="about-bar" data-about-release-bar>
              <div class="about-bar__meta">
                <span class="about-bar__ver mono">{{ fullVersionLabel }}</span>
                <span
                  v-if="isBetaChannel"
                  class="about-bar__beta"
                  data-about-channel-badge="beta"
                >
                  Beta
                </span>
                <span v-if="state.commit" class="about-bar__sha mono">{{ state.commit }}</span>
              </div>
              <a
                :href="RELEASES_URL"
                target="_blank"
                rel="noopener noreferrer"
                class="about-bar__link"
                data-about-releases-link
              >
                <span>GitHub Releases</span>
                <Icon icon="tabler:external-link" width="14" height="14" aria-hidden="true" />
              </a>
            </div>
            <KeyValueList :items="aboutItems" />
          </CollapsibleSection>
        </template>

        <!-- 2. 安全与认证 -->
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
                    <code ref="totpSecretEl" class="secret__value mono">
                      <span v-for="(chunk, idx) in secretChunks" :key="idx" class="whitespace-nowrap">{{ chunk }}</span>
                    </code>
                    <button type="button" class="btn btn--sm" @click="copyTotpSecret">{{ t.common.copy }}</button>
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
                    <span class="rounded-md bg-success/12 px-2 py-0.5 text-xs font-semibold text-success">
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

          <PasskeySettingsPanel />
        </template>

        <!-- 3. Cloudflare 凭据（Wave 2 全功能落地） -->
        <template v-else-if="section === 'integrations'">
          <div data-setting-id="section-cloudflare"><CloudflareSettingsPanel /></div>
          <div data-setting-id="section-notify"><NotificationsView embedded /></div>
          <TgBotSettingsPanel />
        </template>
        <template v-else-if="section === 'maintenance'">
          <div data-setting-id="section-backup"><BackupRestorePanel /></div>
          <SectionCard data-setting-id="section-audit"  :title="t.settingsPage.audit" :note="auditNote">
            <template #action>
              <button type="button" class="btn btn--sm" :disabled="auditLoading" @click="loadAudit(false)">{{ t.common.refresh }}</button>
              <button type="button" class="btn btn--sm" @click="exportCsv">{{ t.settingsPage.exportCsv }}</button>
            </template>

            <div class="audit-filters">
              <div class="field audit-filter-field">
                <span class="audit-filter-field__lbl">{{ t.settingsPage.colAccount }}</span>
                <SelectMenu
                  :model-value="auditAccountFilter"
                  :groups="auditAccountGroups"
                  :min-width="180"
                  :aria-label="t.settingsPage.colAccount"
                  @update:model-value="v => auditAccountFilter = String(v)"
                />
              </div>
              <div class="field audit-filter-field">
                <span class="audit-filter-field__lbl">{{ t.settingsPage.colAction }}</span>
                <SelectMenu
                  :model-value="auditActionFilter"
                  :groups="auditActionGroups"
                  :min-width="180"
                  :aria-label="t.settingsPage.colAction"
                  @update:model-value="v => auditActionFilter = String(v)"
                />
              </div>
              <button v-if="hasAuditFilter" type="button" class="btn btn--ghost" @click="clearAuditFilters">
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
              <ul class="m-0 list-none divide-y divide-border p-0 sm:hidden">
                <li v-for="r in audit" :key="r.id" class="space-y-2 px-4 py-3 text-xs [overflow-wrap:anywhere]">
                  <div class="flex flex-wrap items-center gap-2">
                    <strong class="text-sm">{{ actionLabel(r.action) }}</strong>
                    <span v-if="r.actorKind" class="rounded-md bg-muted px-2 py-1 text-muted-foreground">{{ actorKindLabel(r.actorKind) }}</span>
                    <span
                      class="ml-auto rounded-md px-2 py-1 font-semibold"
                      :class="r.result === 'ok' ? 'bg-success/10 text-success' : 'bg-destructive/10 text-destructive'"
                    >{{ r.result === 'ok' ? t.settingsPage.ok : t.settingsPage.failed }}</span>
                  </div>
                  <div class="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
                    <time :datetime="r.createdAt" class="tabular-nums">{{ auditTime(r.createdAt) }}</time>
                    <span v-if="r.accountId">{{ codeOf(r.accountId) }}</span>
                    <MaskedText v-if="r.ip" :value="r.ip" kind="ip" />
                  </div>
                  <div v-if="r.target">{{ auditTarget(r.target) }}</div>
                  <div class="leading-5 text-muted-foreground">{{ auditDetail(r.detail) }}</div>
                </li>
              </ul>
              <div class="hidden max-h-[65vh] overflow-auto sm:block">
                <div class="table-scroll__inner" style="min-width: 860px">
                  <div class="head cols-audit sticky top-0 z-10">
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
                    <div class="audit-action-cell">
                      <span class="audit-action-cell__label t-xs" :title="actionLabel(r.action)">
                        {{ actionLabel(r.action) }}
                      </span>
                      <span
                        v-if="r.actorKind && r.actorKind !== 'session'"
                        class="audit-actor-badge"
                        :title="actorKindLabel(r.actorKind)"
                      >
                        {{ actorKindLabel(r.actorKind) }}
                      </span>
                    </div>
                    <span class="mono t-xs" :style="{ color: colorOf(r.accountId), fontWeight: 600 }">{{ codeOf(r.accountId) }}</span>
                    <span class="mono t-xs dim" :title="r.target">{{ r.target ? auditTarget(r.target) : '—' }}</span>
                    <span class="t-xs dim-3" :title="auditDetail(r.detail)">{{ auditDetail(r.detail) }}</span>
                    <span class="mono t-xs dim-3"><MaskedText :value="r.ip || '—'" kind="ip" /></span>
                    <span
                      class="t-xs num-col"
                      :style="{ color: r.result === 'ok' ? 'var(--success)' : 'var(--destructive)', fontWeight: 600 }"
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

          <div data-setting-id="section-jobs"><JobsView embedded /></div>
          <CollapsibleSection id="cloud-audit" v-model:open="cloudOpen" :title="isEn ? 'OCI Cloud Audit' : 'OCI 官方云端审计日志'">
            <CloudAuditPanel v-if="cloudOpen" />
          </CollapsibleSection>
        </template>
      </div>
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
.audit-action-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 3px;
  min-width: 0;
  padding: 6px 0;
}
.audit-action-cell__label {
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  line-height: 1.35;
}
.audit-actor-badge {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--accent);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
}
.cols-audit { grid-template-columns: 156px 210px 72px minmax(130px, 1fr) minmax(130px, 1fr) 114px 72px; }

.more { display: flex; align-items: center; justify-content: center; padding: 14px 0 4px; }
.audit-switch { display: flex; gap: 8px; flex-wrap: wrap; }
.audit-filters {
  display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap;
  padding: 12px 16px; border-bottom: 1px solid var(--border-subtle);
}
.audit-filter-field { gap: 4px; }
.audit-filter-field__lbl { font-size: 12px; font-weight: 500; line-height: 16px; color: var(--muted-foreground); }
.adv-links {
  display: grid;
  gap: 8px;
  padding: 14px 18px;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
}
.adv-link {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-inset);
  color: var(--foreground);
  text-decoration: none;
  transition: border-color var(--dur-fast), background var(--dur-fast);
}
.adv-link:hover {
  border-color: var(--primary);
  background: var(--primary-soft);
}

.about-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-inset);
}
.about-bar__meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.about-bar__ver {
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground);
}
.about-bar__beta {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--radius-full);
  background: var(--warning-soft);
  border: 1px solid var(--warning-soft);
  border-color: color-mix(in srgb, var(--warning) 28%, transparent);
  color: var(--warning);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
}
.about-bar__sha {
  font-size: 12px;
  color: var(--muted-foreground);
}
.about-bar__link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  color: var(--primary);
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
  transition: background-color var(--dur-fast) var(--ease-out);
}
.about-bar__link:hover {
  background: var(--primary-soft);
  text-decoration: underline;
}
.about-bar__link:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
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
