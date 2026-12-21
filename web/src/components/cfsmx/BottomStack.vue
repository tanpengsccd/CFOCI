<script setup lang="ts">
/**
 * 全局唯一底部浮层协调栈（BottomStack）：
 * 1. 最高优先级：跨路由浮动延迟撤回条（Undo Bar），撤回按钮采用高对比安全色（严禁实心红），弱化「立即执行」防误触；
 * 2. 协调 Toast 展示位置，保证 Toast 绝不遮挡撤回按钮，并叠加 env(safe-area-inset-bottom) 适配窄屏。
 */
import { Icon } from '@iconify/vue'
import { computed, ref, watch } from 'vue'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { TOAST_STACK_TOP_OFFSET, useBottomStack } from '@/store/bottomStack'
import { rightDrawerCount } from '@/composables/useOverlayStack'
import { copy } from '@/lib/format'

const { state, dismissToast } = useStore()
const { undoState, tasks, cancelUndoAction, executeUndoNow } = useBottomStack()
const hasOpenDrawer = computed(() => rightDrawerCount.value > 0)
const toastStackStyle = { top: TOAST_STACK_TOP_OFFSET }

const copied = ref(false)
watch(() => state.toast, () => { copied.value = false })

const toastToneClass = computed(() => {
  switch (state.toast?.tone) {
    case 'success': return 'border-emerald-500/45'
    case 'warning': return 'border-amber-500/50'
    case 'danger': return 'border-rose-500/55'
    case 'info': return 'border-sky-500/45'
    default: return 'border-primary/50'
  }
})

const toastDotClass = computed(() => {
  switch (state.toast?.tone) {
    case 'success': return 'bg-emerald-500'
    case 'warning': return 'bg-amber-500'
    case 'danger': return 'bg-rose-500'
    case 'info': return 'bg-sky-500'
    default: return 'bg-primary'
  }
})

async function onCopyCmd() {
  if (!state.toast?.command) return
  try {
    await copy(state.toast.command)
    copied.value = true
  } catch {
    copied.value = false
  }
}

const primaryTask = computed(() => tasks.value[0] ?? null)
const extraCount = computed(() => Math.max(0, tasks.value.length - 1))
</script>

<template>
  <Teleport to="body">
    <!-- 全局 Toast 锚定于顶栏正下方安全区：绝不遮挡顶栏面包屑/搜索栏，仅右侧抽屉打开时左移避让，居中弹窗保持右侧 340px 安全列宽 -->
    <div
      data-toast-stack
      class="pointer-events-none fixed inset-x-3 z-[66] isolate flex flex-col items-center gap-2.5 sm:inset-x-auto sm:max-w-[calc(100vw-2rem)]"
      :class="hasOpenDrawer
        ? 'sm:left-6 sm:w-[24rem] sm:items-start'
        : 'sm:right-5 sm:w-[340px] sm:max-w-[340px] sm:items-end'"
      :style="toastStackStyle"
    >
      <Transition name="toast">
        <div
          v-if="state.toast"
          role="status"
          aria-live="polite"
          class="pointer-events-auto w-full rounded-2xl border bg-popover p-4 text-popover-foreground shadow-2xl"
          :class="toastToneClass"
        >
          <div class="flex items-center gap-2.5">
            <span class="size-2 shrink-0 rounded-full" :class="toastDotClass" />
            <strong class="min-w-0 flex-1 text-xs leading-5 font-semibold break-words">{{ state.toast.title }}</strong>
            <button
              type="button"
              class="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
              :aria-label="t.common.close"
              @click="dismissToast()"
            >
              <Icon icon="tabler:x" width="14" height="14" />
            </button>
          </div>
          <p v-if="state.toast.body" class="mt-1.5 mb-0 text-xs leading-5 whitespace-pre-line text-muted-foreground break-words">
            {{ state.toast.body }}
          </p>
          <button
            v-if="state.toast.command"
            type="button"
            class="mt-2.5 flex w-full cursor-pointer items-center gap-2 rounded-lg border border-border bg-muted/70 px-2.5 py-2 text-left text-xs text-foreground hover:border-ring"
            @click="onCopyCmd"
          >
            <span class="min-w-0 flex-1 truncate font-mono">{{ state.toast.commandDisplay ?? state.toast.command }}</span>
            <span class="shrink-0 font-medium text-primary">{{ copied ? t.ui.copied : t.common.copy }}</span>
          </button>
          <RouterLink
            v-if="state.toast.link"
            :to="state.toast.link.to"
            class="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            @click="dismissToast()"
          >
            <span>{{ state.toast.link.label }}</span>
            <span aria-hidden="true">→</span>
          </RouterLink>
        </div>
      </Transition>
    </div>

    <!-- 底部延迟撤回条协调栈：仅右侧抽屉打开时左移避让右侧抽屉提交栏 -->
    <div
      data-bottom-stack
      class="pointer-events-none fixed inset-x-3 bottom-[max(14px,env(safe-area-inset-bottom))] z-[65] isolate flex flex-col gap-2.5 sm:inset-x-auto sm:max-w-[calc(100vw-2rem)]"
      :class="hasOpenDrawer
        ? 'sm:left-6 sm:w-[24rem] sm:items-start'
        : 'sm:right-5 sm:w-[340px] sm:max-w-[340px] sm:items-end'"
    >
      <!-- 全局唯一跨页浮动延迟撤回条（最高优先级锚定最底端） -->
      <div
        v-if="tasks.length > 0"
        data-undo-bar
        role="region"
        :aria-label="locale === 'en' ? 'Pending destructive actions' : '待执行高危操作撤回条'"
        class="pointer-events-auto w-full space-y-2 rounded-2xl border border-amber-500/45 bg-popover p-3.5 text-popover-foreground shadow-2xl"
      >
        <div v-if="extraCount > 0 && !undoState.expanded" class="flex items-center justify-between gap-2 border-b border-border pb-2 text-xs">
          <span class="font-medium text-amber-800 dark:text-amber-300 tabular-nums">
            {{ locale === 'en' ? `${tasks.length} pending actions` : `当前有 ${tasks.length} 项待执行高危操作` }}
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-primary hover:underline"
            @click="undoState.expanded = true"
          >
            {{ locale === 'en' ? 'Expand all' : '展开全部' }}
          </button>
        </div>

        <div
          v-for="task in (undoState.expanded ? tasks : (primaryTask ? [primaryTask] : []))"
          :key="task.id"
          class="space-y-2 rounded-xl border border-border/80 bg-muted/45 p-2.5"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="text-xs leading-5 font-semibold text-foreground break-words">{{ task.title }}</div>
              <div v-if="task.target" class="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{{ task.target }}</div>
            </div>
            <span class="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-2 py-0.5 font-mono text-xs font-semibold text-amber-900 tabular-nums dark:text-amber-200">
              <Icon icon="tabler:clock" width="12" height="12" />
              {{ task.remainingSecs }}s
            </span>
          </div>

          <div class="flex flex-wrap items-center justify-end gap-2">
            <!-- 弱化「立即执行」防误触 -->
            <button
              type="button"
              data-undo-now
              class="inline-flex min-h-8 cursor-pointer items-center rounded-lg border border-border bg-transparent px-2.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
              @click="executeUndoNow(task.id)"
            >
              {{ locale === 'en' ? 'Run now' : '立即执行' }}
            </button>
            <!-- 撤回按钮使用高对比翡翠安全色，严禁使用实心红 -->
            <button
              type="button"
              data-undo-cancel
              class="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-lg border-0 bg-primary px-3 text-xs font-semibold text-primary-foreground shadow-xs hover:opacity-90"
              @click="cancelUndoAction(task.id)"
            >
              <Icon icon="tabler:arrow-back-up" width="14" height="14" />
              <span>{{ locale === 'en' ? 'Undo' : '撤回' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.toast-enter-active {
  transition: opacity var(--dur-normal) var(--ease-out),
              transform var(--dur-normal) var(--ease-out);
}
.toast-leave-active {
  transition: opacity var(--dur-fast) var(--ease-out),
              transform var(--dur-fast) var(--ease-out);
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
