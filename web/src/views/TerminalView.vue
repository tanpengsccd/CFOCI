<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { locale } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'

const router = useRouter()
const { state, toast } = useStore()
const isEn = computed(() => locale.value === 'en')

const runningCount = computed(() => state.instances.filter(i => i.state === 'RUNNING').length)

const depChips = computed<DepChipItem[]>(() => [
  {
    key: 'instances',
    label: isEn.value ? `Running Instances (${runningCount.value})` : `运行中实例 (${runningCount.value})`,
    ok: runningCount.value > 0,
    status: runningCount.value > 0 ? 'ok' : 'warning'
  },
  {
    key: 'tier2-auth',
    label: isEn.value ? 'Tier 2 Password Gate Ready' : 'Tier 2 二次验密门禁已就绪',
    ok: true
  },
  {
    key: 'ws-tunnel',
    label: isEn.value ? 'Go SSH / noVNC WS Tunnel (Wave 3)' : 'Go 原生 SSH / noVNC 隧道（Wave 3）',
    status: 'warning'
  }
])

async function testTier2Gate() {
  const res = await requestSecondaryPassword({
    title: isEn.value ? 'Verify Password for Terminal Access' : '终端访问二次密码校验（Tier 2）',
    description: isEn.value
      ? 'WebSSH & noVNC console access requires administrator password verification.'
      : '开启 WebSSH 终端或 noVNC 救砖通道属于 Tier 2 特权操作，请先验证管理员登录密码。'
  })
  if (res.verified) {
    toast({
      tone: 'success',
      title: isEn.value ? 'Tier 2 password verified' : 'Tier 2 管理员密码验证通过',
      body: isEn.value ? 'Terminal WebSocket backend arrives in Wave 3.' : '验密通道正常，Wave 3 接入 Go 原生终端隧道后即可直连实例。'
    })
  }
}
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <h1 class="page-title m-0">{{ isEn ? 'WebSSH, SFTP & noVNC Rescue' : 'WebSSH 终端与 noVNC 救砖' }}</h1>
          <span class="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs font-medium text-muted-foreground">
            Wave 3 Ready
          </span>
        </div>
        <p class="page-sub">
          {{ isEn
            ? 'Browser-native SSH terminal (xterm.js), SFTP file manager, OCI Console Connection noVNC bridge, and Cloud Shell deep links.'
            : '浏览器直连 SSH 终端、在线 SFTP 文件管理、OCI 串行控制台 noVNC 救砖通道与区域 Cloud Shell 快捷入口。' }}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" class="btn" @click="testTier2Gate">
          <Icon icon="tabler:shield-lock" width="16" height="16" />
          <span>{{ isEn ? 'Test Tier 2 Verify' : '测试 Tier 2 验密门禁' }}</span>
        </button>
        <button type="button" class="btn btn--primary" @click="router.push('/instances')">
          <Icon icon="tabler:server-2" width="16" height="16" />
          <span>{{ isEn ? 'Select Instance' : '选择目标实例' }}</span>
        </button>
      </div>
    </header>

    <section class="card card-pad space-y-3">
      <div class="text-sm font-semibold">{{ isEn ? 'Channel & Security Prerequisites' : '通道与安全门禁状态' }}</div>
      <DependencyChips :items="depChips" />
    </section>

    <div class="grid gap-4 md:grid-cols-3">
      <article class="card card-pad space-y-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <span class="flex size-8 items-center justify-center rounded-lg bg-accent text-accent-foreground">
            <Icon icon="tabler:terminal-2" width="18" height="18" />
          </span>
          <span>WebSSH</span>
        </div>
        <p class="m-0 text-xs leading-5 text-muted-foreground">
          {{ isEn
            ? 'Go x/crypto/ssh WebSocket proxy with adaptive PTY resize, encrypted key vault (AES-256-GCM), and full audit trail.'
            : 'Go 原生 SSH WebSocket 代理，支持自适应 PTY 尺寸调整、AES-256-GCM 私钥加密托管与会话审计记录。' }}
        </p>
      </article>

      <article class="card card-pad space-y-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <span class="flex size-8 items-center justify-center rounded-lg bg-accent text-accent-foreground">
            <Icon icon="tabler:folders" width="18" height="18" />
          </span>
          <span>SFTP {{ isEn ? 'Files' : '文件管理' }}</span>
        </div>
        <p class="m-0 text-xs leading-5 text-muted-foreground">
          {{ isEn
            ? 'Browse, edit, upload, and download remote files with strict path canonicalization against directory traversal.'
            : '支持目录浏览、文本在线编辑与上传下载，服务端强制路径规范化拦截目录穿越风险。' }}
        </p>
      </article>

      <article class="card card-pad space-y-2">
        <div class="flex items-center gap-2 text-sm font-semibold">
          <span class="flex size-8 items-center justify-center rounded-lg bg-accent text-accent-foreground">
            <Icon icon="tabler:device-desktop-analytics" width="18" height="18" />
          </span>
          <span>noVNC {{ isEn ? 'Rescue' : '救砖控制台' }}</span>
        </div>
        <p class="m-0 text-xs leading-5 text-muted-foreground">
          {{ isEn
            ? 'Bridges OCI Instance Console Connection SSH direct-tcpip tunnels directly into browser VNC canvas.'
            : '复用 OCI 实例串行控制台连接（SSH direct-tcpip 隧道）直通浏览器 noVNC 画布，支持失联救砖。' }}
        </p>
      </article>
    </div>

    <CollapsibleSection
      id="terminal-security-spec"
      :title="isEn ? 'Security Boundaries & Graceful Shutdown' : '终端安全边界与优雅连接回收说明'"
      icon="tabler:shield-check"
      :default-open="false"
    >
      <ul class="m-0 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
        <li>{{ isEn ? 'All saved SSH credentials are encrypted at rest via cryptobox AES-256-GCM + AAD row binding.' : '托管的 SSH 密码/私钥全部经 cryptobox AES-256-GCM + AAD 行绑定加密存储。' }}</li>
        <li>{{ isEn ? 'Opening or modifying terminal credentials requires Tier 2 administrator password verification.' : '开启远程终端开关与修改连接凭据受 Tier 2 管理员二次密码校验保护。' }}</li>
        <li>{{ isEn ? 'Existing OCI serial console command generation remains available right now inside each Instance Detail Sheet.' : '既有 OCI 串行控制台连接创建与 SSH 命令生成功能已在「实例详情」右侧 Sheet 中保持可用。' }}</li>
      </ul>
    </CollapsibleSection>
  </div>
</template>
