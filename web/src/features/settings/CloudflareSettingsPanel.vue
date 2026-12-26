<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { cloudflare, errorText, type CloudflareStatusDTO, type CloudflareZoneDTO } from '@/api'
import { fmtDateTime, locale } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { copy } from '@/lib/format'
import { CF_SCOPES, evaluateCloudflareGuards } from '@/lib/wave2'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import DependencyChips from '@/components/cfsmx/DependencyChips.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const router = useRouter()
const { toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const loading = ref(false)
const checking = ref(false)
const saving = ref(false)
const clearing = ref(false)
const loadError = ref('')

const status = ref<CloudflareStatusDTO | null>(null)
const draftStatus = ref<CloudflareStatusDTO | null>(null)
const zones = ref<CloudflareZoneDTO[]>([])
const zonesLoading = ref(false)

const tokenInput = ref('')
const defaultZoneId = ref('')

const activeStatus = computed(() => draftStatus.value ?? status.value)
const guard = computed(() => evaluateCloudflareGuards(activeStatus.value, locale.value))
const isDraftPreview = computed(() => draftStatus.value !== null)

const lastCheckedText = computed(() => {
  const iso = activeStatus.value?.lastCheckedAt
  if (!iso) return isEn.value ? 'Never checked' : '尚未体检'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : fmtDateTime(d).replace(/\//g, '-')
})

const zoneRadioOptions = computed(() => [
  { value: '', label: isEn.value ? 'None' : '不指定默认' },
  ...zones.value.map(z => ({ value: z.id, label: z.name }))
])

const zoneGroups = computed(() => [{
  label: isEn.value ? 'Cloudflare Zones' : '已读取的 Cloudflare 域名区域',
  options: [
    { value: '', label: isEn.value ? 'No default zone (select per operation)' : '不指定默认 Zone（按操作选择）' },
    ...zones.value.map(z => ({
      value: z.id,
      label: `${z.name} (${z.status || 'active'})`
    }))
  ]
}])

async function loadZones() {
  const storedGuard = evaluateCloudflareGuards(status.value, locale.value)
  if (!storedGuard.canReadZones) {
    zones.value = []
    return
  }
  zonesLoading.value = true
  try {
    const res = await cloudflare.zones()
    zones.value = res.items ?? []
  } catch {
    zones.value = []
  } finally {
    zonesLoading.value = false
  }
}

async function loadStatus() {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const res = await cloudflare.status()
    status.value = res
    draftStatus.value = null
    defaultZoneId.value = res.defaultZoneId || ''
    if (evaluateCloudflareGuards(res, locale.value).canReadZones) {
      void loadZones()
    } else {
      zones.value = []
    }
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

async function runPermissionCheck() {
  if (checking.value || saving.value) return
  checking.value = true
  try {
    const draftToken = tokenInput.value.trim()
    const res = await cloudflare.check(draftToken || undefined)
    if (draftToken !== tokenInput.value.trim()) return
    const g = evaluateCloudflareGuards(res, locale.value)
    if (draftToken) {
      draftStatus.value = res
    } else {
      status.value = res
      draftStatus.value = null
      if (g.canReadZones) void loadZones()
    }
    const allOk = g.canManageDns
    toast({
      tone: allOk ? 'success' : 'warning',
      title: allOk
        ? (g.dnsWriteUnverified
          ? (isEn.value ? 'Read-only check passed (DNS:Write verified on first write)' : 'Cloudflare 只读权限体检通过（DNS 写权限待首次写入校验）')
          : (isEn.value ? 'All 4 Cloudflare permissions verified' : 'Cloudflare 四维权限体检全部通过'))
        : (isEn.value ? 'Cloudflare permission check failed or has gaps' : '权限体检未通过，存在缺失或异常权限项'),
      body: allOk
        ? (draftToken
          ? (isEn.value ? 'Draft token verified (not saved yet). Click "Verify & Save" to persist.' : '草稿 Token 无副作用检测通过（尚未落库），请点击「验密保存凭据」。')
          : (isEn.value ? 'Stored primary token is healthy.' : '当前存量主凭据状态正常。'))
        : g.missingLabels.join(' · ') || g.dnsLockReason
    })
  } catch (err) {
    toastError(isEn.value ? 'Cloudflare permission check failed' : 'Cloudflare 权限体检失败', err)
  } finally {
    checking.value = false
  }
}

async function saveConfig() {
  if (saving.value || clearing.value || checking.value) return
  const newToken = tokenInput.value.trim()
  const zone = defaultZoneId.value.trim()
  if (!newToken && !status.value?.configured) {
    toast({
      tone: 'warning',
      title: isEn.value ? 'Enter an API Token first' : '请先输入 Cloudflare API Token'
    })
    return
  }

  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Verify Admin Password (Tier 2)' : '保存 Cloudflare 主凭据（Tier 2 二次验密）',
    description: isEn.value
      ? 'Updating external Cloudflare credentials requires Tier 2 administrator password verification.'
      : '更新或保存 Cloudflare 主 API Token 属于凭据级写操作，请先完成 Tier 2 管理员密码验证。',
    force: true
  })
  if (!verified.verified || !verified.password) return

  saving.value = true
  try {
    const res = await cloudflare.updateConfig({
      ...(newToken ? { apiToken: newToken } : {}),
      defaultZoneId: zone,
      admin_password: verified.password
    })
    status.value = res
    draftStatus.value = null
    tokenInput.value = ''
    defaultZoneId.value = res.defaultZoneId || ''
    toast({
      tone: 'success',
      title: isEn.value ? 'Cloudflare credentials saved' : 'Cloudflare 主凭据已加密保存'
    })
    if (evaluateCloudflareGuards(res, locale.value).canReadZones) await loadZones()
  } catch (err) {
    toastError(isEn.value ? 'Failed to save Cloudflare credentials' : '保存 Cloudflare 凭据失败', err)
  } finally {
    saving.value = false
  }
}

async function clearCredentials() {
  if (!status.value?.configured || clearing.value || saving.value) return
  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Clear Cloudflare Token (Tier 2)' : '清空 Cloudflare 主凭据（Tier 2 二次验密）',
    description: isEn.value
      ? 'Clearing the stored token disables DNS sync and DDNS automation until reconfigured.'
      : '清空主凭据后，Cloudflare DNS 管理与换 IP 自动同步将被锁定。请先验证当前管理员密码。',
    force: true
  })
  if (!verified.verified || !verified.password) return

  clearing.value = true
  try {
    const res = await cloudflare.updateConfig({
      clearToken: true,
      defaultZoneId: '',
      admin_password: verified.password
    })
    status.value = res
    draftStatus.value = null
    tokenInput.value = ''
    defaultZoneId.value = ''
    zones.value = []
    loadError.value = ''
    toast({
      tone: 'warning',
      title: isEn.value ? 'Cloudflare credentials cleared' : 'Cloudflare 主凭据已清空'
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to clear credentials' : '清空 Cloudflare 凭据失败', err)
  } finally {
    clearing.value = false
  }
}

watch(tokenInput, () => {
  draftStatus.value = null
  loadError.value = ''
})
async function copyScopes() {
  const ok = await copy(CF_SCOPES.map(row => row.label).join('\n'))
  if (ok) {
    toast({ tone: 'success', title: isEn.value ? 'Copied' : '权限清单已复制' })
  } else {
    toast({
      tone: 'warning',
      title: isEn.value ? 'Copy failed — please copy permissions manually' : '复制失败，请手动复制权限清单'
    })
  }
}

onMounted(() => { void loadStatus() })
</script>

<template>
  <div class="space-y-4">
    <SectionCard
      :title="isEn ? 'Single Primary Cloudflare API Token' : 'Cloudflare 单一主凭据配置'"
      :note="isEn
        ? 'One primary token + default Zone for DNS management & DDNS sync, gated by 4-way read-only permission checks'
        : '极简单一主凭据复用，严禁拆分多套冗余 Token；写入需 Tier 2 二次验密'"
    >
      <template #action>
        <button type="button" class="btn btn--sm" :disabled="loading" @click="loadStatus">
          <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loading }" />
          <span>{{ loading ? (isEn ? 'Refreshing…' : '刷新中…') : (isEn ? 'Refresh' : '刷新状态') }}</span>
        </button>
      </template>

      <div class="pad space-y-4">
        <!-- 顶部常驻 4 维权限 DependencyChips -->
        <div class="space-y-2 rounded-xl border border-border bg-muted/40 p-3.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2 text-xs font-semibold text-foreground">
              <Icon icon="tabler:shield-check" width="16" height="16" class="text-primary" />
              <span>{{ isEn ? '4-Way Permission Health' : '四维实时权限体检状态' }}</span>
              <span
                v-if="isDraftPreview"
                class="rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning"
              >
                {{ isEn ? 'Draft Preview (Unsaved)' : '草稿直测预览（尚未保存）' }}
              </span>
            </div>
            <span class="mono text-xs text-muted-foreground tabular-nums">
              {{ isEn ? 'Last check:' : '上次体检：' }} {{ lastCheckedText }}
            </span>
          </div>

          <DependencyChips :items="guard.chips" />

          <div
            v-if="activeStatus?.configured && activeStatus?.tokenHint"
            class="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground"
          >
            <span>
              {{ isDraftPreview
                ? (isEn ? 'Draft token preview:' : '草稿 Token 体检预览：')
                : (isEn ? 'Stored primary token:' : '当前存量主凭据：') }}
            </span>
            <code class="mono rounded bg-background px-1.5 py-0.5 text-foreground">{{ activeStatus.tokenHint }}</code>
          </div>
        </div>

        <p
          v-if="loadError"
          role="alert"
          class="m-0 rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ loadError }}
        </p>

        <CollapsibleSection
          id="cf-token-wizard-guide"
          :title="isEn ? 'Create or repair a DNS token' : '申请 Token 或补齐权限'"
          :subtitle="isEn ? 'Minimal Zone & DNS scopes with one-click Cloudflare wizard link' : '核对最小权限并直达 Cloudflare 控制台创建 Token'"
          icon="tabler:key"
          :tone="guard.configured && !guard.canManageDns ? 'warning' : 'neutral'"
          :default-open="!guard.canManageDns"
        >
          <div class="space-y-3 text-xs leading-5">
            <div class="flex flex-wrap items-center gap-2">
              <strong>{{ isEn ? '1. Review permissions' : '1. 核对最小权限' }}</strong>
              <button type="button" class="btn btn--sm" @click="copyScopes">{{ isEn ? 'Copy list' : '复制权限清单' }}</button>
            </div>
            <div class="grid gap-2 sm:grid-cols-2">
              <div v-for="row in CF_SCOPES" :key="row.key" class="rounded-lg border border-border bg-muted/40 p-3">
                <code>{{ row.label }}</code>
                <span v-if="guard.configured && row.checks.some(k => guard.missing.includes(k))"
                      class="block font-medium text-warning">{{ isEn ? 'Missing permission' : '需补权' }}</span>
              </div>
            </div>
            <div>
              <a :href="guard.createTokenUrl" target="_blank" rel="noopener noreferrer" data-token-wizard
                 class="inline-flex min-h-11 items-center gap-1 font-semibold text-primary hover:underline">
                <span>{{ isEn ? '2. Create Token in Cloudflare' : '2. 前往 Cloudflare 创建 Token' }}</span>
                <Icon icon="tabler:arrow-up-right" width="14" height="14" aria-hidden="true" />
              </a>
              <p class="m-0 text-muted-foreground">{{ isEn ? 'Restrict Zone Resources to the domains you manage.' : '在 Zone Resources 中仅选择需要管理的域名。' }}</p>
            </div>
            <strong>{{ isEn ? '3. Paste the token below, test the draft and verify your password to save.' : '3. 在下方粘贴 Token，先直测草稿，再验密保存。' }}</strong>
            <p v-if="guard.configured && !guard.canManageDns" role="alert" class="break-words text-warning">{{ guard.dnsLockReason }}</p>
          </div>
        </CollapsibleSection>

        <!-- 主凭据表单（单列 <= 36rem） -->
        <div class="max-w-[36rem] space-y-3.5">
          <div class="field">
            <label for="cf-primary-token">{{ isEn ? 'Primary API Token' : 'Cloudflare 主 API Token' }}</label>
            <input
              id="cf-primary-token"
              v-model="tokenInput"
              type="password"
              class="input mono w-full"
              autocomplete="off"
              spellcheck="false"
              :placeholder="status?.configured
                ? (isEn ? 'Leave empty to keep stored token, or paste new token…' : '留空保留现有凭据，或粘贴新 Token 进行草稿体检/替换…')
                : 'demo_token_placeholder'"
            >
            <p class="field-help">
              {{ isEn
                ? 'Leave blank to keep the existing encrypted token when updating Default Zone ID. Use Test Draft Token to check permissions without saving.'
                : '仅修改默认 Zone ID 时可留空保留现有加密 Token；输入新 Token 后可先点「无副作用草稿直测」再验密保存。' }}
            </p>
          </div>

          <div class="field">
            <label for="cf-default-zone">{{ isEn ? 'Default Zone ID (Optional)' : '默认域名区域 Default Zone ID（可选）' }}</label>
            <SegmentedControl
              v-if="zones.length > 0 && zoneRadioOptions.length <= 5"
              wrap
              :model-value="defaultZoneId"
              :options="zoneRadioOptions"
              :aria-label="isEn ? 'Default Zone' : '选择默认 Zone'"
              @update:model-value="v => defaultZoneId = String(v)"
            />
            <SelectMenu
              v-else-if="zones.length > 0"
              v-model="defaultZoneId"
              :groups="zoneGroups"
              :min-width="260"
              :aria-label="isEn ? 'Default Zone' : '选择默认 Zone'"
            />
            <input
              id="cf-default-zone"
              v-model="defaultZoneId"
              type="text"
              class="input mono w-full"
              autocomplete="off"
              spellcheck="false"
              :disabled="zonesLoading"
              :placeholder="isEn ? 'Optional 32-char Zone ID (auto-filled when selecting above)' : '选填 32 位 Zone ID（权限通过后可从上方列表选择）'"
            >
            <p class="field-help">
              {{ isEn
                ? 'Used as the default DNS Zone for DDNS sync and quick DNS lookups when a task does not specify a Zone.'
                : '当换 IP 自动同步或手动同步 DNS 未指定 Zone 时，默认使用此域名区域。' }}
            </p>
          </div>

          <LockedControlGuard :block="false" :locked="!tokenInput.trim() && !status?.configured" :reason="isEn ? 'Enter a Token first' : '请先填写 Token'">
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              class="btn btn--sm"
              :disabled="checking || saving"
              @click="runPermissionCheck"
            >
              <span v-if="checking" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:stethoscope" width="15" height="15" />
              <span>{{ checking
                ? (isEn ? 'Checking…' : '体检中…')
                : (tokenInput.trim()
                  ? (isEn ? 'Test Draft Token' : '无副作用草稿直测')
                  : (isEn ? 'Re-check Stored Token' : '复检存量权限')) }}</span>
            </button>

            <button
              type="button"
              class="btn btn--sm btn--primary"
              :disabled="saving || clearing || checking"
              @click="saveConfig"
            >
              <span v-if="saving" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:shield-lock" width="15" height="15" />
              <span>{{ saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Verify & Save Credentials' : '验密保存凭据') }}</span>
            </button>

            <button
              v-if="status?.configured"
              type="button"
              class="btn btn--sm btn--danger"
              :disabled="saving || clearing"
              @click="clearCredentials"
            >
              <span v-if="clearing" class="btn-spin" aria-hidden="true" />
              <span>{{ clearing ? (isEn ? 'Clearing…' : '清空中…') : (isEn ? 'Clear Token' : '清空凭据') }}</span>
            </button>

            <button
              v-if="guard.canManageDns"
              type="button"
              class="btn btn--sm btn--ghost"
              @click="router.push({ path: '/network', query: { tab: 'cloudflareDns' } })"
            >
              <Icon icon="tabler:world" width="14" height="14" />
              <span>{{ isEn ? 'Open Cloudflare DNS' : '前往 Cloudflare DNS 管理' }}</span>
              <Icon icon="tabler:arrow-up-right" width="13" height="13" aria-hidden="true" />
            </button>
          </div>
          </LockedControlGuard>
        </div>
      </div>
    </SectionCard>

  </div>
</template>

<style scoped>
.pad { padding: 16px 20px; }
@media (max-width: 767px) {
  .pad { padding: 14px; }
}
</style>
