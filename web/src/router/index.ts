import { createRouter, createWebHashHistory } from 'vue-router'
import { watch } from 'vue'
import { useStore } from '@/store'
import { locale, t } from '@/i18n'
import { sectionAliases, resolveBreadcrumbs, resolveDocumentTitle } from '@/lib/navigation'

/** hash 路由：适配 Cloudflare Workers Assets 与静态托管，无需额外服务端 rewrite */
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/overview' },
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue'), meta: { bare: true } },
    { path: '/overview', name: 'overview', component: () => import('@/views/OverviewView.vue') },
    { path: '/accounts', name: 'accounts', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/instances', name: 'instances', component: () => import('@/views/InstancesView.vue') },
    { path: '/network', name: 'network', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/jobs', redirect: to => ({ path: '/settings', query: { ...to.query, section: 'jobs' } }) },
    { path: '/hunt', name: 'hunt', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/capacity', redirect: to => ({ path: '/hunt', query: { ...to.query, tab: 'capacity' } }) },
    { path: '/storage', redirect: to => ({ path: '/network', query: { ...to.query, tab: 'storage' } }) },
    { path: '/resources', redirect: to => ({ path: '/accounts', query: { ...to.query, tab: 'inventory' } }) },
    { path: '/billing', redirect: to => ({ path: '/accounts', query: { ...to.query, tab: 'traffic' } }) },
    // 保留 /notifications 兼容深链，统一重定向至三级设置子域 /settings?section=notify
    { path: '/notifications', redirect: to => ({ path: '/settings', query: { ...to.query, section: 'notify' } }) },
    { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue') },
    // Wave 2–4 规划就绪视图（零死链、零白屏）
    { path: '/automation/ip-rotate', redirect: to => ({ path: '/hunt', query: { ...to.query, tab: 'ip-rotate' } }) },
    { path: '/terminal', redirect: to => ({ path: '/instances', query: { ...to.query, tab: 'console' } }) },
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
  const key = String(to.query.section)
  if (to.path === '/settings' && Object.hasOwn(sectionAliases, key)) {
    return { path: to.path, query: { ...to.query, section: sectionAliases[key], focus: to.query.focus || 'section-' + key }, replace: true }
  }
  if (to.path === '/network' && ['publicIp', 'reservedIp'].includes(String(to.query.tab))) {
    return { path: to.path, query: { ...to.query, tab: 'ip', ip: to.query.tab }, replace: true }
  }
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
