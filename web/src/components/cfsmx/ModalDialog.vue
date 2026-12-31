<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { onMounted, ref } from 'vue'
import { t } from '@/i18n'
import { useOverlayStack } from '@/composables/useOverlayStack'
import DrawerBody from '@/components/DrawerBody.vue'

const props = defineProps<{ title: string; size?: 'sm' | 'md' | 'lg' | 'xl' }>()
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
useOverlayStack({ active, getContainer: () => root.value, dialogSize: () => props.size, onEscape: close, lockBackground: true })
onMounted(() => root.value?.focus())
</script>

<template>
  <Teleport to="body">
    <Transition name="scrim" appear>
      <div class="dialog-backdrop fixed inset-0 z-[55] grid place-items-center bg-black/50 backdrop-blur-sm"
           @click.self="close" @dragover.prevent @drop.prevent="drop">
        <section ref="root" role="dialog" aria-modal="true" :aria-label="title" tabindex="-1"
                 :data-size="size || 'md'" class="modal-panel flex flex-col overflow-hidden rounded-xl border border-primary/20 bg-background text-foreground shadow-2xl outline-none">
          <slot name="header"><header class="flex shrink-0 items-center gap-3 border-b border-border bg-gradient-to-b from-primary/10 px-4 py-2">
            <h2 class="m-0 min-w-0 flex-1 text-base font-semibold">{{ title }}</h2>
            <slot name="header-extra" />
            <button type="button" class="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground" :aria-label="t.common.close" @click="close">
              <Icon icon="tabler:x" width="16" height="16" />
            </button>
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
.modal-panel :deep(header) { flex-shrink: 0; }
.modal-panel :deep(footer) { flex-shrink: 0; }
@media (max-width: 639px), (pointer: coarse) {
  .modal-panel :deep(button:where(:not([role=switch]):not(.mk__btn))) { min-width: 44px; min-height: 44px; }
}
.modal-panel { width: min(var(--dialog-width, 680px), 100vw - 2rem); overflow-wrap: anywhere; max-height: 90vh; max-height: 90dvh; }
[data-size="sm"] { --dialog-width: 520px; }
[data-size="lg"] { --dialog-width: 840px; }
[data-size="xl"] { --dialog-width: 980px; height: 90vh; height: 90dvh; }
/* 1024–1419px 桌面区间（含 1280×800）为 xl 弹窗底部保留 48px 安全带，供紧凑 Toast 零重叠停靠 */
@media (min-width: 1024px) and (max-width: 1419px) and (min-height: 600px) {
  [data-size="xl"] {
    height: min(88vh, calc(100vh - 96px));
    height: min(88dvh, calc(100dvh - 96px));
  }
}
/* 1024–1271px 窄桌面区间（如 1024×768 / 1150×800）为 lg(840px) 弹窗底部同样保留 48px 安全带 */
@media (min-width: 1024px) and (max-width: 1271px) and (min-height: 600px) {
  [data-size="lg"] {
    max-height: min(88vh, calc(100vh - 96px));
    max-height: min(88dvh, calc(100dvh - 96px));
  }
}
@media (max-width: 639px) {
  .modal-panel { padding-block: env(safe-area-inset-top) env(safe-area-inset-bottom); width: calc(100vw - 12px - env(safe-area-inset-left) - env(safe-area-inset-right)); max-height: calc(100vh - 16px); max-height: calc(100dvh - 16px); }
}
/* 横屏矮视口（如 844×390）：极限压缩外边距与自定义头底栏，保障正文区 >= 70% 视口高度 */
@media (max-height: 500px) {
  .dialog-backdrop { padding: 4px 8px; }
  .modal-panel {
    width: min(var(--dialog-width, 680px), calc(100vw - 16px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    max-height: calc(100vh - 8px);
    max-height: calc(100dvh - 8px);
    padding-block: 0;
  }
  [data-size="xl"] {
    height: calc(100vh - 8px);
    height: calc(100dvh - 8px);
  }
  .modal-panel :deep(header) { padding-block: 4px; }
  .modal-panel :deep(header.dh) { padding-block: 0; }
  .modal-panel :deep(.fw-head),
  .modal-panel :deep(.ci-head) {
    padding: 6px 14px;
    align-items: center;
  }
  .modal-panel :deep(.fw-foot),
  .modal-panel :deep(.ci-foot) {
    padding: 6px 14px;
  }
  .modal-panel :deep(.dh__sub),
  .modal-panel :deep(.fw-head__sub),
  .modal-panel :deep(.ci-head__sub) {
    display: none;
  }
  .modal-panel :deep(.dh button),
  .modal-panel :deep(.tabs button),
  .modal-panel :deep(.fw-head button),
  .modal-panel :deep(.ci-head button),
  .modal-panel :deep(.fw-foot button),
  .modal-panel :deep(.ci-foot button) {
    min-width: 0;
    min-height: 0;
    height: 32px;
  }
}
@media (max-height: 500px) and (pointer: coarse) {
  .modal-panel :deep(.dh button),
  .modal-panel :deep(.fw-head button),
  .modal-panel :deep(.ci-head button),
  .modal-panel :deep(.fw-foot button),
  .modal-panel :deep(.ci-foot button) {
    min-width: 36px;
    min-height: 36px;
    height: 36px;
  }
  .modal-panel :deep(.tabs button) { min-width: 44px; min-height: 36px; }
}
</style>
