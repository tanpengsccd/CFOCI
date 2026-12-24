import type { ConfirmRequest, DrawerRequest, ToastPayload } from '@/types'
import { ApiError, errorText, setDangerCodeProvider } from '@/api'
import { state } from './state'

let toastSeq = 0
let toastTimer = 0

export function toast(payload: ToastPayload, ms = 6000): void {
  window.clearTimeout(toastTimer)
  const seq = ++toastSeq
  state.toast = payload
  if (ms <= 0) return
  toastTimer = window.setTimeout(() => {
    if (seq === toastSeq) state.toast = null
  }, ms)
}

export function dismissToast(): void {
  window.clearTimeout(toastTimer)
  toastSeq++
  state.toast = null
}

export function toastError(title: string, err: unknown): void {
  const advice = err instanceof ApiError && err.advice ? err.advice : undefined
  toast({ tone: 'danger', title, body: advice ? `${errorText(err)}\n${advice}` : errorText(err) }, 9000)
}

export function ask(request: ConfirmRequest): void {
  state.confirm = request
}

export function requestDangerCode(message: string): Promise<string | null> {
  state.dangerPrompt?.resolve(null)
  return new Promise(resolve => {
    state.dangerPrompt = {
      message,
      resolve: code => {
        state.dangerPrompt = null
        resolve(code)
      }
    }
  })
}
setDangerCodeProvider(requestDangerCode)

export function openDrawer(request: DrawerRequest): void {
  state.drawer = request
}

// 比较打开时的请求对象，连同一实体关闭后重开的抽屉也不会被旧任务关掉。
export function closeDrawerIf(expected: DrawerRequest | null): boolean {
  if (!expected || state.drawer !== expected) return false
  closeDrawer()
  return true
}

export function closeDrawer(): void {
  state.drawer = null
}
