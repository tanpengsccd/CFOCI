<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { errorText, terminal as terminalApi } from '@/api'
import type { SshAuthType, SshConnectionDTO } from '@/api/types'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { useTheme } from '@/composables/useTheme'
import { copy } from '@/lib/format'
import {
  buildWsUrl,
  parseSshWsFrame,
  serializeSshInputFrame,
  serializeSshPingFrame,
  serializeSshResizeFrame,
  validateSshConnectionForm,
  type SshConnectionFormState
} from '@/lib/wave3'
import {
  applySafeFormTemplate,
  clearFormTemplate,
  loadFormTemplate,
  saveFormTemplate
} from '@/lib/formTemplate'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import OverlayDrawer from '@/components/cfsmx/OverlayDrawer.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import FormTemplateBanner from '@/components/cfsmx/FormTemplateBanner.vue'
import EmptyState from '@/components/EmptyState.vue'
import SelectMenu from '@/components/SelectMenu.vue'

const props = defineProps<{
  connections: SshConnectionDTO[]
  loadingConnections: boolean
  websshEnabled: boolean
  lockReason: string
  initialConnectionId?: string
  initialInstanceId?: string
}>()

const emit = defineEmits<{
  refreshConnections: []
  requestUnlock: []
  openSftp: [connectionId: string]
  sessionChanged: []
}>()

const { state, ask, toast, toastError } = useStore()
const { isDark } = useTheme()
const isEn = computed(() => locale.value === 'en')

/* ---------- 连接档案选择、排序与增改单层 Sheet ---------- */

const selectedId = ref('')
const sortMode = ref(false)
const reordering = ref(false)
const mobileListOpen = ref(false)

const selectedConn = computed(() =>
  props.connections.find(c => c.id === selectedId.value) ?? null
)

watch(
  () => [props.connections, props.initialConnectionId, props.initialInstanceId] as const,
  ([list, initConnId, initInstId]) => {
    if (initConnId && list.some(c => c.id === initConnId)) {
      selectedId.value = initConnId
      return
    }
    if (initInstId) {
      const matched = list.find(c => c.instanceId === initInstId)
      if (matched) {
        selectedId.value = matched.id
        return
      }
    }
    if (!selectedId.value || !list.some(c => c.id === selectedId.value)) {
      selectedId.value = list[0]?.id ?? ''
    }
  },
  { immediate: true }
)

const drawerOpen = ref(false)
const editingConn = ref<SshConnectionDTO | null>(null)
const savingConn = ref(false)
const formError = ref('')
const templateApplied = ref(false)

function buildDefaultSshForm(): SshConnectionFormState {
  return {
    name: '',
    accountId: '',
    instanceId: '',
    host: '',
    port: 22,
    username: 'ubuntu',
    authType: 'key',
    secret: '',
    passphrase: ''
  }
}

const form = ref<SshConnectionFormState>(buildDefaultSshForm())

const authTypeOptions = computed(() => [
  { value: 'key', label: isEn.value ? 'SSH Key' : 'SSH 私钥' },
  { value: 'password', label: isEn.value ? 'Password' : '密码登录' }
])

const instanceOptions = computed(() => [{
  label: isEn.value ? 'Quick-fill from OCI Instance' : '从现有 OCI 实例快速填充',
  options: [
    { value: '', label: isEn.value ? 'Manual input (no instance bound)' : '手动填写（不绑定实例）' },
    ...state.instances
      .filter(i => i.publicIp && i.publicIp !== '—')
      .map(i => ({
        value: i.id,
        label: `${i.name} · ${i.publicIp} (${i.region})`
      }))
  ]
}])

function applyInstancePreset(instanceId: string) {
  const inst = state.instances.find(i => i.id === instanceId)
  if (!inst) {
    form.value.instanceId = ''
    return
  }
  form.value.instanceId = inst.id
  form.value.accountId = inst.accountId
  if (!form.value.name.trim()) form.value.name = inst.name
  form.value.host = inst.publicIp !== '—' ? inst.publicIp : form.value.host
  form.value.username = inst.sshUser || 'ubuntu'
}

function openCreateDrawer(presetInstanceId?: string) {
  editingConn.value = null
  formError.value = ''
  const defaults = buildDefaultSshForm()
  const stored = loadFormTemplate<Record<string, unknown>>('ssh_connection')
  const { values, applied } = applySafeFormTemplate({
    defaults: defaults as unknown as Record<string, unknown>,
    saved: stored?.data,
    // 边界 ①：档案名与主机地址清空不复用，避免同名碰撞与旧主机 IP 残留
    clearNameKeys: ['name', 'host', 'accountId', 'instanceId'],
    // 边界 ②：SSH 密码、私钥与 Passphrase 强制置空且绝不持久化
    forceEmptyKeys: ['secret', 'passphrase'],
    adaptContext: (merged) => {
      const portNum = Number(merged.port)
      const safePort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22
      const safeAuth: SshAuthType = merged.authType === 'password' ? 'password' : 'key'
      const safeUser = typeof merged.username === 'string' && merged.username.trim() ? merged.username.trim() : 'ubuntu'
      return { port: safePort, authType: safeAuth, username: safeUser }
    }
  })
  form.value = values as unknown as SshConnectionFormState
  templateApplied.value = applied
  if (presetInstanceId) {
    applyInstancePreset(presetInstanceId)
  }
  drawerOpen.value = true
}

function resetTemplate() {
  clearFormTemplate('ssh_connection')
  templateApplied.value = false
  formError.value = ''
  form.value = buildDefaultSshForm()
}

function openEditDrawer(conn: SshConnectionDTO) {
  editingConn.value = conn
  templateApplied.value = false
  formError.value = ''
  form.value = {
    name: conn.name,
    accountId: conn.accountId || '',
    instanceId: conn.instanceId || '',
    host: conn.host,
    port: conn.port || 22,
    username: conn.username || 'root',
    authType: conn.authType || 'key',
    secret: '',
    passphrase: ''
  }
  drawerOpen.value = true
}

function onAuthTypeChange(val: string | number | boolean) {
  const next = String(val) as SshAuthType
  form.value.authType = next
  // 切换至密码认证时自动清理私钥口令脏字段
  if (next === 'password') {
    form.value.passphrase = ''
  }
}

async function saveConnection() {
  formError.value = validateSshConnectionForm(form.value, {
    isEdit: !!editingConn.value,
    hasExistingSecret: !!editingConn.value?.hasSecret,
    lang: locale.value
  })
  if (formError.value) return

  savingConn.value = true
  try {
    const payload = {
      name: form.value.name.trim(),
      accountId: form.value.accountId.trim(),
      instanceId: form.value.instanceId.trim(),
      host: form.value.host.trim(),
      port: Number(form.value.port),
      username: form.value.username.trim(),
      authType: form.value.authType,
      ...(form.value.secret.trim() ? { secret: form.value.secret } : {}),
      ...(form.value.authType === 'key' && form.value.passphrase ? { passphrase: form.value.passphrase } : {})
    }

    if (editingConn.value) {
      const updated = await terminalApi.updateConnection(editingConn.value.id, payload)
      selectedId.value = updated.id
      toast({ tone: 'success', title: isEn.value ? 'SSH profile updated' : 'SSH 连接档案已更新' })
    } else {
      const created = await terminalApi.createConnection(payload)
      selectedId.value = created.id
      // 仅缓存非敏感通用参数（port / username / authType），名称、主机 IP 与全部凭据严格排除
      saveFormTemplate(
        'ssh_connection',
        {
          port: payload.port,
          username: payload.username,
          authType: payload.authType
        },
        { excludeKeys: ['name', 'host', 'accountId', 'instanceId', 'secret', 'passphrase'] }
      )
      toast({ tone: 'success', title: isEn.value ? 'SSH profile created' : 'SSH 连接档案已创建' })
    }
    drawerOpen.value = false
    emit('refreshConnections')
  } catch (err) {
    formError.value = errorText(err)
  } finally {
    savingConn.value = false
  }
}

function askDeleteConnection(conn: SshConnectionDTO) {
  ask({
    level: 2,
    title: isEn.value ? `Delete SSH profile "${conn.name}"?` : `删除 SSH 连接档案「${conn.name}」？`,
    body: isEn.value
      ? 'Encrypted credentials for this SSH host will be permanently removed from the local vault.'
      : '此连接档案及其 AES-256-GCM 加密凭据将被永久删除（不会影响远端实例）。',
    target: `${conn.username}@${conn.host}:${conn.port}`,
    okLabel: isEn.value ? 'Delete Profile' : '删除档案',
    onConfirm: async () => {
      try {
        if (activeConnId.value === conn.id) disconnectSession()
        await terminalApi.deleteConnection(conn.id)
        toast({ tone: 'success', title: isEn.value ? 'SSH profile deleted' : 'SSH 连接档案已删除' })
        emit('refreshConnections')
      } catch (err) {
        toastError(isEn.value ? 'Failed to delete profile' : '删除连接档案失败', err)
      }
    }
  })
}

async function moveConnection(index: number, delta: -1 | 1) {
  const targetIdx = index + delta
  if (targetIdx < 0 || targetIdx >= props.connections.length) return
  const ids = props.connections.map(c => c.id)
  const [moved] = ids.splice(index, 1)
  if (!moved) return
  ids.splice(targetIdx, 0, moved)
  reordering.value = true
  try {
    await terminalApi.reorderConnections(ids)
    emit('refreshConnections')
  } catch (err) {
    toastError(isEn.value ? 'Reorder failed' : '调整排序失败', err)
  } finally {
    reordering.value = false
  }
}

/* ---------- xterm.js + WebSocket 生命周期 ---------- */

const termHostRef = ref<HTMLDivElement | null>(null)
const sessionState = ref<'idle' | 'connecting' | 'connected' | 'closed' | 'error'>('idle')
const sessionHost = ref('')
const sessionError = ref('')
const activeConnId = ref('')
const fontSize = ref(13)

let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let ws: WebSocket | null = null
let resizeObs: ResizeObserver | null = null
let pingTimer: number | null = null

function getXtermTheme(dark: boolean) {
  return dark
    ? {
        background: '#0c1017',
        foreground: '#e5edf7',
        cursor: '#34d399',
        cursorAccent: '#0c1017',
        selectionBackground: 'rgba(52, 211, 153, 0.28)',
        black: '#1f2937',
        red: '#f87171',
        green: '#34d399',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e5e7eb',
        brightBlack: '#6b7280',
        brightRed: '#fca5a5',
        brightGreen: '#6ee7b7',
        brightYellow: '#fde68a',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f9fafb'
      }
    : {
        background: '#f8fafc',
        foreground: '#0f172a',
        cursor: '#047857',
        cursorAccent: '#f8fafc',
        selectionBackground: 'rgba(4, 120, 87, 0.20)',
        black: '#0f172a',
        red: '#dc2626',
        green: '#059669',
        yellow: '#d97706',
        blue: '#2563eb',
        magenta: '#9333ea',
        cyan: '#0891b2',
        white: '#475569',
        brightBlack: '#64748b',
        brightRed: '#ef4444',
        brightGreen: '#10b981',
        brightYellow: '#f59e0b',
        brightBlue: '#3b82f6',
        brightMagenta: '#a855f7',
        brightCyan: '#06b6d4',
        brightWhite: '#1e293b'
      }
}

function sendResize() {
  if (!term || !fitAddon) return
  try {
    fitAddon.fit()
  } catch {
    return
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(serializeSshResizeFrame(term.cols, term.rows))
  }
}

function ensureTerminalMounted() {
  if (term || !termHostRef.value) return
  term = new Terminal({
    cursorBlink: true,
    fontSize: fontSize.value,
    fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
    lineHeight: 1.32,
    scrollback: 5000,
    theme: getXtermTheme(isDark.value)
  })
  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.open(termHostRef.value)
  fitAddon.fit()

  term.onData((data) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(serializeSshInputFrame(data))
    }
  })

  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => {
      sendResize()
    })
    resizeObs.observe(termHostRef.value)
  }
}

function clearPingTimer() {
  if (pingTimer !== null) {
    window.clearInterval(pingTimer)
    pingTimer = null
  }
}

function closeSocketOnly() {
  clearPingTimer()
  if (ws) {
    try {
      ws.onopen = null
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'client_disconnect')
      }
    } catch {
      // ignore
    }
    ws = null
  }
}

function disconnectSession() {
  closeSocketOnly()
  if (sessionState.value === 'connected' || sessionState.value === 'connecting') {
    sessionState.value = 'closed'
    term?.writeln(`\r\n\x1b[33m[${isEn.value ? 'Disconnected' : '已断开连接'}]\x1b[0m`)
    emit('sessionChanged')
  }
}

async function connectSelected() {
  if (!props.websshEnabled) {
    toast({ tone: 'warning', title: props.lockReason })
    return
  }
  const conn = selectedConn.value
  if (!conn) return

  closeSocketOnly()
  sessionError.value = ''
  sessionHost.value = `${conn.username}@${conn.host}:${conn.port}`
  activeConnId.value = conn.id
  sessionState.value = 'connecting'

  await nextTick()
  ensureTerminalMounted()
  term?.reset()
  term?.writeln(`\x1b[36mConnecting to ${conn.username}@${conn.host}:${conn.port}...\x1b[0m`)

  try {
    const ticketRes = await terminalApi.openSshSession(conn.id)
    const wsUrl = buildWsUrl('/api/ssh/ws', { ticket: ticketRes.ticket })
    const socket = new WebSocket(wsUrl)
    ws = socket

    socket.onopen = () => {
      sendResize()
      clearPingTimer()
      pingTimer = window.setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(serializeSshPingFrame())
        }
      }, 30_000)
    }

    socket.onmessage = (event) => {
      const frame = parseSshWsFrame(typeof event.data === 'string' ? event.data : '')
      if (!frame) return
      if (frame.type === 'ready') {
        sessionState.value = 'connected'
        if (frame.host) sessionHost.value = frame.host
        term?.focus()
        sendResize()
        emit('sessionChanged')
      } else if (frame.type === 'output') {
        term?.write(frame.data)
      } else if (frame.type === 'error') {
        sessionError.value = frame.message
        sessionState.value = 'error'
        term?.writeln(`\r\n\x1b[31m[Error] ${frame.message}\x1b[0m`)
      } else if (frame.type === 'closed') {
        sessionState.value = 'closed'
        term?.writeln(`\r\n\x1b[33m[${isEn.value ? 'Remote session closed' : '远端会话已关闭'}]\x1b[0m`)
        closeSocketOnly()
        emit('sessionChanged')
      }
    }

    socket.onerror = () => {
      sessionError.value = isEn.value ? 'WebSocket connection error.' : 'WebSocket 终端通道连接异常。'
      sessionState.value = 'error'
    }

    socket.onclose = () => {
      clearPingTimer()
      if (ws === socket) ws = null
      if (sessionState.value === 'connected' || sessionState.value === 'connecting') {
        sessionState.value = 'closed'
      }
      emit('sessionChanged')
    }
  } catch (err) {
    sessionError.value = errorText(err)
    sessionState.value = 'error'
    term?.writeln(`\r\n\x1b[31m[Failed] ${sessionError.value}\x1b[0m`)
    toastError(isEn.value ? 'Failed to open WebSSH session' : '开启 WebSSH 会话失败', err)
  }
}

function clearTerminal() {
  term?.clear()
}

async function copySelection() {
  const sel = term?.getSelection() ?? ''
  if (!sel) {
    toast({ tone: 'info', title: isEn.value ? 'No terminal text selected' : '请先在终端内选中要复制的文本' })
    return
  }
  await copy(sel)
  toast({ tone: 'success', title: isEn.value ? 'Selection copied' : '已复制终端选中文本' })
}

function adjustFontSize(delta: number) {
  fontSize.value = Math.max(11, Math.min(20, fontSize.value + delta))
  if (term) {
    term.options.fontSize = fontSize.value
    sendResize()
  }
}

watch(isDark, (dark) => {
  if (term) {
    term.options.theme = getXtermTheme(dark)
  }
})

onMounted(() => {
  ensureTerminalMounted()
  // 如果从实例详情跳转且尚未建过该实例档案，自动打开预填的新建右侧 Sheet
  if (props.initialInstanceId && !props.connections.some(c => c.instanceId === props.initialInstanceId)) {
    const inst = state.instances.find(i => i.id === props.initialInstanceId)
    if (inst) openCreateDrawer(inst.id)
  }
})

onBeforeUnmount(() => {
  closeSocketOnly()
  resizeObs?.disconnect()
  resizeObs = null
  try {
    term?.dispose()
  } catch {
    // ignore
  }
  term = null
  fitAddon = null
})
</script>

<template>
  <div class="grid gap-4 lg:grid-cols-[290px_minmax(0,1fr)]">
    <!-- 左侧 SSH 连接档案栏（移动端可折叠） -->
    <section class="card flex min-w-0 flex-col overflow-hidden">
      <div class="flex items-center justify-between gap-2 border-b border-border px-3.5 py-3">
        <div class="flex min-w-0 items-center gap-2">
          <Icon icon="tabler:server-bolt" width="16" height="16" class="shrink-0 text-primary" />
          <span class="truncate text-sm font-semibold">{{ isEn ? 'SSH Profiles' : 'SSH 连接档案' }}</span>
          <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
            {{ connections.length }}
          </span>
        </div>
        <div class="flex items-center gap-1">
          <button
            v-if="connections.length > 1"
            type="button"
            class="btn btn--xs"
            :class="sortMode ? 'border-primary bg-accent text-accent-foreground font-semibold' : ''"
            @click="sortMode = !sortMode"
          >
            {{ sortMode ? (isEn ? 'Done' : '完成') : (isEn ? 'Sort' : '排序') }}
          </button>
          <button type="button" class="btn btn--xs" @click="openCreateDrawer()">
            <Icon icon="tabler:plus" width="14" height="14" />
            <span>{{ isEn ? 'New' : '新建' }}</span>
          </button>
          <button
            type="button"
            class="btn btn--xs lg:hidden"
            :aria-label="mobileListOpen ? (isEn ? 'Collapse SSH profile list' : '收起 SSH 连接档案列表') : (isEn ? 'Expand SSH profile list' : '展开 SSH 连接档案列表')"
            :aria-expanded="mobileListOpen"
            @click="mobileListOpen = !mobileListOpen"
          >
            <Icon :icon="mobileListOpen ? 'tabler:chevron-up' : 'tabler:chevron-down'" width="14" height="14" />
          </button>
        </div>
      </div>

      <div :class="mobileListOpen ? 'block' : 'hidden lg:block'" class="max-h-[460px] overflow-y-auto p-2.5 lg:max-h-[560px]">
        <div v-if="loadingConnections && connections.length === 0" class="py-8 text-center text-xs text-muted-foreground">
          {{ isEn ? 'Loading SSH profiles…' : '正在加载 SSH 档案…' }}
        </div>

        <EmptyState
          v-else-if="connections.length === 0"
          :title="isEn ? 'No SSH profiles yet' : '暂无 SSH 连接档案'"
          :sub="isEn ? 'Create one or import host info from an OCI instance.' : '点击「新建」保存主机地址与加密密钥/密码，或从现有实例快速填充。'"
          :action-label="isEn ? 'New SSH Profile' : '新建 SSH 档案'"
          @action="openCreateDrawer()"
        />

        <div v-else class="space-y-1.5">
          <div
            v-for="(conn, idx) in connections"
            :key="conn.id"
            class="group rounded-lg border p-2.5 transition-colors"
            :class="selectedId === conn.id
              ? 'border-primary/50 bg-accent/60'
              : 'border-border bg-background hover:bg-muted/60'"
          >
            <div class="flex items-start justify-between gap-2">
              <button
                type="button"
                class="min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left"
                @click="selectedId = conn.id; mobileListOpen = false"
              >
                <div class="flex items-center gap-1.5">
                  <span
                    class="size-2 shrink-0 rounded-full"
                    :class="activeConnId === conn.id && sessionState === 'connected'
                      ? 'bg-emerald-500'
                      : 'bg-muted-foreground/40'"
                  />
                  <span class="truncate text-xs font-semibold text-foreground">{{ conn.name }}</span>
                </div>
                <div class="mono mt-1 truncate text-xs text-muted-foreground">
                  {{ conn.username }}@{{ conn.host }}:{{ conn.port }}
                </div>
              </button>

              <div class="flex shrink-0 items-center gap-1">
                <template v-if="sortMode">
                  <button
                    type="button"
                    class="btn btn--xs"
                    :disabled="reordering || idx === 0"
                    :aria-label="isEn ? 'Move up' : '上移'"
                    @click="moveConnection(idx, -1)"
                  >
                    <Icon icon="tabler:arrow-up" width="12" height="12" />
                  </button>
                  <button
                    type="button"
                    class="btn btn--xs"
                    :disabled="reordering || idx === connections.length - 1"
                    :aria-label="isEn ? 'Move down' : '下移'"
                    @click="moveConnection(idx, 1)"
                  >
                    <Icon icon="tabler:arrow-down" width="12" height="12" />
                  </button>
                </template>
                <template v-else>
                  <button
                    type="button"
                    class="btn btn--xs"
                    :title="isEn ? 'Edit profile' : '编辑档案'"
                    :aria-label="isEn ? 'Edit profile' : '编辑档案'"
                    @click="openEditDrawer(conn)"
                  >
                    <Icon icon="tabler:edit" width="13" height="13" />
                  </button>
                  <button
                    type="button"
                    class="btn btn--xs btn--danger"
                    :title="isEn ? 'Delete profile' : '删除档案'"
                    :aria-label="isEn ? 'Delete profile' : '删除档案'"
                    @click="askDeleteConnection(conn)"
                  >
                    <Icon icon="tabler:trash" width="13" height="13" />
                  </button>
                </template>
              </div>
            </div>

            <div class="mt-2 flex flex-wrap items-center justify-between gap-1.5 text-xs">
              <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                {{ conn.authType === 'key' ? (isEn ? 'Key' : '私钥') : (isEn ? 'Password' : '密码') }}
              </span>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-primary hover:underline"
                @click="emit('openSftp', conn.id)"
              >
                SFTP →
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 右侧 xterm.js 终端工作区 -->
    <section class="card flex min-w-0 flex-col overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <span
            class="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium"
            :class="sessionState === 'connected'
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : sessionState === 'connecting'
                ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                : sessionState === 'error'
                  ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                  : 'bg-muted text-muted-foreground'"
          >
            <span
              class="size-1.5 rounded-full"
              :class="sessionState === 'connected'
                ? 'bg-emerald-500'
                : sessionState === 'connecting'
                  ? 'bg-amber-500'
                  : sessionState === 'error'
                    ? 'bg-rose-500'
                    : 'bg-muted-foreground'"
            />
            {{
              sessionState === 'connected'
                ? (isEn ? 'Connected' : '已连接')
                : sessionState === 'connecting'
                  ? (isEn ? 'Connecting' : '连接中')
                  : sessionState === 'error'
                    ? (isEn ? 'Error' : '连接异常')
                    : sessionState === 'closed'
                      ? (isEn ? 'Closed' : '已断开')
                      : (isEn ? 'Idle' : '待连接')
            }}
          </span>
          <span class="mono truncate text-xs text-muted-foreground">
            {{ sessionHost || (selectedConn ? `${selectedConn.username}@${selectedConn.host}:${selectedConn.port}` : (isEn ? 'Select a profile to start' : '请选择左侧 SSH 连接档案')) }}
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <LockedControlGuard
            :locked="!websshEnabled || !selectedConn"
            :block="false"
            :visible-reason="false"
            :reason="!websshEnabled
              ? lockReason
              : (isEn ? 'Select or create an SSH profile on the left before connecting.' : '请先在左侧选择或新建一个 SSH 连接档案后再发起连接。')"
            :action-label="!websshEnabled ? (isEn ? 'Enable Master Switch' : '开启总闸') : (isEn ? 'New SSH Profile' : '新建档案')"
            :action="() => (!websshEnabled ? emit('requestUnlock') : openCreateDrawer())"
          >
            <button
              type="button"
              class="btn btn--sm"
              :class="websshEnabled ? 'btn--primary' : ''"
              :disabled="sessionState === 'connecting'"
              @click="connectSelected"
            >
              <Icon :icon="sessionState === 'connected' ? 'tabler:refresh' : 'tabler:plug-connected'" width="14" height="14" />
              <span>{{ sessionState === 'connected' ? (isEn ? 'Reconnect' : '重连') : (isEn ? 'Connect' : '发起连接') }}</span>
            </button>
          </LockedControlGuard>

          <button
            v-if="sessionState === 'connected' || sessionState === 'connecting'"
            type="button"
            class="btn btn--sm btn--danger"
            @click="disconnectSession"
          >
            <Icon icon="tabler:plug-connected-x" width="14" height="14" />
            <span>{{ isEn ? 'Disconnect' : '断开' }}</span>
          </button>

          <button type="button" class="btn btn--sm" :title="isEn ? 'Clear terminal' : '清屏'" @click="clearTerminal">
            <Icon icon="tabler:eraser" width="14" height="14" />
          </button>
          <button type="button" class="btn btn--sm" :title="isEn ? 'Copy selection' : '复制选中'" @click="copySelection">
            <Icon icon="tabler:copy" width="14" height="14" />
          </button>
          <button type="button" class="btn btn--sm mono" :aria-label="isEn ? 'Decrease font' : '减小字号'" @click="adjustFontSize(-1)">A-</button>
          <button type="button" class="btn btn--sm mono" :aria-label="isEn ? 'Increase font' : '增大字号'" @click="adjustFontSize(1)">A+</button>
        </div>
      </div>

      <div
        v-if="!websshEnabled"
        class="border-b border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-900 dark:text-amber-200"
      >
        {{ lockReason }}
      </div>

      <div
        v-if="sessionError"
        role="alert"
        class="border-b border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
      >
        {{ sessionError }}
      </div>

      <div class="relative min-h-[420px] flex-1 bg-[#f8fafc] p-2 dark:bg-[#0c1017] lg:min-h-[520px]">
        <div ref="termHostRef" class="h-full min-h-[404px] w-full lg:min-h-[504px]" />
      </div>
    </section>

    <!-- 单层右侧 Sheet：新建 / 编辑 SSH 连接档案 -->
    <OverlayDrawer
      v-if="drawerOpen"
      width="narrow"
      :aria-label="editingConn ? (isEn ? 'Edit SSH Profile' : '编辑 SSH 档案') : (isEn ? 'New SSH Profile' : '新建 SSH 档案')"
      @close="drawerOpen = false"
    >
      <div class="flex items-center justify-between border-b border-border px-5 py-4">
        <h2 class="m-0 text-base font-semibold">
          {{ editingConn ? (isEn ? 'Edit SSH Profile' : '编辑 SSH 连接档案') : (isEn ? 'New SSH Profile' : '新建 SSH 连接档案') }}
        </h2>
        <button type="button" class="btn btn--xs" @click="drawerOpen = false">
          <Icon icon="tabler:x" width="14" height="14" />
        </button>
      </div>

      <form class="flex flex-1 flex-col gap-4 overflow-y-auto p-5" @submit.prevent="saveConnection">
        <FormTemplateBanner
          v-if="!editingConn"
          :visible="templateApplied"
          @reset="resetTemplate"
        />

        <div class="field">
          <label>{{ isEn ? 'Quick Fill from OCI Instance' : '从现有 OCI 实例快速填充' }}</label>
          <SelectMenu
            :model-value="form.instanceId"
            :groups="instanceOptions"
            @update:model-value="v => applyInstancePreset(String(v))"
          />
        </div>

        <div class="field">
          <label for="ssh-name">{{ isEn ? 'Profile Name' : '档案名称' }}</label>
          <input id="ssh-name" v-model="form.name" type="text" class="input" :placeholder="isEn ? 'e.g. Tokyo ARM Web' : '如：东京 ARM 节点'">
        </div>

        <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
          <div class="field">
            <label for="ssh-host">{{ isEn ? 'Host / Public IP' : '主机地址 / 公网 IP' }}</label>
            <input id="ssh-host" v-model="form.host" type="text" class="input mono" placeholder="203.0.113.10">
          </div>
          <div class="field">
            <label for="ssh-port">{{ isEn ? 'Port' : '端口' }}</label>
            <input id="ssh-port" v-model.number="form.port" type="number" min="1" max="65535" class="input mono tabular-nums">
          </div>
        </div>

        <div class="field">
          <label for="ssh-user">{{ isEn ? 'Username' : 'SSH 用户名' }}</label>
          <input id="ssh-user" v-model="form.username" type="text" class="input mono" placeholder="ubuntu / opc / root">
        </div>

        <div class="field">
          <label>{{ isEn ? 'Authentication Method' : '认证方式' }}</label>
          <SegmentedControl
            :model-value="form.authType"
            :options="authTypeOptions"
            :aria-label="isEn ? 'SSH Auth Type' : 'SSH 认证方式'"
            @update:model-value="onAuthTypeChange"
          />
        </div>

        <div v-if="form.authType === 'key'" class="space-y-3">
          <div class="field">
            <div class="flex items-center gap-1.5">
              <label for="ssh-key">{{ isEn ? 'Private Key (PEM / OpenSSH)' : 'SSH 私钥（PEM / OpenSSH）' }}</label>
              <FieldHelpTip
                :text="isEn
                  ? 'Encrypted at rest with AES-256-GCM + AAD row binding. Leave blank on edit to keep existing key.'
                  : '服务端以 AES-256-GCM + AAD 行绑定加密落库；编辑时留空则保留原已存密钥。'"
              />
            </div>
            <textarea
              id="ssh-key"
              v-model="form.secret"
              class="textarea mono min-h-[120px]"
              spellcheck="false"
              :placeholder="editingConn?.hasSecret
                ? (isEn ? 'Leave blank to keep stored encrypted private key' : '已保存加密私钥，留空则保持不变')
                : '-----BEGIN OPENSSH PRIVATE KEY-----'"
            />
          </div>

          <div class="field">
            <label for="ssh-passphrase">{{ isEn ? 'Key Passphrase (Optional)' : '私钥口令（可选）' }}</label>
            <input
              id="ssh-passphrase"
              v-model="form.passphrase"
              type="password"
              class="input"
              autocomplete="new-password"
              :placeholder="editingConn?.hasPassphrase
                ? (isEn ? 'Leave blank to keep stored passphrase' : '已保存口令，留空保持不变')
                : (isEn ? 'Only if private key is encrypted' : '私钥未加密时留空')"
            >
          </div>
        </div>

        <div v-else class="field">
          <label for="ssh-password">{{ isEn ? 'SSH Password' : 'SSH 登录密码' }}</label>
          <input
            id="ssh-password"
            v-model="form.secret"
            type="password"
            class="input"
            autocomplete="new-password"
            :placeholder="editingConn?.hasSecret
              ? (isEn ? 'Leave blank to keep stored password' : '已保存加密密码，留空则保持不变')
              : (isEn ? 'Enter SSH password' : '输入 SSH 登录密码')"
          >
        </div>

        <div
          v-if="formError"
          role="alert"
          class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ formError }}
        </div>

        <div class="mt-auto flex items-center justify-end gap-2 border-t border-border pt-4">
          <button type="button" class="btn" @click="drawerOpen = false">
            {{ isEn ? 'Cancel' : '取消' }}
          </button>
          <button type="submit" class="btn btn--primary" :disabled="savingConn">
            {{ savingConn ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Profile' : '保存档案') }}
          </button>
        </div>
      </form>
    </OverlayDrawer>
  </div>
</template>
