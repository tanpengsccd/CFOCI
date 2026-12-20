<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { cloudflare, errorText, type CloudflareStatusDTO, type CloudflareZoneDTO } from '@/api'
import { fmtDateTime, locale } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { evaluateCloudflareGuards } from '@/lib/wave2'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'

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
  checking.value = true
  try {
    const draftToken = tokenInput.value.trim()
    const res = await cloudflare.check(draftToken || undefined)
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
  if (!status.value?.configured) return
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

const permissionGuide = computed(() => [
  {
    perm: 'Account · API Tokens · Read (User Token Verify)',
    desc: isEn.value ? 'Verifies token validity without side effects.' : '无副作用校验主 Token 是否有效及未过期。'
  },
  {
    perm: 'Zone · Zone · Read',
    desc: isEn.value ? 'Lists accessible domains/zones for dropdown selection and Zone matching.' : '读取账号下的域名 Zone 列表与默认区域匹配。'
  },
  {
    perm: 'Zone · DNS · Read',
    desc: isEn.value ? 'Queries existing A / AAAA / CNAME / TXT records before syncing.' : '读取现有 DNS 解析记录以便列表查看与冲突核对。'
  },
  {
    perm: 'Zone · DNS · Edit',
    desc: isEn.value ? 'Creates, updates, deletes records and runs automatic DDNS sync after IP rotation.' : '新建/编辑/删除解析记录，以及按 CIDR 换 IP 后自动同步 A/AAAA 记录。'
  }
])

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
          <Icon icon="tabler:refresh" width="14" height="14" />
          <span>{{ isEn ? 'Refresh' : '刷新状态' }}</span>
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
                class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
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
          class="m-0 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          {{ loadError }}
        </p>

        <!-- 缺失权限直达补权条 -->
        <div
          v-if="!guard.canManageDns"
          class="flex flex-col gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3 text-xs leading-5 text-amber-950 dark:text-amber-200 sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="min-w-0 flex-1 space-y-1">
            <div class="font-semibold">
              {{ guard.configured
                ? (isDraftPreview
                  ? (isEn ? 'Draft token failed or lacks Cloudflare permissions' : '草稿 Token 体检未通过或缺少必要权限')
                  : (isEn ? 'Missing Cloudflare permissions detected' : '检测到 Cloudflare 主凭据缺少必要权限'))
                : (isEn ? 'Cloudflare primary token is not configured yet' : '尚未配置 Cloudflare 主凭据') }}
            </div>
            <p class="m-0 opacity-90 break-words">
              {{ guard.missingLabels.length
                ? (isEn ? `Missing / Failed: ${guard.missingLabels.join(', ')}` : `缺失或异常项：${guard.missingLabels.join('、')}`)
                : guard.dnsLockReason }}
            </p>
          </div>
          <a
            :href="guard.createTokenUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn--sm h-auto min-h-8 w-full justify-center py-1.5 text-center whitespace-normal sm:w-auto sm:shrink-0"
          >
            <Icon icon="tabler:external-link" width="14" height="14" class="shrink-0" />
            <span>{{ isEn ? 'Create Scoped Token ↗' : '一键前往 Cloudflare 生成最小权限 Token' }}</span>
          </a>
        </div>

        <!-- 主凭据表单（单列 <= 36rem） -->
        <div class="max-w-[36rem] space-y-3.5">
          <div class="field">
            <div class="flex items-center gap-1.5">
              <label for="cf-primary-token">{{ isEn ? 'Primary API Token' : 'Cloudflare 主 API Token' }}</label>
              <FieldHelpTip
                :text="isEn
                  ? 'Leave blank to keep the existing encrypted token when updating Default Zone ID. Use Test Draft Token to check permissions without saving.'
                  : '仅修改默认 Zone ID 时可留空保留现有加密 Token；输入新 Token 后可先点「无副作用草稿直测」再验密保存。'"
              />
            </div>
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
          </div>

          <div class="field">
            <div class="flex items-center gap-1.5">
              <label for="cf-default-zone">{{ isEn ? 'Default Zone ID (Optional)' : '默认域名区域 Default Zone ID（可选）' }}</label>
              <FieldHelpTip
                :text="isEn
                  ? 'Used as the default DNS Zone for DDNS sync and quick DNS lookups when a task does not specify a Zone.'
                  : '当换 IP 自动同步或手动同步 DNS 未指定 Zone 时，默认使用此域名区域。'"
              />
            </div>
            <SelectMenu
              v-if="zones.length > 0"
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
          </div>

          <div class="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              class="btn btn--sm"
              :disabled="checking || saving"
              @click="runPermissionCheck"
            >
              <span v-if="checking" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:stethoscope" width="15" height="15" />
              <span>{{ tokenInput.trim()
                ? (isEn ? 'Test Draft Token' : '无副作用草稿直测')
                : (isEn ? 'Re-check Stored Token' : '复检存量权限') }}</span>
            </button>

            <button
              type="button"
              class="btn btn--sm btn--primary"
              :disabled="saving || clearing || (!tokenInput.trim() && !status?.configured)"
              @click="saveConfig"
            >
              <span v-if="saving" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:shield-lock" width="15" height="15" />
              <span>{{ isEn ? 'Verify & Save Credentials' : '验密保存凭据' }}</span>
            </button>

            <button
              v-if="status?.configured"
              type="button"
              class="btn btn--sm btn--danger"
              :disabled="saving || clearing"
              @click="clearCredentials"
            >
              <span v-if="clearing" class="btn-spin" aria-hidden="true" />
              <span>{{ isEn ? 'Clear Token' : '清空凭据' }}</span>
            </button>

            <button
              v-if="guard.canManageDns"
              type="button"
              class="btn btn--sm btn--ghost"
              @click="router.push({ path: '/network', query: { tab: 'cloudflareDns' } })"
            >
              <Icon icon="tabler:world" width="14" height="14" />
              <span>{{ isEn ? 'Open Cloudflare DNS ↗' : '前往 Cloudflare DNS 管理 ↗' }}</span>
            </button>
          </div>
        </div>
      </div>
    </SectionCard>

    <!-- 低频最小权限清单说明：默认折叠 -->
    <CollapsibleSection
      id="cf-permission-checklist"
      :title="isEn ? 'Minimal Cloudflare Token Permission Checklist' : 'Cloudflare 最小权限清单与申请指引'"
      :subtitle="isEn ? 'Required read/write scopes and custom token creation steps' : '低频指引默认折叠：展开查看四项精确权限范围与创建步骤'"
      icon="tabler:list-check"
      :badge="guard.canManageDns ? (isEn ? 'Ready' : '全部就绪') : (isEn ? 'Action needed' : '待补权')"
      :tone="guard.canManageDns ? 'on' : 'warning'"
      :default-open="false"
    >
      <div class="space-y-3 text-xs leading-5">
        <div class="space-y-2">
          <div
            v-for="row in permissionGuide"
            :key="row.perm"
            class="flex flex-wrap items-baseline justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2"
          >
            <code class="mono font-semibold text-foreground">{{ row.perm }}</code>
            <span class="text-muted-foreground">{{ row.desc }}</span>
          </div>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span class="text-muted-foreground">
            {{ isEn
              ? 'Tip: Restrict Zone Resources to Specific zones if you only want CF-OCI to manage dedicated domains.'
              : '建议在 Cloudflare 控制台将 Zone Resources 限定到需要托管的具体域名，遵守最小权限原则。' }}
          </span>
          <a
            :href="guard.createTokenUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="font-semibold text-primary hover:underline"
          >
            {{ isEn ? 'Open Cloudflare API Tokens ↗' : '打开 Cloudflare API Tokens 控制台 ↗' }}
          </a>
        </div>
      </div>
    </CollapsibleSection>
  </div>
</template>

<style scoped>
.pad { padding: 16px 20px; }
@media (max-width: 767px) {
  .pad { padding: 14px; }
}
</style>
