<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref, watch } from 'vue'
import { errorText, tgbot as tgbotApi } from '@/api'
import type { TgBotConfigDTO } from '@/api/types'
import { fmtDateTime, locale } from '@/i18n'
import { useStore } from '@/store'
import { requestSecondaryPassword } from '@/store/secondaryAuth'
import { copy } from '@/lib/format'
import { validateChatIdToken } from '@/lib/tagChips'
import {
  buildTgWebhookUrl,
  COMMON_TIMEZONES,
  evaluateTgBotGuards,
  generateWebhookSecret,
  parseTgChatIds,
  validateTgBotForm,
  type TgBotFormState
} from '@/lib/wave3'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import DependencyChips, { type DepChipItem } from '@/components/cfsmx/DependencyChips.vue'
import FieldHelpTip from '@/components/cfsmx/FieldHelpTip.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import TagChipInput from '@/components/cfsmx/TagChipInput.vue'

const { toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const loading = ref(false)
const saving = ref(false)
const registering = ref(false)
const testing = ref(false)
const runningDaily = ref(false)
const loadError = ref('')
const formError = ref('')
const revealGeneratedSecret = ref(false)

const config = ref<TgBotConfigDTO | null>(null)

const form = ref<TgBotFormState>({
  enabled: false,
  botToken: '',
  webhookSecret: '',
  chatIdsText: '',
  dailyReportEnabled: false,
  dailyReportHour: 9,
  dailyReportTimezone: 'Asia/Shanghai'
})

const autoWebhookUrl = computed(() => buildTgWebhookUrl())
const isHttpsOrigin = computed(() => autoWebhookUrl.value.startsWith('https://'))

const hourPresets = [8, 9, 12, 20, 22]

const timezoneGroups = computed(() => {
  const list = new Set<string>(COMMON_TIMEZONES)
  if (form.value.dailyReportTimezone) list.add(form.value.dailyReportTimezone)
  return [{
    label: isEn.value ? 'Timezone' : '日报时区',
    options: [...list].map(tz => ({ value: tz, label: tz }))
  }]
})

const depChips = computed<DepChipItem[]>(() => {
  const c = config.value
  const chatCount = parseTgChatIds(form.value.chatIdsText).length
  return [
    {
      key: 'mode',
      label: isEn.value ? 'Mode: Workers Webhook' : '模式：Workers Webhook',
      ok: true,
      status: 'ok'
    },
    {
      key: 'running',
      label: c?.running
        ? (isEn.value ? 'Webhook Active' : 'Webhook 已启用')
        : (isEn.value ? 'Webhook Inactive' : 'Webhook 未启用'),
      ok: Boolean(c?.running),
      status: c?.running ? 'ok' : 'unknown'
    },
    {
      key: 'token',
      label: c?.hasBotToken
        ? (isEn.value ? `Token Saved (${c.tokenHint || '***'})` : `已存 Token（${c.tokenHint || '***'}）`)
        : (isEn.value ? 'Bot Token Missing' : '未配置 Bot Token'),
      ok: Boolean(c?.hasBotToken || form.value.botToken.trim()),
      status: c?.hasBotToken || form.value.botToken.trim() ? 'ok' : 'warning'
    },
    {
      key: 'chats',
      label: isEn.value ? `Chat Whitelist: ${chatCount}` : `白名单 Chat ID：${chatCount} 个`,
      ok: chatCount > 0,
      status: chatCount > 0 ? 'ok' : 'warning'
    }
  ]
})

const lastUpdateText = computed(() => {
  const iso = config.value?.lastUpdateAt
  if (!iso) return isEn.value ? 'Never' : '暂无记录'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : fmtDateTime(d).replace(/\//g, '-')
})

function syncFormFromConfig(cfg: TgBotConfigDTO) {
  form.value = {
    enabled: Boolean(cfg.enabled),
    botToken: '',
    webhookSecret: '',
    chatIdsText: (cfg.chatIds ?? []).join(','),
    dailyReportEnabled: Boolean(cfg.dailyReportEnabled),
    dailyReportHour: Number.isFinite(cfg.dailyReportHour) ? cfg.dailyReportHour : 9,
    dailyReportTimezone: cfg.dailyReportTimezone || 'Asia/Shanghai'
  }
  revealGeneratedSecret.value = false
}

async function loadData() {
  loading.value = true
  loadError.value = ''
  try {
    const cfgRes = await tgbotApi.getConfig()
    config.value = cfgRes
    syncFormFromConfig(cfgRes)
  } catch (err) {
    loadError.value = errorText(err)
  } finally {
    loading.value = false
  }
}

async function copyWebhookUrl() {
  const ok = await copy(autoWebhookUrl.value)
  toast(ok
    ? { tone: 'success', title: isEn.value ? 'Webhook URL copied' : 'Webhook 回调地址已复制' }
    : { tone: 'warning', title: isEn.value ? 'Copy failed — please copy manually' : '复制失败，请手动复制' }
  )
}

function onGenerateWebhookSecret() {
  form.value.webhookSecret = generateWebhookSecret(32)
  revealGeneratedSecret.value = true
  toast({
    tone: 'info',
    title: isEn.value ? 'Random Webhook Secret generated' : '已生成随机 Webhook 验签密钥',
    body: isEn.value
      ? 'Save the configuration below, then click Register Webhook to sync with Telegram.'
      : '请先点击下方保存配置，再执行「注册 Webhook 到 Telegram」使新密钥生效。'
  })
}

async function saveConfig() {
  formError.value = validateTgBotForm(form.value, {
    hasExistingToken: Boolean(config.value?.hasBotToken),
    lang: locale.value
  })
  if (formError.value) return

  const verified = await requestSecondaryPassword({
    title: isEn.value ? 'Save Telegram Bot Config (Tier 2)' : '保存 Telegram Bot 配置（Tier 2 验密）',
    description: isEn.value
      ? 'Updating Telegram Bot credentials, chat whitelist, or webhook secret requires Tier 2 administrator password verification.'
      : '更新 Telegram Bot Token、指令白名单或 Webhook 验签密钥属于 Tier 2 安全操作，请先验证管理员登录密码。',
    force: true
  })
  if (!verified.verified || !verified.password) return

  saving.value = true
  try {
    const res = await tgbotApi.updateConfig({
      enabled: form.value.enabled,
      mode: 'webhook',
      ...(form.value.botToken.trim() ? { botToken: form.value.botToken.trim() } : {}),
      webhookUrl: autoWebhookUrl.value,
      ...(form.value.webhookSecret.trim() ? { webhookSecret: form.value.webhookSecret.trim() } : {}),
      chatIds: parseTgChatIds(form.value.chatIdsText),
      dailyReportEnabled: form.value.dailyReportEnabled,
      dailyReportHour: Number(form.value.dailyReportHour),
      dailyReportTimezone: form.value.dailyReportTimezone,
      admin_password: verified.password
    })
    config.value = res.config
    syncFormFromConfig(res.config)
    toast({
      tone: 'success',
      title: isEn.value ? 'Telegram Bot configuration saved' : 'Telegram Bot 配置已保存'
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to save Telegram Bot config' : '保存 Telegram Bot 配置失败', err)
  } finally {
    saving.value = false
  }
}

async function registerWebhook() {
  registering.value = true
  try {
    const res = await tgbotApi.registerWebhook({ webhookUrl: autoWebhookUrl.value })
    if (res.ok) {
      toast({
        tone: 'success',
        title: isEn.value ? 'Webhook registered with Telegram' : '已成功注册 Webhook 到 Telegram',
        body: res.webhookUrl || autoWebhookUrl.value
      })
      void loadData()
    } else {
      toast({
        tone: 'danger',
        title: isEn.value ? 'Webhook registration failed' : '注册 Webhook 到 Telegram 失败',
        body: res.error || res.description
      })
    }
  } catch (err) {
    toastError(isEn.value ? 'Webhook registration failed' : '注册 Webhook 到 Telegram 失败', err)
  } finally {
    registering.value = false
  }
}

async function sendTestMessage() {
  testing.value = true
  try {
    const res = await tgbotApi.test()
    if (res.ok) {
      toast({
        tone: 'success',
        title: isEn.value
          ? `Telegram Bot test sent${res.botUsername ? ` (@${res.botUsername})` : ''}`
          : `Telegram Bot 测试发送成功${res.botUsername ? `（@${res.botUsername}）` : ''}`,
        body: res.sent !== undefined
          ? (isEn.value ? `Delivered to ${res.sent} authorized chat(s).` : `已成功投递至 ${res.sent} 个白名单会话。`)
          : undefined
      })
    } else {
      toast({
        tone: 'danger',
        title: isEn.value ? 'Telegram Bot test failed' : 'Telegram Bot 测试失败',
        body: res.error
      })
    }
  } catch (err) {
    toastError(isEn.value ? 'Telegram Bot test failed' : 'Telegram Bot 测试失败', err)
  } finally {
    testing.value = false
  }
}

const guards = computed(() => evaluateTgBotGuards(form.value, config.value, locale.value))

// 当前置 Token 或白名单被清空导致不满足硬门禁时，同步复位开关，杜绝锁定态下残留已勾选假象
watch(
  () => guards.value.canEnableBot,
  (ready) => {
    if (!ready) {
      if (form.value.enabled) form.value.enabled = false
      if (form.value.dailyReportEnabled) form.value.dailyReportEnabled = false
    }
  }
)

function focusMissingPrereq() {
  if (!guards.value.hasEffectiveToken) {
    const el = document.getElementById('tg-bot-token')
    if (el instanceof HTMLInputElement) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      el.focus()
      return
    }
  }
  const chatWrap = document.getElementById('tg-chat-ids-section')
  const chatInput = chatWrap?.querySelector<HTMLInputElement>('input')
  if (chatInput) {
    chatInput.scrollIntoView({ behavior: 'smooth', block: 'center' })
    chatInput.focus()
  }
}

const prereqActionLabel = computed(() => {
  if (!guards.value.hasEffectiveToken) {
    return isEn.value ? 'Fill Bot Token' : '前往填写 Bot Token'
  }
  return isEn.value ? 'Add Whitelist Chat ID' : '前往添加白名单 Chat ID'
})

async function triggerDailyReportNow() {
  runningDaily.value = true
  try {
    const res = await tgbotApi.runDailyReport()
    const sent = res.sent ?? 0
    toast({
      tone: res.ok === false ? 'warning' : 'success',
      title: isEn.value ? 'Daily report dispatched' : '已立即触发每日播报',
      body: isEn.value
        ? `Delivered to ${sent} authorized chat(s).`
        : `已向 ${sent} 个白名单会话投递`
    })
  } catch (err) {
    toastError(isEn.value ? 'Failed to send daily report' : '立即触发每日播报失败', err)
  } finally {
    runningDaily.value = false
  }
}

onMounted(() => {
  void loadData()
})
</script>

<template>
  <div data-setting-id="setting-tgbot" class="space-y-4">
    <SectionCard
      :title="isEn ? 'Telegram Bot Webhook Control & Daily Report' : 'Telegram Bot Webhook 双向控制与每日播报'"
      :note="isEn ? 'Cloudflare Workers native HTTPS Webhook (zero polling cost) · Tier 2 verified updates' : 'Cloudflare Workers 原生 HTTPS Webhook 模式（零后台轮询额度消耗）· 凭据变更走 Tier 2 验密'"
    >
      <template #action>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="btn btn--sm" :disabled="loading" @click="loadData">
            <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loading }" />
            <span>{{ isEn ? 'Refresh' : '刷新' }}</span>
          </button>
          <LockedControlGuard
            :locked="!guards.canTestSend"
            :block="false"
            :visible-reason="false"
            :reason="guards.testLockReason"
          >
            <button
              type="button"
              class="btn btn--sm"
              :disabled="testing"
              @click="sendTestMessage"
            >
              <Icon icon="tabler:send" width="14" height="14" />
              <span>{{ testing ? (isEn ? 'Testing…' : '测试中…') : (isEn ? 'Send Test' : '测试发送') }}</span>
            </button>
          </LockedControlGuard>
        </div>
      </template>

      <div class="space-y-4 p-4 sm:p-5">
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/35 px-3.5 py-2.5">
          <DependencyChips :items="depChips" />
          <span class="mono text-xs text-muted-foreground tabular-nums">
            {{ isEn ? `Last update: ${lastUpdateText}` : `最近心跳：${lastUpdateText}` }}
          </span>
        </div>

        <div
          v-if="loadError || config?.lastError"
          role="alert"
          class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ loadError || config?.lastError }}
        </div>

        <form class="max-w-[640px] space-y-5" @submit.prevent="saveConfig">
          <!-- Step 1：基础凭据、授权白名单与 Webhook 回调配置 -->
          <div class="space-y-4">
            <div class="flex items-center gap-2 text-xs font-semibold text-foreground">
              <span class="inline-flex size-5 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-accent-foreground">1</span>
              <span>{{ isEn ? 'Bot Credentials, Chat Whitelist & Webhook Endpoint' : '基础凭据、授权白名单与 Webhook 回调配置' }}</span>
            </div>

            <!-- Bot Token -->
            <div class="field">
              <div class="flex items-center gap-1.5">
                <label for="tg-bot-token">Bot Token</label>
                <FieldHelpTip
                  :text="isEn
                    ? 'Issued by @BotFather. Encrypted at rest with AES-256-GCM; leave blank to keep existing token.'
                    : '从 @BotFather 获取；服务端 AES-256-GCM 加密落库，编辑时留空保留原密文。'"
                />
              </div>
              <input
                id="tg-bot-token"
                v-model="form.botToken"
                type="password"
                class="input mono"
                autocomplete="new-password"
                :placeholder="config?.hasBotToken
                  ? (isEn ? `Stored (${config.tokenHint || '***'}) — leave blank to keep` : `已保存密文（${config.tokenHint || '***'}），留空保持不变`)
                  : 'demo_token_placeholder'"
              >
            </div>

            <!-- Chat ID 白名单 TagChipInput -->
            <div id="tg-chat-ids-section" class="field">
              <div class="flex items-center gap-1.5">
                <label>{{ isEn ? 'Authorized Chat ID Whitelist' : '允许交互的 Chat ID 白名单' }}</label>
                <FieldHelpTip
                  :text="isEn
                    ? 'Only numeric Telegram user/group IDs in this list can execute commands or receive daily reports.'
                    : '仅此白名单内的个人或群组数字 ID 可执行 Bot 指令并接收每日播报，支持多行粘贴自动拆分去重。'"
                />
              </div>
              <TagChipInput
                v-model="form.chatIdsText"
                :validate="validateChatIdToken"
                :label="isEn ? 'Authorized Telegram Chat IDs' : 'Telegram Chat ID 白名单'"
                :placeholder="isEn ? 'Enter numeric Chat ID and press Enter' : '输入数字 Chat ID 后按回车、逗号或空格确认'"
                :invalid-label="isEn ? 'Invalid Chat ID' : '无效 Chat ID'"
              />
            </div>

            <!-- 只读自动拼装 Webhook 回调地址 -->
            <div class="field">
              <div class="flex items-center gap-1.5">
                <label for="tg-webhook-url">{{ isEn ? 'Webhook Callback URL (Auto-assembled)' : 'Webhook 回调地址（自动拼装）' }}</label>
                <FieldHelpTip
                  :text="isEn
                    ? 'Automatically derived from your current Workers origin. Telegram delivers updates here over HTTPS.'
                    : '根据当前 Workers 站点域名自动拼装，Telegram 官方服务器将通过 HTTPS 推送更新至此端点。'"
                />
              </div>
              <div class="flex items-center gap-2">
                <input
                  id="tg-webhook-url"
                  :value="autoWebhookUrl"
                  type="url"
                  readonly
                  class="input mono min-w-0 flex-1 bg-muted/45 text-muted-foreground"
                >
                <button
                  type="button"
                  class="btn btn--sm shrink-0"
                  @click="copyWebhookUrl"
                >
                  <Icon icon="tabler:copy" width="14" height="14" />
                  <span>{{ isEn ? 'Copy' : '复制' }}</span>
                </button>
              </div>
              <p v-if="!isHttpsOrigin" class="m-0 mt-1 text-xs text-amber-700 dark:text-amber-300">
                {{ isEn
                  ? 'Local HTTP origin detected. Deploy to HTTPS (Cloudflare Workers domain) before registering Webhook with Telegram.'
                  : '当前为本地 HTTP 地址，部署至 HTTPS 域名（如 Cloudflare Workers 正式域名）后即可完成 Telegram Webhook 注册。' }}
              </p>
            </div>

            <!-- Webhook Secret 验签密钥（带随机生成按钮） -->
            <div class="field">
              <div class="flex items-center gap-1.5">
                <label for="tg-webhook-secret">{{ isEn ? 'Webhook Secret Token' : 'Webhook Secret（验签密钥）' }}</label>
                <FieldHelpTip
                  :text="isEn
                    ? 'Verified via X-Telegram-Bot-Api-Secret-Token header on every incoming webhook request.'
                    : '用于校验 Telegram 回调请求头 X-Telegram-Bot-Api-Secret-Token，防伪造请求；编辑时留空保持原密文。'"
                />
              </div>
              <div class="flex items-center gap-2">
                <input
                  id="tg-webhook-secret"
                  v-model="form.webhookSecret"
                  :type="revealGeneratedSecret ? 'text' : 'password'"
                  class="input mono min-w-0 flex-1"
                  autocomplete="new-password"
                  :placeholder="config?.hasWebhookSecret
                    ? (isEn ? 'Stored — leave blank to keep' : '已保存验签密钥，留空保持不变')
                    : (isEn ? 'Enter or click Generate (A-Z, a-z, 0-9, _, -)' : '输入或点击右侧随机生成 32 位安全密钥')"
                >
                <button
                  type="button"
                  class="btn btn--sm shrink-0"
                  @click="onGenerateWebhookSecret"
                >
                  <Icon icon="tabler:wand" width="14" height="14" />
                  <span>{{ isEn ? 'Generate' : '随机生成' }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- Step 2：启用双向交互控制与一键注册 Webhook（缺 Token 或白名单时真锁定） -->
          <div class="space-y-3 border-t border-border pt-4">
            <div class="flex items-center gap-2 text-xs font-semibold text-foreground">
              <span class="inline-flex size-5 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-accent-foreground">2</span>
              <span>{{ isEn ? 'Interactive Control & Webhook Registration' : '启用双向交互控制与注册 Webhook' }}</span>
            </div>

            <LockedControlGuard
              :locked="!guards.canEnableBot"
              :reason="guards.enableLockReason"
              :action-label="prereqActionLabel"
              :action="focusMissingPrereq"
            >
              <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-background p-3.5">
                <input
                  v-model="form.enabled"
                  type="checkbox"
                  class="mt-0.5 size-4 accent-[var(--primary)]"
                >
                <span class="min-w-0 flex-1">
                  <span class="block text-sm font-semibold text-foreground">
                    {{ isEn ? 'Enable Telegram Bot Interactive Control' : '启用 Telegram Bot 双向交互控制' }}
                  </span>
                  <span class="mt-0.5 block text-xs text-muted-foreground">
                    {{ isEn
                      ? 'Receive commands from authorized chat IDs via Webhook to inspect accounts, instances, tasks, traffic, and trigger safe actions.'
                      : '启用后仅响应白名单 Chat ID 通过 Webhook 发来的运维指令，高危实例操作将附带内联二次确认按钮。' }}
                  </span>
                </span>
              </label>
            </LockedControlGuard>

            <LockedControlGuard
              data-tgbot-register-guard
              :locked="!guards.canRegisterWebhook"
              :reason="guards.registerWebhookLockReason"
              :action-label="!guards.canEnableBot ? prereqActionLabel : undefined"
              :action="!guards.canEnableBot ? focusMissingPrereq : undefined"
            >
              <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-xl border border-border bg-muted/25 p-3.5">
                <div class="min-w-0 sm:flex-1 space-y-0.5">
                  <div class="text-xs font-semibold text-foreground">
                    {{ isEn ? 'Register Webhook with Telegram API' : '向 Telegram 官方注册 Webhook 回调' }}
                  </div>
                  <p class="m-0 text-xs text-muted-foreground">
                    {{ isEn
                      ? 'Calls setWebhook with your saved Bot Token, auto-assembled HTTPS endpoint, and Webhook Secret.'
                      : '使用已保存的 Bot Token、上方回调地址与 Webhook Secret 调用 Telegram setWebhook 完成绑定。' }}
                  </p>
                </div>
                <button
                  type="button"
                  class="btn btn--sm w-full sm:w-auto sm:shrink-0"
                  :disabled="registering"
                  @click="registerWebhook"
                >
                  <Icon icon="tabler:webhook" width="15" height="15" />
                  <span>{{ registering ? (isEn ? 'Registering…' : '注册中…') : (isEn ? 'Register Webhook to Telegram' : '注册 Webhook 到 Telegram') }}</span>
                </button>
              </div>
            </LockedControlGuard>
          </div>

          <!-- Step 3：每日定时运维播报（凭据未就绪整块真锁定；未勾选时子项优雅收起，零孤锁） -->
          <div class="space-y-2.5 border-t border-border pt-4">
            <div class="flex items-center gap-2 text-xs font-semibold text-foreground">
              <span class="inline-flex size-5 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-accent-foreground">3</span>
              <span>{{ isEn ? 'Scheduled Daily Fleet Report' : '每日定时运维播报' }}</span>
            </div>

            <LockedControlGuard
              :locked="!guards.canConfigureDailyReport"
              :reason="guards.dailyReportLockReason"
              :action-label="prereqActionLabel"
              :action="focusMissingPrereq"
            >
              <div class="space-y-3 rounded-xl border border-border bg-muted/25 p-4">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label class="flex cursor-pointer items-center gap-2.5">
                    <input
                      v-model="form.dailyReportEnabled"
                      type="checkbox"
                      class="size-4 accent-[var(--primary)]"
                    >
                    <span class="text-sm font-semibold text-foreground">
                      {{ isEn ? 'Enable Scheduled Daily Fleet Report' : '开启每日定时运维播报' }}
                    </span>
                  </label>

                  <LockedControlGuard
                    v-if="guards.canConfigureDailyReport"
                    :locked="!guards.canRunDailyReportNow"
                    :block="false"
                    :visible-reason="false"
                    :reason="guards.runDailyLockReason"
                  >
                    <button
                      type="button"
                      class="btn btn--xs"
                      :disabled="runningDaily"
                      @click="triggerDailyReportNow"
                    >
                      <Icon icon="tabler:calendar-bolt" width="13" height="13" />
                      <span>{{ runningDaily ? (isEn ? 'Sending…' : '推送中…') : (isEn ? 'Send Daily Report Now' : '立即触发日报') }}</span>
                    </button>
                  </LockedControlGuard>
                </div>

                <!-- 未勾选时优雅收起，避免左侧输入框全亮右侧孤锁的视觉分裂 -->
                <p
                  v-if="!form.dailyReportEnabled"
                  class="m-0 text-xs text-muted-foreground"
                >
                  {{ isEn
                    ? 'Check the box above to schedule daily fleet summaries and pick push hour & timezone.'
                    : '勾选开启后可配置每日自动推送小时、快捷时间点与播报时区。' }}
                </p>

                <div v-else class="grid gap-4 border-t border-border/70 pt-3 sm:grid-cols-[minmax(0,1.25fr)_minmax(0,0.95fr)]">
                  <div class="field">
                    <label for="tg-report-hour">{{ isEn ? 'Hour (0–23)' : '每日推送小时（0–23）' }}</label>
                    <input
                      id="tg-report-hour"
                      v-model.number="form.dailyReportHour"
                      type="number"
                      min="0"
                      max="23"
                      step="1"
                      class="input mono tabular-nums"
                    >
                    <div class="mt-1.5 flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5">
                      <button
                        v-for="h in hourPresets"
                        :key="h"
                        type="button"
                        class="pill !h-7 shrink-0 !px-2.5 text-xs whitespace-nowrap tabular-nums"
                        :class="{ 'is-active': form.dailyReportHour === h }"
                        @click="form.dailyReportHour = h"
                      >
                        {{ String(h).padStart(2, '0') }}:00
                      </button>
                    </div>
                  </div>

                  <div class="field">
                    <label>{{ isEn ? 'Report Timezone' : '播报时区' }}</label>
                    <SelectMenu
                      :model-value="form.dailyReportTimezone"
                      :groups="timezoneGroups"
                      @update:model-value="v => form.dailyReportTimezone = String(v)"
                    />
                  </div>
                </div>
              </div>
            </LockedControlGuard>
          </div>

          <div
            v-if="formError"
            role="alert"
            class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {{ formError }}
          </div>

          <div class="flex flex-wrap items-center gap-2 pt-1">
            <button type="submit" class="btn" :disabled="saving">
              <Icon icon="tabler:shield-lock" width="15" height="15" />
              <span>{{ saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Verify & Save TG Bot' : 'Tier 2 验密并保存配置') }}</span>
            </button>
          </div>
        </form>
      </div>
    </SectionCard>

    <!-- 低频指令清单与安全说明默认折叠 -->
    <CollapsibleSection
      id="setting-tgbot-commands"
      :title="isEn ? 'Telegram Bot Command Reference & Safety Guardrails' : 'Telegram Bot 指令清单与二次确认安全说明（默认折叠）'"
      :subtitle="isEn ? '/start, /accounts, /instances, /tasks, /traffic and inline confirmation rules' : '内置指令列表、高危实例操作二次确认机制与审计标识说明'"
      icon="tabler:brand-telegram"
      :default-open="false"
    >
      <div class="space-y-3 text-xs leading-5 text-muted-foreground">
        <div class="grid gap-2 sm:grid-cols-2">
          <div class="rounded-lg border border-border bg-muted/35 p-2.5">
            <code class="mono font-semibold text-foreground">/start</code>
            <p class="m-0 mt-1">{{ isEn ? 'Show interactive control menu & bot identity.' : '唤出交互式快捷按钮菜单与当前面板状态概览。' }}</p>
          </div>
          <div class="rounded-lg border border-border bg-muted/35 p-2.5">
            <code class="mono font-semibold text-foreground">/accounts</code>
            <p class="m-0 mt-1">{{ isEn ? 'Inspect OCI account health & regions.' : '查询已接入 OCI 账号健康状态与订阅区域摘要。' }}</p>
          </div>
          <div class="rounded-lg border border-border bg-muted/35 p-2.5">
            <code class="mono font-semibold text-foreground">/instances</code>
            <p class="m-0 mt-1">{{ isEn ? 'List instances with safe inline actions.' : '列出跨账号实例并支持带二次确认的启停/重启/换 IP。' }}</p>
          </div>
          <div class="rounded-lg border border-border bg-muted/35 p-2.5">
            <code class="mono font-semibold text-foreground">/tasks</code>
            <p class="m-0 mt-1">{{ isEn ? 'Check hunt, resize, and IP rotation tasks.' : '查看抢机、定时升配与自动换 IP 队列运行进度。' }}</p>
          </div>
          <div class="rounded-lg border border-border bg-muted/35 p-2.5 sm:col-span-2">
            <code class="mono font-semibold text-foreground">/traffic</code>
            <p class="m-0 mt-1">{{ isEn ? 'Show 24h / 30d outbound traffic & 10TB free quota usage.' : '查询跨账号近期出站流量消耗与 10TB Always Free 额度占比。' }}</p>
          </div>
        </div>
        <ul class="m-0 list-disc space-y-1 pl-5">
          <li>{{ isEn ? 'All destructive or state-changing Bot commands require inline two-step button confirmation before execution.' : '所有高影响 Bot 指令（关机/重启/换 IP）均强制经 Telegram 内联二次确认按钮防误触。' }}</li>
          <li>{{ isEn ? 'Every action triggered via Telegram Bot is recorded in Audit Logs with actor_kind="tgbot" (Telegram Bot).' : '通过机器人发起的每次操作均落库不可变审计日志，操作者来源标注为 Telegram Bot（actor_kind: tgbot）。' }}</li>
        </ul>
      </div>
    </CollapsibleSection>
  </div>
</template>
