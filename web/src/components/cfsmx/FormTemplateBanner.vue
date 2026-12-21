<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed } from 'vue'
import { locale } from '@/i18n'

const props = withDefaults(defineProps<{
  visible: boolean
  summary?: string
  sensitiveCleared?: boolean
}>(), {
  summary: '',
  sensitiveCleared: true
})

const emit = defineEmits<{
  reset: []
}>()

const isEn = computed(() => locale.value === 'en')

const titleText = computed(() => {
  if (isEn.value) {
    return props.sensitiveCleared
      ? 'Prefilled from your last saved template (names deduped & secrets cleared)'
      : 'Prefilled from your last saved template (names deduped & risky switches reset)'
  }
  return props.sensitiveCleared
    ? '已按上次成功参数预填安全模板（名称已去重，敏感字段已清空）'
    : '已按上次成功参数预填安全模板（名称已去重，高危开关已复位）'
})
</script>

<template>
  <div
    v-if="visible"
    data-template-banner
    role="status"
    class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-primary/30 bg-accent/70 px-3.5 py-2.5 text-xs text-accent-foreground"
  >
    <div class="flex min-w-0 flex-1 items-start gap-2">
      <Icon icon="tabler:sparkles" width="15" height="15" class="mt-0.5 shrink-0 text-primary" />
      <div class="min-w-0 flex-1">
        <div class="font-medium leading-5">{{ titleText }}</div>
        <div v-if="summary" class="mt-0.5 text-[11px] leading-4 text-muted-foreground">{{ summary }}</div>
      </div>
    </div>
    <button
      type="button"
      data-template-reset
      class="btn btn--xs shrink-0"
      @click="emit('reset')"
    >
      <Icon icon="tabler:restore" width="13" height="13" />
      <span>{{ isEn ? 'Reset to blank' : '恢复默认空白' }}</span>
    </button>
  </div>
</template>
