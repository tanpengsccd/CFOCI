<script setup lang="ts">
/**
 * ⌘K / Ctrl+K 全局命令面板（CFSMX 标准）：
 * - 索引：全部三级导航页面、高频设置项（带 data-setting-id 滚动高亮定位）、实例（名称/IP/OCID）、账号（别名/代号/OCID）
 * - 严格中文 IME isComposing 保护
 * - 搜索结果绝不直接触发危险写操作
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { useOverlayStack } from '@/composables/useOverlayStack'
import { useDebouncedRef } from '@/composables/useDebouncedRef'
import { buildCommandCatalog, searchCommandCatalog, type CommandCatalogItem } from '@/lib/navigation'
import { acctColor } from '@/lib/format'
import MaskedText from '@/components/MaskedText.vue'

const router = useRouter()
const { state, accountById, openDrawer, toast } = useStore()

const query = ref('')
const {
  debounced: debouncedQuery,
  composing,
  onCompositionStart,
  onCompositionEnd,
  flush: flushQuery
} = useDebouncedRef(query, 180)
const inputRef = ref<HTMLInputElement | null>(null)
const palRef = ref<HTMLElement | null>(null)
const bodyRef = ref<HTMLElement | null>(null)
const activeIndex = ref(0)

const isEn = computed(() => locale.value === 'en')
const catalog = buildCommandCatalog()

useOverlayStack({
  active: () => state.paletteOpen,
  getContainer: () => palRef.value,
  onEscape: () => { state.paletteOpen = false },
  trapFocus: true,
  lockBackground: true
})

watch(() => state.paletteOpen, open => {
  activeIndex.value = 0
  if (open) requestAnimationFrame(() => inputRef.value?.focus())
  else query.value = ''
}, { immediate: true })

const q = computed(() => debouncedQuery.value.trim().toLowerCase())
watch(q, () => { activeIndex.value = 0 })

const navHits = computed(() => searchCommandCatalog(q.value, catalog, 8))

const instanceHits = computed(() => {
  const list = state.instances.filter(i =>
    !q.value || `${i.name} ${i.publicIp} ${i.privateIp} ${i.ipv6.join(' ')} ${i.id}`.toLowerCase().includes(q.value)
  )
  return list.slice(0, 5)
})

const accountHits = computed(() => {
  const list = state.accounts.filter(a =>
    !q.value || `${a.alias} ${a.code} ${a.email} ${a.tenancyOcid} ${a.tenancyTail}`.toLowerCase().includes(q.value)
  )
  return list.slice(0, 4)
})

type Hit =
  | { kind: 'nav'; item: CommandCatalogItem }
  | { kind: 'instance'; id: string }
  | { kind: 'account'; id: string }

const flatHits = computed<Hit[]>(() => [
  ...navHits.value.map(item => ({ kind: 'nav' as const, item })),
  ...instanceHits.value.map(i => ({ kind: 'instance' as const, id: i.id })),
  ...accountHits.value.map(a => ({ kind: 'account' as const, id: a.id }))
])

function scrollActiveIntoView() {
  void nextTick(() => {
    const activeEl = bodyRef.value?.querySelector<HTMLElement>('.pal__row.is-active')
    activeEl?.scrollIntoView({ block: 'nearest' })
  })
}

async function goNav(item: CommandCatalogItem) {
  state.paletteOpen = false
  if (item.action === 'toggle-privacy') {
    state.privacyMode = !state.privacyMode
    toast({
      tone: 'info',
      title: state.privacyMode
        ? (isEn.value ? 'Privacy mask enabled' : '已开启隐私脱敏模式')
        : (isEn.value ? 'Privacy mask disabled' : '已关闭隐私脱敏模式')
    })
    return
  }
  if (item.action === 'add-account') {
    openDrawer({ kind: 'add-account' })
    return
  }
  if (item.action === 'new-hunt') {
    if (state.accounts.some(a => a.status === 'ok')) {
      openDrawer({ kind: 'create-instance', defaultMode: 'hunt' })
    } else {
      toast({
        tone: 'warning',
        title: isEn.value ? 'Add a verified OCI account first' : '请先接入至少一个可用 OCI 账号'
      })
      openDrawer({ kind: 'add-account' })
    }
    return
  }
  if (item.to) await router.push(item.to)
}

function goInstance(id: string) {
  state.paletteOpen = false
  void router.push('/instances').then(() => openDrawer({ kind: 'instance', id }))
}

function goAccount(id: string) {
  state.paletteOpen = false
  void router.push('/accounts').then(() => openDrawer({ kind: 'account', id }))
}

function onPaletteKeydown(e: KeyboardEvent) {
  if (e.isComposing || composing.value || e.keyCode === 229) return
  const total = flatHits.value.length
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (total > 0) {
      activeIndex.value = (activeIndex.value + 1) % total
      scrollActiveIntoView()
    }
    return
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (total > 0) {
      activeIndex.value = (activeIndex.value - 1 + total) % total
      scrollActiveIntoView()
    }
    return
  }
  if (e.key === 'Enter') {
    if (debouncedQuery.value !== query.value) {
      flushQuery()
      activeIndex.value = 0
    }
    const hit = flatHits.value[activeIndex.value]
    if (!hit) return
    e.preventDefault()
    if (hit.kind === 'nav') void goNav(hit.item)
    else if (hit.kind === 'instance') goInstance(hit.id)
    else goAccount(hit.id)
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="state.paletteOpen"
      data-command-palette
      class="fixed inset-0 z-[70] flex items-start justify-center bg-black/50 px-4 pt-[11vh] backdrop-blur-[3px]"
      style="-webkit-backdrop-filter: blur(3px)"
      @click.self="state.paletteOpen = false"
    >
      <div
        ref="palRef"
        data-command-palette-dialog
        role="dialog"
        aria-modal="true"
        :aria-label="t.ui.paletteLabel"
        class="w-full max-w-[38rem] overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-2xl"
        @keydown="onPaletteKeydown"
      >
          <div class="flex h-13 items-center gap-2.5 rounded-t-2xl border-b border-border px-4 transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25 focus-within:ring-inset">
            <Icon icon="tabler:search" width="18" height="18" class="shrink-0 text-muted-foreground" />
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              :placeholder="isEn ? 'Search views, settings, instances, IPs or accounts…' : '搜索页面、设置项、实例名、IP、OCID 或账号…'"
              class="h-full min-w-0 flex-1 border-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
              @compositionstart="onCompositionStart"
              @compositionend="onCompositionEnd"
            >
            <button
              v-if="query"
              type="button"
              class="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
              :aria-label="t.common.close"
              @click="query = ''"
            >
              <Icon icon="tabler:x" width="14" height="14" />
            </button>
            <kbd class="hidden rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground sm:inline-block">
              Esc
            </kbd>
          </div>

          <div ref="bodyRef" role="listbox" class="max-h-[56dvh] overflow-y-auto p-2">
            <!-- 页面与设置 -->
            <template v-if="navHits.length">
              <div class="px-2.5 py-1.5 text-xs font-semibold text-muted-foreground">
                {{ isEn ? 'Navigation & Settings' : '页面与设置定位' }}
              </div>
              <button
                v-for="(item, idx) in navHits"
                :key="item.id"
                type="button"
                role="option"
                class="pal__row flex w-full cursor-pointer items-center gap-3 rounded-xl border-0 px-2.5 py-2 text-left"
                :class="activeIndex === idx ? 'is-active bg-accent text-accent-foreground' : 'bg-transparent text-foreground hover:bg-muted'"
                :aria-selected="activeIndex === idx"
                @mouseenter="activeIndex = idx"
                @click="goNav(item)"
              >
                <span class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-primary">
                  <Icon :icon="item.icon" width="16" height="16" />
                </span>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-xs font-semibold">{{ isEn ? item.titleEn : item.titleZh }}</div>
                  <div class="truncate text-xs text-muted-foreground">{{ isEn ? item.pathEn : item.pathZh }}</div>
                </div>
                <span class="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {{ item.badgeType === 'action'
                    ? (isEn ? 'Action' : '动作')
                    : item.badgeType === 'setting'
                      ? (isEn ? 'Setting' : '设置')
                      : (isEn ? 'View' : '页面') }}
                </span>
              </button>
            </template>

            <!-- 实例 -->
            <template v-if="instanceHits.length">
              <div class="mt-1 px-2.5 py-1.5 text-xs font-semibold text-muted-foreground">
                {{ t.ui.paletteInstances }}
              </div>
              <button
                v-for="(inst, idx) in instanceHits"
                :key="inst.id"
                type="button"
                role="option"
                class="pal__row flex w-full cursor-pointer items-center gap-3 rounded-xl border-0 px-2.5 py-2 text-left"
                :class="activeIndex === navHits.length + idx ? 'is-active bg-accent text-accent-foreground' : 'bg-transparent text-foreground hover:bg-muted'"
                :aria-selected="activeIndex === navHits.length + idx"
                @mouseenter="activeIndex = navHits.length + idx"
                @click="goInstance(inst.id)"
              >
                <span class="h-5 w-1 shrink-0 rounded-full" :style="{ background: acctColor(accountById(inst.accountId).colorIndex) }" />
                <span class="min-w-0 truncate text-xs font-semibold">{{ inst.name }}</span>
                <span class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                  <MaskedText :value="inst.publicIp" kind="ip" />
                </span>
                <span class="shrink-0 font-mono text-xs font-semibold" :style="{ color: acctColor(accountById(inst.accountId).colorIndex) }">
                  {{ accountById(inst.accountId).code }}
                </span>
              </button>
            </template>

            <!-- 账号 -->
            <template v-if="accountHits.length">
              <div class="mt-1 px-2.5 py-1.5 text-xs font-semibold text-muted-foreground">
                {{ t.ui.paletteAccounts }}
              </div>
              <button
                v-for="(acc, idx) in accountHits"
                :key="acc.id"
                type="button"
                role="option"
                class="pal__row flex w-full cursor-pointer items-center gap-3 rounded-xl border-0 px-2.5 py-2 text-left"
                :class="activeIndex === navHits.length + instanceHits.length + idx ? 'is-active bg-accent text-accent-foreground' : 'bg-transparent text-foreground hover:bg-muted'"
                :aria-selected="activeIndex === navHits.length + instanceHits.length + idx"
                @mouseenter="activeIndex = navHits.length + instanceHits.length + idx"
                @click="goAccount(acc.id)"
              >
                <span class="h-5 w-1 shrink-0 rounded-full" :style="{ background: acctColor(acc.colorIndex) }" />
                <span class="min-w-0 truncate text-xs font-semibold">{{ acc.alias }}</span>
                <span class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                  <MaskedText :value="acc.tenancyOcid || `ocid1…${acc.tenancyTail}`" kind="ocid" />
                </span>
                <span class="shrink-0 font-mono text-xs font-semibold" :style="{ color: acctColor(acc.colorIndex) }">
                  {{ acc.code }}
                </span>
              </button>
            </template>

            <p v-if="flatHits.length === 0" class="py-10 text-center text-xs text-muted-foreground">
              {{ t.ui.paletteEmpty }}
            </p>
          </div>
        </div>
      </div>
  </Teleport>
</template>
