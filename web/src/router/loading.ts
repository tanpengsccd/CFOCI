import { ref } from 'vue'

export interface PendingRouteSnapshot {
  path: string
  query: Record<string, unknown>
  name?: unknown
}

/** 全局路由切换进度条状态（供 router、progress 与 App.vue 共享，避免循环依赖） */
export const routeLoading = ref(false)

/** 0ms 乐观导航目标路由快照：在 router.beforeEach 同步写入，afterEach / onError 清空 */
export const pendingRoute = ref<PendingRouteSnapshot | null>(null)

export function setPendingRoute(next: PendingRouteSnapshot | null): void {
  pendingRoute.value = next
}

export function clearPendingRoute(): void {
  pendingRoute.value = null
}
