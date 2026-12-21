<script setup lang="ts">
/**
 * CFSMX 统一结构化高危操作二次确认弹窗（替代原生 confirm()）：
 * - Tier 1 L2：明示目标与后果，默认聚焦取消按钮
 * - Tier 1 L3：不可逆高危操作，强制输入 confirmPhrase（noun）解锁提交
 * - 确认后统一接入全局延迟撤回条 BottomStack（读取 state.options.adminActionDelaySecs）：
 *   delay > 0 进入倒计时可撤回；delay === 0 立即执行且动态文案严禁承诺可撤回
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, ref, watch } from 'vue'
import { t, locale } from '@/i18n'
import { useStore } from '@/store'
import { scheduleUndoAction } from '@/store/bottomStack'
import { useOverlayStack } from '@/composables/useOverlayStack'

const { state } = useStore()
const typed = ref('')
const dlgRef = ref<HTMLElement | null>(null)
const cancelBtn = ref<HTMLButtonElement | null>(null)
const nounInput = ref<HTMLInputElement | null>(null)

const req = computed(() => state.confirm)
const isL3 = computed(() => req.value?.level === 3)
const delaySecs = computed(() => Math.max(0, Math.min(60, state.options.adminActionDelaySecs ?? 10)))
const willDelay = computed(() => !!req.value && req.value.undoable !== false && delaySecs.value > 0)

const canConfirm = computed(() => {
  if (!req.value) return false
  if (req.value.level === 2) return true
  return typed.value.trim() === req.value.noun
})

const delayHint = computed(() => {
  const isEn = locale.value === 'en'
  if (req.value?.undoable === false || delaySecs.value <= 0) {
    return isEn
      ? 'Executes immediately upon confirmation (undo delay is 0s — cannot be undone).'
      : '确认后将立即执行（当前延迟撤回为 0 秒，执行后不可撤回）。'
  }
  return isEn
    ? `After confirmation, a ${delaySecs.value}s global undo bar will appear before execution.`
    : `确认后将进入 ${delaySecs.value} 秒全局延迟撤回窗口，倒计时结束前可随时撤回。`
})

function close() {
  state.confirm = null
}

function commit() {
  if (!req.value || !canConfirm.value) return
  const current = req.value
  const fn = current.onConfirm
  const target = current.target || (current.level === 3 ? current.noun : undefined)
  const useDelay = current.undoable !== false && delaySecs.value > 0
  close()

  if (useDelay) {
    scheduleUndoAction({
      title: current.title,
      target,
      delaySecs: delaySecs.value,
      run: fn
    })
  } else {
    void fn()
  }
}

watch(req, async (r) => {
  typed.value = ''
  if (r) {
    await nextTick()
    ;(r.level === 3 ? nounInput.value : cancelBtn.value)?.focus()
  }
}, { immediate: true })

useOverlayStack({
  active: () => !!req.value,
  getContainer: () => dlgRef.value,
  onEscape: close,
  trapFocus: true,
  lockBackground: true
})
</script>

<template>
  <Teleport to="body">
    <Transition name="scrim">
      <div
        v-if="req"
        class="fixed inset-0 z-[72] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[3px]"
        style="-webkit-backdrop-filter: blur(3px)"
        role="dialog"
        aria-modal="true"
        :aria-label="req.title"
        @click.self="close"
      >
        <div
          ref="dlgRef"
          class="modal-pop w-full max-w-[30rem] max-h-[90dvh] overflow-y-auto rounded-2xl border bg-card p-6 text-foreground shadow-2xl"
          :class="isL3 ? 'border-rose-500/60' : 'border-amber-500/50'"
        >
          <div class="flex items-start gap-3">
            <span
              class="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl"
              :class="isL3
                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'"
            >
              <Icon :icon="isL3 ? 'tabler:alert-octagon' : 'tabler:alert-triangle'" width="20" height="20" />
            </span>
            <div class="min-w-0 flex-1">
              <h2 class="m-0 text-base leading-6 font-semibold break-words" :class="isL3 ? 'text-rose-700 dark:text-rose-300' : 'text-foreground'">
                {{ req.title }}
              </h2>
              <p class="mt-1.5 mb-0 text-xs leading-5 text-muted-foreground break-words">
                {{ req.body }}
              </p>
            </div>
          </div>

          <div
            v-if="req.target"
            class="mt-4 rounded-xl border border-border bg-muted/70 px-3 py-2 font-mono text-xs break-all text-foreground"
          >
            {{ req.target }}
          </div>

          <template v-if="req.level === 3">
            <div class="mt-4 rounded-xl border border-rose-500/25 bg-rose-500/8 p-3.5">
              <p class="m-0 mb-2 text-xs font-medium text-rose-800 dark:text-rose-200">{{ t.ui.losses }}</p>
              <ul class="m-0 list-none space-y-1 p-0 text-xs text-foreground">
                <li v-for="l in req.losses" :key="l" class="flex items-start gap-2 break-all">
                  <span class="font-bold text-rose-600 dark:text-rose-400">·</span>
                  <span class="font-mono">{{ l }}</span>
                </li>
              </ul>
            </div>

            <label class="mt-4 block text-xs text-muted-foreground break-words" for="cf-confirm-phrase">
              {{ t.ui.typeToConfirmBefore }}{{ req.nounLabel }}
              <code class="mx-1 rounded bg-muted px-1.5 py-0.5 font-mono font-semibold text-foreground">{{ req.noun }}</code>
              {{ t.ui.typeToConfirmAfter }}
            </label>
            <input
              id="cf-confirm-phrase"
              ref="nounInput"
              v-model="typed"
              type="text"
              autocomplete="off"
              spellcheck="false"
              :placeholder="req.noun"
              class="input mono mt-1.5 w-full"
              :class="canConfirm ? 'border-emerald-600 dark:border-emerald-400' : ''"
            >
          </template>

          <div
            class="mt-4 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-5"
            :class="willDelay
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200'"
          >
            <Icon :icon="willDelay ? 'tabler:clock-shield' : 'tabler:bolt'" width="15" height="15" class="mt-0.5 shrink-0" />
            <span>{{ delayHint }}</span>
          </div>

          <footer class="mt-5 flex flex-wrap justify-end gap-2.5">
            <button
              ref="cancelBtn"
              type="button"
              class="btn"
              @click="close"
            >
              {{ t.common.cancel }}
            </button>
            <button
              type="button"
              class="btn"
              :class="isL3 ? 'btn--danger-solid' : 'btn--warning'"
              :disabled="!canConfirm"
              @click="commit"
            >
              {{ req.okLabel }}
            </button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
