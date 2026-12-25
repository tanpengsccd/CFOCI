<script setup lang="ts">
import { computed } from 'vue'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import ModalDialog from './ModalDialog.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'

const { closeDrawer } = useStore()
const isEn = computed(() => locale.value === 'en')
</script>

<template>
  <ModalDialog
    size="md"
    :title="isEn ? 'Loading dialog…' : '正在加载面板…'"
    @close="closeDrawer()"
  >
    <div class="space-y-4 p-5" data-async-modal-loading role="status" aria-busy="true">
      <LoadingBar :active="true" class="!m-0" />
      <p class="m-0 text-xs text-muted-foreground">
        {{ isEn ? 'Fetching panel module, please wait…' : '正在加载弹窗模块，请稍候…' }}
      </p>
      <SkeletonRows :rows="4" />
    </div>
    <template #footer>
      <footer class="flex justify-end border-t border-border px-5 py-3">
        <button type="button" class="btn btn--sm" @click="closeDrawer()">
          {{ t.common.cancel }}
        </button>
      </footer>
    </template>
  </ModalDialog>
</template>
