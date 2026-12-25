<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { toast } from '@/store/ui'
import FieldHelpTip from './FieldHelpTip.vue'

const props = withDefaults(defineProps<{
  locked: boolean
  reason: string
  block?: boolean
  actionLabel?: string
  action?: () => void
  href?: string
  secondaryLabel?: string
  secondaryAction?: () => void
  visibleReason?: boolean
}>(), {
  block: true,
  visibleReason: true
})

function notifyLocked() {
  toast({ tone: 'warning', title: props.reason })
}
</script>

<template>
  <div
    class="min-w-0 max-w-full"
    :class="block ? 'block w-full' : 'inline-block w-fit'"
    :data-locked="locked ? 'true' : undefined"
  >
    <div
      class="relative"
      :class="[
        locked ? 'pr-8' : '',
        block ? 'block w-full' : 'inline-block w-fit max-w-full'
      ]"
    >
      <fieldset
        :disabled="locked"
        :inert="locked"
        class="m-0 min-w-0 border-0 p-0"
        :class="{ 'pointer-events-none select-none opacity-60': locked }"
      >
        <slot />
      </fieldset>
      <FieldHelpTip v-if="locked" block class="absolute inset-0" :text="reason" :disabled="visibleReason">
        <button
          type="button"
          data-lock-trigger
          class="flex size-full cursor-not-allowed justify-end rounded-lg bg-transparent p-1"
          :class="block ? 'items-start' : 'items-center'"
          :aria-label="reason"
          @click.stop.prevent="notifyLocked"
        >
          <span class="inline-flex items-center justify-center rounded-md bg-warning/15 p-1 text-warning">
            <Icon icon="tabler:lock" width="15" height="15" />
          </span>
        </button>
      </FieldHelpTip>
    </div>

    <div
      v-if="locked && (visibleReason || actionLabel || secondaryLabel)"
      data-lock-reason
      class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5 break-words"
    >
      <span v-if="visibleReason" class="inline-flex items-center gap-1 text-warning">
        <Icon icon="tabler:info-circle" width="14" height="14" class="shrink-0" />
        <span>{{ reason }}</span>
      </span>
      <a
        v-if="href && actionLabel"
        class="inline-flex min-h-8 items-center gap-1 rounded-md font-semibold text-primary hover:underline"
        :href="href"
        target="_blank"
        rel="noopener noreferrer"
      >
        <span>{{ actionLabel }}</span>
        <Icon icon="tabler:arrow-up-right" width="14" height="14" />
      </a>
      <button
        v-else-if="action && actionLabel"
        type="button"
        class="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent p-0 font-semibold text-primary hover:underline"
        @click.stop="action()"
      >
        <span>{{ actionLabel }}</span>
        <Icon icon="tabler:arrow-up-right" width="14" height="14" />
      </button>
      <button
        v-if="secondaryAction && secondaryLabel"
        type="button"
        class="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent p-0 font-semibold text-primary hover:underline"
        @click.stop="secondaryAction()"
      >
        <span>{{ secondaryLabel }}</span>
        <Icon icon="tabler:arrow-up-right" width="14" height="14" />
      </button>
    </div>
  </div>
</template>
