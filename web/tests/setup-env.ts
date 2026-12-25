/**
 * Minimal deterministic DOM / Web API shim for running Vue composable & component unit tests in Node.
 */

type ListenerEntry = {
  fn: (ev: any) => void
  capture: boolean
}

class FakeClassList {
  private set = new Set<string>()
  add(...tokens: string[]) { tokens.forEach(t => t && this.set.add(t)) }
  remove(...tokens: string[]) { tokens.forEach(t => this.set.delete(t)) }
  contains(token: string) { return this.set.has(token) }
  reset(className: string) {
    this.set.clear()
    for (const token of className.split(/\s+/)) {
      if (token) this.set.add(token)
    }
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(token)) { this.set.delete(token); return false }
      this.set.add(token); return true
    }
    if (force) this.set.add(token)
    else this.set.delete(token)
    return force
  }
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ''
  let cur = ''
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      cur += ch
      if (ch === quote && input[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '[' || ch === '(') depth++
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && ch === sep) {
      parts.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function matchesCompoundSelector(el: FakeElement, raw: string): boolean {
  const s = raw.trim()
  if (!s) return false
  if (s === '*') return el.nodeType === 1
  if (el.nodeType !== 1) return false

  let idx = 0
  let matchedAny = false

  // 可选标签名
  const tagMatch = s.slice(idx).match(/^([a-zA-Z][a-zA-Z0-9_-]*)/)
  if (tagMatch) {
    matchedAny = true
    if (el.tagName !== tagMatch[1]!.toUpperCase()) return false
    idx += tagMatch[0].length
  }

  while (idx < s.length) {
    const rest = s.slice(idx)
    if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/)
      if (!m) return false
      matchedAny = true
      const cls = m[1]!
      if (!el.classList.contains(cls) && !el.className.split(/\s+/).includes(cls)) return false
      idx += m[0].length
      continue
    }
    if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/)
      if (!m) return false
      matchedAny = true
      if (el.getAttribute('id') !== m[1]) return false
      idx += m[0].length
      continue
    }
    if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/)
      if (!m) return false
      matchedAny = true
      const attr = m[1]!
      const expected = m[2] ?? m[3] ?? m[4]
      if (expected === undefined) {
        if (!el.hasAttribute(attr)) return false
      } else if (el.getAttribute(attr) !== expected) {
        return false
      }
      idx += m[0].length
      continue
    }
    return false
  }

  return matchedAny
}

interface SelectorSegment {
  compound: string
  combinator: ' ' | '>' | null
}

function parseComplexSelector(selector: string): SelectorSegment[] | null {
  const segments: SelectorSegment[] = []
  let depth = 0
  let quote = ''
  let cur = ''
  let pendingComb: ' ' | '>' | null = null

  const flush = (nextComb: ' ' | '>' | null) => {
    const trimmed = cur.trim()
    if (trimmed) {
      segments.push({ compound: trimmed, combinator: pendingComb })
      cur = ''
      pendingComb = nextComb
    } else if (nextComb === '>') {
      pendingComb = '>'
    }
  }

  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!
    if (quote) {
      cur += ch
      if (ch === quote && selector[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '[') depth++
    else if (ch === ']') depth = Math.max(0, depth - 1)

    if (depth === 0 && ch === '>') {
      flush('>')
      continue
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur.trim()) flush(' ')
      continue
    }
    cur += ch
  }
  flush(null)
  return segments.length > 0 ? segments : null
}

function matchesSingleSelector(el: FakeElement, selector: string): boolean {
  const segments = parseComplexSelector(selector)
  if (!segments) return false

  // 自右向左沿 parentElement 匹配复合选择器与后代/子代组合器
  let cur: FakeElement | null = el
  const last = segments[segments.length - 1]!
  if (!matchesCompoundSelector(cur, last.compound)) return false

  for (let i = segments.length - 2; i >= 0; i--) {
    const comb = segments[i + 1]!.combinator
    const target = segments[i]!
    if (comb === '>') {
      cur = cur?.parentElement ?? null
      if (!cur || !matchesCompoundSelector(cur, target.compound)) return false
    } else {
      let ancestor = cur?.parentElement ?? null
      let found: FakeElement | null = null
      while (ancestor) {
        if (matchesCompoundSelector(ancestor, target.compound)) {
          found = ancestor
          break
        }
        ancestor = ancestor.parentElement
      }
      if (!found) return false
      cur = found
    }
  }
  return true
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  const branches = splitTopLevel(selector, ',')
  return branches.some(branch => matchesSingleSelector(el, branch))
}

class FakeElement {
  tagName: string
  disabled = false
  inert = false
  tabIndex = 0
  isConnected = true
  children: FakeElement[] = []
  parentElement: FakeElement | null = null
  attrs = new Map<string, string>()
  style: Record<string, any> = {
    setProperty(k: string, v: string) { this[k] = v },
    removeProperty(k: string) { delete this[k] }
  }
  classList = new FakeClassList()
  dataset: Record<string, string> = {}
  private _text = ''
  private listeners = new Map<string, ((ev: any) => void)[]>()

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }

  get nodeType(): number {
    if (this.tagName === '#TEXT') return 3
    if (this.tagName === '#COMMENT') return 8
    return 1
  }

  get parentNode(): FakeElement | null {
    return this.parentElement
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get nextSibling(): FakeElement | null {
    if (!this.parentElement) return null
    const idx = this.parentElement.children.indexOf(this)
    return idx >= 0 ? (this.parentElement.children[idx + 1] ?? null) : null
  }

  get textContent(): string {
    if (this.tagName === '#TEXT') return this._text
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text
  }

  set textContent(v: string) {
    this._text = String(v ?? '')
    if (this.tagName !== '#TEXT') this.children = []
  }

  get nodeValue(): string {
    return this._text
  }

  set nodeValue(v: string) {
    this._text = String(v ?? '')
  }

  get className(): string {
    return this.attrs.get('class') ?? ''
  }

  set className(v: string) {
    const next = String(v ?? '')
    this.attrs.set('class', next)
    this.classList.reset(next)
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) child.parentElement.removeChild(child)
    child.parentElement = this
    child.isConnected = this.isConnected
    this.children.push(child)
    return child
  }

  insertBefore(child: FakeElement, anchor: FakeElement | null): FakeElement {
    if (!child) return child
    if (child.parentElement) child.parentElement.removeChild(child)
    child.parentElement = this
    child.isConnected = this.isConnected
    if (!anchor) {
      this.children.push(child)
      return child
    }
    const idx = this.children.indexOf(anchor)
    if (idx >= 0) this.children.splice(idx, 0, child)
    else this.children.push(child)
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child)
    if (idx >= 0) this.children.splice(idx, 1)
    child.parentElement = null
    child.isConnected = false
    return child
  }

  remove(): void {
    if (this.parentElement) this.parentElement.removeChild(this)
  }

  set innerHTML(val: string) {
    this.children = []
    if (val) {
      const span = new FakeElement('SPAN')
      span.textContent = String(val)
      this.appendChild(span)
    }
  }

  get innerHTML(): string {
    return ''
  }

  setAttribute(k: string, v: string): void {
    const str = String(v)
    this.attrs.set(k, str)
    if (k === 'class') this.classList.reset(str)
    if (k === 'disabled') this.disabled = v !== 'false'
    if (k === 'inert') this.inert = v !== 'false'
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k)
    if (k === 'class') this.classList.reset('')
    if (k === 'disabled') this.disabled = false
    if (k === 'inert') this.inert = false
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null
  }

  hasAttribute(k: string): boolean {
    return this.attrs.has(k)
  }

  addEventListener(type: string, fn: (ev: any) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (ev: any) => void): void {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter(f => f !== fn))
  }

  dispatchEvent(ev: { type: string }): boolean {
    const list = this.listeners.get(ev.type) ?? []
    for (const fn of [...list]) fn(ev)
    return true
  }

  contains(target: unknown): boolean {
    if (target === this) return true
    return this.children.some(c => c.contains(target))
  }

  closest<T = FakeElement>(selector: string): T | null {
    let cur: FakeElement | null = this
    while (cur) {
      if (matchesSelector(cur, selector)) return cur as unknown as T
      cur = cur.parentElement
    }
    return null
  }

  focus(): void {
    ;(globalThis as any).document.activeElement = this
  }

  getRootNode() {
    return (globalThis as any).document
  }

  getClientRects(): { width: number; height: number }[] {
    if (this.style.display === 'none') return []
    return [{ width: 100, height: 32 }]
  }

  getBoundingClientRect() {
    return { top: 40, bottom: 72, left: 40, right: 140, width: 100, height: 32 }
  }

  querySelector<T = FakeElement>(selector: string): T | null {
    const all = this.querySelectorAll<T>(selector)
    return all[0] ?? null
  }

  querySelectorAll<T = FakeElement>(selector?: string): T[] {
    const out: FakeElement[] = []
    const isFocusableFallback = Boolean(selector && selector.includes(':not('))
    const walk = (node: FakeElement) => {
      for (const ch of node.children) {
        if (selector && !isFocusableFallback) {
          if (matchesSelector(ch, selector)) out.push(ch)
        } else if (
          ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(ch.tagName) &&
          !ch.disabled &&
          ch.getAttribute('tabindex') !== '-1'
        ) {
          out.push(ch)
        }
        walk(ch)
      }
    }
    walk(this)
    return out as unknown as T[]
  }
}

class FakeKeyboardEvent {
  type: string
  key: string
  keyCode: number
  isComposing: boolean
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  defaultPrevented = false
  propagationStopped = false
  immediateStopped = false

  constructor(
    type: string,
    init: { key: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }
  ) {
    this.type = type
    this.key = init.key
    this.keyCode = init.keyCode ?? 0
    this.isComposing = !!init.isComposing
    this.shiftKey = !!init.shiftKey
    this.ctrlKey = !!init.ctrlKey
    this.metaKey = !!init.metaKey
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }

  stopPropagation(): void {
    this.propagationStopped = true
  }

  stopImmediatePropagation(): void {
    this.immediateStopped = true
    this.propagationStopped = true
  }
}

const storageMap = new Map<string, string>()
const localStorageShim = {
  get length() { return storageMap.size },
  key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
  removeItem: (k: string) => { storageMap.delete(k) },
  clear: () => { storageMap.clear() }
}

const sessionStorageMap = new Map<string, string>()
const sessionStorageShim = {
  get length() { return sessionStorageMap.size },
  key: (i: number) => Array.from(sessionStorageMap.keys())[i] ?? null,
  getItem: (k: string) => sessionStorageMap.get(k) ?? null,
  setItem: (k: string, v: string) => { sessionStorageMap.set(k, String(v)) },
  removeItem: (k: string) => { sessionStorageMap.delete(k) },
  clear: () => { sessionStorageMap.clear() }
}

const windowListeners = new Map<string, ListenerEntry[]>()

const windowShim = {
  innerWidth: 1440,
  innerHeight: 900,
  localStorage: localStorageShim,
  sessionStorage: sessionStorageShim,
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {}
  }),
  setInterval: (fn: (...args: any[]) => void, ms?: number) => setInterval(fn, ms).unref(),
  clearInterval: (id: any) => clearInterval(id),
  setTimeout: (fn: (...args: any[]) => void, ms?: number) => setTimeout(fn, ms).unref(),
  clearTimeout: (id: any) => clearTimeout(id),
  addEventListener(type: string, fn: (ev: any) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture
    const list = windowListeners.get(type) ?? []
    list.push({ fn, capture })
    windowListeners.set(type, list)
  },
  removeEventListener(type: string, fn: (ev: any) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture
    const list = windowListeners.get(type) ?? []
    windowListeners.set(
      type,
      list.filter(item => !(item.fn === fn && item.capture === capture))
    )
  },
  dispatchEvent(ev: { type: string; immediateStopped?: boolean }) {
    const list = [...(windowListeners.get(ev.type) ?? [])]
    const captures = list.filter(l => l.capture)
    const bubbles = list.filter(l => !l.capture)
    for (const entry of [...captures, ...bubbles]) {
      entry.fn(ev)
      if (ev.immediateStopped) break
    }
    return true
  },
  getComputedStyle(el: FakeElement) {
    return {
      display: el.style.display || 'block',
      visibility: el.style.visibility || 'visible'
    }
  }
}

const head = new FakeElement('HEAD')
const body = new FakeElement('BODY')
const documentElement = new FakeElement('HTML')
documentElement.appendChild(head)
documentElement.appendChild(body)

const documentListeners = new Map<string, ListenerEntry[]>()

const documentShim = {
  documentElement,
  head,
  body,
  activeElement: body as FakeElement | null,
  visibilityState: 'visible',
  get hidden() {
    return this.visibilityState === 'hidden'
  },
  title: '',
  addEventListener(type: string, fn: (ev: any) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture
    const list = documentListeners.get(type) ?? []
    list.push({ fn, capture })
    documentListeners.set(type, list)
  },
  removeEventListener(type: string, fn: (ev: any) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture
    const list = documentListeners.get(type) ?? []
    documentListeners.set(
      type,
      list.filter(item => !(item.fn === fn && item.capture === capture))
    )
  },
  dispatchEvent(ev: { type: string; immediateStopped?: boolean }) {
    const list = [...(documentListeners.get(ev.type) ?? [])]
    const captures = list.filter(l => l.capture)
    const bubbles = list.filter(l => !l.capture)
    for (const entry of [...captures, ...bubbles]) {
      entry.fn(ev)
      if (ev.immediateStopped) break
    }
    return true
  },
  getElementById: <T = FakeElement>(id: string): T | null => documentElement.querySelector<T>(`#${id}`),
  querySelector: <T = FakeElement>(selector: string): T | null => documentElement.querySelector<T>(selector),
  querySelectorAll: <T = FakeElement>(selector?: string): T[] => documentElement.querySelectorAll<T>(selector),
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  createTextNode: (text = '') => {
    const el = new FakeElement('#TEXT')
    el.textContent = text
    return el
  },
  createComment: (text = '') => {
    const el = new FakeElement('#COMMENT')
    el.textContent = text
    return el
  }
}

class FakeSVGElement extends FakeElement {}
class FakeMathMLElement extends FakeElement {}
class FakeDocument {}
class FakeShadowRoot {}

Object.assign(globalThis, {
  window: windowShim,
  document: documentShim,
  Document: FakeDocument,
  ShadowRoot: FakeShadowRoot,
  localStorage: localStorageShim,
  sessionStorage: sessionStorageShim,
  Node: FakeElement,
  Element: FakeElement,
  HTMLElement: FakeElement,
  SVGElement: FakeSVGElement,
  MathMLElement: FakeMathMLElement,
  KeyboardEvent: FakeKeyboardEvent,
  requestAnimationFrame: (cb: () => void) => {
    cb()
    return 1
  }
})

if (!globalThis.navigator) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'zh-CN', languages: ['zh-CN', 'en-US'] },
    configurable: true
  })
}

export { FakeElement, FakeKeyboardEvent }
