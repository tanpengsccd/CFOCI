<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, reactive, ref, watch } from 'vue'
import { hunt as huntApi, type CreateHuntInput } from '@/api'
import { locale, t } from '@/i18n'
import { getScopedAccounts, getDefaultScopedRegion, scopeKey } from '@/lib/accountScope'
import { useStore } from '@/store'
import { acctColor } from '@/lib/format'
import { markHuntDirty } from '@/composables/usePageCache'
import {
  applySafeFormTemplate,
  clearFormTemplate,
  dedupeTemplateName,
  loadFormTemplate,
  saveFormTemplate
} from '@/lib/formTemplate'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import FormTemplateBanner from '@/components/cfsmx/FormTemplateBanner.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const props = withDefaults(defineProps<{
  existingNames?: string[]
}>(), {
  existingNames: () => []
})

const emit = defineEmits<{
  close: []
  created: []
}>()

const { state, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const activeAccounts = computed(() => state.accounts.filter(a => a.status === 'ok'))

function buildDefaults() {
  return {
    namePrefix: 'arm-hunt',
    shape: 'VM.Standard.A1.Flex',
    ocpus: 4,
    memoryInGbs: 24,
    bootVolumeGb: 50,
    vpu: 10,
    targetCount: 1,
    intervalSeconds: 60,
    maxAttempts: 0,
    expiresInHours: 168,
    precheckCapacity: true,
    autoCreateNetwork: true,
    assignPublicIp: true,
    enableIpv6: false,
    imageId: '',
    sshPublicKey: ''
  }
}

const form = reactive(buildDefaults())
const selectedAccountIds = ref<string[]>([])
const scopedIds = computed(() => getScopedAccounts(activeAccounts.value, state).map(a => a.id))
const filtered = computed(() => state.regionFilter.size > 0 || scopedIds.value.length < activeAccounts.value.length)
watch(() => scopeKey(activeAccounts.value, state), () => { selectedAccountIds.value = [...scopedIds.value] })
const submitting = ref(false)
const templateApplied = ref(false)

const targetCountMode = ref<'1' | '2' | '3' | '4' | 'custom'>('1')
const intervalMode = ref<'60' | '120' | '300' | 'custom'>('60')

const TARGET_OPTIONS = computed(() => [
  { value: '1', label: isEn.value ? '1 VM' : '1 台' },
  { value: '2', label: isEn.value ? '2 VMs' : '2 台' },
  { value: '3', label: isEn.value ? '3 VMs' : '3 台' },
  { value: '4', label: isEn.value ? '4 VMs' : '4 台' },
  { value: 'custom', label: isEn.value ? 'Custom' : '自定义' }
])

const INTERVAL_OPTIONS = computed(() => [
  { value: '60', label: isEn.value ? '60s' : '60 秒' },
  { value: '120', label: isEn.value ? '120s' : '120 秒' },
  { value: '300', label: isEn.value ? '300s' : '300 秒' },
  { value: 'custom', label: isEn.value ? 'Custom' : '自定义' }
])

const VPU_OPTIONS = computed(() => [
  { value: 10, label: isEn.value ? '10 Balanced' : '10 平衡' },
  { value: 20, label: isEn.value ? '20 High Perf' : '20 高性能' }
])

function pickTargetMode(v: string | number | boolean) {
  const s = String(v) as '1' | '2' | '3' | '4' | 'custom'
  targetCountMode.value = s
  if (s !== 'custom') form.targetCount = Number(s)
  else if (form.targetCount <= 4) form.targetCount = 5
}

function pickIntervalMode(v: string | number | boolean) {
  const s = String(v) as '60' | '120' | '300' | 'custom'
  intervalMode.value = s
  if (s !== 'custom') form.intervalSeconds = Number(s)
  else if (form.intervalSeconds < 60) form.intervalSeconds = 90
}

function initFromTemplate() {
  const defaults = buildDefaults()
  const stored = loadFormTemplate<Record<string, unknown>>('batch_hunt')
  const { values, applied } = applySafeFormTemplate({
    defaults,
    saved: stored?.data as Partial<typeof defaults> | undefined,
    forceEmptyKeys: ['sshPublicKey', 'imageId'],
    safeSwitchDefaults: {
      precheckCapacity: true,
      autoCreateNetwork: true,
      assignPublicIp: true,
      enableIpv6: false
    },
    adaptContext: (merged, saved) => {
      const savedPrefix = typeof saved.namePrefix === 'string' ? saved.namePrefix : ''
      const nextPrefix = savedPrefix
        ? dedupeTemplateName(savedPrefix, props.existingNames, { mode: 'suffix', fallbackPrefix: 'arm-hunt' })
        : defaults.namePrefix
      const savedVpu = Number(merged.vpu)
      return {
        namePrefix: nextPrefix,
        targetCount: 1,
        vpu: [10, 20].includes(savedVpu) ? savedVpu : 10,
        intervalSeconds: Math.max(60, Math.round(Number(merged.intervalSeconds) || 60))
      }
    }
  })
  Object.assign(form, values)
  selectedAccountIds.value = [...scopedIds.value]
  templateApplied.value = applied
  if ([60, 120, 300].includes(form.intervalSeconds)) {
    intervalMode.value = String(form.intervalSeconds) as '60' | '120' | '300'
  } else {
    intervalMode.value = 'custom'
  }
}

initFromTemplate()

function resetTemplate() {
  clearFormTemplate('batch_hunt')
  templateApplied.value = false
  Object.assign(form, buildDefaults())
  targetCountMode.value = '1'
  intervalMode.value = '60'
  selectedAccountIds.value = [...scopedIds.value]
}

const shapePresets = [
  { label: 'ARM 4C / 24G', shape: 'VM.Standard.A1.Flex', ocpus: 4, mem: 24 },
  { label: 'ARM 2C / 12G', shape: 'VM.Standard.A1.Flex', ocpus: 2, mem: 12 },
  { label: 'AMD Micro 1/8C', shape: 'VM.Standard.E2.1.Micro', ocpus: 1, mem: 1 }
]

function applyPreset(p: { shape: string; ocpus: number; mem: number }) {
  form.shape = p.shape
  form.ocpus = p.ocpus
  form.memoryInGbs = p.mem
}

// 切换 ARM / AMD 规格时清空不兼容的自定义镜像 OCID，防止将 ARM 镜像带入 AMD 抢机任务
watch(() => form.shape, (next, prev) => {
  if (!prev || next === prev) return
  const prevArm = prev.includes('A1.')
  const nextArm = next.includes('A1.')
  if (prevArm !== nextArm && form.imageId) {
    form.imageId = ''
  }
})

function toggleAccount(id: string) {
  if (selectedAccountIds.value.includes(id)) {
    selectedAccountIds.value = selectedAccountIds.value.filter(x => x !== id)
  } else {
    selectedAccountIds.value = [...selectedAccountIds.value, id]
  }
}

function selectAllAccounts() {
  selectedAccountIds.value = activeAccounts.value.map(a => a.id)
}

function clearAccounts() {
  selectedAccountIds.value = []
}

const canSubmit = computed(() =>
  selectedAccountIds.value.length > 0 &&
  form.namePrefix.trim().length > 0 &&
  form.shape.trim().length > 0 &&
  form.intervalSeconds >= 60 &&
  form.targetCount >= 1 &&
  form.targetCount <= 20
)

async function submitBatch() {
  if (!canSubmit.value) return
  submitting.value = true
  try {
    const targetCount = Math.max(1, Math.min(20, Math.round(form.targetCount)))
    const items: CreateHuntInput[] = selectedAccountIds.value.map((accountId) => {
      const acc = state.accounts.find(a => a.id === accountId)
      const code = (acc?.code || 'oci').toLowerCase()
      const displayName = `${form.namePrefix.trim()}-${code}`
      return {
        accountId,
        region: getDefaultScopedRegion(acc?.regions ?? [], state) || undefined,
        name: displayName,
        displayName,
        targetCount,
        shape: form.shape.trim(),
        ocpus: form.ocpus,
        memoryInGbs: form.memoryInGbs,
        bootVolumeGb: form.bootVolumeGb,
        vpu: form.vpu,
        intervalSeconds: Math.max(60, Math.round(form.intervalSeconds)),
        precheckCapacity: form.precheckCapacity,
        ...(form.maxAttempts > 0 ? { maxAttempts: Math.round(form.maxAttempts) } : {}),
        ...(form.expiresInHours > 0 ? { expiresInHours: Math.round(form.expiresInHours) } : {}),
        imageId: form.imageId.trim(),
        autoCreateNetwork: form.autoCreateNetwork,
        assignPublicIp: form.assignPublicIp,
        enableIpv6: form.enableIpv6,
        ...(form.sshPublicKey.trim() ? { sshPublicKey: form.sshPublicKey.trim() } : {})
      }
    })

    const res = await huntApi.batchCreate(items)
    const createdList = res.items ?? res.tasks ?? res.created ?? []
    const errList = res.errors ?? []
    const okCount = createdList.length || Math.max(0, items.length - errList.length)

    if (okCount > 0) {
      markHuntDirty()
      saveFormTemplate(
        'batch_hunt',
        {
          namePrefix: form.namePrefix.trim(),
          shape: form.shape.trim(),
          ocpus: form.ocpus,
          memoryInGbs: form.memoryInGbs,
          bootVolumeGb: form.bootVolumeGb,
          vpu: form.vpu,
          intervalSeconds: Math.max(60, Math.round(form.intervalSeconds)),
          maxAttempts: form.maxAttempts,
          expiresInHours: form.expiresInHours,
          selectedAccountIds: [...selectedAccountIds.value]
        },
        { excludeKeys: ['sshPublicKey', 'imageId', 'precheckCapacity', 'autoCreateNetwork', 'assignPublicIp', 'enableIpv6'] }
      )
    }

    toast({
      tone: errList.length > 0 ? 'warning' : 'success',
      title: errList.length > 0
        ? (isEn.value
          ? `Batch hunt submitted: ${okCount} succeeded, ${errList.length} failed`
          : `批量抢机已提交：成功 ${okCount} 个，失败 ${errList.length} 个`)
        : (isEn.value
          ? `Created ${okCount} cross-account hunt tasks`
          : `已批量创建 ${okCount} 个跨账号抢机任务`),
      body: errList.length > 0
        ? errList.map(e => e.message || e.error).filter(Boolean).join(' · ')
        : res.notice
    })
    emit('created')
    emit('close')
  } catch (err) {
    toastError(isEn.value ? 'Batch hunt submission failed' : '批量创建抢机任务失败', err)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <ModalDialog
    size="md"
    :title="isEn ? 'Batch Cross-Account Hunt' : '批量跨账号抢机'"
    @close="emit('close')"
  >
    <template #header>
      <header class="flex items-center justify-between border-b border-border px-5 py-4">
        <div>
          <h2 class="m-0 text-base font-semibold">{{ isEn ? 'Batch Cross-Account Hunt' : '批量跨账号抢机' }}</h2>
          <p class="mt-0.5 mb-0 text-xs text-muted-foreground">
            {{ isEn
              ? 'Submit repeatable hunt tasks across multiple OCI accounts at once.'
              : '一次性为多个已启用 OCI 账号提交统一规格的定时抢机任务，支持每个账号连抢多台。' }}
          </p>
        </div>
        <button type="button" class="icon-btn" :aria-label="t.common.close" @click="emit('close')">
          <Icon icon="tabler:x" width="16" height="16" />
        </button>
      </header>
    </template>

    <form id="modal-submitBatch" class="flex flex-1 flex-col gap-4" @submit.prevent="submitBatch">
      <div class="space-y-4">
        <FormTemplateBanner :visible="templateApplied" @reset="resetTemplate" />

        <!-- 多选账号复选卡片 -->
        <div class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label class="text-xs font-semibold">
              {{ isEn ? `Target Accounts (${selectedAccountIds.length}/${activeAccounts.length})` : `选择目标账号（已选 ${selectedAccountIds.length} / ${activeAccounts.length}）` }}
            </label>
            <div class="flex items-center gap-1.5">
              <button type="button" class="btn btn--xs" @click="selectAllAccounts">{{ isEn ? 'Select all' : '全选' }}</button>
              <button type="button" class="btn btn--xs btn--ghost" @click="clearAccounts">{{ isEn ? 'Clear' : '清空' }}</button>
            </div>
          </div>

          <p v-if="filtered" class="text-xs text-muted-foreground">
            {{ isEn ? 'Defaults follow the top bar filters. Select additional accounts to expand the scope.' : '默认目标已按顶栏筛选锁定，可手动勾选其他账号扩展范围。' }}
          </p>
          <div class="grid max-h-44 gap-2 overflow-y-auto sm:grid-cols-2">
            <div
              v-for="acc in activeAccounts"
              :key="acc.id"
              class="rounded-xl border px-3 py-2 text-xs transition-colors"
              :class="selectedAccountIds.includes(acc.id)
                ? 'border-primary bg-primary/8'
                : 'border-border bg-card hover:bg-muted/60'"
            >
              <Checkbox
                :checked="selectedAccountIds.includes(acc.id)"
                class="w-full"
                @change="toggleAccount(acc.id)"
              >
                <span class="flex min-w-0 items-center gap-2">
                  <span class="size-2 shrink-0 rounded-full" :style="{ background: acctColor(acc.colorIndex) }" />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-semibold">{{ acc.code }} · {{ acc.alias }}</span>
                    <span class="mono block truncate text-xs text-muted-foreground">{{ getDefaultScopedRegion(acc.regions, state) || '—' }}</span>
                  </span>
                </span>
              </Checkbox>
            </div>
          </div>
        </div>

        <!-- 规格快捷预设 -->
        <div class="space-y-2">
          <label class="text-xs font-semibold">{{ isEn ? 'Shape Presets' : '常用规格预设' }}</label>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="p in shapePresets"
              :key="p.label"
              type="button"
              class="pill"
              :class="{ 'is-active': form.shape === p.shape && form.ocpus === p.ocpus && form.memoryInGbs === p.mem }"
              @click="applyPreset(p)"
            >
              {{ p.label }}
            </button>
          </div>
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="field">
            <label for="bh-prefix">{{ isEn ? 'Instance Name Prefix' : '实例名称前缀' }}</label>
            <input id="bh-prefix" v-model="form.namePrefix" type="text" class="input mono w-full" placeholder="arm-hunt" required>
          </div>
          <div class="field">
            <label for="bh-shape">Shape</label>
            <input id="bh-shape" v-model="form.shape" type="text" class="input mono w-full" required>
          </div>
        </div>

        <div class="grid gap-3 sm:grid-cols-3">
          <div class="field">
            <label for="bh-ocpus">OCPU</label>
            <input id="bh-ocpus" v-model.number="form.ocpus" type="number" min="1" max="64" step="1" class="input mono w-full tabular-nums">
          </div>
          <div class="field">
            <label for="bh-mem">{{ isEn ? 'Memory (GB)' : '内存 (GB)' }}</label>
            <input id="bh-mem" v-model.number="form.memoryInGbs" type="number" min="1" max="256" step="1" class="input mono w-full tabular-nums">
          </div>
          <div class="field">
            <label for="bh-boot">{{ isEn ? 'Boot Vol (GB)' : '引导卷 (GB)' }}</label>
            <input id="bh-boot" v-model.number="form.bootVolumeGb" type="number" min="47" max="200" step="1" class="input mono w-full tabular-nums">
          </div>
        </div>

        <!-- 磁盘性能 VPU + 每账号目标抢机台数 -->
        <div class="grid gap-3 sm:grid-cols-2">
          <div class="field">
            <span class="text-xs font-semibold text-muted-foreground">{{ isEn ? 'Target Count per Account' : '每账号目标抢机台数' }}</span>
            <div class="flex flex-wrap items-center gap-2">
              <SegmentedControl
                :model-value="targetCountMode"
                :options="TARGET_OPTIONS"
                size="sm"
                wrap
                :aria-label="isEn ? 'Target count per account' : '每账号目标抢机台数'"
                @update:model-value="pickTargetMode($event)"
              />
              <input
                v-if="targetCountMode === 'custom'"
                v-model.number="form.targetCount"
                type="number"
                min="1"
                max="20"
                class="input mono w-20 tabular-nums"
              >
            </div>
            <p class="field-help">
              {{ isEn ? '1–20 instances per task; names get auto-numbered suffixes.' : '每任务可连抢 1–20 台，成功满目标台数后自动完成。' }}
            </p>
          </div>

          <div class="field">
            <span class="text-xs font-semibold text-muted-foreground">{{ isEn ? 'Disk VPU' : '磁盘性能 VPU' }}</span>
            <SegmentedControl
              :model-value="form.vpu"
              :options="VPU_OPTIONS"
              size="sm"
              wrap
              :aria-label="isEn ? 'Disk VPU' : '磁盘性能 VPU'"
              @update:model-value="form.vpu = Number($event)"
            />
          </div>
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="field">
            <span class="text-xs font-semibold text-muted-foreground">{{ isEn ? 'Poll Interval' : '轮询间隔' }}</span>
            <div class="flex flex-wrap items-center gap-2">
              <SegmentedControl
                :model-value="intervalMode"
                :options="INTERVAL_OPTIONS"
                size="sm"
                wrap
                :aria-label="isEn ? 'Poll interval' : '轮询间隔'"
                @update:model-value="pickIntervalMode($event)"
              />
              <input
                v-if="intervalMode === 'custom'"
                id="bh-interval"
                v-model.number="form.intervalSeconds"
                type="number"
                min="60"
                max="3600"
                class="input mono w-24 tabular-nums"
              >
            </div>
            <p class="field-help">
              {{ isEn ? 'Cloudflare Workers Cron minimum granularity is 60s.' : 'Cloudflare Workers Cron 最小调度粒度为 60 秒。' }}
            </p>
          </div>
          <div class="field">
            <label for="bh-expires">{{ isEn ? 'Expiry Window (hours)' : '有效期（小时）' }}</label>
            <input id="bh-expires" v-model.number="form.expiresInHours" type="number" min="1" max="720" class="input mono w-full tabular-nums">
          </div>
        </div>

        <div class="field">
          <label for="bh-image">{{ isEn ? 'Image OCID (Optional, auto-select default OS)' : '镜像 OCID（选填，留空由后端按区域自动选最新 Ubuntu）' }}</label>
          <input id="bh-image" v-model="form.imageId" type="text" class="input mono w-full" placeholder="ocid1.image.oc1...">
          <p class="field-help">
            {{ isEn ? 'Leave empty so each region resolves its matching ARM/AMD image automatically.' : '跨多区域批量抢机时推荐留空，避免单区域镜像 OCID 不通用。' }}
          </p>
        </div>

        <div class="field">
          <label for="bh-ssh">{{ isEn ? 'SSH Public Key (Optional)' : 'SSH 公钥（可选）' }}</label>
          <textarea id="bh-ssh" v-model="form.sshPublicKey" rows="2" class="textarea w-full" placeholder="ssh-ed25519 AAAA..." />
        </div>

        <div class="grid gap-2 rounded-xl border border-border bg-muted/40 p-3.5 text-xs sm:grid-cols-2">
          <Checkbox v-model="form.precheckCapacity">
            <span>{{ isEn ? 'Pre-check capacity report' : '每轮先查容量报告预检' }}</span>
          </Checkbox>
          <Checkbox v-model="form.autoCreateNetwork">
            <span>{{ isEn ? 'Auto-create network' : '无网络时自动建网' }}</span>
          </Checkbox>
          <Checkbox v-model="form.assignPublicIp">
            <span>{{ isEn ? 'Assign public IPv4' : '分配公网 IPv4' }}</span>
          </Checkbox>
          <Checkbox v-model="form.enableIpv6">
            <span>{{ isEn ? 'Enable IPv6' : '同步启用 IPv6' }}</span>
          </Checkbox>
        </div>
      </div>
    </form>

    <template #footer>
      <footer class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
        <button type="button" class="btn" @click="emit('close')">{{ t.common.cancel }}</button>
        <button form="modal-submitBatch" type="submit" class="btn btn--primary" :disabled="submitting || !canSubmit">
          <span v-if="submitting" class="btn-spin" aria-hidden="true" />
          <span>{{ submitting ? t.common.submitting : (isEn ? `Submit ${selectedAccountIds.length} Hunt Tasks` : `批量提交 ${selectedAccountIds.length} 个任务`) }}</span>
        </button>
      </footer>
    </template>
  </ModalDialog>
</template>
