<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { validateCidrToken, validateFqdnToken } from '@/lib/tagChips'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import TagChipInput from '@/components/cfsmx/TagChipInput.vue'

const router = useRouter()
const { state } = useStore()
const isEn = computed(() => locale.value === 'en')

const targetCidrs = ref('129.146.0.0/16,132.145.0.0/16')
const ddnsDomains = ref('node-a.example.com')

const hasAccounts = computed(() => state.accounts.length > 0)
const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'oci-account',
    label: isEn.value ? `OCI Accounts (${state.accounts.length})` : `OCI 账号已接入 (${state.accounts.length})`,
    ok: hasAccounts.value
  },
  {
    key: 'cf-dns',
    label: isEn.value ? 'Cloudflare DNS Permission (Wave 2)' : 'Cloudflare DNS 权限体检（Wave 2）',
    status: 'warning'
  },
  {
    key: 'nlb-500m',
    label: isEn.value ? 'OCI NLB / Public IP Permission' : 'OCI 公网 IP 与 NLB 权限',
    status: 'unknown'
  }
])
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <h1 class="page-title m-0">{{ isEn ? 'Auto IP Rotate & Cloudflare DDNS' : '自动换 IP 与 Cloudflare DDNS' }}</h1>
          <span class="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs font-medium text-muted-foreground">
            Wave 2 Ready
          </span>
        </div>
        <p class="page-sub">
          {{ isEn
            ? 'Scheduled IPv4/IPv6/Reserved IP rotation matching target CIDRs, with automatic Cloudflare DNS sync and 429 exponential backoff.'
            : '按目标 CIDR 网段定时轮换 IPv4 / IPv6 / 预留公网 IP，命中后自动联动 Cloudflare DNS 同步，内置 429 退避与两阶段预留 IP 保护。' }}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="btn" @click="router.push({ path: '/settings', query: { section: 'cloudflare' } })">
          <Icon icon="tabler:cloud-lock" width="16" height="16" />
          <span>{{ isEn ? 'Cloudflare Credentials' : '前往 Cloudflare 凭据' }}</span>
        </button>
        <button type="button" class="btn btn--primary" @click="router.push('/network')">
          <Icon icon="tabler:network" width="16" height="16" />
          <span>{{ isEn ? 'Open Network & IPs' : '打开网络与 IP 管理' }}</span>
        </button>
      </div>
    </header>

    <!-- 显性前置条件卡片 -->
    <section class="card card-pad space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <Icon icon="tabler:checklist" width="18" height="18" class="text-primary" />
          <span>{{ isEn ? 'Prerequisite Readiness' : '前置依赖与能力就绪状态' }}</span>
        </div>
        <span class="text-xs text-muted-foreground">
          {{ isEn ? 'Backend automation engine lands in Wave 2 (autosvc + cfclient)' : '后端自动化引擎将在 Wave 2（autosvc + cfclient）交付后自动激活' }}
        </span>
      </div>
      <DependencyChips :items="depChips" />
    </section>

    <!-- 规则草稿预览（受 LockedControlGuard 保护） -->
    <section class="card card-pad max-w-[44rem] space-y-4">
      <div class="flex items-center gap-2">
        <h2 class="m-0 text-sm font-semibold">
          {{ isEn ? 'CIDR Target & DDNS Binding Preview' : '目标 CIDR 与 DDNS 绑定规则（配置预览）' }}
        </h2>
        <FieldHelpTip
          :text="isEn
            ? 'CIDR (Classless Inter-Domain Routing) defines target IPv4/IPv6 ranges such as 129.146.0.0/16. Multi-value Tag-Chip input supports Enter, comma, or multiline paste.'
            : 'CIDR 表示目标公网网段（如 129.146.0.0/16）。支持回车、逗号、空格或多行粘贴自动拆分去重。'"
        />
      </div>

      <LockedControlGuard
        :locked="true"
        :reason="isEn
          ? 'Wave 2 backend engine (autosvc + Cloudflare API v4) is required before scheduling live IP rotation tasks.'
          : '自动换 IP 调度引擎（Wave 2 autosvc + Cloudflare API v4）接入完成后即可创建并启动定时任务。'"
        :action-label="isEn ? 'Configure Cloudflare Token' : '预配置 Cloudflare 凭据'"
        :action="() => router.push({ path: '/settings', query: { section: 'cloudflare' } })"
      >
        <div class="space-y-4">
          <div class="field">
            <label>{{ isEn ? 'Target CIDR Whitelist' : '目标命中 CIDR 网段' }}</label>
            <TagChipInput
              v-model="targetCidrs"
              :validate="validateCidrToken"
              :placeholder="isEn ? 'e.g. 129.146.0.0/16' : '输入目标 CIDR，如 129.146.0.0/16'"
            />
          </div>
          <div class="field">
            <label>{{ isEn ? 'Cloudflare DDNS Records' : '联动更新的 Cloudflare DNS 域名' }}</label>
            <TagChipInput
              v-model="ddnsDomains"
              :validate="validateFqdnToken"
              :placeholder="isEn ? 'e.g. node-a.example.com' : '输入 FQDN 域名，如 node-a.example.com'"
            />
          </div>
        </div>
      </LockedControlGuard>
    </section>

    <!-- 低频架构说明默认折叠 -->
    <CollapsibleSection
      id="ip-rotate-architecture"
      :title="isEn ? 'How Two-Phase Reserved IP & 429 Backoff Works' : '两阶段预留 IP 更换与 429 退避策略说明'"
      :subtitle="isEn ? 'Wave 2 execution pipeline details' : 'Wave 2 自动化编排与安全护栏说明'"
      icon="tabler:book-2"
      :default-open="false"
    >
      <ul class="m-0 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
        <li>{{ isEn ? 'Ephemeral IPv4/IPv6 rotate directly via OCI VNIC API with jittered backoff on HTTP 429.' : '临时 IPv4/IPv6 经 OCI VNIC 接口轮换，遇 429 限流自动执行指数退避。' }}</li>
        <li>{{ isEn ? 'Reserved IP uses two-phase swap (create new -> verify CIDR -> swap -> release old) to prevent accidental loss.' : '预留 IP 采用两阶段替换（先申请校验命中再切换释放），防止断网丢 IP。' }}</li>
        <li>{{ isEn ? 'Cloudflare DNS A/AAAA sync requires verified Zone DNS:Edit permission from the single primary token.' : 'Cloudflare DNS 同步强制依赖主凭据的只读多维权限体检通过。' }}</li>
      </ul>
    </CollapsibleSection>
  </div>
</template>
