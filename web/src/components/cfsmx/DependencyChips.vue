<script setup lang="ts">
export interface DepChipItem {
  key?: string
  label: string
  status?: 'ok' | 'missing' | 'unknown' | 'warning' | 'error'
  ok?: boolean
  tone?: 'ok' | 'warning' | 'danger' | 'neutral'
  title?: string
}

defineProps<{
  items: DepChipItem[]
}>()

function chipState(item: DepChipItem): 'ok' | 'warning' | 'danger' | 'neutral' {
  if (item.status === 'ok' || item.ok === true || item.tone === 'ok') return 'ok'
  if (item.status === 'missing' || item.status === 'error' || item.tone === 'danger') return 'danger'
  if (item.status === 'warning' || item.tone === 'warning') return 'warning'
  if (item.status === 'unknown' || item.tone === 'neutral') return 'neutral'
  return item.ok === false ? 'danger' : 'neutral'
}

function symbolOf(state: 'ok' | 'warning' | 'danger' | 'neutral'): string {
  if (state === 'ok') return '✓'
  if (state === 'danger') return '✗'
  return '○'
}

function clsOf(state: 'ok' | 'warning' | 'danger' | 'neutral'): string {
  if (state === 'ok') {
    return 'border-emerald-500/30 bg-emerald-500/12 text-emerald-800 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-200'
  }
  if (state === 'danger') {
    return 'border-rose-500/30 bg-rose-500/12 text-rose-800 dark:border-rose-400/30 dark:bg-rose-500/15 dark:text-rose-200'
  }
  if (state === 'warning') {
    return 'border-amber-500/35 bg-amber-500/14 text-amber-900 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-200'
  }
  return 'border-border bg-muted text-muted-foreground'
}
</script>

<template>
  <span class="flex min-w-0 flex-wrap gap-1.5 text-xs leading-5 font-medium">
    <span
      v-for="item in items"
      :key="item.key || item.label"
      :title="item.title"
      class="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 break-words"
      :class="clsOf(chipState(item))"
    >
      <span aria-hidden="true">{{ symbolOf(chipState(item)) }}</span>
      <span>{{ item.label }}</span>
    </span>
  </span>
</template>
