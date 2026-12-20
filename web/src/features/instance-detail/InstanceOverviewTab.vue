<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed } from 'vue'
import { locale, t } from '@/i18n'
import SectionCard from '@/components/SectionCard.vue'
import KeyValueList from '@/components/KeyValueList.vue'
import CodeBlock from '@/components/CodeBlock.vue'
import type { InstanceDetailWorkspace } from './useInstanceDetail'

defineProps<{ ctx: InstanceDetailWorkspace }>()
const emit = defineEmits<{ navigateTab: [tab: string] }>()
const isEn = computed(() => locale.value === 'en')
</script>

<template>
  <div v-if="ctx.inst.value && ctx.account.value" class="tab-stack">
    <SectionCard :title="t.instDrawer.basicInfo">
      <KeyValueList :items="[
        { k: 'OCID', v: ctx.inst.value.id, mono: true, copyable: true, secret: 'ocid' },
        { k: t.instDrawer.kState, v: t.enums.lifecycle[ctx.inst.value.state] ?? ctx.inst.value.state, mono: true },
        { k: t.instDrawer.kRegionAd, v: `${ctx.inst.value.region} · ${ctx.inst.value.ad}`, mono: true },
        { k: t.instDrawer.kUptime, v: ctx.uptimeDetail.value, mono: true },
        { k: t.instDrawer.kAccount, v: `${ctx.account.value.alias} · ${ctx.account.value.code}`, tone: ctx.color.value }
      ]" />
    </SectionCard>

    <SectionCard :title="t.instDrawer.computeConfig">
      <KeyValueList :items="[
        { k: 'Shape', v: ctx.inst.value.shape, mono: true },
        { k: 'OCPU', v: String(ctx.inst.value.ocpu), mono: true },
        { k: t.instDrawer.kMemory, v: `${ctx.inst.value.memGb} GB`, mono: true },
        { k: t.instDrawer.kBoot, v: `${ctx.inst.value.bootGb} GB · VPU ${ctx.inst.value.vpu}`, mono: true }
      ]" />
    </SectionCard>

    <SectionCard
      :title="isEn ? 'Advanced Instance Capabilities' : '高阶运维工具直达'"
      :note="isEn ? 'Free AMD 500Mbps NLB boost & 9-step safe auto-rescue' : '免费 AMD 500Mbps 解锁与 9 步一键自动救砖 / 缩容'"
    >
      <div class="grid gap-2.5 p-3.5 sm:grid-cols-2">
        <button
          type="button"
          class="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-left transition-colors hover:bg-muted"
          @click="emit('navigateTab', 'network')"
        >
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Icon icon="tabler:bolt" width="14" height="14" class="text-primary" />
              <span>{{ isEn ? 'AMD 500Mbps NLB Boost' : '免费 AMD 500Mbps 解锁' }}</span>
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ isEn ? 'Quota check & NLB toggle in Network tab' : '在「网络」页检测免费 NLB 配额并开关' }}
            </div>
          </div>
          <Icon icon="tabler:chevron-right" width="16" height="16" class="shrink-0 text-muted-foreground" />
        </button>

        <button
          type="button"
          class="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-left transition-colors hover:bg-muted"
          @click="emit('navigateTab', 'storage')"
        >
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Icon icon="tabler:first-aid-kit" width="14" height="14" class="text-amber-600 dark:text-amber-400" />
              <span>{{ isEn ? '9-Step Auto-Rescue / Shrink' : '9 步一键救砖 / 缩小硬盘' }}</span>
            </div>
            <div class="mt-0.5 text-xs text-muted-foreground">
              {{ isEn ? 'Safe 47 GB shrink & key/password repair in Storage tab' : '在「存储」页保留备份卷并安全自动救砖' }}
            </div>
          </div>
          <Icon icon="tabler:chevron-right" width="16" height="16" class="shrink-0 text-muted-foreground" />
        </button>
      </div>
    </SectionCard>

    <SectionCard v-if="ctx.sshKeys.value" :title="t.instDrawer.sshKeys" :note="t.instDrawer.injected">
      <CodeBlock :code="ctx.sshKeys.value" />
    </SectionCard>

    <SectionCard v-if="ctx.cloudInit.value" :title="t.instDrawer.cloudInitMeta" :note="t.instDrawer.injectedReadonly">
      <CodeBlock :code="ctx.cloudInit.value" />
    </SectionCard>
  </div>
</template>

<style scoped>
.tab-stack { display: flex; flex-direction: column; gap: 12px; }
</style>
