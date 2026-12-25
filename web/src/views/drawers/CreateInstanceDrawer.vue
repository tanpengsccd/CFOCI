<script setup lang="ts">
/**
 * CFOCI v3 账号锁定创建实例 & 同配置多次抢机居中 Modal（严格对齐 Stitch 05-emerald-provision-hunt-modal.png）：
 * - 100% 居中 ModalDialog，顶部展示锁定账号徽标 [CODE] 别名 · 区域（全局打开允许选账号/区域）
 * - 两行零溢出剩余配额与超额提醒条
 * - 双选模式单选卡：立即创建实例 vs 后台自动循环抢机（支持 targetCount 1–20 同配置多次抢机）
 * - 全表单短枚举强制使用无障碍行内 Radio（SegmentedControl / 单选卡），长列表（镜像、子网、全部机型）用可搜索选择
 * - 可折叠大容器：基础计算规格与网络拓扑（默认展开）+ 高级启动脚本与标签（默认折叠）
 * - 底部左侧「探测实时库存」，右侧「取消」+ 唯一实心翡翠绿 Primary CTA
 */
import { Icon } from '@iconify/vue'
import { computed, ref, watch } from 'vue'
import { locale, t } from '@/i18n'
import { acctColor } from '@/lib/format'
import { shortAd } from '@/lib/adapt'
import { ALWAYS_FREE, armFreeText } from '@/lib/freetier'
import AccountGuard from '@/components/cfsmx/AccountGuard.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import FormTemplateBanner from '@/components/cfsmx/FormTemplateBanner.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import SwitchRow from '@/components/SwitchRow.vue'
import CheckList from '@/components/CheckList.vue'
import SelectMenu, { type SelectGroup } from '@/components/SelectMenu.vue'
import { useLaunchDraft } from '@/features/launch/useLaunchDraft'

const d = useLaunchDraft()
const isEn = computed(() => locale.value === 'en')

const dialogTitle = computed(() =>
  d.mode.value === 'hunt'
    ? (isEn.value ? 'Provision & Background Hunt' : '创建实例 · 后台循环抢机')
    : (isEn.value ? 'Create Instance' : '创建实例')
)

const submitLabel = computed(() => {
  if (d.submitting.value) return t.common.submitting
  if (d.mode.value === 'hunt') {
    const n = Math.max(1, Math.round(Number(d.huntForm.targetCount) || 1))
    return n > 1
      ? (isEn.value ? `Start Hunt (${n} Instances)` : `启动后台抢机（连抢 ${n} 台）`)
      : (isEn.value ? 'Start Background Hunt' : '启动后台抢机任务')
  }
  return isEn.value ? 'Create Instance Now' : '立即创建实例'
})

/* ---------- 账号 / 区域选项（非锁定入口） ---------- */

const accountOptions = computed(() =>
  d.usableAccounts.value.map(a => ({
    value: a.id,
    label: `${a.code} · ${a.alias}`
  }))
)

const accountGroups = computed<SelectGroup[]>(() => [{
  label: isEn.value ? 'OCI Accounts' : '已接入 OCI 账号',
  options: d.usableAccounts.value.map(a => ({
    value: a.id,
    label: `${a.code} · ${a.alias}`,
    dot: acctColor(a.colorIndex)
  }))
}])

const regionOptions = computed(() =>
  (d.account.value.regions ?? []).map(r => ({ value: r, label: r }))
)

const regionGroups = computed<SelectGroup[]>(() => [{
  label: isEn.value ? 'Subscribed Regions' : '已订阅区域',
  options: regionOptions.value
}])

/* ---------- 抢机目标台数 Radio（1/2/3/4/自定义） ---------- */

const targetCountMode = ref<'1' | '2' | '3' | '4' | 'custom'>('1')
watch(() => d.huntForm.targetCount, (val) => {
  if (val === 1 || val === 2 || val === 3 || val === 4) {
    if (targetCountMode.value !== 'custom') targetCountMode.value = String(val) as '1' | '2' | '3' | '4'
  } else {
    targetCountMode.value = 'custom'
  }
})

const TARGET_COUNT_OPTIONS = computed(() => [
  { value: '1', label: isEn.value ? '1 VM' : '1 台' },
  { value: '2', label: isEn.value ? '2 VMs' : '2 台' },
  { value: '3', label: isEn.value ? '3 VMs' : '3 台' },
  { value: '4', label: isEn.value ? '4 VMs' : '4 台' },
  { value: 'custom', label: isEn.value ? 'Custom' : '自定义' }
])

function pickTargetCountMode(v: string | number | boolean) {
  const s = String(v) as '1' | '2' | '3' | '4' | 'custom'
  targetCountMode.value = s
  if (s !== 'custom') {
    d.huntForm.targetCount = Number(s)
  } else if (d.huntForm.targetCount <= 4) {
    d.huntForm.targetCount = 5
  }
}

/* ---------- 抢机轮询间隔 Radio（60s / 120s / 300s / 自定义 ≥60s） ---------- */

const intervalMode = ref<'60' | '120' | '300' | 'custom'>('60')
const INTERVAL_OPTIONS = computed(() => [
  { value: '60', label: isEn.value ? '60s' : '60 秒' },
  { value: '120', label: isEn.value ? '120s' : '120 秒' },
  { value: '300', label: isEn.value ? '300s' : '300 秒' },
  { value: 'custom', label: isEn.value ? 'Custom ≥60s' : '自定义 ≥60s' }
])

function pickIntervalMode(v: string | number | boolean) {
  const s = String(v) as '60' | '120' | '300' | 'custom'
  intervalMode.value = s
  if (s !== 'custom') {
    d.huntForm.intervalSeconds = Number(s)
  } else if (d.huntForm.intervalSeconds < 60) {
    d.huntForm.intervalSeconds = 90
  }
}

/* ---------- 有效期 Radio ---------- */

const durationModel = computed(() =>
  d.customDuration.value ? 'custom' : String(d.huntForm.expiresInHours)
)
const DURATION_RADIO_OPTIONS = computed(() => [
  ...d.DURATION_PRESETS.value.map(p => ({ value: String(p.hours), label: p.label })),
  { value: 'custom', label: t.createInst.custom }
])
function pickDurationRadio(v: string | number | boolean) {
  if (v === 'custom') d.customDuration.value = true
  else d.pickDuration(Number(v))
}

/* ---------- 机型预设单选卡（ARM 4C24G / 2C12G / AMD Micro / 自定义） ---------- */

const customShapeOpen = ref(false)

interface PresetCard {
  key: string
  title: string
  sub: string
  shape: string
  ocpus: number
  memoryInGbs: number
  bootGb: number
  free: boolean
}

const QUICK_PRESET_CARDS = computed<PresetCard[]>(() => [
  {
    key: 'arm-free-max',
    title: `ARM A1.Flex · ${ALWAYS_FREE.armOcpus}C ${ALWAYS_FREE.armMemoryGB}G`,
    sub: isEn.value ? 'Always Free Max' : '永久免费满配',
    shape: 'VM.Standard.A1.Flex',
    ocpus: ALWAYS_FREE.armOcpus,
    memoryInGbs: ALWAYS_FREE.armMemoryGB,
    bootGb: 50,
    free: true
  },
  {
    key: 'arm-4-24',
    title: 'ARM A1.Flex · 4C 24G',
    sub: isEn.value ? 'Trial / PAYG High Spec' : '试用号 / 升级号高配',
    shape: 'VM.Standard.A1.Flex',
    ocpus: 4,
    memoryInGbs: 24,
    bootGb: 50,
    free: ALWAYS_FREE.armOcpus >= 4
  },
  {
    key: 'amd-micro',
    title: 'AMD E2.1.Micro · 1C 1G',
    sub: isEn.value
      ? `Always Free x86 (up to ${ALWAYS_FREE.microInstances})`
      : `永久免费 x86（最多 ${ALWAYS_FREE.microInstances} 台）`,
    shape: 'VM.Standard.E2.1.Micro',
    ocpus: 1,
    memoryInGbs: 1,
    bootGb: 50,
    free: true
  }
])

const activePresetKey = computed(() => {
  if (customShapeOpen.value) return 'custom'
  const hit = QUICK_PRESET_CARDS.value.find(
    p => d.form.shape === p.shape && d.form.ocpu === p.ocpus && d.form.memGb === p.memoryInGbs
  )
  return hit ? hit.key : 'custom'
})

function selectPresetCard(p: PresetCard) {
  customShapeOpen.value = false
  d.pickPreset({ shape: p.shape, ocpus: p.ocpus, memoryInGbs: p.memoryInGbs, bootGb: p.bootGb })
}

/* ---------- 可用区策略行内 Radio（仅 >5 项退回 Combobox） ---------- */

const adRadioOptions = computed(() => [
  { value: 'all', label: isEn.value ? 'All ADs Round-Robin' : '全部可用区自动轮询' },
  ...d.ads.value.map(ad => ({ value: ad.name, label: shortAd(ad.name) }))
])

const adSelectGroups = computed<SelectGroup[]>(() => [{
  label: isEn.value ? 'Availability Domain' : '可用区策略',
  options: adRadioOptions.value
}])

/* ---------- 磁盘性能 VPU 行内 Radio（10 平衡 / 20 高性能 / 0 低成本） ---------- */

const VPU_OPTIONS = computed(() => [
  { value: 10, label: isEn.value ? '10 Balanced' : '10 平衡' },
  { value: 20, label: isEn.value ? '20 High Perf' : '20 高性能' },
  { value: 0, label: isEn.value ? '0 Low Cost' : '0 低成本' }
])

/* ---------- 镜像与子网分组 ---------- */

const imageGroups = computed<SelectGroup[]>(() => [{
  label: isEn.value
    ? `Compatible Images (${d.visibleImages.value.length})`
    : `匹配机型镜像（${d.visibleImages.value.length}）`,
  options: d.visibleImages.value.map(im => ({
    value: im.id,
    label: `${d.imageLabel(im)} · ${im.operatingSystem} ${im.operatingSystemVersion}`
  }))
}])

const subnetGroups = computed<SelectGroup[]>(() => [{
  label: isEn.value ? 'Network Topology' : 'VCN 与子网',
  options: [
    {
      value: '',
      label: isEn.value ? 'Auto-create / reuse default public VCN & subnet' : '自动创建 / 复用默认公网 VCN 与子网'
    },
    ...d.subnets.value.map(sn => ({
      value: sn.id,
      label: `${sn.displayName} (${sn.cidrBlock}${sn.prohibitPublicIpOnVnic ? (isEn.value ? ' · Private' : ' · 私有') : ''})`
    }))
  ]
}])

const armQuotaDisplay = computed(() => {
  if (!d.quota.loaded) return isEn.value ? 'Checking…' : '读取中'
  if (d.quota.unlimited.ocpu || d.quota.unlimited.mem) {
    return isEn.value
      ? `Unlimited (${d.quota.ocpuUsed}C / ${d.quota.memUsed}G used)`
      : `无上限（已用 ${d.quota.ocpuUsed} 核 / ${d.quota.memUsed}G）`
  }
  if (d.remainingOcpu.value !== null && d.remainingMem.value !== null) {
    return `${d.remainingOcpu.value}C / ${d.remainingMem.value}G`
  }
  return '—'
})

const microQuotaDisplay = computed(() => {
  if (!d.quota.loaded) return isEn.value ? 'Checking…' : '读取中'
  if (d.quota.unlimited.micro) {
    return isEn.value
      ? `Unlimited (${d.quota.microUsed} used)`
      : `无上限（已用 ${d.quota.microUsed} 台）`
  }
  if (d.remainingMicro.value !== null) {
    return `${d.remainingMicro.value} ${isEn.value ? 'left' : '台'}`
  }
  return '—'
})

const blockQuotaDisplay = computed(() => {
  if (!d.quota.loaded) return isEn.value ? 'Checking…' : '读取中'
  if (d.quota.unlimited.block) {
    return isEn.value
      ? `Unlimited (${d.quota.blockUsed} GB used)`
      : `无上限（已用 ${d.quota.blockUsed} GB）`
  }
  if (d.remainingBlock.value !== null) {
    return `${d.remainingBlock.value} GB`
  }
  return '—'
})

const computeSectionOpen = ref(true)
const advancedSectionOpen = ref(false)
</script>

<template>
  <ModalDialog size="lg" :title="dialogTitle" @close="d.closeDrawer()">
    <template #header>
      <header class="ci-head">
        <div class="ci-head__left">
          <div class="ci-head__title-row">
            <span class="ci-head__icon" aria-hidden="true">
              <Icon :icon="d.mode.value === 'hunt' ? 'tabler:radar-2' : 'tabler:server-bolt'" width="18" height="18" />
            </span>
            <h2 class="ci-head__title">{{ dialogTitle }}</h2>
            <span
              v-if="d.isAccountLocked.value && d.form.accountId"
              class="ci-locked-badge"
              data-locked-account-badge
            >
              <span class="size-2 rounded-full shrink-0" :style="{ background: acctColor(d.account.value.colorIndex) }" />
              <span class="mono font-semibold">[{{ d.account.value.code }}]</span>
              <span class="truncate">{{ d.account.value.alias }}</span>
              <span class="mono dim">· {{ d.region.value }}</span>
            </span>
          </div>
          <p class="ci-head__sub">
            {{ d.isAccountLocked.value
              ? (isEn ? 'Account & region locked from workbench card. Configure spec and launch or hunt.' : '已锁定当前工作台账号与区域，确认规格后可立即建机或启动后台循环抢机。')
              : (isEn ? 'Choose target OCI account, region, compute spec and launch or start a repeatable hunt task.' : '选择目标 OCI 账号与规格，支持单次立即建机或同配置连抢多台。') }}
          </p>
        </div>
        <button type="button" class="ci-close" :aria-label="t.common.close" @click="d.closeDrawer()">
          <Icon icon="tabler:x" width="16" height="16" />
        </button>
      </header>
    </template>

    <div class="ci-body" data-create-instance-modal>
      <FormTemplateBanner v-if="d.templateApplied.value" :visible="d.templateApplied.value" @reset="d.resetTemplate()" />

      <p v-if="d.optionError.value" class="ci-alert ci-alert--danger" role="alert">
        <Icon icon="tabler:alert-circle" width="15" height="15" class="shrink-0 mt-0.5" />
        <span>{{ d.optionError.value }}</span>
      </p>

      <!-- 全局入口才显示账号/区域选择器；从账号卡进入已锁定 -->
      <section v-if="!d.isAccountLocked.value" class="ci-scope-card" data-launch-account-picker>
        <div class="ci-scope-grid">
          <div class="field">
            <span class="ci-lbl">{{ isEn ? 'OCI Account' : '目标 OCI 账号' }}</span>
            <SegmentedControl
              v-if="accountOptions.length > 0 && accountOptions.length <= 4"
              :model-value="d.form.accountId"
              :options="accountOptions"
              wrap
              :aria-label="isEn ? 'Target account' : '目标账号'"
              @update:model-value="d.form.accountId = String($event)"
            />
            <SelectMenu
              v-else
              v-model="d.form.accountId"
              :groups="accountGroups"
              :min-width="220"
              :placeholder="isEn ? 'Select OCI account' : '选择 OCI 账号'"
              :aria-label="isEn ? 'Target account' : '目标账号'"
            />
          </div>

          <div class="field">
            <span class="ci-lbl">{{ isEn ? 'Region' : '目标区域' }}</span>
            <SegmentedControl
              v-if="regionOptions.length > 0 && regionOptions.length <= 4"
              :model-value="d.form.region"
              :options="regionOptions"
              wrap
              :aria-label="isEn ? 'Target region' : '目标区域'"
              @update:model-value="d.form.region = String($event)"
            />
            <SelectMenu
              v-else
              v-model="d.form.region"
              :groups="regionGroups"
              :min-width="200"
              :aria-label="isEn ? 'Target region' : '目标区域'"
            />
          </div>
        </div>
      </section>

      <!-- 两行零溢出剩余配额与超额提醒条 -->
      <section class="ci-quota-strip" data-launch-quota-strip>
        <div class="ci-quota-line1">
          <span class="ci-quota-tag" data-launch-quota-arm>
            <Icon icon="tabler:cpu" width="13" height="13" />
            <span>ARM:</span>
            <strong class="mono tabular-nums">{{ armQuotaDisplay }}</strong>
          </span>
          <span class="ci-quota-tag" data-launch-quota-micro>
            <Icon icon="tabler:box" width="13" height="13" />
            <span>AMD Micro:</span>
            <strong class="mono tabular-nums">{{ microQuotaDisplay }}</strong>
          </span>
          <span class="ci-quota-tag" data-launch-quota-block>
            <Icon icon="tabler:database" width="13" height="13" />
            <span>{{ isEn ? 'Free Disk:' : '剩余免费盘:' }}</span>
            <strong class="mono tabular-nums">{{ blockQuotaDisplay }}</strong>
          </span>
          <span class="ci-quota-tag">
            <Icon icon="tabler:world" width="13" height="13" />
            <span>{{ isEn ? 'Egress:' : '免费出站:' }}</span>
            <strong class="mono tabular-nums">10 TB / {{ isEn ? 'mo' : '月' }}</strong>
          </span>
        </div>
        <div
          class="ci-quota-line2"
          :class="{
            'is-danger': d.overQuota.value,
            'is-warn': !d.overQuota.value && !d.isFreeShape.value,
            'is-ok': !d.overQuota.value && d.isFreeShape.value
          }"
        >
          <Icon
            :icon="d.overQuota.value || !d.isFreeShape.value ? 'tabler:alert-triangle' : 'tabler:circle-check'"
            width="14"
            height="14"
            class="shrink-0"
          />
          <span v-if="d.overQuota.value">
            {{ isEn
              ? `Selected ${d.form.ocpu}C / ${d.form.memGb}G exceeds remaining Always Free ARM quota (${d.remainingOcpu.value ?? 0}C / ${d.remainingMem.value ?? 0}G). Reduce spec or switch to Background Hunt.`
              : `当前规格 ${d.form.ocpu}C / ${d.form.memGb}G 已超出账号剩余永久免费 ARM 配额（剩余 ${d.remainingOcpu.value ?? 0}C / ${d.remainingMem.value ?? 0}G），超出部分将产生计费，建议降低规格或改用后台抢机。` }}
          </span>
          <span v-else-if="!d.isFreeShape.value">
            {{ t.createInst.paidCost(d.form.shape) }}
          </span>
          <span v-else>
            {{ isEn
              ? `Selected spec uses an OCI Always Free shape family (Always Free baseline: ARM ${armFreeText} · AMD up to ${ALWAYS_FREE.microInstances} Micro VMs · ${ALWAYS_FREE.blockGB} GB boot+block; actual account limit takes precedence).`
              : `当前所选机型属于 OCI 永久免费规格族（Always Free 基准：ARM 合计 ${armFreeText} · AMD ${ALWAYS_FREE.microInstances} 台 · 免费卷 ${ALWAYS_FREE.blockGB} GB，以账号实际配额为准）。` }}
          </span>
        </div>
      </section>

      <!-- 模式双选单选卡：立即创建实例 vs 后台自动循环抢机 -->
      <div class="ci-mode-grid" role="radiogroup" :aria-label="t.createInst.mode" data-launch-mode-group>
        <button
          type="button"
          role="radio"
          :aria-checked="d.mode.value === 'now'"
          class="ci-mode-card"
          :class="{ 'is-active': d.mode.value === 'now' }"
          data-launch-mode="now"
          @click="d.mode.value = 'now'"
        >
          <span class="ci-radio-dot" :class="{ 'is-checked': d.mode.value === 'now' }" aria-hidden="true" />
          <span class="ci-mode-card__body">
            <span class="ci-mode-card__title">{{ isEn ? 'Create Instance Now (Single Run)' : '立即创建实例（单次发起）' }}</span>
            <span class="ci-mode-card__sub">{{ isEn ? 'Calls OCI launch immediately; succeeds when capacity is available.' : '立即向 OCI 发起单次创建，适用于当前有现货库存的机型。' }}</span>
          </span>
        </button>

        <button
          type="button"
          role="radio"
          :aria-checked="d.mode.value === 'hunt'"
          class="ci-mode-card"
          :class="{ 'is-active': d.mode.value === 'hunt' }"
          data-launch-mode="hunt"
          @click="d.mode.value = 'hunt'"
        >
          <span class="ci-radio-dot" :class="{ 'is-checked': d.mode.value === 'hunt' }" aria-hidden="true" />
          <span class="ci-mode-card__body">
            <span class="ci-mode-card__title">{{ isEn ? 'Background Auto-Hunt (Retry on Out of Capacity)' : '后台自动循环抢机（缺货自动轮询重试）' }}</span>
            <span class="ci-mode-card__sub">{{ isEn ? 'Polls across ADs on schedule; supports multi-target repeatable hunting (1–20).' : '按间隔后台自动轮询重试，支持同配置连抢多台并自动递增后缀去重。' }}</span>
          </span>
        </button>
      </div>

      <!-- 抢机专属配置区（含核心新功能：同配置多次抢机 targetCount 1-20） -->
      <section v-if="d.mode.value === 'hunt'" class="ci-hunt-panel" data-hunt-config-panel>
        <div class="ci-hunt-grid">
          <div class="field">
            <span class="ci-lbl">{{ isEn ? 'Target Hunt Count (Repeatable)' : '目标抢机台数（同配置连抢）' }}</span>
            <div class="ci-inline-control">
              <SegmentedControl
                :model-value="targetCountMode"
                :options="TARGET_COUNT_OPTIONS"
                wrap
                :aria-label="isEn ? 'Target hunt count' : '目标抢机台数'"
                data-hunt-target-radio
                @update:model-value="pickTargetCountMode($event)"
              />
              <input
                v-if="targetCountMode === 'custom'"
                v-model.number="d.huntForm.targetCount"
                type="number"
                min="1"
                :max="d.maxTargetCount.value"
                step="1"
                class="input mono ci-num-input tabular-nums"
                data-hunt-target-input
                :aria-label="isEn ? 'Custom target count' : '自定义目标台数'"
              />
            </div>
            <p class="field-help" :style="{ color: d.targetCountError.value ? 'var(--destructive)' : undefined }">
              {{ d.targetCountError.value || (isEn
                ? `Supports repeating the same spec or hunting up to ${d.maxTargetCount.value} instances in one task; task stays active until target count is reached with auto-incremented instance names.`
                : `支持同一配置重复提交或单任务连抢多台（1–${d.maxTargetCount.value} 台）；成功满目标台数前任务保持运行，多台实例名自动递增后缀去重。`) }}
            </p>
          </div>

          <div class="field">
            <span class="ci-lbl">{{ isEn ? 'Poll Interval' : '抢机轮询间隔' }}</span>
            <div class="ci-inline-control">
              <SegmentedControl
                :model-value="intervalMode"
                :options="INTERVAL_OPTIONS"
                wrap
                :aria-label="isEn ? 'Poll interval' : '抢机轮询间隔'"
                data-hunt-interval-radio
                @update:model-value="pickIntervalMode($event)"
              />
              <input
                v-if="intervalMode === 'custom'"
                id="hi"
                v-model.number="d.huntForm.intervalSeconds"
                type="number"
                :min="d.minInterval.value"
                max="3600"
                step="10"
                class="input mono ci-num-input tabular-nums"
                :aria-label="t.createInst.interval"
              />
            </div>
            <p class="field-help" :style="{ color: d.intervalTooFast.value ? 'var(--warning)' : undefined }">
              {{ d.intervalHint.value }} · {{ isEn ? 'Cloudflare Workers Cron floor is 60s.' : 'Cloudflare Workers Cron 最小调度粒度为 60 秒。' }}
            </p>
          </div>
        </div>

        <div class="ci-hunt-grid">
          <div class="field">
            <span class="ci-lbl">{{ t.createInst.duration }}</span>
            <div class="ci-inline-control">
              <SegmentedControl
                :model-value="durationModel"
                :options="DURATION_RADIO_OPTIONS"
                wrap
                :aria-label="t.createInst.duration"
                @update:model-value="pickDurationRadio($event)"
              />
              <input
                v-if="d.customDuration.value"
                v-model.number="d.huntForm.expiresInHours"
                type="number"
                min="1"
                max="8760"
                step="24"
                class="input mono ci-num-input tabular-nums"
                :aria-label="t.createInst.customLabel"
              />
            </div>
          </div>

          <div class="field">
            <label for="hm" class="ci-lbl">{{ t.createInst.maxAttempts }}</label>
            <input
              id="hm"
              v-model.number="d.huntForm.maxAttempts"
              type="number"
              min="0"
              max="100000"
              step="100"
              class="input mono tabular-nums"
              :placeholder="isEn ? '0 = unlimited until expiry' : '0 表示不限次数，直至过期'"
            />
          </div>
        </div>

        <SwitchRow
          :model-value="d.huntForm.precheckCapacity"
          :title="t.createInst.precheck"
          :sub="t.createInst.precheckSub"
          @update:model-value="v => d.huntForm.precheckCapacity = v"
        />
        <CheckList
          v-if="!d.huntForm.precheckCapacity"
          :items="[{ tone: 'warn', text: t.createInst.precheckOff }]"
        />
      </section>

      <!-- 可折叠分区 #1：基础计算规格与网络拓扑（默认展开） -->
      <CollapsibleSection
        id="launch-compute-network"
        v-model:open="computeSectionOpen"
        icon="tabler:cpu"
        :title="isEn ? 'Compute Specification & Network Topology' : '基础计算规格与网络拓扑'"
        :subtitle="`${d.form.shape} · ${d.form.ocpu}C/${d.form.memGb}G · ${d.form.bootGb}GB · ${d.form.vpu} VPU`"
      >
        <!-- 机型预设单选卡 -->
        <div class="field">
          <span class="ci-lbl">{{ isEn ? 'Machine Preset' : '机型预设' }}</span>
          <div class="ci-preset-grid" role="radiogroup" :aria-label="isEn ? 'Machine preset' : '机型预设'">
            <button
              v-for="p in QUICK_PRESET_CARDS"
              :key="p.key"
              type="button"
              role="radio"
              :aria-checked="activePresetKey === p.key"
              class="ci-preset-card"
              :class="{ 'is-active': activePresetKey === p.key }"
              @click="selectPresetCard(p)"
            >
              <span class="ci-preset-card__top">
                <span class="font-semibold t-xs">{{ p.title }}</span>
                <span v-if="p.free" class="ci-free-pill">{{ isEn ? 'Free' : '免费' }}</span>
              </span>
              <span class="t-2xs dim">{{ p.sub }}</span>
            </button>

            <button
              type="button"
              role="radio"
              :aria-checked="activePresetKey === 'custom'"
              class="ci-preset-card"
              :class="{ 'is-active': activePresetKey === 'custom' }"
              @click="customShapeOpen = true"
            >
              <span class="ci-preset-card__top">
                <span class="font-semibold t-xs">{{ isEn ? 'Custom Shape' : '自定义机型' }}</span>
                <Icon icon="tabler:adjustments" width="13" height="13" class="dim" />
              </span>
              <span class="t-2xs dim truncate mono">{{ d.form.shape }}</span>
            </button>
          </div>
        </div>

        <!-- 全部机型下拉（仅点「自定义机型」或当前非预设时展示） -->
        <div v-if="activePresetKey === 'custom'" class="field">
          <span class="ci-lbl">{{ t.createInst.allShapes }}</span>
          <SelectMenu
            :model-value="d.form.shape"
            :groups="d.shapeGroups.value"
            :placeholder="d.shapes.value.length ? t.createInst.pickShape : t.createInst.loadingShapes"
            :disabled="!d.shapes.value.length"
            :min-width="320"
            :aria-label="t.createInst.pickShape"
            @update:model-value="d.pickShape($event)"
          />
        </div>

        <!-- 弹性规格滑块 + 引导卷与 VPU 行内 Radio -->
        <div class="ci-spec-grid">
          <div v-if="d.isFlexible.value" class="field">
            <label for="ci-ocpu" class="ci-lbl flex justify-between">
              <span>OCPU</span>
              <span class="mono font-semibold text-foreground tabular-nums">{{ d.form.ocpu }} C</span>
            </label>
            <input
              id="ci-ocpu"
              type="range"
              :min="d.minOcpu.value"
              :max="d.maxOcpu.value"
              step="1"
              :value="d.form.ocpu"
              @input="d.onOcpu(Number(($event.target as HTMLInputElement).value))"
            />
          </div>

          <div v-if="d.isFlexible.value" class="field">
            <label for="ci-mem" class="ci-lbl flex justify-between">
              <span>{{ t.createInst.memory }}</span>
              <span class="mono font-semibold text-foreground tabular-nums">{{ d.form.memGb }} GB</span>
            </label>
            <input
              id="ci-mem"
              v-model.number="d.form.memGb"
              type="range"
              :min="d.minMem.value"
              :max="d.maxMem.value"
              step="1"
            />
          </div>

          <div class="field">
            <label for="ci-boot" class="ci-lbl flex justify-between">
              <span>{{ t.createInst.bootVolume }}</span>
              <span class="mono font-semibold text-foreground tabular-nums">{{ d.form.bootGb }} GB</span>
            </label>
            <input
              id="ci-boot"
              v-model.number="d.form.bootGb"
              type="range"
              min="50"
              :max="d.maxBootGb.value"
              step="10"
            />
          </div>
        </div>

        <!-- 磁盘性能 VPU + 突发基线（全部使用行内 Radio，零短下拉） -->
        <div class="ci-two-col">
          <div class="field">
            <span class="ci-lbl">{{ isEn ? 'Boot Volume Performance (VPU)' : '磁盘性能档位（VPU）' }}</span>
            <SegmentedControl
              :model-value="d.form.vpu"
              :options="VPU_OPTIONS"
              wrap
              :aria-label="isEn ? 'Boot volume VPU' : '磁盘性能 VPU'"
              data-launch-vpu-radio
              @update:model-value="d.form.vpu = Number($event)"
            />
            <p class="field-help">
              {{ isEn ? '0 Lower Cost / 10 Balanced (Always Free default) / 20 Higher Performance — passed directly as OCI bootVolumeVpusPerGB.' : '0 低成本 / 10 平衡（永久免费推荐）/ 20 高性能（升级号提速），均原样透传至 OCI bootVolumeVpusPerGB。' }}
            </p>
          </div>

          <div v-if="d.canBurst.value" class="field">
            <span class="ci-lbl">{{ t.createInst.cpuBaseline }}</span>
            <SegmentedControl
              :model-value="d.form.baseline"
              :options="d.burstOptions.value"
              wrap
              :aria-label="t.createInst.cpuBaseline"
              @update:model-value="d.form.baseline = String($event)"
            />
          </div>
        </div>

        <!-- 实例名称 + 可用区策略行内 Radio -->
        <div class="ci-two-col">
          <div class="field">
            <label for="iname" class="ci-lbl">{{ t.createInst.name }}</label>
            <input id="iname" v-model="d.form.name" class="input mono" :placeholder="isEn ? 'e.g. sjc-arm-1' : '如 sjc-arm-1'" />
            <p class="field-help">
              {{ d.mode.value === 'hunt' && d.huntForm.targetCount > 1
                ? (isEn ? 'Multi-target hunt appends -1, -2... automatically.' : '连抢多台时将自动追加 -1、-2 后缀去重。')
                : (isEn ? 'Leave auto-generated or customize display name.' : '已自动生成区域前缀短名，可直接修改。') }}
            </p>
          </div>

          <div class="field">
            <span class="ci-lbl">{{ isEn ? 'Availability Domain Strategy' : '可用区策略' }}</span>
            <SegmentedControl
              v-if="adRadioOptions.length <= 5"
              :model-value="d.form.adStrategy"
              :options="adRadioOptions"
              wrap
              :aria-label="isEn ? 'Availability domain strategy' : '可用区策略'"
              data-launch-ad-radio
              @update:model-value="d.form.adStrategy = String($event)"
            />
            <SelectMenu
              v-else
              v-model="d.form.adStrategy"
              :groups="adSelectGroups"
              :min-width="240"
              :aria-label="isEn ? 'Availability domain strategy' : '可用区策略'"
            />
          </div>
        </div>

        <!-- 操作系统镜像（长列表：系统快捷筛选 + 关键词搜索 + 下拉选择） -->
        <div class="field">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="ci-lbl">{{ t.createInst.image }}</span>
            <Checkbox v-model="d.latestOnly.value">
              <span class="t-xs dim">{{ t.createInst.latestOnly }}</span>
            </Checkbox>
          </div>
          <div v-if="d.osFamilies.value.length > 0" class="ci-os-chips">
            <button
              type="button"
              class="pill"
              :class="{ 'is-active': d.osFilter.value === '' }"
              @click="d.osFilter.value = ''"
            >
              {{ t.common.all }} ({{ d.images.value.length }})
            </button>
            <button
              v-for="f in d.osFamilies.value"
              :key="f.os"
              type="button"
              class="pill"
              :class="{ 'is-active': d.osFilter.value === f.os }"
              @click="d.osFilter.value = d.osFilter.value === f.os ? '' : f.os"
            >
              {{ f.os }} ({{ f.n }})
            </button>
          </div>
          <div class="ci-image-row">
            <input
              v-model="d.imageSearch.value"
              type="search"
              class="input ci-image-search"
              :placeholder="isEn ? 'Filter image by name or version…' : '按镜像名或版本快速过滤…'"
              :aria-label="isEn ? 'Filter OS images' : '过滤系统镜像'"
              @compositionstart="d.onImageSearchCompositionStart"
              @compositionend="d.onImageSearchCompositionEnd"
            />
            <SelectMenu
              v-model="d.form.imageId"
              :groups="imageGroups"
              :disabled="d.loadingImages.value || d.visibleImages.value.length === 0"
              :min-width="280"
              :placeholder="d.loadingImages.value ? (isEn ? 'Loading images…' : '加载镜像中…') : t.createInst.noImages"
              :aria-label="t.createInst.image"
            />
          </div>
        </div>

        <!-- VCN 与子网（长列表 Combobox） + 公网 IPv4 / IPv6 -->
        <div class="field">
          <span class="ci-lbl">{{ t.createInst.subnet }}</span>
          <SelectMenu
            :model-value="d.form.subnetId"
            :groups="subnetGroups"
            :disabled="d.loadingSubnets.value"
            :min-width="320"
            :aria-label="t.createInst.subnet"
            @update:model-value="d.pickSubnet($event)"
          />
          <p v-if="d.subnetConflict.value" class="field-help" style="color: var(--warning)">
            {{ d.subnetConflict.value }}
          </p>
        </div>

        <div class="ci-net-switches">
          <SwitchRow v-model="d.form.publicIp" :title="t.createInst.assignV4" :sub="t.createInst.assignV4Sub" />
          <SwitchRow v-model="d.form.ipv6" :title="t.createInst.enableV6" :sub="t.createInst.enableV6Sub" />
        </div>

        <div class="field">
          <label for="sshkey" class="ci-lbl">{{ t.createInst.sshKey }}</label>
          <textarea
            id="sshkey"
            v-model="d.form.sshKey"
            class="textarea mono"
            rows="2"
            spellcheck="false"
            placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5…"
          />
          <p class="field-help">{{ t.createInst.sshHint }}</p>
        </div>
      </CollapsibleSection>

      <!-- 可折叠分区 #2：高级启动脚本（默认折叠 defaultOpen = false） -->
      <CollapsibleSection
        id="launch-advanced-init"
        v-model:open="advancedSectionOpen"
        icon="tabler:terminal-2"
        :title="isEn ? 'Advanced Startup Script (cloud-init / User Data)' : '高级启动脚本（cloud-init / 用户数据）与初始化'"
        :subtitle="isEn ? 'Optional YAML/shell script executed on first boot' : '可选，首次开机自动执行（自动 Base64 编码）'"
      >
        <div class="field">
          <label for="ci" class="ci-lbl">{{ t.createInst.cloudInit }}</label>
          <textarea
            id="ci"
            v-model="d.form.cloudInit"
            class="textarea mono"
            rows="5"
            spellcheck="false"
            placeholder="#cloud-config"
          />
        </div>
      </CollapsibleSection>

      <!-- 实时库存探测结果条 -->
      <div v-if="d.probeResult.value" class="ci-probe-result" data-launch-probe-result>
        <div class="flex items-center gap-2 mb-1.5">
          <Icon icon="tabler:radar-2" width="15" height="15" class="text-primary" />
          <span class="t-xs font-semibold">
            {{ isEn ? 'Live Capacity Probe Result' : '实时库存探测结果' }}
          </span>
          <span class="mono t-2xs dim">{{ d.probeResult.value.shape }}</span>
        </div>
        <div class="ci-probe-chips">
          <span
            v-for="item in d.probeResult.value.results"
            :key="item.availabilityDomain"
            class="ci-probe-chip"
            :class="item.status === 'AVAILABLE' ? 'is-ok' : 'is-out'"
          >
            <span class="mono">{{ item.short || shortAd(item.availabilityDomain) }}</span>
            <span>{{ item.status === 'AVAILABLE' ? (isEn ? 'Available' : '有现货') : (isEn ? 'Out of Capacity' : '缺货') }}</span>
          </span>
        </div>
      </div>
    </div>

    <template #footer>
      <footer class="ci-foot">
        <button
          type="button"
          class="btn btn--sm whitespace-nowrap"
          data-launch-probe
          :disabled="d.probing.value || !d.form.accountId || !d.region.value || !d.form.shape"
          @click="d.probeLiveCapacity()"
        >
          <Icon icon="tabler:radar-2" width="14" height="14" :class="{ 'animate-spin': d.probing.value }" />
          <span>{{ d.probing.value ? (isEn ? 'Probing…' : '探测中…') : (isEn ? 'Probe Live Capacity' : '探测实时库存') }}</span>
        </button>

        <div class="ci-foot__right">
          <button type="button" class="btn btn--sm" :disabled="d.submitting.value" @click="d.closeDrawer()">
            {{ t.common.cancel }}
          </button>
          <AccountGuard>
            <button
              type="button"
              class="btn btn--sm btn--primary whitespace-nowrap"
              data-launch-submit
              :disabled="!d.canSubmit.value || d.submitting.value"
              @click="d.submit()"
            >
              <span v-if="d.submitting.value" class="btn-spin" aria-hidden="true" />
              <span>{{ submitLabel }}</span>
            </button>
          </AccountGuard>
        </div>
      </footer>
    </template>
  </ModalDialog>
</template>

<style scoped>
.ci-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--card);
}
.ci-head__left { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; }
.ci-head__title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.ci-head__icon {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: var(--radius-md);
  background: var(--primary-soft); color: var(--primary); flex-shrink: 0;
}
.ci-head__title { margin: 0; font-size: 16px; line-height: 22px; font-weight: 600; }
.ci-head__sub { margin: 0; font-size: 12px; color: var(--muted-foreground); line-height: 18px; }
.ci-locked-badge {
  display: inline-flex; align-items: center; gap: 6px;
  max-width: 100%; padding: 2px 10px;
  border-radius: var(--radius-full);
  border: 1px solid color-mix(in srgb, var(--primary) 30%, var(--border));
  background: var(--primary-soft);
  color: var(--foreground);
  font-size: 12px;
}
.ci-close {
  display: inline-flex; align-items: center; justify-content: center;
  width: 32px; height: 32px; border: 0; border-radius: var(--radius-md);
  background: transparent; color: var(--muted-foreground); cursor: pointer; flex-shrink: 0;
}
.ci-close:hover { background: var(--muted); color: var(--foreground); }

.ci-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px 18px;
}

.ci-alert {
  display: flex; align-items: flex-start; gap: 8px;
  margin: 0; padding: 10px 12px; border-radius: var(--radius-md);
  font-size: 12px; line-height: 18px;
}
.ci-alert--danger {
  border: 1px solid var(--destructive);
  background: var(--danger-soft);
  color: var(--destructive);
}

.ci-scope-card {
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border);
  background: var(--card);
}
.ci-scope-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}

/* 两行零溢出配额条 */
.ci-quota-strip {
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--card);
  overflow: hidden;
}
.ci-quota-line1 {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 10px 14px;
  background: var(--bg-inset);
  border-bottom: 1px solid var(--border-subtle);
}
.ci-quota-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--muted-foreground);
  white-space: nowrap;
}
.ci-quota-tag strong { color: var(--foreground); font-weight: 600; }

.ci-quota-line2 {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  font-size: 12px;
  line-height: 18px;
}
.ci-quota-line2.is-ok { background: var(--primary-soft); color: var(--primary); }
.ci-quota-line2.is-warn { background: var(--warning-soft); color: var(--warning); }
.ci-quota-line2.is-danger { background: var(--danger-soft); color: var(--destructive); }

/* 双选模式单选卡 */
.ci-mode-grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.ci-mode-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-control);
  background: var(--card);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--dur-fast), background var(--dur-fast);
}
.ci-mode-card:hover { border-color: var(--primary); }
.ci-mode-card.is-active {
  border-color: var(--primary);
  background: var(--primary-soft);
}
.ci-radio-dot {
  width: 16px; height: 16px; margin-top: 2px; border-radius: 50%; flex-shrink: 0;
  border: 2px solid var(--border-control);
  background: var(--card);
  position: relative;
}
.ci-radio-dot.is-checked {
  border-color: var(--primary);
}
.ci-radio-dot.is-checked::after {
  content: '';
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  background: var(--primary);
}
.ci-mode-card__body { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.ci-mode-card__title { font-size: 13px; font-weight: 600; color: var(--foreground); }
.ci-mode-card__sub { font-size: 12px; color: var(--muted-foreground); line-height: 17px; }

/* 抢机专属面板 */
.ci-hunt-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: var(--radius-lg);
  border: 1px solid color-mix(in srgb, var(--primary) 30%, var(--border));
  background: color-mix(in srgb, var(--primary-soft) 55%, var(--card));
}
.ci-hunt-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
}
.ci-inline-control {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.ci-num-input { width: 88px; height: 32px; }

.ci-lbl { font-size: 12px; font-weight: 600; color: var(--muted-foreground); }

/* 机型预设卡 */
.ci-preset-grid {
  display: grid;
  gap: 8px;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
}
.ci-preset-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-control);
  background: var(--bg-inset);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--dur-fast), background var(--dur-fast);
}
.ci-preset-card:hover { border-color: var(--primary); }
.ci-preset-card.is-active {
  border-color: var(--primary);
  background: var(--primary-soft);
}
.ci-preset-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ci-free-pill {
  padding: 1px 6px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 600;
  background: var(--card);
  color: var(--primary);
  border: 1px solid color-mix(in srgb, var(--primary) 30%, var(--border));
}

.ci-spec-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
}
.ci-spec-grid input[type='range'] { width: 100%; accent-color: var(--primary); }

.ci-two-col {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
}

.ci-os-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ci-image-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ci-image-search { width: 210px; height: 32px; }
.ci-net-switches {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.ci-probe-result {
  padding: 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-inset);
}
.ci-probe-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.ci-probe-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 500;
}
.ci-probe-chip.is-ok { background: var(--success-soft); color: var(--success); }
.ci-probe-chip.is-out { background: var(--warning-soft); color: var(--warning); }

.ci-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 18px;
  border-top: 1px solid var(--border-subtle);
  background: var(--card);
}
.ci-foot__right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

@media (max-width: 640px) {
  .ci-mode-grid { grid-template-columns: 1fr; }
  .ci-head { padding: 12px 14px; }
  .ci-body { padding: 12px 14px; }
  .ci-foot { padding: 10px 14px; }
  .ci-image-search { width: 100%; }
}
</style>
