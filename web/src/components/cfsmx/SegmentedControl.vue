<script setup lang="ts">
export interface SegmentOption {
  value: string | number | boolean
  label: string
}

const props = withDefaults(defineProps<{
  modelValue: string | number | boolean
  options: SegmentOption[]
  disabled?: boolean
  size?: 'sm' | 'md'
  wrap?: boolean
  block?: boolean
  ariaLabel?: string
}>(), {
  disabled: false,
  size: 'md',
  wrap: false,
  block: false
})

const emit = defineEmits<{ 'update:modelValue': [value: string | number | boolean] }>()

function selectOption(value: string | number | boolean) {
  if (!props.disabled) emit('update:modelValue', value)
}

function onKeydown(event: KeyboardEvent, index: number) {
  if (props.disabled || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault()
  const delta = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1
  const next = (index + delta + props.options.length) % props.options.length
  const opt = props.options[next]
  if (!opt) return
  selectOption(opt.value)
  const parent = (event.currentTarget as HTMLElement | null)?.parentElement
  const btn = parent?.children[next] as HTMLElement | undefined
  btn?.focus()
}
</script>

<template>
  <div
    role="radiogroup"
    :aria-label="ariaLabel"
    class="inline-flex max-w-full shrink-0 items-center gap-0.5 whitespace-nowrap rounded-lg border border-input bg-muted/70 p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    :class="[
      block ? 'w-full' : 'w-fit self-start',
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
      :disabled="disabled"
      :tabindex="modelValue === opt.value || (!index && !options.some(item => item.value === modelValue)) ? 0 : -1"
      class="shrink-0 cursor-pointer rounded-md border-0 font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed"
      :class="[
        block ? 'flex-1' : '',
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-xs',
        modelValue === opt.value
          ? 'bg-primary text-primary-foreground shadow-xs'
          : 'bg-transparent text-muted-foreground hover:bg-background/80 hover:text-foreground'
      ]"
      @keydown="onKeydown($event, index)"
      @click="selectOption(opt.value)"
    >
      {{ opt.label }}
    </button>
  </div>
</template>
