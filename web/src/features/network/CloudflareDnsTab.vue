<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  cloudflare,
  errorText,
  type CloudflareDnsRecordDTO,
  type CloudflareStatusDTO,
  type CloudflareZoneDTO
} from '@/api'
import { fmtDateTime, locale, t } from '@/i18n'
import { useStore } from '@/store'
import { mask } from '@/lib/mask'
import { evaluateCloudflareGuards } from '@/lib/wave2'
import { validateFqdnToken } from '@/lib/tagChips'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import MaskedText from '@/components/MaskedText.vue'
import DependencyChips from '@/components/cfsmx/DependencyChips.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const router = useRouter()
const { state, accountById, ask, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const status = ref<CloudflareStatusDTO | null>(null)
const statusLoading = ref(false)
const statusError = ref('')

const zones = ref<CloudflareZoneDTO[]>([])
const zonesLoading = ref(false)
const selectedZoneId = ref('')

const records = ref<CloudflareDnsRecordDTO[]>([])
const recordsLoading = ref(false)
const recordsError = ref('')
const filterType = ref('')
const filterName = ref('')

const guard = computed(() => evaluateCloudflareGuards(status.value, locale.value))
const writeLocked = computed(() => !guard.value.canWriteDns || !guard.value.canReadZones)
const readLocked = computed(() => !guard.value.canReadZones || !guard.value.canReadDns)

const goCfSettings = () => {
  void router.push({ path: '/settings', query: { section: 'cloudflare' } })
}

const zoneGroups = computed(() => [{
  label: isEn.value ? 'Cloudflare Zones' : '选择域名区域 (Zone)',
  options: zones.value.map(z => ({
    value: z.id,
    label: `${z.name} (${z.status || 'active'})`
  }))
}])

const typeFilterOptions = computed(() => [
  { value: '', label: isEn.value ? 'All' : '全部' },
  { value: 'A', label: 'A' },
  { value: 'AAAA', label: 'AAAA' },
  { value: 'CNAME', label: 'CNAME' },
  { value: 'TXT', label: 'TXT' }
])

const recordTypeOptions = [
  { value: 'A', label: 'A' },
  { value: 'AAAA', label: 'AAAA' },
  { value: 'CNAME', label: 'CNAME' },
  { value: 'TXT', label: 'TXT' }
]

const selectedZone = computed(() => zones.value.find(z => z.id === selectedZoneId.value) ?? null)

let recordsSeq = 0
async function loadRecords() {
  if (!selectedZoneId.value || readLocked.value) {
    records.value = []
    return
  }
  const seq = ++recordsSeq
  recordsLoading.value = true
  recordsError.value = ''
  try {
    const res = await cloudflare.records(selectedZoneId.value, {
      type: filterType.value || undefined,
      name: filterName.value.trim() || undefined
    })
    if (seq !== recordsSeq) return
    records.value = res.items ?? []
  } catch (err) {
    if (seq === recordsSeq) recordsError.value = errorText(err)
  } finally {
    if (seq === recordsSeq) recordsLoading.value = false
  }
}

async function loadZones() {
  if (!guard.value.canReadZones) {
    zones.value = []
    selectedZoneId.value = ''
    return
  }
  zonesLoading.value = true
  try {
    const res = await cloudflare.zones()
    zones.value = res.items ?? []
    const preferred = status.value?.defaultZoneId
    if (preferred && zones.value.some(z => z.id === preferred)) {
      selectedZoneId.value = preferred
    } else if (!zones.value.some(z => z.id === selectedZoneId.value)) {
      selectedZoneId.value = zones.value[0]?.id ?? ''
    }
    if (selectedZoneId.value && !readLocked.value) {
      await loadRecords()
    }
  } catch (err) {
    toastError(isEn.value ? 'Failed to load Cloudflare zones' : '拉取 Cloudflare Zone 列表失败', err)
  } finally {
    zonesLoading.value = false
  }
}

async function loadAll() {
  if (statusLoading.value) return
  statusLoading.value = true
  statusError.value = ''
  try {
    status.value = await cloudflare.status()
    if (guard.value.canReadZones) {
      await loadZones()
    } else {
      zones.value = []
      records.value = []
    }
  } catch (err) {
    statusError.value = errorText(err)
  } finally {
    statusLoading.value = false
  }
}

watch(selectedZoneId, (next, prev) => {
  if (prev && next !== prev) {
    // 切换 Zone 时立刻清空上一个 Zone 的记录、筛选词、报错与弹窗，杜绝跨 Zone 残留
    recordsSeq++
    records.value = []
    recordsError.value = ''
    filterName.value = ''
    editorOpen.value = false
    editingRecordId.value = null
  }
  if (selectedZoneId.value && !readLocked.value) void loadRecords()
})

watch(filterType, () => {
  if (selectedZoneId.value && !readLocked.value) void loadRecords()
})

/* ---------- 单层右侧 Sheet：新建 / 编辑 DNS 记录 ---------- */

const editorOpen = ref(false)
const editingRecordId = ref<string | null>(null)
const savingRecord = ref(false)
const recordForm = reactive({
  type: 'A',
  name: '',
  content: '',
  ttl: 1,
  proxied: false
})

const supportsProxy = computed(() => ['A', 'AAAA', 'CNAME'].includes(recordForm.type))
watch(() => recordForm.type, (tp) => {
  if (!['A', 'AAAA', 'CNAME'].includes(tp)) recordForm.proxied = false
})
watch(() => recordForm.proxied, (on) => {
  if (on) recordForm.ttl = 1
})

function openCreateRecord() {
  if (writeLocked.value || !selectedZoneId.value) return
  editingRecordId.value = null
  Object.assign(recordForm, {
    type: 'A',
    name: selectedZone.value ? `.${selectedZone.value.name}`.replace(/^\./, '') : '',
    content: '',
    ttl: 1,
    proxied: false
  })
  editorOpen.value = true
}

function openEditRecord(rec: CloudflareDnsRecordDTO) {
  if (writeLocked.value) return
  editingRecordId.value = rec.id
  Object.assign(recordForm, {
    type: rec.type,
    name: rec.name,
    content: rec.content,
    ttl: rec.ttl || 1,
    proxied: Boolean(rec.proxied)
  })
  editorOpen.value = true
}

async function submitRecord() {
  if (!selectedZoneId.value || writeLocked.value || savingRecord.value) return
  if (!recordForm.name.trim() || !recordForm.content.trim()) {
    toast({
      tone: 'warning',
      title: isEn.value ? 'Record name and content are required' : '请填写记录名称与解析目标值'
    })
    return
  }
  savingRecord.value = true
  try {
    const payload = {
      type: recordForm.type,
      name: recordForm.name.trim(),
      content: recordForm.content.trim(),
      ttl: recordForm.proxied ? 1 : Number(recordForm.ttl) || 1,
      proxied: supportsProxy.value ? recordForm.proxied : false
    }
    if (editingRecordId.value) {
      await cloudflare.updateRecord(selectedZoneId.value, editingRecordId.value, payload)
      toast({ tone: 'success', title: isEn.value ? 'DNS record updated' : 'DNS 记录已更新' })
    } else {
      await cloudflare.createRecord(selectedZoneId.value, payload)
      toast({ tone: 'success', title: isEn.value ? 'DNS record created' : 'DNS 记录已创建' })
    }
    editorOpen.value = false
    await loadRecords()
  } catch (err) {
    toastError(isEn.value ? 'Failed to save DNS record' : '保存 DNS 记录失败', err)
  } finally {
    savingRecord.value = false
  }
}

function shownContent(value: string, type?: string): string {
  if (!state.privacyMode || !value) return value
  return mask(value, !type || type === 'A' || type === 'AAAA' ? 'ip' : 'ocid')
}

function askDeleteRecord(rec: CloudflareDnsRecordDTO) {
  if (writeLocked.value || !selectedZoneId.value) return
  const zoneId = selectedZoneId.value
  const shownVal = shownContent(rec.content, rec.type)
  ask({
    level: 2,
    title: isEn.value ? `Delete DNS record ${rec.name}` : `删除 DNS 记录 ${rec.name}`,
    body: isEn.value
      ? `Deletes ${rec.type} record ${rec.name} → ${shownVal} from Cloudflare immediately after countdown.`
      : `将从 Cloudflare 删除 ${rec.type} 记录（${rec.name} → ${shownVal}），依赖该域名的访问会受影响。`,
    target: `${rec.type} ${rec.name} → ${shownVal}`,
    okLabel: isEn.value ? 'Delete record' : '删除记录',
    onConfirm: async () => {
      try {
        await cloudflare.deleteRecord(zoneId, rec.id)
        toast({ tone: 'success', title: isEn.value ? 'DNS record deleted' : 'DNS 记录已删除' })
        await loadRecords()
      } catch (err) {
        toastError(isEn.value ? 'Failed to delete DNS record' : '删除 DNS 记录失败', err)
      }
    }
  })
}

/* ---------- 单层右侧 Sheet：一键同步实例 IP 到 DNS ---------- */

const syncOpen = ref(false)
const syncingDns = ref(false)
const syncForm = reactive({
  instanceId: '',
  ipVersion: 'ipv4' as 'ipv4' | 'ipv6',
  ip: '',
  recordName: '',
  zoneId: '',
  proxied: false,
  ttl: 1
})

const eligibleInstances = computed(() =>
  state.instances.filter(i => i.state !== 'TERMINATED' && (i.publicIp !== '—' || i.ipv6.length > 0))
)

const instanceGroups = computed(() => [{
  label: isEn.value ? 'Instances with Public IP' : '选择带公网 IP 的实例',
  options: eligibleInstances.value.map(i => {
    const acc = accountById(i.accountId)
    const rawIp = i.publicIp !== '—' ? i.publicIp : (i.ipv6[0] || '')
    const displayIp = rawIp ? (state.privacyMode ? mask(rawIp, 'ip') : rawIp) : '—'
    return {
      value: i.id,
      label: `${acc.code} · ${i.name} (${displayIp})`
    }
  })
}])

function pickInstanceForSync(id: string) {
  syncForm.instanceId = id
  const inst = eligibleInstances.value.find(i => i.id === id)
  if (!inst) {
    syncForm.ip = ''
    return
  }
  if (syncForm.ipVersion === 'ipv6') {
    if (inst.ipv6.length > 0) {
      syncForm.ip = inst.ipv6[0] ?? ''
    } else if (inst.publicIp && inst.publicIp !== '—') {
      syncForm.ipVersion = 'ipv4'
      syncForm.ip = inst.publicIp
    } else {
      syncForm.ip = ''
    }
  } else if (inst.publicIp && inst.publicIp !== '—') {
    syncForm.ip = inst.publicIp
  } else if (inst.ipv6.length > 0) {
    syncForm.ipVersion = 'ipv6'
    syncForm.ip = inst.ipv6[0] ?? ''
  } else {
    syncForm.ip = ''
  }
}

watch(() => syncForm.ipVersion, (ver) => {
  const inst = eligibleInstances.value.find(i => i.id === syncForm.instanceId)
  if (!inst) {
    syncForm.ip = ''
    return
  }
  if (ver === 'ipv4') {
    syncForm.ip = inst.publicIp && inst.publicIp !== '—' ? inst.publicIp : ''
  } else {
    syncForm.ip = inst.ipv6[0] ?? ''
  }
})

function openSyncDrawer() {
  if (writeLocked.value) return
  syncForm.instanceId = ''
  syncForm.ipVersion = 'ipv4'
  syncForm.ip = ''
  syncForm.recordName = ''
  syncForm.zoneId = selectedZoneId.value || status.value?.defaultZoneId || ''
  syncForm.proxied = false
  syncForm.ttl = 1
  if (eligibleInstances.value.length > 0) {
    pickInstanceForSync(eligibleInstances.value[0]!.id)
  }
  syncOpen.value = true
}

async function submitSyncDns() {
  if (syncingDns.value) return
  if (!validateFqdnToken(syncForm.recordName.trim())) {
    toast({
      tone: 'warning',
      title: isEn.value ? 'Enter a valid FQDN record name' : '请输入合法的完整域名（FQDN）'
    })
    return
  }
  if (!syncForm.ip.trim()) {
    toast({ tone: 'warning', title: isEn.value ? 'Target IP is required' : '请填写或选择目标 IP 地址' })
    return
  }
  syncingDns.value = true
  try {
    await cloudflare.syncDns({
      recordName: syncForm.recordName.trim(),
      ip: syncForm.ip.trim(),
      ipVersion: syncForm.ipVersion,
      zoneId: syncForm.zoneId || undefined,
      proxied: syncForm.proxied,
      ttl: syncForm.proxied ? 1 : Number(syncForm.ttl) || 1
    })
    toast({
      tone: 'success',
      title: isEn.value ? 'Instance IP synced to Cloudflare DNS' : '已将实例 IP 同步至 Cloudflare DNS',
      body: `${syncForm.recordName.trim()} → ${shownContent(syncForm.ip.trim())}`
    })
    syncOpen.value = false
    if (selectedZoneId.value) await loadRecords()
  } catch (err) {
    toastError(isEn.value ? 'DNS sync failed' : 'Cloudflare DNS 同步失败', err)
  } finally {
    syncingDns.value = false
  }
}

const fmtModified = (iso?: string) => {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : fmtDateTime(d).replace(/\//g, '-')
}

onMounted(() => { void loadAll() })
</script>

<template>
  <div class="space-y-4">
    <!-- 前置权限芯片栏 -->
    <section class="card card-pad space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <Icon icon="tabler:world-bolt" width="18" height="18" class="text-primary" />
          <span>Cloudflare DNS</span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="btn btn--sm" :disabled="statusLoading || zonesLoading" @click="loadAll">
            <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': statusLoading || zonesLoading }" />
            <span>{{ (statusLoading || zonesLoading) ? (isEn ? 'Refreshing…' : '刷新中…') : t.common.refresh }}</span>
          </button>
          <button type="button" class="btn btn--sm" @click="goCfSettings">
            <Icon icon="tabler:cloud-lock" width="14" height="14" />
            <span>{{ isEn ? 'CF Credentials' : 'Cloudflare 凭据设置' }}</span>
          </button>
        </div>
      </div>

      <DependencyChips :items="guard.chips" />

      <p v-if="statusError" role="alert" class="m-0 text-xs text-destructive">
        {{ statusError }}
      </p>
    </section>

    <!-- 读权限未就绪时在主体展示单一显性前置门禁区（零双锁套娃）；读通写缺时在操作栏单点锁定 -->
    <SectionCard
      :title="selectedZone ? `${selectedZone.name} · DNS` : (isEn ? 'DNS Records' : 'DNS 解析记录')"
      :note="isEn ? 'Zone switch, record CRUD, and one-click instance IP sync' : '支持 Zone 切换、记录增删改、延迟撤回删除与实例 IP 一键同步'"
    >
      <template v-if="!readLocked" #action>
        <LockedControlGuard
          :locked="writeLocked"
          :block="false"
          :visible-reason="false"
          :reason="guard.dnsLockReason"
          :action-label="isEn ? 'Go to Cloudflare Credentials' : '前往补齐写权限'"
          :action="goCfSettings"
        >
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" class="btn btn--sm" @click="openSyncDrawer">
              <Icon icon="tabler:transfer" width="14" height="14" />
              <span>{{ isEn ? 'Sync Instance IP' : '同步实例 IP' }}</span>
            </button>
            <button
              type="button"
              class="btn btn--sm"
              :class="writeLocked ? '' : 'btn--primary'"
              :disabled="!selectedZoneId"
              @click="openCreateRecord"
            >
              <Icon icon="tabler:plus" width="14" height="14" />
              <span>{{ isEn ? 'New Record' : '新建记录' }}</span>
            </button>
          </div>
        </LockedControlGuard>
      </template>

      <div v-if="readLocked" class="p-5 sm:p-6">
        <div
          data-cf-dns-gate
          class="flex flex-col items-center justify-center gap-3 rounded-xl border border-warning/35 bg-warning/8 px-5 py-7 text-center"
        >
          <span class="inline-flex size-10 items-center justify-center rounded-xl bg-warning/15 text-warning">
            <Icon icon="tabler:lock" width="20" height="20" />
          </span>
          <div class="max-w-lg space-y-1">
            <p class="m-0 text-sm font-semibold text-foreground">
              {{ guard.configured
                ? (isEn ? 'Cloudflare DNS Permissions Incomplete' : 'Cloudflare DNS 所需权限尚未就绪')
                : (isEn ? 'Cloudflare Primary Credential Not Configured' : '尚未配置 Cloudflare 主凭据') }}
            </p>
            <p class="m-0 text-xs leading-5 text-muted-foreground">
              {{ guard.dnsLockReason }}
            </p>
          </div>
          <button type="button" class="btn btn--sm btn--primary" @click="goCfSettings">
            <Icon icon="tabler:cloud-lock" width="15" height="15" />
            <span>{{ isEn ? 'Go to Cloudflare Credentials' : '前往 Cloudflare 凭据设置' }}</span>
            <Icon icon="tabler:arrow-up-right" width="13" height="13" aria-hidden="true" />
          </button>
        </div>
      </div>

      <template v-else>
        <!-- Zone 切换与筛选栏 -->
        <div class="flex flex-wrap items-center gap-2.5 border-b border-border px-4 py-3 sm:px-5">
          <div class="min-w-[200px]">
            <SelectMenu
              v-model="selectedZoneId"
              :groups="zoneGroups"
              :min-width="210"
              :placeholder="zonesLoading ? t.common.loading : (isEn ? 'Select Zone' : '选择 Zone')"
              :aria-label="isEn ? 'Cloudflare Zone' : 'Cloudflare 区域'"
            />
          </div>
          <SegmentedControl
            :model-value="filterType"
            :options="typeFilterOptions"
            size="sm"
            :aria-label="isEn ? 'Filter by record type' : '按记录类型筛选'"
            @update:model-value="v => filterType = String(v)"
          />
          <div class="flex min-w-[180px] flex-1 items-center gap-1.5">
            <input
              v-model="filterName"
              type="search"
              class="input h-8 w-full max-w-[260px] text-xs"
              :placeholder="isEn ? 'Filter by record name…' : '按域名关键词筛选…'"
              @keydown.enter.prevent="loadRecords"
            >
            <button type="button" class="btn btn--xs" :disabled="recordsLoading" @click="loadRecords">
              <span v-if="recordsLoading" class="btn-spin" aria-hidden="true" />
              <span>{{ recordsLoading ? (isEn ? 'Filtering…' : '查询中…') : (isEn ? 'Filter' : '查询') }}</span>
            </button>
          </div>
        </div>

        <p v-if="recordsError" role="alert" class="m-4 rounded-lg border border-destructive/35 bg-destructive/10 p-3 text-xs text-destructive">
          {{ recordsError }}
        </p>

        <SkeletonRows v-if="recordsLoading && records.length === 0" :rows="4" />
        <EmptyState
          v-else-if="records.length === 0"
          :title="isEn ? 'No DNS records found' : '当前区域暂无匹配 DNS 记录'"
          :sub="isEn ? 'Create a record or sync an OCI instance IP directly.' : '可点击右上角新建记录，或一键将实例公网 IP 同步到 Cloudflare。'"
        />

        <template v-else>
          <!-- 桌面表格 -->
          <div class="hidden md:block">
            <div class="table-scroll">
              <div class="table-scroll__inner" style="min-width: 780px">
                <div class="cf-head">
                  <span>{{ isEn ? 'Type' : '类型' }}</span>
                  <span>{{ isEn ? 'Name' : '记录名称' }}</span>
                  <span>{{ isEn ? 'Content' : '解析目标' }}</span>
                  <span class="num-col">TTL</span>
                  <span>{{ isEn ? 'Proxy' : '代理' }}</span>
                  <span>{{ isEn ? 'Modified' : '更新时间' }}</span>
                  <span class="num-col">{{ isEn ? 'Actions' : '操作' }}</span>
                </div>
                <div v-for="rec in records" :key="rec.id" class="cf-row">
                  <span class="mono inline-flex w-fit rounded bg-muted px-1.5 py-0.5 text-xs font-semibold">{{ rec.type }}</span>
                  <span class="mono truncate text-xs font-medium" :title="rec.name">{{ rec.name }}</span>
                  <span class="mono truncate text-xs text-muted-foreground" :title="rec.content">
                    <MaskedText :value="rec.content" :kind="rec.type === 'A' || rec.type === 'AAAA' ? 'ip' : 'ocid'" copyable />
                  </span>
                  <span class="mono num-col text-xs text-muted-foreground tabular-nums">
                    {{ rec.ttl === 1 ? 'Auto' : `${rec.ttl}s` }}
                  </span>
                  <span class="text-xs">
                    <span
                      class="rounded px-1.5 py-0.5 text-xs font-medium"
                      :class="rec.proxied
                        ? 'bg-warning/15 text-warning'
                        : 'bg-muted text-muted-foreground'"
                    >
                      {{ rec.proxied ? (isEn ? 'Proxied' : '已代理') : 'DNS Only' }}
                    </span>
                  </span>
                  <span class="mono text-xs text-muted-foreground tabular-nums">{{ fmtModified(rec.modifiedOn) }}</span>
                  <span class="flex items-center justify-end gap-1.5">
                    <LockedControlGuard
                      :locked="writeLocked"
                      :block="false"
                      :visible-reason="false"
                      :reason="guard.dnsLockReason"
                    >
                      <div class="flex items-center gap-1.5">
                        <button type="button" class="btn btn--xs" @click="openEditRecord(rec)">
                          {{ isEn ? 'Edit' : '编辑' }}
                        </button>
                        <button type="button" class="btn btn--xs btn--danger" @click="askDeleteRecord(rec)">
                          {{ t.common.delete }}
                        </button>
                      </div>
                    </LockedControlGuard>
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- 移动摘要卡（320px/390px 零横向溢出） -->
          <div class="divide-y divide-border md:hidden">
            <div v-for="rec in records" :key="rec.id" class="space-y-2 p-3.5">
              <div class="flex items-center justify-between gap-2">
                <span class="mono rounded bg-muted px-1.5 py-0.5 text-xs font-semibold">{{ rec.type }}</span>
                <span class="mono text-xs text-muted-foreground tabular-nums">TTL {{ rec.ttl === 1 ? 'Auto' : `${rec.ttl}s` }}</span>
              </div>
              <div class="mono text-xs font-semibold break-all">{{ rec.name }}</div>
              <div class="mono text-xs text-muted-foreground break-all">
                <MaskedText :value="rec.content" :kind="rec.type === 'A' || rec.type === 'AAAA' ? 'ip' : 'ocid'" copyable />
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span class="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  {{ rec.proxied ? (isEn ? 'Proxied' : 'Cloudflare 代理') : 'DNS Only' }}
                </span>
                <LockedControlGuard
                  :locked="writeLocked"
                  :block="false"
                  :visible-reason="false"
                  :reason="guard.dnsLockReason"
                >
                  <div class="flex items-center gap-2">
                    <button type="button" class="btn btn--sm" @click="openEditRecord(rec)">
                      {{ isEn ? 'Edit' : '编辑' }}
                    </button>
                    <button type="button" class="btn btn--sm btn--danger" @click="askDeleteRecord(rec)">
                      {{ t.common.delete }}
                    </button>
                  </div>
                </LockedControlGuard>
              </div>
            </div>
          </div>
        </template>
      </template>
    </SectionCard>

    <!-- 单层右侧 Sheet：新建 / 编辑 DNS 记录 -->
    <ModalDialog
      v-if="editorOpen"
      size="md"
      :title="editingRecordId ? (isEn ? 'Edit DNS Record' : '编辑 DNS 记录') : (isEn ? 'New DNS Record' : '新建 DNS 记录')"
      @close="editorOpen = false"
    >

        <template #header><header class="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 class="m-0 text-base font-semibold">
              {{ editingRecordId ? (isEn ? 'Edit DNS Record' : '编辑 DNS 记录') : (isEn ? 'New DNS Record' : '新建 DNS 记录') }}
            </h2>
            <p class="mt-0.5 mb-0 text-xs text-muted-foreground">{{ selectedZone?.name || selectedZoneId }}</p>
          </div>
          <button type="button" class="icon-btn" :aria-label="t.common.close" @click="editorOpen = false">
            <Icon icon="tabler:x" width="16" height="16" />
          </button>
        </header></template>

        <form id="modal-submitRecord" class="flex flex-1 flex-col gap-4" @submit.prevent="submitRecord">
          <div class="space-y-4">
            <div class="field">
              <label>{{ isEn ? 'Record Type' : '记录类型' }}</label>
              <SegmentedControl
                :model-value="recordForm.type"
                :options="recordTypeOptions"
                :aria-label="isEn ? 'Record type' : '记录类型'"
                @update:model-value="v => recordForm.type = String(v)"
              />
            </div>

            <div class="field">
              <label for="cf-rec-name">{{ isEn ? 'Name (FQDN)' : '记录名称（FQDN）' }}</label>
              <input
                id="cf-rec-name"
                v-model="recordForm.name"
                type="text"
                class="input mono w-full"
                placeholder="node-a.example.com"
                required
              >
            </div>

            <div class="field">
              <label for="cf-rec-content">{{ isEn ? 'Content / Target' : '记录值 / 目标 IP' }}</label>
              <input
                id="cf-rec-content"
                v-model="recordForm.content"
                type="text"
                class="input mono w-full"
                :placeholder="recordForm.type === 'AAAA' ? '2001:db8::1' : '203.0.113.10'"
                required
              >
            </div>

            <div v-if="supportsProxy" class="rounded-xl border border-border bg-muted/40 px-3.5 py-2.5">
              <Checkbox v-model="recordForm.proxied" align="start" class="w-full">
                <span class="block text-xs font-semibold">{{ isEn ? 'Cloudflare Proxy (Orange Cloud)' : '开启 Cloudflare 代理（橙云）' }}</span>
                <span class="block text-xs text-muted-foreground">{{ isEn ? 'Proxied records lock TTL to Auto.' : '开启代理后 TTL 自动锁定为 Auto。' }}</span>
              </Checkbox>
            </div>

            <div class="field">
              <label for="cf-rec-ttl">TTL</label>
              <LockedControlGuard
                :locked="recordForm.proxied"
                :reason="isEn ? 'TTL is forced to Auto while Cloudflare Proxy is enabled.' : '开启 Cloudflare 代理时 TTL 强制锁定为 Auto。'"
              >
                <input
                  id="cf-rec-ttl"
                  v-model.number="recordForm.ttl"
                  type="number"
                  min="1"
                  max="86400"
                  class="input mono w-full tabular-nums"
                >
              </LockedControlGuard>
              <p class="field-help">
                {{ isEn ? '1 means Auto TTL. Non-proxied records accept 60–86400s.' : '1 代表 Auto 自动 TTL；非代理记录可填 60–86400 秒。' }}
              </p>
            </div>
          </div>
      </form>
      <template #footer>
        <footer class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
            <button type="button" class="btn" @click="editorOpen = false">{{ t.common.cancel }}</button>
            <button form="modal-submitRecord" type="submit" class="btn btn--primary" :disabled="savingRecord">
              <span v-if="savingRecord" class="btn-spin" aria-hidden="true" />
              <span>{{ savingRecord ? t.common.saving : t.common.save }}</span>
            </button>
          </footer>
      </template>
      </ModalDialog>

    <!-- 单层右侧 Sheet：一键同步实例 IP 到 Cloudflare DNS -->
    <ModalDialog
      v-if="syncOpen"
      size="md"
      :title="isEn ? 'Sync Instance IP to Cloudflare DNS' : '一键同步实例 IP 到 Cloudflare DNS'"
      @close="syncOpen = false"
    >

        <template #header><header class="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 class="m-0 text-base font-semibold">{{ isEn ? 'Sync Instance IP to DNS' : '一键同步实例 IP 到 DNS' }}</h2>
            <p class="mt-0.5 mb-0 text-xs text-muted-foreground">
              {{ isEn ? 'Upserts A / AAAA record via POST /api/cloudflare/dns/sync.' : '自动创建或更新目标域名的 A / AAAA 解析记录。' }}
            </p>
          </div>
          <button type="button" class="icon-btn" :aria-label="t.common.close" @click="syncOpen = false">
            <Icon icon="tabler:x" width="16" height="16" />
          </button>
        </header></template>

        <form id="modal-submitSyncDns" class="flex flex-1 flex-col gap-4" @submit.prevent="submitSyncDns">
          <div class="space-y-4">
            <div v-if="eligibleInstances.length > 0" class="field">
              <label>{{ isEn ? 'Source Instance' : '快速选取 OCI 实例' }}</label>
              <SelectMenu
                :model-value="syncForm.instanceId"
                :groups="instanceGroups"
                :min-width="260"
                :aria-label="isEn ? 'Source instance' : '来源实例'"
                @update:model-value="v => pickInstanceForSync(String(v))"
              />
            </div>

            <div class="field">
              <label>{{ isEn ? 'IP Version' : 'IP 协议族' }}</label>
              <SegmentedControl
                :model-value="syncForm.ipVersion"
                :options="[{ value: 'ipv4', label: 'IPv4 (A)' }, { value: 'ipv6', label: 'IPv6 (AAAA)' }]"
                :aria-label="isEn ? 'IP version' : 'IP 协议族'"
                @update:model-value="v => syncForm.ipVersion = String(v) as 'ipv4' | 'ipv6'"
              />
            </div>

            <div class="field">
              <label for="cf-sync-ip">{{ isEn ? 'IP Address' : '目标 IP 地址' }}</label>
              <input id="cf-sync-ip" v-model="syncForm.ip" type="text" class="input mono w-full" placeholder="203.0.113.10" required>
            </div>

            <div class="field">
              <label for="cf-sync-fqdn">{{ isEn ? 'DNS Record FQDN' : '目标完整域名（FQDN）' }}</label>
              <input id="cf-sync-fqdn" v-model="syncForm.recordName" type="text" class="input mono w-full" placeholder="node-a.example.com" required>
            </div>

            <div v-if="zones.length > 0" class="field">
              <label>{{ isEn ? 'Zone (Optional)' : '目标 Zone（可选，默认自动匹配）' }}</label>
              <SelectMenu v-model="syncForm.zoneId" :groups="zoneGroups" :min-width="260" :aria-label="isEn ? 'Zone' : '区域'" />
            </div>

            <div class="rounded-xl border border-border bg-muted/40 px-3.5 py-2.5">
              <Checkbox v-model="syncForm.proxied" class="w-full">
                <span class="text-xs font-medium">{{ isEn ? 'Enable Cloudflare Proxy' : '开启 Cloudflare 代理（橙云）' }}</span>
              </Checkbox>
            </div>
          </div>
      </form>
      <template #footer>
        <footer class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
            <button type="button" class="btn" @click="syncOpen = false">{{ t.common.cancel }}</button>
            <button form="modal-submitSyncDns" type="submit" class="btn btn--primary" :disabled="syncingDns">
              <span v-if="syncingDns" class="btn-spin" aria-hidden="true" />
              <span>{{ syncingDns ? (isEn ? 'Syncing…' : '同步中…') : (isEn ? 'Sync DNS Now' : '立即同步 DNS') }}</span>
            </button>
          </footer>
      </template>
      </ModalDialog>
  </div>
</template>

<style scoped>
.cf-head, .cf-row {
  display: grid;
  align-items: center;
  gap: 12px;
  padding: 0 20px;
  grid-template-columns: 70px minmax(170px, 1.3fr) minmax(160px, 1.2fr) 68px 84px 132px 136px;
}
.cf-head {
  height: 36px;
  background: var(--bg-inset);
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  color: var(--muted-foreground);
}
.cf-row {
  min-height: 46px;
  border-bottom: 1px solid var(--border-subtle);
}
.cf-row:hover {
  background: var(--bg-hover);
}
</style>
