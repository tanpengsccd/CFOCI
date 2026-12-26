<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref, watch } from 'vue'
import {
  accounts as accountsApi,
  errorText,
  iam as iamApi,
  type IamSettingsDTO,
  type IamUserDTO,
  type PermReportDTO
} from '@/api'
import type { Account } from '@/types'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { copy } from '@/lib/format'
import { parseTagTokens } from '@/lib/tagChips'
import { evaluateIdentityDomainsGuard, validateEmailToken } from '@/lib/wave2'
import CodeBlock from '@/components/CodeBlock.vue'
import EmptyState from '@/components/EmptyState.vue'
import MaskedText from '@/components/MaskedText.vue'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips from '@/components/cfsmx/DependencyChips.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import TagChipInput from '@/components/cfsmx/TagChipInput.vue'

const props = defineProps<{ account: Account }>()
const emit = defineEmits<{ openPermissions: [] }>()

const { ask, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const selectedRegion = ref(props.account.regions[0] || '')
const permReport = ref<PermReportDTO | null>(null)
const loading = ref(false)
const loadError = ref('')

const users = ref<IamUserDTO[]>([])
const settings = ref<IamSettingsDTO | null>(null)
const passwordNeverExpires = ref(false)
const recipientsRaw = ref('')
const savingSettings = ref(false)
const actingUserId = ref('')
const resetResult = ref<{ userName: string; tempPassword: string } | null>(null)

const regionOptions = computed(() => props.account.regions.map(r => ({ value: r, label: r })))
const regionGroups = computed(() => [{
  label: isEn.value ? 'Region' : '查询区域',
  options: regionOptions.value
}])

const guard = computed(() => evaluateIdentityDomainsGuard(permReport.value, locale.value))

async function loadData() {
  loading.value = true
  loadError.value = ''
  try {
    const pRes = await accountsApi.permissions(props.account.id).catch(() => ({ report: null }))
    permReport.value = pRes.report

    if (guard.value.locked) {
      users.value = []
      settings.value = null
      return
    }

    const region = selectedRegion.value || props.account.regions[0] || ''
    const [uRes, sRes] = await Promise.all([
      iamApi.users(props.account.id, region),
      iamApi.getSettings(props.account.id, region)
    ])
    users.value = uRes.items ?? uRes.users ?? []
    settings.value = sRes
    passwordNeverExpires.value = Boolean(sRes.passwordNeverExpires)
    recipientsRaw.value = (sRes.notificationRecipients ?? []).join(',')
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

function clearRegionState() {
  users.value = []
  settings.value = null
  loadError.value = ''
  resetResult.value = null
  recipientsRaw.value = ''
  passwordNeverExpires.value = false
}

watch(() => props.account.id, () => {
  permReport.value = null
  clearRegionState()
  selectedRegion.value = props.account.regions[0] || ''
  void loadData()
})

watch(selectedRegion, () => {
  clearRegionState()
  if (!guard.value.locked) void loadData()
})

onMounted(() => { void loadData() })

function askUserAction(user: IamUserDTO, action: 'enable' | 'disable' | 'reset_password') {
  if (guard.value.locked) return
  const region = selectedRegion.value || props.account.regions[0] || ''

  const accountId = props.account.id
  const { id, userName } = user
  const meta = {
    enable: {
      title: isEn.value ? `Enable IAM user ${user.userName}` : `启用身份域用户 ${user.userName}`,
      body: isEn.value
        ? `Restores console/API sign-in access for "${user.userName}" in this Identity Domain.`
        : `将恢复身份域用户「${user.userName}」的登录与访问权限。`,
      okLabel: isEn.value ? 'Enable user' : '启用用户'
    },
    disable: {
      title: isEn.value ? `Disable IAM user ${user.userName}` : `禁用身份域用户 ${user.userName}`,
      body: isEn.value
        ? `Suspends sign-in access for "${user.userName}". Avoid disabling the IAM user currently used by this panel.`
        : `将停用身份域用户「${user.userName}」的登录能力。请确认不要停用当前面板所绑定的 API 用户。`,
      okLabel: isEn.value ? 'Disable user' : '禁用用户'
    },
    reset_password: {
      title: isEn.value ? `Reset password for ${user.userName}` : `重置身份域用户密码 ${user.userName}`,
      body: isEn.value
        ? `Resets the console password for "${user.userName}" and issues a one-time password / reset link.`
        : `将重置用户「${user.userName}」的控制台密码，原密码立即失效。`,
      okLabel: isEn.value ? 'Reset password' : '确认重置密码'
    }
  }[action]

  ask({
    level: 2,
    title: meta.title,
    body: meta.body,
    target: `${props.account.code} · ${region} · ${user.userName}`,
    okLabel: meta.okLabel,
    onConfirm: async () => {
      actingUserId.value = id
      try {
        const res = await iamApi.userAction(accountId, id, { region, action })
        if (props.account.id !== accountId || (selectedRegion.value || props.account.regions[0] || '') !== region) return
        const tempPw = res.temporaryPassword || res.password
        if (action === 'reset_password' && tempPw) {
          resetResult.value = { userName, tempPassword: tempPw }
        }
        toast({
          tone: 'success',
          title: res.message || (isEn.value ? 'IAM user action completed' : '身份域用户操作已完成')
        })
        await loadData()
      } catch (err) {
        toastError(isEn.value ? 'IAM user action failed' : '身份域用户操作失败', err)
      } finally {
        actingUserId.value = ''
      }
    }
  })
}

async function saveIamSettings() {
  if (guard.value.locked) return
  const recipients = parseTagTokens(recipientsRaw.value)
  const invalid = recipients.filter(r => !validateEmailToken(r))
  if (invalid.length > 0) {
    toast({
      tone: 'warning',
      title: isEn.value ? `Invalid email address: ${invalid.join(', ')}` : `收件人邮箱格式无效：${invalid.join('、')}`
    })
    return
  }
  savingSettings.value = true
  try {
    const region = selectedRegion.value || props.account.regions[0] || ''
    const updated = await iamApi.updateSettings(props.account.id, {
      region,
      passwordNeverExpires: passwordNeverExpires.value,
      notificationRecipients: recipients
    })
    settings.value = updated
    passwordNeverExpires.value = Boolean(updated.passwordNeverExpires)
    recipientsRaw.value = (updated.notificationRecipients ?? recipients).join(',')
    toast({
      tone: 'success',
      title: isEn.value ? 'Identity domain settings saved' : '身份域策略与告警收件人已保存'
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to save IAM settings' : '保存身份域设置失败', err)
  } finally {
    savingSettings.value = false
  }
}
async function copyResetTempPassword(pw: string) {
  const ok = await copy(pw)
  toast(ok
    ? { tone: 'success', title: t.common.copied }
    : { tone: 'warning', title: isEn.value ? 'Copy failed — please copy manually' : '复制失败，请手动复制' }
  )
}
</script>

<template>
  <div class="space-y-4">
    <!-- 前置条件芯片与区域切换 -->
    <div class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-muted/40 p-3.5">
      <DependencyChips :items="guard.chips" />
      <div class="flex flex-wrap items-center gap-2">
        <SegmentedControl
          v-if="account.regions.length > 1 && account.regions.length <= 5"
          size="sm"
          wrap
          :model-value="selectedRegion"
          :options="regionOptions"
          :aria-label="isEn ? 'IAM region' : '身份域区域'"
          @update:model-value="v => selectedRegion = String(v)"
        />
        <SelectMenu
          v-else-if="account.regions.length > 5"
          v-model="selectedRegion"
          size="sm"
          :groups="regionGroups"
          :min-width="150"
          :aria-label="isEn ? 'IAM region' : '身份域区域'"
        />
        <button type="button" class="btn btn--sm" :disabled="loading" @click="loadData">
          <span v-if="loading" class="btn-spin" aria-hidden="true" />
          <span>{{ t.common.refresh }}</span>
        </button>
      </div>
    </div>

    <p v-if="loadError" role="alert" class="m-0 rounded-xl border border-destructive/35 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
      {{ loadError }}
    </p>

    <!-- 权限缺失时：LockedControlGuard + 补权策略指引 -->
    <template v-if="guard.locked">
      <LockedControlGuard
        :locked="true"
        :reason="guard.reason"
        :action-label="isEn ? 'Go to Permissions Check Tab' : '前往「权限自检」复查权限'"
        :action="() => emit('openPermissions')"
      >
        <div class="rounded-xl border border-dashed border-border p-5 text-center text-xs text-muted-foreground">
          {{ isEn
            ? 'Identity Domain user management, password expiry, and tenancy alert recipients are locked until identity_domains permission is granted.'
            : '身份域用户管理、密码永不过期及租户告警收件人配置已锁定，补充 identity_domains 权限后自动解锁。' }}
        </div>
      </LockedControlGuard>

      <CollapsibleSection
        id="iam-policy-remediation"
        :title="isEn ? 'Required IAM Policy Statements for Identity Domains' : '身份域（IDCS）补权策略指引'"
        :subtitle="isEn ? 'Add these statements in root compartment and re-run permission check' : '在 OCI 根区间追加以下策略后重新运行权限自检'"
        icon="tabler:shield-plus"
        :default-open="true"
      >
        <CodeBlock copyable :code="guard.fixStatements.join('\n')" />
      </CollapsibleSection>
    </template>

    <template v-else>
      <!-- 重置密码单次结果展示 -->
      <div
        v-if="resetResult"
        class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/35 bg-success/10 px-3.5 py-2.5 text-xs"
      >
        <div class="min-w-0 flex-1 space-y-0.5">
          <div class="font-semibold text-success">
            {{ isEn ? `Temporary password for ${resetResult.userName}` : `用户 ${resetResult.userName} 的临时重置密码（仅展示一次）` }}
          </div>
          <code class="mono break-all text-foreground">{{ resetResult.tempPassword }}</code>
        </div>
        <div class="flex items-center gap-1.5">
          <button type="button" class="btn btn--xs" @click="copyResetTempPassword(resetResult.tempPassword)">
            {{ t.common.copy }}
          </button>
          <button type="button" class="btn btn--xs" @click="resetResult = null">{{ t.common.close }}</button>
        </div>
      </div>

      <!-- 身份域用户列表 -->
      <SectionCard
        :title="isEn ? 'Identity Domain Users' : '身份域用户列表'"
        :note="settings?.domainName ? `${isEn ? 'Domain' : '身份域'}: ${settings.domainName}` : (isEn ? 'Enable, disable, or reset user passwords (Tier 1 confirmed)' : '支持启用、禁用与重置密码（统一走 Tier 1 确认与延迟撤回）')"
      >
        <SkeletonRows v-if="loading && users.length === 0" :rows="3" />
        <EmptyState
          v-else-if="users.length === 0"
          :title="isEn ? 'No IAM users returned' : '当前区域未读取到身份域用户'"
          :sub="isEn ? 'Click refresh or verify that the tenancy uses OCI Identity Domains.' : '可点击刷新重试，或确认该租户已启用 OCI Identity Domains。'"
        />
        <div v-else class="divide-y divide-border">
          <div
            v-for="u in users"
            :key="u.id"
            class="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <span class="mono text-xs font-semibold text-foreground">{{ u.userName }}</span>
                <span
                  class="rounded px-1.5 py-0.5 text-xs font-semibold"
                  :class="u.active
                    ? 'bg-success/12 text-success'
                    : 'bg-destructive/12 text-destructive'"
                >
                  {{ u.active ? (isEn ? 'Active' : '已启用') : (isEn ? 'Disabled' : '已禁用') }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span v-if="u.displayName">{{ u.displayName }}</span>
                <MaskedText v-if="u.email" :value="u.email" kind="email" />
              </div>
            </div>

            <!-- 可逆操作成对显式提供 -->
            <div class="flex flex-wrap items-center gap-1.5">
              <button
                v-if="u.active"
                type="button"
                class="btn btn--xs btn--warning"
                :disabled="actingUserId === u.id"
                @click="askUserAction(u, 'disable')"
              >
                {{ isEn ? 'Disable' : '禁用' }}
              </button>
              <button
                v-else
                type="button"
                class="btn btn--xs"
                style="border-color: var(--success); color: var(--success)"
                :disabled="actingUserId === u.id"
                @click="askUserAction(u, 'enable')"
              >
                {{ isEn ? 'Enable' : '启用' }}
              </button>
              <button
                type="button"
                class="btn btn--xs"
                :disabled="actingUserId === u.id"
                @click="askUserAction(u, 'reset_password')"
              >
                <Icon icon="tabler:key" width="13" height="13" />
                <span>{{ isEn ? 'Reset Password' : '重置密码' }}</span>
              </button>
            </div>
          </div>
        </div>
      </SectionCard>

      <!-- 密码永不过期与租户告警收件人 -->
      <SectionCard
        :title="isEn ? 'Password Expiry & Tenancy Alert Recipients' : '密码永不过期与租户告警收件人'"
        :note="isEn ? 'Explicit Save required (never writes on blur)' : '需显式点击底部保存生效，绝不失焦即写'"
      >
        <div class="space-y-4 p-4">
          <Checkbox v-model="passwordNeverExpires" align="start" class="w-full rounded-xl border border-border bg-muted/40 p-3">
            <span class="block font-semibold text-foreground">
              {{ isEn ? 'Password Never Expires' : '启用身份域「密码永不过期」' }}
            </span>
            <span class="block text-xs text-muted-foreground">
              {{ isEn
                ? 'Disables forced periodic console password rotation across this Identity Domain.'
                : '关闭该身份域的定期强制改密策略，降低忘记更新导致失联的风险。' }}
            </span>
          </Checkbox>

          <div class="field">
            <label>{{ isEn ? 'Tenancy Alert Email Recipients' : '租户告警通知收件人邮箱' }}</label>
            <TagChipInput
              v-model="recipientsRaw"
              :validate="validateEmailToken"
              :label="isEn ? 'Alert recipients' : '告警收件人'"
              :placeholder="isEn ? 'e.g. ops@example.com' : '输入邮箱后按回车添加，如 ops@example.com'"
              :invalid-label="isEn ? 'Invalid email' : '邮箱格式无效'"
            />
            <p class="field-help">
              {{ isEn
                ? 'Enter one or more email addresses; press Enter, comma, or paste to add.'
                : '支持回车、逗号或粘贴多个收件人邮箱，用于接收租户级账单与安全通知。' }}
            </p>
          </div>

          <div class="flex justify-end">
            <button
              type="button"
              class="btn btn--sm btn--primary"
              :disabled="savingSettings || loading"
              @click="saveIamSettings"
            >
              <span v-if="savingSettings" class="btn-spin" aria-hidden="true" />
              <span>{{ savingSettings ? t.common.saving : (isEn ? 'Save IAM Settings' : '保存身份域配置') }}</span>
            </button>
          </div>
        </div>
      </SectionCard>
    </template>
  </div>
</template>
