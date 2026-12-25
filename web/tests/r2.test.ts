import './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { routeLocationKey, routerKey } from 'vue-router'
import { FakeElement } from './setup-env'
import {
  EVENT_BACKOFF_STEPS_MS,
  computeBackoffDelayMs,
  connectEvents,
  type EventOpenMeta,
  type ServerEvent
} from '@/api/events'
import {
  RECONNECT_SYNC_THROTTLE_MS,
  handleLiveOpen,
  markLiveSyncedAt,
  resetLiveSyncThrottleForTesting
} from '@/store/events'
import {
  accounts as accountsApi,
  automation as automationApi,
  capacity as capacityApi,
  cloudflare as cloudflareApi,
  hunt as huntApi,
  instances as instancesApi,
  jobs as jobsApi,
  network as networkApi,
  workspace as workspaceApi
} from '@/api'
import { state } from '@/store/state'
import { locale } from '@/i18n'
import { clearAllPageCaches } from '@/composables/usePageCache'
import { useDebouncedRef } from '@/composables/useDebouncedRef'
import { routeLoading } from '@/router/loading'
import App from '@/App.vue'
import AppTopBar from '@/components/AppTopBar.vue'
import FirewallRulesModal from '@/components/modals/FirewallRulesModal.vue'
import JobsView from '@/views/JobsView.vue'
import HuntView from '@/views/HuntView.vue'
import CapacityView from '@/views/CapacityView.vue'
import IpRotateView from '@/views/IpRotateView.vue'
import ResizeQueuePanel from '@/features/automation/ResizeQueuePanel.vue'
import AddAccountDrawer from '@/views/drawers/AddAccountDrawer.vue'
import AccountWorkbenchView from '@/views/AccountWorkbenchView.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'

function flushTick(ms = 20): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeClickEvent() {
  return { type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event
}

class MockWebSocket {
  static instances: MockWebSocket[] = []
  url: string
  readyState = 0
  closed = false
  closeCode?: number
  closeReason?: string
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((ev: { code: number; reason: string }) => void) | null = null

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  triggerOpen() {
    this.readyState = 1
    this.onopen?.()
  }

  triggerMessage(data: string) {
    this.onmessage?.({ data })
  }

  triggerError() {
    this.onerror?.()
  }

  triggerClose(code = 1006, reason = '') {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  close(code = 1000, reason = '') {
    this.closed = true
    this.readyState = 3
    this.closeCode = code
    this.closeReason = reason
  }
}

class MockEventSource {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  static instances: MockEventSource[] = []

  url: string
  readyState = 0
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, ((ev: any) => void)[]>()

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  addEventListener(type: string, fn: (ev: any) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }

  emit(type: string, data?: string) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ data: data ?? '' })
    }
  }

  triggerOpen() {
    this.readyState = MockEventSource.OPEN
    this.onopen?.()
  }

  triggerError(stateAfter = MockEventSource.CONNECTING) {
    this.readyState = stateAfter
    this.onerror?.()
  }

  close() {
    this.closed = true
    this.readyState = MockEventSource.CLOSED
  }
}

describe('R2-P1-01: EventHub WebSocket Hibernation 优先 + SSE 降级 + rollover 零风暴 + 后台挂起 + 指数退避', () => {
  it('优先建立 WebSocket 连接并接收实时事件，握手失败时无声降级 SSE，SSE rollover 不闪红且不触发全量刷新', async (ctx) => {
    const prevWS = (globalThis as any).WebSocket
    const prevES = (globalThis as any).EventSource
    const prevLocation = (window as any).location
    const prevVis = (document as any).visibilityState

    MockWebSocket.instances = []
    MockEventSource.instances = []
    ;(globalThis as any).WebSocket = MockWebSocket
    ;(globalThis as any).EventSource = MockEventSource
    ;(window as any).location = { protocol: 'https:', host: 'oci.example.com' }
    ;(document as any).visibilityState = 'visible'

    ctx.after(() => {
      ;(globalThis as any).WebSocket = prevWS
      ;(globalThis as any).EventSource = prevES
      ;(window as any).location = prevLocation
      ;(document as any).visibilityState = prevVis
    })

    // 1. 优先走 WebSocket Hibernation（wss://.../api/events?lang=...）
    const wsOpens: Array<{ reconnected: boolean; meta?: EventOpenMeta }> = []
    const wsEvents: ServerEvent[] = []
    const stopWs = connectEvents({
      onOpen: (reconnected, meta) => wsOpens.push({ reconnected, meta }),
      onEvent: (ev) => wsEvents.push(ev)
    })

    assert.equal(MockWebSocket.instances.length, 1)
    assert.equal(MockEventSource.instances.length, 0)
    assert.match(MockWebSocket.instances[0]!.url, /^wss:\/\/oci\.example\.com\/api\/events\?lang=/)

    MockWebSocket.instances[0]!.triggerOpen()
    assert.equal(wsOpens.length, 1)
    assert.equal(wsOpens[0]?.reconnected, false)
    assert.equal(wsOpens[0]?.meta?.transport, 'ws')
    assert.equal(wsOpens[0]?.meta?.reason, 'initial')

    MockWebSocket.instances[0]!.triggerMessage(JSON.stringify({
      type: 'sync.started',
      at: new Date().toISOString()
    }))
    assert.equal(wsEvents.length, 1)
    assert.equal(wsEvents[0]?.type, 'sync.started')
    stopWs()

    // 2. WS 握手立即失败（模拟反代未透传 Upgrade）→ 无声降级 SSE，SSE 收到 rollover 不触发 onError 且 reconnected=false
    MockWebSocket.instances = []
    MockEventSource.instances = []
    const sseOpens: Array<{ reconnected: boolean; meta?: EventOpenMeta }> = []
    let sseErrors = 0
    const stopFallback = connectEvents({
      onOpen: (reconnected, meta) => sseOpens.push({ reconnected, meta }),
      onError: () => { sseErrors++ }
    })

    assert.equal(MockWebSocket.instances.length, 1)
    MockWebSocket.instances[0]!.triggerError()
    MockWebSocket.instances[0]!.triggerClose(1006, '')

    assert.equal(MockEventSource.instances.length, 1, 'WS handshake failure must immediately fall back to SSE')
    assert.equal(sseErrors, 0, 'Silent WS->SSE fallback must not flash offline error')

    MockEventSource.instances[0]!.triggerOpen()
    assert.equal(sseOpens.length, 1)
    assert.equal(sseOpens[0]?.meta?.transport, 'sse')
    assert.equal(sseOpens[0]?.reconnected, false)

    // 收到后端 55s 例行 event: rollover 帧
    MockEventSource.instances[0]!.emit('rollover', '{}')
    assert.equal(MockEventSource.instances[0]!.closed, true)
    assert.equal(sseErrors, 0, 'Routine rollover must NOT fire onError / flash live red')

    await flushTick(80)
    assert.equal(MockEventSource.instances.length, 2, 'Rollover must smoothly reopen SSE (staying on SSE for proxy)')
    assert.equal(MockWebSocket.instances.length, 1, 'Proxy-fallback session should not spam doomed WS handshakes')
    MockEventSource.instances[1]!.triggerOpen()
    assert.equal(sseOpens.length, 2)
    assert.equal(sseOpens[1]?.reconnected, false, 'Rollover open must pass reconnected=false')
    assert.equal(sseOpens[1]?.meta?.reason, 'rollover')
    stopFallback()
  })

  it('后台隐藏超阈值优雅挂起连接，切回前台平滑重连；异常重连遵循 3s→6s→12s→30s→60s 退避且 store 施加 30s+visible 门禁', async (ctx) => {
    const prevWS = (globalThis as any).WebSocket
    const prevES = (globalThis as any).EventSource
    const prevLocation = (window as any).location
    const prevVis = (document as any).visibilityState
    const prevFetch = globalThis.fetch

    MockWebSocket.instances = []
    MockEventSource.instances = []
    ;(globalThis as any).WebSocket = MockWebSocket
    ;(globalThis as any).EventSource = MockEventSource
    ;(window as any).location = { protocol: 'http:', host: '127.0.0.1:8080' }
    ;(document as any).visibilityState = 'visible'
    ;(globalThis as any).fetch = async () => ({
      ok: true,
      json: async () => ({ authenticated: true })
    })

    ctx.after(() => {
      ;(globalThis as any).WebSocket = prevWS
      ;(globalThis as any).EventSource = prevES
      ;(window as any).location = prevLocation
      ;(document as any).visibilityState = prevVis
      ;(globalThis as any).fetch = prevFetch
      resetLiveSyncThrottleForTesting()
    })

    // 1. 退避阶梯精确验证：3s → 6s → 12s → 30s → 60s（random=0.5 => 系数 1.0）
    assert.deepEqual([...EVENT_BACKOFF_STEPS_MS], [3000, 6000, 12000, 30000, 60000])
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map(i => computeBackoffDelayMs(i, EVENT_BACKOFF_STEPS_MS, () => 0.5)),
      [3000, 6000, 12000, 30000, 60000, 60000]
    )

    // 2. visibilitychange 后台挂起与恢复重连
    const opens: Array<{ reconnected: boolean; meta?: EventOpenMeta }> = []
    let errors = 0
    const stop = connectEvents(
      {
        onOpen: (reconnected, meta) => opens.push({ reconnected, meta }),
        onError: () => { errors++ }
      },
      { backgroundSuspendMs: 35, backoffStepsMs: [20, 40, 80], random: () => 0.5 }
    )

    MockWebSocket.instances[0]!.triggerOpen()
    assert.equal(opens.length, 1)

    ;(document as any).visibilityState = 'hidden'
    ;(document as any).dispatchEvent({ type: 'visibilitychange' })
    await flushTick(55)

    assert.equal(MockWebSocket.instances[0]!.closed, true, 'Hidden tab beyond threshold must gracefully close live socket')
    assert.equal(MockWebSocket.instances[0]!.closeReason, 'background')
    assert.equal(errors, 0, 'Graceful background suspend must not trigger error')

    ;(document as any).visibilityState = 'visible'
    ;(document as any).dispatchEvent({ type: 'visibilitychange' })
    assert.equal(MockWebSocket.instances.length, 2, 'Returning to visible must smoothly reconnect')
    MockWebSocket.instances[1]!.triggerOpen()
    assert.equal(opens[1]?.meta?.reason, 'visibility')
    assert.equal(opens[1]?.reconnected, true)

    // 3. SSE CONNECTING 态 onerror 也必须主动关闭旧实例走退避（杜绝 3s 死循环）
    stop()
    MockWebSocket.instances = []
    MockEventSource.instances = []
    ;(globalThis as any).WebSocket = undefined
    let sseErrCount = 0
    const stopSseBackoff = connectEvents(
      { onError: () => { sseErrCount++ } },
      { backoffStepsMs: [25, 50], random: () => 0.5 }
    )
    assert.equal(MockEventSource.instances.length, 1)
    MockEventSource.instances[0]!.triggerError(MockEventSource.CONNECTING)
    assert.equal(MockEventSource.instances[0]!.closed, true, 'CONNECTING onerror must close stale EventSource')
    assert.equal(sseErrCount, 1)
    await flushTick(45)
    assert.equal(MockEventSource.instances.length, 2, 'Exponential backoff timer must open next attempt')
    stopSseBackoff()

    // 4. store/events.ts handleLiveOpen：rollover 不重拉，异常重连施加 >=30s + visible 门禁
    const instMock = ctx.mock.method(instancesApi, 'list', async () => ({ instances: [], sync: { syncing: false, lastSync: '' } }))
    const jobsMock = ctx.mock.method(jobsApi, 'list', async () => ({ jobs: [] }))

    resetLiveSyncThrottleForTesting()
    markLiveSyncedAt(Date.now() - RECONNECT_SYNC_THROTTLE_MS - 5_000)

    // rollover 绝不触发全量刷新
    handleLiveOpen(false, { reason: 'rollover', transport: 'sse' })
    assert.equal(state.live, true)
    assert.equal(instMock.mock.calls.length, 0)
    assert.equal(jobsMock.mock.calls.length, 0)

    // hidden 状态下即使超过 30s 也不触发重拉
    ;(document as any).visibilityState = 'hidden'
    handleLiveOpen(true, { reason: 'reconnect', transport: 'ws' })
    assert.equal(instMock.mock.calls.length, 0)
    assert.equal(jobsMock.mock.calls.length, 0)

    // visible 且距上次同步 >= 30s 触发单次按需补偿同步
    ;(document as any).visibilityState = 'visible'
    handleLiveOpen(true, { reason: 'reconnect', transport: 'ws' })
    assert.equal(instMock.mock.calls.length, 1)
    assert.equal(jobsMock.mock.calls.length, 1)

    // 30s 内再次重连被节流拦截
    handleLiveOpen(true, { reason: 'reconnect', transport: 'ws' })
    assert.equal(instMock.mock.calls.length, 1)
    assert.equal(jobsMock.mock.calls.length, 1)
  })
})

describe('R2-P1-04: useDebouncedRef 180ms 防抖、0ms 立清与 IME 组字保护', () => {
  it('防抖延迟生效、清空零延迟立清、IME compositionstart/end 期间不派发', async () => {
    const source = ref('')
    const { debounced, composing, onCompositionStart, onCompositionEnd } = useDebouncedRef(source, 40)

    // 快速连续输入：40ms 内不会提前更新
    source.value = 't'
    await nextTick()
    source.value = 'ty'
    await nextTick()
    source.value = 'tyo'
    await nextTick()
    assert.equal(debounced.value, '', 'Debounced ref must wait for delay window')

    await flushTick(55)
    assert.equal(debounced.value, 'tyo', 'Debounced ref must settle to latest value after delay')

    // 清空为 '' 时 0ms 立即生效
    source.value = ''
    await nextTick()
    assert.equal(debounced.value, '', 'Clearing to empty string must flush immediately with 0ms delay')

    // IME 组字保护：compositionstart 后拼音中间态绝不触发更新
    onCompositionStart()
    assert.equal(composing.value, true)
    source.value = 'dong'
    await nextTick()
    await flushTick(60)
    assert.equal(debounced.value, '', 'Must not emit intermediate IME text while composing')

    source.value = '东京'
    onCompositionEnd({ target: { value: '东京' } } as unknown as Event)
    assert.equal(composing.value, false)
    assert.equal(debounced.value, '', 'After compositionend, debounce timer should converge cleanly')
    await flushTick(55)
    assert.equal(debounced.value, '东京', 'Committed IME text must propagate after compositionend')
  })
})

describe('R2-P1-02: 高延迟云操作即刻 Loading 指示与单飞防连点锁', () => {
  it('FirewallRulesModal 一键全通点击即亮 LoadingBar + spinner + 预检中并单飞防连点', async (ctx) => {
    const prevAccounts = state.accounts
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    state.accounts = [{
      id: 'acct-fw-r2', alias: 'Tokyo FW', code: 'TYO', colorIndex: 1,
      tenancyOcid: 'ocid1.tenancy.oc1..fw', tenancyTail: 'fw',
      regions: ['ap-tokyo-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-tokyo-1', createdAt: '',
      quota: { ocpuUsed: 0, ocpuLimit: 2, memUsed: 0, memLimit: 12, blockUsed: 50, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    ctx.after(() => {
      state.accounts = prevAccounts
      locale.value = prevLocale
    })

    ctx.mock.method(networkApi, 'securityLists', async () => ({
      securityLists: [{
        id: 'sl-r2-1',
        displayName: 'Default SL',
        vcnId: 'vcn-1',
        etag: 'etag-1',
        rulesVersion: 'rv-1',
        noEgress: false,
        allowAllRules: [],
        ingressSecurityRules: [],
        egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }]
      }]
    }))

    let resolveDry!: (v: any) => void
    const dryMock = ctx.mock.method(networkApi, 'addSecurityRuleDryRun', () => new Promise(resolve => {
      resolveDry = resolve
    }))

    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(FirewallRulesModal, {
          request: {
            kind: 'firewall',
            instanceId: 'inst-r2-1',
            accountId: 'acct-fw-r2',
            region: 'ap-tokyo-1',
            instanceName: 'tyo-r2',
            securityListId: 'sl-r2-1'
          }
        })
      }
    }))
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const allowBtn = doc.querySelector('[data-firewall-allow-all]')
    assert.ok(allowBtn)
    allowBtn.dispatchEvent(makeClickEvent())
    await nextTick()

    // 在途态：LoadingBar 激活、按钮 disabled、展示 .btn-spin 与「预检中…」、重复点击被拦截
    const lbar = doc.querySelector('[data-firewall-loading-bar]')
    assert.ok(lbar?.classList.contains('is-on'), 'Firewall modal LoadingBar must activate during busy operation')
    assert.equal(allowBtn.disabled, true)
    assert.ok(allowBtn.querySelector('.btn-spin'), 'Allow-all button must show spinner while prechecking')
    assert.match(allowBtn.textContent, /预检中/)

    allowBtn.dispatchEvent(makeClickEvent())
    assert.equal(dryMock.mock.calls.length, 1, 'Double click during flight must be blocked by single-flight lock')

    resolveDry({ dryRun: true, valid: true, unchanged: true })
    await flushTick()
    await nextTick()
    assert.equal(lbar?.classList.contains('is-on'), false)
  })

  it('JobsView 刷新与取消/移除具备即刻 spinner、禁用与单飞防连点', async (ctx) => {
    const prevJobs = state.jobs
    const prevLoaded = state.jobsLoaded
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    state.jobsLoaded = true
    state.jobs = [{
      id: 'job-r2-q',
      kind: 'instance.sync',
      title: '同步实例',
      status: 'queued',
      progress: 0,
      step: 'queued',
      steps: [],
      summary: '',
      error: '',
      accountId: 'acct-1',
      region: 'ap-tokyo-1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }]
    ctx.after(() => {
      state.jobs = prevJobs
      state.jobsLoaded = prevLoaded
      locale.value = prevLocale
    })

    let resolveRefresh!: (v: any) => void
    const listMock = ctx.mock.method(jobsApi, 'list', () => new Promise(resolve => { resolveRefresh = resolve }))
    let resolveCancel!: (v: any) => void
    const cancelMock = ctx.mock.method(jobsApi, 'cancel', () => new Promise(resolve => { resolveCancel = resolve }))

    const target = new FakeElement('DIV')
    const app = createApp(JobsView, { embedded: true })
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()

    const refreshBtn = target.querySelector('[data-jobs-refresh]')
    assert.ok(refreshBtn)
    refreshBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.equal(refreshBtn.disabled, true)
    assert.ok(refreshBtn.querySelector('.btn-spin'))
    assert.match(refreshBtn.textContent, /刷新中/)
    refreshBtn.dispatchEvent(makeClickEvent())
    assert.equal(listMock.mock.calls.length, 1)
    resolveRefresh({ jobs: state.jobs })
    await flushTick()
    await nextTick()
    assert.equal(refreshBtn.disabled, false)

    const cancelBtn = target.querySelector('[data-job-cancel]')
    assert.ok(cancelBtn)
    cancelBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.equal(cancelBtn.disabled, true)
    assert.ok(cancelBtn.querySelector('.btn-spin'))
    assert.match(cancelBtn.textContent, /取消中/)
    cancelBtn.dispatchEvent(makeClickEvent())
    assert.equal(cancelMock.mock.calls.length, 1)
    resolveCancel({})
    await flushTick()
  })

  it('HuntView 立即执行按任务+动作粒度展示 spinner 与「执行中…」并防重入，AddAccountDrawer 解析配置具备单飞锁', async (ctx) => {
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    clearAllPageCaches()
    ctx.after(() => {
      locale.value = prevLocale
      clearAllPageCaches()
    })

    ctx.mock.method(huntApi, 'list', async () => ({
      tasks: [{
        id: 'hunt-r2-1',
        name: 'arm-test',
        accountId: 'acct-1',
        region: 'ap-tokyo-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 2,
        memoryGb: 12,
        state: 'running',
        attempts: 1,
        intervalSeconds: 60,
        precheckCapacity: true,
        nextAt: new Date(Date.now() + 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        lastClass: '',
        lastError: '',
        targetCount: 1,
        succeededCount: 0
      }],
      limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 }
    }))

    let resolveRun!: (v: any) => void
    const runMock = ctx.mock.method(huntApi, 'runNow', () => new Promise(resolve => { resolveRun = resolve }))

    const target = new FakeElement('DIV')
    const app = createApp(HuntView)
    app.provide(routeLocationKey, { path: '/tasks', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()

    const runBtn = target.querySelector('[data-hunt-run-now]')
    assert.ok(runBtn)
    runBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.equal(runBtn.disabled, true)
    assert.ok(runBtn.querySelector('.btn-spin'))
    assert.match(runBtn.textContent, /执行中/)
    runBtn.dispatchEvent(makeClickEvent())
    assert.equal(runMock.mock.calls.length, 1)
    resolveRun({})
    await flushTick()

    // AddAccountDrawer parseConfig single-flight
    let resolveParse!: (v: any) => void
    const parseMock = ctx.mock.method(accountsApi, 'parseConfig', () => new Promise(resolve => { resolveParse = resolve }))
    const target2 = new FakeElement('DIV')
    const app2 = createApp(AddAccountDrawer)
    ctx.after(() => { app2.unmount() })
    const vm2 = app2.mount(target2 as unknown as Element) as any
    vm2.$.setupState.form.paste = '[DEFAULT]\nuser=ocid1.user.oc1..demo\nregion=ap-tokyo-1'
    await nextTick()
    const doc = globalThis.document as unknown as FakeElement
    const parseBtn = doc.querySelector('[data-parse-config-btn]')
    assert.ok(parseBtn)
    parseBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.equal(parseBtn.disabled, true)
    assert.ok(parseBtn.querySelector('.btn-spin'))
    assert.match(parseBtn.textContent, /解析中/)
    parseBtn.dispatchEvent(makeClickEvent())
    assert.equal(parseMock.mock.calls.length, 1)
    resolveParse({ profiles: [] })
    await flushTick()
  })
})

describe('R2-P1-03: App.vue 冷启动不闪出侧栏空壳 + 路由进度条 + DrawerHost 异步骨架', () => {
  it('state.authed === null 且非公开页时渲染轻量启动态而非已登录侧栏/顶栏壳', async (ctx) => {
    const prevAuthed = state.authed
    const prevRouteLoading = routeLoading.value
    state.authed = null
    routeLoading.value = true
    ctx.after(() => {
      state.authed = prevAuthed
      routeLoading.value = prevRouteLoading
    })

    const target = new FakeElement('DIV')
    const app = createApp(App)
    app.component('RouterView', defineComponent({ render: () => h('div', { 'data-mock-view': '' }) }))
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) { return () => h('a', {}, slots.default?.()) }
    }))
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()

    assert.ok(target.querySelector('[data-auth-boot-shell]'), 'Must show centered boot shell when authed === null')
    assert.equal(target.querySelector('[data-app-shell]'), null, 'Must NOT flash authenticated sidebar/topbar shell before auth resolves')
    assert.ok(target.querySelector('[data-route-loading-bar]')?.classList.contains('is-on'), 'Route loading bar must reflect routeLoading')

    // 鉴权完成后正常挂载主壳
    state.authed = true
    routeLoading.value = false
    await nextTick()
    assert.equal(target.querySelector('[data-auth-boot-shell]'), null)
    assert.ok(target.querySelector('[data-app-shell]'), 'Authenticated shell must render once authed === true')
    assert.equal(target.querySelector('[data-route-loading-bar]')?.classList.contains('is-on'), false)

    // DrawerHost 静态确认 5 个异步弹窗均配置了 loadingComponent + errorComponent + delay: 120
    const dhCode = readFileSync('src/components/DrawerHost.vue', 'utf8')
    assert.match(dhCode, /loadingComponent:\s*AsyncModalLoading/)
    assert.match(dhCode, /errorComponent:\s*AsyncModalError/)
    assert.match(dhCode, /delay:\s*120/)
  })
})

describe('R2-P1-04: IpRotateView / ResizeQueuePanel / CapacityView 0 活跃任务停轮询', () => {
  it('IpRotateView 与 CapacityView 在 0 活跃任务时不注册 setInterval 定时轮询，出现活跃任务后才启表且切后台即停表', async (ctx) => {
    const prevSetInterval = window.setInterval
    const prevClearInterval = window.clearInterval
    const prevVis = (document as any).visibilityState
    ;(document as any).visibilityState = 'visible'

    let activeIntervals = new Set<number>()
    let nextId = 100
    ;(window as any).setInterval = (fn: () => void, ms?: number) => {
      if (ms && ms >= 10_000) {
        const id = nextId++
        activeIntervals.add(id)
        return id
      }
      return prevSetInterval(fn, ms)
    }
    ;(window as any).clearInterval = (id: any) => {
      if (activeIntervals.has(id)) {
        activeIntervals.delete(id)
        return
      }
      prevClearInterval(id)
    }
    ctx.after(() => {
      ;(window as any).setInterval = prevSetInterval
      ;(window as any).clearInterval = prevClearInterval
      ;(document as any).visibilityState = prevVis
    })

    // 1. IpRotateView: 0 活跃任务（1 条 paused）→ 0 个轮询定时器
    ctx.mock.method(automationApi, 'list', async () => ({
      items: [{
        id: 'rot-1', kind: 'ip_rotate', accountId: 'acct-1', region: 'ap-tokyo-1',
        instanceId: 'inst-1', instanceName: 'tyo-1', intervalSec: 120,
        state: 'paused', attempts: 0, spec: { ipVersion: 'ipv4', cidrList: ['198.51.100.0/24'] }
      }]
    }))
    ctx.mock.method(cloudflareApi, 'status', async () => ({ configured: false, checks: [] } as any))

    const target1 = new FakeElement('DIV')
    const app1 = createApp(IpRotateView)
    app1.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app1.mount(target1 as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()
    assert.equal(activeIntervals.size, 0, 'IpRotateView with 0 running tasks must NOT start 15s polling interval')
    app1.unmount()

    // 2. CapacityView: 0 启用监控（enabled=false）→ 0 个轮询定时器
    ctx.mock.method(capacityApi, 'list', async () => ({
      watches: [{
        id: 'cap-1', accountId: 'acct-1', region: 'ap-tokyo-1',
        availabilityDomain: 'AD-1', availabilityDomainShort: 'AD-1',
        shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12,
        enabled: false, lastStatus: 'OUT_OF_HOST_CAPACITY', statusText: '无容量',
        lastCheckedAt: new Date().toISOString()
      }],
      probeIntervalSeconds: 300
    }))

    const target2 = new FakeElement('DIV')
    const app2 = createApp(CapacityView)
    app2.mount(target2 as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()
    assert.equal(activeIntervals.size, 0, 'CapacityView with 0 enabled watches must NOT start 30s polling interval')
    app2.unmount()

    // 3. ResizeQueuePanel: 有 running 任务时启表，切 hidden 后立刻停表
    ctx.mock.method(automationApi, 'list', async () => ({
      items: [{
        id: 'rz-1', kind: 'resize', accountId: 'acct-1', region: 'ap-tokyo-1',
        instanceId: 'inst-1', instanceName: 'tyo-1', intervalSec: 120,
        state: 'running', attempts: 2, spec: { targetShape: 'VM.Standard.A1.Flex', targetOcpus: 4, targetMemoryGb: 24 }
      }]
    }))
    const target3 = new FakeElement('DIV')
    const app3 = createApp(ResizeQueuePanel)
    app3.mount(target3 as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()
    assert.equal(activeIntervals.size, 1, 'ResizeQueuePanel with running task must start 15s polling while visible')

    ;(document as any).visibilityState = 'hidden'
    ;(document as any).dispatchEvent({ type: 'visibilitychange' })
    assert.equal(activeIntervals.size, 0, 'Switching tab to hidden must immediately stop polling timer')
    app3.unmount()
  })
})

describe('R2-P2 & R2-P3: LockedControlGuard / AppTopBar / 401 账号卡头锁定 / 死代码清理 / 字号与对齐门禁', () => {
  it('LockedControlGuard visibleReason=true 不弹出重复整行 tooltip，visibleReason=false 正常弹出', async () => {
    // visibleReason=true（默认）：focusin [data-lock-trigger] 不得渲染 role="tooltip"
    const host1 = new FakeElement('DIV')
    const app1 = createApp(defineComponent({
      render: () => h(LockedControlGuard, {
        locked: true,
        reason: '未绑定两步验证 (TOTP)',
        visibleReason: true
      }, { default: () => h('button', {}, '开关') })
    }))
    app1.mount(host1 as unknown as Element)
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const trigger1 = host1.querySelector('[data-lock-trigger]')
    assert.ok(trigger1)
    assert.ok(host1.querySelector('[data-lock-reason]'), 'Inline reason must remain visible')
    trigger1.parentElement?.dispatchEvent({ type: 'focusin' })
    await nextTick()
    assert.equal(doc.querySelector('[role="tooltip"]'), null, 'visibleReason=true must disable duplicate hover/focus tooltip bubble')
    app1.unmount()

    // visibleReason=false：focusin 正常弹出 tooltip 说明锁定原因
    const host2 = new FakeElement('DIV')
    const app2 = createApp(defineComponent({
      render: () => h(LockedControlGuard, {
        locked: true,
        reason: '凭据异常，请先修复凭据后再操作',
        visibleReason: false,
        block: false
      }, { default: () => h('button', {}, '创建实例') })
    }))
    app2.mount(host2 as unknown as Element)
    await nextTick()

    const trigger2 = host2.querySelector('[data-lock-trigger]')
    trigger2?.parentElement?.dispatchEvent({ type: 'focusin' })
    await nextTick()
    const tip = doc.querySelector('[role="tooltip"]')
    assert.ok(tip && tip.textContent.includes('凭据异常'), 'visibleReason=false must still display tooltip bubble')
    app2.unmount()
  })

  it('AppTopBar 任务弹窗中文化状态 + 移动端用户菜单含「+ 添加 OCI 账号」入口', async (ctx) => {
    const prevJobs = state.jobs
    const prevDrawer = state.drawer
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    state.jobs = [{
      id: 'job-top-1',
      kind: 'instance.sync',
      title: '同步实例列表',
      status: 'succeeded',
      progress: 100,
      step: 'done',
      steps: [],
      summary: '',
      error: '',
      accountId: 'acct-1',
      region: 'ap-tokyo-1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }]
    ctx.after(() => {
      state.jobs = prevJobs
      state.drawer = prevDrawer
      locale.value = prevLocale
    })

    const target = new FakeElement('DIV')
    const app = createApp(AppTopBar)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) { return () => h('a', {}, slots.default?.()) }
    }))
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement

    // 1. 打开任务弹窗，断言显示中文「已完成」而非裸英文 succeeded
    const jobsBtn = target.querySelector('.top__jobs')
    assert.ok(jobsBtn)
    jobsBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.ok(doc.body.textContent.includes('已完成'), 'Top bar jobs modal must localize job.status to Chinese')
    assert.equal(doc.body.textContent.includes('succeeded · 100%'), false, 'Must not leak raw English job.status')

    // 2. 打开用户下拉菜单，断言含 [data-mobile-add-account] 且点击打开 add-account 弹窗
    const avatarBtn = target.querySelector('.top__avatar')
    assert.ok(avatarBtn)
    avatarBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    const mobileAddBtn = doc.querySelector('[data-mobile-add-account]')
    assert.ok(mobileAddBtn, 'User menu must expose mobile + Add OCI Account entry')
    mobileAddBtn.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.equal(state.drawer?.kind, 'add-account')
  })

  it('AccountWorkbenchView 对 401 失效账号锁定卡头抢机/建机按钮，且满足 R2 样式与死代码门禁', async (ctx) => {
    const prevAccounts = state.accounts
    const prevInstances = state.instances
    const prevLoading = state.loading
    const prevLocale = locale.value
    clearAllPageCaches()
    locale.value = 'zh-CN'
    state.loading = false
    state.accounts = []
    state.instances = []
    ctx.after(() => {
      state.accounts = prevAccounts
      state.instances = prevInstances
      state.loading = prevLoading
      locale.value = prevLocale
      clearAllPageCaches()
    })

    ctx.mock.method(workspaceApi, 'summary', async () => ({
      accounts: [{
        id: 'acct-err-401',
        alias: 'Frankfurt Broken',
        name: 'Frankfurt Broken',
        code: 'FRA',
        colorIndex: 4,
        color: 4,
        tenancyOcid: 'ocid1.tenancy.oc1..fra',
        userOcid: 'ocid1.user.oc1..fra',
        fingerprint: 'aa:bb',
        defaultRegion: 'eu-frankfurt-1',
        compartmentOcid: 'ocid1.tenancy.oc1..fra',
        enabled: true,
        status: 'error' as const,
        statusMessage: '401 NotAuthenticated',
        lastError: '401 NotAuthenticated',
        accountMayBeInvalid: true,
        lastCheckedAt: new Date().toISOString(),
        subscribedRegions: ['eu-frankfurt-1'],
        homeRegion: 'eu-frankfurt-1',
        regions: ['eu-frankfurt-1'],
        email: '',
        tenancyName: 'fra',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        activeHuntCount: 0,
        permScore: 0,
        remainingArmOcpu: 0,
        remainingArmMemGb: 0,
        remainingAmdMicro: 0,
        remainingFreeDiskGb: 0,
        idleVolumeGb: 0,
        idleVolumeCount: 0,
        monthlyEgressGb: null,
        monthlyEgressLimitGb: 10240,
        creatableSummary: '',
        quotaEstimated: false,
        resourcesAt: new Date().toISOString()
      }],
      instances: [],
      meta: { cached: true, syncedAt: Date.now(), cooldownRemainingSec: 0, rateLimited: false, warnings: [] }
    }))

    const target = new FakeElement('DIV')
    const app = createApp(AccountWorkbenchView)
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()

    const brokenGuard = target.querySelector('[data-account-broken-guard]')
    assert.ok(brokenGuard, '401 error account header must lock Loop Hunt / Create VM with LockedControlGuard')
    const fieldset = brokenGuard.querySelector('fieldset')
    assert.ok(fieldset?.disabled && fieldset?.inert, 'Locked account header buttons must be disabled + inert')

    // 静态门禁检查：P2-01 / P2-04 / P2-07 / P3-02 / P3-03 / P3-04
    const wbCode = readFileSync('src/views/AccountWorkbenchView.vue', 'utf8')
    assert.match(wbCode, /\.wb-act-btn\[data-btn-firewall\]\s*\{[\s\S]*min-width:\s*96px/)
    assert.match(wbCode, /\.wb-act-btn:active:not\(:disabled\)\s*\{[\s\S]*scale\(0\.97\)/)

    const bsCode = readFileSync('src/components/cfsmx/BottomStack.vue', 'utf8')
    assert.match(bsCode, /lg:left-auto\s+lg:right-4/)
    assert.match(bsCode, /bottom:\s*calc\(max\(72px/)

    const cpCode = readFileSync('src/components/CommandPalette.vue', 'utf8')
    assert.match(cpCode, /focus-within:border-ring\s+focus-within:ring-2\s+focus-within:ring-ring\/25/)

    for (const rel of [
      'src/components/modals/FirewallRulesModal.vue',
      'src/views/HuntView.vue',
      'src/views/drawers/CreateInstanceDrawer.vue',
      'src/components/AppSidebar.vue'
    ]) {
      const src = readFileSync(rel, 'utf8')
      assert.equal(/font-size:\s*11(?:\.\d+)?px/.test(src), false, `${rel} must not contain <12px font-size`)
    }

    assert.equal(existsSync('src/components/ToastHost.vue'), false, 'Dead ToastHost.vue must be deleted')
    assert.equal(existsSync('src/components/ConfirmDialog.vue'), false, 'Dead ConfirmDialog.vue must be deleted')
  })
})
