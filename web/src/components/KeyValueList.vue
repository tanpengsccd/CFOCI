<script setup lang="ts">
import { locale, t } from '@/i18n'
import { copy, selectElementText } from '@/lib/format'
import { useStore } from '@/store'
import type { KvItem } from '@/types'
import MaskedText from '@/components/MaskedText.vue'

const props = defineProps<{ items: KvItem[] }>()
const { toast } = useStore()

/**
 * 复制的永远是**原文**，不是打过码的显示值。
 *
 * 详情抽屉里的 OCID、IP 复制出来就是要拿去用的。给一串星号等于把
 * 隐私功能变成了故意添堵。
 */
async function onCopy(item: KvItem, event?: Event) {
  if (!item.copyable) return
  const targetEl = (event?.currentTarget as Element | null) ?? null
  const ok = await copy(item.v)
  if (ok) {
    toast({ tone: 'accent', title: t.common.copied })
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
  <dl class="kv">
    <template v-for="item in props.items" :key="item.k">
      <dt :title="item.title" :class="{ 'has-title': item.title }">{{ item.k }}</dt>
      <!-- 带 secret 的走 MaskedText：它自己管打码与展开，
           复制也由它处理，所以这里不再挂 click -->
      <dd v-if="item.secret" :class="{ mono: item.mono, 'has-action': item.action }" :title="item.title"
          :style="{ color: item.tone ?? 'var(--foreground)' }">
        <MaskedText :value="item.v" :kind="item.secret" :copyable="item.copyable" />
        <button v-if="item.action" class="kv__act" :class="{ 'is-warning': item.action.tone === 'warning' }"
                :disabled="item.action.disabled" @click.stop="item.action.onClick()">{{ item.action.label }}</button>
      </dd>
      <dd v-else-if="item.href" :class="{ mono: item.mono }">
        <a :href="item.href" target="_blank" rel="noopener noreferrer">{{ item.v }}</a>
      </dd>
      <dd v-else :class="{ mono: item.mono, 'is-copyable': item.copyable }"
          :style="{ color: item.tone ?? 'var(--foreground)' }"
          :role="item.copyable ? 'button' : undefined"
          :tabindex="item.copyable ? 0 : undefined"
          @click="onCopy(item, $event)"
          @keydown.enter.prevent="onCopy(item, $event)"
          @keydown.space.prevent="onCopy(item, $event)">{{ item.v }}</dd>
    </template>
  </dl>
</template>

<style scoped>
.kv { margin: 0; padding: 6px 16px 10px; display: grid; grid-template-columns: 116px 1fr; }
dt, dd {
  margin: 0; padding: 7px 0; border-bottom: 1px solid var(--border-subtle);
  font-size: 12px; align-self: baseline; word-break: break-all;
}
dt { color: var(--muted-foreground); }
dt.has-title { cursor: help; }
dd.is-copyable { cursor: copy; border-radius: var(--radius-sm); }
dd.is-copyable:hover { color: var(--primary); }
dd.is-copyable:focus-visible { color: var(--primary); outline: 2px solid var(--ring); outline-offset: 2px; }
dd a { color: var(--primary); text-decoration: none; }
dd a:hover { text-decoration: underline; }
/* 行内操作（比如 IPv6 地址旁的「移除」）：值与按钮各占一端 */
dd.has-action { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.kv__act {
  flex: 0 0 auto; height: 24px; padding: 0 8px; border-radius: var(--radius-sm);
  border: 1px solid var(--border-control); background: transparent;
  color: var(--muted-foreground); font-size: 12px; font-family: inherit; cursor: pointer;
}
.kv__act:hover:not(:disabled) { color: var(--foreground); background: var(--bg-hover); }
.kv__act.is-warning { border-color: var(--warning); color: var(--warning); }
.kv__act:disabled { opacity: 0.45; cursor: not-allowed; }

@media (max-width: 480px) {
  .kv { padding: 6px 14px 10px; grid-template-columns: 94px 1fr; column-gap: 8px; }
  dd.has-action { flex-wrap: wrap; }
  .kv__act { height: 28px; padding: 0 10px; }
}
</style>
