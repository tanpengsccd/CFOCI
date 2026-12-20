<script setup lang="ts">
/**
 * TOTP 二维码：
 * - 纯白静音区（margin >= 4）+ color-scheme: light + isolation: isolate + data-darkreader-ignore + filter: none
 * - 固定外框尺寸，彻底消除加载后高度跳动（CLS = 0）
 */
import { t } from '@/i18n'
import { computed } from 'vue'
import qrcode from 'qrcode-generator'

const props = withDefaults(defineProps<{ value: string; size?: number; label?: string }>(), {
  size: 168,
  label: ''
})

const QUIET = 4

const qr = computed(() => {
  if (!props.value) return null
  const code = qrcode(0, 'M')
  code.addData(props.value)
  code.make()

  const n = code.getModuleCount()
  let d = ''
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (code.isDark(r, c)) d += `M${c + QUIET} ${r + QUIET}h1v1h-1z`
    }
  }
  return { d, span: n + QUIET * 2 }
})
</script>

<template>
  <div
    class="qr-frame"
    data-darkreader-ignore
    :style="{ width: `${size + 16}px`, height: `${size + 16}px` }"
  >
    <svg
      v-if="qr"
      class="qr"
      data-darkreader-ignore
      :width="size"
      :height="size"
      :viewBox="`0 0 ${qr.span} ${qr.span}`"
      shape-rendering="crispEdges"
      role="img"
      :aria-label="label || t.ui.qrLabel"
    >
      <rect :width="qr.span" :height="qr.span" fill="#ffffff" />
      <path :d="qr.d" fill="#000000" />
    </svg>
    <div v-else class="qr-placeholder" :style="{ width: `${size}px`, height: `${size}px` }" aria-busy="true" />
  </div>
</template>

<style scoped>
.qr-frame {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: #ffffff !important;
  color-scheme: light !important;
  isolation: isolate;
  filter: none !important;
  flex-shrink: 0;
}
.qr {
  display: block;
  background: #ffffff !important;
  filter: none !important;
}
.qr-placeholder {
  border-radius: var(--radius-sm);
  background: #f1f5f9;
}
</style>
