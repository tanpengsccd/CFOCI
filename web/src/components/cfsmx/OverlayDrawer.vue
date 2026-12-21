<script setup lang="ts">
/**
 * 单层右侧 Sheet（480–640px，移动全宽）：
 * - 经 useOverlayStack 管理 LIFO Escape、焦点陷阱与背景 inert
 * - 退场时立即释放背景 inert 与滚动锁，杜绝弹窗叠弹窗双遮罩
 */
import { ref } from 'vue'
import { useOverlayStack } from '@/composables/useOverlayStack'

const props = withDefaults(defineProps<{
  width?: 'narrow' | 'wide'
  ariaLabel?: string
}>(), {
  width: 'wide',
  ariaLabel: 'Details panel'
})

const emit = defineEmits<{ close: [] }>()
const root = ref<HTMLElement | null>(null)
const active = ref(true)

function handleClose() {
  active.value = false
  emit('close')
}

useOverlayStack({
  active,
  getContainer: () => root.value,
  onEscape: handleClose,
  trapFocus: true,
  lockBackground: true,
  placement: 'right-drawer'
})
</script>

<template>
  <Teleport to="body">
    <Transition name="scrim" appear>
      <div
        class="fixed inset-0 z-[54] bg-black/45 backdrop-blur-[2px]"
        style="-webkit-backdrop-filter: blur(2px)"
        @click="handleClose"
      />
    </Transition>
    <Transition name="drawer" appear>
      <aside
        ref="root"
        role="dialog"
        aria-modal="true"
        :aria-label="ariaLabel"
        class="cf-sheet fixed inset-y-0 right-0 z-[55] flex flex-col border-l border-border bg-popover text-popover-foreground shadow-2xl"
        :class="props.width === 'narrow' ? 'cf-sheet--narrow' : 'cf-sheet--wide'"
      >
        <slot />
      </aside>
    </Transition>
  </Teleport>
</template>

<style scoped>
.cf-sheet {
  width: min(640px, 100vw);
}
.cf-sheet--narrow {
  width: min(500px, 100vw);
}
@media (max-width: 1279px) {
  .cf-sheet, .cf-sheet--narrow {
    width: min(480px, 100vw);
  }
}
@media (max-width: 767px) {
  .cf-sheet, .cf-sheet--narrow {
    width: 100vw;
  }
}
</style>
