import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue'

export interface UseDebouncedRefOptions {
  delay?: number
  /** 清空为空字符串时是否零延迟立即同步，默认 true */
  immediateEmpty?: boolean
}

export interface DebouncedRefReturn {
  debounced: Ref<string>
  composing: Ref<boolean>
  onCompositionStart: () => void
  onCompositionEnd: (event?: Event) => void
  flush: () => void
}

/**
 * 全站搜索框通用防抖（默认 180ms）：
 * - 清空为 '' 时 0ms 立即同步，避免清空按钮或 Backspace 删空后延迟感；
 * - 完整支持中文 / 日文 IME 组字保护（compositionstart 暂停派发，compositionend 后按防抖收敛）；
 * - 组件销毁时自动清理定时器，无内存泄漏。
 */
export function useDebouncedRef(
  source: Ref<string>,
  delayOrOptions: number | UseDebouncedRefOptions = 180
): DebouncedRefReturn {
  const opts: UseDebouncedRefOptions = typeof delayOrOptions === 'number'
    ? { delay: delayOrOptions }
    : delayOrOptions
  const delay = Math.max(0, opts.delay ?? 180)
  const immediateEmpty = opts.immediateEmpty ?? true

  const debounced = ref(source.value)
  const composing = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const schedule = (nextValue?: string) => {
    clearTimer()
    const val = nextValue !== undefined ? nextValue : source.value
    if (immediateEmpty && val === '') {
      debounced.value = ''
      return
    }
    if (delay === 0) {
      debounced.value = val
      return
    }
    timer = setTimeout(() => {
      timer = null
      if (!composing.value) {
        debounced.value = source.value
      }
    }, delay)
  }

  watch(source, (val) => {
    if (composing.value) {
      clearTimer()
      return
    }
    schedule(val)
  })

  function onCompositionStart() {
    composing.value = true
    clearTimer()
  }

  function onCompositionEnd(event?: Event) {
    composing.value = false
    const target = event?.target as { value?: unknown } | null | undefined
    if (target && typeof target.value === 'string' && source.value !== target.value) {
      source.value = target.value
    }
    schedule(source.value)
  }

  function flush() {
    clearTimer()
    composing.value = false
    debounced.value = source.value
  }

  if (getCurrentScope()) {
    onScopeDispose(clearTimer)
  }

  return {
    debounced,
    composing,
    onCompositionStart,
    onCompositionEnd,
    flush
  }
}
