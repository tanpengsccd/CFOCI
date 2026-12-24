<script setup lang="ts">
/**
 * 视窗顶部 / 底部独立毛玻璃圆角翻页停靠条（对标 115 PaginationBar + CF-Suite Emerald Gen-2）：
 * - 顶部：sticky top-[8px]，与表体留 8px 呼吸缝
 * - 底部：sticky bottom-[12px]，与表体分离悬浮、配合 BottomStack 不遮挡
 * - 每页条数强制使用行内 Radio（SegmentedControl 10 / 20 / 50），零 <select> 下拉框
 */
import { Icon } from '@iconify/vue'
import { computed } from 'vue'
import { locale } from '@/i18n'
import SegmentedControl from './SegmentedControl.vue'
import { WORKSPACE_PAGE_SIZES } from '@/lib/workspaceTable'

const props = withDefaults(defineProps<{
  position: 'top' | 'bottom'
  page: number
  totalPages: number
  totalCount: number
  pageSize: number
  startIndex?: number
  endIndex?: number
  loading?: boolean
  hint?: string
  sticky?: boolean
}>(), {
  startIndex: 0,
  endIndex: 0,
  loading: false,
  hint: '',
  sticky: true
})

const emit = defineEmits<{
  'update:page': [page: number]
  'update:pageSize': [size: number]
}>()

const isEn = computed(() => locale.value === 'en')
const safeTotal = computed(() => Math.max(1, props.totalPages || 1))
const safePage = computed(() => Math.max(1, Math.min(props.page || 1, safeTotal.value)))

const pageSizeOptions = computed(() =>
  WORKSPACE_PAGE_SIZES.map(n => ({
    value: n,
    label: isEn.value ? `${n}/pg` : `${n} 条`
  }))
)

const visiblePageNumbers = computed(() => {
  const total = safeTotal.value
  const current = safePage.value
  if (total <= 5) return Array.from({ length: total }, (_, i) => i + 1)
  const set = new Set<number>([1, total, current, Math.max(1, current - 1), Math.min(total, current + 1)])
  return [...set].sort((a, b) => a - b)
})

function go(next: number) {
  const clamped = Math.max(1, Math.min(next, safeTotal.value))
  if (clamped !== safePage.value) emit('update:page', clamped)
}
</script>

<template>
  <div
    :data-pagination-dock="position"
    class="cf-dock cf-pager flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2 text-xs"
    :class="sticky ? (position === 'top' ? 'cf-pager--top' : 'cf-pager--bottom') : ''"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground tabular-nums">
      <span class="font-medium text-foreground">
        <template v-if="position === 'bottom' && totalCount > 0">
          {{ isEn
            ? `${totalCount} instances · Showing ${startIndex}–${endIndex}`
            : `共 ${totalCount} 台实例 · 显示第 ${startIndex} 至 ${endIndex} 项` }}
        </template>
        <template v-else>
          {{ isEn
            ? `${totalCount} instances · Page ${safePage} / ${safeTotal}`
            : `共 ${totalCount} 台实例 · 第 ${safePage} / ${safeTotal} 页` }}
        </template>
      </span>
      <span v-if="hint" class="hidden text-xs text-muted-foreground sm:inline">· {{ hint }}</span>
    </div>

    <div class="ml-auto flex shrink-0 flex-wrap items-center gap-2">
      <SegmentedControl
        v-if="position === 'top'"
        size="sm"
        :model-value="pageSize"
        :options="pageSizeOptions"
        :aria-label="isEn ? 'Rows per page' : '每页显示条数'"
        @update:model-value="v => emit('update:pageSize', Number(v))"
      />

      <div class="flex items-center gap-1" role="navigation" :aria-label="isEn ? 'Pagination' : '分页导航'">
        <button
          type="button"
          class="pager-btn hidden sm:inline-flex"
          :disabled="safePage <= 1 || loading"
          :title="isEn ? 'First page' : '首页'"
          :aria-label="isEn ? 'First page' : '首页'"
          @click="go(1)"
        >
          <Icon icon="tabler:chevrons-left" width="14" height="14" />
        </button>
        <button
          type="button"
          class="pager-btn pager-btn--text"
          :disabled="safePage <= 1 || loading"
          @click="go(safePage - 1)"
        >
          <Icon icon="tabler:chevron-left" width="14" height="14" />
          <span>{{ isEn ? 'Prev' : '上一页' }}</span>
        </button>

        <div class="hidden items-center gap-1 md:inline-flex">
          <template v-for="(p, idx) in visiblePageNumbers" :key="p">
            <span
              v-if="idx > 0 && p - (visiblePageNumbers[idx - 1] ?? 0) > 1"
              class="px-1 text-muted-foreground"
              aria-hidden="true"
            >…</span>
            <button
              type="button"
              class="pager-num mono"
              :class="{ 'is-current': p === safePage }"
              :aria-current="p === safePage ? 'page' : undefined"
              :disabled="loading"
              @click="go(p)"
            >
              {{ p }}
            </button>
          </template>
        </div>
        <span class="mono px-1.5 text-xs font-semibold text-foreground md:hidden tabular-nums">
          {{ safePage }} / {{ safeTotal }}
        </span>

        <button
          type="button"
          class="pager-btn pager-btn--text"
          :disabled="safePage >= safeTotal || loading"
          @click="go(safePage + 1)"
        >
          <span>{{ isEn ? 'Next' : '下一页' }}</span>
          <Icon icon="tabler:chevron-right" width="14" height="14" />
        </button>
        <button
          type="button"
          class="pager-btn hidden sm:inline-flex"
          :disabled="safePage >= safeTotal || loading"
          :title="isEn ? 'Last page' : '末页'"
          :aria-label="isEn ? 'Last page' : '末页'"
          @click="go(safeTotal)"
        >
          <Icon icon="tabler:chevrons-right" width="14" height="14" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cf-pager--top {
  position: sticky;
  top: 8px;
  z-index: 18;
  margin-bottom: 8px;
}
.cf-pager--bottom {
  position: sticky;
  bottom: max(10px, env(safe-area-inset-bottom, 0px));
  z-index: 18;
  margin-top: 8px;
}
.pager-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  min-width: 30px;
  padding: 0 6px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.pager-btn--text {
  padding: 0 9px;
}
.pager-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-control);
}
.pager-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.pager-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 30px;
  padding: 0 7px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.pager-num:hover:not(:disabled) {
  background: var(--muted);
  color: var(--foreground);
}
.pager-num.is-current {
  border-color: var(--primary);
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-weight: 600;
}
@media (max-width: 767px), (pointer: coarse) {
  .pager-btn,
  .pager-num {
    height: auto;
    min-height: 44px;
    min-width: 44px;
  }
}
</style>
