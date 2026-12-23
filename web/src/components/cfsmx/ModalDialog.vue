<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useStore } from '@/store'
import { t } from '@/i18n'
import { useOverlayStack } from '@/composables/useOverlayStack'
import DrawerBody from '@/components/DrawerBody.vue'

defineProps<{ title: string; size?: 'sm' | 'md' | 'lg' | 'xl' }>()
const emit = defineEmits<{ close: [], file: [File] }>()
const { state } = useStore()
const root = ref<HTMLElement | null>(null)
const active = ref(true)
function close() {
  active.value = false
  emit('close')
}
function drop(event: DragEvent) {
  const file = event.dataTransfer?.files[0]
  if (file) emit('file', file)
}
useOverlayStack({ active, getContainer: () => root.value, onEscape: close, lockBackground: true })
onMounted(() => root.value?.focus())
</script>

<template>
  <Teleport to="body">
    <Transition name="scrim" appear>
      <div :class="{ notifying: !!state.toast }" class="dialog-backdrop fixed inset-0 z-[55] grid place-items-center bg-black/50 backdrop-blur-sm"
           @click.self="close" @dragover.prevent @drop.prevent="drop">
        <section ref="root" role="dialog" aria-modal="true" :aria-label="title" tabindex="-1"
                 :data-size="size || 'md'" class="modal-panel flex flex-col overflow-hidden rounded-xl border border-emerald-500/20 bg-background text-foreground shadow-2xl outline-none">
          <slot name="header"><header class="flex shrink-0 items-center gap-3 border-b border-border bg-gradient-to-b from-emerald-500/10 px-4 py-2">
            <h2 class="m-0 min-w-0 flex-1 text-base font-semibold">{{ title }}</h2>
            <slot name="header-extra" />
            <button type="button" class="size-11 rounded-md hover:bg-muted" :aria-label="t.common.close" @click="close">✕</button>
          </header></slot>
          <slot name="tabs" />
          <DrawerBody><slot /></DrawerBody>
          <slot name="footer" />
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
@media (max-width: 1720px) {
  .dialog-backdrop.notifying { padding-top: min(25dvh, 138px); }
  .dialog-backdrop.notifying .modal-panel { max-height: calc(100dvh - min(25dvh, 138px) - 16px); }
}
.modal-panel :deep(header) { flex-shrink: 0; }
.modal-panel :deep(footer) { flex-shrink: 0; }
@media (max-width: 639px), (pointer: coarse) {
  .modal-panel :deep(button:not([role=switch])) { min-width: 44px; min-height: 44px; }
}
@media (max-height: 480px) {
  .modal-panel :deep(header) { padding-block: 4px; }
  .modal-panel :deep(.dh__sub) { display: none; }
}
.modal-panel { width: min(var(--dialog-width, 680px), 100vw - 2rem); overflow-wrap: anywhere; max-height: 90vh; max-height: 90dvh; }
[data-size="sm"] { --dialog-width: 520px; }
[data-size="lg"] { --dialog-width: 840px; }
[data-size="xl"] { --dialog-width: 980px; height: 90dvh; }
@media (max-width: 639px) {
  .modal-panel { padding-block: env(safe-area-inset-top) env(safe-area-inset-bottom); width: calc(100vw - 12px - env(safe-area-inset-left) - env(safe-area-inset-right)); max-height: calc(100dvh - 16px); }
}
</style>
