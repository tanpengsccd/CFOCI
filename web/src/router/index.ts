import { createRouter, createWebHashHistory } from 'vue-router'
import { watch } from 'vue'
import { useStore } from '@/store'
import { locale, t } from '@/i18n'
import { sectionAliases, resolveBreadcrumbs, resolveDocumentTitle } from '@/lib/navigation'
import { routeLoading } from './loading'

export { routeLoading }

/** hash 路由：适配 Cloudflare Workers Assets 与静态托管，无需额外服务端 rewrite */
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    // v3 默认首页：账号优先工作台 ↔ 跨账号实例平铺表（同步保留 /overview 兼容别名）
    { path: '/', name: 'workspace', alias: '/overview', component: () => import('@/views/AccountWorkbenchView.vue') },
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue'), meta: { bare: true } },

    // v3 主导航 5 项其余 4 项
    { path: '/tasks', name: 'tasks', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/api-mcp', name: 'api-mcp', component: () => import('@/views/ApiMcpView.vue') },
    { path: '/notifications', name: 'notifications', component: () => import('@/views/NotificationsHubView.vue') },
    { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue') },

    // v2 全量路由 100% 兼容无 404
    { path: '/accounts', name: 'accounts', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/instances', name: 'instances', component: () => import('@/views/InstancesView.vue') },
    { path: '/network', name: 'network', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/hunt', name: 'hunt', component: () => import('@/views/WorkspaceView.vue') },
    { path: '/jobs', redirect: to => ({ path: '/settings', query: { ...to.query, section: 'maintenance', focus: 'section-jobs' } }) },
    { path: '/audit', redirect: to => ({ path: '/settings', query: { ...to.query, section: 'maintenance', focus: 'section-audit' } }) },
    { path: '/capacity', redirect: to => ({ path: '/hunt', query: { ...to.query, tab: 'capacity' } }) },
    { path: '/storage', redirect: to => ({ path: '/network', query: { ...to.query, tab: 'storage' } }) },
    { path: '/quotas', redirect: to => ({ path: '/accounts', query: { ...to.query, tab: 'inventory' } }) },
    { path: '/resources', redirect: to => ({ path: '/accounts', query: { ...to.query, tab: 'inventory' } }) },
    { path: '/billing', redirect: to => ({ path: '/accounts', query: { ...to.query, tab: 'traffic' } }) },
    { path: '/ip-rotate', redirect: to => ({ path: '/hunt', query: { ...to.query, tab: 'ip-rotate' } }) },
    { path: '/automation/ip-rotate', redirect: to => ({ path: '/hunt', query: { ...to.query, tab: 'ip-rotate' } }) },
    { path: '/rescue', redirect: to => ({ path: '/instances', query: { ...to.query, tab: 'console' } }) },
    { path: '/terminal', redirect: to => ({ path: '/instances', query: { ...to.query, tab: 'console' } }) },
    { path: '/iam', redirect: to => ({ path: '/accounts', query: { ...to.query, tab: 'accounts' } }) },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

let probed = false
let lastProbeAt = 0

export function resetAuthProbe(): void {
  probed = false
  lastProbeAt = 0
}

router.beforeEach(async (to) => {
  routeLoading.value = true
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
    return store.state.authed ? { path: '/' } : true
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

router.afterEach(() => {
  routeLoading.value = false
  applyTitle()
})
router.onError(() => {
  routeLoading.value = false
})
watch(locale, () => applyTitle())
watch(() => useStore().state.setupRequired, () => applyTitle())

export default router
