<script setup lang="ts">
import { locale, t } from '@/i18n'
import { copy, selectElementText } from '@/lib/format'
import { useStore } from '@/store'

const props = defineProps<{ code: string; copyable?: boolean }>()
const { toast } = useStore()

async function onCopy(e: MouseEvent) {
  if (!props.copyable) return
  const targetEl = e.currentTarget as Element | null
  const ok = await copy(props.code)
  if (ok) {
    toast({ tone: 'accent', title: t.ui.copied })
  } else {
    const selected = selectElementText(targetEl)
    toast({
      tone: 'warning',
      title: selected
        ? (locale.value === 'en' ? 'Copy failed — text selected for manual copy' : '复制失败，已选中文本请手动复制')
        : (locale.value === 'en' ? 'Copy failed — please select and copy manually' : '复制失败，请手动选中复制')
    })
  }
}
</script>

<template>
  <pre class="code mono" :class="{ 'is-copyable': copyable }" @click="onCopy">{{ code }}</pre>
</template>

<style scoped>
.code {
  margin: 14px 16px; padding: 12px; border-radius: var(--radius-md);
  background: var(--bg-inset); border: 1px solid var(--border-subtle);
  font-size: 12px; line-height: 18px; color: var(--muted-foreground);
  white-space: pre-wrap; word-break: break-all;
}
.is-copyable { cursor: copy; }
.is-copyable:hover { border-color: var(--border-control); }
</style>
