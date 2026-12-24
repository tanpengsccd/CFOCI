<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  accounts as accountsApi,
  ApiError,
  errorText,
  instanceOps,
  jobs as jobsApi,
  type Nlb500mStatusDTO,
  type PermReportDTO
} from '@/api'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { evaluateNlb500mGuard, extractPermItemStatus, formatNlbIpAddresses } from '@/lib/wave2'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import MaskedText from '@/components/MaskedText.vue'
import DependencyChips from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import type { InstanceDetailWorkspace } from './useInstanceDetail'

const props = defineProps<{ ctx: InstanceDetailWorkspace }>()
const router = useRouter()
const { ask, closeDrawer, toast, toastError, trackJob } = useStore()
const isEn = computed(() => locale.value === 'en')

const loading = ref(false)
const submitting = ref(false)
const loadError = ref('')
const quotaError = ref('')
const status = ref<Nlb500mStatusDTO | null>(null)
const permReport = ref<PermReportDTO | null>(null)
const sshPort = ref(22)
const allowPaidFallback = ref(false)
const lastJobId = ref('')

const nlbPermStatus = computed(() =>
  extractPermItemStatus(permReport.value, ['network_load_balancer', 'nlb'])
)

const guard = computed(() =>
  evaluateNlb500mGuard(status.value, nlbPermStatus.value, locale.value)
)

const activeNlbIpText = computed(() =>
  formatNlbIpAddresses(status.value?.activeNlb?.ipAddresses)
)

const isAmdMicro = computed(() => {
  const sh = props.ctx.inst.value?.shape ?? ''
  return /E2\.1\.Micro/i.test(sh)
})

async function loadStatus() {
  const inst = props.ctx.inst.value
  if (!inst) return
  loading.value = true
  loadError.value = ''
  quotaError.value = ''
  try {
    const [nlbRes, permRes] = await Promise.all([
      instanceOps.nlb500mStatus(inst.accountId, inst.id, inst.region),
      accountsApi.permissions(inst.accountId).catch(() => ({ report: null }))
    ])
    status.value = nlbRes
    permReport.value = permRes.report
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

async function registerJob(jobId: string, jobObj?: unknown) {
  lastJobId.value = jobId
  if (jobObj && typeof jobObj === 'object' && 'id' in jobObj) {
    trackJob(jobObj as never)
    return
  }
  try {
    const fetched = await jobsApi.get(jobId)
    trackJob(fetched)
  } catch {
    // 后台任务已受理，保留直达链接
  }
}

async function executeEnable(inst: { id: string; accountId: string; region: string; port: number }, paidFallback: boolean) {
  submitting.value = true
  quotaError.value = ''
  try {
    const res = await instanceOps.enableNlb500m(inst.accountId, inst.id, {
      region: inst.region,
      sshPort: inst.port,
      allowPaidFallback: paidFallback
    })
    await registerJob(res.jobId, res.job)
    toast({
      tone: 'success',
      title: isEn.value ? '500Mbps NLB unlock job submitted' : '免费 AMD 500Mbps 解锁作业已提交',
      body: `Job ID: ${res.jobId}`,
      link: { label: isEn.value ? 'View Job' : '查看进度', to: '/jobs' }
    })
    await loadStatus()
  } catch (err) {
    if (err instanceof ApiError && err.code === 'nlb_free_quota_exceeded') {
      quotaError.value = err.message
      allowPaidFallback.value = false
      toast({
        tone: 'warning',
        title: isEn.value ? 'Free NLB quota exhausted (422)' : '当前区域免费 NLB 配额已用尽',
        body: err.message
      })
    } else {
      toastError(isEn.value ? 'Failed to enable 500Mbps NLB' : '开启 AMD 500Mbps 解锁失败', err)
    }
  } finally {
    submitting.value = false
  }
}

function handleEnableClick() {
  const inst = props.ctx.inst.value
  if (!inst || guard.value.permMissing) return
  const request = { id: inst.id, accountId: inst.accountId, region: inst.region, port: Number(sshPort.value) || 22 }
  const needsPaid = guard.value.quotaExceeded || !!quotaError.value
  if (needsPaid) {
    if (!allowPaidFallback.value) {
      toast({
        tone: 'warning',
        title: isEn.value
          ? 'Tick "Allow paid NLB fallback" first'
          : '免费配额已用尽，请先勾选「允许超额创建（可能产生费用）」再确认'
      })
      return
    }
    ask({
      level: 2,
      title: isEn.value ? 'Confirm Paid NLB Fallback' : '二次确认：超免费配额创建 NLB',
      body: isEn.value
        ? `Free NLB quota in ${inst.region} is exhausted (${status.value?.existingNlbCount ?? 1} active). Proceeding with allowPaidFallback may incur OCI charges.`
        : `当前区域（${inst.region}）已有 ${status.value?.existingNlbCount ?? 1} 个 NLB，免费配额已用尽。强制创建可能触发 OCI 计费，确认继续？`,
      target: `${inst.name} · ${inst.region} (allowPaidFallback=true)`,
      okLabel: isEn.value ? 'Create Anyway' : '确认超额创建',
      onConfirm: () => executeEnable(request, true)
    })
    return
  }
  void executeEnable(request, false)
}

function handleDisableClick() {
  const inst = props.ctx.inst.value
  const nlb = status.value?.activeNlb
  if (!inst || !nlb) return
  const { id, accountId, region } = inst
  const nlbId = nlb.id
  ask({
    level: 2,
    title: isEn.value ? 'Disable 500Mbps NLB Unlock' : '关闭 AMD 500Mbps NLB 解锁',
    body: isEn.value
      ? `Deletes Network Load Balancer "${nlb.displayName}" and restores default 50Mbps routing for ${inst.name}.`
      : `将删除关联的网络负载均衡器「${nlb.displayName}」，释放免费 NLB 配额并恢复实例原有出口路由。`,
    target: `${nlb.displayName} (${nlb.id.slice(-8)})`,
    okLabel: isEn.value ? 'Disable & Delete NLB' : '关闭并删除 NLB',
    onConfirm: async () => {
      submitting.value = true
      try {
        const res = await instanceOps.disableNlb500m(accountId, id, { region, nlbId })
        await registerJob(res.jobId, res.job)
        toast({
          tone: 'success',
          title: isEn.value ? 'NLB disable job submitted' : '关闭 500Mbps NLB 作业已提交',
          body: `Job ID: ${res.jobId}`,
          link: { label: isEn.value ? 'View Job' : '查看进度', to: '/jobs' }
        })
        await loadStatus()
      } catch (err) {
        toastError(isEn.value ? 'Failed to disable NLB' : '关闭 500Mbps NLB 失败', err)
      } finally {
        submitting.value = false
      }
    }
  })
}

function goJobs() {
  closeDrawer()
  void router.push('/jobs')
}

onMounted(() => { void loadStatus() })
watch(() => props.ctx.inst.value?.id, () => {
  lastJobId.value = ''
  void loadStatus()
})
</script>

<template>
  <CollapsibleSection id="instance-nlb" :default-open="false"
    :badge="status?.activeNlb ? (isEn ? 'Active' : '已绑定') : undefined" tone="on"
    :title="isEn ? 'Free AMD 500Mbps NLB Boost' : '免费 AMD 500Mbps 解锁（NLB）'"
    :subtitle="isAmdMicro
      ? (isEn ? 'Recommended for VM.Standard.E2.1.Micro (50Mbps → 500Mbps via free OCI NLB)' : '专为 AMD Micro 免费机打造：挂载免费 NLB 将带宽由 50Mbps 提升至 500Mbps')
      : (isEn ? 'Attach a regional free OCI Network Load Balancer to boost ingress/egress bandwidth' : '通过免费区域级 OCI 网络负载均衡器解锁更高网络带宽')"
  >
    <div>
      <button type="button" class="btn btn--xs" :disabled="loading" @click="loadStatus">
        <span v-if="loading" class="btn-spin" aria-hidden="true" />
        <span>{{ isEn ? 'Check Quota' : '检测配额' }}</span>
      </button>
    </div>

    <div class="space-y-3.5 p-4">
      <!-- 显性前置条件芯片 -->
      <DependencyChips :items="guard.chips" />

      <p v-if="loadError" role="alert" class="m-0 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
        {{ loadError }}
      </p>

      <!-- 提交后的 Job 进度直达横幅 -->
      <div
        v-if="lastJobId"
        class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2.5 text-xs"
      >
        <div class="flex items-center gap-2 font-medium text-foreground">
          <Icon icon="tabler:loader-2" width="15" height="15" class="animate-spin text-primary" />
          <span>{{ isEn ? `Background job submitted (${lastJobId})` : `后台编排作业已提交（${lastJobId}）` }}</span>
        </div>
        <button type="button" class="btn btn--xs" @click="goJobs">
          {{ isEn ? 'Track Job Progress ↗' : '查看作业进度 ↗' }}
        </button>
      </div>

      <LockedControlGuard
        :locked="guard.permMissing"
        :reason="guard.lockReason"
      >
        <!-- 已开启状态 -->
        <div v-if="status?.enabled && status.activeNlb" class="space-y-3 rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-3.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="text-xs font-semibold text-emerald-800 dark:text-emerald-200">
                {{ status.activeNlb.displayName }}
              </div>
              <div class="mono mt-0.5 text-xs text-muted-foreground">
                {{ status.activeNlb.lifecycleState }} ·
                <MaskedText
                  v-if="activeNlbIpText"
                  :value="activeNlbIpText"
                  kind="ip"
                  copyable
                />
                <span v-else>—</span>
              </div>
            </div>
            <button
              type="button"
              class="btn btn--sm btn--danger"
              :disabled="submitting || ctx.locked.value"
              @click="handleDisableClick"
            >
              <span v-if="submitting" class="btn-spin" aria-hidden="true" />
              <span>{{ isEn ? 'Disable 500Mbps NLB' : '关闭并删除 NLB' }}</span>
            </button>
          </div>
        </div>

        <!-- 未开启状态 -->
        <div v-else class="space-y-3">
          <div
            v-if="guard.quotaExceeded || quotaError"
            role="alert"
            class="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/12 p-3 text-xs leading-5 text-amber-950 dark:text-amber-200"
          >
            <div class="flex items-center gap-1.5 font-semibold">
              <Icon icon="tabler:alert-triangle" width="15" height="15" class="shrink-0" />
              <span>{{ isEn ? 'Free NLB Quota Exhausted in This Region' : '当前区域免费 NLB 配额已用尽（防误开付费资源）' }}</span>
            </div>
            <p class="m-0">
              {{ quotaError || (isEn
                ? `This region already has ${status?.existingNlbCount ?? 1} NLB(s). Creating another NLB may incur OCI charges.`
                : `当前区域已存在 ${status?.existingNlbCount ?? 1} 个 NLB，超额创建可能触发 OCI 计费。如确需继续请勾选下方确认项。`) }}
            </p>
            <label class="flex cursor-pointer items-center gap-2 pt-0.5 font-medium">
              <input v-model="allowPaidFallback" type="checkbox" class="size-4 accent-[var(--primary)]">
              <span>{{ isEn ? 'I understand the cost risk and allow paid NLB fallback' : '我已知晓费用风险，允许超额创建付费 NLB（需二次确认）' }}</span>
            </label>
          </div>

          <div class="flex flex-wrap items-end gap-3">
            <div class="field w-36">
              <div class="flex items-center gap-1">
                <label for="nlb-ssh-port">{{ isEn ? 'SSH Port' : 'SSH 转发端口' }}</label>
                <FieldHelpTip :text="isEn ? 'Default 22. Used to configure NLB listener health check and forwarding.' : '默认 22，用于配置 NLB 监听器转发与健康检查。'" />
              </div>
              <input
                id="nlb-ssh-port"
                v-model.number="sshPort"
                type="number"
                min="1"
                max="65535"
                class="input mono w-full tabular-nums"
              >
            </div>

            <LockedControlGuard
              :locked="!guard.permMissing && (ctx.locked.value || ((guard.quotaExceeded || !!quotaError) && !allowPaidFallback))"
              :block="false"
              :visible-reason="false"
              :reason="ctx.locked.value
                ? (isEn ? 'Instance is currently transitioning or busy. Wait until it settles.' : '实例正处于过渡态或执行中，请等待状态稳定后再操作。')
                : (isEn ? 'Free NLB quota is exhausted. Check the paid-fallback acknowledgment above to unlock.' : '当前区域免费 NLB 配额已用尽，请先勾选上方费用风险确认项以解锁创建。')"
            >
              <button
                type="button"
                class="btn btn--sm"
                :class="(guard.quotaExceeded || quotaError) ? 'btn--warning' : 'btn--primary'"
                :disabled="submitting || loading"
                @click="handleEnableClick"
              >
                <span v-if="submitting" class="btn-spin" aria-hidden="true" />
                <Icon v-else icon="tabler:bolt" width="14" height="14" />
                <span>{{ isEn ? 'Enable 500Mbps Unlock' : '一键开启 500Mbps 解锁' }}</span>
              </button>
            </LockedControlGuard>
          </div>
        </div>
      </LockedControlGuard>
    </div>
  </CollapsibleSection>
</template>
