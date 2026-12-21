<script lang="ts">
let recentCloseAt = 0
</script>

<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'

const props = defineProps<{
  text: string
  block?: boolean
  disabled?: boolean
}>()

const tipId = useId()
const trigger = ref<HTMLElement | null>(null)
const bubble = ref<HTMLElement | null>(null)
const open = ref(false)
const style = ref<Record<string, string>>({})
let timer: ReturnType<typeof setTimeout> | undefined
let pinned = false

function position() {
  if (!bubble.value || !trigger.value) return
  const r = trigger.value.getBoundingClientRect()
  if (!r.width || r.bottom < 0 || r.top > window.innerHeight) return hide()
  const { offsetWidth: width, offsetHeight: height } = bubble.value
  const above = r.top >= height + 16
  const x = Math.max(8, Math.min(window.innerWidth - width - 8, r.left + (r.width - width) / 2))
  const y = Math.max(8, Math.min(window.innerHeight - height - 8, above ? r.top - height - 8 : r.bottom + 8))
  style.value = {
    left: `${x}px`,
    top: `${y}px`,
    transformOrigin: above ? 'center bottom' : 'center top'
  }
}

function hide() {
  if (timer !== undefined) clearTimeout(timer)
  if (open.value) recentCloseAt = Date.now()
  pinned = false
  open.value = false
}

function show() {
  if (props.disabled || !props.text) return
  if (timer !== undefined) clearTimeout(timer)
  open.value = true
  void nextTick(position)
}

function onPointerEnter(e: PointerEvent) {
  if (props.disabled || e.pointerType !== 'mouse' || open.value) return
  timer = setTimeout(show, Date.now() - recentCloseAt < 300 ? 0 : 150)
}

function onOutside(e: Event) {
  if (!trigger.value?.contains(e.target as Node)) hide()
}

function onEscape(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    hide()
  }
}

watch(open, (visible, _, cleanup) => {
  if (!visible || typeof window === 'undefined') return
  window.addEventListener('resize', position, true)
  window.addEventListener('scroll', position, true)
  window.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('keydown', onEscape, true)
  cleanup(() => {
    window.removeEventListener('resize', position, true)
    window.removeEventListener('scroll', position, true)
    window.removeEventListener('pointerdown', onOutside, true)
    window.removeEventListener('keydown', onEscape, true)
  })
})

onBeforeUnmount(hide)
</script>

<template>
  <span
    ref="trigger"
    :class="block ? 'block min-w-0' : 'inline-flex align-middle'"
    @pointerenter="onPointerEnter"
    @pointerleave="!pinned && hide()"
    @focusin="show"
    @focusout="hide"
  >
    <slot :described-by="tipId">
      <button
        type="button"
        class="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        :aria-label="props.text"
        :aria-describedby="open ? tipId : undefined"
        @click.stop.prevent="pinned ? hide() : (show(), (pinned = true))"
      >
        <Icon icon="tabler:help-circle" width="15" height="15" />
      </button>
    </slot>
    <Teleport to="body">
      <div
        v-if="open && !disabled"
        :id="tipId"
        ref="bubble"
        role="tooltip"
        :style="style"
        class="cf-field-tip pointer-events-none fixed z-[90] max-w-[min(22rem,calc(100vw-16px))] rounded-lg border border-white/15 px-3 py-2 text-xs leading-5 whitespace-normal shadow-lg"
      >
        {{ text }}
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.cf-field-tip {
  background: var(--inverse-bg);
  color: var(--inverse-fg);
}
@media (prefers-reduced-motion: no-preference) {
  .cf-field-tip {
    animation: pop 125ms var(--ease-out);
    transition: transform 125ms var(--ease-out), opacity 125ms var(--ease-out);
  }
}
</style>
