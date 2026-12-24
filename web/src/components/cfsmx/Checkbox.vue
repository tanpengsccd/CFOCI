<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  modelValue?: boolean | Array<string | number>
  value?: string | number
  checked?: boolean
  indeterminate?: boolean
  disabled?: boolean
  label?: string
  description?: string
  ariaLabel?: string
  align?: 'center' | 'start'
}>(), {
  modelValue: undefined,
  value: undefined,
  checked: undefined,
  indeterminate: false,
  disabled: false,
  label: '',
  description: '',
  ariaLabel: undefined,
  align: 'center'
})

const emit = defineEmits<{
  'update:modelValue': [value: boolean | Array<string | number>]
  change: [checked: boolean, event: Event]
}>()

const inputEl = ref<HTMLInputElement | null>(null)

const isChecked = computed<boolean>(() => {
  if (props.checked !== undefined) return props.checked
  if (Array.isArray(props.modelValue)) {
    return props.value !== undefined && props.modelValue.includes(props.value)
  }
  return Boolean(props.modelValue)
})

function syncIndeterminate() {
  if (inputEl.value) {
    inputEl.value.indeterminate = Boolean(props.indeterminate)
  }
}

onMounted(syncIndeterminate)
watch(() => props.indeterminate, syncIndeterminate)

function onChange(event: Event) {
  const target = event.target as HTMLInputElement
  const next = target.checked
  if (Array.isArray(props.modelValue) && props.value !== undefined) {
    const arr = props.modelValue.slice()
    const idx = arr.indexOf(props.value)
    if (next && idx < 0) arr.push(props.value)
    else if (!next && idx >= 0) arr.splice(idx, 1)
    emit('update:modelValue', arr)
  } else if (props.modelValue !== undefined) {
    emit('update:modelValue', next)
  }
  emit('change', next, event)
}
</script>

<template>
  <label
    class="cf-cb"
    :class="[
      align === 'start' ? 'cf-cb--start' : 'cf-cb--center',
      { 'is-disabled': disabled, 'is-checked': isChecked, 'is-indeterminate': indeterminate }
    ]"
  >
    <span class="cf-cb__control">
      <input
        ref="inputEl"
        type="checkbox"
        class="cf-cb__input"
        :checked="isChecked"
        :disabled="disabled"
        :aria-label="ariaLabel"
        @change="onChange"
      >
      <span class="cf-cb__box" aria-hidden="true">
        <svg v-if="indeterminate" viewBox="0 0 12 12" width="12" height="12" fill="none">
          <path d="M2.5 6h7" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
        </svg>
        <svg v-else-if="isChecked" viewBox="0 0 12 12" width="12" height="12" fill="none">
          <path d="M2.25 6.25 4.85 8.85 9.75 3.35" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
    </span>
    <span v-if="label || description || $slots.default" class="cf-cb__body">
      <slot>
        <span v-if="label" class="cf-cb__label">{{ label }}</span>
        <span v-if="description" class="cf-cb__desc">{{ description }}</span>
      </slot>
    </span>
  </label>
</template>

<style scoped>
.cf-cb {
  display: inline-flex;
  gap: 8px;
  cursor: pointer;
  user-select: none;
  font-size: 12px;
  line-height: 18px;
  color: var(--foreground);
}
.cf-cb--center { align-items: center; }
.cf-cb--start { align-items: flex-start; }
.cf-cb.is-disabled { opacity: 0.5; cursor: not-allowed; }

.cf-cb__control {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: 0 0 auto;
}
.cf-cb--start .cf-cb__control { margin-top: 1px; }

.cf-cb__input {
  position: absolute;
  inset: -4px;
  z-index: 1;
  width: calc(100% + 8px);
  height: calc(100% + 8px);
  margin: 0;
  opacity: 0;
  cursor: inherit;
}

.cf-cb__box {
  width: 18px;
  height: 18px;
  pointer-events: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
  border: 1.5px solid var(--border-control);
  background: var(--background);
  color: var(--primary-foreground);
  transition: background-color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out),
    transform var(--dur-press) var(--ease-out);
}
.cf-cb:hover:not(.is-disabled) .cf-cb__box {
  border-color: var(--primary);
}
.cf-cb:active:not(.is-disabled) .cf-cb__box {
  transform: scale(0.94);
}
.cf-cb.is-checked .cf-cb__box,
.cf-cb.is-indeterminate .cf-cb__box {
  background: var(--primary);
  border-color: var(--primary);
}
.cf-cb__input:focus-visible + .cf-cb__box {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

.cf-cb__body {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cf-cb__label { font-size: 13px; font-weight: 500; color: var(--foreground); }
.cf-cb__desc { font-size: 12px; color: var(--muted-foreground); }

@media (prefers-reduced-motion: reduce) {
  .cf-cb:active:not(.is-disabled) .cf-cb__box { transform: none; }
}
</style>
