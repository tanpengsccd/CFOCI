<script setup lang="ts">
import { defineAsyncComponent, inject, provide, ref, watch, type Component } from 'vue'
import { routeLocationKey } from 'vue-router'
import { useStore } from '@/store'
import { beginChunkLoading } from '@/lib/progress'
import AsyncModalLoading from '@/components/cfsmx/AsyncModalLoading.vue'
import AsyncModalError from '@/components/cfsmx/AsyncModalError.vue'

function makeAsyncModal(loader: () => Promise<{ default: Component }>) {
  return defineAsyncComponent({
    loader: () => {
      const done = beginChunkLoading()
      return loader().finally(done)
    },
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

const { state, closeDrawer } = useStore()
const route = inject(routeLocationKey, null)
const retrySeq = ref(0)
const openSeq = ref(0)

function queryScalar(val: unknown): string {
  if (Array.isArray(val)) return typeof val[0] === 'string' ? val[0] : ''
  return typeof val === 'string' ? val : ''
}

watch(() => state.drawer, (next, prev) => {
  if (next && next !== prev) openSeq.value++
})

/**
 * 跨路由或切换主子标签（含浏览器后退 / 直接修改 Hash）时同步关闭当前打开的弹窗，
 * 避免旧页面弹窗残留并泄漏 overlayLockCount 滚动锁；同页筛选参数（如 view/page/q）变更不误关。
 * 使用 flush: 'sync' 确保 router.push(...).then(() => openDrawer(...)) 打开的新弹窗不被延迟清掉。
 */
watch(
  () => (route ? `${route.path}|${queryScalar(route.query?.tab)}|${queryScalar(route.query?.section)}` : ''),
  (next, prev) => {
    if (prev !== undefined && next !== prev && state.drawer) {
      closeDrawer()
    }
  },
  { flush: 'sync' }
)

provide('cfoci-async-modal-retry', () => {
  retrySeq.value++
})
</script>

<template>
  <!-- key 必须带上 id、openSeq 与 retrySeq，防止关闭重开或同类弹窗原地复用残留旧状态 -->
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
      :key="`add-account:${openSeq}:${retrySeq}`"
    />
    <CreateInstanceDrawer
      v-else-if="state.drawer.kind === 'create-instance'"
      :key="`create:${state.drawer.accountId || ''}:${state.drawer.defaultMode || 'now'}:${openSeq}:${retrySeq}`"
    />
    <FirewallRulesModal
      v-else-if="state.drawer.kind === 'firewall'"
      :key="`firewall:${state.drawer.instanceId}:${openSeq}:${retrySeq}`"
      :request="state.drawer"
    />
  </template>
</template>
