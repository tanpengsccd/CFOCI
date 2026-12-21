import { computed, reactive } from 'vue'
import { state } from './state'

/**
 * 全局 Toast 容器距视口顶部的安全偏移：
 * 严格锚定在 AppTopBar（--topbar-h, 默认 56px）正下方 10px 处，
 * 绝不遮挡顶栏面包屑与搜索胶囊，也绝不遮挡右侧单层抽屉底部提交栏。
 */
export const TOAST_STACK_TOP_OFFSET = 'calc(var(--topbar-h, 56px) + 10px + env(safe-area-inset-top, 0px))'

export interface UndoTask {
  id: string
  title: string
  target?: string
  delaySecs: number
  remainingSecs: number
  createdAt: number
  executeAt: number
  run: () => void | Promise<void>
  onCancel?: () => void
}

export interface ScheduleUndoOptions {
  title: string
  target?: string
  /** 覆盖延迟秒数；默认读取全局 state.options.adminActionDelaySecs */
  delaySecs?: number
  run: () => void | Promise<void>
  onCancel?: () => void
}

const undoState = reactive({
  tasks: [] as UndoTask[],
  expanded: false
})

const timers = new Map<string, ReturnType<typeof setInterval>>()
let seq = 0

function clearTaskTimer(id: string): void {
  const timer = timers.get(id)
  if (timer !== undefined) {
    clearInterval(timer)
    timers.delete(id)
  }
}

function removeTask(id: string): UndoTask | undefined {
  clearTaskTimer(id)
  const idx = undoState.tasks.findIndex(t => t.id === id)
  if (idx < 0) return undefined
  const [removed] = undoState.tasks.splice(idx, 1)
  if (undoState.tasks.length <= 1) undoState.expanded = false
  return removed
}

/**
 * 调度高危延迟撤回任务：
 * - delay > 0：进入全局唯一 BottomStack 跨页浮动撤回条，倒计时结束才真正执行 run()
 * - delay === 0：立即执行 run()，绝不进入撤回条、绝不承诺可撤回
 */
export function scheduleUndoAction(opts: ScheduleUndoOptions): { immediate: boolean; taskId?: string } {
  const rawDelay = opts.delaySecs ?? state.options.adminActionDelaySecs ?? 10
  const delay = Math.max(0, Math.min(60, Math.round(rawDelay)))

  if (delay <= 0) {
    void opts.run()
    return { immediate: true }
  }

  const id = `undo_${Date.now()}_${++seq}`
  const now = Date.now()
  const task: UndoTask = {
    id,
    title: opts.title,
    target: opts.target,
    delaySecs: delay,
    remainingSecs: delay,
    createdAt: now,
    executeAt: now + delay * 1000,
    run: opts.run,
    onCancel: opts.onCancel
  }
  undoState.tasks.push(task)

  const interval = setInterval(() => {
    const current = undoState.tasks.find(t => t.id === id)
    if (!current) {
      clearTaskTimer(id)
      return
    }
    const leftMs = current.executeAt - Date.now()
    if (leftMs <= 0) {
      const done = removeTask(id)
      if (done) void done.run()
    } else {
      current.remainingSecs = Math.ceil(leftMs / 1000)
    }
  }, 250)

  if (typeof (interval as any).unref === 'function') {
    ;(interval as any).unref()
  }
  timers.set(id, interval)

  return { immediate: false, taskId: id }
}

/** 撤回待执行的高危任务，终止其真正触发。 */
export function cancelUndoAction(id: string): boolean {
  const removed = removeTask(id)
  if (!removed) return false
  removed.onCancel?.()
  return true
}

/** 提前立即执行待撤回任务。 */
export function executeUndoNow(id: string): boolean {
  const removed = removeTask(id)
  if (!removed) return false
  void removed.run()
  return true
}

/** 测试或登出清理所有待执行任务（不触发执行）。 */
export function clearAllUndoTasks(): void {
  for (const id of [...timers.keys()]) {
    clearTaskTimer(id)
  }
  undoState.tasks.splice(0, undoState.tasks.length)
  undoState.expanded = false
}

export function useBottomStack() {
  const tasks = computed(() => undoState.tasks)
  const hasUndoTasks = computed(() => undoState.tasks.length > 0)
  return {
    undoState,
    tasks,
    hasUndoTasks,
    scheduleUndoAction,
    cancelUndoAction,
    executeUndoNow,
    clearAllUndoTasks
  }
}
