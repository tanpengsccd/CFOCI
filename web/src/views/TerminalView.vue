<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { errorText, terminal as terminalApi } from '@/api'
import type { SshConnectionDTO, TerminalStatusDTO } from '@/api/types'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { evaluateTerminalGate } from '@/lib/wave3'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'

const WebSshPanel = defineAsyncComponent(() => import('@/features/terminal/WebSshPanel.vue'))
const SftpManagerPanel = defineAsyncComponent(() => import('@/features/terminal/SftpManagerPanel.vue'))
const NoVncRescuePanel = defineAsyncComponent(() => import('@/features/terminal/NoVncRescuePanel.vue'))

type TerminalTab = 'ssh' | 'sftp' | 'vnc'

const route = useRoute()
const router = useRouter()
const { toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

function parseTab(raw: unknown): TerminalTab {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'sftp' || s === 'vnc') return s
  return 'ssh'
}

const activeTab = ref<TerminalTab>(parseTab(route.query.tab))
const status = ref<TerminalStatusDTO | null>(null)
const statusLoading = ref(false)
const togglingMaster = ref(false)
const statusError = ref('')

const connections = ref<SshConnectionDTO[]>([])
const loadingConnections = ref(false)
const sftpTargetConnId = ref(typeof route.query.connectionId === 'string' ? route.query.connectionId : '')

const initialAccountId = computed(() => typeof route.query.accountId === 'string' ? route.query.accountId : '')
const initialRegion = computed(() => typeof route.query.region === 'string' ? route.query.region : '')
const initialInstanceId = computed(() => typeof route.query.instanceId === 'string' ? route.query.instanceId : '')
const initialConnectionId = computed(() => sftpTargetConnId.value || (typeof route.query.connectionId === 'string' ? route.query.connectionId : ''))

const gate = computed(() => evaluateTerminalGate(status.value, locale.value))

const tabOptions = computed(() => [
  { value: 'ssh', label: isEn.value ? 'WebSSH Terminal' : 'WebSSH 终端' },
  { value: 'sftp', label: isEn.value ? 'SFTP Files' : 'SFTP 文件管理' },
  { value: 'vnc', label: isEn.value ? 'noVNC & Cloud Shell' : 'noVNC 救砖与 Cloud Shell' }
])

const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'master-switch',
    label: gate.value.enabled
      ? (isEn.value ? 'Terminal Master Switch: ON' : '远程终端总闸：已开启')
      : (isEn.value ? 'Terminal Master Switch: OFF' : '远程终端总闸：已关闭'),
    ok: gate.value.enabled,
    status: gate.value.enabled ? 'ok' : 'warning'
  },
  {
    key: 'ssh-sessions',
    label: isEn.value
      ? `Active SSH: ${gate.value.activeSsh}`
      : `活跃 SSH 会话：${gate.value.activeSsh}`,
    status: gate.value.activeSsh > 0 ? 'ok' : 'unknown'
  },
  {
    key: 'vnc-sessions',
    label: isEn.value
      ? `Active noVNC: ${gate.value.activeVnc}`
      : `活跃 noVNC 会话：${gate.value.activeVnc}`,
    status: gate.value.activeVnc > 0 ? 'ok' : 'unknown'
  }
])

async function loadStatus() {
  statusLoading.value = true
  statusError.value = ''
  try {
    status.value = await terminalApi.status()
  } catch (err) {
    statusError.value = errorText(err)
  } finally {
    statusLoading.value = false
  }
}

async function loadConnections() {
  loadingConnections.value = true
  try {
    const res = await terminalApi.listConnections()
    connections.value = res.items ?? []
  } catch (err) {
    toastError(isEn.value ? 'Failed to load SSH profiles' : '加载 SSH 连接档案失败', err)
  } finally {
    loadingConnections.value = false
  }
}

async function toggleTerminalMaster(targetEnabled?: boolean) {
  const nextVal = targetEnabled !== undefined ? targetEnabled : !gate.value.enabled
  const verified = await requestSecondaryPassword({
    title: nextVal
      ? (isEn.value ? 'Enable Terminal Master Switch (Tier 2)' : '开启远程终端总闸（Tier 2 验密）')
      : (isEn.value ? 'Disable Terminal Master Switch (Tier 2)' : '关闭远程终端总闸（Tier 2 验密）'),
    description: nextVal
      ? (isEn.value
        ? 'Enabling WebSSH, SFTP & noVNC channels requires Tier 2 administrator password verification.'
        : '开启 WebSSH 终端、SFTP 文件管理与 noVNC 救砖总闸属于 Tier 2 特权操作，请先验证管理员登录密码。')
      : (isEn.value
        ? 'Disabling the terminal master switch blocks all new WebSSH, SFTP & noVNC connections.'
        : '关闭远程终端总闸将立即禁止发起新的 WebSSH、SFTP 与 noVNC 会话。'),
    force: true
  })
  if (!verified.verified || !verified.password) return

  togglingMaster.value = true
  try {
    const res = await terminalApi.updateConfig({
      websshEnabled: nextVal,
      admin_password: verified.password
    })
    status.value = {
      websshEnabled: res.websshEnabled ?? nextVal,
      activeSshSessions: res.activeSshSessions ?? status.value?.activeSshSessions ?? 0,
      activeVncSessions: res.activeVncSessions ?? status.value?.activeVncSessions ?? 0
    }
    toast({
      tone: nextVal ? 'success' : 'warning',
      title: nextVal
        ? (isEn.value ? 'Terminal master switch enabled' : '远程终端总闸已开启')
        : (isEn.value ? 'Terminal master switch disabled' : '远程终端总闸已关闭')
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to update terminal config' : '更新终端总闸状态失败', err)
  } finally {
    togglingMaster.value = false
  }
}

function onTabChange(val: string | number | boolean) {
  const next = parseTab(val)
  activeTab.value = next
  const nextQuery = { ...route.query, tab: next }
  void router.replace({ path: route.path, query: nextQuery })
}

function openSftpForConnection(connId: string) {
  sftpTargetConnId.value = connId
  activeTab.value = 'sftp'
  void router.replace({ path: route.path, query: { ...route.query, tab: 'sftp', connectionId: connId } })
}

watch(() => route.query.tab, (val) => {
  if (val !== undefined) activeTab.value = parseTab(val)
})

onMounted(() => {
  void loadStatus()
  void loadConnections()
})
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div class="min-w-0">
        <h1 class="page-title m-0">{{ isEn ? 'WebSSH, SFTP & noVNC Rescue' : 'WebSSH 终端与 noVNC 救砖' }}</h1>
        <p class="page-sub">
          {{ isEn
            ? 'Browser-native xterm.js SSH terminal, SFTP file manager, OCI Console Connection noVNC tunnel, and Cloud Shell deep links.'
            : '浏览器直连 xterm.js SSH 终端、在线 SFTP 文件管理、OCI 控制台 noVNC 救砖画布与 Cloud Shell 区域直达。' }}
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn"
          :class="gate.enabled ? '' : 'btn--primary'"
          :disabled="togglingMaster || statusLoading"
          @click="toggleTerminalMaster()"
        >
          <Icon :icon="gate.enabled ? 'tabler:shield-off' : 'tabler:shield-lock'" width="16" height="16" />
          <span>
            {{ togglingMaster
              ? (isEn ? 'Updating…' : '更新中…')
              : gate.enabled
                ? (isEn ? 'Disable Master Switch' : '关闭终端总闸')
                : (isEn ? 'Enable Master Switch (Tier 2)' : 'Tier 2 验密开启总闸') }}
          </span>
        </button>
      </div>
    </header>

    <!-- 顶部总闸状态条 + 工作台分段切换 -->
    <section class="card card-pad flex flex-wrap items-center justify-between gap-3">
      <SegmentedControl
        :model-value="activeTab"
        :options="tabOptions"
        :aria-label="isEn ? 'Terminal workspace mode' : '终端工作台切换'"
        @update:model-value="onTabChange"
      />
      <DependencyChips :items="depChips" />
    </section>

    <div
      v-if="statusError"
      role="alert"
      class="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
    >
      {{ statusError }}
    </div>

    <WebSshPanel
      v-if="activeTab === 'ssh'"
      :connections="connections"
      :loading-connections="loadingConnections"
      :webssh-enabled="gate.enabled"
      :lock-reason="gate.reason"
      :initial-connection-id="initialConnectionId"
      :initial-instance-id="initialInstanceId"
      @refresh-connections="loadConnections"
      @request-unlock="toggleTerminalMaster(true)"
      @open-sftp="openSftpForConnection"
      @session-changed="loadStatus"
    />

    <SftpManagerPanel
      v-else-if="activeTab === 'sftp'"
      :connections="connections"
      :webssh-enabled="gate.enabled"
      :lock-reason="gate.reason"
      :initial-connection-id="initialConnectionId"
      @request-unlock="toggleTerminalMaster(true)"
    />

    <NoVncRescuePanel
      v-else
      :webssh-enabled="gate.enabled"
      :lock-reason="gate.reason"
      :initial-account-id="initialAccountId"
      :initial-region="initialRegion"
      :initial-instance-id="initialInstanceId"
      @request-unlock="toggleTerminalMaster(true)"
      @session-changed="loadStatus"
    />

    <!-- 低频安全说明默认折叠 -->
    <CollapsibleSection
      id="terminal-security-spec"
      :title="isEn ? 'Terminal Security Boundaries & Audit Coverage' : '终端安全边界与审计覆盖说明（默认折叠）'"
      icon="tabler:shield-check"
      :default-open="false"
    >
      <ul class="m-0 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
        <li>{{ isEn ? 'All saved SSH private keys and passwords are encrypted at rest with cryptobox AES-256-GCM + AAD row binding.' : '所有保存的 SSH 私钥、口令与密码均由服务端通过 cryptobox AES-256-GCM + AAD 行绑定加密落库。' }}</li>
        <li>{{ isEn ? 'Every WebSSH / noVNC session uses a short-lived one-time WebSocket ticket and writes immutable audit_logs.' : '每次 WebSSH / noVNC 会话均使用一次性短时票据握手，并将开启、文件修改与控制台变更写入不可变审计日志。' }}</li>
        <li>{{ isEn ? 'Navigating away automatically tears down WebSocket tunnels, xterm.js and noVNC RFB instances with zero memory leaks.' : '离开页面时自动关闭 WebSocket 隧道并销毁 xterm.js 与 noVNC RFB 实例，杜绝连接与内存泄漏。' }}</li>
      </ul>
    </CollapsibleSection>
  </div>
</template>
