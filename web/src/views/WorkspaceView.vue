<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale } from '@/i18n'
import { currentSegment, infrastructure, pageSegments } from '@/lib/navigation'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'

const route = useRoute()
const router = useRouter()
const views = {
  storage: defineAsyncComponent(() => import('./StorageView.vue')),
  capacity: defineAsyncComponent(() => import('./CapacityView.vue')),
  'ip-rotate': defineAsyncComponent(() => import('./IpRotateView.vue')),
  accounts: defineAsyncComponent(() => import('./AccountsView.vue')),
  inventory: defineAsyncComponent(() => import('./ResourcesView.vue')),
  traffic: defineAsyncComponent(() => import('./BillingView.vue')),
  jobs: defineAsyncComponent(() => import('./JobsView.vue'))
}
const NetworkView = defineAsyncComponent(() => import('./NetworkView.vue'))
const HuntView = defineAsyncComponent(() => import('./HuntView.vue'))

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
  void router.push({ path: route.path, query: { tab: String(value) } })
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
      <SegmentedControl class="segments" wrap :model-value="tab" :options="options(pageSegments[route.path] || [])"
        :aria-label="locale === 'en' ? 'Workspace' : '功能分段'" @update:model-value="select" />
    </div>
    <component :is="content" v-if="!secondary" />
    <div v-if="route.path === '/network'" class="page !pt-2">
      <CollapsibleSection id="network-structure" :open="secondary" @update:open="select($event ? 'vcn' : 'rules')"
        :title="locale === 'en' ? 'Network structure (VCN · Subnets · IPv6)' : '基础网络结构（VCN · 子网 · IPv6 前缀）'">
        <SegmentedControl wrap :model-value="tab" :options="options(infrastructure)" aria-label="VCN / IPv6" @update:model-value="select" />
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
