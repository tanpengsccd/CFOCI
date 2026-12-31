<script setup lang="ts">
/**
 * 全局唯一底部浮层协调栈（BottomStack）：
 * 1. 最高优先级：跨路由浮动延迟撤回条（Undo Bar），撤回按钮采用高对比安全色（严禁实心红），弱化「立即执行」防误触；
 * 2. 协调 Toast 展示位置，保证 Toast 绝不遮挡撤回按钮，并叠加 env(safe-area-inset-bottom) 适配窄屏。
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { useBottomStack } from '@/store/bottomStack'
import { hasLgModalOpen, hasXlModalOpen, overlayLockCount } from '@/composables/useOverlayStack'
import { copy } from '@/lib/format'

const { state, dismissToast } = useStore()
const { undoState, tasks, cancelUndoAction, executeUndoNow } = useBottomStack()

const undoBarEl = ref<HTMLElement | null>(null)
const undoBarHeight = ref(0)
let undoResizeObserver: ResizeObserver | null = null

function syncUndoBarHeight() {
  undoBarHeight.value = tasks.value.length > 0 && undoBarEl.value
    ? Math.ceil(undoBarEl.value.getBoundingClientRect().height)
    : 0
}

watch(undoBarEl, (el) => {
  undoResizeObserver?.disconnect()
  undoResizeObserver = null
  if (el && typeof ResizeObserver !== 'undefined') {
    undoResizeObserver = new ResizeObserver(syncUndoBarHeight)
    undoResizeObserver.observe(el)
  }
  syncUndoBarHeight()
})

watch([() => tasks.value.length, () => undoState.expanded], () => {
  void nextTick(syncUndoBarHeight)
})

onBeforeUnmount(() => {
  undoResizeObserver?.disconnect()
  undoResizeObserver = null
})

const toastStackStyle = computed(() => ({
  '--toast-bottom-offset': undoBarHeight.value > 0 ? `${undoBarHeight.value + 10}px` : '0px'
}))

const copied = ref(false)
watch(() => state.toast, () => { copied.value = false })

const toastToneClass = computed(() => {
  switch (state.toast?.tone) {
    case 'success': return 'border-primary/45'
    case 'warning': return 'border-warning/50'
    case 'danger': return 'border-destructive/55'
    case 'info': return 'border-sky-500/45'
    default: return 'border-primary/50'
  }
})

const toastDotClass = computed(() => {
  switch (state.toast?.tone) {
    case 'success': return 'bg-success'
    case 'warning': return 'bg-warning'
    case 'danger': return 'bg-destructive'
    case 'info': return 'bg-sky-500'
    default: return 'bg-primary'
  }
})

async function onCopyCmd() {
  if (!state.toast?.command) return
  copied.value = await copy(state.toast.command)
}

const primaryTask = computed(() => tasks.value[0] ?? null)
const extraCount = computed(() => Math.max(0, tasks.value.length - 1))
const isCompactToast = computed(() =>
  tasks.value.length === 0 &&
  Boolean(state.toast) &&
  !state.toast?.command &&
  !state.toast?.link
)
const isCompactXlToast = computed(() => hasXlModalOpen.value && isCompactToast.value)
const isCompactLgToast = computed(() => hasLgModalOpen.value && !hasXlModalOpen.value && isCompactToast.value)
</script>

<template>
  <Teleport to="body">
    <div
      data-toast-stack
      data-toast-anchor="bottom-right"
      :data-toast-xl-compact="isCompactXlToast ? 'true' : undefined"
      class="toast-stack isolate lg:left-auto lg:right-4"
      :class="{
        'has-modal': overlayLockCount > 0,
        'has-xl-modal': hasXlModalOpen,
        'has-lg-modal': hasLgModalOpen && !hasXlModalOpen,
        'is-compact-xl-toast': isCompactXlToast,
        'is-compact-lg-toast': isCompactLgToast,
        'has-undo': tasks.length > 0
      }"
      :style="toastStackStyle"
    >
      <Transition name="toast">
        <div
          v-if="state.toast"
          role="status"
          aria-live="polite"
          :style="overlayLockCount ? { maxHeight: 'min(34dvh, 220px)' } : undefined"
          class="toast-card pointer-events-auto max-h-[30dvh] w-full overflow-y-auto rounded-2xl border bg-popover p-4 text-popover-foreground shadow-2xl"
          :class="toastToneClass"
        >
          <div class="toast-main">
            <span class="toast-dot size-2 shrink-0 rounded-full" :class="toastDotClass" />
            <strong class="toast-title min-w-0 text-xs leading-5 font-semibold break-words">{{ state.toast.title }}</strong>
            <button
              type="button"
              class="toast-close inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
              :aria-label="t.common.close"
              @click="dismissToast()"
            >
              <Icon icon="tabler:x" width="14" height="14" />
            </button>
            <p v-if="state.toast.body" class="toast-body mt-1.5 mb-0 text-xs leading-5 whitespace-pre-line text-muted-foreground break-words">
              {{ state.toast.body }}
            </p>
          </div>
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
            <Icon icon="tabler:arrow-right" width="13" height="13" aria-hidden="true" />
          </RouterLink>
        </div>
      </Transition>
    </div>

    <div
      data-bottom-stack
      class="pointer-events-none fixed inset-x-3 bottom-[max(14px,env(safe-area-inset-bottom))] z-[65] isolate flex flex-col gap-2.5 sm:inset-x-auto sm:right-5 sm:w-[340px] sm:max-w-[340px] sm:items-end lg:right-4 lg:bottom-[72px]"
    >
      <!-- 全局唯一跨页浮动延迟撤回条（最高优先级锚定最底端） -->
      <div
        v-if="tasks.length > 0"
        ref="undoBarEl"
        data-undo-bar
        role="region"
        :aria-label="locale === 'en' ? 'Pending destructive actions' : '待执行高危操作撤回条'"
        class="pointer-events-auto w-full space-y-2 rounded-2xl border border-warning/45 bg-popover p-3.5 text-popover-foreground shadow-2xl"
      >
        <div v-if="extraCount > 0 && !undoState.expanded" class="flex items-center justify-between gap-2 border-b border-border pb-2 text-xs">
          <span class="font-medium text-warning tabular-nums">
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
              <div v-if="task.target" class="mt-0.5 break-all font-mono text-xs text-muted-foreground">{{ task.target }}</div>
            </div>
            <span class="inline-flex shrink-0 items-center gap-1 rounded-md bg-warning/15 px-2 py-0.5 font-mono text-xs font-semibold text-warning tabular-nums">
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
/* Toast 常规状态锚定底部安全区（移动端全宽居中在 UndoBar 上方错开；
   桌面端 >=1024px 锚定右下角 right:16px; bottom:72px，绝不骑跨 224px 侧栏分界线，也绝不遮挡底部分页停靠条）；
   居中 Modal 打开时（.has-modal）统一保持视口右下角底部锚定（top: auto; bottom: 20px; right: 20px），
   绝不固定在 top: 64px 撞击 xl/lg 弹窗右上角关闭按钮 × 与头部操作；
   在 1024–1419px（含 1280×800）收敛宽至 <=200px 落于 840px lg 弹窗右侧外缘（1064px > 1060px），
   在 >=1420px（含 1440×900）保持 272px 落于 lg 弹窗右侧外缘（1148px > 1140px），彻底零遮挡弹窗关闭钮与底栏主按钮；
   横屏矮视口（<=500px）Modal 开态则紧凑锚定底栏中空区，避让正文、左右底栏钮与顶栏钮。 */
.toast-stack {
  position: fixed;
  z-index: 85;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  left: max(12px, env(safe-area-inset-left, 0px));
  right: max(12px, env(safe-area-inset-right, 0px));
  bottom: calc(max(14px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
}

@media (min-width: 640px) {
  .toast-stack {
    left: auto;
    right: max(16px, env(safe-area-inset-right, 0px));
    width: min(340px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    align-items: flex-end;
    bottom: calc(max(14px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
  }
  .toast-stack.has-modal {
    top: auto;
    bottom: calc(max(20px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
    left: auto;
    right: max(20px, env(safe-area-inset-right, 0px));
    width: min(272px, calc(100vw - 40px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    max-width: 272px;
    align-items: flex-end;
  }
  .toast-stack.has-modal .toast-card {
    padding: 12px 14px;
  }
}

@media (min-width: 1024px) {
  .toast-stack {
    left: auto;
    right: max(16px, env(safe-area-inset-right, 0px));
    align-items: flex-end;
    bottom: calc(max(72px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
  }
  .toast-stack.has-modal {
    top: auto;
    bottom: calc(max(20px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
    right: max(16px, env(safe-area-inset-right, 0px));
    width: min(200px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    max-width: 200px;
  }
}

/* 1024–1419px（含 1280×800）打开 980px xl 弹窗时，右侧留白仅 <=150px；
   紧凑无命令 Toast 转为单行胶囊锚定于 xl 弹窗下方 48px 居中安全带，与弹窗 0px 重叠。 */
@media (min-width: 1024px) and (max-width: 1419px) and (min-height: 501px) {
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast {
    top: auto;
    bottom: calc(max(6px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
    left: 50%;
    right: auto;
    transform: translateX(-50%);
    width: auto;
    max-width: min(680px, calc(100vw - 40px));
    align-items: center;
  }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-card {
    width: auto;
    max-width: 100%;
    padding: 4px 8px 4px 12px;
    border-radius: 9999px;
    overflow: hidden;
  }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-main {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-dot { order: 0; }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-title {
    order: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 280px;
  }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-body {
    order: 2;
    margin-top: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 300px;
  }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-body::before {
    content: '·';
    margin-right: 6px;
    opacity: 0.65;
  }
  .toast-stack.has-modal.has-xl-modal.is-compact-xl-toast .toast-close {
    order: 3;
    width: 24px;
    height: 24px;
  }
}

/* 1024–1271px（如 1024×768 / 1150×800）打开 840px lg 弹窗时右侧留白 <216px，同样退入底部居中紧凑胶囊零压边 */
@media (min-width: 1024px) and (max-width: 1271px) and (min-height: 501px) {
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast {
    top: auto;
    bottom: calc(max(6px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
    left: 50%;
    right: auto;
    transform: translateX(-50%);
    width: auto;
    max-width: min(680px, calc(100vw - 40px));
    align-items: center;
  }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-card {
    width: auto;
    max-width: 100%;
    padding: 4px 8px 4px 12px;
    border-radius: 9999px;
    overflow: hidden;
  }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-main {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-dot { order: 0; }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-title {
    order: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 280px;
  }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-body {
    order: 2;
    margin-top: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 300px;
  }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-body::before {
    content: '·';
    margin-right: 6px;
    opacity: 0.65;
  }
  .toast-stack.has-modal.has-lg-modal.is-compact-lg-toast .toast-close {
    order: 3;
    width: 24px;
    height: 24px;
  }
}

@media (min-width: 1420px) {
  .toast-stack.has-modal {
    top: auto;
    bottom: calc(max(20px, env(safe-area-inset-bottom, 0px)) + var(--toast-bottom-offset, 0px));
    right: max(20px, env(safe-area-inset-right, 0px));
    width: min(272px, calc(100vw - 40px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    max-width: 272px;
  }
  /* >=1420px（含 1440×900）下 980px xl 弹窗右缘 1210px，Toast 宽 204px 落于 [1220, 1424]，10px 净空零重叠 */
  .toast-stack.has-modal.has-xl-modal {
    right: max(16px, env(safe-area-inset-right, 0px));
    width: min(204px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    max-width: 204px;
  }
}

@media (max-height: 500px) {
  .toast-stack {
    top: auto;
    left: max(12px, env(safe-area-inset-left, 0px));
    right: auto;
    width: min(320px, calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    align-items: flex-start;
    bottom: max(10px, env(safe-area-inset-bottom, 0px));
  }
  .toast-stack.has-undo {
    max-width: min(320px, calc(50vw - 20px));
  }
  .toast-stack.has-modal {
    top: auto;
    bottom: max(6px, env(safe-area-inset-bottom, 0px));
    left: 50%;
    right: auto;
    transform: translateX(-50%);
    width: min(280px, calc(100vw - 380px));
    min-width: 180px;
    max-width: calc(100vw - 24px);
    align-items: center;
  }
  .toast-stack.has-modal.has-undo {
    top: 6px;
    bottom: auto;
  }
  .toast-stack.has-modal .toast-card {
    padding: 6px 10px;
    border-radius: 10px;
  }
}

.toast-main {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas:
    'dot title close'
    'body body body';
  column-gap: 10px;
  align-items: center;
}
.toast-dot { grid-area: dot; }
.toast-title { grid-area: title; }
.toast-body { grid-area: body; }
.toast-close {
  grid-area: close;
  position: relative;
}
@media (max-width: 767px), (pointer: coarse) {
  /* 保持关闭图标视觉紧凑，同时用 44×44px 透明伪元素扩展触控热区 */
  .toast-close::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: 44px;
    height: 44px;
    transform: translate(-50%, -50%);
  }
}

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
  transform: translateY(8px);
}
@media (prefers-reduced-motion: reduce) {
  .toast-enter-from,
  .toast-leave-to {
    transform: none;
  }
}
</style>
