<script setup lang="ts">
import { Icon } from '@iconify/vue'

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

function iconOf(state: 'ok' | 'warning' | 'danger' | 'neutral'): string {
  if (state === 'ok') return 'tabler:check'
  if (state === 'danger') return 'tabler:x'
  if (state === 'warning') return 'tabler:alert-triangle'
  return 'tabler:circle'
}

function clsOf(state: 'ok' | 'warning' | 'danger' | 'neutral'): string {
  if (state === 'ok') {
    return 'border-primary/30 bg-success/12 text-success dark:border-emerald-400/30 dark:bg-success/15 dark:text-emerald-200'
  }
  if (state === 'danger') {
    return 'border-destructive/30 bg-destructive/12 text-rose-800 dark:border-rose-400/30 dark:bg-destructive/15 dark:text-rose-200'
  }
  if (state === 'warning') {
    return 'border-warning/35 bg-warning/14 text-amber-900 dark:border-amber-400/30 dark:bg-warning/15 dark:text-amber-200'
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
      <Icon :icon="iconOf(chipState(item))" width="13" height="13" class="shrink-0" aria-hidden="true" />
      <span>{{ item.label }}</span>
    </span>
  </span>
</template>
