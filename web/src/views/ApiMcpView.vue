<script setup lang="ts">
/**
 * /api-mcp 控制台（对标 CFSMX）：
 * - 顶部状态 KPI 条（REST API v1 + OpenAPI 3.1 / Streamable HTTP /mcp 工具统计 / OAuth 2.1 发现 / 活跃令牌数）
 * - SegmentedControl 三分段：
 *   1. API 令牌管理（静态 Token 列表、单层右侧 Sheet 签发 + Tier 2 二次验密、明文 Token 单次高亮展示）
 *   2. OAuth 2.1 授权客户端（Claude Web / Gemini Web 零密钥直连 + 授权记录吊销）
 *   3. 快速接入与工具清单（全部默认折叠的脱敏配置片段 + 实时 24 Tools / 5 Resources / 3 Prompts 目录）
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { fmtDateTime, locale, t } from '@/i18n'
import { pulseTabSwitch } from '@/lib/progress'
import { copy, formatDisplayVersion } from '@/lib/format'
import { mask } from '@/lib/mask'
import { useSecondTicker } from '@/lib/clock'
import {
  apiMcp,
  auth,
  errorText,
  type ApiMcpInfoDTO,
  type ApiTokenDTO,
  type ApiTokenScope
} from '@/api'
import { useStore } from '@/store'
import { useDebouncedRef } from '@/composables/useDebouncedRef'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import {
  buildMcpHttpSnippet,
  buildMcpStdioMultiSnippet,
  buildMcpStdioSingleSnippet,
  buildOpenApiCurlSnippet,
  buildUtoolsConfigSnippet,
  DEFAULT_EXAMPLE_ORIGIN,
  DEMO_TOKEN_PLACEHOLDER,
  formatOAuthClientId,
  formatTokenStatus,
  groupMcpTools,
  isTokenActive,
  normalizeOriginForSnippet,
  partitionTokens,
  TOKEN_EXPIRY_PRESETS,
  validateIssueTokenForm
} from '@/lib/wave4'
import { formatTagSummary } from '@/lib/tagChips'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import MaskedText from '@/components/MaskedText.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'

type ConsoleTab = 'tokens' | 'oauth' | 'guide'

const { state, toast, toastError } = useStore()
const route = useRoute()
const router = useRouter()
const isEn = computed(() => locale.value === 'en')

function normalizeConsoleTab(raw: unknown): ConsoleTab {
  if (raw === 'oauth' || raw === 'guide' || raw === 'tokens') return raw
  return 'tokens'
}

const activeTab = ref<ConsoleTab>(normalizeConsoleTab(route?.query?.tab))
watch(() => route?.query?.tab, (val) => {
  const next = normalizeConsoleTab(val)
  if (activeTab.value !== next) activeTab.value = next
})
function switchConsoleTab(val: string | number | boolean) {
  const next = normalizeConsoleTab(val)
  if (next === activeTab.value) return
  pulseTabSwitch()
  activeTab.value = next
  if (router && route) {
    const nextQuery = { ...route.query }
    if (next === 'tokens') delete nextQuery.tab
    else nextQuery.tab = next
    void router.replace({ path: route.path, query: nextQuery })
  }
}
const ideHttpGuideOpen = ref(false)
const loading = ref(false)
const busy = ref(false)
const tokens = ref<ApiTokenDTO[]>([])
const info = ref<ApiMcpInfoDTO | null>(null)
const toolSearch = ref('')
const {
  debounced: debouncedToolSearch,
  onCompositionStart: onToolSearchCompositionStart,
  onCompositionEnd: onToolSearchCompositionEnd
} = useDebouncedRef(toolSearch, 180)

// 签发新令牌单层右侧 Sheet
const issueDrawerOpen = ref(false)
const formName = ref('')
const formScope = ref<ApiTokenScope>('read')
const formExpiresDays = ref<number>(90)
const formAccountScopeMode = ref<'selected' | 'all'>('selected')
const formAccountIds = ref<string[]>([])
const formError = ref('')
const secNow = useSecondTicker()

// 单次明文 Token 高亮区（关闭或刷新后永不再显）
const newlyIssuedToken = ref('')
const newlyIssuedMeta = ref<{ name: string; scope: ApiTokenScope } | null>(null)

const currentOrigin = computed(() => {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return normalizeOriginForSnippet(window.location.origin)
  }
  return DEFAULT_EXAMPLE_ORIGIN
})

const mcpEndpointUrl = computed(() => {
  const raw = info.value?.mcpEndpoint?.trim()
  if (!raw) return `${currentOrigin.value}/mcp`
  return /^https?:\/\//i.test(raw) ? raw : `${currentOrigin.value}${raw.startsWith('/') ? '' : '/'}${raw}`
})

const openApiUrl = computed(() => {
  const raw = info.value?.openapiUrl?.trim()
  if (!raw) return `${currentOrigin.value}/api/v1/openapi.json`
  return /^https?:\/\//i.test(raw) ? raw : `${currentOrigin.value}${raw.startsWith('/') ? '' : '/'}${raw}`
})

const oauthProtectedUrl = computed(() => {
  const raw = info.value?.oauthProtectedResourceUrl?.trim()
  if (!raw) return `${currentOrigin.value}/.well-known/oauth-protected-resource`
  return /^https?:\/\//i.test(raw) ? raw : `${currentOrigin.value}${raw.startsWith('/') ? '' : '/'}${raw}`
})

const oauthAuthServerUrl = computed(() => {
  const raw = info.value?.oauthAuthServerUrl?.trim()
  if (!raw) return `${currentOrigin.value}/.well-known/oauth-authorization-server`
  return /^https?:\/\//i.test(raw) ? raw : `${currentOrigin.value}${raw.startsWith('/') ? '' : '/'}${raw}`
})

const partitioned = computed(() => partitionTokens(tokens.value))

const tabOptions = computed(() => [
  {
    value: 'tokens',
    label: isEn.value
      ? `API Tokens (${partitioned.value.staticTokens.length})`
      : `API 令牌管理 (${partitioned.value.staticTokens.length})`
  },
  {
    value: 'oauth',
    label: isEn.value
      ? `OAuth 2.1 Clients (${partitioned.value.oauthTokens.length})`
      : `OAuth 2.1 授权客户端 (${partitioned.value.oauthTokens.length})`
  },
  {
    value: 'guide',
    label: isEn.value ? 'Quick Connect & Catalog' : '快速接入与工具清单'
  }
])

const expiryOptions = computed(() =>
  TOKEN_EXPIRY_PRESETS.map(days => ({
    value: days,
    label: days === 0
      ? (isEn.value ? 'Never' : '永不过期')
      : (isEn.value ? `${days}d` : `${days} 天`)
  }))
)

const guardrailChips = computed<DepChipItem[]>(() => [
  {
    key: 'tier2',
    label: isEn.value ? 'Tier 2 Password Gate' : 'Tier 2 签发与吊销验密',
    status: 'ok'
  },
  {
    key: 'isolation',
    label: isEn.value ? '403 Credential Isolation' : '403 凭据硬隔离',
    status: 'ok',
    title: isEn.value
      ? 'Even full tokens are blocked from password, Passkey, token, and backup restore endpoints.'
      : '即使 full 作用域令牌，也被硬拦截禁止改密、管理 Passkey/Token 与系统恢复。'
  },
  {
    key: 'etag',
    label: isEn.value ? 'Weak ETag + uTools CORS' : '弱 ETag · uTools 兼容头',
    status: 'ok'
  }
])

// 脱敏接入代码片段（全部强制使用 https://oci.example.com 与 cfoci_demo_token_placeholder）
const mcpHttpSnippet = computed(() => buildMcpHttpSnippet(DEFAULT_EXAMPLE_ORIGIN, DEMO_TOKEN_PLACEHOLDER))
const mcpStdioSingleSnippet = computed(() => buildMcpStdioSingleSnippet(DEFAULT_EXAMPLE_ORIGIN, DEMO_TOKEN_PLACEHOLDER))
const mcpStdioMultiSnippet = computed(() => buildMcpStdioMultiSnippet(DEFAULT_EXAMPLE_ORIGIN))
const utoolsSnippet = computed(() => buildUtoolsConfigSnippet(DEFAULT_EXAMPLE_ORIGIN, DEMO_TOKEN_PLACEHOLDER))
const openApiCurlSnippet = computed(() => buildOpenApiCurlSnippet(DEFAULT_EXAMPLE_ORIGIN, DEMO_TOKEN_PLACEHOLDER))

const groupedTools = computed(() => {
  const q = debouncedToolSearch.value.trim().toLowerCase()
  const rawTools = info.value?.tools ?? []
  const filtered = q
    ? rawTools.filter(tool =>
        tool.name.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q) ||
        tool.scope.toLowerCase().includes(q)
      )
    : rawTools
  return groupMcpTools(filtered)
})

const toolCountDisplay = computed(() => info.value?.toolCount ?? info.value?.tools?.length ?? 24)
const resourceCountDisplay = computed(() => info.value?.resourceCount ?? info.value?.resources?.length ?? 5)
const promptCountDisplay = computed(() => info.value?.promptCount ?? info.value?.prompts?.length ?? 3)

function formatDate(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : fmtDateTime(d).replace(/\//g, '-')
}

function accountScopeSummary(accountIds?: string[]): string {
  if (!accountIds || accountIds.length === 0) {
    return isEn.value ? 'All accounts' : '全部账号'
  }
  const labels = accountIds.map(id => {
    const acc = state.accounts.find(a => a.id === id)
    return acc ? `${acc.code} · ${acc.alias}` : id
  })
  return formatTagSummary(labels).text
}

async function copyValue(value: string, labelZh: string, labelEn: string) {
  const ok = await copy(value)
  if (ok) {
    toast({ tone: 'success', title: isEn.value ? labelEn : labelZh })
  } else {
    toast({
      tone: 'warning',
      title: isEn.value ? 'Copy failed — please select and copy manually' : '复制失败，请手动选中复制'
    })
  }
}

function goQuickConnectGuide() {
  switchConsoleTab('guide')
  ideHttpGuideOpen.value = true
  void nextTick(() => {
    const section = document.querySelector<HTMLElement>('[data-setting-id="api-mcp-ide-http"]')
    if (!section) return
    const prefersReduced = typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    section.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'start' })
    section.querySelector<HTMLElement>('button[aria-expanded]')?.focus({ preventScroll: true })
  })
}

async function loadAll() {
  loading.value = true
  try {
    const [tokRes, infoRes] = await Promise.allSettled([
      apiMcp.listTokens(),
      apiMcp.info()
    ])
    if (tokRes.status === 'fulfilled') {
      tokens.value = Array.isArray(tokRes.value.items) ? tokRes.value.items : []
    } else {
      toastError(isEn.value ? 'Failed to load API tokens' : '加载 API 令牌列表失败', tokRes.reason)
    }
    if (infoRes.status === 'fulfilled') {
      info.value = infoRes.value
    }
  } finally {
    loading.value = false
  }
}

const confirmIssue = ref(false)
const issuePassword = ref('')
const passwordInput = ref<HTMLInputElement>()
const verifiedUntil = ref(0)
const isTier2Valid = computed(() => verifiedUntil.value > secNow.value)

function closeIssueDrawer() {
  issueDrawerOpen.value = false
  issuePassword.value = ''
}

function editIssue() {
  confirmIssue.value = false
  issuePassword.value = ''
  formError.value = ''
  nextTick(() => document.getElementById('token-name')?.focus())
}

function openIssueDrawer() {
  if (busy.value) return
  confirmIssue.value = false
  formName.value = ''
  formScope.value = 'read'
  formExpiresDays.value = 90
  if (state.accounts.length > 0) {
    formAccountScopeMode.value = 'selected'
    const filteredIds = [...state.accountFilter].filter(id => state.accounts.some(a => a.id === id))
    formAccountIds.value = filteredIds.length > 0 ? filteredIds : [state.accounts[0]!.id]
  } else {
    formAccountScopeMode.value = 'all'
    formAccountIds.value = []
  }
  formError.value = ''
  issueDrawerOpen.value = true
}

function selectAccountScopeMode(mode: 'selected' | 'all') {
  formAccountScopeMode.value = mode
  formError.value = ''
  if (mode === 'all') {
    formAccountIds.value = []
  } else if (formAccountIds.value.length === 0 && state.accounts.length > 0) {
    const filteredIds = [...state.accountFilter].filter(id => state.accounts.some(a => a.id === id))
    formAccountIds.value = filteredIds.length > 0 ? filteredIds : [state.accounts[0]!.id]
  }
}

function toggleAccountSelection(accountId: string) {
  if (formAccountIds.value.includes(accountId)) {
    formAccountIds.value = formAccountIds.value.filter(id => id !== accountId)
  } else {
    formAccountIds.value = [...formAccountIds.value, accountId]
  }
}

async function submitIssueToken() {
  if (busy.value) return
  if (state.accounts.length > 0 && formAccountScopeMode.value === 'selected' && formAccountIds.value.length === 0) {
    formError.value = isEn.value
      ? 'Select at least one OCI account, or explicitly switch to "All accounts".'
      : '请至少勾选 1 个 OCI 账号，或显式切换为「全部账号（含未来新增账号）」。'
    return
  }
  const effectiveAccountIds = formAccountScopeMode.value === 'all' ? [] : formAccountIds.value
  const check = validateIssueTokenForm({
    name: formName.value,
    scope: formScope.value,
    accountIds: effectiveAccountIds,
    expiresInDays: formExpiresDays.value
  }, locale.value)
  if (!check.valid || !check.payload) {
    formError.value = check.error
    return
  }
  formError.value = ''

  busy.value = true
  try {
    if (!confirmIssue.value) {
      const me = await auth.me()
      if (!issueDrawerOpen.value) return
      verifiedUntil.value = (me.passwordVerifiedUntil ?? 0) * 1000
      confirmIssue.value = true
      await nextTick()
      document.getElementById('issue-review')?.focus()
      passwordInput.value?.focus()
      return
    }
    if (!issuePassword.value && !isTier2Valid.value) {
      verifiedUntil.value = 0
      await nextTick()
      passwordInput.value?.focus()
      return
    }
    const res = await apiMcp.createToken({
      ...check.payload,
      admin_password: issuePassword.value || undefined
    })
    newlyIssuedToken.value = res.token || ''
    newlyIssuedMeta.value = {
      name: res.item?.name || check.payload.name,
      scope: res.item?.scope || check.payload.scope
    }
    closeIssueDrawer()
    activeTab.value = 'tokens'
    await loadAll()
    toast({
      tone: 'success',
      title: isEn.value ? 'API token issued' : 'API 令牌签发成功',
      body: isEn.value ? 'Copy the plaintext token now; it will never be shown again.' : '请立即复制上方明文令牌，关闭后将永不再显。'
    })
  } catch (err) {
    verifiedUntil.value = 0
    formError.value = errorText(err)
    nextTick(() => passwordInput.value?.focus())
  } finally {
    issuePassword.value = ''
    busy.value = false
  }
}

function dismissNewToken() {
  newlyIssuedToken.value = ''
  newlyIssuedMeta.value = null
}

async function revokeToken(item: ApiTokenDTO) {
  if (busy.value) return
  const isOauth = item.kind === 'oauth'
  const verified = await requestSecondaryPassword({
    title: isOauth
      ? (isEn.value ? 'Revoke OAuth 2.1 Grant (Tier 2)' : '吊销 OAuth 2.1 授权（Tier 2 二次验密）')
      : (isEn.value ? 'Revoke API Token (Tier 2)' : '吊销 API 令牌（Tier 2 二次验密）'),
    description: isEn.value
      ? `Revoking "${item.name || item.clientId || item.tokenPrefix}" takes effect immediately and cannot be undone.`
      : `吊销「${item.name || item.clientId || item.tokenPrefix}」后将立即失效且不可恢复，请先验证管理员密码。`,
    force: true
  })
  if (!verified.verified || !verified.password) return

  busy.value = true
  try {
    await apiMcp.revokeToken(item.id, verified.password)
    await loadAll()
    toast({
      tone: 'success',
      title: isOauth
        ? (isEn.value ? 'OAuth client revoked' : '已吊销 OAuth 2.1 客户端授权')
        : (isEn.value ? 'API token revoked' : '已吊销 API 令牌')
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to revoke token' : '吊销令牌失败', err)
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void loadAll()
})

onBeforeUnmount(() => {
  dismissNewToken()
})
</script>

<template>
  <div class="page space-y-5">
    <!-- 页头：单屏唯一实心 Primary 按钮（签发新令牌） -->
    <header class="page-head">
      <div class="min-w-0">
        <h1 class="page-title m-0">{{ isEn ? 'API / MCP & Ecosystem' : 'API / MCP 与生态' }}</h1>
        <p class="page-sub">
          {{ isEn
            ? 'REST API v1 (OpenAPI 3.1 + weak ETag), Streamable HTTP /mcp, OAuth 2.1 PKCE S256, and uTools plugin integration.'
            : '统一管理静态 API 令牌、OAuth 2.1 AI 客户端授权、Streamable HTTP /mcp 工具目录与 uTools 接入。' }}
        </p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <button type="button" class="btn" data-quick-connect-guide @click="goQuickConnectGuide">
          <Icon icon="tabler:plug-connected" width="15" height="15" />
          <span>{{ isEn ? 'Connect Claude / Cursor / uTools' : '快速接入 Claude / Cursor / uTools' }}</span>
        </button>
        <button type="button" class="btn" :disabled="loading" @click="loadAll">
          <Icon icon="tabler:refresh" width="15" height="15" :class="loading ? 'animate-spin' : ''" />
          <span>{{ t.common.refresh }}</span>
        </button>
        <button type="button" class="btn btn--primary" @click="openIssueDrawer">
          <Icon icon="tabler:plus" width="16" height="16" />
          <span>{{ isEn ? 'Issue New Token' : '签发新令牌' }}</span>
        </button>
      </div>
    </header>

    <!-- 顶部紧凑状态 KPI 条（四卡等高、底行对齐、1280/1440px 零截断零折行） -->
    <section class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="API & MCP Status">
      <article class="card flex min-h-[88px] flex-col justify-between gap-2 p-3.5">
        <div class="flex items-center justify-between gap-2">
          <span class="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon icon="tabler:api" width="15" height="15" class="shrink-0 text-primary" />
            <span class="truncate">REST API v1</span>
          </span>
          <span class="shrink-0 whitespace-nowrap rounded-md bg-success/12 px-1.5 py-0.5 text-xs font-semibold text-success">
            {{ isEn ? 'Online' : '运行中' }}
          </span>
        </div>
        <div class="flex min-h-7 items-center justify-between gap-2">
          <a
            :href="openApiUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex min-w-0 items-center gap-1 truncate font-mono text-xs font-semibold text-primary hover:underline"
          >
            <span class="truncate">OpenAPI 3.1 JSON</span>
            <Icon icon="tabler:external-link" width="13" height="13" class="shrink-0" />
          </a>
          <button
            type="button"
            class="btn btn--sm btn--ghost !h-7 !px-2"
            :aria-label="isEn ? 'Copy OpenAPI URL' : '复制 OpenAPI 地址'"
            @click="copyValue(openApiUrl, '已复制 OpenAPI 3.1 地址', 'OpenAPI URL copied')"
          >
            <Icon icon="tabler:copy" width="13" height="13" />
          </button>
        </div>
      </article>

      <article class="card flex min-h-[88px] flex-col justify-between gap-2 p-3.5">
        <div class="flex items-center justify-between gap-1.5">
          <span class="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon icon="tabler:plug-connected" width="15" height="15" class="shrink-0 text-primary" />
            <span class="truncate">Streamable /mcp</span>
          </span>
          <span class="shrink-0 whitespace-nowrap rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
            {{ formatDisplayVersion(info?.version || state.version) || 'RPC 2.0' }}
          </span>
        </div>
        <div
          class="flex min-h-7 items-center gap-1.5 whitespace-nowrap font-semibold text-foreground tabular-nums"
          :class="isEn ? 'text-xs tracking-tight' : 'text-xs'"
        >
          <span>{{ isEn ? `${toolCountDisplay} Tools` : `${toolCountDisplay} 工具` }}</span>
          <span class="text-muted-foreground/60">·</span>
          <span>{{ isEn ? `${resourceCountDisplay} Resources` : `${resourceCountDisplay} 资源` }}</span>
          <span class="text-muted-foreground/60">·</span>
          <span>{{ isEn ? `${promptCountDisplay} Prompts` : `${promptCountDisplay} 提示` }}</span>
        </div>
      </article>

      <article class="card flex min-h-[88px] flex-col justify-between gap-2 p-3.5">
        <div class="flex items-center justify-between gap-2">
          <span class="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon icon="tabler:shield-check" width="15" height="15" class="shrink-0 text-primary" />
            <span class="truncate">OAuth 2.1 PKCE</span>
          </span>
          <span class="shrink-0 whitespace-nowrap rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">RFC 9728</span>
        </div>
        <div class="flex min-h-7 items-center justify-between gap-2">
          <code class="truncate font-mono text-xs text-foreground">/.well-known/oauth-*</code>
          <button
            type="button"
            class="btn btn--sm btn--ghost !h-7 !px-2"
            :aria-label="isEn ? 'Copy MCP endpoint' : '复制 /mcp 端点'"
            @click="copyValue(mcpEndpointUrl, '已复制 /mcp 端点地址', 'MCP endpoint copied')"
          >
            <Icon icon="tabler:copy" width="13" height="13" />
          </button>
        </div>
      </article>

      <article class="card flex min-h-[88px] flex-col justify-between gap-2 p-3.5">
        <div class="flex items-center justify-between gap-2">
          <span class="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon icon="tabler:key" width="15" height="15" class="text-primary" />
            <span>{{ isEn ? 'Active Tokens & Grants' : '活跃令牌与授权' }}</span>
          </span>
        </div>
        <div class="flex min-h-7 items-baseline gap-2.5 font-mono whitespace-nowrap tabular-nums">
          <span class="text-base font-bold text-foreground">{{ partitioned.activeTotalCount }}</span>
          <span class="text-xs text-muted-foreground">
            {{ isEn
              ? `${partitioned.activeStaticCount} Static · ${partitioned.activeOauthCount} OAuth`
              : `静态 ${partitioned.activeStaticCount} · OAuth ${partitioned.activeOauthCount}` }}
          </span>
        </div>
      </article>
    </section>

    <!-- 新签发令牌单次明文安全高亮区 -->
    <section
      v-if="newlyIssuedToken"
      role="status"
      class="rounded-xl border border-primary/45 bg-success/10 p-4 space-y-3"
    >
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="space-y-1">
          <div class="flex flex-wrap items-center gap-2 text-sm font-semibold text-success">
            <Icon icon="tabler:key" width="16" height="16" />
            <span>
              {{ isEn
                ? `New API Token Issued: ${newlyIssuedMeta?.name || ''}`
                : `新令牌已签发：${newlyIssuedMeta?.name || ''}` }}
            </span>
            <span class="rounded-md bg-success/18 px-1.5 py-0.5 font-mono text-xs">
              {{ newlyIssuedMeta?.scope === 'full' ? 'full' : 'read' }}
            </span>
          </div>
          <p class="m-0 flex items-center gap-1.5 text-xs font-medium text-warning">
            <Icon icon="tabler:alert-triangle" width="14" height="14" class="shrink-0" />
            <span>
              {{ isEn
                ? 'This plaintext token is displayed ONCE only. Copy and store it safely before closing—it cannot be retrieved again.'
                : '此明文令牌仅本次展示一次，关闭或刷新页面后将永久无法再次查看，请立即复制保存。' }}
            </span>
          </p>
        </div>
        <button type="button" class="btn btn--sm" @click="dismissNewToken">
          <Icon icon="tabler:x" width="14" height="14" />
          <span>{{ isEn ? 'I have saved it' : '已保存，关闭' }}</span>
        </button>
      </div>

      <div class="flex flex-col gap-2 rounded-lg border border-primary/35 bg-card p-3 sm:flex-row sm:items-center">
        <code
          data-issued-token-value
          class="mono min-w-0 flex-1 break-all text-xs font-semibold text-foreground select-all"
        >{{ state.privacyMode ? mask(newlyIssuedToken, 'generic') : newlyIssuedToken }}</code>
        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <LockedControlGuard
            :locked="state.privacyMode"
            :block="false"
            :visible-reason="false"
            :reason="isEn ? 'Privacy mask is enabled. Disable privacy mode first to view and copy the plaintext token safely.' : '当前已开启隐私脱敏模式，为防误暴露明文密钥已暂停复制；请先关闭隐私脱敏后再查看和复制。'"
            :action-label="isEn ? 'Turn off Privacy Mask' : '关闭隐私脱敏'"
            :action="() => { state.privacyMode = false }"
          >
            <button
              type="button"
              data-copy-issued-token
              class="btn btn--sm border-emerald-600/40 bg-success/15 font-semibold text-emerald-900 hover:bg-success/25 dark:text-emerald-200"
              @click="copyValue(newlyIssuedToken, '已复制明文令牌', 'Plaintext token copied')"
            >
              <Icon icon="tabler:copy" width="14" height="14" />
              <span>{{ isEn ? 'Copy Token' : '一键复制令牌' }}</span>
            </button>
          </LockedControlGuard>
          <button
            type="button"
            class="btn btn--sm"
            @click="goQuickConnectGuide"
          >
            <Icon icon="tabler:plug-connected" width="14" height="14" />
            <span>{{ isEn ? 'Connect Claude / Cursor / uTools' : '去接入 Claude / Cursor / uTools' }}</span>
          </button>
        </div>
      </div>
      <div
        v-if="state.privacyMode"
        data-issued-token-privacy-hint
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning"
      >
        <span class="flex items-center gap-1.5">
          <Icon icon="tabler:eye-off" width="14" height="14" class="shrink-0" />
          <span>
            {{ isEn
              ? 'Privacy mask is active: the newly issued token is masked and direct copying is paused to prevent screen-share leaks.'
              : '隐私脱敏模式已开启：新签发明文令牌已自动打码并暂停复制以防截屏/录屏泄露。' }}
          </span>
        </span>
        <button
          type="button"
          class="btn btn--xs shrink-0"
          @click="state.privacyMode = false"
        >
          {{ isEn ? 'Reveal Plaintext' : '暂时关闭隐私脱敏' }}
        </button>
      </div>
    </section>

    <!-- 分段控制（不与左侧主导航冲突） -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <SegmentedControl
        :model-value="activeTab"
        :options="tabOptions"
        :aria-label="isEn ? 'API and MCP console views' : 'API 与 MCP 控制台视图'"
        data-api-mcp-tabs
        @update:model-value="switchConsoleTab"
      />
      <DependencyChips :items="guardrailChips" />
    </div>

    <!-- 分段 1：API 令牌管理 -->
    <template v-if="activeTab === 'tokens'">
      <section class="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs leading-5 text-amber-950 dark:text-amber-200">
        <div class="flex items-start gap-2">
          <Icon icon="tabler:shield-lock" width="16" height="16" class="mt-0.5 shrink-0" />
          <div>
            <strong class="font-semibold">{{ isEn ? 'Hard Credential Isolation:' : '安全护栏 · 凭据硬隔离：' }}</strong>
            <span>
              {{ isEn
                ? 'Even full-scope API tokens are hard-blocked (HTTP 403 credential_modification_forbidden) from changing admin passwords, managing Passkeys/tokens, exporting OCI private keys, or restoring system backups.'
                : '即使签发 full（完整运维）作用域令牌，后端依然硬拦截（HTTP 403 credential_modification_forbidden）禁止修改管理员密码、管理 Passkey/Token、导出明文私钥及执行系统恢复。' }}
            </span>
          </div>
        </div>
      </section>

      <section class="card overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 sm:px-5">
          <div class="flex items-center gap-2">
            <h2 class="m-0 text-sm font-semibold text-foreground">
              {{ isEn ? 'Static API Tokens' : '静态 API 令牌' }}
            </h2>
            <span class="rounded-full bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
              {{ partitioned.staticTokens.length }}
            </span>
          </div>
          <span class="text-xs text-muted-foreground">
            {{ isEn ? 'Accepts Authorization: Bearer or X-API-Key' : '支持 Authorization: Bearer 与 X-API-Key 双轨请求头' }}
          </span>
        </div>

        <SkeletonRows v-if="loading && partitioned.staticTokens.length === 0" :rows="4" />
        <EmptyState
          v-else-if="partitioned.staticTokens.length === 0"
          :title="isEn ? 'No static API tokens yet' : '尚未签发静态 API 令牌'"
          :sub="isEn
            ? 'Issue a scoped read or full token for IDE MCP clients, uTools plugins, or automation scripts.'
            : '点击右上角「签发新令牌」即可创建支持 read / full 作用域与账号白名单的令牌。'"
          :action-label="isEn ? 'Issue New Token' : '签发新令牌'"
          @action="openIssueDrawer"
        />
        <template v-else>
          <!-- 桌面表格视图 -->
          <div class="hidden overflow-x-auto md:block">
            <table class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="border-b border-border bg-muted/50 text-muted-foreground">
                  <th class="px-4 py-2.5 font-medium">{{ isEn ? 'Name & Prefix' : '名称与前缀' }}</th>
                  <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Scope' : '作用域' }}</th>
                  <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Account Scope' : '账号范围' }}</th>
                  <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Last Used' : '最近使用' }}</th>
                  <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Status & Expiry' : '状态与有效期' }}</th>
                  <th class="px-4 py-2.5 text-right font-medium">{{ isEn ? 'Actions' : '操作' }}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border">
                <tr v-for="item in partitioned.staticTokens" :key="item.id" class="hover:bg-muted/40">
                  <td class="px-4 py-3">
                    <div class="font-semibold text-foreground">{{ item.name }}</div>
                    <code class="mono text-xs text-muted-foreground">{{ item.tokenPrefix || 'cfoci_****' }}</code>
                  </td>
                  <td class="px-3 py-3">
                    <span
                      class="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold"
                      :class="item.scope === 'full'
                        ? 'bg-warning/14 text-warning'
                        : 'bg-success/12 text-success'"
                    >
                      {{ item.scope === 'full' ? (isEn ? 'full' : '完整 full') : (isEn ? 'read' : '只读 read') }}
                    </span>
                  </td>
                  <td class="px-3 py-3 text-muted-foreground">
                    {{ accountScopeSummary(item.accountIds) }}
                  </td>
                  <td class="px-3 py-3">
                    <div class="mono text-xs text-foreground tabular-nums">{{ formatDate(item.lastUsedAt) }}</div>
                    <div v-if="item.lastUsedIp" class="mono text-xs text-muted-foreground">
                      <MaskedText :value="item.lastUsedIp" kind="ip" />
                    </div>
                  </td>
                  <td class="px-3 py-3">
                    <span
                      class="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold"
                      :class="formatTokenStatus(item, locale).tone === 'success'
                        ? 'bg-success/12 text-success'
                        : formatTokenStatus(item, locale).tone === 'warning'
                          ? 'bg-warning/14 text-warning'
                          : 'bg-destructive/12 text-destructive'"
                    >
                      {{ formatTokenStatus(item, locale).label }}
                    </span>
                    <div class="mt-0.5 mono text-xs text-muted-foreground tabular-nums">
                      {{ item.expiresAt ? formatDate(item.expiresAt) : (isEn ? 'Never expires' : '永不过期') }}
                    </div>
                  </td>
                  <td class="px-4 py-3 text-right">
                    <button
                      v-if="isTokenActive(item)"
                      type="button"
                      class="btn btn--sm btn--danger"
                      :disabled="busy"
                      @click="revokeToken(item)"
                    >
                      <Icon icon="tabler:key-off" width="14" height="14" />
                      <span>{{ isEn ? 'Revoke' : '吊销' }}</span>
                    </button>
                    <span v-else class="text-xs text-muted-foreground">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 移动摘要卡（320px–767px 无横向滚动溢出） -->
          <div class="divide-y divide-border md:hidden">
            <article v-for="item in partitioned.staticTokens" :key="item.id" class="space-y-2.5 p-4 text-xs">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="truncate text-sm font-semibold text-foreground">{{ item.name }}</div>
                  <code class="mono text-xs text-muted-foreground">{{ item.tokenPrefix || 'cfoci_****' }}</code>
                </div>
                <span
                  class="shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold"
                  :class="formatTokenStatus(item, locale).tone === 'success'
                    ? 'bg-success/12 text-success'
                    : formatTokenStatus(item, locale).tone === 'warning'
                      ? 'bg-warning/14 text-warning'
                      : 'bg-destructive/12 text-destructive'"
                >
                  {{ formatTokenStatus(item, locale).label }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-muted-foreground">
                <span
                  class="rounded-md px-2 py-0.5 text-xs font-semibold"
                  :class="item.scope === 'full'
                    ? 'bg-warning/14 text-warning'
                    : 'bg-success/12 text-success'"
                >
                  {{ item.scope === 'full' ? (isEn ? 'full' : '完整 full') : (isEn ? 'read' : '只读 read') }}
                </span>
                <span>{{ accountScopeSummary(item.accountIds) }}</span>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
                <span class="mono tabular-nums">
                  {{ isEn ? 'Last used: ' : '最近使用：' }}{{ formatDate(item.lastUsedAt) }}
                </span>
                <button
                  v-if="isTokenActive(item)"
                  type="button"
                  class="btn btn--sm btn--danger min-h-10"
                  :disabled="busy"
                  @click="revokeToken(item)"
                >
                  {{ isEn ? 'Revoke' : '吊销' }}
                </button>
              </div>
            </article>
          </div>
        </template>
      </section>
    </template>

    <!-- 分段 2：OAuth 2.1 授权客户端 -->
    <template v-else-if="activeTab === 'oauth'">
      <section class="card card-pad space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="space-y-1">
            <h2 class="m-0 text-sm font-semibold text-foreground">
              {{ isEn ? 'Zero-Secret Direct Connect for Claude Web & Gemini Web' : 'Claude Web / Gemini Web 零密钥直连（OAuth 2.1）' }}
            </h2>
            <p class="m-0 text-xs leading-5 text-muted-foreground">
              {{ isEn
                ? 'Paste the /mcp URL below into your Remote MCP connector. Discovery (RFC 9728/8414), dynamic registration (RFC 7591), and PKCE S256 happen automatically.'
                : '在远程 MCP 连接器中直接填入下方 /mcp 地址，客户端自动完成发现（RFC 9728/8414）、动态注册（RFC 7591）与 PKCE S256 授权，无需复制静态密钥。' }}
            </p>
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 lg:grid-cols-3">
          <div class="rounded-lg border border-border bg-muted/40 p-3">
            <div class="mb-1 text-xs font-medium text-muted-foreground">Streamable HTTP /mcp</div>
            <div class="flex items-center justify-between gap-2">
              <code class="mono truncate text-xs text-foreground">{{ mcpEndpointUrl }}</code>
              <button
                type="button"
                class="btn btn--sm shrink-0"
                @click="copyValue(mcpEndpointUrl, '已复制 /mcp 直连地址', 'MCP URL copied')"
              >
                <Icon icon="tabler:copy" width="13" height="13" />
                <span>{{ t.common.copy }}</span>
              </button>
            </div>
          </div>

          <div class="rounded-lg border border-border bg-muted/40 p-3">
            <div class="mb-1 text-xs font-medium text-muted-foreground">OAuth Protected Resource (RFC 9728)</div>
            <div class="flex items-center justify-between gap-2">
              <code class="mono truncate text-xs text-foreground">{{ oauthProtectedUrl }}</code>
              <button
                type="button"
                class="btn btn--sm shrink-0"
                @click="copyValue(oauthProtectedUrl, '已复制资源发现端点', 'Protected resource URL copied')"
              >
                <Icon icon="tabler:copy" width="13" height="13" />
                <span>{{ t.common.copy }}</span>
              </button>
            </div>
          </div>

          <div class="rounded-lg border border-border bg-muted/40 p-3">
            <div class="mb-1 text-xs font-medium text-muted-foreground">OAuth Authorization Server (RFC 8414)</div>
            <div class="flex items-center justify-between gap-2">
              <code class="mono truncate text-xs text-foreground">{{ oauthAuthServerUrl }}</code>
              <button
                type="button"
                class="btn btn--sm shrink-0"
                @click="copyValue(oauthAuthServerUrl, '已复制授权服务器元数据端点', 'Auth server URL copied')"
              >
                <Icon icon="tabler:copy" width="13" height="13" />
                <span>{{ t.common.copy }}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="card overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 sm:px-5">
          <div class="flex items-center gap-2">
            <h2 class="m-0 text-sm font-semibold text-foreground">
              {{ isEn ? 'Authorized OAuth 2.1 Clients' : '已授权 OAuth 2.1 客户端记录' }}
            </h2>
            <span class="rounded-full bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
              {{ partitioned.oauthTokens.length }}
            </span>
          </div>
        </div>

        <SkeletonRows v-if="loading && partitioned.oauthTokens.length === 0" :rows="3" />
        <EmptyState
          v-else-if="partitioned.oauthTokens.length === 0"
          :title="isEn ? 'No OAuth 2.1 clients connected yet' : '暂无 OAuth 2.1 已授权客户端'"
          :sub="isEn
            ? 'Connect Claude Web or Gemini Web to the /mcp endpoint above to authorize via OAuth 2.1.'
            : '在 Claude Web 或 Gemini Web 添加上方 /mcp 地址并完成浏览器授权后，记录将展示在此并支持随时一键吊销。'"
        />
        <div v-else class="divide-y divide-border">
          <div
            v-for="item in partitioned.oauthTokens"
            :key="item.id"
            class="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
          >
            <div class="min-w-0 flex-1 overflow-hidden space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span
                  class="max-w-full truncate text-sm font-semibold text-foreground"
                  :title="item.name || item.clientId || 'OAuth Client'"
                >
                  {{ item.name || formatOAuthClientId(item.clientId) || 'OAuth Client' }}
                </span>
                <span
                  class="rounded-md px-2 py-0.5 font-mono text-xs font-semibold"
                  :class="item.scope === 'full'
                    ? 'bg-warning/14 text-warning'
                    : 'bg-success/12 text-success'"
                >
                  {{ item.scope === 'full' ? 'mcp:full' : 'mcp:read' }}
                </span>
                <span
                  class="rounded-md px-2 py-0.5 text-xs font-semibold"
                  :class="formatTokenStatus(item, locale).tone === 'success'
                    ? 'bg-success/12 text-success'
                    : formatTokenStatus(item, locale).tone === 'warning'
                      ? 'bg-warning/14 text-warning'
                      : 'bg-destructive/12 text-destructive'"
                >
                  {{ formatTokenStatus(item, locale).label }}
                </span>
              </div>
              <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span
                  v-if="item.clientId"
                  class="inline-flex max-w-full min-w-0 items-center gap-1"
                >
                  <span
                    class="mono block max-w-full truncate"
                    :title="item.clientId"
                  >
                    client_id: {{ formatOAuthClientId(item.clientId) }}
                  </span>
                  <button
                    type="button"
                    class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    :title="isEn ? 'Copy full client_id' : '复制完整 client_id'"
                    :aria-label="isEn ? 'Copy full client_id' : '复制完整 client_id'"
                    @click="copyValue(item.clientId, '已复制完整 client_id', 'Full client_id copied')"
                  >
                    <Icon icon="tabler:copy" width="12" height="12" />
                  </button>
                </span>
                <span class="mono shrink-0">{{ item.tokenPrefix }}</span>
                <span class="mono shrink-0 tabular-nums">
                  {{ isEn ? 'Last used: ' : '最近使用：' }}{{ formatDate(item.lastUsedAt || item.createdAt) }}
                </span>
                <span v-if="item.lastUsedIp" class="mono shrink-0">
                  <MaskedText :value="item.lastUsedIp" kind="ip" />
                </span>
              </div>
            </div>

            <div class="shrink-0 self-end whitespace-nowrap sm:self-center">
              <button
                v-if="isTokenActive(item)"
                type="button"
                class="btn btn--sm btn--danger"
                :disabled="busy"
                @click="revokeToken(item)"
              >
                <Icon icon="tabler:key-off" width="14" height="14" />
                <span>{{ isEn ? 'Revoke Grant' : '一键吊销' }}</span>
              </button>
              <span v-else class="mono text-xs text-muted-foreground tabular-nums">
                {{ formatDate(item.revokedAt || item.expiresAt) }}
              </span>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- 分段 3：快速接入与工具清单（低频代码片段与清单默认折叠） -->
    <template v-else>
      <div class="space-y-3">
        <CollapsibleSection
          id="api-mcp-ide-http"
          v-model:open="ideHttpGuideOpen"
          :title="isEn ? 'IDE / CLI Streamable HTTP MCP JSON' : 'IDE / CLI Streamable HTTP MCP 接入配置'"
          :subtitle="isEn ? 'Claude Desktop, Claude Code, Cursor, Gemini CLI (sanitized example)' : '适用于 Claude Desktop / Claude Code / Cursor / Gemini CLI（脱敏示例，按需展开）'"
          icon="tabler:code"
          badge="Streamable HTTP"
        >
          <div class="space-y-3">
            <pre class="m-0 overflow-x-auto rounded-xl border border-border bg-muted/60 p-3.5 font-mono text-xs leading-5 text-foreground">{{ mcpHttpSnippet }}</pre>
            <button
              type="button"
              class="btn btn--sm"
              @click="copyValue(mcpHttpSnippet, '已复制 Streamable HTTP MCP 配置', 'Streamable HTTP snippet copied')"
            >
              <Icon icon="tabler:copy" width="14" height="14" />
              <span>{{ isEn ? 'Copy HTTP MCP JSON' : '一键复制 JSON 配置' }}</span>
            </button>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          id="api-mcp-stdio-bridge"
          :title="isEn ? 'scripts/mcp-stdio-bridge.mjs (Single & Multi-Site)' : 'scripts/mcp-stdio-bridge.mjs 单站 / 多站聚合桥接配置'"
          :subtitle="isEn ? 'Zero-dependency Node.js >= 20 stdio bridge with 10-min metadata cache' : '零依赖 Node.js ≥ 20 stdio 桥接，多站聚合自动注入 site 参数与 cfoci_list_sites'"
          icon="tabler:terminal-2"
          badge="stdio Bridge"
          :default-open="false"
        >
          <div class="space-y-4">
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-foreground">{{ isEn ? 'Single-Site Mode' : '单站点模式' }}</span>
                <button
                  type="button"
                  class="btn btn--sm"
                  @click="copyValue(mcpStdioSingleSnippet, '已复制单站 stdio 配置', 'Single-site stdio snippet copied')"
                >
                  <Icon icon="tabler:copy" width="14" height="14" />
                  <span>{{ t.common.copy }}</span>
                </button>
              </div>
              <pre class="m-0 overflow-x-auto rounded-xl border border-border bg-muted/60 p-3.5 font-mono text-xs leading-5 text-foreground">{{ mcpStdioSingleSnippet }}</pre>
            </div>

            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-foreground">{{ isEn ? 'Multi-Site Aggregation (CFOCI_SITES)' : '多站聚合模式（CFOCI_SITES）' }}</span>
                <button
                  type="button"
                  class="btn btn--sm"
                  @click="copyValue(mcpStdioMultiSnippet, '已复制多站聚合 stdio 配置', 'Multi-site stdio snippet copied')"
                >
                  <Icon icon="tabler:copy" width="14" height="14" />
                  <span>{{ t.common.copy }}</span>
                </button>
              </div>
              <pre class="m-0 overflow-x-auto rounded-xl border border-border bg-muted/60 p-3.5 font-mono text-xs leading-5 text-foreground">{{ mcpStdioMultiSnippet }}</pre>
            </div>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          id="api-mcp-utools"
          :title="isEn ? 'uTools Desktop Plugin Integration' : 'uTools 桌面插件接入与兼容说明'"
          :subtitle="isEn ? '/api/v1/me self-check, weak ETag, and X-CFOCI-Token-Scope CORS exposure' : '兼容 /api/v1/me 一键测通、X-CFOCI-Token-Scope 作用域响应头与弱 ETag'"
          icon="tabler:apps"
          badge="uTools Ready"
          :default-open="false"
        >
          <div class="space-y-3 text-xs leading-5 text-muted-foreground">
            <p class="m-0">
              {{ isEn
                ? 'CFOCI exposes X-CFOCI-Token-Scope, ETag, and X-Request-Id via Access-Control-Expose-Headers. Desktop plugins call GET /api/v1/me to verify connectivity and inspect the active token scope.'
                : '服务端 CORS 显式暴露 X-CFOCI-Token-Scope、ETag 与 X-Request-Id 响应头；uTools 插件填入面板地址与静态令牌后，调用 GET /api/v1/me 即可完成测通并识别当前令牌作用域（read / full）。' }}
            </p>
            <pre class="m-0 overflow-x-auto rounded-xl border border-border bg-muted/60 p-3.5 font-mono text-xs leading-5 text-foreground">{{ utoolsSnippet }}</pre>
            <button
              type="button"
              class="btn btn--sm"
              @click="copyValue(utoolsSnippet, '已复制 uTools 接入参考', 'uTools reference copied')"
            >
              <Icon icon="tabler:copy" width="14" height="14" />
              <span>{{ isEn ? 'Copy uTools Config' : '复制 uTools 接入配置' }}</span>
            </button>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          id="api-mcp-openapi-curl"
          :title="isEn ? 'OpenAPI 3.1 & curl Examples' : 'OpenAPI 3.1 与 curl 调用示例'"
          :subtitle="isEn ? 'Sanitized REST API v1 commands using oci.example.com' : '脱敏 REST API v1 命令行示例与规范地址'"
          icon="tabler:file-code"
          badge="OpenAPI 3.1"
          :default-open="false"
        >
          <div class="space-y-3">
            <pre class="m-0 overflow-x-auto rounded-xl border border-border bg-muted/60 p-3.5 font-mono text-xs leading-5 text-foreground">{{ openApiCurlSnippet }}</pre>
            <button
              type="button"
              class="btn btn--sm"
              @click="copyValue(openApiCurlSnippet, '已复制 curl 示例', 'curl examples copied')"
            >
              <Icon icon="tabler:copy" width="14" height="14" />
              <span>{{ isEn ? 'Copy curl Examples' : '一键复制 curl 示例' }}</span>
            </button>
          </div>
        </CollapsibleSection>

        <!-- 实时渲染后端 /api/api-mcp/info 的 24 Tools / 5 Resources / 3 Prompts 目录 -->
        <CollapsibleSection
          id="api-mcp-tools-catalog"
          :title="isEn ? `MCP Tools Catalog (${toolCountDisplay})` : `MCP 工具目录（${toolCountDisplay} 个工具）`"
          :subtitle="isEn ? 'Live tool inventory grouped by mcp:read and mcp:full scopes' : '实时读取 /api/api-mcp/info，按只读（mcp:read）与运维写（mcp:full）分组展示'"
          icon="tabler:tool"
          :badge="`${toolCountDisplay} Tools`"
          tone="on"
          :default-open="false"
        >
          <div class="space-y-4">
            <div class="relative max-w-sm">
              <Icon icon="tabler:search" width="15" height="15" class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
              <input
                v-model="toolSearch"
                type="text"
                class="input h-9 w-full pl-9 text-xs"
                :placeholder="isEn ? 'Filter MCP tools by name or description…' : '按工具名或说明筛选 MCP 工具…'"
                :aria-label="isEn ? 'Filter MCP tools' : '筛选 MCP 工具'"
                @compositionstart="onToolSearchCompositionStart"
                @compositionend="onToolSearchCompositionEnd"
              >
            </div>

            <p v-if="!info?.tools?.length" class="m-0 text-xs text-muted-foreground">
              {{ isEn ? 'Tool metadata will appear once /api/api-mcp/info responds.' : '正在等待后端 /api/api-mcp/info 返回实时工具目录。' }}
            </p>

            <template v-else>
              <div v-if="groupedTools.readTools.length > 0" class="space-y-2">
                <div class="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <span class="rounded-md bg-success/12 px-2 py-0.5 font-mono text-xs text-success">mcp:read</span>
                  <span>{{ isEn ? `Read-only Tools (${groupedTools.readTools.length})` : `只读巡检工具（${groupedTools.readTools.length}）` }}</span>
                </div>
                <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <div
                    v-for="tool in groupedTools.readTools"
                    :key="tool.name"
                    class="rounded-lg border border-border bg-muted/30 p-3"
                  >
                    <code class="mono text-xs font-semibold text-foreground">{{ tool.name }}</code>
                    <p class="mt-1 mb-0 text-xs leading-5 text-muted-foreground">{{ tool.description }}</p>
                  </div>
                </div>
              </div>

              <div v-if="groupedTools.fullTools.length > 0" class="space-y-2">
                <div class="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <span class="rounded-md bg-warning/14 px-2 py-0.5 font-mono text-xs text-warning">mcp:full</span>
                  <span>{{ isEn ? `Operations Write Tools (${groupedTools.fullTools.length})` : `运维写操作工具（${groupedTools.fullTools.length}）` }}</span>
                </div>
                <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                  <div
                    v-for="tool in groupedTools.fullTools"
                    :key="tool.name"
                    class="rounded-lg border border-border bg-muted/30 p-3"
                  >
                    <code class="mono text-xs font-semibold text-foreground">{{ tool.name }}</code>
                    <p class="mt-1 mb-0 text-xs leading-5 text-muted-foreground">{{ tool.description }}</p>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          id="api-mcp-resources-prompts"
          :title="isEn ? `MCP Resources (${resourceCountDisplay}) & Prompts (${promptCountDisplay})` : `MCP Resources（${resourceCountDisplay}）与 Prompts（${promptCountDisplay}）`"
          :subtitle="isEn ? 'Read-only context URIs and prebuilt ops audit prompts' : '只读上下文资源 URI 与内置运维审计提示词模板'"
          icon="tabler:book"
          :badge="`${resourceCountDisplay} + ${promptCountDisplay}`"
          :default-open="false"
        >
          <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div class="space-y-2">
              <h3 class="m-0 text-xs font-semibold text-foreground">Resources</h3>
              <ul v-if="info?.resources?.length" class="m-0 list-none space-y-2 p-0">
                <li
                  v-for="res in info.resources"
                  :key="res.uri"
                  class="rounded-lg border border-border bg-muted/30 p-3"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <code class="mono text-xs font-semibold text-primary">{{ res.uri }}</code>
                    <span class="text-xs text-muted-foreground">{{ res.name }}</span>
                  </div>
                  <p class="mt-1 mb-0 text-xs text-muted-foreground">{{ res.description }}</p>
                </li>
              </ul>
              <p v-else class="m-0 text-xs text-muted-foreground">—</p>
            </div>

            <div class="space-y-2">
              <h3 class="m-0 text-xs font-semibold text-foreground">Prompts</h3>
              <ul v-if="info?.prompts?.length" class="m-0 list-none space-y-2 p-0">
                <li
                  v-for="pr in info.prompts"
                  :key="pr.name"
                  class="rounded-lg border border-border bg-muted/30 p-3"
                >
                  <code class="mono text-xs font-semibold text-foreground">{{ pr.name }}</code>
                  <p class="mt-1 mb-0 text-xs text-muted-foreground">{{ pr.description }}</p>
                </li>
              </ul>
              <p v-else class="m-0 text-xs text-muted-foreground">—</p>
            </div>
          </div>
        </CollapsibleSection>
      </div>
    </template>

    <!-- 单层右侧 Sheet：签发新令牌 -->
    <ModalDialog
      v-if="issueDrawerOpen"
      size="md"
      :title="isEn ? 'Issue New API Token' : '签发新 API 令牌'"
      @close="closeIssueDrawer"
    >
      <template #header><header class="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div class="min-w-0">
          <h2 class="m-0 text-base font-semibold text-foreground">
            {{ isEn ? 'Issue New API Token' : '签发新 API 令牌' }}
          </h2>
          <p class="mt-0.5 mb-0 text-xs text-muted-foreground">
            {{ isEn ? 'Requires Tier 2 admin password verification on submit.' : '提交时将触发 Tier 2 管理员密码二次验证。' }}
          </p>
        </div>
        <button
          type="button"
          class="btn btn--sm btn--ghost"
          :aria-label="t.common.close"
          @click="closeIssueDrawer"
        >
          <Icon icon="tabler:x" width="16" height="16" />
        </button>
      </header></template>

      <form id="modal-submitIssueToken" class="flex min-h-0 flex-1 flex-col" @submit.prevent="submitIssueToken">
        <div v-if="confirmIssue" class="flex-1 space-y-5">
          <h3 id="issue-review" tabindex="-1" class="m-0 break-all text-sm font-semibold">
            {{ formName }} · {{ formScope }} · {{ formAccountScopeMode === 'all' ? (isEn ? 'All accounts' : '全部账号') : accountScopeSummary(formAccountIds) }}
          </h3>
          <p v-if="isTier2Valid" class="text-sm">{{ isEn ? 'Administrator password verified.' : '管理员密码验证仍有效。' }}</p>
          <div v-else class="field">
            <label for="issue-password">{{ isEn ? 'Administrator password' : '管理员登录密码' }}</label>
            <input id="issue-password" ref="passwordInput" v-model="issuePassword" class="input" type="password" autocomplete="current-password" required>
          </div>
        </div>
        <div v-else class="flex-1 space-y-5">
          <!-- 名称 -->
          <div class="field">
            <label for="token-name">{{ isEn ? 'Token Name' : '令牌名称' }}</label>
            <input
              id="token-name"
              v-model.trim="formName"
              type="text"
              maxlength="64"
              class="input"
              :placeholder="isEn ? 'e.g. Cursor MCP / uTools Desktop / CI Read-Only' : '如 Cursor MCP / uTools 桌面插件 / 只读巡检脚本'"
              required
            >
          </div>

          <!-- 作用域：单选卡片（含影响说明） -->
          <div class="space-y-2">
            <div class="text-xs font-medium text-foreground">
              {{ isEn ? 'Permission Scope' : '权限作用域' }}
            </div>
            <p class="field-help">
              {{ isEn
                ? 'Choose read for monitoring/inspection, or full for instance/network/DNS operations. Both are blocked from admin credentials.'
                : '只读（read）适合巡检监控；完整（full）允许实例/网络/抢机/DNS 运维写操作，两者均硬禁止访问管理员凭据与恢复接口。' }}
            </p>

            <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup" :aria-label="isEn ? 'Token scope' : '令牌权限作用域'">
              <button
                type="button"
                role="radio"
                :aria-checked="formScope === 'read'"
                class="cursor-pointer rounded-xl border p-3 text-left transition-colors"
                :class="formScope === 'read'
                  ? 'border-primary bg-accent/60'
                  : 'border-border bg-card hover:bg-muted/50'"
                @click="formScope = 'read'"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-semibold text-foreground">{{ isEn ? 'Read Only (read)' : '只读（read）' }}</span>
                  <span class="rounded bg-success/15 px-1.5 py-0.5 text-xs font-semibold text-success">
                    {{ isEn ? 'Recommended' : '推荐' }}
                  </span>
                </div>
                <p class="mt-1 mb-0 text-xs leading-4 text-muted-foreground">
                  {{ isEn ? 'Query accounts, instances, network, traffic, billing, and audit logs.' : '查询账号摘要、实例、网络、流量、账单与审计日志。' }}
                </p>
              </button>

              <button
                type="button"
                role="radio"
                :aria-checked="formScope === 'full'"
                class="cursor-pointer rounded-xl border p-3 text-left transition-colors"
                :class="formScope === 'full'
                  ? 'border-amber-500 bg-warning/10'
                  : 'border-border bg-card hover:bg-muted/50'"
                @click="formScope = 'full'"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-semibold text-foreground">{{ isEn ? 'Full Ops (full)' : '完整运维（full）' }}</span>
                  <span class="rounded bg-warning/15 px-1.5 py-0.5 text-xs font-semibold text-warning">
                    Write
                  </span>
                </div>
                <p class="mt-1 mb-0 text-xs leading-4 text-muted-foreground">
                  {{ isEn ? 'Power actions, IP rotate, NLB 500M, hunt tasks, CF DNS sync.' : '启停实例、换 IP、500M 解锁、抢机任务与 CF DNS 同步。' }}
                </p>
              </button>
            </div>

            <p
              v-if="formScope === 'full'"
              role="alert"
              class="m-0 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs leading-5 text-warning"
            >
              {{ isEn
                ? 'Full-scope tokens can trigger operational changes, but remain hard-blocked (403) from admin password, Passkey, token, and backup restore routes.'
                : 'full 令牌可执行日常云资源运维写操作，但仍受后端 403 硬隔离，严禁修改管理员密码、Passkey、令牌与系统恢复。' }}
            </p>
          </div>

          <!-- 显式账号范围二选一：仅限指定账号（推荐）vs 全部账号（含未来新增账号） -->
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-foreground">
                {{ isEn ? 'Accessible OCI Accounts' : '可访问的 OCI 账号范围' }}
              </span>
              <span class="text-xs text-muted-foreground">
                {{ formAccountScopeMode === 'all'
                  ? (isEn ? 'All accounts (incl. future)' : '全部账号（含未来新增）')
                  : (isEn ? `${formAccountIds.length} selected` : `已选 ${formAccountIds.length} 个账号`) }}
              </span>
            </div>

            <div
              class="grid grid-cols-1 gap-2 sm:grid-cols-2"
              role="radiogroup"
              :aria-label="isEn ? 'Account scope mode' : '可访问账号范围模式'"
            >
              <button
                type="button"
                role="radio"
                data-account-scope="selected"
                :aria-checked="formAccountScopeMode === 'selected'"
                :disabled="state.accounts.length === 0"
                class="cursor-pointer rounded-xl border p-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                :class="formAccountScopeMode === 'selected'
                  ? 'border-primary bg-accent/60'
                  : 'border-border bg-card hover:bg-muted/50'"
                @click="selectAccountScopeMode('selected')"
              >
                <div class="flex items-center justify-between gap-1.5">
                  <span class="text-xs font-semibold text-foreground">
                    {{ isEn ? 'Specific accounts' : '仅限指定账号' }}
                  </span>
                  <span class="rounded bg-success/15 px-1.5 py-0.5 text-xs font-semibold text-success">
                    {{ isEn ? 'Recommended' : '推荐' }}
                  </span>
                </div>
                <p class="mt-1 mb-0 text-xs leading-4 text-muted-foreground">
                  {{ isEn ? 'Least privilege: restrict token strictly to checked accounts.' : '最小权限原则：仅允许访问下方勾选的 OCI 账号。' }}
                </p>
              </button>

              <button
                type="button"
                role="radio"
                data-account-scope="all"
                :aria-checked="formAccountScopeMode === 'all'"
                class="cursor-pointer rounded-xl border p-2.5 text-left transition-colors"
                :class="formAccountScopeMode === 'all'
                  ? 'border-amber-500 bg-warning/10'
                  : 'border-border bg-card hover:bg-muted/50'"
                @click="selectAccountScopeMode('all')"
              >
                <div class="flex items-center justify-between gap-1.5">
                  <span class="text-xs font-semibold text-foreground">
                    {{ isEn ? 'All accounts (incl. future)' : '全部账号（含未来新增账号）' }}
                  </span>
                </div>
                <p class="mt-1 mb-0 text-xs leading-4 text-muted-foreground">
                  {{ isEn ? 'Applies to every existing and newly added OCI account.' : '自动覆盖当前及以后新增的全部 OCI 账号。' }}
                </p>
              </button>
            </div>

            <div
              v-if="formAccountScopeMode === 'selected' && state.accounts.length > 0"
              class="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-border bg-muted/25 p-2"
            >
              <div
                v-for="acc in state.accounts"
                :key="acc.id"
                class="rounded-lg px-2.5 py-1.5 hover:bg-muted/60"
              >
                <Checkbox
                  :checked="formAccountIds.includes(acc.id)"
                  class="w-full"
                  @change="toggleAccountSelection(acc.id)"
                >
                  <span class="flex min-w-0 items-center gap-2 text-xs">
                    <span class="mono font-semibold text-foreground">{{ acc.code }}</span>
                    <span class="truncate text-muted-foreground">{{ acc.alias }}</span>
                  </span>
                </Checkbox>
              </div>
            </div>
            <div
              v-else-if="state.accounts.length === 0"
              role="status"
              data-zero-account-scope-notice
              class="flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs leading-5 text-foreground"
            >
              <Icon icon="tabler:info-circle" width="15" height="15" class="mt-0.5 shrink-0 text-primary" />
              <p class="m-0">
                <strong class="font-semibold">{{ isEn ? 'Future Accounts Included:' : '范围提醒：' }}</strong>
                {{ isEn
                  ? 'No OCI accounts are configured yet. This token defaults to "All accounts", so any OCI accounts added later will automatically be included in its access scope.'
                  : '当前尚未接入 OCI 账号，本令牌将默认授予「全部账号」范围；后续新接入的 OCI 账号会被自动纳入该令牌的访问范围。' }}
              </p>
            </div>

            <p
              v-if="formAccountScopeMode === 'all' && formScope === 'full'"
              role="alert"
              data-all-accounts-full-risk
              class="m-0 rounded-lg border border-warning/45 bg-warning/12 px-3 py-2 text-xs leading-5 text-amber-950 dark:text-amber-200"
            >
              <strong>{{ isEn ? 'Broad Write Risk:' : '高风险组合提示：' }}</strong>
              {{ isEn
                ? 'Granting full write scope across ALL current and future OCI accounts widens blast radius. Prefer restricting to specific accounts or using read scope.'
                : '将「完整运维（full）」授予「全部账号（含未来新增账号）」会放大误操作或令牌泄露影响面，建议优先改选「仅限指定账号」或降为只读。' }}
            </p>
          </div>

          <!-- 有效期预设 -->
          <div class="space-y-2">
            <label class="block text-xs font-medium text-foreground">
              {{ isEn ? 'Expiration' : '令牌有效期' }}
            </label>
            <SegmentedControl
              :model-value="formExpiresDays"
              :options="expiryOptions"
              :aria-label="isEn ? 'Token expiration' : '令牌有效期'"
              @update:model-value="v => formExpiresDays = Number(v)"
            />
          </div>

        </div>
        <p
          v-if="formError"
          role="alert"
          class="m-0 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ formError }}
        </p>
      </form>
      <template #footer>
        <footer class="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-card px-5 py-3.5">
          <button type="button" class="btn" :disabled="busy" @click="confirmIssue ? editIssue() : closeIssueDrawer()">
            {{ confirmIssue ? (isEn ? 'Back' : '返回修改') : t.common.cancel }}
          </button>
          <button form="modal-submitIssueToken" type="submit" class="btn btn--primary" :disabled="busy || !formName.trim()">
            <span v-if="busy" class="btn-spin" aria-hidden="true" />
            <Icon v-else icon="tabler:shield-lock" width="15" height="15" />
            <span>{{ confirmIssue ? (isEn ? 'Confirm issuance' : '确认签发') : (isEn ? 'Next: Tier 2' : '下一步：Tier 2 验密') }}</span>
          </button>
        </footer>
      </template>
    </ModalDialog>
  </div>
</template>
