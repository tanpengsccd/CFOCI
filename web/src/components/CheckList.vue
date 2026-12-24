<script setup lang="ts">
import { Icon } from '@iconify/vue'
import type { CheckItem } from '@/types'

const props = defineProps<{ items: CheckItem[] }>()
const iconName = {
  ok: 'tabler:check',
  warn: 'tabler:alert-triangle',
  fail: 'tabler:x',
  info: 'tabler:info-circle'
} as const
const color = {
  ok: 'var(--success)', warn: 'var(--warning)', fail: 'var(--destructive)', info: 'var(--text-tertiary)'
}
</script>

<template>
  <ul class="checks">
    <li v-for="(item, n) in props.items" :key="n" :style="{ '--c': color[item.tone] }">
      <span class="checks__icon" aria-hidden="true">
        <Icon :icon="iconName[item.tone]" width="14" height="14" />
      </span>
      <span class="checks__text" :class="{ 'is-strong': item.tone !== 'ok' && item.tone !== 'info' }">{{ item.text }}</span>
    </li>
  </ul>
</template>

<style scoped>
.checks { margin: 0; padding: 12px 16px; list-style: none; display: flex; flex-direction: column; gap: 8px; }
li { display: flex; align-items: flex-start; gap: 9px; font-size: 12px; }
.checks__icon { flex: 0 0 auto; color: var(--c); display: inline-flex; margin-top: 2px; }
.checks__text { color: var(--muted-foreground); }
.checks__text.is-strong { color: var(--c); }
</style>
