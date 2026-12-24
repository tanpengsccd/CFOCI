<script setup lang="ts">
import { defineAsyncComponent } from 'vue'
import { useStore } from '@/store'

const InstanceDrawer = defineAsyncComponent(() => import('@/views/drawers/InstanceDrawer.vue'))
const AccountDrawer = defineAsyncComponent(() => import('@/views/drawers/AccountDrawer.vue'))
const AddAccountDrawer = defineAsyncComponent(() => import('@/views/drawers/AddAccountDrawer.vue'))
const CreateInstanceDrawer = defineAsyncComponent(() => import('@/views/drawers/CreateInstanceDrawer.vue'))
const FirewallRulesModal = defineAsyncComponent(() => import('@/components/modals/FirewallRulesModal.vue'))

const { state } = useStore()
</script>

<template>
  <!-- key 必须带上 id，防止同类居中弹窗原地复用残留上一个实例或账号状态。 -->
  <template v-if="state.drawer">
    <InstanceDrawer v-if="state.drawer.kind === 'instance'" :key="`instance:${state.drawer.id}`"
                    :id="state.drawer.id" :tab="state.drawer.tab" />
    <AccountDrawer v-else-if="state.drawer.kind === 'account'" :key="`account:${state.drawer.id}`"
                   :id="state.drawer.id" :tab="state.drawer.tab" />
    <AddAccountDrawer v-else-if="state.drawer.kind === 'add-account'" />
    <CreateInstanceDrawer v-else-if="state.drawer.kind === 'create-instance'"
                          :key="`create:${state.drawer.accountId || ''}:${state.drawer.defaultMode || 'now'}`" />
    <FirewallRulesModal v-else-if="state.drawer.kind === 'firewall'"
                        :key="`firewall:${state.drawer.instanceId}`"
                        :request="state.drawer" />
  </template>
</template>
