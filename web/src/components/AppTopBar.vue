<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale, setLocale, t } from '@/i18n'
import { useStore } from '@/store'
import { useTheme } from '@/composables/useTheme'
import { useOverlayStack } from '@/composables/useOverlayStack'
import { breadcrumbTier, resolveOptimisticBreadcrumbs } from '@/lib/navigation'
import { pendingRoute } from '@/router/loading'
import { globalProgressActive, optimisticSubTab } from '@/lib/progress'
import { acctColor } from '@/lib/format'
import ModalDialog from './cfsmx/ModalDialog.vue'
import AccountChip from './AccountChip.vue'

const MAX_VISIBLE_DOTS = 3

const route = useRoute()
const router = useRouter()
const {
  activeJobCount, state, transitioning, allRegions,
  toggleAccountFilter, selectAllAccounts,
  toggleRegionFilter, clearRegionFilter, logout, openDrawer
} = useStore()

const effectivePath = computed(() => pendingRoute.value?.path ?? route.path)
const isWorkbenchRoute = computed(() => effectivePath.value === '/' || effectivePath.value === '/overview')
const showTopAddAccount = computed(() => isWorkbenchRoute.value && state.accounts.length > 0)
const privacyLabel = computed(() => {
  if (locale.value === 'en') return state.privacyMode ? 'Privacy Mask: On (click to reveal)' : 'Privacy Mask: Off (click to mask)'
  return state.privacyMode ? '隐私脱敏已开启（点击显示明文）' : '隐私脱敏已关闭（点击开启防窥）'
})

const jobsOpen = ref(false)
const recentJobs = computed(() => [
  ...state.jobs.filter(j => ['queued', 'running'].includes(j.status)),
  ...state.jobs.filter(j => !['queued', 'running'].includes(j.status)).slice(0, 5)
])
const jobsLabel = computed(() => locale.value === 'en' ? 'Background jobs' : '后台作业')
const jobsAriaLabel = computed(() =>
  activeJobCount.value > 0 ? `${jobsLabel.value} (${activeJobCount.value})` : jobsLabel.value
)
const loadingLabel = computed(() => locale.value === 'en' ? 'Loading…' : '加载中')
const { themeMode, cycleThemeMode } = useTheme()

type PopKind = 'account' | 'region' | 'filters' | 'user'
const openPop = ref<PopKind | null>(null)
const accountBtn = ref<HTMLButtonElement | null>(null)
const regionBtn = ref<HTMLButtonElement | null>(null)
const filterBtn = ref<HTMLButtonElement | null>(null)
const userBtn = ref<HTMLButtonElement | null>(null)
const popPos = reactive({ top: 62, right: 12 })

function triggerOf(kind: PopKind): HTMLButtonElement | null {
  if (kind === 'account') return accountBtn.value
  if (kind === 'region') return regionBtn.value
  if (kind === 'filters') return filterBtn.value
  return userBtn.value
}

function placePop() {
  if (!openPop.value) return
  const btn = triggerOf(openPop.value)
  if (!btn) return
  const r = btn.getBoundingClientRect()
  popPos.top = Math.round(r.bottom + 6)
  popPos.right = Math.max(12, Math.round(window.innerWidth - r.right))
}

function closePop() { openPop.value = null }

async function togglePop(which: PopKind) {
  if (openPop.value === which) {
    openPop.value = null
    return
  }
  openPop.value = which
  await nextTick()
  placePop()
}

function onViewportChange() {
  if (openPop.value) placePop()
}

useOverlayStack({
  active: () => openPop.value !== null,
  onEscape: closePop,
  trapFocus: false,
  restoreFocus: true,
  lockBackground: false
})

watch(openPop, v => {
  const fn = v ? window.addEventListener : window.removeEventListener
  fn('resize', onViewportChange)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onViewportChange)
})

const breadcrumbs = computed(() =>
  resolveOptimisticBreadcrumbs(
    { path: route.path, query: route.query as Record<string, unknown> },
    pendingRoute.value,
    locale.value,
    optimisticSubTab.value
  )
)

const themeMeta = computed(() => {
  const isEn = locale.value === 'en'
  if (themeMode.value === 'dark') {
    return { icon: 'tabler:moon-stars', label: isEn ? 'Theme: Dark' : '外观：深色' }
  }
  if (themeMode.value === 'light') {
    return { icon: 'tabler:sun', label: isEn ? 'Theme: Light' : '外观：浅色' }
  }
  return { icon: 'tabler:device-desktop', label: isEn ? 'Theme: System' : '外观：跟随系统' }
})

const allSelected = computed(() => state.accountFilter.size === state.accounts.length)
const hasActiveFilter = computed(() => !allSelected.value || state.regionFilter.size > 0)
const filterLabel = computed(() =>
  allSelected.value ? t.ui.allAccounts : t.ui.nAccounts(state.accountFilter.size)
)
const selectedDots = computed(() =>
  state.accounts.filter(a => state.accountFilter.has(a.id)).map(a => acctColor(a.colorIndex))
)
/** 严格封顶最多展示 3 个账号色点 + `+N` 溢出数字，防止多账号撑爆顶栏 */
const visibleDots = computed(() => selectedDots.value.slice(0, MAX_VISIBLE_DOTS))
const extraDotsCount = computed(() => Math.max(0, selectedDots.value.length - MAX_VISIBLE_DOTS))

const regionLabel = computed(() =>
  state.regionFilter.size === 0 ? t.ui.allRegions : t.ui.nRegions(state.regionFilter.size)
)
const mobileFilterTitle = computed(() =>
  locale.value === 'en' ? 'Account & Region Filters' : '账号与区域筛选'
)
const initial = computed(() => (state.username || 'A').charAt(0).toUpperCase())

function crumbClass(idx: number): string {
  const tier = breadcrumbTier(idx, breadcrumbs.value.length)
  if (tier === 'root') return 'top__crumb-root'
  if (tier === 'mid') return 'top__crumb-mid'
  return ''
}

async function doLogout() {
  closePop()
  await logout()
  await router.push('/login')
}
</script>

<template>
  <header class="top glass" data-app-topbar>
    <!-- 移动端抽屉触发器 -->
    <button
      type="button"
      class="top__menu"
      :aria-label="t.nav.openMenu"
      :aria-expanded="state.mobileNavOpen"
      @click="state.mobileNavOpen = !state.mobileNavOpen"
    >
      <Icon icon="tabler:menu-2" width="18" height="18" aria-hidden="true" />
    </button>

    <!-- 全路径可点击面包屑（min-width: 0 + overflow: hidden，彻底杜绝溢出穿刺相邻按钮） -->
    <nav class="top__crumbs" :aria-label="t.ui.breadcrumb">
      <template v-for="(seg, idx) in breadcrumbs" :key="`${seg.label}-${idx}`">
        <RouterLink
          v-if="!seg.current && seg.to"
          :to="seg.to"
          class="top__crumb-link"
          :class="crumbClass(idx)"
        >
          {{ seg.label }}
        </RouterLink>
        <span
          v-else
          class="top__here"
          aria-current="page"
        >
          {{ seg.label }}
        </span>

        <span
          v-if="idx < breadcrumbs.length - 1"
          class="top__sep-slash"
          :class="crumbClass(idx)"
          aria-hidden="true"
        >/</span>
      </template>
      <span
        v-if="globalProgressActive"
        data-breadcrumb-loading
        class="top__loading-pill"
        role="status"
        aria-live="polite"
        :aria-label="loadingLabel"
        :title="loadingLabel"
      >
        <span class="top__loading-dot" aria-hidden="true" />
        <span class="top__loading-text">{{ loadingLabel }}</span>
      </span>
    </nav>

    <!-- 后台作业自包含胶囊（计数角标严格内置于边框内，零绝对外溢穿刺） -->
    <button
      type="button"
      class="top__jobs"
      :class="{ 'is-active': activeJobCount > 0 }"
      :title="jobsAriaLabel"
      :aria-label="jobsAriaLabel"
      @click="jobsOpen = true"
    >
      <Icon icon="tabler:list-details" width="15" height="15" class="shrink-0" aria-hidden="true" />
      <span class="top__jobs-label">{{ jobsLabel }}</span>
      <span v-if="activeJobCount" class="top__jobs-badge mono" data-jobs-badge>{{ activeJobCount }}</span>
    </button>

    <ModalDialog v-if="jobsOpen" size="sm" :title="jobsLabel" @close="jobsOpen = false">
      <p v-if="!recentJobs.length">{{ locale === 'en' ? 'No recent jobs' : '暂无近期作业' }}</p>
      <div v-for="job in recentJobs" :key="job.id" class="grid gap-1 text-sm">
        <div class="flex items-center justify-between gap-2 text-xs">
          <span class="min-w-0 flex-1 truncate font-medium">{{ job.title }}</span>
          <span class="mono shrink-0 text-muted-foreground tabular-nums">{{ t.jobsPage.status[job.status] ?? job.status }} · {{ job.progress }}%</span>
        </div>
        <div class="h-1.5 w-full overflow-hidden rounded-full bg-muted" role="progressbar" :aria-valuenow="job.progress" aria-valuemin="0" aria-valuemax="100">
          <div class="h-full rounded-full bg-primary transition-[width] duration-200" :style="{ width: `${Math.max(0, Math.min(100, job.progress))}%` }" />
        </div>
      </div>
      <template #footer>
        <RouterLink class="btn m-3" to="/settings?section=maintenance&focus=section-jobs" @click="jobsOpen = false">
          {{ locale === 'en' ? 'All jobs' : '查看全部作业历史' }}
        </RouterLink>
      </template>
    </ModalDialog>

    <!-- ⌘K 全局命令面板弹性收缩胶囊（放大镜 shrink-0 永不被遮挡） -->
    <button
      type="button"
      class="top__search"
      :aria-label="t.ui.paletteLabel"
      @click="state.paletteOpen = true"
    >
      <Icon icon="tabler:search" width="15" height="15" class="top__search-icon shrink-0" aria-hidden="true" />
      <span class="top__search-label">{{ t.ui.searchHint }}</span>
      <kbd class="top__kbd mono">⌘K</kbd>
    </button>

    <!-- 移动端（< 640px）合并筛选图标按钮 -->
    <div class="top__filter-wrap top__mobile-filter">
      <button
        ref="filterBtn"
        type="button"
        class="top__icon-btn top__filter-btn"
        :class="{ 'is-active': hasActiveFilter }"
        :title="mobileFilterTitle"
        :aria-label="mobileFilterTitle"
        aria-haspopup="dialog"
        :aria-expanded="openPop === 'filters'"
        @click="togglePop('filters')"
      >
        <Icon icon="tabler:filter" width="16" height="16" aria-hidden="true" />
        <span v-if="hasActiveFilter" class="top__filter-badge" aria-hidden="true" />
      </button>
    </div>

    <!-- 全局账号筛选（>= 640px 展开；圆点严格封顶 3 个 + +N） -->
    <div class="top__filter-wrap top__desktop-filter">
      <button
        ref="accountBtn"
        type="button"
        class="top__control"
        :class="{ 'is-active': !allSelected }"
        aria-haspopup="listbox"
        :aria-expanded="openPop === 'account'"
        @click="togglePop('account')"
      >
        <span v-if="visibleDots.length" class="top__dots" data-account-dots>
          <span
            v-for="(c, idx) in visibleDots"
            :key="`${c}-${idx}`"
            class="top__dot"
            :style="{ background: c }"
          />
          <span v-if="extraDotsCount > 0" class="top__dots-more mono" data-account-dots-more>+{{ extraDotsCount }}</span>
        </span>
        <span class="top__control-label">{{ filterLabel }}</span>
        <Icon icon="tabler:chevron-down" width="13" height="13" class="shrink-0 opacity-65" aria-hidden="true" />
      </button>
    </div>

    <!-- 全局区域筛选（>= 640px 展开） -->
    <div class="top__filter-wrap top__desktop-filter">
      <button
        ref="regionBtn"
        type="button"
        class="top__control"
        :class="{ 'is-active': state.regionFilter.size > 0 }"
        aria-haspopup="listbox"
        :aria-expanded="openPop === 'region'"
        @click="togglePop('region')"
      >
        <span class="top__control-label">{{ regionLabel }}</span>
        <Icon icon="tabler:chevron-down" width="13" height="13" class="shrink-0 opacity-65" aria-hidden="true" />
      </button>
    </div>

    <!-- 过渡态实例实时指示 -->
    <button
      v-if="transitioning.length"
      type="button"
      class="top__transitions"
      @click="state.stateFilter = 'transition'; router.push('/instances')"
    >
      <span class="top__pulse" aria-hidden="true"><span /></span>
      <span class="mono">{{ transitioning.length }}</span>
      <span class="top__trans-label">{{ t.ui.transitioning }}</span>
    </button>

    <span class="top__sep" aria-hidden="true" />

    <!-- 隐私脱敏一键开关（防窥打码） -->
    <button
      type="button"
      class="top__icon-btn"
      data-privacy-toggle
      :class="{ 'is-active': state.privacyMode }"
      :title="privacyLabel"
      :aria-label="privacyLabel"
      :aria-pressed="state.privacyMode"
      @click="state.privacyMode = !state.privacyMode"
    >
      <Icon :icon="state.privacyMode ? 'tabler:eye-off' : 'tabler:eye'" width="16" height="16" aria-hidden="true" />
    </button>

    <!-- 三态主题切换（system / light / dark） -->
    <button
      type="button"
      class="top__icon-btn"
      data-theme-toggle
      :title="themeMeta.label"
      :aria-label="themeMeta.label"
      @click="cycleThemeMode()"
    >
      <Icon :icon="themeMeta.icon" width="16" height="16" aria-hidden="true" />
    </button>

    <!-- 语言切换 -->
    <button
      type="button"
      class="top__icon-btn mono top__lang-btn"
      :title="t.common.language"
      :aria-label="t.nav.switchLanguage"
      @click="setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN')"
    >
      {{ locale === 'zh-CN' ? 'EN' : '中' }}
    </button>

    <!-- 顶栏唯一实心翡翠主 CTA（工作台已有账号态展示，确保单屏至多 1 个 Primary） -->
    <button
      v-if="showTopAddAccount"
      type="button"
      data-top-add-account
      class="btn btn--primary btn--sm top__add-btn"
      @click="openDrawer({ kind: 'add-account' })"
    >
      <Icon icon="tabler:plus" width="15" height="15" aria-hidden="true" />
      <span>{{ locale === 'en' ? 'Add OCI Account' : '添加 OCI 账号' }}</span>
    </button>

    <!-- 用户菜单 -->
    <div class="top__filter-wrap top__avatar-wrap">
      <button
        ref="userBtn"
        type="button"
        class="top__avatar relative"
        :title="state.username"
        :aria-label="state.username || t.ui.settings"
        @click="togglePop('user')"
      >
        <span class="top__avatar-circle">{{ initial }}</span>
        <span v-if="activeJobCount" class="top__avatar-jobs-dot" aria-hidden="true" />
      </button>
    </div>
  </header>

  <Teleport to="body">
    <div v-if="openPop" class="top__scrim" @click="closePop()" />

    <div
      v-if="openPop === 'account'"
      class="top__pop"
      role="listbox"
      :style="{ '--pop-top': `${popPos.top}px`, '--pop-right': `${popPos.right}px` }"
    >
      <button type="button" class="top__pop-all" @click="selectAllAccounts()">
        {{ t.ui.selectAll }} <span class="mono">{{ state.accounts.length }}</span>
      </button>
      <hr>
      <button
        v-for="a in state.accounts"
        :key="a.id"
        type="button"
        class="top__pop-row"
        role="option"
        :aria-selected="state.accountFilter.has(a.id)"
        @click="toggleAccountFilter(a.id)"
      >
        <span class="top__check" :class="{ 'is-on': state.accountFilter.has(a.id) }">
          <Icon icon="tabler:check" width="13" height="13" aria-hidden="true" />
        </span>
        <AccountChip :account="a" variant="full" />
      </button>
    </div>

    <div
      v-if="openPop === 'region'"
      class="top__pop"
      role="listbox"
      :style="{ '--pop-top': `${popPos.top}px`, '--pop-right': `${popPos.right}px` }"
    >
      <button type="button" class="top__pop-all" @click="clearRegionFilter()">
        {{ t.ui.allRegions }} <span class="mono">{{ allRegions.length }}</span>
      </button>
      <hr>
      <button
        v-for="r in allRegions"
        :key="r"
        type="button"
        class="top__pop-row"
        role="option"
        :aria-selected="state.regionFilter.has(r)"
        @click="toggleRegionFilter(r)"
      >
        <span class="top__check" :class="{ 'is-on': state.regionFilter.has(r) }">
          <Icon icon="tabler:check" width="13" height="13" aria-hidden="true" />
        </span>
        <span class="mono t-xs">{{ r }}</span>
      </button>
    </div>

    <!-- 移动端合并筛选弹层（账号 + 区域） -->
    <div
      v-if="openPop === 'filters'"
      class="top__pop"
      role="dialog"
      :aria-label="mobileFilterTitle"
      :style="{ '--pop-top': `${popPos.top}px`, '--pop-right': `${popPos.right}px` }"
    >
      <p class="top__pop-heading">{{ filterLabel }}</p>
      <button type="button" class="top__pop-all" @click="selectAllAccounts()">
        {{ t.ui.selectAll }} <span class="mono">{{ state.accounts.length }}</span>
      </button>
      <button
        v-for="a in state.accounts"
        :key="a.id"
        type="button"
        class="top__pop-row"
        role="option"
        :aria-selected="state.accountFilter.has(a.id)"
        @click="toggleAccountFilter(a.id)"
      >
        <span class="top__check" :class="{ 'is-on': state.accountFilter.has(a.id) }">
          <Icon icon="tabler:check" width="13" height="13" aria-hidden="true" />
        </span>
        <AccountChip :account="a" variant="full" />
      </button>
      <hr>
      <p class="top__pop-heading">{{ regionLabel }}</p>
      <button type="button" class="top__pop-all" @click="clearRegionFilter()">
        {{ t.ui.allRegions }} <span class="mono">{{ allRegions.length }}</span>
      </button>
      <button
        v-for="r in allRegions"
        :key="r"
        type="button"
        class="top__pop-row"
        role="option"
        :aria-selected="state.regionFilter.has(r)"
        @click="toggleRegionFilter(r)"
      >
        <span class="top__check" :class="{ 'is-on': state.regionFilter.has(r) }">
          <Icon icon="tabler:check" width="13" height="13" aria-hidden="true" />
        </span>
        <span class="mono t-xs">{{ r }}</span>
      </button>
    </div>

    <div
      v-if="openPop === 'user'"
      class="top__pop top__pop--user"
      :style="{ '--pop-top': `${popPos.top}px`, '--pop-right': `${popPos.right}px` }"
    >
      <p class="top__user">{{ state.username || t.ui.notSignedIn }}</p>
      <hr>
      <button
        type="button"
        data-mobile-add-account
        class="top__pop-row top__pop-add-account-row min-h-[44px]"
        @click="closePop(); openDrawer({ kind: 'add-account' })"
      >
        <Icon icon="tabler:plus" width="15" height="15" class="text-primary" aria-hidden="true" />
        <span class="font-medium text-primary">{{ locale === 'en' ? 'Add OCI Account' : '添加 OCI 账号' }}</span>
      </button>
      <button
        type="button"
        class="top__pop-row"
        @click="closePop(); router.push({ path: '/settings', query: { section: 'auth' } })"
      >
        <Icon icon="tabler:shield-lock" width="15" height="15" aria-hidden="true" />
        <span>{{ t.ui.settings }}</span>
      </button>
      <button
        type="button"
        data-mobile-jobs-btn
        class="top__pop-row top__pop-jobs-row"
        @click="closePop(); jobsOpen = true"
      >
        <Icon icon="tabler:list-details" width="15" height="15" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate">{{ jobsLabel }}</span>
        <span v-if="activeJobCount" class="top__jobs-badge mono">{{ activeJobCount }}</span>
      </button>
      <button
        type="button"
        data-mobile-theme-toggle
        class="top__pop-row top__pop-theme-row"
        @click="cycleThemeMode()"
      >
        <Icon :icon="themeMeta.icon" width="15" height="15" aria-hidden="true" />
        <span>{{ themeMeta.label }}</span>
      </button>
      <button
        type="button"
        data-mobile-privacy-toggle
        class="top__pop-row top__pop-privacy-row"
        :aria-pressed="state.privacyMode"
        @click="state.privacyMode = !state.privacyMode; closePop()"
      >
        <Icon :icon="state.privacyMode ? 'tabler:eye-off' : 'tabler:eye'" width="15" height="15" aria-hidden="true" />
        <span>{{ locale === 'en'
          ? (state.privacyMode ? 'Privacy Mask · On' : 'Privacy Mask · Off')
          : (state.privacyMode ? '隐私脱敏 · 已开启' : '隐私脱敏 · 已关闭') }}</span>
      </button>
      <button
        type="button"
        class="top__pop-row top__pop-lang-row"
        @click="setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN'); closePop()"
      >
        <Icon icon="tabler:language" width="15" height="15" aria-hidden="true" />
        <span>{{ t.common.language }} · {{ locale === 'zh-CN' ? 'EN' : '中文' }}</span>
      </button>
      <button type="button" class="top__pop-row top__pop-row--danger" @click="doLogout()">
        <Icon icon="tabler:logout" width="15" height="15" aria-hidden="true" />
        <span>{{ t.ui.signOut }}</span>
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.top {
  height: var(--topbar-h);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 18px;
  border: 0;
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  z-index: 20;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  overflow: clip;
}
.top__menu {
  display: none;
  width: 38px;
  height: 38px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--muted);
  color: var(--foreground);
  cursor: pointer;
  padding: 0;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), transform var(--dur-press) var(--ease-out);
}
.top__menu:hover { border-color: var(--border-control); background: var(--bg-hover); }
.top__menu:active { transform: scale(0.97); }

/* 全路径面包屑：min-width: 0 + overflow: hidden 彻底阻断溢出穿刺兄弟控件 */
.top__crumbs {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  flex: 1 1 88px;
  min-width: 0;
  overflow: hidden;
  margin-right: auto;
}
.top__crumb-link {
  color: var(--muted-foreground);
  text-decoration: none;
  white-space: nowrap;
  border-radius: 5px;
  padding: 2px 4px;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.top__crumb-link:hover {
  color: var(--foreground);
  background: var(--muted);
  text-decoration: none;
}
.top__sep-slash { color: var(--text-tertiary); font-size: 12px; flex: 0 0 auto; }
.top__here {
  color: var(--foreground);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 0 1 auto;
}
.top__loading-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  height: 22px;
  padding: 0 7px;
  margin-left: 4px;
  border-radius: var(--radius-full);
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}
.top__loading-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background: var(--primary);
  animation: pulse 0.9s ease-in-out infinite;
}

/* 自包含后台作业胶囊：计数徽标内置于按钮内，彻底消灭绝对外溢 */
.top__jobs {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 9px;
  flex: 0 0 auto;
  overflow: hidden;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), transform var(--dur-press) var(--ease-out);
}
.top__jobs:hover { color: var(--foreground); border-color: var(--border-control); background: var(--bg-hover); }
.top__jobs:active { transform: scale(0.97); }
.top__jobs.is-active {
  border-color: color-mix(in srgb, var(--primary) 40%, var(--border));
  color: var(--foreground);
}
.top__jobs-label { white-space: nowrap; }
.top__jobs-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-full);
  background: var(--primary);
  color: var(--primary-foreground);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  flex: 0 0 auto;
}

/* 弹性收缩搜索胶囊：min-width: 0 + flex: 0 1 220px，放大镜永不被遮挡 */
.top__search {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 0 1 220px;
  width: 220px;
  min-width: 0;
  max-width: 220px;
  height: 34px;
  padding: 0 9px;
  overflow: hidden;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: 12px;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out);
}
.top__search:hover { border-color: var(--border-control); color: var(--foreground); }
.top__search-icon { flex: 0 0 auto; }
.top__search-label {
  flex: 1 1 auto;
  min-width: 0;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.top__kbd {
  flex: 0 0 auto;
  font-size: 12px;
  padding: 1px 5px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--muted-foreground);
  line-height: 16px;
}

/* 账号 / 区域筛选胶囊：明确 min-width: 0 + overflow: hidden，色点封顶 3 个 + +N */
.top__filter-wrap {
  position: relative;
  flex: 0 0 auto;
  min-width: 0;
  overflow: hidden;
}
.top__control {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 9px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out), transform var(--dur-press) var(--ease-out);
}
.top__control:hover { border-color: var(--border-control); background: var(--bg-hover); }
.top__control:active { transform: scale(0.97); }
.top__control.is-active {
  border-color: var(--primary);
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.top__control-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.top__dots { display: inline-flex; align-items: center; gap: 3px; flex: 0 0 auto; }
.top__dot { width: 6px; height: 6px; border-radius: var(--radius-full); flex: 0 0 auto; }
.top__dots-more {
  font-size: 11px;
  line-height: 14px;
  font-weight: 600;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--muted);
  color: var(--muted-foreground);
  flex: 0 0 auto;
}
.top__control.is-active .top__dots-more {
  background: var(--card);
  color: var(--accent-foreground);
}

.top__icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--muted-foreground);
  cursor: pointer;
  padding: 0;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), transform var(--dur-press) var(--ease-out);
}
.top__icon-btn:hover { color: var(--foreground); border-color: var(--border-control); background: var(--bg-hover); }
.top__icon-btn:active { transform: scale(0.97); }
.top__icon-btn.is-active {
  border-color: color-mix(in srgb, var(--primary) 45%, var(--border));
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.top__add-btn { height: 34px; padding: 0 12px; white-space: nowrap; flex: 0 0 auto; }
.top__lang-btn { font-size: 12px; font-weight: 600; }
.top__mobile-filter { display: none; }
.top__filter-btn { position: relative; }
.top__filter-btn.is-active {
  border-color: var(--primary);
  background: var(--accent-surface);
  color: var(--accent-foreground);
}
.top__filter-badge {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background: var(--primary);
}
.top__pop-heading {
  margin: 0;
  padding: 6px 10px 2px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted-foreground);
}
.top__pop-lang-row, .top__pop-privacy-row, .top__pop-add-account-row, .top__pop-theme-row, .top__pop-jobs-row { display: none; }
.top__avatar-jobs-dot { display: none; }

.top__scrim { position: fixed; inset: 0; z-index: 42; }
.top__pop {
  position: fixed;
  z-index: 43;
  top: var(--pop-top);
  right: var(--pop-right);
  width: 268px;
  max-width: calc(100vw - 24px);
  max-height: 70vh;
  overflow-y: auto;
  padding: 6px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow: var(--shadow-3);
  transform-origin: top right;
  animation: pop var(--dur-fast) var(--ease-out);
}
.top__pop hr { border: 0; border-top: 1px solid var(--border-subtle); margin: 4px 0; }
.top__pop-all, .top__pop-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--foreground);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.top__pop-all { min-height: 30px; color: var(--primary); font-weight: 600; justify-content: space-between; }
.top__pop-row:hover, .top__pop-all:hover { background: var(--muted); }
.top__pop-row--danger:hover { background: var(--danger-soft); color: var(--destructive); }
.top__check {
  width: 15px;
  height: 15px;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  border: 1px solid var(--border-control);
  color: transparent;
  font-size: 12px;
}
.top__check.is-on {
  background: var(--primary);
  border-color: var(--primary);
  color: var(--primary-foreground);
}

.top__transitions {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 9px;
  flex: 0 0 auto;
  overflow: hidden;
  border-radius: var(--radius-full);
  border: 1px solid var(--primary);
  background: var(--accent-surface);
  color: var(--accent-foreground);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.top__pulse { position: relative; width: 6px; height: 6px; flex: 0 0 auto; }
.top__pulse::before, .top__pulse > span {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: var(--radius-full);
  background: var(--primary);
}
.top__pulse::before { animation: pulse 2s ease-in-out infinite; }
.top__pulse > span { animation: ring 2s ease-out infinite; }

.top__sep { width: 1px; height: 20px; flex: 0 0 1px; background: var(--border); }
.top__pop--user { min-width: 176px; width: 196px; }
.top__user { margin: 0; padding: 8px 10px; font-size: 12px; font-weight: 600; color: var(--muted-foreground); }
.top__avatar-wrap { overflow: visible; }
.top__avatar {
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  border: 0;
  border-radius: var(--radius-full);
  background: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}
.top__avatar-circle {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-full);
  background: var(--primary);
  color: var(--primary-foreground);
  font-size: 12px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* =========================================================
   阶梯断点：1200–1399px（紧凑桌面 / 13"-14" 笔记本）
   ========================================================= */
@media (max-width: 1399px) {
  .top { padding: 0 14px; gap: 7px; }
  .top__jobs-label { display: none; }
  .top__jobs { height: 32px; padding: 0 8px; gap: 5px; }
  .top__search { height: 32px; flex: 0 1 176px; width: 176px; }
  .top__control { height: 32px; padding: 0 8px; gap: 5px; }
  .top__transitions { height: 32px; padding: 0 8px; }
  .top__add-btn { height: 32px; padding: 0 10px; }
  .top__icon-btn, .top__avatar { width: 32px; height: 32px; }
}

@media (max-width: 1279px) {
  .top__crumb-root { display: none; }
  .top__kbd { display: none; }
}

/* =========================================================
   阶梯断点：1024–1199px（侧栏展开 224px 下的 1150 / 1024px 笔记本）
   ========================================================= */
@media (max-width: 1199px) {
  .top { padding: 0 12px; gap: 6px; }
  .top__search { flex: 0 1 164px; width: 164px; padding: 0 8px; gap: 6px; }
  .top__sep, .top__trans-label, .top__lang-btn { display: none; }
  .top__pop-lang-row { display: flex; }
  .top__add-btn { padding: 0 9px; font-size: 12px; }
  .top__loading-pill { padding: 0 6px; }
}

@media (max-width: 1119px) {
  .top { padding: 0 10px; gap: 6px; }
  .top__crumb-mid { display: none; }
  .top__search { flex: 0 1 148px; width: 148px; }
}

/* =========================================================
   阶梯断点：768–1023px（平板与侧栏抽屉模式，44×44px 触控热区）
   ========================================================= */
@media (max-width: 1023px) {
  .top { padding: 0 10px; gap: 6px; }
  .top__menu { display: inline-flex; min-width: 44px; min-height: 44px; width: 44px; height: 44px; }
  .top__crumb-root, .top__crumb-mid, .top__kbd, .top__add-btn, .top__lang-btn, .top__sep { display: none; }
  .top__pop-add-account-row, .top__pop-lang-row { display: flex; }
  .top__jobs { min-width: 44px; min-height: 44px; height: 44px; padding: 0 8px; }
  .top__search { flex: 0 1 150px; width: 150px; min-height: 44px; height: 44px; }
  .top__icon-btn { min-width: 44px; min-height: 44px; width: 44px; height: 44px; }
  .top__control { min-height: 44px; height: 44px; }
  .top__transitions { min-height: 44px; height: 44px; }
  .top__avatar { min-width: 44px; min-height: 44px; width: 44px; height: 44px; }
  .top__avatar-circle { width: 34px; height: 34px; }
  .top__menu, .top__search, .top__filter-btn, [data-theme-toggle], .top__avatar { position: relative; }
  .top__menu::after, .top__search::after, .top__filter-btn::after, [data-theme-toggle]::after, .top__avatar::after {
    content: "";
    position: absolute;
    width: 44px;
    height: 44px;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
  }
}

@media (max-width: 899px) {
  .top__dots { display: none; }
  .top__search { flex: 0 1 124px; width: 124px; }
}

/* =========================================================
   阶梯断点：640–767px（窄平板与横屏手机）
   ========================================================= */
@media (max-width: 767px) {
  .top { padding: 0 8px; gap: 6px; max-width: 100%; overflow: hidden; }
  .top__crumbs { flex: 1 1 auto; min-width: 0; overflow: hidden; }
  .top__search { min-width: 44px; width: 44px; min-height: 44px; height: 44px; padding: 0; justify-content: center; flex: 0 0 44px; overflow: visible; }
  .top__search-label { display: none; }
  .top__control { min-height: 44px; height: 44px; padding: 0 8px; gap: 4px; font-size: 12px; }
  .top__control-label { max-width: 72px; }
  .top__dots, .top__trans-label, .top__sep { display: none; }
  .top__icon-btn { min-width: 44px; width: 44px; min-height: 44px; height: 44px; }
  .top__avatar { min-width: 44px; width: 44px; min-height: 44px; height: 44px; }
  .top__pop { left: 12px; right: 12px; width: auto; max-width: none; max-height: 65dvh; }
  .top__pop--user { left: auto; right: 10px; width: 196px; }
  .top__pop-row, .top__pop-all { min-height: 44px; font-size: 13px; }
}

/* =========================================================
   阶梯断点：< 640px（390px / 320px 手机端：合并筛选 + 收纳低频项）
   ========================================================= */
@media (max-width: 639px) {
  .top { padding: 0 8px; gap: 6px; }
  .top__desktop-filter, .top__lang-btn, [data-privacy-toggle], [data-theme-toggle], .top__jobs { display: none; }
  .top__mobile-filter { display: block; flex: 0 0 auto; overflow: visible; }
  .top__pop-lang-row, .top__pop-privacy-row, .top__pop-add-account-row, .top__pop-theme-row, .top__pop-jobs-row { display: flex; }
  .top__avatar-jobs-dot {
    display: block;
    position: absolute;
    top: 6px;
    right: 6px;
    width: 7px;
    height: 7px;
    border-radius: var(--radius-full);
    background: var(--warning);
    box-shadow: 0 0 0 2px var(--card);
  }
  .top__crumbs { gap: 4px; }
  .top__here { flex: 1 1 auto; min-width: 0; }
  .top__loading-pill {
    width: 16px;
    height: 16px;
    padding: 0;
    margin-left: 0;
    justify-content: center;
  }
  .top__loading-text { display: none; }
  .top__menu, .top__search, .top__icon-btn, .top__avatar { min-width: 44px; width: 44px; min-height: 44px; height: 44px; }
  .top__transitions { min-height: 44px; height: 44px; padding: 0 8px; gap: 4px; font-size: 12px; }
}

@media (max-width: 359px) {
  .top { padding: 0 6px; gap: 6px; }
}
</style>

<style>
/* 非 scoped 样式：仅处理减弱动效与暗色覆盖，避免 scoped :global(...) 后代泄漏 */
html[data-motion='reduced'] .top__menu:active,
html[data-motion='reduced'] .top__jobs:active,
html[data-motion='reduced'] .top__control:active,
html[data-motion='reduced'] .top__icon-btn:active {
  transform: none;
}
</style>
