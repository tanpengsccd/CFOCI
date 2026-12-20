<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, nextTick, ref } from 'vue'
import { mergeTagTokens, parseTagTokens } from '@/lib/tagChips'

const props = withDefaults(defineProps<{
  modelValue?: string
  placeholder?: string
  morePlaceholder?: string
  validate?: (token: string) => string | boolean
  label?: string
  hint?: string
  invalidLabel?: string
  disabled?: boolean
}>(), {
  modelValue: '',
  placeholder: '输入后按回车、逗号或空格确认',
  morePlaceholder: '继续添加…',
  invalidLabel: '格式无效',
  disabled: false
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'validation-error': [message: string]
}>()

const inputRef = ref<HTMLInputElement | null>(null)
const draft = ref('')
const composing = ref(false)
const invalidHint = ref('')

const tokens = computed(() => parseTagTokens(props.modelValue))

function commitDraft(): boolean {
  if (props.disabled || composing.value) return false
  const raw = draft.value.trim()
  if (!raw) {
    invalidHint.value = ''
    return true
  }
  const { serialized, invalid } = mergeTagTokens(tokens.value, raw, props.validate)
  if (invalid.length > 0) {
    const details = invalid.map(item => (item.reason === item.token ? item.token : `${item.token} (${item.reason})`)).join(', ')
    invalidHint.value = `${props.invalidLabel}: ${details}`
    emit('validation-error', invalidHint.value)
    return false
  }
  invalidHint.value = ''
  emit('update:modelValue', serialized)
  draft.value = ''
  return true
}

function removeToken(target: string) {
  if (props.disabled) return
  const next = tokens.value.filter(item => item !== target)
  emit('update:modelValue', next.join(','))
}

function onKeydown(e: KeyboardEvent) {
  if (props.disabled || e.isComposing || composing.value || e.keyCode === 229) return
  if (e.key === 'Enter' || /^[,;，；\s]$/.test(e.key)) {
    if (draft.value.trim()) {
      e.preventDefault()
      commitDraft()
    } else if (e.key === 'Enter') {
      e.preventDefault()
    }
    return
  }
  if (e.key === 'Backspace' && !draft.value && tokens.value.length > 0) {
    removeToken(tokens.value[tokens.value.length - 1]!)
  }
}

async function onPaste(e: ClipboardEvent) {
  if (props.disabled || composing.value) return
  const pasted = e.clipboardData?.getData('text') ?? ''
  if (pasted.trim()) {
    e.preventDefault()
    draft.value = draft.value ? `${draft.value},${pasted}` : pasted
    await nextTick()
    commitDraft()
  }
}

defineExpose({
  commitDraft,
  focus: () => inputRef.value?.focus()
})
</script>

<template>
  <div class="space-y-1.5">
    <div
      class="flex min-h-[68px] flex-wrap content-start items-center gap-1.5 rounded-xl border border-input bg-background px-2.5 py-2 transition-colors focus-within:border-ring"
      :class="disabled ? 'opacity-60' : 'cursor-text'"
      @click="inputRef?.focus()"
    >
      <span
        v-for="item in tokens"
        :key="item"
        class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs font-medium text-foreground"
      >
        <span class="break-all">{{ item }}</span>
        <button
          v-if="!disabled"
          type="button"
          class="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-300"
          :aria-label="`移除 ${item}`"
          @click.stop="removeToken(item)"
        >
          <Icon icon="tabler:x" width="12" height="12" />
        </button>
      </span>

      <input
        ref="inputRef"
        v-model="draft"
        type="text"
        :disabled="disabled"
        :placeholder="tokens.length === 0 ? placeholder : morePlaceholder"
        class="min-w-[min(10rem,100%)] flex-1 border-0 bg-transparent py-0.5 font-mono text-xs text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:outline-none"
        :aria-label="label"
        :aria-invalid="Boolean(invalidHint)"
        @compositionstart="composing = true"
        @compositionend="composing = false"
        @keydown="onKeydown"
        @blur="commitDraft"
        @paste="onPaste"
      >
    </div>

    <div
      v-if="invalidHint"
      role="alert"
      class="flex items-center gap-1.5 text-xs font-medium break-words text-rose-700 dark:text-rose-300"
    >
      <Icon icon="tabler:alert-circle" width="14" height="14" class="shrink-0" />
      <span>{{ invalidHint }}</span>
    </div>
    <p v-else-if="hint" class="m-0 text-xs text-muted-foreground">
      {{ hint }}
    </p>
  </div>
</template>
