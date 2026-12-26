<script setup lang="ts">
/**
 * CFOCI v3 实例视角防火墙规则居中 Modal（对齐 R2 Stitch 04-emerald-firewall-modal.png）：
 * - 100% 居中 ModalDialog，从任意实例行「防火墙(N)」一键直达所属 Security List
 * - 顶部共享子网影响提醒条 + ETag 409 并发冲突保护条（绝不静默覆盖）
 * - 主体最顶部高亮置顶「一键放行全部流量（0.0.0.0/0 + 全部协议 + 全部端口）」卡片
 *   （先 dry_run=true 零副作用预检 → DangerConfirmModal 二次确认 → 10s 全局撤回条 → expectedEtag 提交）
 * - 入站 / 出站抬升 SegmentedControl + 常用端口快捷胶囊（22/80/443/ICMP）
 * - 锁定表头 + 可拖拽调列宽（双击复位持久化）规则表 + 行内原地编辑 + 10s 撤回删除
 * - 底部平滑折叠「添加自定义规则」大容器（协议强制行内 Radio 替代下拉，≥12px 常驻提示零 ? 图标）
 */
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { snapshot, targetLabel } from '@/lib/confirmation'
import { isMobile } from '@/lib/columns'
import {
  PROTO_NAME,
  buildEgress,
  buildIngress,
  cidrError,
  isWideOpenIngress,
  parsePorts,
  portsText
} from '@/lib/securityRules'
import {
  buildGridTemplate,
  clampColWidth,
  computeTotalMinWidth,
  loadPersistedWidths,
  savePersistedWidths,
  type ResizableColumnDef
} from '@/lib/workspaceTable'
import {
  ApiError,
  errorText,
  network,
  type RuleDirection,
  type SecurityListDTO
} from '@/api'
import { markWorkspaceDirty } from '@/composables/usePageCache'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import AccountChip from '@/components/AccountChip.vue'
import MaskedText from '@/components/MaskedText.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import EmptyState from '@/components/EmptyState.vue'
import SelectMenu, { type SelectGroup } from '@/components/SelectMenu.vue'

interface FirewallRequest {
  kind: 'firewall'
  instanceId: string
  accountId: string
  region: string
  instanceName: string
  publicIp?: string
  securityListId?: string | null
  securityListName?: string | null
  sharedSubnetInstanceCount?: number | null
}

const props = defineProps<{ request: FirewallRequest }>()
const { accountById, closeDrawer, ask, toast, toastError } = useStore()

const isEn = computed(() => locale.value === 'en')
const account = computed(() => accountById(props.request.accountId))

/* ---------- 安全列表加载与选中 ---------- */

const lists = ref<SecurityListDTO[]>([])
const selectedListId = ref<string>(props.request.securityListId ?? '')
const loading = ref(false)
const loadError = ref('')
const busy = ref(false)
const busyAction = ref('')
const busyPhase = ref<'precheck' | 'submitting' | 'saving' | 'deleting' | ''>('')
const conflictMessage = ref('')

function beginBusy(action: string, phase: 'precheck' | 'submitting' | 'saving' | 'deleting') {
  busy.value = true
  busyAction.value = action
  busyPhase.value = phase
}

function endBusy() {
  busy.value = false
  busyAction.value = ''
  busyPhase.value = ''
}

function isActionBusy(action: string): boolean {
  return busy.value && busyAction.value === action
}

function busyText(action: string, fallback: string): string {
  if (!isActionBusy(action)) return fallback
  switch (busyPhase.value) {
    case 'precheck':
      return isEn.value ? 'Checking…' : '预检中…'
    case 'saving':
      return isEn.value ? 'Saving…' : '保存中…'
    case 'deleting':
      return isEn.value ? 'Deleting…' : '删除中…'
    default:
      return isEn.value ? 'Submitting…' : '提交中…'
  }
}

const selectedList = computed<SecurityListDTO | null>(() => {
  if (!lists.value.length) return null
  return lists.value.find(l => l.id === selectedListId.value) ?? lists.value[0] ?? null
})

const listGroups = computed<SelectGroup[]>(() => [{
  label: `${account.value.code} · ${props.request.region}`,
  options: lists.value.map(l => ({
    value: l.id,
    label: `${l.displayName || l.id} (${(l.ingressSecurityRules?.length ?? 0)}/${(l.egressSecurityRules?.length ?? 0)})`
  }))
}])

const sharedCount = computed(() => props.request.sharedSubnetInstanceCount ?? 0)

function notifyWorkspaceDirty() {
  markWorkspaceDirty(props.request.accountId)
}

async function loadSecurityLists() {
  loading.value = true
  loadError.value = ''
  conflictMessage.value = ''
  try {
    const res = await network.securityLists(props.request.accountId, props.request.region)
    lists.value = res.securityLists ?? []
    if (lists.value.length > 0) {
      const preferred = props.request.securityListId && lists.value.some(l => l.id === props.request.securityListId)
        ? props.request.securityListId
        : (selectedListId.value && lists.value.some(l => l.id === selectedListId.value)
            ? selectedListId.value
            : lists.value[0]!.id)
      selectedListId.value = preferred
    }
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

onMounted(() => { void loadSecurityLists() })

function applyUpdatedList(updated: SecurityListDTO) {
  const idx = lists.value.findIndex(l => l.id === updated.id)
  if (idx >= 0) {
    lists.value[idx] = { ...updated, allowAllRules: updated.allowAllRules ?? null }
  } else {
    lists.value.push({ ...updated, allowAllRules: updated.allowAllRules ?? null })
  }
  conflictMessage.value = ''
  notifyWorkspaceDirty()
}

function handleMutationError(title: string, err: unknown) {
  if (err instanceof ApiError && err.status === 409) {
    conflictMessage.value = err.message || (
      isEn.value
        ? 'Security list was modified elsewhere (ETag mismatch). Click Refresh before retrying so remote changes are not overwritten.'
        : '该安全列表已被其他会话或控制台修改（ETag 版本冲突）。请先点击「刷新最新规则」核对后再重试，系统已拦截覆盖。'
    )
    toast({ tone: 'warning', title: isEn.value ? 'Version conflict (409)' : '安全列表并发冲突（409）', body: conflictMessage.value }, 8000)
    return
  }
  toastError(title, err)
}

/* ---------- 方向切换与快捷规则 ---------- */

const activeDir = ref<RuleDirection>('ingress')

const ingressRules = computed(() => selectedList.value?.ingressSecurityRules ?? [])
const egressRules = computed(() => selectedList.value?.egressSecurityRules ?? [])

const dirOptions = computed(() => [
  {
    value: 'ingress',
    label: isEn.value ? `Ingress (${ingressRules.value.length})` : `入站规则 (${ingressRules.value.length})`
  },
  {
    value: 'egress',
    label: isEn.value ? `Egress (${egressRules.value.length})` : `出站规则 (${egressRules.value.length})`
  }
])

const hasAllowAllIngress = computed(() =>
  ingressRules.value.some(r =>
    r.protocol === 'all' && (r.source === '0.0.0.0/0' || r.source === '::/0')
  )
)

interface DisplayRule {
  dir: RuleDirection
  index: number
  protocol: string
  protoLabel: string
  cidr: string
  ports: string
  rawPorts: string
  desc: string
  danger: boolean
}

const currentRows = computed<DisplayRule[]>(() => {
  const list = selectedList.value
  if (!list) return []
  const allowAllSet = new Set(list.allowAllRules ?? [])
  if (activeDir.value === 'ingress') {
    return (list.ingressSecurityRules ?? []).map((r, index) => {
      const range = r.tcpOptions?.destinationPortRange ?? r.udpOptions?.destinationPortRange
      const rawPorts = range ? (range.min === range.max ? String(range.min) : `${range.min}-${range.max}`) : ''
      const danger = allowAllSet.has(index) || (r.protocol === 'all' && (r.source === '0.0.0.0/0' || r.source === '::/0'))
      return {
        dir: 'ingress',
        index,
        protocol: r.protocol,
        protoLabel: PROTO_NAME[r.protocol] ?? r.protocol,
        cidr: r.source,
        ports: portsText(r),
        rawPorts,
        desc: r.description || '',
        danger
      }
    })
  }
  return (list.egressSecurityRules ?? []).map((r, index) => {
    const range = r.tcpOptions?.destinationPortRange ?? r.udpOptions?.destinationPortRange
    const rawPorts = range ? (range.min === range.max ? String(range.min) : `${range.min}-${range.max}`) : ''
    return {
      dir: 'egress',
      index,
      protocol: r.protocol,
      protoLabel: PROTO_NAME[r.protocol] ?? r.protocol,
      cidr: r.destination,
      ports: portsText(r),
      rawPorts,
      desc: r.description || '',
      danger: false
    }
  })
})

/* ---------- 顶部置顶「一键放行全部流量」：dry_run → DangerConfirmModal → 10s 撤回 → confirm ---------- */

async function triggerAllowAllIngress() {
  const list = selectedList.value
  if (!list || busy.value) return
  const frozen = snapshot({
    accountId: props.request.accountId,
    accountCode: account.value.code,
    region: props.request.region,
    listId: list.id,
    listName: list.displayName || list.id,
    etag: list.etag || undefined,
    rulesVersion: list.rulesVersion,
    shared: sharedCount.value
  })
  beginBusy('allow_all', 'precheck')
  try {
    const dry = await network.addSecurityRuleDryRun(frozen.accountId, frozen.listId, {
      region: frozen.region,
      preset: 'allow_all_in',
      expectedEtag: frozen.etag,
      expectedRulesVersion: frozen.rulesVersion
    })
    if (dry.unchanged) {
      toast({
        tone: 'info',
        title: isEn.value ? 'Allow-all ingress rule already exists' : '全部入站放行规则已存在，无需重复添加'
      })
      return
    }
    const warnLines: string[] = []
    if (frozen.shared > 1) {
      warnLines.push(
        isEn.value
          ? `Shared subnet notice: this security list affects ${frozen.shared} instances in the same subnet.`
          : `同子网共享影响：当前安全列表同时作用于 ${frozen.shared} 台实例，放行将立即生效于同子网全部机器。`
      )
    }
    if (dry.warnings?.length) warnLines.push(...dry.warnings.map(w => w.message))
    warnLines.push(
      isEn.value
        ? 'Will append ingress rule: 0.0.0.0/0 · ALL protocols · ALL ports (with ETag check & 10s undo window).'
        : '将向入站规则追加：0.0.0.0/0 · 全部协议 · 全部端口（提交前进入 10 秒可撤回倒计时，并校验 ETag 防止并发覆盖）。'
    )
    const expectedEtag = frozen.etag || dry.expectedEtag
    ask({
      level: 2,
      target: targetLabel(frozen.accountCode, frozen.region, frozen.listName),
      title: isEn.value ? 'Allow All Ingress Traffic (0.0.0.0/0)?' : '确认一键放行全部入站流量？',
      body: warnLines.join('\n'),
      okLabel: isEn.value ? 'Confirm Allow All' : '确认一键放行全部',
      onConfirm: async () => {
        if (busy.value) return
        beginBusy('allow_all', 'submitting')
        try {
          const updated = await network.addSecurityRule(frozen.accountId, frozen.listId, {
            region: frozen.region,
            preset: 'allow_all_in',
            confirm: true,
            expectedEtag,
            expectedRulesVersion: frozen.rulesVersion
          })
          applyUpdatedList(updated)
          activeDir.value = 'ingress'
          toast({
            tone: 'success',
            title: isEn.value ? 'All ingress traffic allowed' : '已放行全部入站流量（0.0.0.0/0 · 全部协议）'
          })
        } catch (err) {
          handleMutationError(isEn.value ? 'Failed to allow all traffic' : '放行全部流量失败', err)
        } finally {
          endBusy()
        }
      }
    })
  } catch (err) {
    handleMutationError(isEn.value ? 'Dry-run precheck failed' : '预校验失败', err)
  } finally {
    endBusy()
  }
}

/* ---------- 常用端口快捷胶囊 ---------- */

interface QuickPortChip {
  key: string
  label: string
  protocol: string
  port?: number
  desc: string
}

const QUICK_PORTS = computed<QuickPortChip[]>(() => [
  { key: '22', label: isEn.value ? '+ Allow 22 SSH' : '+ 放行 22 SSH', protocol: '6', port: 22, desc: 'SSH (22)' },
  { key: '80', label: isEn.value ? '+ Allow 80 HTTP' : '+ 放行 80 HTTP', protocol: '6', port: 80, desc: 'HTTP (80)' },
  { key: '443', label: isEn.value ? '+ Allow 443 HTTPS' : '+ 放行 443 HTTPS', protocol: '6', port: 443, desc: 'HTTPS (443)' },
  { key: 'icmp', label: isEn.value ? '+ Allow All ICMP' : '+ 放行全部 ICMP', protocol: '1', desc: 'ICMP Ping / PMTU' }
])

function isQuickPortAllowed(chip: QuickPortChip): boolean {
  return ingressRules.value.some((r) => {
    if (r.source !== '0.0.0.0/0') return false
    if (r.protocol === 'all') return true
    if (chip.protocol === '1') {
      return r.protocol === '1' && !r.icmpOptions
    }
    if (r.protocol !== chip.protocol) return false
    const range = chip.protocol === '6'
      ? r.tcpOptions?.destinationPortRange
      : r.udpOptions?.destinationPortRange
    if (!range) return true
    return chip.port !== undefined && range.min <= chip.port && range.max >= chip.port
  })
}

async function applyQuickPort(chip: QuickPortChip) {
  const list = selectedList.value
  if (!list || busy.value) return
  const range = chip.port ? { min: chip.port, max: chip.port } : undefined
  const ingressRule = buildIngress(chip.protocol, '0.0.0.0/0', chip.desc, range)
  const frozen = snapshot({
    accountId: props.request.accountId,
    accountCode: account.value.code,
    region: props.request.region,
    listId: list.id,
    listName: list.displayName || list.id,
    etag: list.etag || undefined,
    rulesVersion: list.rulesVersion
  })
  const actionKey = `quick_${chip.key}`
  beginBusy(actionKey, 'precheck')
  try {
    const dry = await network.addSecurityRuleDryRun(frozen.accountId, frozen.listId, {
      region: frozen.region,
      direction: 'ingress',
      ingressRule,
      expectedEtag: frozen.etag,
      expectedRulesVersion: frozen.rulesVersion
    })
    const isDuplicate = Boolean(dry.unchanged) ||
      (dry.warnings ?? []).some(w => w.code === 'duplicate_rule')
    if (isDuplicate) {
      toast({
        tone: 'info',
        title: isEn.value
          ? `${chip.desc} rule already exists — skipped`
          : `${chip.desc} 规则已存在，无需重复添加`
      })
      return
    }
    const expectedEtag = frozen.etag || dry.expectedEtag
    const riskWarnings = (dry.warnings ?? []).filter(w => w.code !== 'duplicate_rule')
    const hasRiskWarning = riskWarnings.some(w => w.severity === 'high' || w.code === 'public_ssh_exposed')

    const commitQuick = async (confirm: boolean) => {
      beginBusy(actionKey, 'submitting')
      try {
        const updated = await network.addSecurityRule(frozen.accountId, frozen.listId, {
          region: frozen.region,
          direction: 'ingress',
          ingressRule,
          confirm,
          expectedEtag,
          expectedRulesVersion: frozen.rulesVersion
        })
        applyUpdatedList(updated)
        activeDir.value = 'ingress'
        toast({
          tone: 'success',
          title: isEn.value ? `Added ${chip.desc}` : `已放行 ${chip.desc}`
        })
      } catch (err) {
        handleMutationError(isEn.value ? `Failed to add ${chip.desc}` : `添加 ${chip.desc} 失败`, err)
      } finally {
        endBusy()
      }
    }

    if (hasRiskWarning) {
      ask({
        level: 2,
        target: targetLabel(frozen.accountCode, frozen.region, frozen.listName),
        title: isEn.value ? `Confirm Public Exposure (${chip.desc})?` : `确认向公网放行 ${chip.desc}？`,
        body: riskWarnings.map(w => w.message).join('\n'),
        okLabel: isEn.value ? `Confirm Allow ${chip.desc}` : `确认放行 ${chip.desc}`,
        onConfirm: () => { void commitQuick(true) }
      })
      return
    }
    await commitQuick(false)
  } catch (err) {
    handleMutationError(isEn.value ? `Failed to add ${chip.desc}` : `添加 ${chip.desc} 失败`, err)
  } finally {
    endBusy()
  }
}

async function restoreDefaultEgress() {
  const list = selectedList.value
  if (!list || busy.value) return
  const egressRule = buildEgress('all', '0.0.0.0/0', t.networkPage.defaultEgressDesc)
  beginBusy('restore_egress', 'submitting')
  try {
    const updated = await network.addSecurityRule(props.request.accountId, list.id, {
      region: props.request.region,
      direction: 'egress',
      egressRule,
      expectedEtag: list.etag || undefined,
      expectedRulesVersion: list.rulesVersion
    })
    applyUpdatedList(updated)
    toast({ tone: 'success', title: t.networkPage.egressRestored })
  } catch (err) {
    handleMutationError(t.networkPage.saveFailed, err)
  } finally {
    endBusy()
  }
}

/* ---------- 锁表头 + 列宽拖拽持久化（双击复位） ---------- */

const FW_COLS_KEY = 'cfoci-cols.v3.firewall-table'
const FW_COLS: ResizableColumnDef[] = [
  { key: 'proto', labelZh: '协议', labelEn: 'Protocol', minWidth: 76, maxWidth: 130, defaultWidth: 88, resizable: true },
  { key: 'cidr', labelZh: 'CIDR', labelEn: 'CIDR', minWidth: 130, maxWidth: 240, defaultWidth: 162, resizable: true },
  { key: 'ports', labelZh: '目标端口', labelEn: 'Ports', minWidth: 100, maxWidth: 190, defaultWidth: 122, resizable: true },
  { key: 'desc', labelZh: '状态与备注', labelEn: 'Status & Note', minWidth: 160, maxWidth: 380, defaultWidth: 230, resizable: true },
  { key: 'actions', labelZh: '操作', labelEn: 'Actions', minWidth: 136, maxWidth: 200, defaultWidth: 148, resizable: false }
]

const colWidths = reactive<Record<string, number>>(loadPersistedWidths(FW_COLS_KEY, FW_COLS))
const gridTemplate = computed(() => buildGridTemplate(FW_COLS, colWidths, new Set(['desc'])))
const tableMinWidth = computed(() => computeTotalMinWidth(FW_COLS, colWidths))

let dragCleanup: (() => void) | null = null

function startResize(col: ResizableColumnDef, ev: PointerEvent) {
  if (!col.resizable || ev.button !== 0) return
  ev.preventDefault()
  ev.stopPropagation()
  dragCleanup?.()
  dragCleanup = null

  const headerCell = (ev.currentTarget as HTMLElement | null)?.parentElement
  const startX = ev.clientX
  const measuredW = headerCell && typeof headerCell.getBoundingClientRect === 'function'
    ? Math.round(headerCell.getBoundingClientRect().width)
    : 0
  const startW = measuredW > 0 ? measuredW : (colWidths[col.key] ?? col.defaultWidth)

  let rafId = 0
  let pendingW = startW
  const apply = () => {
    rafId = 0
    colWidths[col.key] = clampColWidth(col, pendingW)
  }
  const onMove = (moveEv: PointerEvent) => {
    pendingW = startW + (moveEv.clientX - startX)
    if (!rafId) rafId = requestAnimationFrame(apply)
  }
  const cleanup = () => {
    if (rafId) cancelAnimationFrame(rafId)
    document.body.classList.remove('is-col-resizing')
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    dragCleanup = null
  }
  const onUp = () => {
    if (rafId) {
      cancelAnimationFrame(rafId)
      apply()
    }
    savePersistedWidths(FW_COLS_KEY, { ...colWidths })
    cleanup()
  }

  document.body.classList.add('is-col-resizing')
  dragCleanup = cleanup
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

function resetColWidth(col: ResizableColumnDef) {
  delete colWidths[col.key]
  savePersistedWidths(FW_COLS_KEY, { ...colWidths })
}

onBeforeUnmount(() => { dragCleanup?.() })

/* ---------- 行内原地编辑 ---------- */

const PROTOCOL_RADIO_OPTIONS = computed(() => [
  { value: '6', label: 'TCP' },
  { value: '17', label: 'UDP' },
  { value: '1', label: 'ICMP' },
  { value: 'all', label: isEn.value ? 'All Protocols' : '全部协议' }
])

const editingKey = ref<string | null>(null)
const editForm = reactive({
  dir: 'ingress' as RuleDirection,
  index: -1,
  protocol: '6',
  cidr: '0.0.0.0/0',
  ports: '',
  allowAllPorts: false,
  desc: ''
})

watch(activeDir, () => { editingKey.value = null })
watch(selectedListId, () => {
  editingKey.value = null
  conflictMessage.value = ''
  loadError.value = ''
  resetCustomDraft()
})
watch(
  () => [props.request.accountId, props.request.region, props.request.instanceId, props.request.securityListId ?? ''],
  () => {
    lists.value = []
    selectedListId.value = props.request.securityListId ?? ''
    editingKey.value = null
    conflictMessage.value = ''
    loadError.value = ''
    resetCustomDraft()
    void loadSecurityLists()
  }
)

function startEdit(row: DisplayRule) {
  editingKey.value = `${row.dir}:${row.index}`
  editForm.dir = row.dir
  editForm.index = row.index
  editForm.protocol = row.protocol
  editForm.cidr = row.cidr
  editForm.ports = row.rawPorts
  editForm.allowAllPorts = (row.protocol === '6' || row.protocol === '17') && !row.rawPorts
  editForm.desc = row.desc
}

function cancelEdit() {
  editingKey.value = null
}

const editHasPorts = computed(() => editForm.protocol === '6' || editForm.protocol === '17')

const editError = computed(() => {
  const bad = cidrError(editForm.cidr)
  if (bad) return bad
  if (!editHasPorts.value || editForm.allowAllPorts) return ''
  if (!editForm.ports.trim()) {
    return isEn.value ? 'Enter port or enable all ports' : '请填写端口或勾选全部端口'
  }
  const parsed = parsePorts(editForm.ports)
  return typeof parsed === 'string' ? parsed : ''
})

async function commitEdit() {
  const list = selectedList.value
  if (!list || busy.value) return
  if (editError.value) {
    toast({ tone: 'warning', title: editError.value })
    return
  }
  const cidr = editForm.cidr.trim()
  const parsed = editHasPorts.value && !editForm.allowAllPorts ? parsePorts(editForm.ports) : null
  const range = typeof parsed === 'string' ? null : parsed
  const desc = editForm.desc.trim()

  const nextIngress = [...(list.ingressSecurityRules ?? [])]
  const nextEgress = [...(list.egressSecurityRules ?? [])]
  if (editForm.dir === 'ingress') {
    nextIngress[editForm.index] = buildIngress(editForm.protocol, cidr, desc, range ?? undefined)
  } else {
    nextEgress[editForm.index] = buildEgress(editForm.protocol, cidr, desc, range ?? undefined)
  }

  const frozen = snapshot({
    accountId: props.request.accountId,
    accountCode: account.value.code,
    region: props.request.region,
    listId: list.id,
    listName: list.displayName || list.id,
    etag: list.etag || undefined,
    rulesVersion: list.rulesVersion,
    ingress: nextIngress,
    egress: nextEgress
  })

  const editActionKey = `edit_${editForm.dir}_${editForm.index}`
  const runSave = async (confirmed: boolean) => {
    if (busy.value) return
    beginBusy(editActionKey, 'saving')
    try {
      const updated = await network.updateSecurityList(
        frozen.listId,
        frozen.accountId,
        frozen.region,
        frozen.ingress,
        frozen.egress,
        confirmed,
        frozen.etag,
        frozen.rulesVersion
      )
      applyUpdatedList(updated)
      editingKey.value = null
      toast({ tone: 'success', title: isEn.value ? 'Rule updated' : '防火墙规则已保存' })
    } catch (err) {
      if (!confirmed && err instanceof ApiError && err.needsConfirm) {
        ask({
          level: 2,
          target: targetLabel(frozen.accountCode, frozen.region, frozen.listName),
          title: t.networkPage.wideOpenTitle,
          body: err.message || t.networkPage.allowAllBody,
          okLabel: t.networkPage.addAnyway,
          onConfirm: () => { void runSave(true) }
        })
        return
      }
      handleMutationError(t.networkPage.saveFailed, err)
    } finally {
      endBusy()
    }
  }

  if (isWideOpenIngress(editForm.dir, editForm.protocol, cidr, range)) {
    ask({
      level: 2,
      target: targetLabel(frozen.accountCode, frozen.region, frozen.listName),
      title: t.networkPage.wideOpenTitle,
      body: isEn.value
        ? `Updating this rule exposes ${cidr} across all ports on this subnet.`
        : `修改后的规则将向 ${cidr} 开放全部端口，确认继续？`,
      okLabel: t.networkPage.addAnyway,
      onConfirm: () => { void runSave(true) }
    })
    return
  }
  await runSave(false)
}

/* ---------- 删除规则（dry_run 预检 + DangerConfirmModal + 10s 撤回条） ---------- */

async function requestDeleteRow(row: DisplayRule) {
  const list = selectedList.value
  if (!list || busy.value) return
  const frozen = snapshot({
    accountId: props.request.accountId,
    accountCode: account.value.code,
    region: props.request.region,
    listId: list.id,
    listName: list.displayName || list.id,
    etag: list.etag || undefined,
    rulesVersion: list.rulesVersion,
    dir: row.dir,
    index: row.index,
    label: `${t.networkPage.dir[row.dir]} ${row.protoLabel} ${row.cidr} ${row.ports}`
  })

  const delActionKey = `delete_${row.dir}_${row.index}`
  let dryWarnings: string[] = []
  beginBusy(delActionKey, 'precheck')
  try {
    const dry = await network.deleteSecurityRuleDryRun(frozen.accountId, frozen.listId, {
      region: frozen.region,
      direction: frozen.dir,
      index: frozen.index,
      expectedEtag: frozen.etag,
      expectedRulesVersion: frozen.rulesVersion
    })
    dryWarnings = (dry.warnings ?? []).map(w => w.message)
  } catch (err) {
    handleMutationError(isEn.value ? 'Delete precheck failed' : '删除预检失败', err)
    return
  } finally {
    endBusy()
  }

  const bodyLines = [t.networkPage.deleteRuleBody(frozen.label)]
  if (sharedCount.value > 1) {
    bodyLines.push(
      isEn.value
        ? `Affects ${sharedCount.value} instances sharing this subnet security list.`
        : `将同时影响同子网下共享此安全列表的 ${sharedCount.value} 台实例。`
    )
  }
  if (dryWarnings.length) bodyLines.push(...dryWarnings)

  ask({
    level: 2,
    target: targetLabel(frozen.accountCode, frozen.region, frozen.listName),
    title: t.networkPage.deleteRuleTitle,
    body: bodyLines.join('\n'),
    okLabel: t.networkPage.deleteRule,
    onConfirm: async () => {
      if (busy.value) return
      beginBusy(delActionKey, 'deleting')
      try {
        const updated = await network.deleteSecurityRule(frozen.accountId, frozen.listId, {
          region: frozen.region,
          direction: frozen.dir,
          index: frozen.index,
          confirm: true,
          expectedEtag: frozen.etag,
          expectedRulesVersion: frozen.rulesVersion
        })
        applyUpdatedList(updated)
        editingKey.value = null
        toast({ tone: 'success', title: t.networkPage.ruleDeleted })
      } catch (err) {
        handleMutationError(t.networkPage.saveFailed, err)
      } finally {
        endBusy()
      }
    }
  })
}

/* ---------- 底部可折叠「添加自定义规则」（协议强制行内 Radio） ---------- */

const customOpen = ref(false)
const customForm = reactive({
  protocol: '6',
  cidr: '0.0.0.0/0',
  ports: '',
  allowAllPorts: false,
  description: ''
})

function resetCustomDraft() {
  customForm.protocol = '6'
  customForm.cidr = '0.0.0.0/0'
  customForm.ports = ''
  customForm.allowAllPorts = false
  customForm.description = ''
}

const customHasPorts = computed(() => customForm.protocol === '6' || customForm.protocol === '17')

const customParsedRange = computed(() => {
  if (!customHasPorts.value || customForm.allowAllPorts) return null
  const parsed = parsePorts(customForm.ports)
  return typeof parsed === 'string' ? null : parsed
})

const customError = computed(() => {
  const bad = cidrError(customForm.cidr)
  if (bad) return bad
  if (!customHasPorts.value || customForm.allowAllPorts) return ''
  if (!customForm.ports.trim()) {
    return isEn.value
      ? 'Enter a destination port or range (e.g. 443 or 8000-8080), or check "All ports".'
      : '请填写目标端口或范围（如 443、8000-8080），或显式勾选「放行全部端口」。'
  }
  const parsed = parsePorts(customForm.ports)
  return typeof parsed === 'string' ? parsed : ''
})

const customWideOpen = computed(() => {
  if (customHasPorts.value && !customForm.allowAllPorts && customParsedRange.value === null) return false
  return isWideOpenIngress(activeDir.value, customForm.protocol, customForm.cidr.trim(), customParsedRange.value)
})

const CUSTOM_PORT_CHIPS = ['22', '80', '443', '8080']

async function submitCustomRule() {
  const list = selectedList.value
  if (!list || busy.value) return
  if (customError.value) {
    toast({ tone: 'warning', title: customError.value })
    return
  }
  const cidr = customForm.cidr.trim()
  const range = customParsedRange.value ?? undefined
  const desc = customForm.description.trim()
  const dir = activeDir.value

  const payload = dir === 'ingress'
    ? {
        region: props.request.region,
        direction: dir,
        ingressRule: buildIngress(customForm.protocol, cidr, desc, range),
        expectedEtag: list.etag || undefined,
        expectedRulesVersion: list.rulesVersion
      }
    : {
        region: props.request.region,
        direction: dir,
        egressRule: buildEgress(customForm.protocol, cidr, desc, range),
        expectedEtag: list.etag || undefined,
        expectedRulesVersion: list.rulesVersion
      }

  const frozen = snapshot({
    accountId: props.request.accountId,
    accountCode: account.value.code,
    listId: list.id,
    listName: list.displayName || list.id,
    payload
  })

  beginBusy('add', 'precheck')
  try {
    const dry = await network.addSecurityRuleDryRun(frozen.accountId, frozen.listId, frozen.payload)
    if (dry.unchanged || (dry.warnings ?? []).some(w => w.code === 'duplicate_rule')) {
      toast({ tone: 'info', title: isEn.value ? 'An identical rule already exists' : '相同规则已存在，无需重复添加' })
      return
    }
    const expectedEtag = frozen.payload.expectedEtag || dry.expectedEtag
    const commit = async (confirm: boolean) => {
      beginBusy('add', 'submitting')
      try {
        const updated = await network.addSecurityRule(frozen.accountId, frozen.listId, {
          ...frozen.payload,
          confirm,
          expectedEtag
        })
        applyUpdatedList(updated)
        customForm.description = ''
        customForm.ports = ''
        customForm.allowAllPorts = false
        toast({ tone: 'success', title: t.networkPage.customAdded })
      } catch (err) {
        handleMutationError(t.networkPage.saveFailed, err)
      } finally {
        endBusy()
      }
    }

    if (customWideOpen.value || (dry.warnings?.length ?? 0) > 0) {
      ask({
        level: 2,
        target: targetLabel(frozen.accountCode, props.request.region, frozen.listName),
        title: t.networkPage.wideOpenTitle,
        body: [
          dry.summary,
          ...(dry.warnings ?? []).map(w => w.message)
        ].filter(Boolean).join('\n') || t.networkPage.allowAllBody,
        okLabel: t.networkPage.addAnyway,
        onConfirm: () => { void commit(true) }
      })
      return
    }
    await commit(false)
  } catch (err) {
    handleMutationError(t.networkPage.saveFailed, err)
  } finally {
    endBusy()
  }
}
</script>

<template>
  <ModalDialog
    size="lg"
    :title="isEn ? `Firewall Rules · ${request.instanceName}` : `防火墙规则 · ${request.instanceName}`"
    @close="closeDrawer()"
  >
    <template #header>
      <header class="fw-head">
        <div class="fw-head__main">
          <div class="fw-head__title-row">
            <span class="fw-head__icon" aria-hidden="true">
              <Icon icon="tabler:shield-lock" width="18" height="18" />
            </span>
            <h2 class="fw-head__title truncate">
              {{ isEn ? `Firewall · ${request.instanceName}` : `防火墙规则 · ${request.instanceName}` }}
            </h2>
          </div>
          <div class="fw-head__sub">
            <AccountChip :account="account" />
            <span class="mono t-xs dim">{{ request.region }}</span>
            <span v-if="request.publicIp" class="mono t-xs dim">
              · <MaskedText :value="request.publicIp" kind="ip" />
            </span>
            <span v-if="selectedList" class="t-xs dim truncate">
              · {{ selectedList.displayName || selectedList.id }}
            </span>
          </div>
        </div>
        <div class="fw-head__actions">
          <button
            type="button"
            class="btn btn--sm"
            :disabled="loading || busy"
            @click="loadSecurityLists()"
          >
            <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loading }" />
            <span>{{ t.common.refresh }}</span>
          </button>
          <button
            type="button"
            class="fw-close"
            :aria-label="t.common.close"
            @click="closeDrawer()"
          >
            <Icon icon="tabler:x" width="16" height="16" />
          </button>
        </div>
      </header>
    </template>

    <div class="fw-body" data-firewall-modal>
      <LoadingBar :active="busy" class="fw-loading-bar" data-firewall-loading-bar />
      <!-- 多安全列表切换器（仅当同区域存在多个安全列表时显示） -->
      <div v-if="lists.length > 1" class="fw-list-picker">
        <span class="t-xs font-medium dim shrink-0">
          {{ isEn ? 'Security List' : '所属安全列表' }}
        </span>
        <SelectMenu
          v-model="selectedListId"
          :groups="listGroups"
          :min-width="280"
          :aria-label="isEn ? 'Select security list' : '选择安全列表'"
        />
      </div>

      <!-- 同子网共享实例提醒 -->
      <div v-if="sharedCount > 1" class="fw-banner fw-banner--warn" role="status" data-firewall-shared-banner>
        <Icon icon="tabler:alert-triangle" width="16" height="16" class="shrink-0 mt-0.5" />
        <span class="t-xs">
          {{ isEn
            ? `This security list is shared by ${sharedCount} instances in the same subnet. All edits enforce ETag conflict protection and a 10-second undo bar.`
            : `当前安全列表由同子网内 ${sharedCount} 台实例共享，规则修改将同步生效于这些机器；变更受 ETag 防覆盖校验与 10 秒撤回条保护。` }}
        </span>
      </div>

      <!-- ETag 409 并发冲突条 -->
      <div v-if="conflictMessage" class="fw-banner fw-banner--danger" role="alert" data-firewall-conflict-banner>
        <Icon icon="tabler:git-compare" width="16" height="16" class="shrink-0 mt-0.5" />
        <span class="t-xs flex-1">{{ conflictMessage }}</span>
        <button type="button" class="btn btn--sm btn--danger" :disabled="loading" @click="loadSecurityLists()">
          <Icon icon="tabler:refresh" width="14" height="14" />
          <span>{{ isEn ? 'Refresh Latest' : '刷新最新规则' }}</span>
        </button>
      </div>

      <!-- 无出站断网提醒 -->
      <div v-if="selectedList?.noEgress" class="fw-banner fw-banner--warn" role="alert">
        <Icon icon="tabler:wifi-off" width="16" height="16" class="shrink-0 mt-0.5" />
        <span class="t-xs flex-1">
          {{ t.networkPage.noEgressWarn }} <strong>{{ t.networkPage.noInternet }}</strong>{{ t.networkPage.noEgressTail }}
        </span>
        <button type="button" class="btn btn--sm btn--warning" :disabled="busy" @click="restoreDefaultEgress()">
          <span v-if="isActionBusy('restore_egress')" class="btn-spin" aria-hidden="true" />
          <span>{{ busyText('restore_egress', t.networkPage.restoreEgress) }}</span>
        </button>
      </div>

      <!-- 加载中 / 报错 -->
      <p v-if="loadError" class="fw-banner fw-banner--danger t-xs">{{ loadError }}</p>
      <SkeletonRows v-if="loading && !selectedList" :rows="4" />
      <EmptyState
        v-else-if="!loading && !selectedList"
        :title="isEn ? 'No Security List Found' : '未读取到安全列表'"
        :sub="isEn ? 'Check OCI network permissions or refresh.' : '请检查账号的网络读取权限或稍后重试。'"
      />

      <template v-else-if="selectedList">
        <!-- 主体最顶部高亮置顶「一键放行全部流量」卡片 -->
        <section class="allow-all-card" data-firewall-allow-all-card>
          <div class="allow-all-card__main">
            <div class="allow-all-card__head">
              <span class="allow-all-card__icon" aria-hidden="true">
                <Icon icon="tabler:shield-bolt" width="18" height="18" />
              </span>
              <span class="allow-all-card__title">
                {{ isEn ? 'Allow All Ingress Traffic (0.0.0.0/0 · All Protocols · All Ports)' : '一键放行全部流量（全部 IP 0.0.0.0/0 + 全部协议 + 全部端口）' }}
              </span>
              <span class="allow-all-card__badge">
                {{ hasAllowAllIngress
                  ? (isEn ? 'Already Active' : '已配置全通')
                  : (isEn ? 'Most Used · Confirm Required' : '最常用 · 需二次确认') }}
              </span>
            </div>
            <p class="allow-all-card__desc">
              {{ isEn
                ? 'Runs zero-side-effect dry-run first, requires explicit confirmation, enters the 10s undo window, and guards against concurrent edits via ETag.'
                : '点按后先执行零副作用预校验（dry-run），再由二次确认弹窗核验目标与共享实例数，提交后支持 10 秒撤回条并校验 ETag 防覆盖。' }}
            </p>
          </div>
          <button
            type="button"
            class="btn btn--warning fw-allow-all-btn shrink-0 whitespace-nowrap"
            data-firewall-allow-all
            :disabled="busy || hasAllowAllIngress"
            @click="triggerAllowAllIngress()"
          >
            <span v-if="isActionBusy('allow_all')" class="btn-spin" aria-hidden="true" />
            <Icon v-else icon="tabler:bolt" width="15" height="15" />
            <span>{{ hasAllowAllIngress
              ? (isEn ? 'All Allowed' : '已放行全部')
              : busyText('allow_all', isEn ? 'Allow All Traffic' : '一键放行全部') }}</span>
          </button>
        </section>

        <!-- 方向切换 + 常用端口快捷胶囊 -->
        <div class="fw-toolbar">
          <SegmentedControl
            :model-value="activeDir"
            :options="dirOptions"
            :aria-label="isEn ? 'Rule direction' : '规则方向'"
            @update:model-value="activeDir = $event as RuleDirection"
          />
          <div v-if="activeDir === 'ingress'" class="fw-quick-ports">
            <button
              v-for="chip in QUICK_PORTS"
              :key="chip.key"
              type="button"
              class="fw-port-chip"
              :class="{ 'is-allowed': isQuickPortAllowed(chip) }"
              :disabled="busy || isQuickPortAllowed(chip)"
              :data-quick-port="chip.key"
              :data-quick-port-allowed="isQuickPortAllowed(chip) ? 'true' : 'false'"
              :title="isQuickPortAllowed(chip)
                ? (isEn ? `${chip.desc} is already allowed in this security list` : `${chip.desc} 已在当前安全列表中放行，无需重复添加`)
                : undefined"
              @click="applyQuickPort(chip)"
            >
              <span v-if="isActionBusy(`quick_${chip.key}`)" class="btn-spin" aria-hidden="true" />
              <Icon v-else-if="isQuickPortAllowed(chip)" icon="tabler:check" width="13" height="13" aria-hidden="true" />
              <span>{{ isActionBusy(`quick_${chip.key}`)
                ? busyText(`quick_${chip.key}`, chip.label)
                : (isQuickPortAllowed(chip) ? (isEn ? `${chip.desc} Allowed` : `已放行 ${chip.desc}`) : chip.label) }}</span>
            </button>
          </div>
        </div>

        <!-- 锁表头 + 列宽可调规则表 -->
        <div class="fw-table-card" data-firewall-table>
          <EmptyState
            v-if="currentRows.length === 0"
            :title="activeDir === 'ingress' ? (isEn ? 'No ingress rules' : '暂无入站规则') : (isEn ? 'No egress rules' : '暂无出站规则')"
            :sub="isEn ? 'Use quick buttons above or expand custom rule below.' : '可使用上方一键放行/常用端口胶囊，或在下方展开添加自定义规则。'"
          />

          <!-- 桌面锁表头可调列宽表格 -->
          <div v-else-if="!isMobile" class="fw-scroll">
            <div class="fw-grid-wrap" :style="{ minWidth: `${tableMinWidth}px` }">
              <div class="fw-thead" :style="{ gridTemplateColumns: gridTemplate }">
                <div class="fw-th">
                  <span class="whitespace-nowrap">{{ isEn ? 'Protocol' : '协议' }}</span>
                  <span
                    class="cf-resize-handle"
                    data-resize-handle="fw-proto"
                    role="separator"
                    aria-orientation="vertical"
                    :title="isEn ? 'Drag to resize · Double-click to reset' : '拖拽调整列宽 · 双击复位'"
                    @pointerdown="startResize(FW_COLS[0]!, $event)"
                    @dblclick.stop="resetColWidth(FW_COLS[0]!)"
                  />
                </div>
                <div class="fw-th">
                  <span class="whitespace-nowrap">{{ activeDir === 'ingress' ? (isEn ? 'Source CIDR' : '来源 CIDR') : (isEn ? 'Destination CIDR' : '目标 CIDR') }}</span>
                  <span
                    class="cf-resize-handle"
                    data-resize-handle="fw-cidr"
                    role="separator"
                    aria-orientation="vertical"
                    :title="isEn ? 'Drag to resize · Double-click to reset' : '拖拽调整列宽 · 双击复位'"
                    @pointerdown="startResize(FW_COLS[1]!, $event)"
                    @dblclick.stop="resetColWidth(FW_COLS[1]!)"
                  />
                </div>
                <div class="fw-th">
                  <span class="whitespace-nowrap">{{ isEn ? 'Dest Ports' : '目标端口' }}</span>
                  <span
                    class="cf-resize-handle"
                    data-resize-handle="fw-ports"
                    role="separator"
                    aria-orientation="vertical"
                    :title="isEn ? 'Drag to resize · Double-click to reset' : '拖拽调整列宽 · 双击复位'"
                    @pointerdown="startResize(FW_COLS[2]!, $event)"
                    @dblclick.stop="resetColWidth(FW_COLS[2]!)"
                  />
                </div>
                <div class="fw-th">
                  <span class="whitespace-nowrap">{{ isEn ? 'Status & Note' : '状态与备注' }}</span>
                  <span
                    class="cf-resize-handle"
                    data-resize-handle="fw-desc"
                    role="separator"
                    aria-orientation="vertical"
                    :title="isEn ? 'Drag to resize · Double-click to reset' : '拖拽调整列宽 · 双击复位'"
                    @pointerdown="startResize(FW_COLS[3]!, $event)"
                    @dblclick.stop="resetColWidth(FW_COLS[3]!)"
                  />
                </div>
                <div class="fw-th fw-th--right">
                  <span class="whitespace-nowrap">{{ isEn ? 'Actions' : '操作' }}</span>
                </div>
              </div>

              <template v-for="row in currentRows" :key="`${row.dir}:${row.index}`">
                <!-- 行内原地编辑态 -->
                <div
                  v-if="editingKey === `${row.dir}:${row.index}`"
                  class="fw-edit-row"
                  data-firewall-inline-edit
                >
                  <div class="fw-edit-grid">
                    <div class="field field--full">
                      <span class="fw-lbl">{{ isEn ? 'Protocol' : '协议' }}</span>
                      <SegmentedControl
                        :model-value="editForm.protocol"
                        :options="PROTOCOL_RADIO_OPTIONS"
                        size="sm"
                        wrap
                        :aria-label="isEn ? 'Edit protocol' : '编辑协议'"
                        @update:model-value="editForm.protocol = String($event)"
                      />
                    </div>
                    <div class="field">
                      <label class="fw-lbl">CIDR</label>
                      <input v-model="editForm.cidr" class="input mono min-w-0 w-full" placeholder="0.0.0.0/0" />
                    </div>
                    <div v-if="editHasPorts" class="field">
                      <label class="fw-lbl">{{ isEn ? 'Port / Range' : '目标端口' }}</label>
                      <div class="fw-port-input-row">
                        <input
                          v-model="editForm.ports"
                          class="input mono min-w-0"
                          :disabled="editForm.allowAllPorts"
                          :placeholder="editForm.allowAllPorts ? t.networkPage.allPorts : '443 / 8000-8080'"
                        />
                        <Checkbox v-model="editForm.allowAllPorts">
                          <span class="t-xs whitespace-nowrap">{{ isEn ? 'All' : '全部' }}</span>
                        </Checkbox>
                      </div>
                    </div>
                    <div class="field">
                      <label class="fw-lbl">{{ isEn ? 'Note' : '备注' }}</label>
                      <input v-model="editForm.desc" class="input min-w-0 w-full" :placeholder="t.networkPage.descPlaceholder" />
                    </div>
                  </div>
                  <div class="fw-edit-foot">
                    <span class="t-xs" :style="{ color: editError ? 'var(--destructive)' : 'var(--muted-foreground)' }">
                      {{ editError || (isEn ? 'Saving validates ETag to prevent overwriting concurrent changes.' : '保存将校验 ETag，避免覆盖其他会话的修改。') }}
                    </span>
                    <div class="fw-inline-actions">
                      <button type="button" class="btn btn--sm whitespace-nowrap" :disabled="busy" @click="cancelEdit()">
                        {{ t.common.cancel }}
                      </button>
                      <button type="button" class="btn btn--sm btn--primary whitespace-nowrap" data-firewall-edit-save :disabled="busy || !!editError" @click="commitEdit()">
                        <span v-if="isActionBusy(`edit_${editForm.dir}_${editForm.index}`)" class="btn-spin" aria-hidden="true" />
                        <span>{{ busyText(`edit_${editForm.dir}_${editForm.index}`, t.common.save) }}</span>
                      </button>
                    </div>
                  </div>
                </div>

                <!-- 正常展示行 -->
                <div
                  v-else
                  class="fw-row"
                  :class="{ 'fw-row--danger': row.danger }"
                  :style="{ gridTemplateColumns: gridTemplate }"
                >
                  <div class="fw-cell">
                    <span class="fw-proto-chip mono" :class="{ 'is-all': row.protocol === 'all' }">{{ row.protoLabel }}</span>
                  </div>
                  <div class="fw-cell mono t-xs truncate" :title="row.cidr">{{ row.cidr }}</div>
                  <div class="fw-cell mono t-xs tabular-nums truncate" :title="row.ports">{{ row.ports }}</div>
                  <div class="fw-cell min-w-0">
                    <span v-if="row.danger" class="fw-risk-tag">
                      <Icon icon="tabler:alert-triangle" width="13" height="13" />
                      <span>{{ isEn ? 'Open to Internet' : '全通高危' }}</span>
                    </span>
                    <span class="t-xs dim truncate" :title="row.desc || '—'">{{ row.desc || '—' }}</span>
                  </div>
                  <div class="fw-cell fw-cell--actions">
                    <button
                      type="button"
                      class="btn btn--xs whitespace-nowrap"
                      :disabled="busy"
                      @click="startEdit(row)"
                    >
                      {{ isEn ? 'Edit' : '编辑' }}
                    </button>
                    <button
                      type="button"
                      class="btn btn--xs btn--danger whitespace-nowrap"
                      :disabled="busy"
                      @click="requestDeleteRow(row)"
                    >
                      <span v-if="isActionBusy(`delete_${row.dir}_${row.index}`)" class="btn-spin" aria-hidden="true" />
                      <span>{{ busyText(`delete_${row.dir}_${row.index}`, t.common.delete) }}</span>
                    </button>
                  </div>
                </div>
              </template>
            </div>
          </div>

          <!-- 窄屏规则卡片（<768px 零横向溢出） -->
          <div v-else class="fw-mobile-list">
            <article v-for="row in currentRows" :key="`${row.dir}:${row.index}`" class="fw-mcard">
              <div class="fw-mcard__top">
                <span class="fw-proto-chip mono" :class="{ 'is-all': row.protocol === 'all' }">{{ row.protoLabel }}</span>
                <span class="mono t-xs font-medium">{{ row.cidr }}</span>
                <span class="mono t-xs dim ml-auto tabular-nums">{{ row.ports }}</span>
              </div>
              <div class="fw-mcard__foot">
                <span class="t-xs dim flex-1 truncate">{{ row.desc || (row.danger ? (isEn ? 'Wide-open ingress' : '公网全通放行') : '—') }}</span>
                <button type="button" class="btn btn--xs" :disabled="busy" @click="startEdit(row)">
                  {{ isEn ? 'Edit' : '编辑' }}
                </button>
                <button type="button" class="btn btn--xs btn--danger" :disabled="busy" @click="requestDeleteRow(row)">
                  <span v-if="isActionBusy(`delete_${row.dir}_${row.index}`)" class="btn-spin" aria-hidden="true" />
                  <span>{{ busyText(`delete_${row.dir}_${row.index}`, t.common.delete) }}</span>
                </button>
              </div>
            </article>
          </div>
        </div>

        <!-- 底部平滑折叠「添加自定义规则」大容器（协议强制行内 Radio，零 <select>） -->
        <CollapsibleSection
          id="firewall-custom-rule"
          v-model:open="customOpen"
          icon="tabler:plus"
          :title="isEn ? 'Add Custom Rule' : '添加自定义规则'"
          :subtitle="isEn ? `Appends to current ${activeDir} list` : `追加至当前${activeDir === 'ingress' ? '入站' : '出站'}规则列表`"
        >
          <div class="fw-custom-form" data-firewall-custom-form>
            <div class="field">
              <span class="fw-lbl">{{ t.networkPage.protocol }}</span>
              <SegmentedControl
                :model-value="customForm.protocol"
                :options="PROTOCOL_RADIO_OPTIONS"
                wrap
                :aria-label="t.networkPage.ruleProtocol"
                data-firewall-protocol-radio
                @update:model-value="customForm.protocol = String($event)"
              />
              <p class="field-help">
                {{ isEn
                  ? 'Select TCP or UDP to specify target port ranges; ICMP covers ping/PMTU; All Protocols opens all L4 traffic.'
                  : 'TCP / UDP 支持按单端口或区间放行；ICMP 用于 Ping 与路径 MTU 探测；全部协议将放行所有传输层流量。' }}
              </p>
            </div>

            <div class="fw-custom-grid">
              <div class="field">
                <label for="fw-custom-cidr" class="fw-lbl">
                  {{ activeDir === 'ingress' ? t.networkPage.sourceCidr : t.networkPage.targetCidr }}
                </label>
                <input id="fw-custom-cidr" v-model="customForm.cidr" class="input mono" placeholder="0.0.0.0/0" />
                <p class="field-help">{{ t.networkPage.cidrFormat }}</p>
              </div>

              <div v-if="customHasPorts" class="field">
                <label for="fw-custom-ports" class="fw-lbl">{{ t.networkPage.ports }}</label>
                <input
                  id="fw-custom-ports"
                  v-model="customForm.ports"
                  class="input mono"
                  :disabled="customForm.allowAllPorts"
                  :placeholder="customForm.allowAllPorts ? t.networkPage.allPorts : (isEn ? 'e.g. 443 or 8000-8080' : '如 443 或 8000-8080')"
                />
                <div class="fw-port-preset-row">
                  <button
                    v-for="p in CUSTOM_PORT_CHIPS"
                    :key="p"
                    type="button"
                    class="pill"
                    :class="{ 'is-active': !customForm.allowAllPorts && customForm.ports.trim() === p }"
                    @click="customForm.allowAllPorts = false; customForm.ports = p"
                  >
                    {{ p }}
                  </button>
                  <Checkbox
                    v-model="customForm.allowAllPorts"
                    @change="customForm.allowAllPorts && (customForm.ports = '')"
                  >
                    <span class="t-xs">{{ isEn ? 'All ports (high risk)' : '放行全部端口（高危）' }}</span>
                  </Checkbox>
                </div>
              </div>
            </div>

            <div class="field">
              <label for="fw-custom-desc" class="fw-lbl">{{ t.networkPage.description }}</label>
              <input id="fw-custom-desc" v-model="customForm.description" class="input" :placeholder="t.networkPage.descPlaceholder" />
            </div>

            <div v-if="customWideOpen" class="fw-banner fw-banner--danger" role="alert">
              <Icon icon="tabler:alert-triangle" width="16" height="16" class="shrink-0 mt-0.5" />
              <span class="t-xs">
                {{ isEn
                  ? `High risk: exposing ${customForm.cidr.trim()} to all ports opens every listening service on this subnet to the internet.`
                  : `高危提醒：来源 ${customForm.cidr.trim()} 叠加全部端口会暴露子网内所有监听服务，提交前将弹出二次确认。` }}
              </span>
            </div>

            <div class="fw-custom-foot">
              <span class="t-xs" :style="{ color: customError ? 'var(--destructive)' : 'var(--muted-foreground)' }">
                {{ customError || (isEn ? 'Dry-run checked before saving.' : '提交前自动执行 dry-run 预校验，零意外覆盖。') }}
              </span>
              <button
                type="button"
                class="btn btn--sm whitespace-nowrap"
                data-firewall-add-custom
                :disabled="busy || !!customError"
                @click="submitCustomRule()"
              >
                <span v-if="isActionBusy('add')" class="btn-spin" aria-hidden="true" />
                <Icon v-else icon="tabler:plus" width="14" height="14" />
                <span>{{ busyText('add', isEn ? 'Add to Rule List' : '添加到规则列表') }}</span>
              </button>
            </div>
          </div>
        </CollapsibleSection>
      </template>
    </div>

    <template #footer>
      <footer class="fw-foot">
        <span class="t-xs dim">
          {{ selectedList
            ? (isEn
                ? `ETag protected · ${ingressRules.length} ingress · ${egressRules.length} egress`
                : `ETag 防覆盖保护中 · 入站 ${ingressRules.length} 条 · 出站 ${egressRules.length} 条`)
            : '' }}
        </span>
        <button type="button" class="btn btn--sm" @click="closeDrawer()">{{ t.common.close }}</button>
      </footer>
    </template>
  </ModalDialog>
</template>

<style scoped>
.fw-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--card);
}
.fw-head__main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; }
.fw-head__title-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.fw-head__icon {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: var(--radius-md);
  background: var(--primary-soft); color: var(--primary); flex-shrink: 0;
}
.fw-head__title { margin: 0; font-size: 16px; line-height: 22px; font-weight: 600; }
.fw-head__sub { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.fw-head__actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.fw-close {
  display: inline-flex; align-items: center; justify-content: center;
  width: 32px; height: 32px; border: 0; border-radius: var(--radius-md);
  background: transparent; color: var(--muted-foreground); cursor: pointer;
}
.fw-close:hover { background: var(--muted); color: var(--foreground); }

.fw-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px 18px;
}
.fw-loading-bar {
  margin: -10px 0 -4px;
}

.fw-list-picker {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.fw-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  line-height: 18px;
}
.fw-banner--warn {
  border-color: color-mix(in srgb, var(--warning) 45%, var(--border));
  background: var(--warning-soft);
  color: var(--warning);
}
.fw-banner--danger {
  border-color: color-mix(in srgb, var(--destructive) 48%, var(--border));
  background: var(--danger-soft);
  color: var(--destructive);
}

/* 顶部高亮一键放行全通卡（琥珀高危警示风格，对齐 04-emerald-firewall-modal.png，不抢主 CTA） */
.allow-all-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 14px 16px;
  border-radius: var(--radius-lg);
  border: 1px solid color-mix(in srgb, var(--warning) 42%, var(--border));
  background: color-mix(in srgb, var(--warning-soft) 55%, var(--card));
}
.allow-all-card__main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 5px; }
.allow-all-card__head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.allow-all-card__icon {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; border-radius: var(--radius-md);
  background: var(--card); color: var(--warning); border: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  flex-shrink: 0;
}
.allow-all-card__title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--foreground);
}
.allow-all-card__badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 600;
  background: var(--card);
  color: var(--warning);
  border: 1px solid color-mix(in srgb, var(--warning) 35%, var(--border));
  white-space: nowrap;
}
.allow-all-card__desc {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--muted-foreground);
}
.fw-allow-all-btn {
  font-weight: 600;
}

.fw-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.fw-quick-ports {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.fw-port-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-control);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color var(--dur-fast), background var(--dur-fast), color var(--dur-fast);
}
.fw-port-chip:hover:not(:disabled) {
  border-color: var(--primary);
  background: var(--primary-soft);
  color: var(--primary);
}
.fw-port-chip.is-allowed {
  border-color: color-mix(in srgb, var(--success) 40%, var(--border));
  background: var(--success-soft);
  color: var(--success);
  opacity: 0.9;
  cursor: default;
}
.fw-port-chip:disabled:not(.is-allowed) { opacity: 0.45; cursor: not-allowed; }

/* 规则表格 */
.fw-table-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--card);
  overflow: hidden;
}
.fw-scroll {
  overflow-x: auto;
  max-height: 310px;
  overflow-y: auto;
}
.fw-thead {
  position: sticky;
  top: 0;
  z-index: 4;
  display: grid;
  align-items: center;
  background: var(--sticky-head-bg);
  border-bottom: 1px solid var(--border);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
}
.fw-th {
  position: relative;
  display: flex;
  align-items: center;
  height: 36px;
  padding: 0 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
}
.fw-th--right { justify-content: flex-end; }

.fw-row {
  display: grid;
  align-items: center;
  min-height: 44px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background var(--dur-fast);
}
.fw-row:last-child { border-bottom: 0; }
.fw-row:hover { background: var(--bg-hover); }
.fw-row--danger { background: color-mix(in srgb, var(--danger-soft) 55%, transparent); }

.fw-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  min-width: 0;
}
.fw-cell--actions {
  justify-content: flex-end;
  flex-wrap: nowrap;
  gap: 6px;
}

.fw-proto-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 600;
  background: var(--muted);
  color: var(--foreground);
  white-space: nowrap;
}
.fw-proto-chip.is-all {
  background: var(--warning-soft);
  color: var(--warning);
}

.fw-risk-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 600;
  background: var(--danger-soft);
  color: var(--destructive);
  white-space: nowrap;
  flex-shrink: 0;
}

.fw-edit-row {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-inset);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.fw-edit-grid {
  display: grid;
  gap: 10px 12px;
  grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
}
.fw-edit-grid > .field {
  min-width: 0;
}
.fw-edit-grid > .field--full {
  grid-column: 1 / -1;
}
.fw-edit-grid .input {
  min-width: 0;
  width: 100%;
}
.fw-port-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  width: 100%;
}
.fw-port-input-row > .input {
  flex: 1 1 0%;
  min-width: 0;
  width: 0;
}
.fw-port-input-row > :last-child {
  flex: 0 0 auto;
}
.fw-edit-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.fw-inline-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.fw-lbl { font-size: 12px; font-weight: 500; color: var(--muted-foreground); }

.fw-custom-form { display: flex; flex-direction: column; gap: 12px; }
.fw-custom-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}
.fw-port-preset-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.fw-custom-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.fw-mobile-list { display: flex; flex-direction: column; }
.fw-mcard {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fw-mcard:last-child { border-bottom: 0; }
.fw-mcard__top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.fw-mcard__foot { display: flex; align-items: center; gap: 8px; }

.fw-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 18px;
  border-top: 1px solid var(--border-subtle);
  background: var(--card);
}

@media (max-width: 767px) {
  .allow-all-card { flex-direction: column; align-items: stretch; }
  .fw-head { padding: 12px 14px; }
  .fw-body { padding: 12px 14px; }
  .fw-foot { padding: 10px 14px; }
}
</style>
