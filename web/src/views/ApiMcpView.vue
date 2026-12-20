<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed } from 'vue'
import { locale } from '@/i18n'
import { copy } from '@/lib/format'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'

const { toast } = useStore()
const isEn = computed(() => locale.value === 'en')

const depChips = computed<DepChipItem[]>(() => [
  { key: 'tier2', label: isEn.value ? 'Tier 2 Password Gate' : 'Tier 2 签发验密已就绪', ok: true },
  { key: 'isolation', label: isEn.value ? 'Credential Isolation (403)' : 'API 凭据硬隔离（403）', ok: true },
  { key: 'oauth', label: isEn.value ? 'OAuth 2.1 + Streamable /mcp (Wave 4)' : 'OAuth 2.1 + Streamable /mcp（Wave 4）', status: 'warning' }
])

const mcpSnippet = computed(() => JSON.stringify({
  mcpServers: {
    'cf-oci': {
      command: 'node',
      args: ['scripts/mcp-stdio-bridge.mjs'],
      env: {
        CFOCI_URL: 'https://oci.example.com',
        CFOCI_TOKEN: 'cfoci_demo_token_placeholder'
      }
    }
  }
}, null, 2))

async function copySnippet() {
  await copy(mcpSnippet.value)
  toast({ tone: 'success', title: isEn.value ? 'MCP config template copied' : '已复制 MCP 客户端配置模板' })
}

async function previewIssueGate() {
  const res = await requestSecondaryPassword({
    title: isEn.value ? 'Issue API Token (Tier 2)' : '签发静态 API Token（Tier 2 验密）',
    description: isEn.value
      ? 'Creating or revoking static API tokens requires verifying your current administrator password.'
      : '签发或吊销静态 API Token / OAuth 授权强制要求核验当前管理员登录密码。'
  })
  if (res.verified) {
    toast({
      tone: 'info',
      title: isEn.value ? 'Tier 2 gate verified' : 'Tier 2 二次密码校验通过',
      body: isEn.value ? 'Static token & OAuth 2.1 issuance endpoints arrive in Wave 4.' : '验密通过，Wave 4 后端落地 api_tokens 与 OAuth 2.1 后即可签发。'
    })
  }
}
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <h1 class="page-title m-0">{{ isEn ? 'API / MCP & Ecosystem' : 'API / MCP 与生态' }}</h1>
          <span class="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs font-medium text-muted-foreground">
            Wave 4 Ready
          </span>
        </div>
        <p class="page-sub">
          {{ isEn
            ? 'REST API v1 (OpenAPI 3.1 + weak ETag), Streamable HTTP /mcp with 24 OCI tools, OAuth 2.1 PKCE S256, and uTools plugin compatibility.'
            : '对标 CFSMX 生态体系：REST API v1（OpenAPI 3.1 + 弱 ETag）、Streamable HTTP /mcp（24 个 OCI 工具）、OAuth 2.1 与 uTools 插件兼容。' }}
        </p>
      </div>
      <button type="button" class="btn btn--primary" @click="previewIssueGate">
        <Icon icon="tabler:key-off" width="16" height="16" />
        <span>{{ isEn ? 'Verify Tier 2 Token Gate' : '验证 Token 签发门禁' }}</span>
      </button>
    </header>

    <section class="card card-pad space-y-3">
      <div class="flex items-center gap-2 text-sm font-semibold">
        <span>{{ isEn ? 'Security Guardrails' : '作用域与安全护栏' }}</span>
        <FieldHelpTip
          :text="isEn
            ? 'Even full-scope API/OAuth tokens are hard-blocked (HTTP 403) from changing admin passwords, Passkeys, issuing tokens, or exporting private keys.'
            : '即便具备 full 作用域的 API/OAuth 令牌，也被后端硬拦截（403）禁止修改管理员密码、Passkey、签发令牌或读取明文私钥。'"
        />
      </div>
      <DependencyChips :items="depChips" />
    </section>

    <div class="grid gap-4 md:grid-cols-3">
      <article class="card card-pad space-y-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <Icon icon="tabler:api" width="18" height="18" class="text-primary" />
          <span>REST API v1</span>
        </div>
        <p class="m-0 text-xs leading-5 text-muted-foreground">
          {{ isEn
            ? 'Supports Authorization: Bearer and X-API-Key with read/full scopes, /api/v1/openapi.json, and /api/v1/me.'
            : '双轨支持 Bearer 与 X-API-Key（read / full 作用域），提供实时 /api/v1/openapi.json 与 /api/v1/me 自检。' }}
        </p>
      </article>

      <article class="card card-pad space-y-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <Icon icon="tabler:plug-connected" width="18" height="18" class="text-primary" />
          <span>Streamable HTTP /mcp</span>
        </div>
        <p class="m-0 text-xs leading-5 text-muted-foreground">
          {{ isEn
            ? 'JSON-RPC 2.0 MCP endpoint with 12 read tools, 12 ops write tools, 5 resources, 3 prompts, and OAuth 2.1 PKCE.'
            : '无状态 JSON-RPC 2.0 /mcp 端点，内置 12 只读 + 12 运维写工具、5 Resources 与 3 Prompts，支持 OAuth 2.1 动态注册。' }}
        </p>
      </article>

      <article class="card card-pad space-y-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <Icon icon="tabler:apps" width="18" height="18" class="text-primary" />
          <span>uTools & stdio Bridge</span>
        </div>
        <p class="m-0 text-xs leading-5 text-muted-foreground">
          {{ isEn
            ? 'Exposes X-CFOCI-Token-Scope / ETag CORS headers for uTools plugins plus zero-dependency mcp-stdio-bridge.mjs.'
            : 'CORS 显式暴露 X-CFOCI-Token-Scope 与 ETag 供 uTools 插件测通，并提供零依赖多站聚合 stdio 桥接脚本。' }}
        </p>
      </article>
    </div>

    <CollapsibleSection
      id="api-mcp-stdio-template"
      :title="isEn ? 'MCP Client Integration Template (mcp-stdio-bridge.mjs)' : 'MCP 客户端接入配置模板（默认折叠）'"
      :subtitle="isEn ? 'Click to view sanitized example JSON' : '脱敏示例配置，按需展开复制'"
      icon="tabler:code"
      :default-open="false"
    >
      <div class="space-y-3">
        <pre class="m-0 overflow-x-auto rounded-xl border border-border bg-muted/60 p-3.5 font-mono text-xs leading-5 text-foreground">{{ mcpSnippet }}</pre>
        <button type="button" class="btn btn--sm" @click="copySnippet">
          <Icon icon="tabler:copy" width="14" height="14" />
          <span>{{ isEn ? 'Copy Template' : '复制配置模板' }}</span>
        </button>
      </div>
    </CollapsibleSection>
  </div>
</template>
