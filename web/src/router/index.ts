import { createRouter, createWebHashHistory } from 'vue-router'
import { watch } from 'vue'
import { useStore } from '@/store'
import { locale, t } from '@/i18n'
import { resolveBreadcrumbs, resolveDocumentTitle } from '@/lib/navigation'

/** hash 路由：Go 单二进制内嵌静态资源时无需服务端 rewrite */
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/overview' },
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue'), meta: { bare: true } },
    { path: '/overview', name: 'overview', component: () => import('@/views/OverviewView.vue') },
    { path: '/accounts', name: 'accounts', component: () => import('@/views/AccountsView.vue') },
    { path: '/instances', name: 'instances', component: () => import('@/views/InstancesView.vue') },
    { path: '/network', name: 'network', component: () => import('@/views/NetworkView.vue') },
    { path: '/jobs', name: 'jobs', component: () => import('@/views/JobsView.vue') },
    { path: '/hunt', name: 'hunt', component: () => import('@/views/HuntView.vue') },
    { path: '/capacity', name: 'capacity', component: () => import('@/views/CapacityView.vue') },
    { path: '/storage', name: 'storage', component: () => import('@/views/StorageView.vue') },
    { path: '/resources', name: 'resources', component: () => import('@/views/ResourcesView.vue') },
    { path: '/billing', name: 'billing', component: () => import('@/views/BillingView.vue') },
    { path: '/proxies', name: 'proxies', component: () => import('@/views/ProxiesView.vue') },
    // 保留 /notifications 兼容深链，统一重定向至三级设置子域 /settings?section=notify
    { path: '/notifications', redirect: { path: '/settings', query: { section: 'notify' } } },
    { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue') },
    // Wave 2–4 规划就绪视图（零死链、零白屏）
    { path: '/automation/ip-rotate', name: 'ip-rotate', component: () => import('@/views/IpRotateView.vue') },
    { path: '/terminal', name: 'terminal', component: () => import('@/views/TerminalView.vue') },
    { path: '/api-mcp', name: 'api-mcp', component: () => import('@/views/ApiMcpView.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/overview' }
  ]
})

let probed = false
let lastProbeAt = 0

export function resetAuthProbe(): void {
  probed = false
  lastProbeAt = 0
}

router.beforeEach(async (to) => {
  const store = useStore()
  const shouldReprobeLogin =
    to.name === 'login' && !store.state.authed && Date.now() - lastProbeAt > 1000

  if (!probed || shouldReprobeLogin) {
    const wasAuthed = store.state.authed === true
    probed = true
    lastProbeAt = Date.now()
    await store.loadStatus()
    if (store.state.authed && !wasAuthed) {
      void store.loadAll()
      store.startLiveUpdates()
    }
  }

  if (to.name === 'login') {
    return store.state.authed ? { name: 'overview' } : true
  }
  if (store.state.authed) return true

  return { name: 'login' }
})

export function pageTitle(name: unknown): string {
  if (typeof name === 'string' && t.nav.pages[name]) return t.nav.pages[name]!
  const crumbs = resolveBreadcrumbs(
    router.currentRoute.value.path,
    router.currentRoute.value.query as Record<string, unknown>,
    locale.value
  )
  return crumbs[crumbs.length - 1]?.label ?? ''
}

function applyTitle(): void {
  const current = router.currentRoute.value
  const store = useStore()
  document.title = resolveDocumentTitle({
    name: current.name,
    path: current.path,
    query: current.query as Record<string, unknown>,
    bare: current.meta.bare === true,
    setupRequired: store.state.setupRequired,
    lang: locale.value,
    fallbackLabel: pageTitle(current.name)
  })
}

router.afterEach(() => applyTitle())
watch(locale, () => applyTitle())
watch(() => useStore().state.setupRequired, () => applyTitle())

export default router
