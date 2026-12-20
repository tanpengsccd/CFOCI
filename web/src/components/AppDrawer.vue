<script setup lang="ts">
/**
 * 兼容层：将所有既有 Drawer 统一升级为 CFSMX 单层右侧 Sheet（480–640px，退场即刻释放 inert）。
 */
import OverlayDrawer from '@/components/cfsmx/OverlayDrawer.vue'

withDefaults(defineProps<{ width?: 'narrow' | 'wide'; ariaLabel?: string }>(), {
  width: 'wide',
  ariaLabel: 'Details panel'
})
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <OverlayDrawer :width="width" :aria-label="ariaLabel" @close="emit('close')">
    <slot />
  </OverlayDrawer>
</template>
