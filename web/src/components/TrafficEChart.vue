<script setup lang="ts">
/**
 * ECharts 6 响应式多粒度入站/出站流量折线面积图：
 * - 支持 1m / 5m / 1h / 1d 粒度与 1h / 6h / 24h / 7d / 30d 时间窗切换
 * - 跟随浅/深主题无闪屏动态切换配色与网格线
 * - 窗口缩放自适应，组件卸载彻底 dispose() 防内存泄漏
 */
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { use } from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import type { ComposeOption } from 'echarts/core'
import type { LineSeriesOption } from 'echarts/charts'
import type { GridComponentOption, LegendComponentOption, TooltipComponentOption } from 'echarts/components'
import VChart from 'vue-echarts'
import { errorText, traffic as trafficApi } from '@/api'
import type { TrafficGranularity, TrafficSeriesDTO, TrafficWindow } from '@/api/types'
import { intlLocale, locale } from '@/i18n'
import { useTheme } from '@/composables/useTheme'
import { getChartPalette } from '@/lib/chartPalette'
import { byteScale } from '@/lib/format'
import {
  formatTrafficBps,
  formatTrafficBytes,
  formatTrafficTimestamp,
  recommendedGranularityForWindow
} from '@/lib/wave3'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'

use([CanvasRenderer, LineChart, GridComponent, TooltipComponent, LegendComponent])

type TrafficChartOption = ComposeOption<
  LineSeriesOption | GridComponentOption | TooltipComponentOption | LegendComponentOption
>

const props = withDefaults(defineProps<{
  accountId?: string
  accountIds?: string
  region?: string
  instanceId?: string
  title?: string
  subtitle?: string
  height?: number
  compact?: boolean
  initialWindow?: TrafficWindow
  initialGranularity?: TrafficGranularity
}>(), {
  accountId: '',
  region: '',
  instanceId: '',
  title: '',
  subtitle: '',
  height: 260,
  compact: false,
  initialWindow: '24h',
  initialGranularity: '1h'
})

const { isDark } = useTheme()
const isEn = computed(() => locale.value === 'en')
const themeTick = ref(0)
let themeObs: MutationObserver | null = null

const granularity = ref<TrafficGranularity>(props.initialGranularity)
const windowRange = ref<TrafficWindow>(props.initialWindow)
const data = ref<TrafficSeriesDTO | null>(null)
const loading = ref(false)
const loadError = ref('')
const chartRef = ref<InstanceType<typeof VChart> | null>(null)

const windowOptions = computed(() => [
  { value: '1h', label: '1h' },
  { value: '6h', label: '6h' },
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' }
])

const granularityOptions = computed(() => [
  { value: '1m', label: '1m' },
  { value: '5m', label: '5m' },
  { value: '1h', label: '1h' },
  { value: '1d', label: '1d' }
])

let reqSeq = 0
async function loadSeries() {
  const seq = ++reqSeq
  loading.value = true
  loadError.value = ''
  try {
    const res = await trafficApi.series({
      accountId: props.accountId || undefined,
      accountIds: props.accountIds,
      region: props.region || undefined,
      instanceId: props.instanceId || undefined,
      granularity: granularity.value,
      window: windowRange.value
    })
    if (seq === reqSeq) data.value = res
  } catch (err) {
    if (seq === reqSeq) {
      loadError.value = errorText(err)
    }
  } finally {
    if (seq === reqSeq) loading.value = false
  }
}

function onWindowChange(next: string | number | boolean) {
  const w = String(next) as TrafficWindow
  windowRange.value = w
  granularity.value = recommendedGranularityForWindow(w)
}

function onGranularityChange(next: string | number | boolean) {
  granularity.value = String(next) as TrafficGranularity
}

const points = computed(() => data.value?.points ?? [])
const hasPoints = computed(() => points.value.length > 0)

const scale = computed(() => {
  const maxBytes = points.value.reduce((m, p) => Math.max(m, p.inBytes || 0, p.outBytes || 0), 0)
  return byteScale(maxBytes)
})

const chartOption = computed<TrafficChartOption>(() => {
  void themeTick.value
  const dark = isDark.value
  const palette = getChartPalette(dark)
  const pts = points.value
  const factor = scale.value.factor
  const unit = scale.value.unit
  const loc = intlLocale()

  const {
    textMuted,
    gridLine,
    axisLine,
    tooltipBg,
    tooltipBorder,
    tooltipText,
    outLine: outColor,
    outArea,
    inLine: inColor,
    inArea
  } = palette

  const labels = pts.map(p => formatTrafficTimestamp(p.ts, granularity.value, loc))
  const outVals = pts.map(p => Number(((p.outBytes || 0) / factor).toFixed(3)))
  const inVals = pts.map(p => Number(((p.inBytes || 0) / factor).toFixed(3)))

  const outName = isEn.value ? 'Outbound' : '出站流量'
  const inName = isEn.value ? 'Inbound' : '入站流量'

  return {
    animationDuration: 260,
    animationDurationUpdate: 180,
    backgroundColor: 'transparent',
    color: [outColor, inColor],
    legend: {
      top: 0,
      left: 0,
      icon: 'roundRect',
      itemWidth: 12,
      itemHeight: 4,
      textStyle: {
        color: textMuted,
        fontSize: 12
      }
    },
    grid: {
      top: 34,
      right: 12,
      bottom: 24,
      left: 10,
      containLabel: true
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: tooltipBg,
      borderColor: tooltipBorder,
      borderWidth: 1,
      textStyle: {
        color: tooltipText,
        fontSize: 12
      },
      axisPointer: {
        type: 'line',
        lineStyle: {
          color: textMuted,
          type: 'dashed',
          width: 1
        }
      },
      valueFormatter: (val) => `${Number(val ?? 0).toLocaleString(loc, { maximumFractionDigits: 2 })} ${unit}`
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: labels,
      axisLine: { lineStyle: { color: axisLine } },
      axisTick: { show: false },
      axisLabel: {
        color: textMuted,
        fontSize: 12,
        hideOverlap: true
      }
    },
    yAxis: {
      type: 'value',
      min: 0,
      splitNumber: 4,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: gridLine } },
      axisLabel: {
        color: textMuted,
        fontSize: 12,
        formatter: (v: number) => `${v} ${unit}`
      }
    },
    series: [
      {
        name: outName,
        type: 'line',
        smooth: 0.25,
        showSymbol: pts.length <= 2,
        symbolSize: 5,
        lineStyle: { width: 2, color: outColor },
        areaStyle: {
          color: outArea
        },
        data: outVals
      },
      {
        name: inName,
        type: 'line',
        smooth: 0.25,
        showSymbol: pts.length <= 2,
        symbolSize: 5,
        lineStyle: { width: 2, color: inColor },
        areaStyle: {
          color: inArea
        },
        data: inVals
      }
    ]
  }
})

watch([() => props.accountIds, () => props.accountId, () => props.region, () => props.instanceId, granularity, windowRange], () => {
  data.value = null
  void loadSeries()
})

onMounted(() => {
  void loadSeries()
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    themeObs = new MutationObserver(() => { themeTick.value++ })
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] })
  }
})

onBeforeUnmount(() => {
  reqSeq++
  themeObs?.disconnect()
  try {
    chartRef.value?.dispose()
  } catch {
    // ignore if already disposed
  }
})

defineExpose({ reload: loadSeries })
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div v-if="title || subtitle" class="min-w-0">
        <div v-if="title" class="text-sm font-semibold text-foreground">{{ title }}</div>
        <div v-if="subtitle" class="text-xs text-muted-foreground">{{ subtitle }}</div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <SegmentedControl
          size="sm"
          :model-value="windowRange"
          :options="windowOptions"
          :aria-label="isEn ? 'Traffic time window' : '流量时间窗'"
          @update:model-value="onWindowChange"
        />
        <SegmentedControl
          size="sm"
          :model-value="granularity"
          :options="granularityOptions"
          :aria-label="isEn ? 'Traffic granularity' : '流量统计粒度'"
          @update:model-value="onGranularityChange"
        />
        <button
          type="button"
          class="btn btn--sm"
          :disabled="loading"
          :aria-label="isEn ? 'Refresh traffic series' : '刷新流量曲线'"
          @click="loadSeries"
        >
          <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loading }" />
        </button>
      </div>
    </div>

    <div
      class="grid gap-2.5"
      :class="compact ? 'grid-cols-2' : 'grid-cols-2 lg:grid-cols-4'"
    >
      <div class="rounded-lg border border-border bg-muted/40 px-3 py-2">
        <div class="text-xs text-muted-foreground">{{ isEn ? 'Outbound Total' : '窗口出站合计' }}</div>
        <div class="mono mt-0.5 text-sm font-semibold text-foreground tabular-nums">
          {{ data ? formatTrafficBytes(data.totalOutBytes) : '—' }}
        </div>
      </div>
      <div class="rounded-lg border border-border bg-muted/40 px-3 py-2">
        <div class="text-xs text-muted-foreground">{{ isEn ? 'Inbound Total' : '窗口入站合计' }}</div>
        <div class="mono mt-0.5 text-sm font-semibold text-foreground tabular-nums">
          {{ data ? formatTrafficBytes(data.totalInBytes) : '—' }}
        </div>
      </div>
      <div class="rounded-lg border border-border bg-muted/40 px-3 py-2">
        <div class="text-xs text-muted-foreground">{{ isEn ? 'Peak Outbound' : '峰值出站速率' }}</div>
        <div class="mono mt-0.5 text-sm font-semibold text-primary tabular-nums">
          {{ data ? formatTrafficBps(data.peakOutBps) : '—' }}
        </div>
      </div>
      <div class="rounded-lg border border-border bg-muted/40 px-3 py-2">
        <div class="text-xs text-muted-foreground">{{ isEn ? 'Peak Inbound' : '峰值入站速率' }}</div>
        <div class="mono mt-0.5 text-sm font-semibold text-info tabular-nums">
          {{ data ? formatTrafficBps(data.peakInBps) : '—' }}
        </div>
      </div>
    </div>

    <div
      v-if="loadError"
      role="alert"
      class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      {{ loadError }}
    </div>

    <div
      class="relative w-full overflow-hidden rounded-xl border border-border bg-card p-3"
      :style="{ height: `${height}px` }"
    >
      <div
        v-if="loading && !hasPoints"
        class="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
      >
        <Icon icon="tabler:loader-2" width="16" height="16" class="animate-spin" />
        <span>{{ isEn ? 'Loading traffic series…' : '正在加载多粒度流量曲线…' }}</span>
      </div>

      <div
        v-else-if="!hasPoints"
        class="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground"
      >
        <Icon icon="tabler:chart-area-line" width="22" height="22" class="opacity-60" />
        <span>
          {{ props.instanceId
            ? (isEn ? 'No traffic samples for this instance in the selected window.' : '该实例在当前时间窗内暂无流量采样点。')
            : (isEn ? 'No aggregated traffic samples in this window yet.' : '当前范围时间窗内暂无流量采样点，待同步实例监控指标后自动展示。') }}
        </span>
      </div>

      <VChart
        v-else
        ref="chartRef"
        class="h-full w-full"
        :option="chartOption"
        :autoresize="{ throttle: 100 }"
      />
    </div>
  </div>
</template>
