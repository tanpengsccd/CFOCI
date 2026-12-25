<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, inject } from 'vue'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import ModalDialog from './ModalDialog.vue'

const { closeDrawer } = useStore()
const retryAsyncModal = inject<(() => void) | null>('cfoci-async-modal-retry', null)
const isEn = computed(() => locale.value === 'en')
</script>

<template>
  <ModalDialog
    size="sm"
    :title="isEn ? 'Failed to load dialog' : '弹窗加载失败'"
    @close="closeDrawer()"
  >
    <div class="space-y-3 p-5" data-async-modal-error role="alert">
      <div class="flex items-start gap-2.5 rounded-xl border border-destructive/35 bg-destructive/10 p-3.5 text-xs text-destructive">
        <Icon icon="tabler:alert-triangle" width="16" height="16" class="mt-0.5 shrink-0" />
        <p class="m-0 leading-5">
          {{ isEn
            ? 'Network hiccup or a freshly deployed version prevented loading this dialog chunk. Retry or refresh the page.'
            : '网络波动或版本刚更新导致弹窗组件加载失败，请点击重试或刷新页面。' }}
        </p>
      </div>
    </div>
    <template #footer>
      <footer class="flex justify-end gap-2 border-t border-border px-5 py-3">
        <button type="button" class="btn btn--sm" @click="closeDrawer()">
          {{ t.common.close }}
        </button>
        <button
          v-if="retryAsyncModal"
          type="button"
          class="btn btn--sm btn--primary"
          data-async-modal-retry
          @click="retryAsyncModal()"
        >
          <Icon icon="tabler:refresh" width="14" height="14" />
          <span>{{ isEn ? 'Retry' : '重新加载' }}</span>
        </button>
      </footer>
    </template>
  </ModalDialog>
</template>
