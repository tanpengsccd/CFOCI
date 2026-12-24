<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { errorText, traffic as trafficApi } from '@/api'
import type { TrafficSummaryDTO, TrafficSummaryItemDTO, TrafficSummaryWindow } from '@/api/types'
import { locale } from '@/i18n'
import { getScopedAccounts } from '@/lib/accountScope'
import { useStore } from '@/store'
import { usageTone } from '@/lib/format'
import {
  computeFreeQuotaPercent,
  formatTrafficBytes,
  OCI_FREE_EGRESS_BYTES
} from '@/lib/wave3'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import EmptyState from '@/components/EmptyState.vue'

const TrafficEChart = defineAsyncComponent(() => import('@/components/TrafficEChart.vue'))

const { state } = useStore()
const isEn = computed(() => locale.value === 'en')

const scopedAccounts = computed(() => getScopedAccounts(state.accounts, state))
const scopedIds = computed(() => scopedAccounts.value.map(a => a.id).join(','))
const multiple = computed(() => scopedAccounts.value.length > 1 && scopedAccounts.value.length < state.accounts.length)
const defaultId = () => scopedAccounts.value.length === 1 ? scopedAccounts.value[0]!.id : ''
const selectedAccountId = ref(defaultId())
const accountIds = computed(() => !selectedAccountId.value && multiple.value ? scopedIds.value : undefined)
watch(scopedIds, () => { selectedAccountId.value = defaultId() })
const summaryWindow = ref<TrafficSummaryWindow>('30d')
const focusedInstance = ref<TrafficSummaryItemDTO | null>(null)

const summary = ref<TrafficSummaryDTO | null>(null)
const summaryLoading = ref(false)
const summaryError = ref('')

const accountGroups = computed(() => [{
  label: isEn.value ? 'Account Scope' : '账号范围',
  options: [
    ...(scopedAccounts.value.length === 1 ? [] : [{
      value: '',
      label: multiple.value
        ? (isEn.value ? `Filtered accounts (${scopedAccounts.value.length})` : `顶栏筛选（${scopedAccounts.value.length} 个账号）`)
        : (isEn.value ? 'All Accounts (Cross-Account)' : '全部账号（跨账号汇总）')
    }]),
    ...scopedAccounts.value.map(a => ({ value: a.id, label: `${a.code} · ${a.alias}` }))
  ]
}])

const summaryWindowOptions = computed(() => [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' }
])

let summarySeq = 0
async function loadSummary() {
  const seq = ++summarySeq
  summaryLoading.value = true
  summaryError.value = ''
  try {
    const res = await trafficApi.summary({
      accountId: selectedAccountId.value || undefined,
      accountIds: accountIds.value,
      window: summaryWindow.value
    })
    if (seq === summarySeq) summary.value = res
  } catch (err) {
    if (seq === summarySeq) summaryError.value = errorText(err)
  } finally {
    if (seq === summarySeq) summaryLoading.value = false
  }
}

const freeQuotaBytes = computed(() => summary.value?.freeQuotaBytes || OCI_FREE_EGRESS_BYTES)
const totalOutBytes = computed(() => summary.value?.totalOutBytes ?? 0)
const totalInBytes = computed(() => summary.value?.totalInBytes ?? 0)
const quotaPct = computed(() => computeFreeQuotaPercent(totalOutBytes.value, freeQuotaBytes.value))
const quotaColor = computed(() => usageTone(totalOutBytes.value, freeQuotaBytes.value))

const topItems = computed(() =>
  [...(summary.value?.items ?? [])]
    .sort((a, b) => (b.outBytes + b.inBytes) - (a.outBytes + a.inBytes))
    .slice(0, 12)
)

function selectInstanceForChart(item: TrafficSummaryItemDTO) {
  if (focusedInstance.value?.instanceId === item.instanceId) {
    focusedInstance.value = null
  } else {
    focusedInstance.value = item
  }
}

watch([selectedAccountId, accountIds], () => {
  summary.value = null
  focusedInstance.value = null
  void loadSummary()
})

watch(summaryWindow, () => {
  void loadSummary()
})

onMounted(() => {
  void loadSummary()
})
</script>

<template>
  <SectionCard
    :title="isEn ? 'Cross-Account Traffic & 10TB Free Quota' : '跨账号实时流量监控与 10TB 免费额度'"
    :note="isEn ? 'Multi-granularity (1m / 5m / 1h / 1d)' : '多粒度分析（1m / 5m / 1h / 1d）'"
  >
    <template #action>
      <div class="flex max-w-full flex-wrap items-center gap-2 md:shrink-0 md:flex-nowrap">
        <SelectMenu
          :model-value="selectedAccountId"
          :groups="accountGroups"
          :min-width="172"
          :aria-label="isEn ? 'Filter traffic by account' : '按账号筛选流量'"
          @update:model-value="v => selectedAccountId = String(v)"
        />
        <SegmentedControl
          size="sm"
          :model-value="summaryWindow"
          :options="summaryWindowOptions"
          :aria-label="isEn ? 'Summary window' : '汇总时间窗'"
          @update:model-value="v => summaryWindow = String(v) as TrafficSummaryWindow"
        />
        <button
          type="button"
          class="btn btn--sm shrink-0"
          :disabled="summaryLoading"
          :aria-label="isEn ? 'Refresh traffic summary' : '刷新流量汇总'"
          @click="loadSummary"
        >
          <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': summaryLoading }" />
        </button>
      </div>
    </template>

    <div class="space-y-4 p-4 sm:p-5">
      <div
        v-if="summaryError"
        role="alert"
        class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
      >
        {{ summaryError }}
      </div>

      <!-- 10TB Always Free 出站进度条 -->
      <div class="rounded-xl border border-border bg-muted/35 p-3.5 space-y-2.5">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <div class="flex items-center gap-2 text-xs font-semibold text-foreground">
            <Icon icon="tabler:gauge" width="16" height="16" class="text-primary" />
            <span>
              {{ isEn
                ? `Always Free Outbound Quota (${summaryWindow})`
                : `Always Free 10TB 免费出站额度进度（${summaryWindow} 汇总）` }}
            </span>
          </div>
          <div class="mono text-xs font-semibold tabular-nums" :style="{ color: quotaColor }">
            {{ formatTrafficBytes(totalOutBytes) }} / {{ formatTrafficBytes(freeQuotaBytes) }} · {{ quotaPct }}%
          </div>
        </div>

        <div class="h-2 w-full overflow-hidden rounded-full bg-muted">
          <div
            class="h-full rounded-full transition-[width,background-color] duration-200 ease-[var(--ease-out)]"
            :style="{ width: `${Math.max(quotaPct > 0 ? 1.5 : 0, quotaPct)}%`, background: quotaColor }"
          />
        </div>

        <div class="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
          <span>
            {{ isEn ? 'Total Outbound:' : '总出站：' }}
            <strong class="mono text-foreground tabular-nums">{{ formatTrafficBytes(totalOutBytes) }}</strong>
          </span>
          <span>
            {{ isEn ? 'Total Inbound:' : '总入站：' }}
            <strong class="mono text-foreground tabular-nums">{{ formatTrafficBytes(totalInBytes) }}</strong>
          </span>
          <span>
            {{ isEn ? 'Active Instances:' : '计入实例：' }}
            <strong class="mono text-foreground tabular-nums">{{ summary?.items?.length ?? 0 }}</strong>
          </span>
        </div>
      </div>

      <!-- ECharts 6 多粒度趋势曲线 -->
      <div class="space-y-2">
        <div v-if="focusedInstance" class="flex flex-wrap items-center gap-2 text-xs">
          <span class="rounded-md bg-accent px-2 py-0.5 font-medium text-accent-foreground">
            {{ isEn ? 'Focused Instance:' : '当前聚焦实例：' }}
            {{ focusedInstance.instanceName }} ({{ focusedInstance.region }})
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-primary hover:underline"
            @click="focusedInstance = null"
          >
            {{ isEn ? 'Reset to full scope' : '恢复全量汇总视图' }}
          </button>
        </div>

        <TrafficEChart
          :account-ids="focusedInstance ? undefined : accountIds"
          :account-id="focusedInstance ? focusedInstance.accountId : selectedAccountId"
          :region="focusedInstance ? focusedInstance.region : ''"
          :instance-id="focusedInstance ? focusedInstance.instanceId : ''"
          :title="isEn ? 'Inbound / Outbound Traffic Trend' : '入站 / 出站实时流量曲线'"
          :subtitle="focusedInstance
            ? `${focusedInstance.accountName} · ${focusedInstance.region} · ${focusedInstance.instanceName}`
            : (isEn ? 'Click any instance row below to inspect its dedicated curve' : '点击下方 TOP 列表任意实例行可下钻查看单机曲线')"
          :height="270"
        />
      </div>

      <!-- 实例流量 TOP 排行（桌面右对齐表 + 移动摘要卡） -->
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <h3 class="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {{ isEn ? `Top Instance Traffic (${summaryWindow})` : `实例流量 TOP 排行（${summaryWindow}）` }}
          </h3>
          <span class="mono text-xs text-muted-foreground tabular-nums">
            TOP {{ topItems.length }}
          </span>
        </div>

        <EmptyState
          v-if="!summaryLoading && topItems.length === 0"
          :title="isEn ? 'No instance traffic records' : '暂无实例流量统计记录'"
          :sub="isEn ? 'Traffic telemetry will appear once OCI monitoring metrics are sampled.' : '同步并采集 OCI 监控指标后将在此展示实例出站/入站排行。'"
        />

        <template v-else-if="topItems.length > 0">
          <!-- 桌面表格 -->
          <div class="hidden overflow-x-auto rounded-xl border border-border md:block">
            <table class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="border-b border-border bg-muted/50 text-muted-foreground">
                  <th class="px-3.5 py-2.5 font-medium">{{ isEn ? 'Instance' : '实例' }}</th>
                  <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Account / Region' : '账号 / 区域' }}</th>
                  <th class="px-3 py-2.5 text-right font-medium">{{ isEn ? 'Outbound' : '出站流量' }}</th>
                  <th class="px-3 py-2.5 text-right font-medium">{{ isEn ? 'Inbound' : '入站流量' }}</th>
                  <th class="px-3.5 py-2.5 text-right font-medium">{{ isEn ? 'Total' : '总计' }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="item in topItems"
                  :key="item.instanceId"
                  class="cursor-pointer border-b border-border/60 transition-colors last:border-b-0 hover:bg-muted/50"
                  :class="{ 'bg-accent/50': focusedInstance?.instanceId === item.instanceId }"
                  @click="selectInstanceForChart(item)"
                >
                  <td class="px-3.5 py-2.5 font-medium text-foreground">
                    {{ item.instanceName || item.instanceId }}
                  </td>
                  <td class="mono px-3 py-2.5 text-muted-foreground">
                    {{ item.accountName }} · {{ item.region }}
                  </td>
                  <td class="mono px-3 py-2.5 text-right tabular-nums text-emerald-700 dark:text-emerald-300">
                    {{ formatTrafficBytes(item.outBytes) }}
                  </td>
                  <td class="mono px-3 py-2.5 text-right tabular-nums text-blue-700 dark:text-blue-300">
                    {{ formatTrafficBytes(item.inBytes) }}
                  </td>
                  <td class="mono px-3.5 py-2.5 text-right font-semibold tabular-nums text-foreground">
                    {{ formatTrafficBytes(item.outBytes + item.inBytes) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 移动摘要卡 -->
          <div class="space-y-2 md:hidden">
            <button
              v-for="item in topItems"
              :key="item.instanceId"
              type="button"
              class="w-full cursor-pointer rounded-xl border p-3 text-left transition-colors"
              :class="focusedInstance?.instanceId === item.instanceId
                ? 'border-primary/50 bg-accent/50'
                : 'border-border bg-background'"
              @click="selectInstanceForChart(item)"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="truncate text-xs font-semibold text-foreground">{{ item.instanceName || item.instanceId }}</span>
                <span class="mono shrink-0 text-xs font-semibold tabular-nums text-foreground">
                  {{ formatTrafficBytes(item.outBytes + item.inBytes) }}
                </span>
              </div>
              <div class="mono mt-1 text-xs text-muted-foreground">
                {{ item.accountName }} · {{ item.region }}
              </div>
              <div class="mt-2 flex flex-wrap gap-3 text-xs">
                <span class="mono text-emerald-700 tabular-nums dark:text-emerald-300">
                  ↑ {{ formatTrafficBytes(item.outBytes) }}
                </span>
                <span class="mono text-blue-700 tabular-nums dark:text-blue-300">
                  ↓ {{ formatTrafficBytes(item.inBytes) }}
                </span>
              </div>
            </button>
          </div>
        </template>
      </div>
    </div>
  </SectionCard>
</template>
