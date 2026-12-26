<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'

const props = withDefaults(defineProps<{
  title: string
  note?: string
  collapsible?: boolean
  defaultCollapsed?: boolean
  collapsed?: boolean
  storageKey?: string
}>(), {
  note: undefined,
  collapsible: true,
  defaultCollapsed: false,
  collapsed: undefined,
  storageKey: ''
})

const emit = defineEmits<{
  'update:collapsed': [value: boolean]
}>()

const bodyId = useId()

function readStoredCollapsed(): boolean | null {
  if (!props.storageKey || typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(props.storageKey)
    if (raw === '1' || raw === 'true') return true
    if (raw === '0' || raw === 'false') return false
  } catch {
    // 忽略无痕/受限环境 storage 异常
  }
  return null
}

function writeStoredCollapsed(next: boolean): void {
  if (!props.storageKey || typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(props.storageKey, next ? '1' : '0')
  } catch {
    // 忽略 storage 写入异常
  }
}

const storedInitial = readStoredCollapsed()
const localCollapsed = ref<boolean>(storedInitial !== null ? storedInitial : props.defaultCollapsed)

const isCollapsed = computed<boolean>(() => {
  if (!props.collapsible) return false
  return props.collapsed !== undefined ? props.collapsed : localCollapsed.value
})

/**
 * 展开动画结束后切换为 overflow: visible，防止内部 sticky 表头与浮层被裁切；
 * 折叠态与动画过渡中保持 overflow: hidden / clip 确保 0fr <-> 1fr 平滑无四角漏色。
 */
const overflowVisible = ref<boolean>(!isCollapsed.value)
let settleTimer: ReturnType<typeof setTimeout> | null = null

function clearSettleTimer() {
  if (settleTimer !== null) {
    clearTimeout(settleTimer)
    settleTimer = null
  }
}

function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement?.getAttribute('data-motion') === 'reduced') {
    return true
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }
  return false
}

watch(isCollapsed, (collapsed) => {
  clearSettleTimer()
  if (collapsed) {
    overflowVisible.value = false
    return
  }
  if (prefersReducedMotion()) {
    overflowVisible.value = true
    return
  }
  settleTimer = setTimeout(() => {
    settleTimer = null
    if (!isCollapsed.value) overflowVisible.value = true
  }, 260)
})

function onFoldTransitionEnd(e: TransitionEvent) {
  if (e.target !== e.currentTarget || e.propertyName !== 'grid-template-rows') return
  if (!isCollapsed.value) {
    clearSettleTimer()
    overflowVisible.value = true
  }
}

function setCollapsed(next: boolean) {
  if (!props.collapsible) return
  localCollapsed.value = next
  writeStoredCollapsed(next)
  emit('update:collapsed', next)
}

function toggle() {
  setCollapsed(!isCollapsed.value)
}

function expand() {
  if (isCollapsed.value) setCollapsed(false)
}

function collapse() {
  if (!isCollapsed.value) setCollapsed(true)
}

onBeforeUnmount(clearSettleTimer)

defineExpose({ expand, collapse, toggle, isCollapsed })
</script>

<template>
  <section
    class="card sec"
    :class="{
      'is-collapsed': isCollapsed,
      'is-overflow-visible': !isCollapsed && overflowVisible
    }"
    :data-section-collapsed="isCollapsed ? 'true' : 'false'"
    @reveal-setting="expand"
    @invalid.capture="expand"
  >
    <header class="sec__head" :class="{ 'is-collapsed': isCollapsed }">
      <h3 v-if="collapsible" class="sec__heading-wrap">
        <button
          type="button"
          class="sec__trigger"
          data-section-toggle
          :aria-expanded="!isCollapsed"
          :aria-controls="bodyId"
          @click="toggle"
        >
          <span class="sec__chevron-box" aria-hidden="true">
            <Icon
              icon="tabler:chevron-down"
              width="16"
              height="16"
              class="sec__chevron"
              :class="{ 'is-open': !isCollapsed }"
            />
          </span>
          <span class="sec__heading">
            <span class="sec__title">{{ title }}</span>
            <span v-if="note" class="sec__note">{{ note }}</span>
          </span>
          <span v-if="$slots.summary || $slots['header-meta']" class="sec__meta">
            <slot name="summary" />
            <slot name="header-meta" />
          </span>
        </button>
      </h3>
      <div v-else class="sec__static-head">
        <div class="sec__heading">
          <h3 class="sec__title">{{ title }}</h3>
          <span v-if="note" class="sec__note">{{ note }}</span>
        </div>
        <div v-if="$slots.summary || $slots['header-meta']" class="sec__meta">
          <slot name="summary" />
          <slot name="header-meta" />
        </div>
      </div>
      <div v-if="$slots.action" class="sec__actions" @click.stop>
        <slot name="action" />
      </div>
    </header>
    <div
      :id="bodyId"
      class="sec__fold"
      :class="{ 'is-open': !isCollapsed }"
      :inert="isCollapsed || undefined"
      @transitionend="onFoldTransitionEnd"
    >
      <div class="sec__fold-inner" :class="{ 'is-visible': !isCollapsed && overflowVisible }">
        <slot />
      </div>
    </div>
  </section>
</template>

<style scoped>
.sec {
  overflow: clip;
  background-clip: padding-box;
}
.sec.is-overflow-visible {
  overflow: visible;
}
.sec__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px 6px 8px;
  border-bottom: 1px solid var(--border-subtle);
  transition: border-color 180ms var(--ease-out);
}
.sec__head.is-collapsed {
  border-bottom-color: transparent;
}
.sec__heading-wrap {
  margin: 0;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
}
.sec__trigger {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  margin: 0;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out);
}
.sec__trigger:hover {
  background: var(--bg-hover);
}
.sec__trigger:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.sec__static-head {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 8px;
}
.sec__chevron-box {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--muted-foreground);
}
.sec__chevron {
  transition: transform 180ms var(--ease-out);
  transform: rotate(0deg);
}
.sec__chevron.is-open {
  transform: rotate(180deg);
}
.sec__heading {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 10px;
  row-gap: 3px;
}
.sec__title {
  margin: 0;
  flex: 0 0 auto;
  max-width: 100%;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--foreground);
  text-wrap: balance;
}
.sec__note {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.45;
  color: var(--text-tertiary);
}
.sec__meta {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
}
.sec__actions {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
}
.sec__fold {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: 0fr;
  transition: grid-template-rows 180ms cubic-bezier(0.23, 1, 0.32, 1);
}
.sec__fold.is-open {
  grid-template-rows: 1fr;
  transition-duration: 240ms;
}
.sec__fold-inner {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.sec__fold-inner.is-visible {
  overflow: visible;
}

@media (prefers-reduced-motion: reduce) {
  .sec__fold,
  .sec__chevron {
    transition: none;
  }
}

@media (max-width: 767px) {
  .sec__head {
    flex-wrap: wrap;
    row-gap: 6px;
    padding: 6px 10px 6px 6px;
  }
  .sec__trigger {
    min-height: 44px;
    padding: 8px;
  }
}
@media (pointer: coarse) {
  .sec__trigger {
    min-height: 44px;
  }
}
</style>
