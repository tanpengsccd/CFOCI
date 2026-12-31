import { onBeforeUnmount, readonly, ref, watch, type Ref } from 'vue'

export type OverlayDialogSize = 'sm' | 'md' | 'lg' | 'xl'

export interface OverlayLayerOptions {
  /** 当前层是否处于打开状态 */
  active: Ref<boolean> | (() => boolean)
  /** 返回层容器节点（用于 Tab 焦点陷阱） */
  getContainer?: () => HTMLElement | null | undefined
  /** 弹窗尺寸（供 BottomStack 对 xl 宽弹窗精确避让） */
  dialogSize?: Ref<OverlayDialogSize | undefined> | (() => OverlayDialogSize | undefined)
  /** 按下 Esc 时调用——全局仅栈顶层会收到 */
  onEscape: () => void
  /** 是否将 Tab / Shift+Tab 限制在容器内循环（模态框与抽屉为 true，轻量下拉为 false） */
  trapFocus?: boolean
  /** 关闭后是否将焦点归还给打开前的触发元素 */
  restoreFocus?: boolean
  /** 是否在打开时锁定主壳层背景 inert 与滚动锁（关闭即刻释放，绝不拖延到离场动画结束） */
  lockBackground?: boolean
}

interface InternalLayer {
  id: number
  getContainer?: () => HTMLElement | null | undefined
  getDialogSize?: () => OverlayDialogSize | undefined
  onEscape: () => void
  trapFocus: boolean
  restoreFocus: boolean
  lockBackground: boolean
  previousFocus: HTMLElement | null
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

const TRIGGER_SELECTOR =
  'button:not([disabled]), a[href], [role="button"], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

const stack: InternalLayer[] = []
const activeLockCount = ref(0)
const activeXlModal = ref(false)
const activeLgModal = ref(false)
let nextLayerId = 1
let listenerAttached = false
let pointerTrackerAttached = false
let prevBodyOverflow = ''
let lastPointerTrigger: HTMLElement | null = null
let lastPointerAt = 0

function recordPointerTrigger(e: Event): void {
  const rawTarget = e.target as HTMLElement | null
  if (!rawTarget || typeof rawTarget.closest !== 'function') return
  const trigger = rawTarget.closest<HTMLElement>(TRIGGER_SELECTOR)
  if (trigger && !trigger.closest?.('[inert]')) {
    lastPointerTrigger = trigger
    lastPointerAt = Date.now()
  }
}

function ensurePointerTracker(): void {
  if (pointerTrackerAttached || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  window.addEventListener('pointerdown', recordPointerTrigger, true)
  window.addEventListener('click', recordPointerTrigger, true)
  pointerTrackerAttached = true
}

function resolveTriggerFocus(container?: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const isRecentPointer =
    lastPointerTrigger !== null &&
    lastPointerTrigger.isConnected &&
    !lastPointerTrigger.closest?.('[inert]') &&
    Date.now() - lastPointerAt < 1200 &&
    (!container || !container.contains?.(lastPointerTrigger))

  const activeIsGeneric =
    !active ||
    active === document.body ||
    active === document.documentElement ||
    (active.getAttribute?.('role') === 'dialog' && active.tabIndex === -1)

  // WebKit 点击 <button> 时不会更新 document.activeElement（停留在 BODY 或父级 dialog 根节点），
  // 优先回退到最近一次 pointerdown/click 捕获到的真实触发控件。
  if (activeIsGeneric && isRecentPointer) {
    return lastPointerTrigger
  }
  if (active && active !== document.body && active !== document.documentElement && (!container || !container.contains?.(active))) {
    return active
  }
  return isRecentPointer ? lastPointerTrigger : null
}

/** 当前锁定背景的模态/抽屉层数。 */
export const overlayLockCount = readonly(activeLockCount)

/** 当前是否存在 xl（980px）宽弹窗打开。 */
export const hasXlModalOpen = readonly(activeXlModal)

/** 当前是否存在 lg（840px）宽弹窗打开。 */
export const hasLgModalOpen = readonly(activeLgModal)


function isFocusableVisible(el: HTMLElement): boolean {
  return !el.closest?.('[inert]') && (el.offsetParent !== null || el.getClientRects().length > 0)
}

function syncBackgroundLock(): void {
  const lockCount = stack.filter(item => item.lockBackground).length
  activeLockCount.value = lockCount
  activeXlModal.value = stack.some(item => item.lockBackground && item.getDialogSize?.() === 'xl')
  activeLgModal.value = stack.some(item => item.lockBackground && item.getDialogSize?.() === 'lg')
  let covered = false
  for (const layer of [...stack].reverse()) {
    if (!layer.lockBackground) continue
    const panel = layer.getContainer?.()
    if (panel) panel.inert = covered
    covered = true
  }
  if (typeof document === 'undefined') return
  const shell = typeof document.querySelector === 'function'
    ? document.querySelector<HTMLElement>('[data-app-shell]')
    : null

  if (lockCount > 0) {
    if (shell && !shell.hasAttribute('inert')) {
      shell.setAttribute('inert', '')
    }
    if (document.body?.style && document.body.style.overflow !== 'hidden') {
      prevBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
  } else {
    // 退场即刻释放背景 inert 与滚动锁，防止关闭过渡期间锁死主输入
    if (shell && shell.hasAttribute('inert')) {
      shell.removeAttribute('inert')
    }
    if (document.body?.style) {
      document.body.style.overflow = prevBodyOverflow
    }
  }
}

function handleGlobalKeydown(e: KeyboardEvent): void {
  if (stack.length === 0) return
  // IME 输入法组合态（中文/日文选词）按 Esc 只应取消输入法候选，绝不能关闭当前浮层
  if (e.isComposing || e.keyCode === 229) return

  if (e.key === 'Escape' && !e.defaultPrevented) {
    const top = stack[stack.length - 1]
    if (!top) return
    e.preventDefault()
    e.stopImmediatePropagation()
    e.stopPropagation()
    top.onEscape()
    return
  }

  if (e.key === 'Tab') {
    for (let i = stack.length - 1; i >= 0; i--) {
      const layer = stack[i]
      if (!layer || !layer.trapFocus) continue
      const container = layer.getContainer?.()
      if (!container) return

      const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        .filter(isFocusableVisible)
      e.preventDefault()
      if (nodes.length === 0) return

      const active = document.activeElement as HTMLElement | null
      const idx = active ? nodes.indexOf(active) : -1
      const step = e.shiftKey ? -1 : 1
      let cursor = idx === -1
        ? (e.shiftKey ? nodes.length - 1 : 0)
        : (idx + step + nodes.length) % nodes.length

      // 始终接管 Tab/Shift+Tab 按可见可聚焦节点列表循环聚焦，
      // 彻底防止 WebKit 默认跳过 <a href> 导致 Shift+Tab 穿透逃逸至 BODY。
      for (let tries = 0; tries < nodes.length; tries++) {
        const target = nodes[cursor]
        if (target) {
          target.focus()
          if (document.activeElement === target) return
        }
        cursor = (cursor + step + nodes.length) % nodes.length
      }
      return
    }
  }
}

function syncListener(): void {
  if (stack.length > 0 && !listenerAttached) {
    window.addEventListener('keydown', handleGlobalKeydown, true)
    listenerAttached = true
  } else if (stack.length === 0 && listenerAttached) {
    window.removeEventListener('keydown', handleGlobalKeydown, true)
    listenerAttached = false
  }
}

function pushLayer(layer: InternalLayer): void {
  const existingIdx = stack.findIndex(item => item.id === layer.id)
  if (existingIdx >= 0) stack.splice(existingIdx, 1)
  layer.previousFocus = resolveTriggerFocus(layer.getContainer?.())
  stack.push(layer)
  syncListener()
  syncBackgroundLock()
}

function removeLayer(id: number): void {
  const idx = stack.findIndex(item => item.id === id)
  if (idx < 0) return
  const [removed] = stack.splice(idx, 1)
  const panel = removed?.getContainer?.()
  if (panel && removed?.lockBackground) panel.inert = true
  syncListener()
  syncBackgroundLock()
  if (removed && removed.restoreFocus && removed.previousFocus?.isConnected) {
    const target = removed.previousFocus
    const restore = () => {
      if (!target.isConnected || target.closest?.('[inert]')) return
      const cur = document.activeElement
      if (!cur || cur === document.body || cur === document.documentElement || panel?.contains?.(cur)) {
        target.focus()
      }
    }
    restore()
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(restore)
    }
  }
}

/**
 * 统一的浮层 LIFO 栈：保证多层叠加时 Esc 只关闭最顶层，Tab 焦点锁在顶层内，
 * 且退场时立即释放背景 inert 与滚动锁。
 */
export function useOverlayStack(options: OverlayLayerOptions): void {
  ensurePointerTracker()
  const id = nextLayerId++
  const sizeSource = options.dialogSize
  const readDialogSize = typeof sizeSource === 'function'
    ? sizeSource
    : sizeSource
      ? () => sizeSource.value
      : undefined
  const layer: InternalLayer = {
    id,
    getContainer: options.getContainer,
    getDialogSize: readDialogSize,
    onEscape: options.onEscape,
    trapFocus: options.trapFocus ?? true,
    restoreFocus: options.restoreFocus ?? true,
    lockBackground: options.lockBackground ?? false,
    previousFocus: null
  }

  const activeSource = options.active
  const readActive = typeof activeSource === 'function'
    ? activeSource
    : () => activeSource.value

  watch(
    readActive,
    (isOpen) => {
      if (isOpen) pushLayer(layer)
      else removeLayer(id)
    },
    { immediate: true }
  )

  if (readDialogSize) {
    watch(readDialogSize, () => {
      if (stack.some(item => item.id === id)) syncBackgroundLock()
    })
  }

  onBeforeUnmount(() => removeLayer(id))
}
