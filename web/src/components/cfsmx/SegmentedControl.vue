<script setup lang="ts">
export interface SegmentOption {
  value: string | number | boolean
  label: string
  disabled?: boolean
}

const props = withDefaults(defineProps<{
  modelValue: string | number | boolean
  options: SegmentOption[]
  disabled?: boolean
  size?: 'sm' | 'md'
  variant?: 'segmented' | 'pills'
  wrap?: boolean
  block?: boolean
  ariaLabel?: string
}>(), {
  disabled: false,
  size: 'md',
  variant: 'segmented',
  wrap: false,
  block: false
})

const emit = defineEmits<{
  'update:modelValue': [value: string | number | boolean]
  'hoverOption': [value: string | number | boolean]
}>()

function selectOption(opt: SegmentOption) {
  if (!props.disabled && !opt.disabled) emit('update:modelValue', opt.value)
}

function hoverOption(opt: SegmentOption) {
  if (!props.disabled && !opt.disabled) emit('hoverOption', opt.value)
}

function onKeydown(event: KeyboardEvent, index: number) {
  if (props.disabled || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault()
  const delta = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1
  const len = props.options.length
  if (!len) return
  let next = (index + delta + len) % len
  for (let step = 0; step < len; step++) {
    const candidate = props.options[next]
    if (candidate && !candidate.disabled) break
    next = (next + delta + len) % len
  }
  const opt = props.options[next]
  if (!opt || opt.disabled) return
  selectOption(opt)
  const parent = (event.currentTarget as HTMLElement | null)?.parentElement
  const btn = parent?.children[next] as HTMLElement | undefined
  btn?.focus()
}
</script>

<template>
  <div
    role="radiogroup"
    :aria-label="ariaLabel"
    class="inline-flex max-w-full shrink-0 items-center whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    :class="[
      variant === 'pills'
        ? 'gap-1.5 bg-transparent p-0'
        : 'gap-0.5 rounded-lg border border-border bg-muted p-0.5',
      block ? 'w-full' : 'w-fit',
      wrap ? 'flex-wrap' : 'flex-nowrap overflow-x-auto',
      disabled ? 'opacity-60' : ''
    ]"
  >
    <button
      v-for="(opt, index) in options"
      :key="String(opt.value)"
      type="button"
      role="radio"
      :aria-checked="modelValue === opt.value"
      :disabled="disabled || opt.disabled"
      :tabindex="modelValue === opt.value || (!index && !options.some(item => item.value === modelValue)) ? 0 : -1"
      class="seg-opt shrink-0 cursor-pointer font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45"
      :class="[
        block ? 'flex-1' : '',
        variant === 'pills'
          ? (size === 'sm' ? 'seg-opt--sm h-8 px-2.5 text-xs' : 'h-9 px-3 text-xs')
          : (size === 'sm' ? 'seg-opt--sm h-[26px] px-2.5 text-xs' : 'h-[30px] px-3 text-xs'),
        variant === 'pills'
          ? (modelValue === opt.value
            ? 'rounded-lg border border-primary bg-accent font-semibold text-accent-foreground'
            : 'rounded-lg border border-border bg-card text-muted-foreground hover:border-input hover:text-foreground')
          : (modelValue === opt.value
            ? 'rounded-md border border-border/80 bg-card font-semibold text-accent-foreground shadow-xs dark:border-white/12 dark:bg-popover dark:text-primary'
            : 'rounded-md border border-transparent bg-transparent text-muted-foreground hover:text-foreground')
      ]"
      @keydown="onKeydown($event, index)"
      @mouseenter="hoverOption(opt)"
      @focus="hoverOption(opt)"
      @click="selectOption(opt)"
    >
      {{ opt.label }}
    </button>
  </div>
</template>

<style scoped>
@media (max-width: 767px), (pointer: coarse) {
  .seg-opt {
    height: auto;
    min-height: 44px;
    min-width: 44px;
    padding-inline: 12px;
  }
  .seg-opt--sm {
    padding-inline: 10px;
  }
}
</style>
