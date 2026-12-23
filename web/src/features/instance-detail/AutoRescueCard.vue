<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { instanceOps, jobs as jobsApi } from '@/api'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { createDefaultAutoRescueForm, validateAutoRescueForm } from '@/lib/wave2'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import type { DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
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
          {{ isEn ? 'Open Job Progress ↗' : '查看实时步骤进度 ↗' }}
        </button>
      </div>

      <!-- 参数表单 -->
      <div class="space-y-3.5">
        <div class="field">
          <div class="flex items-center gap-1.5">
            <label for="rescue-boot-size">{{ isEn ? 'Target Boot Volume Size (GB)' : '目标引导卷容量（GB）' }}</label>
            <FieldHelpTip :text="isEn ? 'OCI minimum boot volume size is 47 GB. Use 47 GB to reclaim free-tier block storage quota.' : 'OCI 引导卷最小支持 47 GB，常用于将 100/200 GB 硬盘缩容回 47 GB 以释放免费块存储额度。'" />
          </div>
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
          class="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/8 px-3.5 py-2.5 text-xs leading-5 text-emerald-900 dark:text-emerald-200"
        >
          <Icon icon="tabler:key" width="15" height="15" class="mt-0.5 shrink-0" />
          <span>
            {{ isEn
              ? 'Backend will generate a cryptographically random 20-character high-entropy password (zero hardcoded credentials) and show it once in the completed Job details.'
              : '后端将使用安全随机源生成 20 位高熵密码（彻底消除硬编码密码风险），完成后在后台作业结果中单次展示。' }}
          </span>
        </div>

        <div class="field">
          <div class="flex items-center gap-1.5">
            <label for="rescue-temp-shape">{{ isEn ? 'Temporary Rescue Shape (Optional)' : '临时救砖机规格（选填，留空自动选择）' }}</label>
            <FieldHelpTip :text="isEn ? 'Leave empty to let backend pick an available minimal shape in the same AD.' : '留空将由后端在同可用域自动匹配可用的最小规格临时实例。'" />
          </div>
          <input
            id="rescue-temp-shape"
            v-model="form.tempShape"
            type="text"
            class="input mono w-full"
            placeholder="VM.Standard.E2.1.Micro"
          >
        </div>

        <!-- 强制默认勾选 keepBackupVolume -->
        <label class="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-muted/40 p-3 text-xs leading-5">
          <input v-model="form.keepBackupVolume" type="checkbox" class="mt-0.5 size-4 accent-[var(--primary)]">
          <div>
            <div class="font-semibold text-foreground">
              {{ isEn ? 'Keep original boot volume as backup (Strongly Recommended)' : '保留原引导卷作为安全备份（默认开启，强烈推荐）' }}
            </div>
            <div class="text-muted-foreground">
              {{ form.keepBackupVolume
                ? (isEn ? 'Original boot volume will be preserved so you can roll back manually if needed.' : '原引导卷不会被删除，若救砖后启动异常可随时手动挂回回滚。')
                : (isEn ? 'Warning: Unchecking deletes the original boot volume permanently after cloning!' : '警告：取消勾选将在完成后销毁原引导卷，存在不可逆数据丢失风险！') }}
            </div>
          </div>
        </label>

        <!-- 输名确认解锁提交 -->
        <div class="space-y-1.5 rounded-xl border border-rose-500/35 bg-rose-500/8 p-3.5">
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
          class="m-0 text-xs text-amber-800 dark:text-amber-300"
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
