<script setup lang="ts">
/**
 * 自绘下拉与可搜索 Combobox。
 *
 * - 统一 36px 主控件高度（size="sm" 为 32px），与 .input / .btn / SegmentedControl 像素级齐平。
 * - 使用确定长度 min(${minWidth}px, calc(100vw - 32px)) 而非百分比 min(..., 100%)，
 *   彻底根治在 w-fit / AccountGuard 等固有宽度容器内被低估宽度导致的孤立掉行陷阱。
 * - 选项数 > 6 时默认自动开启 IME-safe 防抖模糊搜索，支持中英文、代号、区域代码多词过滤。
 * - 弹层 Teleport 到 body 并接入全局 useOverlayStack 栈（Escape 仅关栈顶）。
 */
import { Icon } from '@iconify/vue'
import { locale, t } from '@/i18n'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useOverlayStack } from '@/composables/useOverlayStack'

export interface SelectOption {
  value: string
  label: string
  /** 可选的前置圆点颜色，用来带上账号身份色 */
  dot?: string
  /** 可选检索关键词（如代号、区域代码、别名） */
  keywords?: string
}
export interface SelectGroup {
  label: string
  options: SelectOption[]
}

const props = withDefaults(defineProps<{
  modelValue: string
  groups: SelectGroup[]
  placeholder?: string
  disabled?: boolean
  /** 触发器最小宽度 */
  minWidth?: number
  /** 高度规格：md = 36px（默认对齐 .input/.btn），sm = 32px（对齐 .btn--sm/.pill） */
  size?: 'md' | 'sm'
  /** 原生可搜索能力：未显式传入时，选项总数 > 6 自动开启 */
  searchable?: boolean
  /** 搜索输入框占位提示 */
  searchPlaceholder?: string
  /** 无障碍名称。触发器是 button 而不是 select，<label for> 挂不上去。 */
  ariaLabel?: string
}>(), {
  placeholder: '',
  disabled: false,
  minWidth: 220,
  size: 'md',
  searchable: undefined,
  searchPlaceholder: '',
  ariaLabel: ''
})

const emit = defineEmits<{ 'update:modelValue': [string] }>()

const open = ref(false)
const triggerEl = ref<HTMLButtonElement>()
const panelEl = ref<HTMLElement>()
const searchEl = ref<HTMLInputElement>()
const pos = ref({ top: 0, left: 0, width: 0, origin: 'top left' })

/** 全部平铺选项，供选中态查找与自动搜索阈值判断。 */
const allFlat = computed(() => props.groups.flatMap(g => g.options))
const selected = computed(() => allFlat.value.find(o => o.value === props.modelValue))
const isSearchable = computed(() =>
  props.searchable !== undefined ? props.searchable : allFlat.value.length > 6
)

const searchText = ref('')
const appliedQuery = ref('')
const isComposing = ref(false)
let debounceTimer: ReturnType<typeof setTimeout> | null = null

function clearDebounce() {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}

function scheduleQuery(val: string, immediate = false) {
  clearDebounce()
  if (immediate) {
    appliedQuery.value = val
    return
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    appliedQuery.value = val
  }, 100)
}

function onSearchInput(e: Event) {
  const val = (e.target as HTMLInputElement).value
  searchText.value = val
  if (isComposing.value) return
  scheduleQuery(val, !val.trim())
}

function onCompositionStart() {
  isComposing.value = true
}

function onCompositionEnd(e: Event) {
  isComposing.value = false
  const val = (e.target as HTMLInputElement).value
  searchText.value = val
  scheduleQuery(val, true)
}

function clearSearch() {
  searchText.value = ''
  scheduleQuery('', true)
  searchEl.value?.focus()
}

const filteredGroups = computed<SelectGroup[]>(() => {
  const raw = appliedQuery.value.trim().toLowerCase()
  if (!isSearchable.value || !raw) return props.groups
  const terms = raw.split(/\s+/).filter(Boolean)
  const out: SelectGroup[] = []
  for (const g of props.groups) {
    const gLabel = (g.label || '').toLowerCase()
    const matched = g.options.filter(o => {
      const hay = `${o.label} ${o.value} ${o.keywords ?? ''} ${gLabel}`.toLowerCase()
      return terms.every(term => hay.includes(term))
    })
    if (matched.length > 0) out.push({ label: g.label, options: matched })
  }
  return out
})

/** 当前过滤后的可选项，供键盘上下移动与回车选中。 */
const flat = computed(() => filteredGroups.value.flatMap(g => g.options))
const activeIndex = ref(-1)

const searchInputPlaceholder = computed(() =>
  props.searchPlaceholder || (locale.value === 'en' ? 'Search options…' : '搜索名称、代号或区域…')
)
const noMatchText = computed(() =>
  appliedQuery.value.trim()
    ? (locale.value === 'en' ? 'No matching options' : '无匹配选项')
    : t.ui.noOptions
)

/** 使用视口确定长度而非父级百分比，避免 w-fit 祖先低估触发器宽度导致按钮掉行。 */
const triggerStyle = computed(() => ({
  minWidth: `min(${props.minWidth}px, calc(100vw - 32px))`
}))

const GAP = 6
const MARGIN = 8

function place() {
  const tr = triggerEl.value
  const p = panelEl.value
  if (!tr || !p) return
  const r = tr.getBoundingClientRect()
  const h = p.offsetHeight
  const maxW = Math.max(120, window.innerWidth - MARGIN * 2)
  const w = Math.min(Math.max(r.width, p.offsetWidth), maxW)

  let top = r.bottom + GAP
  let above = false
  if (top + h > window.innerHeight - MARGIN) {
    top = Math.max(MARGIN, r.top - GAP - h)
    above = true
  }
  const left = Math.max(MARGIN, Math.min(r.left, window.innerWidth - w - MARGIN))
  pos.value = { top, left, width: Math.min(r.width, maxW), origin: above ? 'bottom left' : 'top left' }
}

async function toggle() {
  if (props.disabled) return
  if (open.value) {
    open.value = false
    return
  }
  searchText.value = ''
  scheduleQuery('', true)
  open.value = true
  activeIndex.value = Math.max(0, flat.value.findIndex(o => o.value === props.modelValue))
  await nextTick()
  place()
  if (isSearchable.value) {
    searchEl.value?.focus()
  }
}

function pick(value: string) {
  emit('update:modelValue', value)
  open.value = false
  triggerEl.value?.focus()
}

function onKeydown(e: KeyboardEvent) {
  if (!open.value || isComposing.value || e.isComposing) return
  const inSearchInput = searchEl.value && document.activeElement === searchEl.value
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    const step = e.key === 'ArrowDown' ? 1 : -1
    const n = flat.value.length
    if (n === 0) return
    activeIndex.value = (activeIndex.value + step + n) % n
    return
  }
  if (e.key === 'Enter' || (e.key === ' ' && !inSearchInput)) {
    e.preventDefault()
    if (searchText.value !== appliedQuery.value) {
      scheduleQuery(searchText.value, true)
    }
    const opt = flat.value[activeIndex.value] ?? flat.value[0]
    if (opt) pick(opt.value)
  }
}

function onViewportChange() {
  if (open.value) place()
}

useOverlayStack({
  active: open,
  onEscape: () => {
    open.value = false
    triggerEl.value?.focus()
  },
  trapFocus: false,
  restoreFocus: false
})

watch(flat, (list) => {
  if (!open.value) return
  if (list.length === 0) {
    activeIndex.value = -1
  } else if (activeIndex.value < 0 || activeIndex.value >= list.length) {
    const idx = list.findIndex(o => o.value === props.modelValue)
    activeIndex.value = idx >= 0 ? idx : 0
  }
  void nextTick(place)
})

watch(open, isOpen => {
  if (!isOpen) {
    clearDebounce()
    searchText.value = ''
    appliedQuery.value = ''
    isComposing.value = false
  }
  const fn = isOpen ? window.addEventListener : window.removeEventListener
  fn('scroll', onViewportChange, true)
  fn('resize', onViewportChange)
  fn('keydown', onKeydown as EventListener)
})

onBeforeUnmount(() => {
  clearDebounce()
  window.removeEventListener('scroll', onViewportChange, true)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('keydown', onKeydown as EventListener)
})
</script>

<template>
  <button
    ref="triggerEl"
    type="button"
    class="sm__trigger"
    :class="{ 'is-open': open, 'sm__trigger--sm': size === 'sm' }"
    :style="triggerStyle"
    :disabled="disabled"
    :aria-label="ariaLabel || undefined"
    aria-haspopup="listbox"
    :aria-expanded="open"
    @click="toggle()"
  >
    <span v-if="selected?.dot" class="sm__dot" :style="{ background: selected.dot }" />
    <span class="sm__label" :class="{ 'is-placeholder': !selected }">
      {{ selected?.label ?? (placeholder || t.ui.selectPlaceholder) }}
    </span>
    <Icon icon="tabler:chevron-down" width="14" height="14" class="sm__caret" aria-hidden="true" />
  </button>

  <Teleport to="body">
    <div v-if="open" class="sm__scrim" @click="open = false" />
    <div
      v-if="open"
      ref="panelEl"
      class="sm__panel"
      role="listbox"
      :data-searchable="isSearchable ? 'true' : 'false'"
      :style="{ top: `${pos.top}px`, left: `${pos.left}px`, minWidth: `${pos.width}px`, transformOrigin: pos.origin }"
    >
      <div v-if="isSearchable" class="sm__search-wrap">
        <Icon icon="tabler:search" width="14" height="14" class="sm__search-icon" aria-hidden="true" />
        <input
          ref="searchEl"
          type="text"
          class="sm__search"
          data-select-search
          :value="searchText"
          :placeholder="searchInputPlaceholder"
          :aria-label="searchInputPlaceholder"
          autocomplete="off"
          spellcheck="false"
          @input="onSearchInput"
          @compositionstart="onCompositionStart"
          @compositionend="onCompositionEnd"
        >
        <button
          v-if="searchText"
          type="button"
          class="sm__search-clear"
          :aria-label="locale === 'en' ? 'Clear search' : '清空搜索'"
          @click.stop="clearSearch"
        >
          <Icon icon="tabler:x" width="13" height="13" aria-hidden="true" />
        </button>
      </div>

      <div class="sm__list">
        <template v-for="g in filteredGroups" :key="g.label">
          <div v-if="g.label" class="sm__group">{{ g.label }}</div>
          <button
            v-for="o in g.options"
            :key="o.value"
            type="button"
            class="sm__option"
            role="option"
            :aria-selected="o.value === modelValue"
            :class="{
              'is-selected': o.value === modelValue,
              'is-active': flat[activeIndex]?.value === o.value
            }"
            @click="pick(o.value)"
            @mouseenter="activeIndex = flat.indexOf(o)"
          >
            <span v-if="o.dot" class="sm__dot" :style="{ background: o.dot }" />
            <span class="sm__option-label">{{ o.label }}</span>
            <Icon v-if="o.value === modelValue" icon="tabler:check" width="14" height="14" class="sm__check" aria-hidden="true" />
          </button>
        </template>
        <p v-if="flat.length === 0" class="sm__empty">{{ noMatchText }}</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.sm__trigger {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  max-width: 100%;
  border: 1px solid var(--border-control);
  border-radius: var(--radius-md);
  background: var(--card);
  color: var(--foreground);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out);
}
.sm__trigger--sm {
  height: 32px;
  padding: 0 10px;
  font-size: 12px;
}
.sm__trigger:hover:not([disabled]) {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}
.sm__trigger:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
  border-color: var(--ring);
}
.sm__trigger.is-open {
  border-color: var(--primary);
}
.sm__trigger[disabled] {
  opacity: 0.5;
  cursor: not-allowed;
}

.sm__dot {
  width: 7px;
  height: 7px;
  border-radius: var(--radius-full);
  flex: 0 0 auto;
}
.sm__label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.sm__label.is-placeholder {
  color: var(--text-tertiary);
}
.sm__caret {
  flex: 0 0 auto;
  margin-left: 2px;
  color: var(--muted-foreground);
  transition: transform var(--dur-fast) var(--ease-out);
}
.sm__trigger.is-open .sm__caret {
  transform: rotate(180deg);
}

/* 层级要压过弹窗（55）。上限是确认对话框（50/60）：确认框盖住下拉。 */
.sm__scrim {
  position: fixed;
  inset: 0;
  z-index: 58;
}
.sm__panel {
  position: fixed;
  z-index: 59;
  display: flex;
  flex-direction: column;
  max-height: 340px;
  max-width: calc(100vw - 16px);
  overflow: hidden;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--popover);
  box-shadow: var(--shadow-3);
  animation: pop var(--dur-fast) var(--ease-out);
}
.sm__search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--popover);
  flex: 0 0 auto;
}
.sm__search-icon {
  flex: 0 0 auto;
  color: var(--muted-foreground);
}
.sm__search {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 4px;
  border: 0;
  background: transparent;
  color: var(--foreground);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}
.sm__search::placeholder {
  color: var(--text-tertiary);
}
.sm__search-clear {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
}
.sm__search-clear:hover {
  background: var(--bg-hover);
  color: var(--foreground);
}
.sm__list {
  overflow-y: auto;
  padding: 6px;
  flex: 1 1 auto;
}
.sm__group {
  padding: 6px 10px 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-tertiary);
  letter-spacing: 0.03em;
}
.sm__option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--foreground);
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.sm__option.is-active {
  background: var(--bg-hover);
}
.sm__option.is-selected {
  color: var(--primary);
  font-weight: 600;
}
.sm__option-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sm__check {
  flex: 0 0 auto;
}
.sm__empty {
  margin: 0;
  padding: 12px 10px;
  font-size: 12px;
  color: var(--text-tertiary);
}

@media (max-width: 767px), (pointer: coarse) {
  .sm__trigger {
    min-height: 44px;
    font-size: 14px;
  }
  .sm__search {
    min-height: 36px;
    font-size: 16px;
  }
  .sm__option {
    min-height: 44px;
    font-size: 13px;
  }
}
</style>
