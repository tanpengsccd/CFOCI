<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { automation, errorText, type AutomationTaskDTO, type ResizeSpecDTO } from '@/api'
import { locale, t } from '@/i18n'
import { defaultInstanceTarget, getDefaultScopedRegion, scopeKey } from '@/lib/accountScope'
import { useStore } from '@/store'
import { acctColor } from '@/lib/format'
import { useSecondTicker } from '@/lib/clock'
import { validateResizeTaskForm } from '@/lib/wave2'
import AccountChip from '@/components/AccountChip.vue'
import EmptyState from '@/components/EmptyState.vue'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

const emit = defineEmits<{
  stats: [payload: { total: number; running: number }]
}>()

const { state, accountById, matchesGlobalFilters, ask, toast, toastError } = useStore()
const validAccounts = computed(() => state.accounts.filter(a => a.status === 'ok'))
const isEn = computed(() => locale.value === 'en')
const secNow = useSecondTicker()

const tasks = ref<AutomationTaskDTO[]>([])
const loading = ref(false)
const loadError = ref('')
const busyId = ref('')

const visibleTasks = computed(() =>
  tasks.value.filter(tk => matchesGlobalFilters(tk.accountId, tk.region))
)
const runningCount = computed(() => visibleTasks.value.filter(tk => tk.state === 'running').length)

watch([visibleTasks, runningCount], () => {
  emit('stats', { total: visibleTasks.value.length, running: runningCount.value })
}, { immediate: true })

async function load(quiet = false, silent = false) {
  if (!quiet) loading.value = true
  loadError.value = ''
  try {
    const res = await automation.list({ kind: 'resize' }, silent ? { silent: true } : undefined)
    tasks.value = res.items ?? []
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

const hasActiveTasks = computed(() =>
  tasks.value.some(tk => tk.state === 'running')
)
let timer = 0

function syncPolling() {
  if (timer) {
    window.clearInterval(timer)
    timer = 0
  }
  if (!hasActiveTasks.value) return
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  timer = window.setInterval(() => {
    if (document.visibilityState === 'visible' && hasActiveTasks.value) {
      void load(true, true)
    }
  }, 15_000)
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'visible') syncPolling()
  else if (timer) {
    window.clearInterval(timer)
    timer = 0
  }
}

watch(hasActiveTasks, () => syncPolling())

onMounted(() => {
  void load()
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  syncPolling()
})
onUnmounted(() => {
  if (timer) window.clearInterval(timer)
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
})

function specOf(task: AutomationTaskDTO): ResizeSpecDTO {
  const s = (task.spec ?? {}) as Partial<ResizeSpecDTO> & { shape?: string; ocpus?: number; memoryGb?: number }
  return {
    targetShape: s.targetShape || s.shape || 'VM.Standard.A1.Flex',
    targetOcpus: Number(s.targetOcpus ?? s.ocpus ?? 1),
    targetMemoryGb: Number(s.targetMemoryGb ?? s.memoryGb ?? 6),
    baselineOcpuUtilization: s.baselineOcpuUtilization,
    targetCount: s.targetCount,
    completedCount: s.completedCount
  }
}

const STATE_TONE: Record<string, string> = {
  running: 'var(--primary)',
  paused: 'var(--warning)',
  succeeded: 'var(--success)',
  failed: 'var(--destructive)'
}

function stateLabel(st: string): string {
  const zh: Record<string, string> = { running: '排队中', paused: '已暂停', succeeded: '升配成功', failed: '已失败' }
  const en: Record<string, string> = { running: 'Queued', paused: 'Paused', succeeded: 'Succeeded', failed: 'Failed' }
  return (isEn.value ? en : zh)[st] ?? st
}

function nextRunText(nextRunAt: string | number | null | undefined, taskState: string): string {
  if (taskState !== 'running' || !nextRunAt) return '—'
  const ts = typeof nextRunAt === 'number'
    ? (nextRunAt < 1e12 ? nextRunAt * 1000 : nextRunAt)
    : new Date(nextRunAt).getTime()
  if (Number.isNaN(ts)) return '—'
  const diff = Math.round((ts - secNow.value) / 1000)
  if (diff <= 0) return isEn.value ? 'Due now' : '即将尝试'
  if (diff < 60) return `${diff}s`
  const m = Math.floor(diff / 60)
  return m < 60 ? `${m}m ${diff % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

async function toggleState(task: AutomationTaskDTO) {
  busyId.value = task.id
  const nextState = task.state === 'running' ? 'paused' : 'running'
  try {
    await automation.update(task.id, { state: nextState })
    toast({
      tone: 'success',
      title: nextState === 'paused'
        ? (isEn.value ? 'Resize task paused' : '升配任务已暂停')
        : (isEn.value ? 'Resize task resumed' : '升配任务已恢复')
    })
    await load(true)
  } catch (err) {
    toastError(isEn.value ? 'Failed to update resize task' : '切换升配任务状态失败', err)
  } finally {
    busyId.value = ''
  }
}

async function runNow(task: AutomationTaskDTO) {
  busyId.value = task.id
  try {
    await automation.runNow(task.id)
    toast({
      tone: 'accent',
      title: isEn.value ? 'Triggered resize attempt' : '已触发立即执行升配尝试',
      body: task.instanceName
    })
    await load(true)
  } catch (err) {
    toastError(isEn.value ? 'Failed to trigger resize task' : '触发升配失败', err)
  } finally {
    busyId.value = ''
  }
}

function askDelete(task: AutomationTaskDTO) {
  ask({
    level: 2,
    title: isEn.value ? `Delete resize task (${task.instanceName})` : `删除定时升配任务（${task.instanceName}）`,
    body: isEn.value
      ? 'Removes this scheduled resize queue entry without modifying the running instance.'
      : '将从升配队列中移除此任务，不会改动实例当前配置。',
    target: `${accountById(task.accountId).code} · ${task.region} · ${task.instanceName}`,
    okLabel: isEn.value ? 'Delete task' : '删除任务',
    onConfirm: async () => {
      try {
        await automation.remove(task.id)
        tasks.value = tasks.value.filter(tk => tk.id !== task.id)
        toast({ tone: 'success', title: isEn.value ? 'Resize task deleted' : '升配任务已删除' })
      } catch (err) {
        toastError(isEn.value ? 'Failed to delete task' : '删除升配任务失败', err)
      }
    }
  })
}

/* ---------- 单层右侧 Sheet：新建 / 编辑升配任务 ---------- */

const drawerOpen = ref(false)
const editingId = ref<string | null>(null)
const saving = ref(false)

const form = reactive({
  accountId: '',
  region: '',
  instanceId: '',
  instanceName: '',
  targetShape: 'VM.Standard.A1.Flex',
  targetOcpus: 4,
  targetMemoryGb: 24,
  intervalSec: 120,
  targetCount: 1
})

const accountGroups = computed(() => [{
  label: isEn.value ? 'OCI Accounts' : 'OCI 账号',
  options: validAccounts.value.map(a => ({
    value: a.id,
    label: `${a.code} · ${a.alias}`,
    dot: acctColor(a.colorIndex)
  }))
}])

const accountRadioOptions = computed(() =>
  validAccounts.value.map(a => ({ value: a.id, label: `${a.code} · ${a.alias}` }))
)

const regionOptions = computed(() => {
  const acc = validAccounts.value.find(a => a.id === form.accountId)
  const regions = new Set<string>(acc?.regions ?? [])
  state.instances.filter(i => i.accountId === form.accountId).forEach(i => regions.add(i.region))
  return [...regions].sort().map(r => ({ value: r, label: r }))
})

const regionGroups = computed(() => [{
  label: isEn.value ? 'Regions' : '区域',
  options: regionOptions.value
}])

const matchingInstances = computed(() =>
  state.instances.filter(i =>
    i.state !== 'TERMINATED' &&
    i.accountId === form.accountId &&
    (!form.region || i.region === form.region)
  )
)

const instanceGroups = computed(() => [{
  label: isEn.value ? 'Target Instance' : '目标实例',
  options: matchingInstances.value.map(i => ({
    value: i.id,
    label: `${i.name} · ${i.shape} (${i.ocpu}C/${i.memGb}G)`
  }))
}])

watch(() => form.accountId, (accId) => {
  if (!drawerOpen.value || editingId.value) return
  const acc = validAccounts.value.find(a => a.id === accId)
  if (acc && (!form.region || !acc.regions.includes(form.region))) {
    form.region = getDefaultScopedRegion(acc.regions, state)
  }
})

watch(() => scopeKey(validAccounts.value, state), () => {
  if (!drawerOpen.value || editingId.value) return
  const { accountId, region, instance } = defaultInstanceTarget(validAccounts.value, state.instances, state)
  Object.assign(form, { accountId, region, instanceId: instance?.id ?? '', instanceName: instance?.name ?? '' })
})

watch(() => [form.accountId, form.region], () => {
  if (!drawerOpen.value || editingId.value) return
  if (!matchingInstances.value.some(i => i.id === form.instanceId)) {
    const first = matchingInstances.value[0]
    form.instanceId = first?.id ?? ''
    form.instanceName = first?.name ?? ''
    form.targetShape = first?.shape || 'VM.Standard.A1.Flex'
    form.targetOcpus = Math.max(2, first?.ocpu ?? 4)
    form.targetMemoryGb = Math.max(12, first?.memGb ?? 24)
  }
})

watch(() => form.instanceId, (id) => {
  const inst = state.instances.find(i => i.id === id)
  if (inst) {
    form.instanceName = inst.name
    if (!editingId.value && inst.shape) {
      form.targetShape = inst.shape
      form.targetOcpus = Math.max(2, inst.ocpu)
      form.targetMemoryGb = Math.max(12, inst.memGb)
    }
  } else if (!editingId.value) {
    form.instanceName = ''
  }
})

const validation = computed(() => validateResizeTaskForm(form, locale.value))

function openCreate() {
  editingId.value = null
  const { accountId, region, instance: firstInst } = defaultInstanceTarget(validAccounts.value, state.instances, state)
  Object.assign(form, {
    accountId, region,
    instanceId: firstInst?.id ?? '',
    instanceName: firstInst?.name ?? '',
    targetShape: firstInst?.shape || 'VM.Standard.A1.Flex',
    targetOcpus: Math.max(2, (firstInst?.ocpu ?? 2)),
    targetMemoryGb: Math.max(12, (firstInst?.memGb ?? 12)),
    intervalSec: 120,
    targetCount: 1
  })
  drawerOpen.value = true
}

function openEdit(task: AutomationTaskDTO) {
  editingId.value = task.id
  const sp = specOf(task)
  Object.assign(form, {
    accountId: task.accountId,
    region: task.region,
    instanceId: task.instanceId,
    instanceName: task.instanceName,
    targetShape: sp.targetShape,
    targetOcpus: sp.targetOcpus,
    targetMemoryGb: sp.targetMemoryGb,
    intervalSec: task.intervalSec || 120,
    targetCount: sp.targetCount ?? 1
  })
  drawerOpen.value = true
}

async function submit() {
  if (!validation.value.valid) {
    toast({ tone: 'warning', title: validation.value.errors[0] || (isEn.value ? 'Check inputs' : '请检查表单输入') })
    return
  }
  saving.value = true
  try {
    const spec: ResizeSpecDTO = {
      targetShape: form.targetShape.trim(),
      targetOcpus: Number(form.targetOcpus),
      targetMemoryGb: Number(form.targetMemoryGb),
      targetCount: Number(form.targetCount) || 1
    }
    if (editingId.value) {
      await automation.update(editingId.value, {
        intervalSec: Math.round(form.intervalSec),
        instanceName: form.instanceName,
        spec
      })
      toast({ tone: 'success', title: isEn.value ? 'Resize task updated' : '定时升配任务已更新' })
    } else {
      await automation.create({
        kind: 'resize',
        accountId: form.accountId,
        region: form.region,
        instanceId: form.instanceId,
        instanceName: form.instanceName || form.instanceId,
        intervalSec: Math.round(form.intervalSec),
        spec
      })
      toast({ tone: 'success', title: isEn.value ? 'Resize task created' : '定时升配任务已加入队列' })
    }
    drawerOpen.value = false
    await load(true)
  } catch (err) {
    toastError(isEn.value ? 'Failed to save resize task' : '保存升配任务失败', err)
  } finally {
    saving.value = false
  }
}

defineExpose({
  refresh: () => load(false),
  openCreate
})
</script>

<template>
  <div class="space-y-4">
    <p v-if="loadError" role="alert" class="m-0 rounded-xl border border-destructive/35 bg-destructive/10 px-4 py-3 text-xs text-destructive">
      {{ loadError }}
    </p>

    <SectionCard
      :title="isEn ? 'Scheduled Resize Queue' : '定时升配队列'"
      :note="isEn ? 'Retries instance reshape until host capacity becomes available' : '周期尝试对既有弹性实例执行升配（如 ARM 2C/12G → 4C/24G），有货即自动生效'"
    >
      <SkeletonRows v-if="loading && tasks.length === 0" :rows="3" />
      <EmptyState
        v-else-if="visibleTasks.length === 0"
        :title="isEn ? 'No scheduled resize tasks' : '暂无定时升配任务'"
        :sub="isEn ? 'Add a flexible instance to automatically retry OCPU/memory upgrades.' : '可将现有弹性实例加入升配排队，系统将自动轮询直至目标配置扩容成功。'"
        :action-label="validAccounts.length > 0 ? (isEn ? 'New Resize Task' : '新建升配任务') : undefined"
        @action="openCreate"
      />

      <div v-else class="divide-y divide-border">
        <div
          v-for="tk in visibleTasks"
          :key="tk.id"
          class="relative flex flex-col gap-3 p-3.5 pl-4 md:flex-row md:items-center md:justify-between"
        >
          <span class="acct-bar" :style="{ background: acctColor(accountById(tk.accountId).colorIndex) }" />

          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="inline-flex items-center gap-1.5 text-xs font-semibold" :style="{ color: STATE_TONE[tk.state] }">
                <span class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
                <span>{{ stateLabel(tk.state) }}</span>
              </span>
              <span class="text-sm font-semibold">{{ tk.instanceName || tk.instanceId }}</span>
              <AccountChip :account="accountById(tk.accountId)" />
              <span class="mono text-xs text-muted-foreground">{{ tk.region }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums">
              <span class="mono font-medium text-foreground">
                {{ specOf(tk).targetShape }} → {{ specOf(tk).targetOcpus }} OCPU / {{ specOf(tk).targetMemoryGb }} GB
              </span>
              <span class="mono">{{ isEn ? `Tries: ${tk.attempts}` : `已尝试 ${tk.attempts} 次` }}</span>
              <span class="mono">{{ isEn ? `Every ${tk.intervalSec}s` : `每 ${tk.intervalSec}s` }}</span>
              <span v-if="(specOf(tk).targetCount ?? 1) > 1" class="mono">
                {{ isEn ? `Goal: ${specOf(tk).completedCount ?? 0}/${specOf(tk).targetCount}` : `目标进度 ${specOf(tk).completedCount ?? 0}/${specOf(tk).targetCount}` }}
              </span>
            </div>
            <div
              v-if="tk.lastError || tk.lastMessage"
              class="text-xs break-words"
              :class="tk.lastError ? 'text-destructive' : 'text-muted-foreground'"
            >
              {{ tk.lastError || tk.lastMessage }}
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-end gap-2">
            <span v-if="tk.state === 'running'" class="mono text-xs text-muted-foreground tabular-nums">
              {{ nextRunText(tk.nextRunAt, tk.state) }}
            </span>
            <button
              v-if="tk.state === 'running' || tk.state === 'paused'"
              type="button"
              class="btn btn--xs"
              :disabled="busyId === tk.id"
              @click="toggleState(tk)"
            >
              {{ tk.state === 'running' ? (isEn ? 'Pause' : '暂停') : (isEn ? 'Resume' : '恢复') }}
            </button>
            <button type="button" class="btn btn--xs" :disabled="busyId === tk.id" @click="runNow(tk)">
              {{ isEn ? 'Run Now' : '立即尝试' }}
            </button>
            <button type="button" class="btn btn--xs" @click="openEdit(tk)">
              {{ isEn ? 'Edit' : '编辑' }}
            </button>
            <button type="button" class="btn btn--xs btn--danger" @click="askDelete(tk)">
              {{ t.common.delete }}
            </button>
          </div>
        </div>
      </div>
    </SectionCard>

    <!-- 单层右侧 Sheet：新建 / 编辑定时升配任务 -->
    <ModalDialog
      v-if="drawerOpen"
      size="md"
      :title="editingId ? (isEn ? 'Edit Resize Task' : '编辑升配任务') : (isEn ? 'New Resize Task' : '新建升配任务')"
      @close="drawerOpen = false"
    >

        <template #header><header class="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 class="m-0 text-base font-semibold">
              {{ editingId ? (isEn ? 'Edit Resize Task' : '编辑升配任务') : (isEn ? 'New Resize Task' : '新建定时升配任务') }}
            </h2>
            <p class="mt-0.5 mb-0 text-xs text-muted-foreground">
              {{ isEn ? 'Automatically retries shape/OCPU/memory upgrades until capacity opens.' : '针对已有弹性实例定时尝试升配，成功即自动完成。' }}
            </p>
          </div>
          <button type="button" class="icon-btn" :aria-label="t.common.close" @click="drawerOpen = false">
            <Icon icon="tabler:x" width="16" height="16" />
          </button>
        </header></template>

        <form id="modal-submit" class="flex flex-1 flex-col gap-4" @submit.prevent="submit">
          <div class="space-y-4">
            <div v-if="editingId" class="rounded-xl border border-border bg-muted/40 p-3.5 text-xs space-y-1">
              <div class="flex items-center justify-between gap-2 text-muted-foreground">
                <span class="font-semibold text-foreground">{{ isEn ? 'Locked Target Instance' : '目标实例（编辑态不可变更）' }}</span>
                <span class="mono">{{ accountById(form.accountId).code }} · {{ form.region }}</span>
              </div>
              <div class="mono break-all text-foreground">{{ form.instanceId }}</div>
            </div>

            <template v-else>
              <div class="field">
                <label>{{ isEn ? 'OCI Account' : 'OCI 账号' }}</label>
                <SegmentedControl
                  v-if="accountRadioOptions.length > 0 && accountRadioOptions.length <= 4"
                  wrap
                  :model-value="form.accountId"
                  :options="accountRadioOptions"
                  :aria-label="isEn ? 'OCI Account' : 'OCI 账号'"
                  @update:model-value="v => form.accountId = String(v)"
                />
                <SelectMenu v-else v-model="form.accountId" :groups="accountGroups" :min-width="220" :aria-label="isEn ? 'OCI Account' : 'OCI 账号'" />
              </div>

              <div class="field">
                <label>{{ isEn ? 'Region' : '区域' }}</label>
                <SegmentedControl
                  v-if="regionOptions.length > 0 && regionOptions.length <= 4"
                  wrap
                  :model-value="form.region"
                  :options="regionOptions"
                  :aria-label="isEn ? 'Region' : '区域'"
                  @update:model-value="v => form.region = String(v)"
                />
                <SelectMenu v-else v-model="form.region" :groups="regionGroups" :min-width="220" :aria-label="isEn ? 'Region' : '区域'" />
              </div>

              <div class="field">
                <label>{{ isEn ? 'Target Instance' : '目标实例' }}</label>
                <SelectMenu
                  v-if="matchingInstances.length > 0"
                  v-model="form.instanceId"
                  :groups="instanceGroups"
                  :min-width="240"
                  :aria-label="isEn ? 'Target instance' : '目标实例'"
                />
                <input v-else v-model="form.instanceId" type="text" class="input mono w-full" placeholder="ocid1.instance.oc1...">
              </div>
            </template>

            <div class="field">
              <label for="rz-shape">{{ isEn ? 'Target Shape' : '目标规格 (Shape)' }}</label>
              <input id="rz-shape" v-model="form.targetShape" type="text" class="input mono w-full" placeholder="VM.Standard.A1.Flex" required>
            </div>

            <div class="grid items-end gap-3 sm:grid-cols-2">
              <div class="field">
                <label for="rz-ocpus">{{ isEn ? 'Target OCPUs' : '目标 OCPU' }}</label>
                <input id="rz-ocpus" v-model.number="form.targetOcpus" type="number" min="0.5" max="128" step="0.5" class="input mono w-full tabular-nums">
              </div>
              <div class="field">
                <label for="rz-mem">{{ isEn ? 'Target Memory (GB)' : '目标内存 (GB)' }}</label>
                <input id="rz-mem" v-model.number="form.targetMemoryGb" type="number" min="1" max="1024" step="1" class="input mono w-full tabular-nums">
              </div>
            </div>

            <div class="grid items-start gap-3 sm:grid-cols-2">
              <div class="field">
                <label for="rz-interval">{{ isEn ? 'Interval (sec)' : '重试间隔（秒）' }}</label>
                <input id="rz-interval" v-model.number="form.intervalSec" type="number" min="60" max="86400" class="input mono w-full tabular-nums">
                <p class="field-help">
                  {{ isEn ? 'Cloudflare Workers Cron minimum schedule granularity is 60s.' : 'Cloudflare Workers Cron 最小调度粒度为 60 秒。' }}
                </p>
              </div>
              <div class="field">
                <label for="rz-count">{{ isEn ? 'Target Count' : '目标升配次数' }}</label>
                <input id="rz-count" v-model.number="form.targetCount" type="number" min="1" max="10" class="input mono w-full tabular-nums">
              </div>
            </div>

            <div
              v-if="!validation.valid"
              class="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning"
            >
              {{ validation.errors[0] }}
            </div>
          </div>
      </form>
      <template #footer>
        <footer class="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
            <button type="button" class="btn" @click="drawerOpen = false">{{ t.common.cancel }}</button>
            <button form="modal-submit" type="submit" class="btn btn--primary" :disabled="saving || !validation.valid">
              <span v-if="saving" class="btn-spin" aria-hidden="true" />
              <span>{{ saving ? t.common.saving : (editingId ? t.common.save : (isEn ? 'Add to Queue' : '加入升配队列')) }}</span>
            </button>
          </footer>
      </template>
      </ModalDialog>
  </div>
</template>
