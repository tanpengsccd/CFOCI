<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { instanceOps, jobs as jobsApi, type RescueJobResultDTO } from '@/api'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { copy } from '@/lib/format'
import { mask } from '@/lib/mask'
import { createDefaultAutoRescueForm, validateAutoRescueForm } from '@/lib/wave2'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import type { DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import type { InstanceDetailWorkspace } from './useInstanceDetail'

const props = defineProps<{ ctx: InstanceDetailWorkspace }>()
const router = useRouter()
const { state, closeDrawer, toast, toastError, trackJob } = useStore()
const isEn = computed(() => locale.value === 'en')

const form = reactive(
  createDefaultAutoRescueForm(
    props.ctx.inst.value?.region ?? '',
    props.ctx.sshKeys.value ?? ''
  )
)

const submitting = ref(false)
const running = computed(() => state.jobs.some(j => j.kind === 'instance.auto_rescue' &&
  j.instanceId === props.ctx.inst.value?.id && ['queued', 'running'].includes(j.status)))
const lastJobId = ref('')
const revealedPassword = ref('')
const revealingPassword = ref(false)
const claimedJobId = ref('')

const latestCompletedRescueJob = computed(() => {
  const id = props.ctx.inst.value?.id
  if (!id) return null
  return state.jobs.find(j => j.kind === 'instance.auto_rescue' && j.instanceId === id && j.status === 'succeeded') ?? null
})

const latestRescueResult = computed<RescueJobResultDTO | null>(() => {
  const raw = latestCompletedRescueJob.value?.result
  if (!raw || typeof raw !== 'object') return null
  return raw as RescueJobResultDTO
})

const activeRescuePassword = computed(() =>
  revealedPassword.value || latestRescueResult.value?.generatedPassword || ''
)

const canClaimLatestRescuePassword = computed(() => {
  const job = latestCompletedRescueJob.value
  if (!job || activeRescuePassword.value || claimedJobId.value === job.id) return false
  return Boolean(latestRescueResult.value?.passwordClaimable)
})

watch(() => [props.ctx.inst.value?.id, state.authed], () => {
  revealedPassword.value = ''
})
onBeforeUnmount(() => {
  revealedPassword.value = ''
})

async function revealLatestRescuePassword() {
  const job = latestCompletedRescueJob.value
  if (!job || revealingPassword.value) return
  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Reveal One-Time Rescue Password (Tier 2)' : '管理员验证查看一次性救砖密码（Tier 2）',
    description: isEn.value
      ? 'This rescue root password is burn-after-reading and will be purged from the server immediately after viewing.'
      : '9 步救砖生成的随机高熵密码仅支持阅后即焚单次查看，验证通过后服务端将立即销毁密文。',
    force: true
  })
  if (!verified.verified) return
  revealingPassword.value = true
  try {
    const res = await jobsApi.revealRescuePassword(job.id, verified.password)
    if (res?.password) {
      revealedPassword.value = res.password
      claimedJobId.value = job.id
      toast({
        tone: 'success',
        title: isEn.value ? 'One-time rescue password revealed' : '一次性救砖密码已取出（服务端已销毁）'
      })
    }
  } catch (err) {
    toastError(isEn.value ? 'Failed to reveal rescue password' : '读取一次性救砖密码失败', err)
  } finally {
    revealingPassword.value = false
  }
}

async function copyActiveRescuePassword() {
  if (!activeRescuePassword.value || state.privacyMode) return
  const ok = await copy(activeRescuePassword.value)
  toast(ok
    ? { tone: 'success', title: isEn.value ? 'Rescue password copied' : '一次性救砖密码已复制' }
    : { tone: 'warning', title: isEn.value ? 'Copy failed — please copy manually' : '复制失败，请手动复制' }
  )
}

watch(
  () => [props.ctx.inst.value?.id, props.ctx.sshKeys.value] as const,
  ([, keys]) => {
    const inst = props.ctx.inst.value
    if (!inst) return
    form.region = inst.region
    if (keys && !form.sshPublicKey) {
      form.sshPublicKey = keys.trim()
      form.authMode = 'ssh_key'
    }
  },
  { immediate: true }
)

const authModeOptions = computed(() => [
  { value: 'ssh_key', label: isEn.value ? 'SSH Public Key' : 'SSH 公钥' },
  { value: 'random_password', label: isEn.value ? 'Random 20-char Password' : '随机 20 位高熵密码' }
])

const sizePresets = [47, 50, 100]

const validation = computed(() =>
  validateAutoRescueForm(form, props.ctx.inst.value?.name ?? '', locale.value)
)

const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'backup-vol',
    label: form.keepBackupVolume
      ? (isEn.value ? 'Backup Original Volume (On)' : '保留原引导卷备份（已勾选）')
      : (isEn.value ? 'Backup Original Volume (Off!)' : '未保留原引导卷备份（高风险）'),
    status: form.keepBackupVolume ? 'ok' : 'warning'
  },
  {
    key: 'auth-mode',
    label: form.authMode === 'ssh_key'
      ? (isEn.value ? 'Auth: SSH Public Key' : '鉴权：SSH 公钥')
      : (isEn.value ? 'Auth: 20-char Random Password (No Hardcode)' : '鉴权：随机 20 位高熵密码（零硬编码）'),
    status: 'ok'
  },
  {
    key: 'confirm-name',
    label: validation.value.nameMatched
      ? (isEn.value ? 'Instance Name Confirmed' : '已校验完整实例名')
      : (isEn.value ? 'Requires Exact Instance Name' : '待输入完整实例名解锁'),
    status: validation.value.nameMatched ? 'ok' : 'warning'
  }
])

const nineSteps = computed(() =>
  isEn.value
    ? [
        '1. Snapshot/verify instance metadata & original boot volume attachment.',
        '2. Provision temporary rescue instance in the same AD with fresh OS image.',
        '3. Stop target instance cleanly and detach original boot volume.',
        '4. Attach original boot volume to temporary rescue instance as data disk.',
        '5. Inject selected SSH key or generated 20-char high-entropy password & fix boot/sshd.',
        '6. Clone/shrink filesystem to target boot size (default 47 GB) if resizing.',
        '7. Detach repaired/new boot volume and preserve original volume as backup.',
        '8. Re-attach ready boot volume to target instance and boot.',
        '9. Clean up temporary rescue instance and publish one-time credentials in Job result.'
      ]
    : [
        '1. 读取并冻结目标实例元数据、可用域及原引导卷挂载关系。',
        '2. 在同可用域拉起临时救砖辅助实例并准备洁净系统环境。',
        '3. 安全停止目标实例并分离原引导卷。',
        '4. 将原引导卷挂载至临时救砖机作为数据盘进行无损修复。',
        '5. 按所选模式注入 SSH 公钥或 20 位随机高熵密码（绝无硬编码）并修复引导与 SSH。',
        '6. 按目标容量（默认 47 GB）构建或缩小新引导卷分区。',
        '7. 分离修复完成的新卷，并默认保留原引导卷备份防数据丢失。',
        '8. 将新引导卷重新挂载回目标实例并启动验证。',
        '9. 自动清理临时救砖机并在后台作业结果中返回一次性访问信息。'
      ]
)

async function submitRescue() {
  const inst = props.ctx.inst.value
  if (!inst || !validation.value.valid || submitting.value) return
  submitting.value = true
  try {
    const res = await instanceOps.autoRescue(inst.accountId, inst.id, validation.value.sanitizedPayload)
    lastJobId.value = res.jobId
    if (res.job) {
      trackJob(res.job)
    } else {
      try {
        const fetched = await jobsApi.get(res.jobId)
        trackJob(fetched)
      } catch {
        // 保留 jobId 直达按钮
      }
    }
    toast({
      tone: 'success',
      title: isEn.value ? '9-step Auto-Rescue job started' : '9 步一键自动救砖作业已启动',
      body: `Job ID: ${res.jobId}`,
      link: { label: isEn.value ? 'View Job' : '查看 9 步进度', to: '/jobs' }
    })
    form.confirmInstanceName = ''
  } catch (err) {
    toastError(isEn.value ? 'Failed to start Auto-Rescue' : '启动一键自动救砖失败', err)
  } finally {
    submitting.value = false
  }
}

function goJobs() {
  closeDrawer()
  void router.push('/jobs')
}
</script>

<template>
  <CollapsibleSection
    id="instance-auto-rescue-wizard"
    :title="isEn ? 'One-Click Auto-Rescue / Shrink Boot Volume (9-Step Wizard)' : '一键自动救砖 / 缩小硬盘（9 步安全向导）'"
    :subtitle="isEn
      ? 'Safe automated boot repair or shrink to 47 GB with backup volume preservation and zero hardcoded passwords'
      : '自动化 9 步无损救砖与引导卷缩容（默认保留原卷备份、支持 SSH 公钥或随机 20 位高熵密码）'"
    icon="tabler:first-aid-kit"
    :badge="running ? (isEn ? 'Running' : '救砖中') : (isEn ? '9 Steps' : '9 步编排')"
    :tone="running ? 'on' : 'neutral'"
    :dep-chips="depChips"
    :locked="ctx.inst.value?.state === 'TERMINATED'"
    :lock-reason="isEn ? 'Terminated instances cannot run Auto-Rescue.' : '已终止的实例不可执行自动救砖与缩容。'"
    :default-open="false"
  >
    <div class="space-y-4">
      <!-- 9 步流程说明 -->
      <div class="rounded-xl border border-border bg-muted/40 p-3.5">
        <div class="mb-2 text-xs font-semibold text-foreground">
          {{ isEn ? 'Automated 9-Step Execution Pipeline' : '9 步安全自动编排流程' }}
        </div>
        <ol class="m-0 list-none space-y-1 p-0 text-xs leading-5 text-muted-foreground">
          <li v-for="step in nineSteps" :key="step">{{ step }}</li>
        </ol>
      </div>

      <!-- 提交后的 Job 进度横幅 -->
      <div
        v-if="lastJobId"
        class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2.5 text-xs"
      >
        <div class="flex items-center gap-2 font-medium text-foreground">
          <Icon icon="tabler:loader-2" width="15" height="15" class="animate-spin text-primary" />
          <span>{{ isEn ? `Auto-Rescue Job running (${lastJobId})` : `9 步自动救砖作业运行中（${lastJobId}）` }}</span>
        </div>
        <button type="button" class="btn btn--xs" @click="goJobs">
          <span>{{ isEn ? 'Open Job Progress' : '查看实时步骤进度' }}</span>
          <Icon icon="tabler:arrow-up-right" width="13" height="13" aria-hidden="true" />
        </button>
      </div>

      <!-- 救砖完成一次性密码查阅区（兼容新接口 passwordClaimable 与历史 generatedPassword） -->
      <div
        v-if="canClaimLatestRescuePassword || activeRescuePassword"
        class="space-y-2 rounded-xl border border-primary/35 bg-muted/40 p-3.5 text-xs"
        data-auto-rescue-password-card
      >
        <div class="flex items-center gap-2 font-semibold text-foreground">
          <Icon icon="tabler:key" width="15" height="15" class="text-primary" />
          <span>{{ isEn ? 'One-Time Rescue Root Password' : '最近一次救砖一次性 Root 密码' }}</span>
        </div>
        <template v-if="canClaimLatestRescuePassword">
          <p class="m-0 text-muted-foreground">
            {{ isEn
              ? 'Stored encrypted on server (burn-after-reading). Verify admin password to view once.'
              : '密码已加密暂存于服务端（阅后即焚），点击下方按钮经 Tier 2 验密后单次查看。' }}
          </p>
          <button
            type="button"
            class="btn btn--sm"
            data-reveal-rescue-password
            :disabled="revealingPassword"
            @click="revealLatestRescuePassword"
          >
            <span v-if="revealingPassword" class="btn-spin" aria-hidden="true" />
            <Icon v-else icon="tabler:shield-lock" width="14" height="14" />
            <span>{{ isEn ? 'Verify Admin & Reveal One-Time Password' : '管理员验证查看一次性密码' }}</span>
          </button>
        </template>
        <template v-else>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <code class="mono break-all font-semibold text-foreground" data-rescue-password-value>
              {{ state.privacyMode ? mask(activeRescuePassword, 'generic') : activeRescuePassword }}
            </code>
            <LockedControlGuard
              :locked="state.privacyMode"
              :block="false"
              :visible-reason="false"
              :reason="isEn ? 'Disable Privacy Mask to view or copy the plaintext rescue password.' : '隐私脱敏已开启，已遮罩密码并锁定复制；请先关闭顶栏「隐私脱敏」。'"
              :action-label="isEn ? 'Disable Privacy Mask' : '关闭隐私脱敏'"
              :action="() => { state.privacyMode = false }"
            >
              <button type="button" class="btn btn--xs" @click="copyActiveRescuePassword">
                <Icon icon="tabler:copy" width="13" height="13" />
                <span>{{ t.common.copy }}</span>
              </button>
            </LockedControlGuard>
          </div>
          <p v-if="state.privacyMode" class="m-0 text-muted-foreground">
            {{ isEn ? 'Privacy Mask is ON: password is masked and copy is restricted.' : '隐私脱敏已开启：密码已打码并限制复制。' }}
          </p>
        </template>
      </div>

      <!-- 参数表单 -->
      <div class="space-y-3.5">
        <div class="field">
          <label for="rescue-boot-size">{{ isEn ? 'Target Boot Volume Size (GB)' : '目标引导卷容量（GB）' }}</label>
          <div class="flex flex-wrap items-center gap-2">
            <input
              id="rescue-boot-size"
              v-model.number="form.targetBootSizeGb"
              type="number"
              min="47"
              max="200"
              step="1"
              class="input mono w-28 tabular-nums"
            >
            <button
              v-for="gb in sizePresets"
              :key="gb"
              type="button"
              class="pill"
              :class="{ 'is-active': form.targetBootSizeGb === gb }"
              @click="form.targetBootSizeGb = gb"
            >
              {{ gb }} GB
            </button>
          </div>
          <p class="field-help">
            {{ isEn ? 'OCI minimum boot volume size is 47 GB. Use 47 GB to reclaim free-tier block storage quota.' : 'OCI 引导卷最小支持 47 GB，常用于将 100/200 GB 硬盘缩容回 47 GB 以释放免费块存储额度。' }}
          </p>
        </div>

        <div class="field">
          <label>{{ isEn ? 'Rescue Access Credentials' : '救砖后登录凭据模式' }}</label>
          <SegmentedControl
            :model-value="form.authMode"
            :options="authModeOptions"
            :aria-label="isEn ? 'Rescue auth mode' : '救砖鉴权模式'"
            @update:model-value="v => form.authMode = String(v) as 'ssh_key' | 'random_password'"
          />
        </div>

        <!-- 场景 A：按模式显隐，不兼容字段不渲染并在提交前自动剥离 -->
        <div v-if="form.authMode === 'ssh_key'" class="field">
          <label for="rescue-ssh-key">{{ isEn ? 'SSH Public Key' : '注入的 SSH 公钥' }}</label>
          <textarea
            id="rescue-ssh-key"
            v-model="form.sshPublicKey"
            rows="3"
            class="textarea w-full"
            placeholder="ssh-ed25519 AAAA..."
          />
        </div>

        <div
          v-else
          class="flex items-start gap-2 rounded-xl border border-primary/30 bg-success/8 px-3.5 py-2.5 text-xs leading-5 text-success"
        >
          <Icon icon="tabler:key" width="15" height="15" class="mt-0.5 shrink-0" />
          <span>
            {{ isEn
              ? 'Backend will generate a cryptographically random 20-character high-entropy password (zero hardcoded credentials) and show it once in the completed Job details.'
              : '后端将使用安全随机源生成 20 位高熵密码（彻底消除硬编码密码风险），完成后在后台作业结果中单次展示。' }}
          </span>
        </div>

        <div class="field">
          <label for="rescue-temp-shape">{{ isEn ? 'Temporary Rescue Shape (Optional)' : '临时救砖机规格（选填，留空自动选择）' }}</label>
          <input
            id="rescue-temp-shape"
            v-model="form.tempShape"
            type="text"
            class="input mono w-full"
            placeholder="VM.Standard.E2.1.Micro"
          >
          <p class="field-help">
            {{ isEn ? 'Leave empty to let backend pick an available minimal shape in the same AD.' : '留空将由后端在同可用域自动匹配可用的最小规格临时实例。' }}
          </p>
        </div>

        <!-- 强制默认勾选 keepBackupVolume -->
        <Checkbox v-model="form.keepBackupVolume" align="start" class="w-full rounded-xl border border-border bg-muted/40 p-3">
          <span class="block font-semibold text-foreground">
            {{ isEn ? 'Keep original boot volume as backup (Strongly Recommended)' : '保留原引导卷作为安全备份（默认开启，强烈推荐）' }}
          </span>
          <span class="block text-xs text-muted-foreground">
            {{ form.keepBackupVolume
              ? (isEn ? 'Original boot volume will be preserved so you can roll back manually if needed.' : '原引导卷不会被删除，若救砖后启动异常可随时手动挂回回滚。')
              : (isEn ? 'Warning: Unchecking deletes the original boot volume permanently after cloning!' : '警告：取消勾选将在完成后销毁原引导卷，存在不可逆数据丢失风险！') }}
          </span>
        </Checkbox>

        <!-- 输名确认解锁提交 -->
        <div class="space-y-1.5 rounded-xl border border-destructive/35 bg-destructive/8 p-3.5">
          <label for="rescue-confirm-name" class="block text-xs text-foreground">
            {{ isEn ? 'Type exact instance name' : '请输入完整实例名' }}
            <code class="mono mx-1 rounded bg-background px-1.5 py-0.5 font-semibold">{{ ctx.inst.value?.name }}</code>
            {{ isEn ? 'to unlock 9-step auto-rescue:' : '以解锁提交：' }}
          </label>
          <input
            id="rescue-confirm-name"
            v-model="form.confirmInstanceName"
            type="text"
            autocomplete="off"
            spellcheck="false"
            class="input mono w-full"
            :class="validation.nameMatched ? 'border-emerald-600 dark:border-emerald-400' : ''"
            :placeholder="ctx.inst.value?.name"
          >
        </div>

        <p
          v-if="!validation.valid"
          class="m-0 text-xs text-warning"
        >
          {{ validation.errors[0] }}
        </p>

        <div class="flex justify-end">
          <LockedControlGuard
            :locked="ctx.locked.value"
            :block="false"
            :visible-reason="false"
            :reason="isEn ? 'Instance is transitioning or busy. Wait until it settles.' : '实例正处于过渡态或执行中，请等待状态稳定后再提交。'"
          >
            <button
              type="button"
              class="btn btn--sm btn--danger-solid"
              :disabled="!validation.valid || submitting"
              @click="submitRescue"
            >
              <span v-if="submitting" class="btn-spin" aria-hidden="true" />
              <Icon v-else icon="tabler:first-aid-kit" width="15" height="15" />
              <span>{{ submitting ? (isEn ? 'Starting…' : '提交中…') : (isEn ? 'Start 9-Step Auto-Rescue' : '启动 9 步一键救砖 / 缩容') }}</span>
            </button>
          </LockedControlGuard>
        </div>
      </div>
    </div>
  </CollapsibleSection>
</template>
