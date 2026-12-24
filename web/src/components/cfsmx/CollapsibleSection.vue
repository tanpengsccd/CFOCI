<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, ref } from 'vue'
import { toast } from '@/store/ui'
import DependencyChips, { type DepChipItem } from './DependencyChips.vue'

const props = withDefaults(defineProps<{
  id: string
  title: string
  subtitle?: string
  icon?: string
  badge?: string
  tone?: 'neutral' | 'on' | 'warning' | 'danger'
  locked?: boolean
  lockReason?: string
  depChips?: DepChipItem[]
  lockActionLabel?: string
  onLockAction?: () => void
  defaultOpen?: boolean
  open?: boolean
}>(), {
  icon: 'tabler:adjustments',
  tone: 'neutral',
  defaultOpen: false,
  open: undefined
})

const emit = defineEmits<{ 'update:open': [value: boolean] }>()

const localOpen = ref(props.defaultOpen)
const expanded = computed(() => !props.locked && (props.open !== undefined ? props.open : localOpen.value))

function setOpen(value: boolean) {
  if (value && props.locked) {
    if (props.lockReason) toast({ tone: 'warning', title: props.lockReason })
    return
  }
  localOpen.value = value
  emit('update:open', value)
}

defineExpose({ expand: () => setOpen(true), collapse: () => setOpen(false) })
</script>

<template>
  <section
    :data-setting-id="id"
    :data-locked="locked ? 'true' : undefined"
    class="min-w-0 scroll-my-24 overflow-clip rounded-xl border border-border bg-card bg-clip-padding text-foreground shadow-xs"
    @reveal-setting="setOpen(true)"
    @invalid.capture="setOpen(true)"
  >
    <div class="flex flex-wrap items-center">
      <h2 class="m-0 min-w-0 flex-1 basis-72">
        <button
          type="button"
          :aria-disabled="locked || undefined"
          :aria-expanded="expanded"
          :aria-controls="`body-${id}`"
          class="flex w-full items-center gap-3 rounded-xl border-0 bg-transparent px-4 py-3.5 text-left text-foreground transition-colors hover:bg-muted/70 sm:px-5"
          :class="locked ? 'cursor-not-allowed' : 'cursor-pointer'"
          @click="setOpen(!expanded)"
        >
          <span class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
            <Icon :icon="icon" width="18" height="18" />
          </span>

          <span class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
            <span class="min-w-0 grow basis-52 break-words">
              <span class="block text-sm leading-5 font-semibold text-foreground">{{ title }}</span>
              <span v-if="subtitle" class="mt-0.5 block text-xs font-normal text-muted-foreground">{{ subtitle }}</span>
            </span>

            <span
              v-if="badge"
              class="max-w-full rounded-md px-2 py-0.5 text-xs font-medium tabular-nums"
              :class="tone === 'on'
                ? 'bg-success/12 text-success'
                : tone === 'warning'
                  ? 'bg-warning/14 text-warning'
                  : tone === 'danger'
                    ? 'bg-destructive/12 text-destructive'
                    : 'bg-muted text-muted-foreground'"
            >
              {{ badge }}
            </span>

            <DependencyChips v-if="depChips?.length" class="basis-full pt-0.5" :items="depChips" />

            <span v-if="locked && lockReason" class="basis-full text-xs font-medium text-warning">
              {{ lockReason }}
            </span>
          </span>

          <Icon
            :icon="locked ? 'tabler:lock' : 'tabler:chevron-down'"
            width="17"
            height="17"
            class="shrink-0 text-muted-foreground transition-transform duration-150"
            :class="{ 'rotate-180': expanded && !locked }"
          />
        </button>
      </h2>

      <div v-if="locked && (lockActionLabel || $slots.unlock)" class="flex max-w-full flex-wrap items-center gap-2 px-4 pb-3 sm:py-3">
        <button
          v-if="lockActionLabel"
          type="button"
          class="btn btn--sm btn--primary"
          @click="onLockAction?.()"
        >
          <span>{{ lockActionLabel }}</span>
          <Icon icon="tabler:arrow-up-right" width="14" height="14" />
        </button>
        <slot name="unlock" />
      </div>
    </div>

    <div
      :class="{ expanded }"
      :id="`body-${id}`"
      :inert="!expanded"
      class="fold"
    >
      <div class="min-h-0 overflow-hidden">
        <div class="space-y-4 border-t border-border p-4 sm:p-5"><slot /></div>
      </div>
    </div>
  </section>
</template>
<style scoped>
.fold { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 180ms cubic-bezier(.23,1,.32,1); }
.fold.expanded { grid-template-rows: 1fr; transition-duration: 240ms; }
@media (prefers-reduced-motion: reduce) { .fold { transition: none; } }
</style>
