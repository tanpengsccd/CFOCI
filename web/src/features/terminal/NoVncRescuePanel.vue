<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type RFB from '@novnc/novnc'
import { errorText, terminal as terminalApi } from '@/api'
import type { InstanceConsoleConnectionItemDTO } from '@/api/types'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { copy } from '@/lib/format'
import { buildCloudShellUrl, buildWsUrl } from '@/lib/wave3'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import CodeBlock from '@/components/CodeBlock.vue'
import EmptyState from '@/components/EmptyState.vue'

const props = defineProps<{
  websshEnabled: boolean
  lockReason: string
  initialAccountId?: string
  initialRegion?: string
  initialInstanceId?: string
}>()

const emit = defineEmits<{
  requestUnlock: []
  sessionChanged: []
}>()

const { state, ask, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

/* ---------- 账号 / 区域 / 实例联动 ---------- */

const selectedAccountId = ref('')
const selectedRegion = ref('')
const selectedInstanceId = ref('')

const accountGroups = computed(() => [{
  label: isEn.value ? 'OCI Accounts' : 'OCI 账号',
  options: state.accounts.map(a => ({ value: a.id, label: `${a.code} · ${a.alias}` }))
}])

const availableRegions = computed(() => {
  const acct = state.accounts.find(a => a.id === selectedAccountId.value)
  const fromInst = state.instances
    .filter(i => i.accountId === selectedAccountId.value)
    .map(i => i.region)
  const set = new Set<string>([...(acct?.regions ?? []), ...fromInst])
  return [...set].filter(Boolean)
})

const regionGroups = computed(() => [{
  label: isEn.value ? 'Subscribed Regions' : '可用区域',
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
  () => [state.accounts, state.instances, props.initialAccountId, props.initialRegion, props.initialInstanceId] as const,
  ([accounts, instances, initAcct, initReg, initInst]) => {
    if (initInst) {
      const matched = instances.find(i => i.id === initInst)
      if (matched) {
        selectedAccountId.value = matched.accountId
        selectedRegion.value = matched.region
        selectedInstanceId.value = matched.id
        return
      }
    }
    if (initAcct && accounts.some(a => a.id === initAcct)) {
      selectedAccountId.value = initAcct
    } else if (!selectedAccountId.value && accounts[0]) {
      selectedAccountId.value = accounts[0].id
    }
    if (initReg) {
      selectedRegion.value = initReg
    } else if (!selectedRegion.value && availableRegions.value[0]) {
      selectedRegion.value = availableRegions.value[0]
    }
    if (!selectedInstanceId.value && filteredInstances.value[0]) {
      selectedInstanceId.value = filteredInstances.value[0].id
    }
  },
  { immediate: true }
)

watch(selectedAccountId, () => {
  if (!availableRegions.value.includes(selectedRegion.value)) {
    selectedRegion.value = availableRegions.value[0] ?? ''
  }
})

watch([selectedAccountId, selectedRegion], () => {
  if (!filteredInstances.value.some(i => i.id === selectedInstanceId.value)) {
    selectedInstanceId.value = filteredInstances.value[0]?.id ?? ''
  }
})

/* ---------- Console Connections 管理 ---------- */

const consoleItems = ref<InstanceConsoleConnectionItemDTO[]>([])
const cloudShellUrl = ref('')
const loadingConns = ref(false)
const creatingConn = ref(false)
const connError = ref('')
const customSshPubKey = ref('')
const latestVncSessionId = ref('')
const customPrivateKey = ref('')
const customVncConnString = ref('')
const activeConsoleConnId = ref('')

const effectiveCloudShellUrl = computed(() =>
  cloudShellUrl.value || buildCloudShellUrl(selectedRegion.value)
)

const selectedConsoleItem = computed(() =>
  consoleItems.value.find(c => c.id === activeConsoleConnId.value) ?? consoleItems.value[0] ?? null
)

const rescueCommandText = computed(() => {
  const item = selectedConsoleItem.value
  if (!item) return ''
  return item.serialConsoleCommand || item.connectionString || item.vncConsoleCommand || item.vncConnectionString || ''
})

let loadSeq = 0
async function loadConsoleConnections() {
  if (!selectedAccountId.value || !selectedInstanceId.value || !selectedRegion.value) {
    consoleItems.value = []
    cloudShellUrl.value = ''
    return
  }
  const seq = ++loadSeq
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
  latestVncSessionId.value = ''
  void loadConsoleConnections()
}, { immediate: true })

async function createConsoleConnection() {
  if (!selectedAccountId.value || !selectedInstanceId.value || !selectedRegion.value) return
  creatingConn.value = true
  connError.value = ''
  try {
    const res = await terminalApi.createConsoleConnection(
      selectedAccountId.value,
      selectedInstanceId.value,
      {
        region: selectedRegion.value,
        ...(customSshPubKey.value.trim() ? { sshPublicKey: customSshPubKey.value.trim() } : {})
      }
    )
    if (res.vncSessionId) latestVncSessionId.value = res.vncSessionId
    if (res.item?.id) activeConsoleConnId.value = res.item.id
    toast({
      tone: 'success',
      title: isEn.value ? 'Console connection created' : 'OCI 救砖控制台连接已创建',
      body: res.vncSessionId
        ? (isEn.value ? 'Ephemeral VNC key ready — click Launch noVNC below.' : '已自动生成临时救砖会话密钥，可直接一键启动 noVNC。')
        : undefined
    })
    void loadConsoleConnections()
  } catch (err) {
    toastError(isEn.value ? 'Failed to create console connection' : '创建控制台连接失败', err)
  } finally {
    creatingConn.value = false
  }
}

function askDeleteConsoleConnection(item: InstanceConsoleConnectionItemDTO) {
  const acctId = selectedAccountId.value
  const instId = selectedInstanceId.value
  const region = selectedRegion.value
  if (!acctId || !instId || !region) return
  ask({
    level: 2,
    title: isEn.value ? 'Delete OCI Console Connection?' : '删除 OCI 控制台连接？',
    body: isEn.value
      ? 'This removes the serial/VNC console connection from OCI without affecting the instance data.'
      : '将删除该实例在 OCI 上的串行/VNC 控制台连接，不会影响实例运行或磁盘数据。',
    target: item.id,
    okLabel: isEn.value ? 'Delete Connection' : '删除连接',
    onConfirm: async () => {
      try {
        await terminalApi.deleteConsoleConnection(acctId, instId, item.id, region)
        toast({ tone: 'success', title: isEn.value ? 'Console connection deleted' : '控制台连接已删除' })
        void loadConsoleConnections()
      } catch (err) {
        toastError(isEn.value ? 'Delete failed' : '删除失败', err)
      }
    }
  })
}

async function copyRescueCommand() {
  if (!rescueCommandText.value) return
  await copy(rescueCommandText.value)
  toast({ tone: 'success', title: isEn.value ? 'Rescue SSH command copied' : 'SSH 救砖命令已复制' })
}

/* ---------- noVNC Canvas 生命周期 ---------- */

const vncStageRef = ref<HTMLDivElement | null>(null)
const vncWrapRef = ref<HTMLDivElement | null>(null)
const vncState = ref<'idle' | 'connecting' | 'connected' | 'disconnected' | 'error'>('idle')
const vncError = ref('')
const scaleViewport = ref(true)
const isFullscreen = ref(false)
let rfb: RFB | null = null

function teardownRfb() {
  if (rfb) {
    try {
      rfb.disconnect()
    } catch {
      // ignore
    }
    rfb = null
  }
  if (vncStageRef.value) {
    vncStageRef.value.innerHTML = ''
  }
}

async function startNoVnc(targetItem?: InstanceConsoleConnectionItemDTO) {
  if (!props.websshEnabled) {
    toast({ tone: 'warning', title: props.lockReason })
    return
  }
  if (!selectedAccountId.value || !selectedInstanceId.value || !selectedRegion.value) return

  teardownRfb()
  vncError.value = ''
  vncState.value = 'connecting'

  const conn = targetItem ?? selectedConsoleItem.value
  try {
    const ticketRes = await terminalApi.startVnc({
      accountId: selectedAccountId.value,
      region: selectedRegion.value,
      instanceId: selectedInstanceId.value,
      ...(conn?.id ? { connectionId: conn.id } : {}),
      ...(customVncConnString.value.trim()
        ? { vncConnectionString: customVncConnString.value.trim() }
        : conn?.vncConnectionString
          ? { vncConnectionString: conn.vncConnectionString }
          : {}),
      ...(latestVncSessionId.value ? { vncSessionId: latestVncSessionId.value } : {}),
      ...(customPrivateKey.value.trim() ? { privateKey: customPrivateKey.value.trim() } : {})
    })

    if (!vncStageRef.value) return
    const wsUrl = buildWsUrl('/api/vnc/ws', { ticket: ticketRes.ticket })
    const mod = await import('@novnc/novnc')
    const RFBCtor = mod.default
    const client = new RFBCtor(vncStageRef.value, wsUrl)
    client.scaleViewport = scaleViewport.value
    client.resizeSession = false
    client.focusOnClick = true
    client.background = '#090d14'

    client.addEventListener('connect', () => {
      vncState.value = 'connected'
      client.focus()
      emit('sessionChanged')
    })

    client.addEventListener('disconnect', (ev: CustomEvent) => {
      const clean = Boolean((ev.detail as { clean?: boolean } | undefined)?.clean)
      vncState.value = clean ? 'disconnected' : 'error'
      if (!clean && !vncError.value) {
        vncError.value = isEn.value
          ? 'noVNC connection dropped unexpectedly. Check console connection or SSH key.'
          : 'noVNC 会话异常断开，请检查控制台连接状态或私钥是否匹配。'
      }
      if (rfb === client) rfb = null
      emit('sessionChanged')
    })

    client.addEventListener('securityfailure', (ev: CustomEvent) => {
      const reason = String((ev.detail as { reason?: string } | undefined)?.reason ?? '')
      vncError.value = reason || (isEn.value ? 'VNC security handshake failed' : 'VNC 安全握手失败')
      vncState.value = 'error'
    })

    rfb = client
  } catch (err) {
    vncError.value = errorText(err)
    vncState.value = 'error'
    toastError(isEn.value ? 'Failed to start noVNC rescue' : '启动 noVNC 救砖失败', err)
  }
}

function sendCtrlAltDel() {
  rfb?.sendCtrlAltDel()
}

function toggleScale() {
  scaleViewport.value = !scaleViewport.value
  if (rfb) rfb.scaleViewport = scaleViewport.value
}

async function toggleFullscreen() {
  const el = vncWrapRef.value
  if (!el || typeof document === 'undefined') return
  try {
    if (!document.fullscreenElement) {
      await el.requestFullscreen()
      isFullscreen.value = true
    } else {
      await document.exitFullscreen()
      isFullscreen.value = false
    }
  } catch {
    // ignore browser fullscreen denial
  }
}

function disconnectNoVnc() {
  teardownRfb()
  vncState.value = 'disconnected'
  emit('sessionChanged')
}

onBeforeUnmount(() => {
  loadSeq++
  teardownRfb()
})
</script>

<template>
  <div class="space-y-4">
    <!-- 实例选择与 Cloud Shell 深链 -->
    <section class="card card-pad space-y-4">
      <div class="grid gap-3 md:grid-cols-3">
        <div class="field">
          <label>{{ isEn ? 'OCI Account' : 'OCI 账号' }}</label>
          <SelectMenu
            :model-value="selectedAccountId"
            :groups="accountGroups"
            @update:model-value="v => selectedAccountId = String(v)"
          />
        </div>
        <div class="field">
          <label>{{ isEn ? 'Region' : '区域' }}</label>
          <SelectMenu
            :model-value="selectedRegion"
            :groups="regionGroups"
            @update:model-value="v => selectedRegion = String(v)"
          />
        </div>
        <div class="field">
          <label>{{ isEn ? 'Instance' : '目标实例' }}</label>
          <SelectMenu
            :model-value="selectedInstanceId"
            :groups="instanceGroups"
            @update:model-value="v => selectedInstanceId = String(v)"
          />
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <LockedControlGuard
          :locked="!selectedInstanceId"
          :block="false"
          :visible-reason="false"
          :reason="isEn ? 'Select an OCI account, region, and target instance above first.' : '请先在上方选择 OCI 账号、区域与目标实例后再操作控制台连接。'"
        >
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="btn btn--sm"
              :disabled="creatingConn"
              @click="createConsoleConnection"
            >
              <Icon icon="tabler:plug-connected" width="15" height="15" />
              <span>{{ creatingConn ? (isEn ? 'Creating…' : '创建中…') : (isEn ? 'Create Console Connection' : '新建 OCI 控制台连接') }}</span>
            </button>

            <button
              type="button"
              class="btn btn--sm"
              :disabled="loadingConns"
              @click="loadConsoleConnections"
            >
              <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loadingConns }" />
              <span>{{ isEn ? 'Refresh' : '刷新列表' }}</span>
            </button>
          </div>
        </LockedControlGuard>

        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="rescueCommandText"
            type="button"
            class="btn btn--sm"
            @click="copyRescueCommand"
          >
            <Icon icon="tabler:copy" width="14" height="14" />
            <span>{{ isEn ? 'Copy SSH Rescue Cmd' : '复制 SSH 救砖命令' }}</span>
          </button>

          <a
            :href="effectiveCloudShellUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn--sm"
          >
            <Icon icon="tabler:cloud-computing" width="14" height="14" />
            <span>{{ isEn ? 'Open Oracle Cloud Shell ↗' : '打开 Oracle Cloud Shell ↗' }}</span>
          </a>
        </div>
      </div>
    </section>

    <div
      v-if="connError"
      role="alert"
      class="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
    >
      {{ connError }}
    </div>

    <!-- 控制台连接清单 + 预生成 SSH 救砖命令 -->
    <section class="card card-pad space-y-3">
      <div class="flex items-center justify-between gap-2">
        <h3 class="m-0 text-sm font-semibold">
          {{ isEn ? 'OCI Instance Console Connections' : '实例串行/VNC 控制台连接列表' }}
        </h3>
        <span class="mono text-xs text-muted-foreground tabular-nums">
          {{ consoleItems.length }} {{ isEn ? 'active' : '条连接' }}
        </span>
      </div>

      <EmptyState
        v-if="!loadingConns && consoleItems.length === 0"
        :title="isEn ? 'No console connections found' : '当前实例暂无 OCI 控制台连接'"
        :sub="isEn
          ? 'Create a console connection above to obtain an SSH rescue command and one-click noVNC tunnel.'
          : '点击上方「新建 OCI 控制台连接」即可生成免密钥托管 noVNC 会话或 SSH 串行救砖命令。'"
      />

      <div v-else class="space-y-2">
        <div
          v-for="item in consoleItems"
          :key="item.id"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
          :class="activeConsoleConnId === item.id ? 'border-primary/50 bg-accent/40' : 'border-border bg-background'"
        >
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="mono truncate text-xs font-semibold text-foreground">{{ item.id }}</span>
              <span class="rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono text-xs text-emerald-700 dark:text-emerald-300">
                {{ item.lifecycleState || 'ACTIVE' }}
              </span>
            </div>
            <div v-if="item.fingerprint" class="mono truncate text-xs text-muted-foreground">
              FP: {{ item.fingerprint }}
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <LockedControlGuard
              :locked="!websshEnabled"
              :block="false"
              :visible-reason="false"
              :reason="lockReason"
              :action-label="isEn ? 'Enable Master Switch' : '开启总闸'"
              :action="() => emit('requestUnlock')"
            >
              <button
                type="button"
                class="btn btn--xs"
                :disabled="vncState === 'connecting'"
                @click="activeConsoleConnId = item.id; startNoVnc(item)"
              >
                <Icon icon="tabler:device-desktop" width="13" height="13" />
                <span>{{ isEn ? 'Launch noVNC' : '拉起 noVNC' }}</span>
              </button>
            </LockedControlGuard>
            <button type="button" class="btn btn--xs btn--danger" @click="askDeleteConsoleConnection(item)">
              {{ isEn ? 'Delete' : '删除' }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="rescueCommandText" class="pt-1">
        <div class="mb-1.5 text-xs font-medium text-muted-foreground">
          {{ isEn ? 'Pre-generated SSH Rescue Command' : '预生成 SSH 串行/隧道救砖命令' }}
        </div>
        <CodeBlock copyable :code="rescueCommandText" />
      </div>
    </section>

    <!-- 低频高级参数默认折叠：自定义 RSA 公钥/私钥或 VNC 连接串 -->
    <CollapsibleSection
      id="novnc-advanced-options"
      :title="isEn ? 'Custom RSA Key & VNC Connection String (Optional)' : '自定义 RSA 密钥与 VNC 连接串（低频可选）'"
      :subtitle="isEn ? 'Leave empty to use backend-managed ephemeral rescue key automatically' : '留空将由服务端自动生成并托管临时救砖密钥'"
      icon="tabler:key"
      :default-open="false"
    >
      <div class="grid gap-3 md:grid-cols-2">
        <div class="field">
          <div class="flex items-center gap-1.5">
            <label for="vnc-pub-key">{{ isEn ? 'Custom RSA Public Key (for Create)' : '自定义 RSA 公钥（新建连接时使用）' }}</label>
            <FieldHelpTip :text="isEn ? 'OCI Console Connections require RSA public keys (ssh-rsa ...).' : 'OCI 串行控制台仅支持 ssh-rsa 格式公钥；留空自动生成。'" />
          </div>
          <textarea
            id="vnc-pub-key"
            v-model="customSshPubKey"
            class="textarea mono min-h-[84px]"
            spellcheck="false"
            placeholder="ssh-rsa AAAAB3NzaC1yc2E..."
          />
        </div>
        <div class="field">
          <label for="vnc-priv-key">{{ isEn ? 'Matching Private Key (for existing connections)' : '对应私钥（连接历史既有连接时可选填）' }}</label>
          <textarea
            id="vnc-priv-key"
            v-model="customPrivateKey"
            class="textarea mono min-h-[84px]"
            spellcheck="false"
            placeholder="-----BEGIN RSA PRIVATE KEY-----"
          />
        </div>
      </div>
      <div class="field">
        <label for="vnc-conn-str">{{ isEn ? 'VNC Connection String Override (Optional)' : 'VNC 连接串覆写（可选）' }}</label>
        <input id="vnc-conn-str" v-model="customVncConnString" type="text" class="input mono" placeholder="ssh -o ProxyCommand=... -L 5900:localhost:5900 ...">
      </div>
    </CollapsibleSection>

    <!-- noVNC 交互画布 -->
    <section ref="vncWrapRef" class="card flex flex-col overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div class="flex items-center gap-2">
          <Icon icon="tabler:device-desktop-analytics" width="16" height="16" class="text-primary" />
          <span class="text-sm font-semibold">{{ isEn ? 'noVNC Rescue Console' : 'noVNC 浏览器直连救砖画布' }}</span>
          <span
            class="rounded-full px-2 py-0.5 text-xs font-medium"
            :class="vncState === 'connected'
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : vncState === 'connecting'
                ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                : vncState === 'error'
                  ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                  : 'bg-muted text-muted-foreground'"
          >
            {{
              vncState === 'connected'
                ? (isEn ? 'Connected' : '已连接')
                : vncState === 'connecting'
                  ? (isEn ? 'Connecting' : '隧道握手中')
                  : vncState === 'error'
                    ? (isEn ? 'Error' : '连接异常')
                    : (isEn ? 'Idle' : '待启动')
            }}
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <LockedControlGuard
            :locked="!websshEnabled || !selectedInstanceId"
            :block="false"
            :visible-reason="false"
            :reason="!websshEnabled
              ? lockReason
              : (isEn ? 'Select a target OCI instance above before launching noVNC.' : '请先在上方选择目标 OCI 实例后再启动 noVNC 救砖画布。')"
            :action-label="!websshEnabled ? (isEn ? 'Enable Master Switch' : '开启总闸') : undefined"
            :action="!websshEnabled ? () => emit('requestUnlock') : undefined"
          >
            <button
              type="button"
              class="btn btn--sm"
              :class="websshEnabled ? 'btn--primary' : ''"
              :disabled="vncState === 'connecting'"
              @click="startNoVnc()"
            >
              <Icon icon="tabler:player-play" width="14" height="14" />
              <span>{{ isEn ? 'Start noVNC' : '一键启动 noVNC' }}</span>
            </button>
          </LockedControlGuard>

          <LockedControlGuard
            :locked="vncState !== 'connected'"
            :block="false"
            :visible-reason="false"
            :reason="isEn ? 'Connect to a noVNC session first to send Ctrl+Alt+Del or toggle viewport scaling.' : '请先启动并连接 noVNC 会话后再使用 Ctrl+Alt+Del 与缩放控制。'"
          >
            <div class="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                class="btn btn--sm"
                @click="sendCtrlAltDel"
              >
                Ctrl+Alt+Del
              </button>

              <button
                type="button"
                class="btn btn--sm"
                @click="toggleScale"
              >
                {{ scaleViewport ? (isEn ? '1:1 Native' : '原始比例') : (isEn ? 'Fit Screen' : '自适应缩放') }}
              </button>
            </div>
          </LockedControlGuard>

          <button type="button" class="btn btn--sm" @click="toggleFullscreen">
            <Icon :icon="isFullscreen ? 'tabler:minimize' : 'tabler:maximize'" width="14" height="14" />
            <span>{{ isFullscreen ? (isEn ? 'Exit' : '退出全屏') : (isEn ? 'Fullscreen' : '全屏') }}</span>
          </button>

          <button
            v-if="vncState === 'connected' || vncState === 'connecting'"
            type="button"
            class="btn btn--sm btn--danger"
            @click="disconnectNoVnc"
          >
            {{ isEn ? 'Disconnect' : '断开' }}
          </button>
        </div>
      </div>

      <div
        v-if="!websshEnabled"
        class="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-900 dark:text-amber-200"
      >
        {{ lockReason }}
      </div>

      <div
        v-if="vncError"
        role="alert"
        class="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
      >
        {{ vncError }}
      </div>

      <div class="relative min-h-[420px] flex-1 bg-[#090d14]">
        <div ref="vncStageRef" class="h-full min-h-[420px] w-full" />
        <div
          v-if="vncState === 'idle' || vncState === 'disconnected'"
          class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center text-slate-300"
        >
          <Icon icon="tabler:device-desktop-bolt" width="28" height="28" class="opacity-65" />
          <p class="m-0 text-xs leading-5 text-slate-400">
            {{ isEn
              ? 'Select an instance and click "Start noVNC" to open a browser VNC rescue session via SSH direct-tcpip tunnel.'
              : '选择目标实例并点击「一键启动 noVNC」，通过 Go 原生 SSH direct-tcpip 隧道直连实例图形/引导控制台。' }}
          </p>
        </div>
      </div>
    </section>
  </div>
</template>
