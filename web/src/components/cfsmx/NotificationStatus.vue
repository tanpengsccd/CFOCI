<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { notifications, type ChannelDTO } from '@/api'
import { locale } from '@/i18n'
const props = defineProps<{ event: string }>()
const channels = ref<ChannelDTO[]>([])
const ready = ref(false)
const count = computed(() => channels.value.filter(c => c.enabled &&
  (c.events.includes('*') || c.events.includes(props.event))).length)
onMounted(async () => {
  try { channels.value = (await notifications.list()).channels }
  catch { return }
  ready.value = true
})
</script>

<template>
  <RouterLink to="/settings?section=notify" class="inline-flex min-h-11 items-center gap-2 text-xs text-primary hover:underline">
    <span v-if="!ready">{{ locale === 'en' ? 'Check notifications' : '查看通知配置' }}</span>
    <span v-else-if="count">{{ locale === 'en' ? 'Subscribed channels' : '已订阅渠道' }} · {{ count }}</span>
    <span v-else>{{ locale === 'en' ? 'Notifications off · Enable a channel and subscribe' : '推送未开启 · 前往启用渠道并订阅事件' }}</span> ↗
  </RouterLink>
</template>
