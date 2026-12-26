/**
 * 路由与页内子标签 JS 分包预热器（悬停/聚焦预加载，绝不发任何业务 API）：
 * - 按去重键避免重复触发动态 import()
 * - 显著降低慢网下首次点击菜单或子标签的分包下载白屏时间
 */

const prefetchedKeys = new Set<string>()

const ROUTE_LOADERS: Record<string, () => Promise<unknown>> = {
  '/': () => import('@/views/AccountWorkbenchView.vue'),
  '/overview': () => import('@/views/AccountWorkbenchView.vue'),
  '/tasks': () => import('@/views/WorkspaceView.vue'),
  '/hunt': () => import('@/views/WorkspaceView.vue'),
  '/accounts': () => import('@/views/WorkspaceView.vue'),
  '/network': () => import('@/views/WorkspaceView.vue'),
  '/instances': () => import('@/views/InstancesView.vue'),
  '/api-mcp': () => import('@/views/ApiMcpView.vue'),
  '/notifications': () => import('@/views/NotificationsHubView.vue'),
  '/settings': () => import('@/views/SettingsView.vue')
}

const SUB_TAB_LOADERS: Record<string, () => Promise<unknown>> = {
  '/tasks:hunt': () => import('@/views/HuntView.vue'),
  '/tasks:ip-rotate': () => import('@/views/IpRotateView.vue'),
  '/tasks:resize': () => import('@/views/HuntView.vue'),
  '/tasks:capacity': () => import('@/views/CapacityView.vue'),
  '/tasks:jobs': () => import('@/views/JobsView.vue'),
  '/hunt:hunt': () => import('@/views/HuntView.vue'),
  '/hunt:ip-rotate': () => import('@/views/IpRotateView.vue'),
  '/hunt:resize': () => import('@/views/HuntView.vue'),
  '/hunt:capacity': () => import('@/views/CapacityView.vue'),
  '/hunt:jobs': () => import('@/views/JobsView.vue'),
  '/accounts:accounts': () => import('@/views/AccountsView.vue'),
  '/accounts:inventory': () => import('@/views/ResourcesView.vue'),
  '/accounts:traffic': () => import('@/views/BillingView.vue'),
  '/network:rules': () => import('@/views/NetworkView.vue'),
  '/network:ip': () => import('@/views/NetworkView.vue'),
  '/network:cloudflareDns': () => import('@/views/NetworkView.vue'),
  '/network:storage': () => import('@/views/StorageView.vue'),
  '/network:vcn': () => import('@/views/NetworkView.vue'),
  '/network:subnet': () => import('@/views/NetworkView.vue'),
  '/network:ipv6': () => import('@/views/NetworkView.vue'),
  '/instances:console': () => import('@/views/TerminalView.vue'),
  '/settings:auth': () => import('@/features/settings/PasskeySettingsPanel.vue'),
  '/settings:integrations': () => import('@/features/settings/CloudflareSettingsPanel.vue'),
  '/settings:maintenance': () => import('@/features/settings/BackupRestorePanel.vue')
}

function runPrefetch(key: string, loader?: () => Promise<unknown>): void {
  if (!loader || prefetchedKeys.has(key)) return
  prefetchedKeys.add(key)
  void loader().catch(() => {
    // 预热失败时移除记录，允许后续真实点击重试
    prefetchedKeys.delete(key)
  })
}

export function prefetchRoute(path?: string): void {
  if (!path) return
  runPrefetch(`route:${path}`, ROUTE_LOADERS[path])
  // 预热 /tasks 与 /notifications 常用首屏子分包，进一步消除二次 chunk 等待
  if (path === '/tasks' || path === '/hunt') {
    runPrefetch('tab:/tasks:hunt', SUB_TAB_LOADERS['/tasks:hunt'])
  } else if (path === '/accounts') {
    runPrefetch('tab:/accounts:accounts', SUB_TAB_LOADERS['/accounts:accounts'])
  } else if (path === '/network') {
    runPrefetch('tab:/network:rules', SUB_TAB_LOADERS['/network:rules'])
  }
}

export function prefetchSubTab(path: string, tab: string): void {
  if (!path || !tab) return
  runPrefetch(`tab:${path}:${tab}`, SUB_TAB_LOADERS[`${path}:${tab}`])
}

export function resetPrefetchCacheForTesting(): void {
  prefetchedKeys.clear()
}
