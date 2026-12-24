<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { formatDisplayVersion } from '@/lib/format'
import {
  NAV_TREE,
  findActiveNavContext,
  isLeafActive,
  type NavLeafItem,
  type NavNode
} from '@/lib/navigation'
import BrandMark from '@/components/BrandMark.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import { useOverlayStack } from '@/composables/useOverlayStack'

const route = useRoute()
const router = useRouter()
const { state, visibleInstances, activeJobCount } = useStore()

const isEn = computed(() => locale.value === 'en')
const expandedGroups = reactive<Record<string, boolean>>({
  settings: false
})

const activeCtx = computed(() =>
  findActiveNavContext(route.path, route.query as Record<string, unknown>)
)

// 路由变化时自动展开当前所属父分组，并收起移动端抽屉
watch(
  () => [route.path, route.query.section],
  () => {
    const grp = activeCtx.value.group
    if (grp) expandedGroups[grp.id] = true
    state.mobileNavOpen = false
  },
  { immediate: true }
)

const activeInstanceCount = computed(
  () => visibleInstances.value.filter(i => i.state !== 'TERMINATED').length
)

function badgeOf(key?: NavLeafItem['badgeKey']): { count: number; live?: boolean } | null {
  if (!key) return null
  if (key === 'accounts') return state.accounts.length ? { count: state.accounts.length } : null
  if (key === 'instances') return activeInstanceCount.value ? { count: activeInstanceCount.value } : null
  if (key === 'jobs') return activeJobCount.value ? { count: activeJobCount.value, live: true } : null
  return null
}

function isLinkActive(node: NavNode): boolean {
  if (node.kind === 'link' && node.path) {
    return route.path === node.path || route.path.startsWith(`${node.path}/`)
  }
  return activeCtx.value.group?.id === node.id
}

function leafCurrent(leaf: NavLeafItem): boolean {
  return isLeafActive(leaf, route.path, route.query as Record<string, unknown>)
}

function navigateLeaf(leaf: NavLeafItem) {
  hideFlyout()
  state.mobileNavOpen = false
  void router.push({ path: leaf.path, query: leaf.query })
}

function navigateLink(node: NavNode) {
  hideFlyout()
  state.mobileNavOpen = false
  if (node.path) void router.push({ path: node.path })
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

/* ---------- 折叠窄栏（64px）悬浮 + 键盘弹层 ---------- */

const sidebarRef = ref<HTMLElement | null>(null)
const flyoutGroup = ref<NavNode | null>(null)
const flyoutTop = ref(16)
const flyoutRef = ref<HTMLElement | null>(null)
let flyoutTimer: ReturnType<typeof setTimeout> | undefined

const isDesktopCollapsed = computed(() => state.sidebarCollapsed && !state.mobileNavOpen)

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

function hideFlyout() {
  if (flyoutTimer !== undefined) clearTimeout(flyoutTimer)
  flyoutGroup.value = null
}

function keepFlyout() {
  if (flyoutTimer !== undefined) clearTimeout(flyoutTimer)
}

function scheduleHideFlyout() {
  if (flyoutRef.value?.contains(document.activeElement)) return
  if (flyoutTimer !== undefined) clearTimeout(flyoutTimer)
  flyoutTimer = setTimeout(hideFlyout, 180)
}

function openFlyout(node: NavNode, el?: HTMLElement | null, focusFirst = false) {
  if (!isDesktopCollapsed.value || node.kind !== 'group') return
  if (flyoutTimer !== undefined) clearTimeout(flyoutTimer)
  const rect = el?.getBoundingClientRect()
  if (rect) {
    flyoutTop.value = Math.max(8, Math.min(rect.top, window.innerHeight - 280))
  }
  flyoutGroup.value = node
  if (focusFirst) {
    void nextTick(() => {
      flyoutRef.value?.querySelector<HTMLButtonElement>('button')?.focus()
    })
  }
}

function onGroupClick(node: NavNode, event: MouseEvent) {
  if (isDesktopCollapsed.value) {
    openFlyout(node, event.currentTarget as HTMLElement, true)
    return
  }
  expandedGroups[node.id] = !expandedGroups[node.id]
}

function onFlyoutKeydown(e: KeyboardEvent) {
  if (!flyoutGroup.value || !flyoutRef.value) return
  if (e.key === 'Escape') {
    const id = flyoutGroup.value.id
    hideFlyout()
    sidebarRef.value?.querySelector<HTMLButtonElement>(`[data-nav-group="${id}"]`)?.focus()
    return
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const buttons = Array.from(flyoutRef.value.querySelectorAll<HTMLButtonElement>('button'))
    if (!buttons.length) return
    e.preventDefault()
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]
    next?.focus()
  }
}

function onOutsidePointer(e: Event) {
  if (!flyoutGroup.value) return
  const target = e.target as Node | null
  if (!flyoutRef.value?.contains(target) && !sidebarRef.value?.contains(target)) {
    hideFlyout()
  }
}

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
  window.addEventListener('keydown', onFlyoutKeydown)
  document.addEventListener('pointerdown', onOutsidePointer)
})

onBeforeUnmount(() => {
  hideFlyout()
  syncMobileMainInert(false)
  if (mobileMql && onMobileMqlChange) {
    mobileMql.removeEventListener('change', onMobileMqlChange)
  }
  window.removeEventListener('keydown', onFlyoutKeydown)
  document.removeEventListener('pointerdown', onOutsidePointer)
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
      <RouterLink to="/overview" class="side__brand-link" @click="state.mobileNavOpen = false">
        <span class="side__logo">
          <BrandMark :size="18" />
        </span>
        <span class="side__title-wrap">
          <span class="side__name">CFOCI</span>
          <span v-if="formatDisplayVersion(state.version)" class="side__ver mono">{{ formatDisplayVersion(state.version) }}</span>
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

    <!-- 单轴三级可折叠导航树 -->
    <nav class="side__nav" @scroll="hideFlyout">
      <div
        v-for="node in NAV_TREE"
        :key="node.id"
        class="side__section"
        @mouseenter="node.kind === 'group' && openFlyout(node, $event.currentTarget as HTMLElement)"
        @mouseleave="node.kind === 'group' && scheduleHideFlyout()"
      >
        <!-- 一级直达链接 -->
        <FieldHelpTip
          v-if="node.kind === 'link'"
          block
          :text="isEn ? node.labelEn : node.labelZh"
          :disabled="!isDesktopCollapsed"
        >
          <button
            type="button"
            class="side__item"
            :class="{ 'is-active': isLinkActive(node) }"
            :aria-current="isLinkActive(node) ? 'page' : undefined"
            @click="navigateLink(node)"
          >
            <Icon :icon="node.icon" width="18" height="18" class="side__icon" />
            <span class="side__label">{{ isEn ? node.labelEn : node.labelZh }}</span>
            <span v-if="node.waveTag" class="side__wave mono">{{ node.waveTag }}</span>
          </button>
        </FieldHelpTip>

        <!-- 可展开二级分组 -->
        <template v-else>
          <button
            type="button"
            class="side__item side__group-btn"
            :data-nav-group="node.id"
            :class="{ 'is-group-active': isLinkActive(node) }"
            :aria-expanded="isDesktopCollapsed ? flyoutGroup?.id === node.id : !!expandedGroups[node.id]"
            @click="onGroupClick(node, $event)"
            @keydown.right.prevent="openFlyout(node, $event.currentTarget as HTMLElement, true)"
          >
            <Icon :icon="node.icon" width="18" height="18" class="side__icon" />
            <span class="side__label">{{ isEn ? node.labelEn : node.labelZh }}</span>
            <Icon
              :icon="expandedGroups[node.id] ? 'tabler:chevron-down' : 'tabler:chevron-right'"
              width="14"
              height="14"
              class="side__chev"
            />
          </button>

          <!-- 展开态子项列表 -->
          <div v-if="!isDesktopCollapsed && expandedGroups[node.id]" class="side__children">
            <button
              v-for="child in node.children"
              :key="child.id"
              type="button"
              class="side__sub"
              :class="{ 'is-active': leafCurrent(child) }"
              :aria-current="leafCurrent(child) ? 'page' : undefined"
              @click="navigateLeaf(child)"
            >
              <Icon :icon="child.icon" width="15" height="15" class="side__sub-icon" />
              <span class="side__sub-label">{{ isEn ? child.labelEn : child.labelZh }}</span>
              <span
                v-if="badgeOf(child.badgeKey)"
                class="side__badge mono"
                :class="{ 'is-live': badgeOf(child.badgeKey)?.live }"
              >
                {{ badgeOf(child.badgeKey)?.count }}
              </span>
              <span v-else-if="child.waveTag" class="side__wave mono">{{ child.waveTag }}</span>
            </button>
          </div>
        </template>
      </div>
    </nav>

    <!-- 底栏折叠按钮 -->
    <div class="side__foot">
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

  <!-- 折叠窄栏（64px）悬停/键盘弹层 -->
  <Teleport to="body">
    <div
      v-if="flyoutGroup && isDesktopCollapsed"
      ref="flyoutRef"
      role="menu"
      class="side-flyout"
      :style="{ top: `${flyoutTop}px` }"
      @mouseenter="keepFlyout"
      @mouseleave="scheduleHideFlyout"
    >
      <div class="side-flyout__head">
        {{ isEn ? flyoutGroup.labelEn : flyoutGroup.labelZh }}
      </div>
      <button
        v-for="child in flyoutGroup.children"
        :key="child.id"
        type="button"
        role="menuitem"
        class="side-flyout__item"
        :class="{ 'is-active': leafCurrent(child) }"
        :aria-current="leafCurrent(child) ? 'page' : undefined"
        @click="navigateLeaf(child)"
      >
        <Icon :icon="child.icon" width="15" height="15" class="shrink-0" />
        <span class="min-w-0 flex-1 truncate">{{ isEn ? child.labelEn : child.labelZh }}</span>
        <span
          v-if="badgeOf(child.badgeKey)"
          class="side__badge mono"
          :class="{ 'is-live': badgeOf(child.badgeKey)?.live }"
        >
          {{ badgeOf(child.badgeKey)?.count }}
        </span>
      </button>
    </div>
  </Teleport>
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
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.side__name {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.side__ver {
  font-size: 12px;
  color: var(--muted-foreground);
  white-space: nowrap;
}
.side.is-collapsed .side__title-wrap,
.side.is-collapsed .side__label,
.side.is-collapsed .side__chev,
.side.is-collapsed .side__wave {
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
  padding: 10px 8px;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.side__section {
  display: flex;
  flex-direction: column;
}
.side__item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
  width: 100%;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--muted-foreground);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background-color var(--dur-fast), color var(--dur-fast);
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
  color: var(--accent-foreground);
  font-weight: 600;
}
.side__item.is-group-active {
  color: var(--foreground);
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
.side__chev {
  flex: 0 0 auto;
  opacity: 0.7;
}

.side__children {
  margin: 2px 0 4px 18px;
  padding-left: 10px;
  border-left: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.side__sub {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  width: 100%;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background-color var(--dur-fast), color var(--dur-fast);
}
.side__sub:hover {
  background: var(--muted);
  color: var(--foreground);
}
.side__sub.is-active {
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-weight: 600;
}
.side__sub-icon { flex: 0 0 auto; opacity: 0.85; }
.side__sub-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.side__badge {
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  background: var(--muted);
  border: 1px solid var(--border);
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 600;
}
.side__badge.is-live {
  border-color: var(--primary);
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.side__wave {
  font-size: 12px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--muted);
  color: var(--muted-foreground);
  border: 1px solid var(--border);
}

.side__foot {
  flex: 0 0 auto;
  padding: 8px;
  border-top: 1px solid var(--border);
}

.side-flyout {
  position: fixed;
  left: calc(var(--sidebar-w-collapsed) + 6px);
  z-index: 60;
  width: 232px;
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--popover);
  color: var(--popover-foreground);
  padding: 6px;
  box-shadow: var(--shadow-3);
  transform-origin: top left;
  animation: pop var(--dur-fast) var(--ease-out);
}
.side-flyout__head {
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted-foreground);
  border-bottom: 1px solid var(--border-subtle);
  margin-bottom: 4px;
}
.side-flyout__item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}
.side-flyout__item:hover {
  background: var(--muted);
  color: var(--foreground);
}
.side-flyout__item.is-active {
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-weight: 600;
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
  .side.is-collapsed .side__chev,
  .side.is-collapsed .side__wave {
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
  .side__close { display: inline-flex; }
  .side__collapse-btn { display: none; }
  .side__item, .side__sub { min-height: 44px; font-size: 14px; }
  .side__foot { padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px)); }
}
</style>
