<script setup lang="ts">
import { computed, nextTick, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale } from '@/i18n'
import { currentSegment, infrastructure, pageSegments } from '@/lib/navigation'
import { defineTrackedAsyncView } from '@/lib/asyncView'
import { pulseTabSwitch } from '@/lib/progress'
import { prefetchSubTab } from '@/router/prefetch'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'

const route = useRoute()
const router = useRouter()
const views = {
  storage: defineTrackedAsyncView(() => import('./StorageView.vue')),
  capacity: defineTrackedAsyncView(() => import('./CapacityView.vue')),
  'ip-rotate': defineTrackedAsyncView(() => import('./IpRotateView.vue')),
  accounts: defineTrackedAsyncView(() => import('./AccountsView.vue')),
  inventory: defineTrackedAsyncView(() => import('./ResourcesView.vue')),
  traffic: defineTrackedAsyncView(() => import('./BillingView.vue')),
  jobs: defineTrackedAsyncView(() => import('./JobsView.vue'))
}
const NetworkView = defineTrackedAsyncView(() => import('./NetworkView.vue'))
const HuntView = defineTrackedAsyncView(() => import('./HuntView.vue'))

const isTaskRoute = computed(() => route.path === '/tasks' || route.path === '/hunt')
const tab = computed(() => currentSegment(route.path, route.query.tab)?.[0] || '')
const secondary = computed(() => infrastructure.some(([key]) => key === tab.value))
const content = computed(() =>
  views[tab.value as keyof typeof views] || (isTaskRoute.value ? HuntView : NetworkView)
)
function options(rows: typeof infrastructure) {
  return rows.map(([value, zh, en]) => ({ value, label: locale.value === 'en' ? en : zh }))
}
function select(value: unknown) {
  const nextTab = String(value)
  if (nextTab === tab.value) return
  pulseTabSwitch()
  void router.push({ path: route.path, query: { tab: nextTab } })
}
function onHoverTab(value: unknown) {
  prefetchSubTab(route.path, String(value))
}
watch(secondary, async open => {
  if (open) {
    await nextTick()
    document.querySelector('[data-setting-id="network-structure"]')?.scrollIntoView({ block: 'nearest' })
  }
}, { immediate: true })
</script>

<template>
  <div class="min-w-0" :class="{ network: route.path === '/network' }">
    <div class="page !pb-0">
      <SegmentedControl
        class="segments"
        wrap
        :model-value="tab"
        :options="options(pageSegments[route.path] || [])"
        :aria-label="locale === 'en' ? 'Workspace' : '功能分段'"
        @hover-option="onHoverTab"
        @update:model-value="select"
      />
    </div>
    <component :is="content" v-if="!secondary" />
    <div v-if="route.path === '/network'" class="page !pt-2">
      <CollapsibleSection
        id="network-structure"
        :open="secondary"
        :title="locale === 'en' ? 'Network structure (VCN · Subnets · IPv6)' : '基础网络结构（VCN · 子网 · IPv6 前缀）'"
        @update:open="select($event ? 'vcn' : 'rules')"
      >
        <SegmentedControl
          wrap
          :model-value="tab"
          :options="options(infrastructure)"
          aria-label="VCN / IPv6"
          @hover-option="onHoverTab"
          @update:model-value="select"
        />
        <NetworkView v-if="secondary" />
      </CollapsibleSection>
    </div>
  </div>
</template>

<style scoped>
.network > :deep(.page:not(:last-child)) { padding-bottom: 12px; }
.network :deep(.fold .page) { padding: 0; }
@media (max-width: 639px) {
  .segments { display: grid; width: 100%; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .segments :deep(button) { height: auto; min-height: 44px; white-space: normal; padding: 6px; }
}
</style>
