<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { errorText, terminal as terminalApi } from '@/api'
import type { InstanceConsoleConnectionItemDTO } from '@/api/types'
import { locale } from '@/i18n'
import { getDefaultScopedRegion, getScopedAccounts, resolveDefaultAccountScope, scopeKey } from '@/lib/accountScope'
import { useStore } from '@/store'
import { acctColor, copy } from '@/lib/format'
import {
  buildAccountCloudShellTargets,
  buildCloudShellUrl,
  resolveConsoleCommands
} from '@/lib/wave3'
import AccountChip from '@/components/AccountChip.vue'
import CodeBlock from '@/components/CodeBlock.vue'
import EmptyState from '@/components/EmptyState.vue'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const route = useRoute()
const { state, accountById, matchesGlobalFilters, openDrawer, ask, toast, toastError } = useStore()
const validAccounts = computed(() => state.accounts.filter(a => a.status === 'ok'))
const isEn = computed(() => locale.value === 'en')

/* ---------- 区块 A：OCI Cloud Shell 区域直达 ---------- */

const visibleAccounts = computed(() =>
  validAccounts.value.filter(a => matchesGlobalFilters(a.id, a.regions))
)

const cloudShellTargets = computed(() =>
  buildAccountCloudShellTargets(visibleAccounts.value)
)

/* ---------- 区块 B：实例控制台连接与救砖 SSH / VNC 命令 ---------- */

const initialAccountId = computed(() => typeof route.query.accountId === 'string' ? route.query.accountId : '')
const initialRegion = computed(() => typeof route.query.region === 'string' ? route.query.region : '')
const initialInstanceId = computed(() => typeof route.query.instanceId === 'string' ? route.query.instanceId : '')

const selectedAccountId = ref('')
const selectedRegion = ref('')
const selectedInstanceId = ref('')

const accountGroups = computed(() => [{
  label: isEn.value ? 'OCI Accounts' : 'OCI 账号',
  options: validAccounts.value.map(a => ({
    value: a.id,
    label: `${a.code} · ${a.alias}`,
    dot: acctColor(a.colorIndex)
  }))
}])

const availableRegions = computed(() => {
  const acct = validAccounts.value.find(a => a.id === selectedAccountId.value)
  const fromInst = state.instances
    .filter(i => i.accountId === selectedAccountId.value)
    .map(i => i.region)
  return [...new Set<string>([...(acct?.regions ?? []), ...fromInst])].filter(Boolean)
})

const accountRadioOptions = computed(() =>
  validAccounts.value.map(a => ({ value: a.id, label: `${a.code} · ${a.alias}` }))
)

const regionRadioOptions = computed(() =>
  availableRegions.value.map(r => ({ value: r, label: r }))
)

const regionGroups = computed(() => [{
  label: isEn.value ? 'Subscribed Regions' : '订阅区域',
  options: availableRegions.value.map(r => ({ value: r, label: r }))
}])

const filteredInstances = computed(() =>
  state.instances.filter(i =>
    i.accountId === selectedAccountId.value &&
    (!selectedRegion.value || i.region === selectedRegion.value) &&
    i.state !== 'TERMINATED'
  )
)

const instanceGroups = computed(() => [{
  label: isEn.value ? 'Target Instance' : '目标实例',
  options: filteredInstances.value.map(i => ({
    value: i.id,
    label: `${i.name} (${i.state})`
  }))
}])

watch(
  [() => scopeKey(validAccounts.value, state), initialAccountId, initialRegion, initialInstanceId],
  () => {
    const accounts = getScopedAccounts(validAccounts.value, state)
    const matched = state.instances.find(i => i.id === initialInstanceId.value && i.state !== 'TERMINATED')
    const target = resolveDefaultAccountScope(accounts, state, {
      accountId: matched?.accountId || initialAccountId.value,
      region: matched?.region || initialRegion.value
    })
    selectedAccountId.value = target.accountId
    selectedRegion.value = getDefaultScopedRegion(availableRegions.value, state, target.region)
    selectedInstanceId.value = filteredInstances.value.find(i => i.id === matched?.id)?.id ?? filteredInstances.value[0]?.id ?? ''
  },
  { immediate: true }
)

watch(selectedAccountId, () => {
  selectedRegion.value = getDefaultScopedRegion(availableRegions.value, state, selectedRegion.value)
})

watch(filteredInstances, items => {
  if (!items.some(i => i.id === selectedInstanceId.value)) {
    selectedInstanceId.value = items.find(i => i.id === initialInstanceId.value)?.id ?? items[0]?.id ?? ''
  }
})

const consoleItems = ref<InstanceConsoleConnectionItemDTO[]>([])
const cloudShellUrl = ref('')
const loadingConns = ref(false)
const creatingConn = ref(false)
const connError = ref('')
const customSshPubKey = ref('')
const activeConsoleConnId = ref('')

const hasAccounts = computed(() => validAccounts.value.length > 0)
const consoleLocked = computed(() => !hasAccounts.value || !filteredInstances.value.some(i => i.id === selectedInstanceId.value))

const consoleLockReason = computed(() => {
  if (!hasAccounts.value) {
    return isEn.value
      ? 'Connect at least one OCI account first to manage instance console connections.'
      : '请先接入至少一个 OCI 账号后再创建或管理实例控制台连接。'
  }
  return isEn.value
    ? 'Select an active OCI instance in this region first to create or list console connections.'
    : '当前账号或区域下暂无可用实例，请先选择或创建目标实例后再管理控制台连接。'
})

const selectedConsoleItem = computed(() =>
  consoleItems.value.find(c => c.id === activeConsoleConnId.value) ?? consoleItems.value[0] ?? null
)

const commandPair = computed(() => resolveConsoleCommands(selectedConsoleItem.value))

const effectiveRegionCloudShellUrl = computed(() =>
  cloudShellUrl.value || buildCloudShellUrl(selectedRegion.value)
)

const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'accounts',
    label: isEn.value
      ? `OCI Accounts: ${validAccounts.value.length}`
      : `已接入账号：${validAccounts.value.length}`,
    ok: hasAccounts.value,
    status: hasAccounts.value ? 'ok' : 'warning'
  },
  {
    key: 'regions',
    label: isEn.value
      ? `Cloud Shell Regions: ${cloudShellTargets.value.length}`
      : `Cloud Shell 区域入口：${cloudShellTargets.value.length}`,
    status: cloudShellTargets.value.length > 0 ? 'ok' : 'unknown'
  },
  {
    key: 'connections',
    label: isEn.value
      ? `Console Connections: ${consoleItems.value.length}`
      : `当前实例控制台连接：${consoleItems.value.length}`,
    status: consoleItems.value.length > 0 ? 'ok' : 'unknown'
  }
])

let loadSeq = 0
async function loadConsoleConnections() {
  const seq = ++loadSeq
  if (consoleLocked.value || !selectedRegion.value) {
    loadingConns.value = false
    consoleItems.value = []
    cloudShellUrl.value = ''
    connError.value = ''
    return
  }
  loadingConns.value = true
  connError.value = ''
  try {
    const res = await terminalApi.listConsoleConnections(
      selectedAccountId.value,
      selectedInstanceId.value,
      selectedRegion.value
    )
    if (seq !== loadSeq) return
    consoleItems.value = res.items ?? []
    cloudShellUrl.value = res.cloudShellUrl || buildCloudShellUrl(selectedRegion.value)
    if (!consoleItems.value.some(c => c.id === activeConsoleConnId.value)) {
      activeConsoleConnId.value = consoleItems.value[0]?.id ?? ''
    }
  } catch (err) {
    if (seq === loadSeq) connError.value = errorText(err)
  } finally {
    if (seq === loadSeq) loadingConns.value = false
  }
}

watch([selectedAccountId, selectedRegion, selectedInstanceId], () => {
  consoleItems.value = []
  cloudShellUrl.value = ''
  void loadConsoleConnections()
}, { immediate: true })

async function createConsoleConnection() {
  if (consoleLocked.value || !selectedAccountId.value || !selectedInstanceId.value || !selectedRegion.value) return
  const key = customSshPubKey.value.trim()
  if (key && !key.startsWith('ssh-rsa')) {
    toast({
      tone: 'warning',
      title: isEn.value ? 'OCI Console Connections require an ssh-rsa public key' : 'OCI 控制台连接仅支持 ssh-rsa 格式公钥',
      command: 'ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console'
    })
    return
  }
  creatingConn.value = true
  connError.value = ''
  try {
    const res = await terminalApi.createConsoleConnection(
      selectedAccountId.value,
      selectedInstanceId.value,
      {
        region: selectedRegion.value,
        ...(key ? { sshPublicKey: key } : {})
      }
    )
    if (res.item?.id) activeConsoleConnId.value = res.item.id
    toast({
      tone: 'success',
      title: isEn.value ? 'Console connection created' : 'OCI 控制台连接已创建',
      body: isEn.value
        ? 'Copy the serial SSH or VNC port-forwarding command below to connect locally.'
        : '可复制下方官方串行控制台 SSH 或 VNC 端口转发命令在本机终端直接救砖。'
    })
    await loadConsoleConnections()
  } catch (err) {
    toastError(isEn.value ? 'Failed to create console connection' : '创建控制台连接失败', err)
  } finally {
    creatingConn.value = false
  }
}

function askDeleteConsoleConnection(item: InstanceConsoleConnectionItemDTO) {
  const connectionId = item.id
  const acctId = selectedAccountId.value
  const instId = selectedInstanceId.value
  const region = selectedRegion.value
  if (!acctId || !instId || !region) return
  ask({
    level: 2,
    title: isEn.value ? 'Delete OCI Console Connection?' : '删除 OCI 控制台连接？',
    body: isEn.value
      ? 'Removes this serial/VNC console connection from OCI without affecting the instance or disk data.'
      : '将从 OCI 删除该实例的串行/VNC 控制台连接，不会影响实例运行或磁盘数据。',
    target: connectionId,
    okLabel: isEn.value ? 'Delete Connection' : '删除连接',
    onConfirm: async () => {
      try {
        await terminalApi.deleteConsoleConnection(acctId, instId, connectionId, region)
        toast({ tone: 'success', title: isEn.value ? 'Console connection deleted' : '控制台连接已删除' })
        if (selectedInstanceId.value === instId && selectedAccountId.value === acctId) await loadConsoleConnections()
      } catch (err) {
        toastError(isEn.value ? 'Failed to delete console connection' : '删除控制台连接失败', err)
      }
    }
  })
}

async function copyCommand(text: string, label: string) {
  if (!text) return
  const ok = await copy(text)
  if (ok) {
    toast({ tone: 'success', title: label })
  } else {
    toast({
      tone: 'warning',
      title: isEn.value ? 'Copy failed — please select and copy manually' : '复制失败，请手动选中复制'
    })
  }
}

onBeforeUnmount(() => {
  loadSeq++
})
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div class="min-w-0">
        <h1 class="page-title m-0">{{ isEn ? 'Cloud Shell & Console Rescue' : 'Cloud Shell 与控制台救砖' }}</h1>
        <p class="page-sub">
          {{ isEn
            ? 'Direct links to Oracle Cloud Shell by account region, plus OCI Instance Console Connections for serial SSH & local VNC tunnel rescue.'
            : '按已接入 OCI 账号与订阅区域一键直达官方 Cloud Shell，并管理实例串行控制台与 VNC 端口转发救砖命令。' }}
        </p>
      </div>
    </header>

    <!-- 顶栏状态概览芯片 -->
    <SectionCard
      :title="isEn ? 'Environment & Readiness' : '运行环境与前置就绪状态'"
      :note="isEn ? 'Native Workers mode · Zero heavy browser terminal bundles' : 'Workers 轻量原生架构 · 直连官方 Cloud Shell 与 OCI 控制台 API'"
    >
      <div class="card-pad">
        <DependencyChips :items="depChips" />
      </div>
    </SectionCard>

    <!-- 区块 A：OCI Cloud Shell 区域直达 -->
    <SectionCard
      :title="isEn ? 'OCI Cloud Shell Regional Quick Launch' : 'OCI Cloud Shell 区域直达'"
      :note="isEn
        ? 'Opens Oracle Cloud official browser shell directly in the selected region with zero local setup.'
        : '按当前已配置的 OCI 账号与订阅区域自动生成官方 Cloud Shell 快捷入口，免配置直开浏览器终端。'"
    >
      <div class="p-4 sm:p-5">
        <EmptyState
          v-if="validAccounts.length === 0"
          :title="isEn ? 'No OCI accounts connected yet' : '尚未接入任何 OCI 账号'"
          :sub="isEn
            ? 'Add your first OCI account to generate one-click regional Cloud Shell shortcuts and manage instance rescue consoles.'
            : '接入首个 OCI 账号后，将自动按订阅区域生成官方 Cloud Shell 直达入口并解锁实例控制台救砖。'"
          :action-label="isEn ? 'Add OCI Account' : '添加 OCI 账号'"
          @action="openDrawer({ kind: 'add-account' })"
        />

        <EmptyState
          v-else-if="cloudShellTargets.length === 0"
          :title="isEn ? 'No subscribed regions match current filters' : '当前筛选条件下暂无可用订阅区域'"
          :sub="isEn
            ? 'Adjust the top global account/region filter or run an account connectivity check to refresh subscribed regions.'
            : '请调整顶部全局账号/区域筛选，或在账号详情中重新校验以刷新订阅区域列表。'"
        />

        <div v-else class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div
            v-for="item in cloudShellTargets"
            :key="item.key"
            class="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-background p-3.5 transition-colors hover:border-primary/45"
          >
            <div class="min-w-0 space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <AccountChip :account="accountById(item.accountId)" />
                <span class="mono shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
                  {{ item.region }}
                </span>
              </div>
              <div class="truncate text-xs text-muted-foreground" :title="item.accountAlias">
                {{ item.accountAlias }}
              </div>
            </div>

            <div class="flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
              <span class="mono truncate text-xs text-muted-foreground">cloud.oracle.com</span>
              <a
                :href="item.url"
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn--xs shrink-0"
              >
                <Icon icon="tabler:cloud-computing" width="14" height="14" />
                <span>{{ isEn ? 'Cloud Shell' : '打开 Cloud Shell' }}</span>
                <Icon icon="tabler:arrow-up-right" width="13" height="13" aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>
      </div>
    </SectionCard>

    <!-- 区块 B：实例控制台连接与救砖 SSH / VNC 命令 -->
    <SectionCard
      :title="isEn ? 'Instance Console Connections & Rescue Commands' : '实例控制台连接（Console Connections）与救砖命令'"
      :note="isEn
        ? 'Manage OCI serial/VNC console connections and copy official SSH / VNC port-forwarding commands.'
        : '支持创建/删除实例官方控制台连接，一键复制串行控制台 SSH 与 VNC 本地端口转发救砖命令。'"
    >
      <div class="space-y-4 p-4 sm:p-5">
        <!-- 目标账号 / 区域 / 实例联动选择器 -->
        <div v-if="hasAccounts" class="grid items-start gap-3 md:grid-cols-3">
          <div class="field">
            <label>{{ isEn ? 'OCI Account' : 'OCI 账号' }}</label>
            <SegmentedControl
              v-if="accountRadioOptions.length > 0 && accountRadioOptions.length <= 4"
              wrap
              :model-value="selectedAccountId"
              :options="accountRadioOptions"
              :aria-label="isEn ? 'OCI Account' : 'OCI 账号'"
              @update:model-value="v => selectedAccountId = String(v)"
            />
            <SelectMenu
              v-else
              :model-value="selectedAccountId"
              :groups="accountGroups"
              :placeholder="isEn ? 'No accounts' : '暂无账号'"
              :aria-label="isEn ? 'OCI Account' : 'OCI 账号'"
              @update:model-value="v => selectedAccountId = String(v)"
            />
          </div>
          <div v-if="availableRegions.length" class="field">
            <label>{{ isEn ? 'Region' : '目标区域' }}</label>
            <SegmentedControl
              v-if="regionRadioOptions.length > 0 && regionRadioOptions.length <= 4"
              wrap
              :model-value="selectedRegion"
              :options="regionRadioOptions"
              :aria-label="isEn ? 'Region' : '目标区域'"
              @update:model-value="v => selectedRegion = String(v)"
            />
            <SelectMenu
              v-else
              :model-value="selectedRegion"
              :groups="regionGroups"
              :placeholder="isEn ? 'No regions' : '暂无区域'"
              :aria-label="isEn ? 'Region' : '目标区域'"
              @update:model-value="v => selectedRegion = String(v)"
            />
          </div>
          <div v-if="filteredInstances.length" class="field">
            <label>{{ isEn ? 'Target Instance' : '目标实例' }}</label>
            <SelectMenu
              :model-value="selectedInstanceId"
              :groups="instanceGroups"
              :placeholder="isEn ? 'No instances in region' : '当前区域暂无实例'"
              :aria-label="isEn ? 'Target Instance' : '目标实例'"
              @update:model-value="v => selectedInstanceId = String(v)"
            />
          </div>
        </div>

        <!-- 创建与刷新操作区（无账号或无实例时强制 LockedControlGuard 真锁定，零裸 disabled） -->
        <div class="flex flex-wrap items-start justify-between gap-3 border-t border-border pt-3.5">
          <LockedControlGuard
            :locked="consoleLocked"
            :block="false"
            :reason="consoleLockReason"
            :action-label="!hasAccounts ? (isEn ? 'Add OCI Account' : '前往添加 OCI 账号') : undefined"
            :action="!hasAccounts ? () => openDrawer({ kind: 'add-account' }) : undefined"
          >
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="btn btn--sm"
                :class="hasAccounts ? 'btn--primary' : ''"
                :disabled="creatingConn"
                @click="createConsoleConnection"
              >
                <Icon icon="tabler:plug-connected" width="15" height="15" />
                <span>{{ creatingConn ? (isEn ? 'Creating…' : '创建中…') : (isEn ? 'Create Console Connection' : '新建控制台连接') }}</span>
              </button>

              <button
                type="button"
                class="btn btn--sm"
                :disabled="loadingConns"
                @click="loadConsoleConnections"
              >
                <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loadingConns }" />
                <span>{{ isEn ? 'Refresh List' : '刷新列表' }}</span>
              </button>
            </div>
          </LockedControlGuard>

          <a
            v-if="hasAccounts && selectedRegion"
            :href="effectiveRegionCloudShellUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn--sm"
          >
            <Icon icon="tabler:external-link" width="14" height="14" />
            <span>{{ isEn ? `Cloud Shell (${selectedRegion})` : `打开 ${selectedRegion} Cloud Shell` }}</span>
          </a>
        </div>

        <!-- 可选自定义 RSA 公钥（默认折叠） -->
        <CollapsibleSection
          id="console-custom-rsa-key"
          :title="isEn ? 'Custom RSA Public Key (Optional)' : '自定义 RSA 公钥（可选，默认折叠）'"
          :subtitle="isEn ? 'OCI Console Connections require ssh-rsa format; leave blank to use backend default key handling' : 'OCI 官方控制台连接仅支持 ssh-rsa 格式公钥，留空时由后端按默认策略处理'"
          icon="tabler:key"
          :default-open="false"
        >
          <div class="field">
            <label for="console-rsa-pub">{{ isEn ? 'RSA Public Key (ssh-rsa ...)' : 'RSA 公钥内容（ssh-rsa ...）' }}</label>
            <textarea
              id="console-rsa-pub"
              v-model="customSshPubKey"
              class="textarea mono min-h-[76px]"
              spellcheck="false"
              placeholder="ssh-rsa AAAAB3NzaC1yc2E..."
            />
            <p class="field-help">
              {{ isEn
                ? 'Generate via: ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console'
                : '可使用 ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console 生成配套 RSA 密钥对。' }}
            </p>
          </div>
        </CollapsibleSection>

        <div
          v-if="connError"
          role="alert"
          class="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          {{ connError }}
        </div>

        <!-- 控制台连接清单 -->
        <div v-if="!consoleLocked" class="space-y-3 border-t border-border pt-4">
          <div class="flex items-center justify-between gap-2">
            <h3 class="m-0 text-sm font-semibold text-foreground">
              {{ isEn ? 'Active Instance Console Connections' : '当前实例控制台连接列表' }}
            </h3>
            <span class="mono text-xs text-muted-foreground tabular-nums">
              {{ consoleItems.length }} {{ isEn ? 'item(s)' : '条连接' }}
            </span>
          </div>

          <EmptyState
            v-if="!loadingConns && consoleItems.length === 0"
            :title="isEn ? 'No console connections yet' : '该实例暂无控制台连接'"
            :sub="isEn
              ? 'Click Create Console Connection above to generate official serial SSH and VNC tunnel commands.'
              : '点击上方「新建控制台连接」即可生成官方串行控制台 SSH 与 VNC 隧道救砖命令。'"
          />

          <div v-else class="divide-y divide-border rounded-xl border border-border bg-background">
            <div
              v-for="item in consoleItems"
              :key="item.id"
              class="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-3 transition-colors"
              :class="activeConsoleConnId === item.id ? 'bg-accent/35' : ''"
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-1 border-0 bg-transparent p-0 text-left"
                @click="activeConsoleConnId = item.id"
              >
                <div class="flex w-full flex-wrap items-center gap-2">
                  <span class="mono min-w-0 break-all text-xs font-semibold text-foreground">{{ item.id }}</span>
                  <span class="shrink-0 rounded bg-success/12 px-1.5 py-0.5 font-mono text-xs font-medium text-success">
                    {{ item.lifecycleState || 'ACTIVE' }}
                  </span>
                </div>
                <span v-if="item.fingerprint" class="mono break-all text-xs text-muted-foreground">
                  FP: {{ item.fingerprint }}
                </span>
              </button>

              <div class="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  class="btn btn--xs btn--danger"
                  @click="askDeleteConsoleConnection(item)"
                >
                  {{ isEn ? 'Delete' : '删除' }}
                </button>
              </div>
            </div>
          </div>

          <!-- 串行控制台 SSH 命令 & VNC 端口转发命令 -->
          <div v-if="commandPair.serialCommand || commandPair.vncCommand" class="space-y-3 pt-1">
            <div v-if="commandPair.serialCommand" class="space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-semibold text-foreground">
                  {{ isEn ? 'Serial Console SSH Command' : '官方串行控制台 SSH 命令' }}
                </span>
                <button
                  type="button"
                  class="btn btn--xs"
                  @click="copyCommand(commandPair.serialCommand, isEn ? 'Serial SSH command copied' : '串行控制台 SSH 命令已复制')"
                >
                  <Icon icon="tabler:copy" width="13" height="13" />
                  <span>{{ isEn ? 'Copy SSH Cmd' : '复制串行 SSH 命令' }}</span>
                </button>
              </div>
              <CodeBlock copyable :code="commandPair.serialCommand" />
            </div>

            <div v-if="commandPair.vncCommand" class="space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-semibold text-foreground">
                  {{ isEn ? 'VNC Local Port-Forwarding Command' : 'VNC 本地端口转发命令（5900）' }}
                </span>
                <button
                  type="button"
                  class="btn btn--xs"
                  @click="copyCommand(commandPair.vncCommand, isEn ? 'VNC tunnel command copied' : 'VNC 端口转发命令已复制')"
                >
                  <Icon icon="tabler:copy" width="13" height="13" />
                  <span>{{ isEn ? 'Copy VNC Cmd' : '复制 VNC 转发命令' }}</span>
                </button>
              </div>
              <CodeBlock copyable :code="commandPair.vncCommand" />
            </div>
          </div>
        </div>
      </div>
    </SectionCard>

    <!-- 低频救砖指引默认折叠 -->
    <CollapsibleSection
      id="console-rescue-guide"
      :title="isEn ? 'Serial Console & VNC Local Rescue Playbook' : '串行控制台与 VNC 本地隧道救砖指引（默认折叠）'"
      :subtitle="isEn ? 'Step-by-step instructions for GRUB recovery, SSH key flags, and VNC viewer connection' : '含 -i 私钥参数说明、本地 VNC 客户端连接 localhost:5900 及失联救砖步骤'"
      icon="tabler:lifebuoy"
      :default-open="false"
    >
      <ol class="m-0 list-decimal space-y-2 pl-5 text-xs leading-5 text-muted-foreground">
        <li>
          {{ isEn
            ? 'Prepare an RSA key pair locally if you have not already: ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console, then paste oci_console.pub in "Custom RSA Public Key" above before creating a connection.'
            : '若尚未准备专用 RSA 密钥，可在本地运行 ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console，将公钥粘贴到上方「自定义 RSA 公钥」后创建控制台连接。' }}
        </li>
        <li>
          {{ isEn
            ? 'Oracle console commands use a ProxyCommand jump host; append -i ~/.ssh/oci_console to both the outer ssh and inner ProxyCommand when using a non-default key path.'
            : 'Oracle 生成的命令含两层 SSH（外层与 ProxyCommand），使用非默认路径私钥时须同时在两处补充 -i ~/.ssh/oci_console 参数。' }}
        </li>
        <li>
          {{ isEn
            ? 'For VNC graphical / GRUB boot rescue, run the VNC forwarding command locally, then open vnc://localhost:5900 with macOS Screen Sharing, TigerVNC, or RealVNC.'
            : '需要图形化或 GRUB 引导救砖时，先在本地终端执行 VNC 端口转发命令保持隧道畅通，再用 macOS 屏幕共享 / TigerVNC / RealVNC 连接 localhost:5900。' }}
        </li>
        <li>
          {{ isEn
            ? 'Alternatively, open the regional Oracle Cloud Shell card above to run OCI CLI or SSH directly from Oracle’s managed browser terminal.'
            : '若本机网络不便直连 OCI 控制台网关，可直接点击上方对应区域的 Cloud Shell 卡片，在 Oracle 官方浏览器终端中执行救砖命令。' }}
        </li>
      </ol>
    </CollapsibleSection>
  </div>
</template>
