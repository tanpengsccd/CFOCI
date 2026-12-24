<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { t } from '@/i18n'
defineProps<{ color: string; code: string; title: string; sub: string }>()
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <header class="dh">
    <span class="dh__bar" :style="{ background: color }" />
    <div class="dh__body">
      <div class="dh__row">
        <span class="dh__code mono" :style="{ color }">{{ code }}</span>
        <h2 class="dh__title">{{ title }}</h2>
        <slot name="badge" />
        <button type="button" class="dh__close" :aria-label="t.common.close" @click="emit('close')">
          <Icon icon="tabler:x" width="16" height="16" />
        </button>
      </div>
      <p class="dh__sub mono">{{ sub }}</p>
      <div class="dh__actions"><slot name="actions" /></div>
    </div>
  </header>
</template>

<style scoped>
.dh { flex: 0 0 auto; display: flex; border-bottom: 1px solid var(--border-subtle); }
.dh__bar { width: 4px; flex: 0 0 auto; }
.dh__body { flex: 1 1 auto; min-width: 0; padding: 18px 20px; }
.dh__row { display: flex; align-items: center; gap: 10px; }
.dh__code { font-size: 12px; font-weight: 600; padding: 2px 7px; border-radius: var(--radius-full); background: var(--bg-inset); }
.dh__title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dh__close { border: 0; background: none; color: var(--muted-foreground); cursor: pointer; font-size: 14px; }
.dh__sub { margin: 6px 0 0; font-size: 12px; color: var(--text-tertiary); word-break: break-all; }
.dh__actions { margin-top: 14px; display: flex; gap: 8px; flex-wrap: wrap; }
.dh__actions:empty { display: none; }

@media (max-width: 767px) {
  .dh__body { padding: 14px 14px 14px 16px; }
  .dh__title { font-size: 17px; line-height: 24px; }
  .dh__close {
    width: 44px; height: 44px; flex: 0 0 auto;
    display: inline-flex; align-items: center; justify-content: center;
    border-radius: var(--radius-md); font-size: 15px;
  }
  .dh__close:hover { background: var(--bg-hover); }
  .dh__actions { margin-top: 10px; }
}

@media (max-height: 500px) {
  .dh__body {
    padding: 4px 12px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dh__row {
    flex: 1 1 auto;
    min-width: 0;
    gap: 8px;
  }
  .dh__title { font-size: 15px; line-height: 22px; }
  .dh__sub { display: none; }
  .dh__actions {
    margin-top: 0;
    flex: 0 0 auto;
    flex-wrap: nowrap;
    gap: 4px;
  }
  .dh__actions :deep(.btn) {
    height: 28px;
    min-height: 28px;
    padding: 0 8px;
    font-size: 12px;
  }
  .dh__close {
    width: 32px;
    height: 32px;
    min-width: 32px;
    min-height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm);
  }
}

@media (max-height: 500px) and (pointer: coarse) {
  .dh__body {
    padding: 4px 12px;
  }
  .dh__actions {
    gap: 6px;
  }
  .dh__actions :deep(.btn) {
    position: relative;
    height: 36px;
    min-height: 36px;
    min-width: 36px;
    padding: 0 10px;
    font-size: 12px;
  }
  .dh__actions :deep(.btn)::after {
    content: '';
    position: absolute;
    inset: -4px -2px;
  }
  .dh__close {
    position: relative;
    width: 38px;
    height: 38px;
    min-width: 38px;
    min-height: 38px;
  }
  .dh__close::after {
    content: '';
    position: absolute;
    inset: -3px;
  }
}
</style>
