<script setup lang="ts">
/**
 * CFOCI v3 独立「通知」主视图（/notifications）：
 * 完整聚合通知渠道矩阵、Telegram Bot Webhook 双向控制、Cloudflare 凭据与 DNS 告警联动。
 */
import { computed, nextTick, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { locale } from '@/i18n'
import { focusSettingTarget } from '@/lib/navigation'
import { defineTrackedAsyncView } from '@/lib/asyncView'

const NotificationsView = defineTrackedAsyncView(() => import('./NotificationsView.vue'), { compact: true })
const TgBotSettingsPanel = defineTrackedAsyncView(() => import('@/features/settings/TgBotSettingsPanel.vue'), { compact: true })
const CloudflareSettingsPanel = defineTrackedAsyncView(() => import('@/features/settings/CloudflareSettingsPanel.vue'), { compact: true })

const route = useRoute()
const router = useRouter()
const isEn = computed(() => locale.value === 'en')

async function consumeFocus() {
  const focusId = typeof route.query.focus === 'string' ? route.query.focus : ''
  if (!focusId || !/^[a-z0-9-]+$/i.test(focusId)) return
  await nextTick()
  for (let i = 0; i < 30; i++) {
    if (document.querySelector(`[data-setting-id="${focusId}"]`)) break
    await new Promise(r => setTimeout(r, 50))
  }
  focusSettingTarget(focusId)
  const nextQuery = { ...route.query }
  delete nextQuery.focus
  void router.replace({ path: route.path, query: nextQuery })
}

onMounted(() => { void consumeFocus() })
watch(() => route.query.focus, () => { void consumeFocus() })
</script>

<template>
  <div class="page space-y-5">
    <header class="page-head">
      <div>
        <h1 class="page-title m-0">{{ isEn ? 'Notifications & Integrations' : '通知与告警集成' }}</h1>
        <p class="page-sub">
          {{ isEn
            ? 'Notification channels, Telegram Bot Webhook commands & daily reports, and Cloudflare DNS credentials.'
            : '统一管理通知渠道矩阵、Telegram Bot Webhook 双向指令与日报，以及 Cloudflare DNS / 告警联动。' }}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <RouterLink to="/network?tab=cloudflareDns" class="btn btn--sm">
          {{ isEn ? 'Cloudflare DNS Records' : 'Cloudflare DNS 管理' }}
        </RouterLink>
      </div>
    </header>

    <div data-setting-id="section-notify">
      <NotificationsView embedded />
    </div>

    <TgBotSettingsPanel />

    <div data-setting-id="section-cloudflare">
      <CloudflareSettingsPanel />
    </div>
  </div>
</template>
