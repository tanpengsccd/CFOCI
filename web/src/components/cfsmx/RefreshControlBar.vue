<script setup lang="ts">
/**
 * 前台可见自动刷新控制条（OCI 友好防限流重构）：
 * - 默认策略改为「手动（0）」，彻底移除 30s / 60s 高频档，提供 手动 / 5分 / 15分 / 30分 行内 Radio
 * - 老浏览器 localStorage 中残留的 15 / 30 / 60 / 180 自动温和迁移回 0（手动）
 * - 接入后端 cooldownRemainingSec 实时冷却倒计时（冷却期禁用按钮并提示防 OCI 限流）
 * - 状态胶囊清晰区分：缓存 / 部分缓存（配额超时已沿用缓存） / 限流冷却缓存 / 实时
 * - 监听 document visibilitychange，切后台自动暂停倒计时，回前台恢复
 */
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { locale } from '@/i18n'
import type { WorkspaceSyncStateDTO } from '@/api'
import {
  normalizeRefreshInterval,
  type RefreshIntervalPreset
} from '@/lib/workspaceTable'
import { safeStorageGetNullable, safeStorageSet } from '@/lib/safeStorage'
import SegmentedControl from './SegmentedControl.vue'

const props = withDefaults(defineProps<{
  storageKey: string
  defaultIntervalSec?: RefreshIntervalPreset
  updatedAt?: string | null
  cached?: boolean
  loading?: boolean
  cooldownSec?: number
  cooldownUntil?: number | null
  partialCooldownCount?: number
  syncState?: WorkspaceSyncStateDTO
  rateLimited?: boolean
  warningText?: string
}>(), {
  defaultIntervalSec: 0,
  updatedAt: null,
  cached: false,
  loading: false,
  cooldownSec: 0,
  cooldownUntil: null,
  partialCooldownCount: 0,
  syncState: undefined,
  rateLimited: false,
  warningText: ''
})

const emit = defineEmits<{ refresh: [force: boolean] }>()
const isEn = computed(() => locale.value === 'en')

function readStored(): RefreshIntervalPreset {
  const raw = safeStorageGetNullable(props.storageKey)
  if (raw !== null) {
    const normalized = normalizeRefreshInterval(raw, props.defaultIntervalSec)
    if (String(normalized) !== raw.trim()) {
      safeStorageSet(props.storageKey, String(normalized))
    }
    return normalized
  }
  return props.defaultIntervalSec
}

const intervalSec = ref<RefreshIntervalPreset>(readStored())
const remaining = ref<number>(intervalSec.value)
const isVisible = ref<boolean>(typeof document === 'undefined' || document.visibilityState === 'visible')

const cooldownDeadlineMs = ref<number>(0)
function syncCooldownDeadline() {
  const now = Date.now()
  if (props.cooldownUntil && props.cooldownUntil > now) {
    cooldownDeadlineMs.value = props.cooldownUntil
  } else if (props.cooldownSec && props.cooldownSec > 0) {
    cooldownDeadlineMs.value = now + props.cooldownSec * 1000
  } else {
    cooldownDeadlineMs.value = 0
  }
}
function computeCooldownLeft(): number {
  const diff = cooldownDeadlineMs.value - Date.now()
  return diff > 0 ? Math.max(1, Math.ceil(diff / 1000)) : 0
}

syncCooldownDeadline()
const cooldownLeft = ref<number>(computeCooldownLeft())

watch(
  () => [props.cooldownSec, props.cooldownUntil],
  () => {
    syncCooldownDeadline()
    cooldownLeft.value = computeCooldownLeft()
  }
)

let tickTimer = 0

const presetOptions = computed(() => [
  { value: 0, label: isEn.value ? 'Manual' : '手动' },
  { value: 300, label: isEn.value ? '5m' : '5分' },
  { value: 900, label: isEn.value ? '15m' : '15分' },
  { value: 1800, label: isEn.value ? '30m' : '30分' }
])

const activePreset = computed(() => normalizeRefreshInterval(intervalSec.value, 0))

function setIntervalSec(val: string | number | boolean) {
  intervalSec.value = normalizeRefreshInterval(Number(val), 0)
}

watch(intervalSec, (sec) => {
  safeStorageSet(props.storageKey, String(sec))
  remaining.value = sec
})

function handleVisibility() {
  isVisible.value = document.visibilityState === 'visible'
  if (isVisible.value) {
    cooldownLeft.value = computeCooldownLeft()
  }
}

function triggerManual() {
  if (props.loading || cooldownLeft.value > 0) return
  remaining.value = intervalSec.value
  emit('refresh', true)
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility)
  }
  tickTimer = window.setInterval(() => {
    cooldownLeft.value = computeCooldownLeft()
    if (intervalSec.value <= 0 || !isVisible.value || props.loading) return
    if (remaining.value <= 1) {
      remaining.value = intervalSec.value
      if (cooldownLeft.value <= 0) {
        emit('refresh', true)
      }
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

function formatAutoCountdown(sec: number): string {
  if (sec >= 60) {
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return isEn.value
      ? (s > 0 ? `${m}m ${s}s` : `${m}m`)
      : (s > 0 ? `${m}分${s}秒` : `${m}分`)
  }
  return `${sec}s`
}

const countdownLabel = computed(() => {
  if (intervalSec.value <= 0) return isEn.value ? 'Manual refresh' : '手动更新'
  if (!isVisible.value) return isEn.value ? 'Paused in background' : '后台已暂停'
  return isEn.value
    ? `Auto in ${formatAutoCountdown(remaining.value)}`
    : `前台 ${formatAutoCountdown(remaining.value)}后更新`
})

const statusPill = computed<{ tone: 'fresh' | 'cached' | 'partial'; label: string }>(() => {
  const st = props.syncState ?? (props.cached ? 'cached' : 'fresh')
  if (props.rateLimited) {
    return {
      tone: 'partial',
      label: isEn.value ? 'Rate-limit Cache' : '限流冷却缓存'
    }
  }
  if (st === 'partial') {
    const quotaHint = props.warningText?.includes('配额')
    return {
      tone: 'partial',
      label: isEn.value
        ? (quotaHint ? 'Partial Cache (using last quota)' : 'Partial Cache (using snapshot)')
        : (quotaHint ? '部分缓存（配额超时已沿用缓存）' : '部分缓存（已沿用上次缓存）')
    }
  }
  if (st === 'cached' || st === 'cooldown' || props.cached) {
    return {
      tone: 'cached',
      label: isEn.value ? 'Cached' : '缓存'
    }
  }
  return {
    tone: 'fresh',
    label: isEn.value ? 'Live' : '实时'
  }
})

const refreshButtonTitle = computed(() => {
  if (cooldownLeft.value > 0) {
    if (props.rateLimited) {
      return isEn.value
        ? `All enabled accounts are under OCI rate-limit cooldown (${cooldownLeft.value}s left).`
        : `全部启用账号均处于 OCI 限流冷却中（剩余 ${cooldownLeft.value} 秒后可再次主动刷新）`
    }
    return isEn.value
      ? `All enabled accounts are in 45s manual refresh cooldown (${cooldownLeft.value}s left).`
      : `全部启用账号均在冷却中（剩余 ${cooldownLeft.value} 秒）；为防 OCI 限流，两次主动刷新需间隔 45 秒`
  }
  if (props.partialCooldownCount > 0) {
    return isEn.value
      ? `${props.partialCooldownCount} account(s) cooling down — click to refresh the remaining ready accounts`
      : `当前有 ${props.partialCooldownCount} 个账号冷却中，点击将主动刷新其余就绪账号`
  }
  return isEn.value ? 'Sync latest status from OCI' : '主动从 OCI 同步最新状态'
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
        data-refresh-status-pill
        :data-sync-tone="statusPill.tone"
        class="refresh-pill rounded-full border px-2 py-0.5 text-xs font-medium"
        :class="`refresh-pill--${statusPill.tone}`"
        :title="warningText || undefined"
      >
        {{ statusPill.label }}
      </span>
      <span class="mono text-xs text-muted-foreground tabular-nums">
        {{ countdownLabel }}
      </span>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <SegmentedControl
        size="sm"
        data-refresh-interval-radio
        :model-value="activePreset"
        :options="presetOptions"
        :aria-label="isEn ? 'Auto-refresh interval' : '自动刷新间隔'"
        @update:model-value="setIntervalSec"
      />
      <button
        type="button"
        data-refresh-btn
        :data-refresh-cooldown="cooldownLeft"
        class="btn btn--sm whitespace-nowrap"
        :disabled="loading || cooldownLeft > 0"
        :title="refreshButtonTitle"
        @click="triggerManual"
      >
        <Icon
          :icon="cooldownLeft > 0 ? 'tabler:clock-pause' : 'tabler:refresh'"
          width="14"
          height="14"
          :class="loading ? 'animate-spin text-primary' : (cooldownLeft > 0 ? 'text-muted-foreground' : 'text-primary')"
        />
        <span class="tabular-nums">
          {{ cooldownLeft > 0
            ? (isEn ? `Cooldown ${cooldownLeft}s` : `冷却 ${cooldownLeft}s`)
            : (isEn ? 'Refresh' : '立即刷新') }}
        </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.refresh-pill--cached {
  border-color: var(--border);
  background: var(--muted);
  color: var(--muted-foreground);
}
.refresh-pill--fresh {
  border-color: color-mix(in srgb, var(--primary) 35%, transparent);
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.refresh-pill--partial {
  border-color: color-mix(in srgb, var(--warning) 40%, transparent);
  background: var(--warning-soft);
  color: var(--warning);
}
</style>
