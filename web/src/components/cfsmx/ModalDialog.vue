<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { t } from '@/i18n'
import { useOverlayStack } from '@/composables/useOverlayStack'
import DrawerBody from '@/components/DrawerBody.vue'

defineProps<{ title: string }>()
const emit = defineEmits<{ close: [], file: [File] }>()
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
      <div class="fixed inset-0 z-[55] grid place-items-center bg-black/50 backdrop-blur-sm"
           @click.self="close" @dragover.prevent @drop.prevent="drop">
        <section ref="root" role="dialog" aria-modal="true" :aria-label="title" tabindex="-1"
                 class="modal-panel flex flex-col overflow-hidden rounded-xl border border-emerald-500/20 bg-background text-foreground shadow-2xl outline-none">
          <header class="flex shrink-0 items-center gap-3 border-b border-border bg-gradient-to-b from-emerald-500/10 px-4 py-2">
            <h2 class="m-0 min-w-0 flex-1 text-base font-semibold">{{ title }}</h2>
            <button type="button" class="size-11 rounded-md hover:bg-muted" :aria-label="t.common.close" @click="close">✕</button>
          </header>
          <DrawerBody><slot /></DrawerBody>
          <slot name="footer" />
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.modal-panel { width: min(680px, 100vw - 24px); max-height: 90vh; max-height: 90dvh; }
@media (max-width: 480px) {
  .modal-panel { width: calc(100vw - 12px); max-height: calc(100dvh - 16px); }
}
</style>
