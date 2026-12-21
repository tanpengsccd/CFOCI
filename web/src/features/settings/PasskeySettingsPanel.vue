<script setup lang="ts">
/**
 * 系统设置 → 账号安全与认证 → WebAuthn Passkey 管理面板：
 * - 展示已绑定 Passkey（名称、传输方式徽标、云同步状态、创建时间、最近使用）
 * - 支持内联重命名（PATCH /api/passkeys/{id}）
 * - 绑定新 Passkey 与移除 Passkey 均走 Tier 2 SecondaryPasswordModal 验密
 * - 浏览器不支持或非安全上下文时通过 LockedControlGuard 显式锁定绑定入口
 */
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref } from 'vue'
import { fmtDateTime, locale, t } from '@/i18n'
import { errorText, passkeys, type PasskeyCredentialDTO } from '@/api'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import {
  evaluatePasskeySectionGate,
  formatPasskeyTransport,
  isPasskeySupported,
  mapPasskeyError,
  unwrapWebAuthnOptions
} from '@/lib/wave4'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import type { DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'

const { toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const items = ref<PasskeyCredentialDTO[]>([])
const loading = ref(false)
const busy = ref(false)
const newName = ref('')
const statusMessage = ref('')
const statusTone = ref<'info' | 'warning' | 'danger'>('info')

// 内联重命名状态
const editingId = ref('')
const editingName = ref('')
const savingRename = ref(false)

const support = computed(() => isPasskeySupported(undefined, locale.value))
const sectionGate = computed(() => evaluatePasskeySectionGate(support.value, items.value.length))

const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'webauthn',
    label: support.value.supported
      ? (isEn.value ? 'WebAuthn Ready' : '浏览器支持 WebAuthn')
      : support.value.code === 'bare_ip'
        ? (isEn.value ? 'Domain / localhost required (bare IP blocked)' : '禁止裸 IP（需域名或 localhost）')
        : (isEn.value ? 'HTTPS / localhost required' : '需 HTTPS 或 localhost 环境'),
    status: support.value.supported ? 'ok' : 'missing',
    title: support.value.reason || undefined
  },
  {
    key: 'tier2',
    label: isEn.value ? 'Tier 2 Admin Password Protected' : 'Tier 2 管理员验密保护',
    status: 'ok'
  }
])

const sectionBadge = computed(() => {
  if (loading.value && items.value.length === 0) return '…'
  if (items.value.length === 0) return isEn.value ? 'Not bound' : '未绑定'
  return isEn.value ? `${items.value.length} bound` : `已绑定 ${items.value.length} 个`
})

function formatTime(iso?: string | null): string {
  if (!iso) return isEn.value ? 'Never used' : '尚未使用'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : fmtDateTime(d).replace(/\//g, '-')
}

async function loadPasskeys() {
  loading.value = true
  try {
    const res = await passkeys.list()
    items.value = Array.isArray(res.items) ? res.items : []
  } catch (err) {
    toastError(isEn.value ? 'Failed to load Passkeys' : '加载 Passkey 列表失败', err)
  } finally {
    loading.value = false
  }
}

async function registerPasskey() {
  if (busy.value || !support.value.supported) return
  statusMessage.value = ''

  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Bind New Passkey (Tier 2)' : '绑定新 Passkey（Tier 2 二次验密）',
    description: isEn.value
      ? 'Verify your current administrator password before enrolling Touch ID, Face ID, or a hardware security key.'
      : '绑定本机生物识别或硬件安全密钥前，需先完成 Tier 2 管理员密码核验。',
    force: true
  })
  if (!verified.verified || !verified.password) return

  busy.value = true
  let stage: 'options' | 'ceremony' | 'verify' = 'options'
  try {
    const optRes = await passkeys.registerOptions(verified.password)
    if (!optRes?.challengeId || !optRes?.options) {
      throw new Error('Invalid register options')
    }
    const optionsJSON = unwrapWebAuthnOptions(optRes.options)
    stage = 'ceremony'
    const { startRegistration } = await import('@simplewebauthn/browser')
    const credential = await startRegistration({
      optionsJSON: optionsJSON as unknown as Parameters<typeof startRegistration>[0]['optionsJSON']
    })
    stage = 'verify'
    const displayName = newName.value.trim() || (isEn.value ? 'My Passkey' : '常用 Passkey')
    await passkeys.registerVerify({
      challengeId: optRes.challengeId,
      name: displayName,
      credential,
      admin_password: verified.password
    })
    newName.value = ''
    statusMessage.value = ''
    await loadPasskeys()
    toast({
      tone: 'success',
      title: isEn.value ? 'Passkey registered' : 'Passkey 绑定成功',
      body: isEn.value ? 'You can now sign in with this Passkey on the login page.' : '现可在登录页使用该 Passkey 快捷登录。'
    })
  } catch (err) {
    const mapped = mapPasskeyError(err, stage, locale.value)
    statusTone.value = mapped.cancelled ? 'info' : 'danger'
    statusMessage.value = mapped.message
    if (!mapped.cancelled) {
      toast({ tone: 'danger', title: isEn.value ? 'Passkey binding failed' : 'Passkey 绑定失败', body: mapped.message })
    }
  } finally {
    busy.value = false
  }
}

function startRename(item: PasskeyCredentialDTO) {
  editingId.value = item.id
  editingName.value = item.name || ''
}

function cancelRename() {
  editingId.value = ''
  editingName.value = ''
}

async function saveRename(item: PasskeyCredentialDTO) {
  const next = editingName.value.trim()
  if (!next) {
    toast({ tone: 'warning', title: isEn.value ? 'Passkey name cannot be empty' : '设备名称不能为空' })
    return
  }
  if (next === item.name) {
    cancelRename()
    return
  }
  savingRename.value = true
  try {
    const res = await passkeys.rename(item.id, next)
    const updated = res.item
    items.value = items.value.map(k => (k.id === item.id ? (updated || { ...k, name: next }) : k))
    cancelRename()
    toast({ tone: 'success', title: isEn.value ? 'Passkey renamed' : '设备名称已更新' })
  } catch (err) {
    toastError(isEn.value ? 'Failed to rename Passkey' : '更新设备名称失败', err)
  } finally {
    savingRename.value = false
  }
}

async function revokePasskey(item: PasskeyCredentialDTO) {
  if (busy.value) return
  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Revoke Passkey (Tier 2)' : '移除 Passkey（Tier 2 二次验密）',
    description: isEn.value
      ? `Revoking "${item.name || item.id}" will immediately prevent signing in with this credential.`
      : `移除「${item.name || item.id}」后，该设备或安全密钥将立即无法用于免密登录。`,
    force: true
  })
  if (!verified.verified || !verified.password) return

  busy.value = true
  try {
    await passkeys.remove(item.id, verified.password)
    items.value = items.value.filter(k => k.id !== item.id)
    toast({ tone: 'success', title: isEn.value ? 'Passkey removed' : '已移除 Passkey' })
  } catch (err) {
    toast({ tone: 'danger', title: isEn.value ? 'Failed to remove Passkey' : '移除 Passkey 失败', body: errorText(err) })
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void loadPasskeys()
})
</script>

<template>
  <CollapsibleSection
    id="setting-passkey"
    :title="isEn ? 'WebAuthn Passkeys' : 'WebAuthn Passkey 通行密钥'"
    :subtitle="isEn ? 'Touch ID, Face ID, Windows Hello, or FIDO2 hardware keys' : '支持指纹 / 面容 / 硬件安全密钥免密快捷登录'"
    icon="tabler:fingerprint"
    :badge="sectionBadge"
    :tone="sectionGate.sectionLocked ? 'danger' : (items.length > 0 ? 'on' : 'neutral')"
    :dep-chips="depChips"
    :locked="sectionGate.sectionLocked"
    :lock-reason="sectionGate.sectionLockReason"
    :default-open="false"
  >
    <div class="space-y-4">
      <!-- 绑定新 Passkey -->
      <div class="space-y-2 rounded-xl border border-border bg-muted/35 p-3.5">
        <div class="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <span>{{ isEn ? 'Enroll a New Passkey' : '绑定新的通行密钥' }}</span>
          <FieldHelpTip
            :text="isEn
              ? 'Passkey enrollment requires Tier 2 administrator password verification and a secure context (HTTPS or localhost).'
              : '绑定新 Passkey 会先走 Tier 2 管理员密码核验，随后调起系统生物识别或硬件安全密钥；仅支持 HTTPS 或 localhost。'"
          />
        </div>

        <LockedControlGuard :locked="sectionGate.enrollLocked" :reason="sectionGate.enrollLockReason">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              v-model.trim="newName"
              type="text"
              maxlength="48"
              class="input min-w-0 flex-1"
              :disabled="busy"
              :placeholder="isEn ? 'Device nickname (e.g. MacBook Touch ID, YubiKey 5)' : '设备备注名（如 MacBook Touch ID、YubiKey 5）'"
              :aria-label="isEn ? 'Passkey nickname' : 'Passkey 设备名称'"
              @keydown.enter.prevent="registerPasskey"
            >
            <button
              type="button"
              class="btn min-h-10 shrink-0 border-emerald-600/40 bg-emerald-500/12 font-semibold text-emerald-800 hover:bg-emerald-500/20 dark:border-emerald-400/40 dark:bg-emerald-500/15 dark:text-emerald-200"
              :disabled="busy"
              @click="registerPasskey"
            >
              <span v-if="busy" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:fingerprint" width="16" height="16" />
              <span>{{ busy ? (isEn ? 'Waiting…' : '等待设备确认…') : (isEn ? 'Bind New Passkey' : '绑定新 Passkey') }}</span>
            </button>
          </div>
        </LockedControlGuard>

        <p
          v-if="statusMessage"
          role="status"
          class="m-0 rounded-lg border px-3 py-2 text-xs leading-5"
          :class="statusTone === 'danger'
            ? 'border-rose-500/30 bg-rose-500/10 text-rose-800 dark:text-rose-200'
            : 'border-border bg-card text-muted-foreground'"
        >
          {{ statusMessage }}
        </p>
      </div>

      <!-- 已绑定列表 -->
      <div class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold text-foreground">
            {{ isEn ? 'Registered Passkeys' : '已绑定 Passkey 列表' }}
            <span class="ml-1 font-mono text-muted-foreground tabular-nums">({{ items.length }})</span>
          </span>
          <button type="button" class="btn btn--sm" :disabled="loading" @click="loadPasskeys">
            <Icon icon="tabler:refresh" width="14" height="14" :class="loading ? 'animate-spin' : ''" />
            <span>{{ t.common.refresh }}</span>
          </button>
        </div>

        <p v-if="!loading && items.length === 0" class="m-0 rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
          {{ isEn
            ? 'No Passkeys registered yet. Bind Touch ID, Face ID, or a hardware key above for faster sign-in.'
            : '尚未绑定任何 Passkey。点击上方「绑定新 Passkey」即可接入指纹、面容或硬件密钥。' }}
        </p>

        <ul v-else class="m-0 list-none divide-y divide-border overflow-hidden rounded-xl border border-border bg-card p-0">
          <li
            v-for="pk in items"
            :key="pk.id"
            class="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div class="min-w-0 flex-1 space-y-1.5">
              <!-- 名称或内联编辑态 -->
              <div v-if="editingId === pk.id" class="flex flex-wrap items-center gap-2">
                <input
                  v-model.trim="editingName"
                  type="text"
                  maxlength="48"
                  class="input h-8 w-52 max-w-full text-xs"
                  :disabled="savingRename"
                  :aria-label="isEn ? 'New Passkey name' : '新设备名称'"
                  @keydown.enter.prevent="saveRename(pk)"
                  @keydown.esc.prevent="cancelRename"
                >
                <button
                  type="button"
                  class="btn btn--sm"
                  :disabled="savingRename"
                  @click="saveRename(pk)"
                >
                  <Icon icon="tabler:check" width="14" height="14" />
                  <span>{{ t.common.save }}</span>
                </button>
                <button
                  type="button"
                  class="btn btn--sm btn--ghost"
                  :disabled="savingRename"
                  @click="cancelRename"
                >
                  {{ t.common.cancel }}
                </button>
              </div>
              <div v-else class="flex flex-wrap items-center gap-2">
                <Icon icon="tabler:key" width="15" height="15" class="shrink-0 text-primary" />
                <span class="truncate text-sm font-semibold text-foreground">{{ pk.name || pk.id }}</span>
                <span
                  v-if="pk.backupState"
                  class="rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800 dark:text-emerald-300"
                >
                  {{ isEn ? 'Cloud Synced' : '云同步通行密钥' }}
                </span>
                <span
                  v-else-if="pk.backupEligible"
                  class="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                >
                  {{ isEn ? 'Sync Eligible' : '支持云同步' }}
                </span>
                <span
                  v-else
                  class="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                >
                  {{ isEn ? 'Device Bound' : '仅本设备绑定' }}
                </span>
              </div>

              <!-- 传输方式徽标 + 时间 -->
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span v-if="pk.transports?.length" class="inline-flex flex-wrap items-center gap-1">
                  <span
                    v-for="tr in pk.transports"
                    :key="tr"
                    class="rounded border border-border bg-muted/60 px-1.5 py-0.25 text-[11px] text-foreground"
                  >
                    {{ formatPasskeyTransport(tr, locale) }}
                  </span>
                </span>
                <span class="mono tabular-nums">
                  {{ isEn ? 'Created:' : '绑定于：' }}{{ formatTime(pk.createdAt) }}
                </span>
                <span class="mono tabular-nums">
                  {{ isEn ? 'Last used:' : '最近使用：' }}{{ formatTime(pk.lastUsedAt) }}
                </span>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2 self-end sm:self-center">
              <button
                v-if="editingId !== pk.id"
                type="button"
                class="btn btn--sm"
                :disabled="busy"
                :aria-label="isEn ? 'Rename Passkey' : '重命名 Passkey'"
                @click="startRename(pk)"
              >
                <Icon icon="tabler:pencil" width="14" height="14" />
                <span>{{ isEn ? 'Rename' : '重命名' }}</span>
              </button>
              <button
                type="button"
                class="btn btn--sm btn--danger"
                :disabled="busy"
                @click="revokePasskey(pk)"
              >
                <Icon icon="tabler:trash" width="14" height="14" />
                <span>{{ isEn ? 'Revoke' : '移除' }}</span>
              </button>
            </div>
          </li>
        </ul>
      </div>
    </div>
  </CollapsibleSection>
</template>
