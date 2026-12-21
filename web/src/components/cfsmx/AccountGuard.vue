<script setup lang="ts">
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import LockedControlGuard from './LockedControlGuard.vue'
const { state, openDrawer } = useStore()
</script>

<template>
  <LockedControlGuard :block="false" :locked="!state.accounts.some(a => a.status === 'ok')"
    :reason="locale === 'en' ? 'A verified OCI account is required.' : '需要已通过认证的 OCI 账号。'"
    :action-label="t.accountsPage.addAccount" :action="() => openDrawer({ kind: 'add-account' })">
    <slot />
  </LockedControlGuard>
</template>
