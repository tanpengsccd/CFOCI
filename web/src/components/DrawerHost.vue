<script setup lang="ts">
import { defineAsyncComponent, provide, ref, type Component } from 'vue'
import { useStore } from '@/store'
import AsyncModalLoading from '@/components/cfsmx/AsyncModalLoading.vue'
import AsyncModalError from '@/components/cfsmx/AsyncModalError.vue'

function makeAsyncModal(loader: () => Promise<{ default: Component }>) {
  return defineAsyncComponent({
    loader,
    loadingComponent: AsyncModalLoading,
    errorComponent: AsyncModalError,
    delay: 120,
    timeout: 20_000
  })
}

const InstanceDrawer = makeAsyncModal(() => import('@/views/drawers/InstanceDrawer.vue'))
const AccountDrawer = makeAsyncModal(() => import('@/views/drawers/AccountDrawer.vue'))
const AddAccountDrawer = makeAsyncModal(() => import('@/views/drawers/AddAccountDrawer.vue'))
const CreateInstanceDrawer = makeAsyncModal(() => import('@/views/drawers/CreateInstanceDrawer.vue'))
const FirewallRulesModal = makeAsyncModal(() => import('@/components/modals/FirewallRulesModal.vue'))

const { state } = useStore()
const retrySeq = ref(0)

provide('cfoci-async-modal-retry', () => {
  retrySeq.value++
})
</script>

<template>
  <!-- key 必须带上 id 与 retrySeq，防止同类居中弹窗原地复用残留状态并支持失败后一键重载 -->
  <template v-if="state.drawer">
    <InstanceDrawer
      v-if="state.drawer.kind === 'instance'"
      :key="`instance:${state.drawer.id}:${retrySeq}`"
      :id="state.drawer.id"
      :tab="state.drawer.tab"
    />
    <AccountDrawer
      v-else-if="state.drawer.kind === 'account'"
      :key="`account:${state.drawer.id}:${retrySeq}`"
      :id="state.drawer.id"
      :tab="state.drawer.tab"
    />
    <AddAccountDrawer
      v-else-if="state.drawer.kind === 'add-account'"
      :key="`add-account:${retrySeq}`"
    />
    <CreateInstanceDrawer
      v-else-if="state.drawer.kind === 'create-instance'"
      :key="`create:${state.drawer.accountId || ''}:${state.drawer.defaultMode || 'now'}:${retrySeq}`"
    />
    <FirewallRulesModal
      v-else-if="state.drawer.kind === 'firewall'"
      :key="`firewall:${state.drawer.instanceId}:${retrySeq}`"
      :request="state.drawer"
    />
  </template>
</template>
