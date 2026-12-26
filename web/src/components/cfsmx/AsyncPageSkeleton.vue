<script setup lang="ts">
import { computed } from 'vue'
import { locale } from '@/i18n'
import SkeletonRows from '@/components/SkeletonRows.vue'

const props = withDefaults(defineProps<{
  title?: string
  compact?: boolean
}>(), {
  title: '',
  compact: false
})

const isEn = computed(() => locale.value === 'en')
</script>

<template>
  <div
    :class="props.compact ? 'space-y-3 py-1' : 'page space-y-4'"
    data-page-skeleton
    role="status"
    aria-busy="true"
  >
    <header v-if="!props.compact" class="page-head">
      <div class="min-w-0 space-y-2">
        <h1 v-if="props.title" class="page-title m-0">{{ props.title }}</h1>
        <span v-else class="skeleton block h-7 w-44" />
        <p class="skeleton-hint !mb-0">
          <span class="dot-pulse" aria-hidden="true" />
          <span>{{ isEn ? 'Loading view…' : '正在加载页面视图…' }}</span>
        </p>
      </div>
      <div class="flex items-center gap-2">
        <span class="skeleton block h-9 w-24 rounded-lg" />
        <span class="skeleton block h-9 w-28 rounded-lg" />
      </div>
    </header>

    <div v-if="!props.compact" class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <div v-for="n in 4" :key="n" class="card space-y-2.5 p-4">
        <span class="skeleton block h-3 w-20" />
        <span class="skeleton block h-6 w-28" />
        <span class="skeleton block h-3 w-24" />
      </div>
    </div>

    <section class="card overflow-hidden">
      <div class="flex items-center justify-between border-b border-border px-4 py-3">
        <span class="skeleton block h-4 w-36" />
        <span class="skeleton block h-3 w-20" />
      </div>
      <SkeletonRows :rows="props.compact ? 3 : 5" :height="props.compact ? 44 : 52" />
    </section>
  </div>
</template>
