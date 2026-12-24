<script setup lang="ts">
/**
 * 前台可见自动刷新控制条（对标 115 RefreshControlBar + CFOCI v3 Radio 规范）：
 * - 监听 document visibilitychange，切后台自动暂停倒计时，回前台恢复
 * - 自动刷新档位使用行内 Radio（SegmentedControl），零 <select> 下拉框
 * - 展示更新时间、缓存/实时状态标记与立即刷新按钮
 */
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { locale } from '@/i18n'
import SegmentedControl from './SegmentedControl.vue'

const props = withDefaults(defineProps<{
  storageKey: string
  defaultIntervalSec?: number
  updatedAt?: string | null
  cached?: boolean
  loading?: boolean
}>(), {
  defaultIntervalSec: 60,
  updatedAt: null,
  cached: false,
  loading: false
})

const emit = defineEmits<{ refresh: [force: boolean] }>()
const isEn = computed(() => locale.value === 'en')

const PRESETS = [0, 30, 60, 180, 300] as const

function readStored(): number {
  try {
    const raw = localStorage.getItem(props.storageKey)
    if (raw !== null) {
      const n = Number(raw)
      if (Number.isFinite(n) && (n === 0 || n >= 15)) return Math.trunc(n)
    }
  } catch {
    // ignore
  }
  return props.defaultIntervalSec
}

const intervalSec = ref<number>(readStored())
const remaining = ref<number>(intervalSec.value)
const isVisible = ref<boolean>(typeof document === 'undefined' || document.visibilityState === 'visible')
let tickTimer = 0

const presetOptions = computed(() => [
  { value: 0, label: isEn.value ? 'Off' : '手动' },
  { value: 30, label: '30s' },
  { value: 60, label: '60s' },
  { value: 180, label: isEn.value ? '3m' : '3分' },
  { value: 300, label: isEn.value ? '5m' : '5分' }
])

const activePreset = computed(() =>
  PRESETS.includes(intervalSec.value as (typeof PRESETS)[number]) ? intervalSec.value : 60
)

function setIntervalSec(val: string | number | boolean) {
  const n = Number(val)
  if (!Number.isFinite(n)) return
  intervalSec.value = n
}

watch(intervalSec, (sec) => {
  try {
    localStorage.setItem(props.storageKey, String(sec))
  } catch {
    // ignore
  }
  remaining.value = sec
})

function handleVisibility() {
  isVisible.value = document.visibilityState === 'visible'
}

function triggerManual() {
  remaining.value = intervalSec.value
  emit('refresh', true)
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility)
  }
  tickTimer = window.setInterval(() => {
    if (intervalSec.value <= 0 || !isVisible.value || props.loading) return
    if (remaining.value <= 1) {
      remaining.value = intervalSec.value
      emit('refresh', false)
    } else {
      remaining.value -= 1
    }
  }, 1000)
})

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibility)
  }
  window.clearInterval(tickTimer)
})

const shortTime = computed(() => {
  if (!props.updatedAt) return '—'
  const d = new Date(props.updatedAt)
  if (Number.isNaN(d.getTime())) return props.updatedAt.slice(11, 19) || props.updatedAt
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
})

const countdownLabel = computed(() => {
  if (intervalSec.value <= 0) return isEn.value ? 'Manual refresh' : '手动更新'
  if (!isVisible.value) return isEn.value ? 'Paused in background' : '后台已暂停'
  return isEn.value ? `Auto in ${remaining.value}s` : `前台 ${remaining.value}s 后更新`
})
</script>

<template>
  <div
    data-refresh-control-bar
    class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2 text-xs"
  >
    <div class="flex flex-wrap items-center gap-2 text-muted-foreground">
      <span class="inline-flex items-center gap-1.5 font-medium text-foreground">
        <Icon icon="tabler:clock" width="14" height="14" class="text-primary" />
        <span>{{ isEn ? 'Updated' : '更新于' }}</span>
        <code class="mono tabular-nums">{{ shortTime }}</code>
      </span>
      <span
        v-if="updatedAt"
        class="rounded-full border px-2 py-0.5 text-xs font-medium"
        :class="cached
          ? 'border-border bg-muted text-muted-foreground'
          : 'border-primary/30 bg-accent text-accent-foreground'"
      >
        {{ cached ? (isEn ? 'Cached' : '缓存') : (isEn ? 'Live' : '实时') }}
      </span>
      <span class="mono text-xs text-muted-foreground tabular-nums">
        {{ countdownLabel }}
      </span>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <SegmentedControl
        size="sm"
        :model-value="activePreset"
        :options="presetOptions"
        :aria-label="isEn ? 'Auto-refresh interval' : '自动刷新间隔'"
        @update:model-value="setIntervalSec"
      />
      <button
        type="button"
        class="btn btn--sm whitespace-nowrap"
        :disabled="loading"
        @click="triggerManual"
      >
        <Icon icon="tabler:refresh" width="14" height="14" :class="loading ? 'animate-spin text-primary' : 'text-primary'" />
        <span>{{ isEn ? 'Refresh' : '立即刷新' }}</span>
      </button>
    </div>
  </div>
</template>
