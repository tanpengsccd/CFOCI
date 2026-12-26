<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { buildCloudShellUrl } from '@/lib/wave3'
/** §4.3 账号管理：卡片网格 + 四种连通性状态 */
import { t, locale } from '@/i18n'
import { computed, ref, watch } from 'vue'
import { useStore } from '@/store'
import { acctColor, pct, usageTone } from '@/lib/format'
import { safeStorageGet, safeStorageSet } from '@/lib/safeStorage'
import { accountAgeText, accountStatusText, relativeTime, trialDaysLeft } from '@/lib/adapt'
import type { Account } from '@/types'
import SectionCard from '@/components/SectionCard.vue'
import MaskedText from '@/components/MaskedText.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import LoadingBar from '@/components/LoadingBar.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import { isMobile } from '@/lib/columns'

const { state, matchesGlobalFilters, openDrawer } = useStore()

const visibleAccounts = computed(() =>
  state.accounts.filter(a => matchesGlobalFilters(a.id, a.regions))
)

// 账号类型的显示名见 i18n accountsPage.tier。读不到订阅信息时显示「类型未知」，不猜：
// 写"升级号"会让用户以为资源是稳的，写"试用号"又会平白吓人一跳。

/**
 * 试用到期提示。
 *
 * 试用期内的配额远高于永久免费额度,到期那天会被打回永久免费额度,
 * 超出的实例会被 Oracle 回收。这行字就是提前把那一天摆在用户眼前。
 */
function trialText(a: Account): string {
  const d = trialDaysLeft(a)
  if (d === null) return ''
  if (d < 0) return t.accountsPage.trialExpired
  if (d === 0) return t.accountsPage.trialToday
  return t.accountsPage.trialDays(d)
}

function trialTone(a: Account): string {
  const d = trialDaysLeft(a)
  if (d === null) return 'var(--muted-foreground)'
  if (d <= 0) return 'var(--destructive)'
  if (d <= 7) return 'var(--warning)'
  return 'var(--muted-foreground)'
}

const lampTone: Record<Account['status'], string> = {
  ok: 'var(--success)', checking: 'var(--info)', error: 'var(--destructive)', disabled: 'var(--neutral)'
}
const statusIcon: Record<Account['status'], string> = {
  ok: 'tabler:check',
  checking: 'tabler:loader-2',
  error: 'tabler:x',
  disabled: 'tabler:circle'
}

const summary = computed(() => {
  const err = visibleAccounts.value.filter(a => a.status === 'error').length
  const off = visibleAccounts.value.filter(a => a.status === 'disabled').length
  return t.accountsPage.summary(visibleAccounts.value.length, err, off)
})

/**
 * 权限概要徽标。缺失优先显示（红），其次无法判断（灰），全部可用为绿；
 * 从未检查过也明说，免得用户以为"没提示 = 没问题"。
 */
function permBadge(a: Account): { text: string; tone: 'ok' | 'missing' | 'unknown' | 'none'; title: string } {
  const p = a.permissions
  if (!p) return { text: t.perm.cardNone, tone: 'none', title: t.perm.cardNone }
  const title = t.perm.cardTitle(p.ok, p.missing, p.unknown, relativeTime(p.checkedAt))
  if (p.missing > 0) return { text: t.perm.cardMissing(p.missing), tone: 'missing', title }
  if (p.unknown > 0) return { text: t.perm.cardUnknown(p.unknown), tone: 'unknown', title }
  return { text: t.perm.cardOk, tone: 'ok', title }
}

const instancesOf = (id: string) => state.instances.filter(i => i.accountId === id && i.state !== 'TERMINATED')

/** 账号卡片顶部已展示完整红条提示，底部状态行收敛为简洁短语，避免上下重复 45 字长句。 */
function cardFooterStatusText(a: Account): string {
  if (a.status === 'error' && a.accountMayBeInvalid) {
    return locale.value === 'en'
      ? 'Auth failed · Account may be invalid'
      : '认证失败 · 账号可能已失效'
  }
  return accountStatusText(a)
}

/**
 * 卡片 / 列表两种视图。
 *
 * 卡片适合三五个账号，一眼看清每个的状态；账号多起来之后，
 * 一屏放不下几张卡，横向比较（谁的配额快满了、谁的试用先到期）
 * 反而更难。列表按行对齐，扫起来快得多。
 *
 * 存进 localStorage：视图偏好是"这个人习惯怎么看"，
 * 不该每次刷新都退回默认。
 */
type AccountView = 'card' | 'list'
const storedView = safeStorageGet('cfoci-accountView', 'card')
const view = ref<AccountView>(storedView === 'list' ? 'list' : 'card')
watch(view, v => { safeStorageSet('cfoci-accountView', v) })
const effectiveView = computed<AccountView>(() => (isMobile.value ? 'card' : view.value))

const viewOptions = computed(() => [
  { value: 'card', label: t.accountsPage.cards },
  { value: 'list', label: t.accountsPage.list }
])

/** 账号三态权限依赖芯片（含 Wave 1 扩展权限域：nlb / monitoring / identity_domains） */
function accountDepChips(a: Account): DepChipItem[] {
  const isEn = locale.value === 'en'
  const p = a.permissions
  if (!p) {
    return [
      { key: 'unchecked', label: isEn ? 'Permissions unchecked' : '尚未执行权限体检', status: 'warning' },
      { key: 'ext', label: 'NLB · Monitoring · IDCS', status: 'unknown' }
    ]
  }
  const chips: DepChipItem[] = [
    {
      key: 'ok',
      label: isEn ? `${p.ok} OK` : `${p.ok} 项可用`,
      status: 'ok'
    }
  ]
  if (p.missing > 0) {
    chips.push({
      key: 'missing',
      label: isEn ? `${p.missing} Missing` : `缺 ${p.missing} 项`,
      status: 'missing'
    })
  }
  if (p.unknown > 0) {
    chips.push({
      key: 'unknown',
      label: isEn ? `${p.unknown} Unknown` : `${p.unknown} 项未知`,
      status: 'unknown'
    })
  }
  return chips
}
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1 class="page-title">{{ t.accountsPage.title }}</h1>
        <p class="page-sub">{{ summary }}</p>
      </div>
      <div class="head-actions">
        <SegmentedControl
          v-if="!isMobile"
          :model-value="view"
          :options="viewOptions"
          :aria-label="t.accountsPage.viewSwitch"
          @update:model-value="v => (view = v as AccountView)"
        />
        <button class="btn btn--primary" @click="openDrawer({ kind: 'add-account' })">{{ t.accountsPage.addAccount }}</button>
      </div>
    </header>
    <LoadingBar :active="state.loading && state.accounts.length > 0" />

    <!-- 首次加载：按当前视图画骨架，而不是先闪一下「还没有接入任何账号」 -->
    <template v-if="state.loading && !state.accounts.length">
      <div v-if="effectiveView === 'card'" class="grid" aria-busy="true">
        <div v-for="n in 3" :key="n" class="card sk-acct">
          <span class="sk-acct__bar" />
          <div class="sk-acct__body">
            <span class="skeleton" style="width: 46%; height: 16px" />
            <span class="skeleton" style="width: 70%; height: 10px" />
            <span class="skeleton" style="width: 58%; height: 10px" />
            <span class="skeleton" style="width: 100%; height: 6px; margin-top: 8px" />
          </div>
        </div>
      </div>
      <div v-else class="card"><SkeletonRows :rows="3" /></div>
    </template>

    <EmptyState v-else-if="!state.accounts.length" icon="tabler:cloud" :title="t.accountsPage.emptyTitle"
                :sub="t.accountsPage.emptySub" :action-label="t.accountsPage.addFirst"
                @action="openDrawer({ kind: 'add-account' })" />

    <div v-else-if="effectiveView === 'card'" class="grid reveal">
      <article v-for="a in visibleAccounts" :key="a.id" class="card acct"
               :class="{ 'is-error': a.status === 'error', 'is-disabled': a.status === 'disabled' }"
               :style="{ '--c': acctColor(a.colorIndex) }"
               tabindex="0" @click="openDrawer({ kind: 'account', id: a.id, tab: 'overview' })"
               @keydown.enter="openDrawer({ kind: 'account', id: a.id, tab: 'overview' })">
        <span class="acct__bar" />
        <div class="acct__body">
          <p v-if="a.status === 'error'" class="acct__errbar">{{ a.accountMayBeInvalid ? t.ui.invalidAccount : t.accountsPage.credInvalid }}</p>

          <header class="acct__head">
            <span class="acct__lamp" :style="{ '--l': lampTone[a.status] }"
                  :class="{ 'is-solid': a.status !== 'disabled', 'is-pulsing': a.status === 'checking' }" />
            <h2 class="acct__alias">{{ a.alias }}</h2>
            <a class="inline-flex items-center gap-0.5 text-xs underline" :href="buildCloudShellUrl(a.regions[0])" target="_blank" rel="noopener noreferrer" @click.stop @keydown.stop>
              <span>Cloud Shell</span>
              <Icon icon="tabler:arrow-up-right" width="12" height="12" aria-hidden="true" />
            </a>
            <span class="acct__code mono">{{ a.code }}</span>
            <button type="button" class="acct__menu" :aria-label="t.accountsPage.accountMenu"
                    @click.stop="openDrawer({ kind: 'account', id: a.id, tab: 'keys' })">
              <Icon icon="tabler:dots" width="15" height="15" aria-hidden="true" />
            </button>
          </header>

          <p class="acct__mail"><MaskedText :value="a.email" kind="email" /></p>
          <p class="acct__ocid mono" :title="locale === 'en' ? 'OCID (Oracle Cloud Identifier) uniquely identifies this tenancy.' : 'OCID 为 Oracle Cloud 租户全局唯一标识符，隐私模式下仅显示末尾校验段。'">
            <span>ocid1.tenancy…<MaskedText :value="a.tenancyTail" /></span>
          </p>

          <div class="acct__tier">
            <span class="acct__tag" :class="`is-${a.tier}`">{{ t.accountsPage.tier[a.tier] }}</span>
            <span v-if="accountAgeText(a)" class="acct__age">{{ accountAgeText(a) }}</span>
            <span v-if="trialText(a)" class="acct__trial" :style="{ color: trialTone(a) }">
              {{ trialText(a) }}
            </span>
          </div>

          <div class="acct__regions">
            <span v-for="r in a.regions.slice(0, 2)" :key="r" class="acct__region mono">{{ r }}</span>
            <span v-if="a.regions.length > 2" class="acct__region mono">+{{ a.regions.length - 2 }}</span>
          </div>

          <!-- 正在校验时状态区骨架屏 -->
          <div v-if="a.status === 'checking'" class="acct__stats">
            <span class="skeleton" style="width: 56px; height: 32px" />
            <span class="skeleton" style="width: 56px; height: 32px" />
            <span class="skeleton" style="width: 56px; height: 32px" />
          </div>
          <div v-else class="acct__stats">
            <div><p class="acct__stat-label">{{ t.accountsPage.statInstances }}</p><p class="acct__stat mono">{{ instancesOf(a.id).length }}</p></div>
            <div><p class="acct__stat-label">{{ t.accountsPage.statRunning }}</p>
              <p class="acct__stat mono" style="color: var(--success)">{{ instancesOf(a.id).filter(i => i.state === 'RUNNING').length }}</p></div>
            <div><p class="acct__stat-label">{{ t.accountsPage.statStopped }}</p>
              <p class="acct__stat mono dim">{{ instancesOf(a.id).filter(i => i.state === 'STOPPED').length }}</p></div>
          </div>

          <div class="acct__quota">
            <span class="t-2xs dim">{{ t.accountsPage.armQuota }}</span>
            <span class="acct__track">
              <span v-if="!a.quota.unlimited.ocpu" class="acct__fill" :style="{
                width: pct(a.quota.ocpuUsed, a.quota.ocpuLimit) + '%',
                background: usageTone(a.quota.ocpuUsed, a.quota.ocpuLimit)
              }" />
            </span>
            <span class="mono t-2xs acct__quota-val"
                  :style="{ color: a.quota.unlimited.ocpu ? 'var(--muted-foreground)' : usageTone(a.quota.ocpuUsed, a.quota.ocpuLimit) }">
              <template v-if="a.quota.unlimited.ocpu">{{ a.quota.ocpuUsed }} OCPU · {{ t.accountsPage.unlimited }}</template>
              <template v-else>{{ a.quota.ocpuUsed }} / {{ a.quota.ocpuLimit }} OCPU</template>
            </span>
          </div>

          <div class="mt-3" @click.stop="openDrawer({ kind: 'account', id: a.id, tab: 'permissions' })">
            <DependencyChips :items="accountDepChips(a)" />
          </div>

          <footer class="acct__foot">
            <span class="acct__foot-status" :style="{ color: lampTone[a.status] }">
              <Icon :icon="statusIcon[a.status]" width="13" height="13" :class="a.status === 'checking' ? 'animate-spin' : ''" aria-hidden="true" />
              <span>{{ cardFooterStatusText(a) }}</span>
            </span>
            <button class="perm-badge" :class="`is-${permBadge(a).tone}`" :title="permBadge(a).title"
                    @click.stop="openDrawer({ kind: 'account', id: a.id, tab: 'permissions' })">
              {{ permBadge(a).text }}
            </button>
          </footer>
        </div>
      </article>
    </div>

    <SectionCard v-else :title="t.accountsPage.title" class="reveal">
      <div class="acct-table">
      <div class="table-head acols">
        <span>{{ t.accountsPage.colAccount }}</span><span>{{ t.accountsPage.colTier }}</span><span class="col-region">{{ t.accountsPage.colRegion }}</span>
        <span class="col-count num-col">{{ t.accountsPage.colInstances }}</span><span class="col-quota num-col">{{ t.accountsPage.colQuota }}</span>
        <span>{{ t.accountsPage.colChecked }}</span><span></span>
      </div>
      <div v-for="a in visibleAccounts" :key="a.id" class="table-row acols"
           :class="{ 'is-error': a.status === 'error', 'is-disabled': a.status === 'disabled' }"
           :style="{ '--c': acctColor(a.colorIndex) }"
           tabindex="0" @click="openDrawer({ kind: 'account', id: a.id, tab: 'overview' })"
           @keydown.enter="openDrawer({ kind: 'account', id: a.id, tab: 'overview' })">
        <span class="acct-bar" :style="{ background: acctColor(a.colorIndex) }" />

        <span class="cell lcell">
          <span class="lcell__top">
            <span class="acct__lamp" :style="{ '--l': lampTone[a.status] }"
                  :class="{ 'is-solid': a.status !== 'disabled', 'is-pulsing': a.status === 'checking' }" />
            <span class="lcell__alias">{{ a.alias }}</span>
            <a class="inline-flex items-center gap-0.5 text-xs underline" :href="buildCloudShellUrl(a.regions[0])" target="_blank" rel="noopener noreferrer" @click.stop @keydown.stop>
              <span>Cloud Shell</span>
              <Icon icon="tabler:arrow-up-right" width="12" height="12" aria-hidden="true" />
            </a>
            <span class="acct__code mono">{{ a.code }}</span>
          </span>
          <span class="lcell__sub"><MaskedText :value="a.email" kind="email" /></span>
        </span>

        <span class="cell lcell">
          <span class="lcell__top">
            <span class="acct__tag" :class="`is-${a.tier}`">{{ t.accountsPage.tier[a.tier] }}</span>
            <span v-if="trialText(a)" class="acct__trial" :style="{ color: trialTone(a) }">{{ trialText(a) }}</span>
          </span>
          <span class="lcell__sub">{{ accountAgeText(a) || t.accountsPage.ageUnknown }}</span>
        </span>

        <span class="cell mono t-xs dim col-region">
          {{ a.regions.slice(0, 2).join(' · ') }}<template v-if="a.regions.length > 2"> +{{ a.regions.length - 2 }}</template>
        </span>

        <span class="cell mono t-xs col-count num-col">
          {{ instancesOf(a.id).length }}
          <span class="dim-3">{{ t.accountsPage.runningOf(instancesOf(a.id).filter(i => i.state === 'RUNNING').length) }}</span>
        </span>

        <span class="cell lquota col-quota">
          <span class="acct__track">
            <span v-if="!a.quota.unlimited.ocpu" class="acct__fill" :style="{
              width: pct(a.quota.ocpuUsed, a.quota.ocpuLimit) + '%',
              background: usageTone(a.quota.ocpuUsed, a.quota.ocpuLimit)
            }" />
          </span>
          <span class="mono t-2xs acct__quota-val"
                :style="{ color: a.quota.unlimited.ocpu ? 'var(--muted-foreground)' : usageTone(a.quota.ocpuUsed, a.quota.ocpuLimit) }">
            <template v-if="a.quota.unlimited.ocpu">{{ a.quota.ocpuUsed }} · {{ t.accountsPage.unlimited }}</template>
            <template v-else>{{ a.quota.ocpuUsed }} / {{ a.quota.ocpuLimit }}</template>
          </span>
        </span>

        <span class="cell lcell">
          <span class="inline-flex items-center gap-1 t-xs" :style="{ color: lampTone[a.status] }">
            <Icon :icon="statusIcon[a.status]" width="13" height="13" :class="a.status === 'checking' ? 'animate-spin' : ''" aria-hidden="true" />
            <span>{{ accountStatusText(a) }}</span>
          </span>
          <button class="perm-badge perm-badge--inline" :class="`is-${permBadge(a).tone}`" :title="permBadge(a).title"
                  @click.stop="openDrawer({ kind: 'account', id: a.id, tab: 'permissions' })">
            {{ permBadge(a).text }}
          </button>
        </span>

        <span class="cell">
          <button type="button" class="acct__menu" :aria-label="t.accountsPage.accountMenu"
                  @click.stop="openDrawer({ kind: 'account', id: a.id, tab: 'keys' })">
            <Icon icon="tabler:dots" width="15" height="15" aria-hidden="true" />
          </button>
        </span>
      </div>
      </div>
    </SectionCard>
  </div>
</template>

<style scoped>
.acct-table {
  display: block;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  -webkit-overflow-scrolling: touch;
}
.head-actions { display: flex; align-items: center; gap: 10px; }
.acct__foot-status { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.perm-badge {
  margin-left: auto; flex: 0 0 auto; border: 0; cursor: pointer;
  font: inherit; font-size: 12px; line-height: 18px; padding: 0 8px; border-radius: var(--radius-full);
  color: var(--c-badge); background: var(--bg-badge);
}
.perm-badge:hover { filter: brightness(1.1); text-decoration: underline; }
.perm-badge--inline { margin-left: 0; align-self: flex-start; margin-top: 2px; }
.perm-badge.is-ok { --c-badge: var(--success); --bg-badge: var(--success-soft); }
.perm-badge.is-missing { --c-badge: var(--destructive); --bg-badge: var(--danger-soft); font-weight: 600; }
.perm-badge.is-unknown, .perm-badge.is-none { --c-badge: var(--muted-foreground); --bg-badge: var(--bg-inset); }

.segmented { display: inline-flex; border: 1px solid var(--border); border-radius: var(--radius-md); overflow: hidden; }
.segmented__btn {
  padding: 6px 12px; border: 0; background: transparent;
  color: var(--muted-foreground); font-size: 12px; cursor: pointer;
}
.segmented__btn + .segmented__btn { border-left: 1px solid var(--border); }
.segmented__btn:hover { background: var(--bg-hover); }
.segmented__btn.is-on { background: var(--bg-inset); color: var(--primary); }

/* 列表视图。列宽与实例表同源，保持两张表的视觉节奏一致。 */
.acols {
  display: grid; align-items: center;
  grid-template-columns: minmax(220px, 1.5fr) minmax(150px, 1fr) 130px 110px 150px minmax(140px, 1fr) 44px;
  gap: 12px; padding-left: 14px;
}
/* .cell 定义在 InstancesView 的 scoped 块里，这边拿不到。不补这一条，
   状态灯会退化成 inline 元素——width / height 全部失效，8px 的圆点被压成
   一根 2×18 的竖条，正好贴在左边的身份色条上，看起来像"红条中间有点绿"。 */
.cell { min-width: 0; padding-right: 12px; display: flex; align-items: center; gap: 8px; }
.table-row.acols { position: relative; height: 56px; cursor: pointer; }
.table-row.acols:hover { background: var(--bg-hover); }
.table-row.acols.is-error { background: color-mix(in srgb, var(--destructive) 5%, transparent); }
.table-row.acols.is-disabled { opacity: 0.55; }
.acols .acct-bar { position: absolute; left: 0; top: 0; bottom: 0; width: 3px; }

/* align-items 必须显式写 flex-start：.cell 给的是 center，
   在纵向 flex 里那是"水平居中"，整块内容会被推到列中间。 */
.lcell { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; min-width: 0; }
.lcell__top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.lcell__alias { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lcell__sub { font-size: 12px; color: var(--text-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lquota { display: flex; align-items: center; gap: 8px; }
.lquota .acct__track { flex: 1 1 auto; }

.acct__age { font-size: 12px; color: var(--text-tertiary); }
/* 不换行。升级号的上限曾经是一亿，"2 / 100000000 OCPU" 把这一行挤成三行，
   把卡片底部整个撑开。现在已经不显示那串数字了，但这条约束要留着：
   任何一个意外的长值都不该把卡片布局带歪。 */
.acct__quota-val { white-space: nowrap; flex: 0 0 auto; }

/* 窄屏收列。
 *
 * 卡片 .card 带 overflow: hidden（裁圆角用的），列放不下时不会出滚动条，
 * 而是被静默切掉——实测 1024px 下最后一列（⋯ 菜单）被切掉 307px，
 * 界面上看不出任何痕迹。所以必须主动收列，不能指望它自己挤。
 * 收的顺序按信息密度：先去区域，再去实例计数与配额条。 */
@media (max-width: 1279px) {
  .col-region { display: none; }
  .acols { grid-template-columns: minmax(210px, 1.5fr) minmax(150px, 1fr) 110px 150px minmax(140px, 1fr) 44px; }
}
@media (max-width: 1023px) {
  .col-quota, .col-count { display: none; }
  .acols { grid-template-columns: minmax(190px, 1.6fr) minmax(140px, 1fr) minmax(130px, 1fr) 44px; }
}

.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr)); gap: 16px; }
/* 账号卡骨架：左侧身份色条位置留一条灰，其余按卡片的几行文字排 */
.sk-acct { display: flex; overflow: hidden; min-height: 150px; }
.sk-acct__bar { width: 4px; flex: 0 0 auto; background: var(--bg-inset); }
.sk-acct__body { flex: 1 1 auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.acct { display: flex; overflow: hidden; cursor: pointer; transition: border-color var(--dur-fast); }
.acct:hover { border-color: var(--border-control); }
.acct:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.acct.is-error { border-color: var(--destructive); filter: saturate(0.72); }
.acct.is-disabled { opacity: 0.55; }
.acct__bar { width: 4px; flex: 0 0 auto; background: var(--c); }
.acct__body { flex: 1 1 auto; min-width: 0; padding: 20px; }
.acct__errbar {
  margin: -20px -20px 14px; padding: 7px 20px; background: var(--danger-soft);
  border-bottom: 1px solid var(--destructive); color: var(--destructive); font-size: 12px; font-weight: 600;
}
.acct__head { display: flex; align-items: center; gap: 9px; }
.acct__lamp {
  position: relative; width: 8px; height: 8px; flex: 0 0 auto;
  border-radius: var(--radius-full); border: 1.5px solid var(--l);
}
.acct__lamp.is-solid { background: var(--l); }
.acct__lamp.is-pulsing::after {
  content: ''; position: absolute; inset: -1.5px; border-radius: var(--radius-full);
  background: var(--l); animation: ring 2s ease-out infinite;
}
.acct__alias { margin: 0; flex: 1 1 auto; min-width: 0; font-size: 16px; line-height: 24px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acct__code { font-size: 12px; font-weight: 600; color: var(--c); padding: 2px 7px; border-radius: var(--radius-full); background: var(--bg-inset); }
.acct__menu { border: 0; background: none; color: var(--muted-foreground); cursor: pointer; font-size: 13px; }
.acct__mail { font-size: 12px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acct__tier { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.acct__tag {
  padding: 2px 8px; border-radius: var(--radius-full);
  font-size: 12px; font-weight: 600; letter-spacing: .02em;
  border: 1px solid var(--border); color: var(--muted-foreground);
}
.acct__tag.is-trial { border-color: color-mix(in srgb, var(--warning) 45%, transparent); color: var(--warning); }
.acct__tag.is-paid { border-color: color-mix(in srgb, var(--success) 45%, transparent); color: var(--success); }
.acct__trial { font-size: 12px; }
.acct__ocid { margin: 6px 0 0; font-size: 12px; color: var(--text-tertiary); }
.acct__regions { margin-top: 14px; display: flex; gap: 6px; flex-wrap: wrap; }
.acct__region {
  padding: 2px 8px; border-radius: var(--radius-full); border: 1px solid var(--border-subtle);
  background: var(--bg-inset); font-size: 12px; color: var(--muted-foreground);
}
.acct__stats { margin-top: 16px; display: flex; gap: 20px; }
.acct__stat-label { margin: 0; font-size: 12px; color: var(--text-tertiary); }
.acct__stat { margin: 0; font-size: 16px; font-weight: 600; }
.acct__quota { margin-top: 14px; display: grid; grid-template-columns: 66px 1fr 82px; gap: 10px; align-items: center; }
.acct__track { height: 6px; border-radius: var(--radius-full); background: var(--bg-inset); overflow: hidden; }
.acct__fill { display: block; height: 6px; border-radius: var(--radius-full); }
.acct__quota .mono { text-align: right; }
.acct__foot {
  margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border-subtle);
  display: flex; align-items: center; gap: 7px; font-size: 12px; flex-wrap: wrap;
}

@media (max-width: 767px) {
  .head-actions { justify-content: flex-end; }
  .head-actions .btn { width: 100%; }
  .acct__body { padding: 14px 16px; }
  .acct__errbar { margin: -14px -16px 12px; padding: 7px 16px; }
  .acct__menu { width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; border-radius: var(--radius-sm); }
  .acct__quota { grid-template-columns: 60px minmax(48px, 1fr) auto; gap: 8px; }
  .acct__stats { gap: 16px; justify-content: space-between; }
}
</style>
