<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import { locale } from '@/i18n'
import { pendingRoute, routeLoading } from '@/router/loading'
import { globalProgressActive, globalProgressFinishing } from '@/lib/progress'
import { resolveOptimisticBreadcrumbs } from '@/lib/navigation'
import { useStore } from '@/store'
import { secondaryAuthState } from '@/store/secondaryAuth'
import AppSidebar from '@/components/AppSidebar.vue'
import AppTopBar from '@/components/AppTopBar.vue'
import BrandMark from '@/components/BrandMark.vue'
import DrawerHost from '@/components/DrawerHost.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import AsyncPageSkeleton from '@/components/cfsmx/AsyncPageSkeleton.vue'
import BottomStack from '@/components/cfsmx/BottomStack.vue'

const CommandPalette = defineAsyncComponent(() => import('@/components/CommandPalette.vue'))
const DangerConfirmModal = defineAsyncComponent(() => import('@/components/cfsmx/DangerConfirmModal.vue'))
const SecondaryPasswordModal = defineAsyncComponent(() => import('@/components/cfsmx/SecondaryPasswordModal.vue'))
const DangerTotpPrompt = defineAsyncComponent(() => import('@/components/DangerTotpPrompt.vue'))

const DemoBanner = import.meta.env.VITE_DEMO === 'true'
  ? defineAsyncComponent(() => import('@/demo/DemoBanner.vue'))
  : null

const route = useRoute()
const { state } = useStore()
const bare = computed(() => route.meta.bare === true)
/**
 * 鉴权结果尚未返回（state.authed === null）或尚未放行（state.authed !== true）且非公开页时，
 * 绝不提前渲染侧栏、顶栏与空白 <main>，杜绝冷启动闪壳白屏。
 */
const authPending = computed(() => !bare.value && state.authed !== true)
const isEn = computed(() => locale.value === 'en')

/** 跨主路径切换且新路由分包尚在下载期间，立刻展示目标页标题与等结构骨架，绝不白屏或卡死旧页 */
const showRouteSkeleton = computed(() => {
  if (!routeLoading.value) return false
  if (!pendingRoute.value) return false
  return pendingRoute.value.path !== route.path
})

const pendingPageTitle = computed(() => {
  const crumbs = resolveOptimisticBreadcrumbs(
    { path: route.path, query: route.query as Record<string, unknown> },
    pendingRoute.value,
    locale.value
  )
  return crumbs[crumbs.length - 1]?.label ?? ''
})

function onPaletteShortcut(e: KeyboardEvent) {
  if (bare.value || authPending.value || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    const target = e.target as HTMLElement | null
    if (!state.paletteOpen && (target?.closest('input,textarea,select,[contenteditable=true]') || document.querySelector('[aria-modal="true"]'))) {
      return
    }
    e.preventDefault()
    state.paletteOpen = !state.paletteOpen
  }
}

onMounted(() => window.addEventListener('keydown', onPaletteShortcut))
onUnmounted(() => window.removeEventListener('keydown', onPaletteShortcut))
</script>

<template>
  <LoadingBar
    mode="global"
    :active="globalProgressActive"
    :finishing="globalProgressFinishing"
    data-route-loading-bar
    data-global-progress
  />

  <div v-if="bare" class="bare-shell emerald-ambient">
    <component :is="DemoBanner" v-if="DemoBanner" />
    <RouterView />
    <BottomStack />
  </div>

  <!-- 冷启动鉴权探测期：居中轻量品牌启动骨架，杜绝未鉴权闪现已登录侧栏空壳 -->
  <div
    v-else-if="authPending"
    data-auth-boot-shell
    role="status"
    aria-busy="true"
    class="boot-shell emerald-ambient"
  >
    <div class="boot-card">
      <span class="boot-card__logo" aria-hidden="true">
        <BrandMark :size="24" />
      </span>
      <div class="boot-card__title">CFOCI</div>
      <p class="boot-card__sub">
        {{ isEn ? 'Checking session…' : '正在验证登录会话…' }}
      </p>
      <div class="boot-card__bar" aria-hidden="true">
        <span />
      </div>
    </div>
  </div>

  <div v-else class="shell-root">
    <div class="shell emerald-ambient" data-app-shell>
      <AppSidebar />
      <div class="shell__main">
        <component :is="DemoBanner" v-if="DemoBanner" />
        <AppTopBar />
        <main class="shell__content">
          <AsyncPageSkeleton v-if="showRouteSkeleton" :title="pendingPageTitle" />
          <RouterView v-else v-slot="{ Component }">
            <component :is="Component" v-if="Component" />
            <AsyncPageSkeleton v-else :title="pendingPageTitle" />
          </RouterView>
        </main>
      </div>
    </div>

    <DrawerHost />
    <DangerConfirmModal v-if="state.confirm" />
    <SecondaryPasswordModal v-if="secondaryAuthState.request" />
    <DangerTotpPrompt v-if="state.dangerPrompt" />
    <CommandPalette v-if="state.paletteOpen" />
    <BottomStack />
  </div>
</template>

<style scoped>
.route-lbar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 95;
  margin: 0 !important;
  border-radius: 0 !important;
  pointer-events: none;
}
.bare-shell {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  height: 100%;
  overflow: hidden;
}
.boot-shell {
  display: grid;
  place-items: center;
  min-height: 100%;
  height: 100%;
  padding: 24px;
}
.boot-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  width: min(280px, 100%);
  padding: 24px 20px;
  border-radius: var(--radius-xl, 12px);
  border: 1px solid var(--border);
  background: var(--card);
  box-shadow: var(--shadow-2);
  text-align: center;
}
.boot-card__logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--accent-surface);
  color: var(--primary);
}
.boot-card__title {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--foreground);
}
.boot-card__sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted-foreground);
}
.boot-card__bar {
  width: 120px;
  height: 3px;
  border-radius: var(--radius-full);
  background: var(--muted);
  overflow: hidden;
}
.boot-card__bar > span {
  display: block;
  height: 100%;
  width: 42%;
  background: var(--primary);
  animation: indeterminate 1.4s var(--ease-standard) infinite;
}
.shell-root {
  height: 100%;
  overflow: hidden;
}
.shell {
  display: flex;
  height: 100%;
  overflow: hidden;
}
.shell__main {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
}
.shell__content {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow-y: auto;
  overflow-x: clip;
  -webkit-overflow-scrolling: touch;
}
</style>
