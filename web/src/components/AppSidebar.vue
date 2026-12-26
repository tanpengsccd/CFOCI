<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import {
  NAV_TREE,
  isNavNodeActive,
  type NavNode
} from '@/lib/navigation'
import { pendingRoute } from '@/router/loading'
import { prefetchRoute } from '@/router/prefetch'
import BrandMark from '@/components/BrandMark.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import { useOverlayStack } from '@/composables/useOverlayStack'
import { formatReleaseVersion, RELEASES_URL } from '@/lib/buildInfo'

const route = useRoute()
const router = useRouter()
const { state, visibleInstances, activeJobCount } = useStore()

const isEn = computed(() => locale.value === 'en')
const releaseVersion = computed(() => formatReleaseVersion(state.version))
const sidebarVersionLabel = computed(() => (releaseVersion.value ? `CFOCI ${releaseVersion.value}` : ''))
const isBetaChannel = computed(() => state.channel === 'beta')
const versionTooltip = computed(() => {
  if (!sidebarVersionLabel.value) return ''
  const parts = [sidebarVersionLabel.value]
  if (isBetaChannel.value) parts.push('Beta')
  if (state.commit) parts.push(state.commit)
  parts.push(isEn.value ? 'GitHub Releases' : '查看 GitHub Releases')
  return parts.join(' · ')
})

watch(
  () => [route.path, route.query.section],
  () => {
    state.mobileNavOpen = false
  },
  { immediate: true }
)

const activeInstanceCount = computed(
  () => visibleInstances.value.filter(i => i.state !== 'TERMINATED').length
)
const runningTaskBadgeCount = computed(
  () => state.activeHuntCount + activeJobCount.value
)

function badgeOf(key?: NavNode['badgeKey']): { count: number; live?: boolean } | null {
  if (!key) return null
  if (key === 'accounts') return state.accounts.length ? { count: state.accounts.length } : null
  if (key === 'instances') return activeInstanceCount.value ? { count: activeInstanceCount.value } : null
  if (key === 'tasks') return runningTaskBadgeCount.value ? { count: runningTaskBadgeCount.value, live: true } : null
  if (key === 'jobs') return activeJobCount.value ? { count: activeJobCount.value, live: true } : null
  return null
}

const effectiveNavPath = computed(() => pendingRoute.value?.path ?? route.path)

function isLinkActive(node: NavNode): boolean {
  return isNavNodeActive(node, effectiveNavPath.value)
}

function navigateLink(node: NavNode) {
  state.mobileNavOpen = false
  if (node.path) void router.push({ path: node.path })
}

function onHoverNav(node: NavNode) {
  if (node.path) prefetchRoute(node.path)
}

/* ---------- 移动端抽屉无障碍（inert + 焦点陷阱 + Esc 归位） ---------- */

const MOBILE_NAV_QUERY = '(max-width: 1023px)'
const isMobileNavViewport = ref(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_NAV_QUERY).matches
    : false
)
let mobileMql: MediaQueryList | null = null
let onMobileMqlChange: ((e: MediaQueryListEvent) => void) | null = null

const isMobileHidden = computed(() => isMobileNavViewport.value && !state.mobileNavOpen)
const isMobileDrawerOpen = computed(() => isMobileNavViewport.value && state.mobileNavOpen)
const sidebarRef = ref<HTMLElement | null>(null)
const isDesktopCollapsed = computed(() => state.sidebarCollapsed && !state.mobileNavOpen)

function closeMobileNav(restoreToMenu = false) {
  state.mobileNavOpen = false
  if (restoreToMenu && typeof document !== 'undefined') {
    void nextTick(() => {
      const active = document.activeElement
      if (!active || active === document.body || sidebarRef.value?.contains(active)) {
        document.querySelector<HTMLElement>('.top__menu')?.focus()
      }
    })
  }
}

function syncMobileMainInert(locked: boolean) {
  if (typeof document === 'undefined') return
  const mainEl = document.querySelector<HTMLElement>('.shell__main')
  if (mainEl) {
    if (locked) mainEl.setAttribute('inert', '')
    else mainEl.removeAttribute('inert')
  }
}

useOverlayStack({
  active: isMobileDrawerOpen,
  getContainer: () => sidebarRef.value,
  onEscape: () => closeMobileNav(true),
  trapFocus: true,
  restoreFocus: true,
  lockBackground: false
})

watch(isMobileDrawerOpen, (open) => {
  syncMobileMainInert(open)
  if (open) {
    void nextTick(() => {
      const target =
        sidebarRef.value?.querySelector<HTMLElement>('.side__close, a[href], button:not([disabled])') ??
        sidebarRef.value
      target?.focus()
    })
  }
})

onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mobileMql = window.matchMedia(MOBILE_NAV_QUERY)
    isMobileNavViewport.value = mobileMql.matches
    onMobileMqlChange = (e: MediaQueryListEvent) => {
      isMobileNavViewport.value = e.matches
      if (!e.matches && state.mobileNavOpen) state.mobileNavOpen = false
    }
    mobileMql.addEventListener('change', onMobileMqlChange)
  }
})

onBeforeUnmount(() => {
  syncMobileMainInert(false)
  if (mobileMql && onMobileMqlChange) {
    mobileMql.removeEventListener('change', onMobileMqlChange)
  }
})
</script>

<template>
  <Transition name="scrim">
    <div
      v-if="state.mobileNavOpen"
      class="side__scrim"
      aria-hidden="true"
      @click="closeMobileNav(true)"
    />
  </Transition>

  <aside
    ref="sidebarRef"
    class="side"
    :class="{ 'is-collapsed': state.sidebarCollapsed, 'is-mobile-open': state.mobileNavOpen }"
    :inert="isMobileHidden"
    :aria-hidden="isMobileHidden ? 'true' : undefined"
    :role="isMobileDrawerOpen ? 'dialog' : undefined"
    :aria-modal="isMobileDrawerOpen ? 'true' : undefined"
    :aria-label="t.nav.mainNav"
    tabindex="-1"
  >
    <!-- 品牌栏 -->
    <div class="side__brand">
      <RouterLink to="/" class="side__brand-link" @click="state.mobileNavOpen = false">
        <span class="side__logo">
          <BrandMark :size="18" />
        </span>
        <span class="side__title-wrap">
          <span class="side__name">CFOCI v3</span>
          <span class="side__sub">{{ isEn ? 'Multi-Account OCI' : '多账号工作台' }}</span>
        </span>
      </RouterLink>
      <button
        type="button"
        class="side__close"
        :aria-label="t.nav.closeMenu"
        @click="closeMobileNav(true)"
      >
        <Icon icon="tabler:x" width="18" height="18" />
      </button>
    </div>

    <!-- 极简 5 项单轴导航 -->
    <nav class="side__nav">
      <div v-for="node in NAV_TREE" :key="node.id" class="side__section">
        <FieldHelpTip
          block
          :text="isEn ? node.labelEn : node.labelZh"
          :disabled="!isDesktopCollapsed"
        >
          <button
            type="button"
            class="side__item"
            :data-nav-id="node.id"
            :class="{ 'is-active': isLinkActive(node) }"
            :aria-current="isLinkActive(node) ? 'page' : undefined"
            @mouseenter="onHoverNav(node)"
            @focus="onHoverNav(node)"
            @click="navigateLink(node)"
          >
            <Icon :icon="node.icon" width="18" height="18" class="side__icon" />
            <span class="side__label">{{ isEn ? node.labelEn : node.labelZh }}</span>
            <span
              v-if="badgeOf(node.badgeKey)"
              class="side__badge mono"
              :class="{ 'is-live': badgeOf(node.badgeKey)?.live }"
            >
              {{ badgeOf(node.badgeKey)?.count }}
            </span>
          </button>
        </FieldHelpTip>
      </div>
    </nav>

    <!-- 底栏版本通道标识与折叠按钮 -->
    <div class="side__foot">
      <FieldHelpTip
        v-if="sidebarVersionLabel"
        block
        :text="versionTooltip"
        :disabled="!isDesktopCollapsed"
      >
        <a
          :href="RELEASES_URL"
          target="_blank"
          rel="noopener noreferrer"
          class="side__ver"
          :class="{ 'is-beta': isBetaChannel }"
          data-sidebar-version
          :aria-label="versionTooltip"
        >
          <Icon
            icon="tabler:tag"
            width="16"
            height="16"
            class="side__ver-collapsed-icon"
            aria-hidden="true"
          />
          <span class="side__ver-main mono">{{ sidebarVersionLabel }}</span>
          <span
            v-if="isBetaChannel"
            class="side__ver-badge"
            data-channel-badge="beta"
          >
            Beta
          </span>
          <Icon
            icon="tabler:external-link"
            width="13"
            height="13"
            class="side__ver-ext"
            aria-hidden="true"
          />
        </a>
      </FieldHelpTip>
      <button
        type="button"
        class="side__item side__collapse-btn"
        :title="state.sidebarCollapsed ? t.nav.expand : t.nav.collapse"
        :aria-label="state.sidebarCollapsed ? t.nav.expand : t.nav.collapse"
        @click="state.sidebarCollapsed = !state.sidebarCollapsed"
      >
        <Icon
          :icon="state.sidebarCollapsed ? 'tabler:layout-sidebar-left-expand' : 'tabler:layout-sidebar-left-collapse'"
          width="18"
          height="18"
          class="side__icon"
        />
        <span class="side__label">{{ state.sidebarCollapsed ? t.nav.expand : t.nav.collapse }}</span>
      </button>
    </div>
  </aside>
</template>

<style scoped>
.side__scrim { display: none; }

.side {
  width: var(--sidebar-w);
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  background: var(--card);
  border-right: 1px solid var(--border);
  transition: width var(--dur-normal) var(--ease-standard);
  user-select: none;
}
.side.is-collapsed {
  width: var(--sidebar-w-collapsed);
}

.side__brand {
  height: var(--topbar-h);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border);
  overflow: hidden;
}
.side__brand-link {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 auto;
  color: var(--foreground);
  text-decoration: none;
}
.side__brand-link:hover { text-decoration: none; }
.side__logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  border-radius: 10px;
  background: var(--accent-surface);
  color: var(--primary);
}
.side__title-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
}
.side__name {
  font-size: 14px;
  line-height: 18px;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.side__sub {
  font-size: 12px;
  line-height: 16px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.side.is-collapsed .side__title-wrap,
.side.is-collapsed .side__label,
.side.is-collapsed .side__badge {
  display: none;
}
.side.is-collapsed .side__brand {
  justify-content: center;
  padding: 0 8px;
}
.side.is-collapsed .side__brand-link {
  justify-content: center;
}

.side__close {
  display: none;
  width: 36px;
  height: 36px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
}
.side__close:hover { background: var(--muted); color: var(--foreground); }

.side__nav {
  flex: 1 1 auto;
  min-height: 0;
  padding: 12px 10px;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.side__section {
  display: flex;
  flex-direction: column;
}
.side__item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  width: 100%;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--muted-foreground);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.side.is-collapsed .side__item {
  justify-content: center;
  padding: 0;
}
.side__item:hover {
  background: var(--muted);
  color: var(--foreground);
}
.side__item.is-active {
  background: var(--accent-surface);
  border-color: color-mix(in srgb, var(--primary) 26%, transparent);
  color: var(--accent-foreground);
  font-weight: 600;
}
.side__icon { flex: 0 0 auto; }
.side__label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.side__badge {
  min-width: 22px;
  height: 20px;
  padding: 0 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: var(--muted);
  border: 1px solid var(--border);
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 600;
}
.side__item.is-active .side__badge,
.side__badge.is-live {
  border-color: color-mix(in srgb, var(--primary) 35%, transparent);
  background: var(--card);
  color: var(--accent-foreground);
}

.side__foot {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-top: 1px solid var(--border);
}

.side__ver {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  width: 100%;
  padding: 0 10px;
  border-radius: var(--radius-md);
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 16px;
  text-decoration: none;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), transform var(--dur-press) var(--ease-out);
}
.side__ver:hover {
  background: var(--muted);
  color: var(--foreground);
  text-decoration: none;
}
.side__ver:active {
  transform: scale(0.98);
}
.side__ver:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.side__ver-collapsed-icon {
  display: none;
  flex: 0 0 auto;
}
.side__ver.is-beta .side__ver-collapsed-icon {
  color: var(--warning);
}
.side__ver-main {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.side__ver-badge {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--radius-full);
  background: var(--warning-soft);
  border: 1px solid var(--warning-soft);
  border-color: color-mix(in srgb, var(--warning) 28%, transparent);
  color: var(--warning);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
}
.side__ver-ext {
  margin-left: auto;
  flex: 0 0 auto;
  opacity: 0.7;
  transition: opacity var(--dur-fast) var(--ease-out);
}
.side__ver:hover .side__ver-ext {
  opacity: 1;
}

.side.is-collapsed .side__ver {
  justify-content: center;
  padding: 0;
}
.side.is-collapsed .side__ver-collapsed-icon {
  display: inline-flex;
}
.side.is-collapsed .side__ver-main,
.side.is-collapsed .side__ver-badge,
.side.is-collapsed .side__ver-ext {
  display: none;
}

@media (max-width: 1023px) {
  .side__scrim {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 44;
    background: var(--scrim);
    -webkit-backdrop-filter: blur(2px);
    backdrop-filter: blur(2px);
  }
  .side,
  .side.is-collapsed {
    position: fixed;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 45;
    width: min(276px, 84vw);
    transform: translateX(-100%);
    transition: transform var(--dur-normal) var(--ease-drawer);
  }
  .side.is-mobile-open {
    transform: translateX(0);
    box-shadow: var(--shadow-4);
  }
  .side.is-collapsed .side__title-wrap,
  .side.is-collapsed .side__label,
  .side.is-collapsed .side__badge {
    display: inline-flex;
  }
  .side.is-collapsed .side__brand {
    justify-content: space-between;
    padding: 0 12px;
  }
  .side.is-collapsed .side__item {
    justify-content: flex-start;
    padding: 0 10px;
  }
  .side.is-collapsed .side__ver {
    justify-content: flex-start;
    padding: 0 10px;
  }
  .side.is-collapsed .side__ver-collapsed-icon {
    display: none;
  }
  .side.is-collapsed .side__ver-main,
  .side.is-collapsed .side__ver-ext {
    display: inline-flex;
  }
  .side.is-collapsed .side__ver-badge {
    display: inline-flex;
  }
  .side__ver {
    min-height: 44px;
    font-size: 13px;
  }
  .side__close { display: inline-flex; }
  .side__collapse-btn { display: none; }
  .side__item { min-height: 44px; font-size: 14px; }
  .side__foot { padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px)); }
}
</style>
