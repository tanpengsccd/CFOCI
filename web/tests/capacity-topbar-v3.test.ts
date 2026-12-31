import './setup-env'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FakeElement } from './setup-env'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')
const topBarPath = path.join(webDir, 'src/components/AppTopBar.vue')
const capacityViewPath = path.join(webDir, 'src/views/CapacityView.vue')
const bottomStackPath = path.join(webDir, 'src/components/cfsmx/BottomStack.vue')
const dangerModalPath = path.join(webDir, 'src/components/cfsmx/DangerConfirmModal.vue')
const stateBadgePath = path.join(webDir, 'src/components/StateBadge.vue')
const workbenchPath = path.join(webDir, 'src/views/AccountWorkbenchView.vue')
const stitchHtmlPath = path.resolve(webDir, '..', '.stitch/designs/v3-06-capacity-radar.html')

const webRequire = createRequire(path.join(webDir, 'package.json'))
const { build } = webRequire('esbuild') as typeof import('esbuild')
const { compileScript, compileTemplate, parse } = webRequire('@vue/compiler-sfc') as {
  parse: (src: string, opts: { filename: string }) => { descriptor: any }
  compileScript: (desc: any, opts: { id: string }) => { content: string; bindings?: any }
  compileTemplate: (opts: any) => { code: string }
}

let tmpDir = ''
let mod: any = null
let origWindowGetComputedStyle: any
let origGlobalGetComputedStyle: any

async function loadClientHarness() {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cfoci-cap-top-v3-'))
  const entryPath = path.join(tmpDir, 'entry.ts')
  const outPath = path.join(tmpDir, 'harness.mjs')

  writeFileSync(
    entryPath,
    `export { createApp, defineComponent, h, nextTick, reactive, ref } from 'vue'
export { routeLocationKey, routerKey } from 'vue-router'
export { default as AppTopBar } from '@/components/AppTopBar.vue'
export { default as CapacityView } from '@/views/CapacityView.vue'
export { default as DrawerHost } from '@/components/DrawerHost.vue'
export { default as ModalDialog } from '@/components/cfsmx/ModalDialog.vue'
export { default as JobsView } from '@/views/JobsView.vue'
export { default as BottomStack } from '@/components/cfsmx/BottomStack.vue'
export { default as DangerConfirmModal } from '@/components/cfsmx/DangerConfirmModal.vue'
export { ApiError, capacity as capApi, jobs as jobsApi, notifications as notifyApi } from '@/api'
export { clearAllPageCaches } from '@/composables/usePageCache'
export { hasLgModalOpen, hasXlModalOpen, overlayLockCount, useOverlayStack } from '@/composables/useOverlayStack'
export { activeJobCount } from '@/store/jobs'
export { locale } from '@/i18n'
export { state } from '@/store/state'
`,
    'utf8'
  )

  const vueSfcPlugin = {
    name: 'vue-sfc-client-test-loader',
    setup(b: any) {
      b.onResolve({ filter: /^@iconify\/vue$/ }, () => ({
        path: 'iconify-stub',
        namespace: 'iconify-stub'
      }))
      b.onLoad({ filter: /.*/, namespace: 'iconify-stub' }, () => ({
        contents: `import { defineComponent, h } from 'vue'
export const Icon = defineComponent({
  name: 'Icon',
  props: { icon: String, width: [String, Number], height: [String, Number] },
  setup(props) { return () => h('span', { 'data-icon': props.icon }) }
})`,
        loader: 'js',
        resolveDir: webDir
      }))

      b.onLoad({ filter: /\.vue$/ }, (args: { path: string }) => {
        const source = readFileSync(args.path, 'utf8')
        const { descriptor } = parse(source, { filename: args.path })
        const id = path.basename(args.path).replace(/[^a-zA-Z0-9]/g, '_')
        const hasScript = !!(descriptor.script || descriptor.scriptSetup)
        let scriptCode = 'const _sfc_main = {}\n'
        let bindingMetadata: any
        if (hasScript) {
          const compiled = compileScript(descriptor, { id })
          bindingMetadata = compiled.bindings
          scriptCode = compiled.content.replace(/export\s+default\s+/, 'const _sfc_main = ')
        }
        let templateCode = ''
        if (descriptor.template) {
          const tpl = compileTemplate({
            id,
            source: descriptor.template.content,
            filename: args.path,
            compilerOptions: { bindingMetadata }
          })
          templateCode = `${tpl.code}\n_sfc_main.render = render\n`
        }
        return {
          contents: `${scriptCode}\n${templateCode}\nexport default _sfc_main\n`,
          loader: 'ts',
          resolveDir: path.dirname(args.path)
        }
      })
    }
  }

  await build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    tsconfig: path.join(webDir, 'tsconfig.json'),
    nodePaths: [path.join(webDir, 'node_modules')],
    external: ['node:*'],
    plugins: [vueSfcPlugin],
    define: {
      'import.meta.env.VITE_DEMO': '"false"',
      'import.meta.env.VITE_APP_VERSION': '"test"',
      __CFOCI_BUILD_VERSION__: '"3.0.0"',
      __CFOCI_BUILD_CHANNEL__: '"stable"',
      __CFOCI_BUILD_COMMIT__: '""'
    }
  })

  return await import(pathToFileURL(outPath).href)
}

function clickEvent() {
  return {
    type: 'click',
    stopPropagation() {},
    preventDefault() {}
  }
}

function inputEvent(target: FakeElement) {
  return {
    type: 'input',
    target,
    currentTarget: target,
    stopPropagation() {},
    preventDefault() {}
  }
}

function makeAccount(over: {
  id: string
  code: string
  alias: string
  regions: string[]
  colorIndex?: number
  status?: 'ok' | 'checking' | 'error' | 'disabled'
  quotaRegion?: string
}) {
  return {
    id: over.id,
    alias: over.alias,
    code: over.code,
    colorIndex: over.colorIndex ?? 1,
    tenancyOcid: `ocid1.tenancy.oc1..demo${over.id}`,
    tenancyTail: over.id.slice(-4),
    regions: over.regions,
    status: over.status ?? 'ok',
    lastCheckedAt: new Date().toISOString(),
    statusMessage: '',
    tier: 'trial',
    subscriptionRead: true,
    trialEndsAt: null,
    openedAt: null,
    email: 'admin@example.com',
    fingerprint: 'aa:bb:cc:dd',
    quota: {
      ocpuUsed: 0,
      ocpuLimit: 4,
      memUsed: 0,
      memLimit: 24,
      blockUsed: 0,
      blockLimit: 200,
      microUsed: 0,
      microLimit: 2,
      unlimited: { ocpu: false, mem: false, block: false, micro: false }
    },
    quotaRegion: over.quotaRegion ?? over.regions[0] ?? '',
    createdAt: new Date().toISOString()
  }
}

async function flushAsync() {
  await mod.nextTick()
  await new Promise(resolve => setTimeout(resolve, 10))
  await mod.nextTick()
}

beforeAll(async () => {
  // 补全 Vue 3 <Transition> 在 Node DOM shim 中所需的零耗时过渡样式与 ownerDocument（对齐 ipv6-fix.test.ts）
  if (!('ownerDocument' in FakeElement.prototype)) {
    Object.defineProperty(FakeElement.prototype, 'ownerDocument', {
      get: () => document,
      configurable: true
    })
  }
  ;(document.body as any).offsetHeight = 900
  origWindowGetComputedStyle = (window as any).getComputedStyle
  origGlobalGetComputedStyle = (globalThis as any).getComputedStyle
  const patchedGetComputedStyle = (el: any) => ({
    ...(origWindowGetComputedStyle ? origWindowGetComputedStyle(el) : { display: 'block', visibility: 'visible' }),
    transitionDelay: '0s',
    transitionDuration: '0s',
    animationDelay: '0s',
    animationDuration: '0s',
    transitionProperty: 'none'
  })
  ;(window as any).getComputedStyle = patchedGetComputedStyle
  ;(globalThis as any).getComputedStyle = patchedGetComputedStyle

  mod = await loadClientHarness()
}, 20_000)

afterAll(() => {
  ;(window as any).getComputedStyle = origWindowGetComputedStyle
  ;(globalThis as any).getComputedStyle = origGlobalGetComputedStyle
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

describe('Wave B: AppTopBar 零碰撞重构与色点封顶门禁', () => {
  let prevAccounts: any[]
  let prevAccountFilter: Set<string>
  let prevRegionFilter: Set<string>
  let prevJobs: any[]
  let prevLocale: string

  beforeEach(() => {
    const { state, locale } = mod
    prevAccounts = state.accounts
    prevAccountFilter = new Set(state.accountFilter)
    prevRegionFilter = new Set(state.regionFilter)
    prevJobs = state.jobs
    prevLocale = locale.value

    locale.value = 'zh-CN'
    state.accounts = [
      makeAccount({ id: 'a1', code: 'OSK', alias: '大阪主力号', colorIndex: 1, regions: ['ap-osaka-1'] }),
      makeAccount({ id: 'a2', code: 'TYO', alias: '东京核心号', colorIndex: 2, regions: ['ap-tokyo-1'] }),
      makeAccount({ id: 'a3', code: 'ICN', alias: '首尔备用号', colorIndex: 3, regions: ['ap-seoul-1'] }),
      makeAccount({ id: 'a4', code: 'SIN', alias: '新加坡节点', colorIndex: 4, regions: ['ap-singapore-1'] }),
      makeAccount({ id: 'a5', code: 'SJC', alias: '美西圣何塞', colorIndex: 5, regions: ['us-sanjose-1'] }),
      makeAccount({ id: 'a6', code: 'FRA', alias: '法兰克福欧区', colorIndex: 6, regions: ['eu-frankfurt-1'] })
    ]
    state.accountFilter.clear()
    state.accounts.forEach((a: any) => state.accountFilter.add(a.id))
    state.regionFilter.clear()
    state.jobs = [{
      id: 'job-run-1',
      kind: 'capacity.sync',
      title: '刷新容量缓存',
      status: 'running',
      progress: 50,
      step: 'probe',
      steps: [],
      summary: '',
      error: '',
      accountId: 'a1',
      region: 'ap-osaka-1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }]
  })

  afterEach(() => {
    const { state, locale } = mod
    state.accounts = prevAccounts
    state.accountFilter.clear()
    prevAccountFilter.forEach(id => state.accountFilter.add(id))
    state.regionFilter.clear()
    prevRegionFilter.forEach(r => state.regionFilter.add(r))
    state.jobs = prevJobs
    locale.value = prevLocale
    vi.restoreAllMocks()
  })

  it('超过 3 个账号时 .top__dots 严格渲染 <= 3 个色点并展示 +N 溢出数字，且角标内置于 .top__jobs 按钮内', async () => {
    const { createApp, defineComponent, h, nextTick, routeLocationKey, routerKey, AppTopBar, state } = mod

    const host = new FakeElement('DIV')
    const app = createApp(AppTopBar)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_: any, { slots }: any) { return () => h('a', {}, slots.default?.()) }
    }))
    app.provide(routeLocationKey, { path: '/tasks', query: { tab: 'capacity' }, params: {}, meta: {} })
    app.provide(routerKey, { push: async () => {}, replace: async () => {} })
    app.mount(host as unknown as Element)
    await nextTick()

    const dotsWrap = host.querySelector('.top__dots')
    expect(dotsWrap).not.toBeNull()
    expect(dotsWrap!.querySelectorAll('.top__dot').length).toBe(3)

    const overflowBadge = dotsWrap!.querySelector('[data-account-dots-more]')
    expect(overflowBadge).not.toBeNull()
    expect(overflowBadge!.textContent.trim()).toBe('+3')

    // 减少到 2 个账号时：只渲染 2 个圆点，不展示 +N
    state.accountFilter.clear()
    state.accountFilter.add('a1')
    state.accountFilter.add('a2')
    await nextTick()
    expect(host.querySelectorAll('.top__dots .top__dot').length).toBe(2)
    expect(host.querySelector('[data-account-dots-more]')).toBeNull()

    // 后台作业计数角标必须位于 .top__jobs 按钮内部，且不含绝对外溢定位类名
    const jobsBtn = host.querySelector('.top__jobs')
    expect(jobsBtn).not.toBeNull()
    const badge = jobsBtn!.querySelector('[data-jobs-badge]')
    expect(badge).not.toBeNull()
    expect(badge!.textContent.trim()).toBe('1')
    expect(badge!.className).not.toContain('absolute')
    expect(badge!.className).not.toContain('-right-1')
    expect(badge!.className).not.toContain('-top-1')

    app.unmount()
  })

  it('AppTopBar 样式零 :global(...) 后代泄漏，具备 1024-1439px 阶梯断点与防溢出约束', () => {
    const src = readFileSync(topBarPath, 'utf8')
    const scopedBlocks = [...src.matchAll(/<style\b[^>]*\bscoped\b[^>]*>([\s\S]*?)<\/style>/gi)]
    expect(scopedBlocks.length).toBeGreaterThan(0)
    for (const match of scopedBlocks) {
      const css = (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
      expect(/:global\([^)]+\)\s+/.test(css)).toBe(false)
    }

    expect(src).toMatch(/\.top__crumbs\s*\{[\s\S]*min-width:\s*0;[\s\S]*overflow:\s*hidden;/)
    expect(src).toMatch(/\.top__filter-wrap\s*\{[\s\S]*min-width:\s*0;[\s\S]*overflow:\s*hidden;/)
    expect(src).toMatch(/\.top__control\s*\{[\s\S]*min-width:\s*0;[\s\S]*overflow:\s*hidden;/)
    expect(src).toMatch(/\.top__search\s*\{[\s\S]*flex:\s*0\s+1\s+220px;[\s\S]*min-width:\s*0;/)
    expect(src).toMatch(/@media\s*\(max-width:\s*1399px\)/)
    expect(src).toMatch(/@media\s*\(max-width:\s*1199px\)/)
    expect(src).toMatch(/@media\s*\(max-width:\s*1023px\)/)
    expect(src).not.toContain('-right-1')
    expect(src).not.toContain('-top-1')
  })
})

describe('Wave C: CapacityView 账号×订阅区域平铺矩阵与 01 -> 02 折叠交互', () => {
  let prevAccounts: any[]
  let prevAccountFilter: Set<string>
  let prevRegionFilter: Set<string>
  let prevDrawer: any
  let prevLocale: string

  beforeEach(() => {
    const { state, locale, capApi, notifyApi, clearAllPageCaches } = mod
    clearAllPageCaches()
    prevAccounts = state.accounts
    prevAccountFilter = new Set(state.accountFilter)
    prevRegionFilter = new Set(state.regionFilter)
    prevDrawer = state.drawer
    prevLocale = locale.value

    locale.value = 'zh-CN'
    state.drawer = null
    state.accounts = [
      makeAccount({
        id: 'acc-osk',
        code: 'OSK',
        alias: '大阪主力号',
        colorIndex: 4,
        regions: ['ap-osaka-1', 'ap-tokyo-1'],
        quotaRegion: 'ap-osaka-1'
      }),
      makeAccount({
        id: 'acc-tyo',
        code: 'TYO',
        alias: '东京核心号',
        colorIndex: 5,
        regions: ['ap-tokyo-1'],
        quotaRegion: 'ap-tokyo-1'
      }),
      makeAccount({
        id: 'acc-fra',
        code: 'FRA',
        alias: '法兰克福欧区',
        colorIndex: 3,
        regions: ['eu-frankfurt-1'],
        quotaRegion: 'eu-frankfurt-1'
      })
    ]
    state.accountFilter.clear()
    state.accounts.forEach((a: any) => state.accountFilter.add(a.id))
    state.regionFilter.clear()

    vi.spyOn(capApi, 'list').mockResolvedValue({
      watches: [],
      probeIntervalSeconds: 300
    })
    vi.spyOn(notifyApi, 'list').mockResolvedValue({
      channels: [],
      kinds: []
    })
  })

  afterEach(() => {
    const { state, locale, clearAllPageCaches } = mod
    state.accounts = prevAccounts
    state.accountFilter.clear()
    prevAccountFilter.forEach(id => state.accountFilter.add(id))
    state.regionFilter.clear()
    prevRegionFilter.forEach(r => state.regionFilter.add(r))
    state.drawer = prevDrawer
    locale.value = prevLocale
    clearAllPageCaches()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function mountCapacity() {
    const { createApp, routerKey, CapacityView } = mod
    const host = new FakeElement('DIV')
    const app = createApp(CapacityView)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} })
    app.mount(host as unknown as Element)
    return { host, app }
  }

  it('直接平铺展示多账号×多订阅区域卡片（无下拉盲选），且零裸 Unicode 图标与零 scoped :global', async () => {
    const src = readFileSync(capacityViewPath, 'utf8')
    expect(src).not.toContain('SelectMenu')
    expect(/<select[\s>]/i.test(src)).toBe(false)
    expect(/[✓✔✕✗○●›↗ℹ⬡⚠▴▾▸▼▶⌃⌄🔒◉◡⧉⋯▤▣◷¤]/.test(src)).toBe(false)
    for (const match of src.matchAll(/<style\b[^>]*\bscoped\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      const css = (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
      expect(/:global\([^)]+\)\s+/.test(css)).toBe(false)
    }

    const { host, app } = mountCapacity()
    await flushAsync()

    const cards = host.querySelectorAll('[data-region-card]')
    expect(cards.length).toBe(4)
    expect(host.querySelector('[data-region-card="acc-osk:ap-osaka-1"]')).not.toBeNull()
    expect(host.querySelector('[data-region-card="acc-osk:ap-tokyo-1"]')).not.toBeNull()
    expect(host.querySelector('[data-region-card="acc-tyo:ap-tokyo-1"]')).not.toBeNull()
    expect(host.querySelector('[data-region-card="acc-fra:eu-frankfurt-1"]')).not.toBeNull()

    expect(host.querySelector('[data-region-card="acc-osk:ap-osaka-1"] .cap-home-tag')).not.toBeNull()
    expect(host.querySelector('[data-region-card="acc-osk:ap-tokyo-1"] .cap-home-tag')).toBeNull()

    app.unmount()
  })

  it('切 E2.1.Micro 隐藏 OCPU/内存并展示固定规格胶囊；快捷预设同步更新参数', async () => {
    const { nextTick, capApi } = mod
    const { host, app } = mountCapacity()
    await flushAsync()

    expect(host.querySelector('[data-capacity-ocpu-field]')).not.toBeNull()
    expect(host.querySelector('[data-capacity-mem-field]')).not.toBeNull()
    expect(host.querySelector('[data-fixed-spec-pill]')).toBeNull()

    // 点击 OCPU 快捷预设 [4] -> OCPU=4, 内存联动 24
    host.querySelector('[data-ocpu-preset="4"]')!.dispatchEvent(clickEvent())
    await nextTick()
    const ocpuEl = host.querySelector('[data-capacity-ocpu-input]') as any
    const memEl = host.querySelector('[data-capacity-mem-input]') as any
    expect(String(ocpuEl?.value ?? ocpuEl?.getAttribute('value'))).toBe('4')
    expect(String(memEl?.value ?? memEl?.getAttribute('value'))).toBe('24')
    expect(host.textContent).toContain('VM.Standard.A1.Flex (4C / 24G)')

    // 点击内存快捷预设 [6] -> 内存更新为 6
    host.querySelector('[data-mem-preset="6"]')!.dispatchEvent(clickEvent())
    await nextTick()
    expect(String(memEl?.value ?? memEl?.getAttribute('value'))).toBe('6')
    expect(host.textContent).toContain('VM.Standard.A1.Flex (4C / 6G)')

    // 切换至 E2.1.Micro (AMD) -> 隐藏 OCPU/内存，展示固定规格胶囊
    host.querySelector('[data-shape-option="VM.Standard.E2.1.Micro"]')!.dispatchEvent(clickEvent())
    await nextTick()
    expect(host.querySelector('[data-capacity-ocpu-field]')).toBeNull()
    expect(host.querySelector('[data-capacity-mem-field]')).toBeNull()
    expect(host.querySelector('[data-fixed-spec-pill]')).not.toBeNull()

    // 探测 E2.1.Micro 时不传 ocpus/memoryGb
    const probeSpy = vi.spyOn(capApi, 'probe').mockResolvedValue({
      region: 'ap-osaka-1',
      shape: 'VM.Standard.E2.1.Micro',
      results: [{
        availabilityDomain: 'kPqw:AP-OSAKA-1-AD-1',
        short: 'AD-1',
        status: 'AVAILABLE',
        statusText: '有容量',
        availableCount: 2
      }],
      notice: 'ok'
    })
    host.querySelector('[data-probe-card="acc-osk:ap-osaka-1"]')!.dispatchEvent(clickEvent())
    await flushAsync()
    expect(probeSpy).toHaveBeenCalledWith({
      accountId: 'acc-osk',
      region: 'ap-osaka-1',
      shape: 'VM.Standard.E2.1.Micro',
      ocpus: undefined,
      memoryGb: undefined
    })

    app.unmount()
  })

  it('快速筛选具备 180ms 防抖过滤能力并保护中文 IME 输入态', async () => {
    const { nextTick } = mod
    const { host, app } = mountCapacity()
    await flushAsync()

    vi.useFakeTimers()
    expect(host.querySelectorAll('[data-region-card]').length).toBe(4)

    const searchInput = host.querySelector('[data-capacity-search-input]') as any
    expect(searchInput).not.toBeNull()

    // 输入关键词：100ms 时仍未触发过滤，满 180ms 后精准过滤到法兰克福卡片
    searchInput.value = 'frankfurt'
    searchInput.dispatchEvent(inputEvent(searchInput))
    await nextTick()
    await vi.advanceTimersByTimeAsync(100)
    await nextTick()
    expect(host.querySelectorAll('[data-region-card]').length).toBe(4)

    await vi.advanceTimersByTimeAsync(100)
    await nextTick()
    const filtered = host.querySelectorAll('[data-region-card]')
    expect(filtered.length).toBe(1)
    expect(filtered[0]?.getAttribute('data-region-card')).toBe('acc-fra:eu-frankfurt-1')

    // 清空时零延迟立即恢复全部 4 张卡片
    searchInput.value = ''
    searchInput.dispatchEvent(inputEvent(searchInput))
    await nextTick()
    expect(host.querySelectorAll('[data-region-card]').length).toBe(4)

    // 中文 IME 组字态保护：compositionstart 后即使超过 200ms 也不触发误过滤，compositionend 后再按 180ms 防抖生效
    searchInput.dispatchEvent({ type: 'compositionstart', target: searchInput })
    searchInput.value = '大阪'
    searchInput.dispatchEvent(inputEvent(searchInput))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(host.querySelectorAll('[data-region-card]').length).toBe(4)

    searchInput.dispatchEvent({ type: 'compositionend', target: searchInput })
    await nextTick()
    await vi.advanceTimersByTimeAsync(200)
    await nextTick()
    expect(host.querySelectorAll('[data-region-card]').length).toBe(2)

    app.unmount()
  })

  it('Step 01 与 Step 02 折叠头支持独立平滑切换 aria-expanded 与 inert', async () => {
    const { nextTick } = mod
    const { host, app } = mountCapacity()
    await flushAsync()

    const step1Btn = host.querySelector('[data-step-toggle="1"]')!
    const step2Btn = host.querySelector('[data-step-toggle="2"]')!
    const step1Fold = host.querySelector('#cap-step1-fold')!
    const step2Fold = host.querySelector('#cap-step2-fold')!

    expect(step1Btn.getAttribute('aria-expanded')).toBe('true')
    expect(step2Btn.getAttribute('aria-expanded')).toBe('true')
    expect(step1Fold.classList.contains('is-open')).toBe(true)
    expect(step2Fold.classList.contains('is-open')).toBe(true)

    step1Btn.dispatchEvent(clickEvent())
    await nextTick()
    expect(step1Btn.getAttribute('aria-expanded')).toBe('false')
    expect(step1Fold.classList.contains('is-open')).toBe(false)
    expect(step1Fold.inert).toBe(true)

    step2Btn.dispatchEvent(clickEvent())
    await nextTick()
    expect(step2Btn.getAttribute('aria-expanded')).toBe('false')
    expect(step2Fold.classList.contains('is-open')).toBe(false)
    expect(step2Fold.inert).toBe(true)

    step1Btn.dispatchEvent(clickEvent())
    await nextTick()
    expect(step1Btn.getAttribute('aria-expanded')).toBe('true')
    expect(step1Fold.classList.contains('is-open')).toBe(true)
    expect(step1Fold.inert).toBe(false)

    app.unmount()
  })

  it('单卡探测单飞防重，且触发 429 时沿用 L1 缓存展示琥珀色冷却徽标而不标红账号异常', async () => {
    const { nextTick, capApi, ApiError, state } = mod
    let resolveProbe!: (v: any) => void
    const probeSpy = vi.spyOn(capApi, 'probe').mockImplementationOnce(
      () => new Promise(resolve => { resolveProbe = resolve })
    )

    const { host, app } = mountCapacity()
    await flushAsync()

    const oskCardSel = '[data-region-card="acc-osk:ap-osaka-1"]'
    const probeBtn = host.querySelector('[data-probe-card="acc-osk:ap-osaka-1"]')!

    // 连续点击两次仅允许发 1 次请求（单飞防重）
    probeBtn.dispatchEvent(clickEvent())
    await nextTick()
    expect(probeBtn.disabled).toBe(true)
    probeBtn.dispatchEvent(clickEvent())
    await nextTick()
    expect(probeSpy).toHaveBeenCalledTimes(1)

    // 首次探测成功：返回 AVAILABLE 并写入 L1 缓存
    resolveProbe({
      region: 'ap-osaka-1',
      shape: 'VM.Standard.A1.Flex',
      results: [{
        availabilityDomain: 'kPqw:AP-OSAKA-1-AD-1',
        short: 'AD-1',
        status: 'AVAILABLE',
        statusText: '有容量',
        availableCount: 3
      }],
      notice: 'ok'
    })
    await flushAsync()

    const oskCard = host.querySelector(oskCardSel)!
    expect(oskCard.textContent).toContain('有容量')
    expect(oskCard.textContent).toContain('可用 3')
    expect(oskCard.querySelector('[data-capacity-hunt-btn]')).not.toBeNull()

    // 再次探测触发 OCI 429 限流 -> 保留既有缓存的「有容量」同时显示琥珀色 429 冷却徽标，按钮进入冷却禁用
    probeSpy.mockRejectedValueOnce(new ApiError(429, {
      code: 'TooManyRequests',
      ociCode: 'TooManyRequests',
      ociStatus: 429,
      message: 'TooManyRequests retry after 40s'
    }))

    host.querySelector('[data-probe-card="acc-osk:ap-osaka-1"]')!.dispatchEvent(clickEvent())
    await flushAsync()

    const coolBadge = oskCard.querySelector('[data-cooldown-badge]')
    expect(coolBadge).not.toBeNull()
    expect(coolBadge!.textContent).toContain('429 冷却')
    expect(coolBadge!.textContent).toContain('沿用缓存')
    expect(oskCard.textContent).toContain('有容量')
    expect(oskCard.querySelector('[role="alert"]')).toBeNull()
    expect(state.accounts[0]?.status).toBe('ok')
    expect(host.querySelector('[data-probe-card="acc-osk:ap-osaka-1"]')!.disabled).toBe(true)
    expect(host.querySelector('[data-step1-cooldown-chip]')?.textContent).toContain('1 处 429 冷却')

    // 点击「去抢机」自动带入账号、区域、AD 与规格
    oskCard.querySelector('[data-capacity-hunt-btn]')!.dispatchEvent(clickEvent())
    await nextTick()
    expect(state.drawer).toEqual({
      kind: 'create-instance',
      defaultMode: 'hunt',
      accountId: 'acc-osk',
      region: 'ap-osaka-1',
      hunt: {
        accountId: 'acc-osk',
        region: 'ap-osaka-1',
        ad: 'kPqw:AP-OSAKA-1-AD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 2,
        memoryGb: 12
      }
    })

    app.unmount()
  })
})

describe('Track 2 QA 清零门禁：DangerConfirmModal、BottomStack 底部锚定、字号/热区/WebKit/Stitch 规范', () => {
  let prevConfirm: any
  let prevToast: any
  let prevDelay: number
  let prevLocale: string

  beforeEach(() => {
    const { state, locale } = mod
    prevConfirm = state.confirm
    prevToast = state.toast
    prevDelay = state.options.adminActionDelaySecs
    prevLocale = locale.value
    locale.value = 'zh-CN'
    state.confirm = null
    state.toast = null
    state.options.adminActionDelaySecs = 10
    document.body.children = []
  })

  afterEach(() => {
    const { state, locale } = mod
    state.confirm = prevConfirm
    state.toast = prevToast
    state.options.adminActionDelaySecs = prevDelay
    locale.value = prevLocale
    document.body.children = []
    vi.restoreAllMocks()
  })

  it('T2-P2-2: DangerConfirmModal 对 undoable:false 展示精准中性立即执行文案，不误报全局延迟撤回为 0 秒', async () => {
    const { createApp, nextTick, DangerConfirmModal, state, locale } = mod
    const host = new FakeElement('DIV')
    const app = createApp(DangerConfirmModal)
    app.mount(host as unknown as Element)

    // 1. 全局延迟为 10s，但当前操作显式 undoable: false -> 中性提示不进入延迟撤回队列，绝不误报「延迟撤回为 0 秒」
    state.options.adminActionDelaySecs = 10
    state.confirm = {
      level: 2,
      title: '开启 IPv6',
      body: '将为该网卡分配公网 IPv6 地址。',
      okLabel: '确认开启',
      undoable: false,
      onConfirm: () => {}
    }
    await nextTick()
    const bodyZh = document.body.textContent
    expect(bodyZh).toContain('该操作确认后将立即执行（不进入延迟撤回队列）')
    expect(bodyZh).not.toContain('当前延迟撤回为 0 秒')

    // 英文态同样区分
    locale.value = 'en'
    await nextTick()
    const bodyEn = document.body.textContent
    expect(bodyEn).toContain('does not enter the delayed undo queue')
    expect(bodyEn).not.toContain('undo delay is 0s')

    // 2. 全局延迟确为 0s 且 undoable 未禁用 -> 准确提示延迟撤回为 0 秒
    locale.value = 'zh-CN'
    state.options.adminActionDelaySecs = 0
    state.confirm = {
      level: 2,
      title: '删除规则',
      body: '将移除所选安全列表规则。',
      okLabel: '确认删除',
      onConfirm: () => {}
    }
    await nextTick()
    expect(document.body.textContent).toContain('当前延迟撤回为 0 秒，执行后不可撤回')

    // 3. 全局延迟为 10s 且 undoable 未禁用 -> 提示 10 秒延迟撤回窗口
    state.options.adminActionDelaySecs = 10
    await nextTick()
    expect(document.body.textContent).toContain('10 秒全局延迟撤回窗口')

    state.confirm = null
    await nextTick()
    app.unmount()
  })

  it('T2-P1-4: BottomStack 弹窗态（has-modal）锚定视口右下角底部，杜绝 top:64px 撞击弹窗关闭钮 ×', async () => {
    const { createApp, defineComponent, h, nextTick, ref, BottomStack, useOverlayStack, overlayLockCount, state } = mod

    const bsSrc = readFileSync(bottomStackPath, 'utf8')
    expect(bsSrc).not.toMatch(/\.toast-stack\.has-modal\s*\{[^}]*top:\s*64px/)
    expect(bsSrc).toMatch(/\.toast-stack\.has-modal\s*\{[\s\S]*top:\s*auto;[\s\S]*bottom:\s*calc\(max\(20px/)
    expect(bsSrc).toMatch(/@media\s*\(min-width:\s*1024px\)[\s\S]*\.toast-stack\.has-modal\s*\{[\s\S]*right:\s*max\(16px[\s\S]*max-width:\s*200px/)
    expect(bsSrc).toMatch(/@media\s*\(min-width:\s*1420px\)[\s\S]*\.toast-stack\.has-modal\s*\{[\s\S]*right:\s*max\(20px[\s\S]*max-width:\s*272px/)
    // 几何不重叠数学核验：
    // - 1280×800 下 lg(840px) 弹窗右缘 1060px，Toast 位于 [1064, 1264]（0px 重叠弹窗关闭钮 × 与底栏主按钮）
    // - 1440×900 下 lg(840px) 弹窗右缘 1140px，Toast 位于 [1148, 1420]（0px 重叠弹窗关闭钮 × 与底栏主按钮）
    expect(1280 - 16 - 200).toBeGreaterThan((1280 + 840) / 2)
    expect(1440 - 20 - 272).toBeGreaterThan((1440 + 840) / 2)

    const modalOpen = ref(false)
    const Harness = defineComponent({
      setup() {
        useOverlayStack({ active: modalOpen, onEscape: () => { modalOpen.value = false }, lockBackground: true })
        return () => h(BottomStack)
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_: any, { slots }: any) { return () => h('a', {}, slots.default?.()) }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    state.toast = { tone: 'success', title: 'osa-pure-v4-02 已分配 IPv6', body: '已就绪' }
    modalOpen.value = true
    await nextTick()

    expect(overlayLockCount.value).toBeGreaterThan(0)
    const stackEl = document.body.querySelector('[data-toast-stack]')
    expect(stackEl).not.toBeNull()
    expect(stackEl!.classList.contains('has-modal')).toBe(true)
    expect(stackEl!.getAttribute('data-toast-anchor')).toBe('bottom-right')

    modalOpen.value = false
    state.toast = null
    await nextTick()
    app.unmount()
  })

  it('R2-P2-1: xl/lg 宽弹窗打开时 BottomStack 在窄桌面退入底部居中紧凑胶囊且 >=1420px 保持 204px 右外缘，彻底零压边', async () => {
    const { createApp, defineComponent, h, nextTick, ref, BottomStack, useOverlayStack, hasLgModalOpen, hasXlModalOpen, state } = mod

    const bsSrc = readFileSync(bottomStackPath, 'utf8')
    const modalSrc = readFileSync(path.join(webDir, 'src/components/cfsmx/ModalDialog.vue'), 'utf8')

    // 1024–1419px xl 弹窗 & 1024–1271px lg 弹窗均留出 48px 底部居中安全带 + 紧凑单行胶囊
    expect(modalSrc).toMatch(/@media\s*\(min-width:\s*1024px\)\s*and\s*\(max-width:\s*1419px\)[\s\S]*\[data-size="xl"\][\s\S]*calc\(100dvh - 96px\)/)
    expect(modalSrc).toMatch(/@media\s*\(min-width:\s*1024px\)\s*and\s*\(max-width:\s*1271px\)[\s\S]*\[data-size="lg"\][\s\S]*calc\(100dvh - 96px\)/)
    expect(bsSrc).toMatch(/\.toast-stack\.has-modal\.has-xl-modal\.is-compact-xl-toast\s*\{[\s\S]*left:\s*50%;[\s\S]*transform:\s*translateX\(-50%\)/)
    expect(bsSrc).toMatch(/\.toast-stack\.has-modal\.has-lg-modal\.is-compact-lg-toast\s*\{[\s\S]*left:\s*50%;[\s\S]*transform:\s*translateX\(-50%\)/)
    expect(bsSrc).toMatch(/@media\s*\(min-width:\s*1420px\)[\s\S]*\.toast-stack\.has-modal\.has-xl-modal\s*\{[\s\S]*right:\s*max\(16px[\s\S]*max-width:\s*204px/)
    // 数学不重叠核验：
    // - 1440×900 下 xl(980px) 弹窗右缘 1210px，Toast 位于 [1220, 1424]（10px 净空）
    // - 1280×800 下 xl 弹窗高 704px（底部 752px），34px 紧凑胶囊位于 bottom:6px -> [760, 794]（8px 净空）
    expect(1440 - 16 - 204).toBeGreaterThan((1440 + 980) / 2)
    expect(800 - 6 - 34).toBeGreaterThan((800 + Math.min(800 * 0.88, 800 - 96)) / 2)

    const xlOpen = ref(false)
    const lgOpen = ref(false)
    const Harness = defineComponent({
      setup() {
        useOverlayStack({ active: xlOpen, dialogSize: () => 'xl', onEscape: () => { xlOpen.value = false }, lockBackground: true })
        useOverlayStack({ active: lgOpen, dialogSize: () => 'lg', onEscape: () => { lgOpen.value = false }, lockBackground: true })
        return () => h(BottomStack)
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_: any, { slots }: any) { return () => h('a', {}, slots.default?.()) }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    state.toast = { tone: 'success', title: 'osa-pure-v4-02 已分配 IPv6', body: '2001:db8:••••' }
    xlOpen.value = true
    await nextTick()

    expect(hasXlModalOpen.value).toBe(true)
    const stackEl = document.body.querySelector('[data-toast-stack]')!
    expect(stackEl.classList.contains('has-xl-modal')).toBe(true)
    expect(stackEl.classList.contains('is-compact-xl-toast')).toBe(true)
    expect(stackEl.getAttribute('data-toast-xl-compact')).toBe('true')

    // 切换为仅 lg 弹窗打开
    xlOpen.value = false
    lgOpen.value = true
    await nextTick()
    expect(hasXlModalOpen.value).toBe(false)
    expect(hasLgModalOpen.value).toBe(true)
    expect(stackEl.classList.contains('has-lg-modal')).toBe(true)
    expect(stackEl.classList.contains('is-compact-lg-toast')).toBe(true)

    // 含命令复制框的 Toast 自动退回常规卡片（保留完整命令按钮）
    state.toast = { tone: 'success', title: '已分配 IPv6', command: 'sudo dhclient -6' }
    await nextTick()
    expect(stackEl.classList.contains('has-lg-modal')).toBe(true)
    expect(stackEl.classList.contains('is-compact-lg-toast')).toBe(false)

    lgOpen.value = false
    state.toast = null
    await nextTick()
    expect(hasXlModalOpen.value).toBe(false)
    expect(hasLgModalOpen.value).toBe(false)
    app.unmount()
  })

  it('T2-P1-5 / P2-1 / P2-3 / P2-4 / P3-1 / T1-P3-5: 移动 44px 热区、1099px 断点、WebKit 微调隐藏、>=12px 字号、StateBadge 与 Stitch 清理', () => {
    const capSrc = readFileSync(capacityViewPath, 'utf8')
    const topSrc = readFileSync(topBarPath, 'utf8')
    const badgeSrc = readFileSync(stateBadgePath, 'utf8')
    const stitchSrc = readFileSync(stitchHtmlPath, 'utf8')
    const dangerSrc = readFileSync(dangerModalPath, 'utf8')

    // T2-P2-4: CapacityView 与 AppTopBar 零 <12px font-size
    expect(/font-size:\s*1[01](?:\.\d+)?px/.test(capSrc)).toBe(false)
    expect(/font-size:\s*1[01](?:\.\d+)?px/.test(topSrc)).toBe(false)

    // T2-P2-3: WebKit 数字框隐藏原生微调箭头
    expect(capSrc).toMatch(/appearance:\s*textfield/)
    expect(capSrc).toMatch(/::-webkit-inner-spin-button/)

    // T2-P1-5: 移动/粗指针 44×44px 触控热区覆盖 10 枚自绘按钮
    expect(capSrc).toMatch(/@media\s*\(max-width:\s*767px\),\s*\(pointer:\s*coarse\)[\s\S]*\.cap-preset-chip\s*\{[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px;/)
    expect(capSrc).toMatch(/@media\s*\(max-width:\s*767px\),\s*\(pointer:\s*coarse\)[\s\S]*\.cap-shape-seg__opt\s*\{[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px;/)
    expect(capSrc).toMatch(/@media\s*\(max-width:\s*767px\),\s*\(pointer:\s*coarse\)[\s\S]*\.cap-notice__more-btn\s*\{[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px;/)
    expect(capSrc).toMatch(/@media\s*\(max-width:\s*767px\),\s*\(pointer:\s*coarse\)[\s\S]*\.cap-notice__notify\s*\{[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px;/)

    // T2-P1-2 & T2-P2-1: 1099px 单列卡片与监控行防裁切断点
    expect(capSrc).toMatch(/@media\s*\(max-width:\s*1099px\)[\s\S]*\.cap-matrix-grid\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(capSrc).toMatch(/@media\s*\(max-width:\s*1099px\)[\s\S]*\.cap-watch-row\s*\{[\s\S]*flex-wrap:\s*wrap/)

    // T2-P2-2: DangerConfirmModal 独立分支判断 undoable === false
    expect(dangerSrc).toMatch(/if\s*\(req\.value\?\.undoable\s*===\s*false\)/)

    // T2-P3-1: StateBadge 使用 --ease-out 消除 --ease-spring Advisory
    expect(badgeSrc).toContain('--ease-out')
    expect(badgeSrc).not.toContain('ease-spring')

    // T1-P3-5: Stitch 参考 HTML 无重复 Material Symbols <link> 且顶部标注离线设计参考稿
    const materialLinks = stitchSrc.match(/Material\+Symbols\+Outlined/g) ?? []
    expect(materialLinks.length).toBe(1)
    expect(stitchSrc).toContain('离线设计参考稿')

    // Live Fix #4: 工作台分组与平铺表公网 IP 列默认宽 >=180px 且最小宽 >=170px，确保脱敏态 v6 2001:0db8:•••• 完整显示 4 枚脱敏点
    const wbSrc = readFileSync(workbenchPath, 'utf8')
    const ipCols = [...wbSrc.matchAll(/key:\s*'ip'[^}]*defaultWidth:\s*(\d+)[^}]*minWidth:\s*(\d+)/g)]
    expect(ipCols.length).toBe(2)
    for (const m of ipCols) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(180)
      expect(Number(m[2])).toBeGreaterThanOrEqual(170)
    }
  })

  it('Live Fix #1: DrawerHost 跨路由/子标签切换自动关闭弹窗并清零 overlayLockCount，同页筛选变更不误关', async () => {
    const { createApp, defineComponent, h, nextTick, reactive, routeLocationKey, DrawerHost, ModalDialog, overlayLockCount, state } = mod

    const route = reactive({ path: '/', query: {} as Record<string, string> })
    const Harness = defineComponent({
      setup() {
        return () => h('div', [
          h(DrawerHost),
          state.drawer
            ? h(ModalDialog, { title: 'Route Auto-Close Probe', onClose: () => { state.drawer = null } })
            : null
        ])
      }
    })

    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_: any, { slots }: any) { return () => h('a', {}, slots.default?.()) }
    }))
    app.provide(routeLocationKey, route)
    app.mount(host as unknown as Element)
    await nextTick()

    // 1. 打开弹窗 -> 真实 ModalDialog 挂载并将 overlayLockCount 置 1
    state.drawer = { kind: 'instance', id: 'inst-route-guard-1' }
    await nextTick()
    expect(state.drawer).not.toBeNull()
    expect(overlayLockCount.value).toBe(1)

    // 2. 同页内筛选参数变更（view=flat / page=2）不误关弹窗
    route.query = { view: 'flat', page: '2' }
    await nextTick()
    expect(state.drawer).not.toBeNull()
    expect(overlayLockCount.value).toBe(1)

    // 3. 跨路由切换（/ -> /tasks?tab=capacity）-> 同步自动关闭弹窗并清零滚动锁
    route.path = '/tasks'
    route.query = { tab: 'capacity' }
    await nextTick()
    expect(state.drawer).toBeNull()
    expect(overlayLockCount.value).toBe(0)

    // 4. 同路径下切主子标签（tab=capacity -> tab=hunt）同样自动关闭弹窗并清零滚动锁
    state.drawer = { kind: 'account', id: 'acc-route-guard-1' }
    await nextTick()
    expect(overlayLockCount.value).toBe(1)
    route.query = { tab: 'hunt' }
    await nextTick()
    expect(state.drawer).toBeNull()
    expect(overlayLockCount.value).toBe(0)

    // 5. flush: 'sync' 保护：模拟 router.push().then(() => openDrawer(...)) 路由变更后立即开新窗不被误杀
    state.drawer = { kind: 'account', id: 'acc-old' }
    await nextTick()
    route.path = '/instances'
    route.query = {}
    state.drawer = { kind: 'instance', id: 'inst-new' }
    await nextTick()
    expect(state.drawer).toEqual({ kind: 'instance', id: 'inst-new' })
    expect(overlayLockCount.value).toBe(1)

    state.drawer = null
    await nextTick()
    expect(overlayLockCount.value).toBe(0)
    app.unmount()
  })

  it('Live Fix #2 (前端): JobsView 对 running 任务展示「终止 / 清理」按钮，经 undoable:false 二次确认后调用 cancel 并归零顶栏角标', async () => {
    const { createApp, nextTick, routerKey, JobsView, DangerConfirmModal, jobsApi, activeJobCount, state } = mod

    const prevJobs = state.jobs
    const prevJobsLoaded = state.jobsLoaded
    try {
      state.jobsLoaded = true
      state.jobs = [{
        id: 'job-zombie-1',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6（僵尸任务）',
        status: 'running',
        progress: 40,
        steps: [],
        createdAt: new Date(Date.now() - 1200_000).toISOString(),
        startedAt: new Date(Date.now() - 1200_000).toISOString()
      }]
      expect(activeJobCount.value).toBe(1)

      const cancelSpy = vi.spyOn(jobsApi, 'cancel').mockResolvedValue({
        ok: true,
        job: {
          ...state.jobs[0],
          status: 'canceled',
          summary: '已由管理员手动终止',
          finishedAt: new Date().toISOString()
        }
      })
      vi.spyOn(jobsApi, 'list').mockResolvedValue({
        jobs: [{
          ...state.jobs[0],
          status: 'canceled',
          summary: '已由管理员手动终止',
          finishedAt: new Date().toISOString()
        }]
      })

      const jobsHost = new FakeElement('DIV')
      const jobsApp = createApp(JobsView)
      jobsApp.provide(routerKey, { push: async () => {}, replace: async () => {} })
      jobsApp.mount(jobsHost as unknown as Element)

      const modalHost = new FakeElement('DIV')
      const modalApp = createApp(DangerConfirmModal)
      modalApp.mount(modalHost as unknown as Element)
      await nextTick()

      const termBtn = jobsHost.querySelector('[data-job-terminate]')
      expect(termBtn).not.toBeNull()
      termBtn!.dispatchEvent(clickEvent())
      await nextTick()

      // 验证确认框显式 undoable: false，不误报 10 秒延迟撤回
      expect(state.confirm?.undoable).toBe(false)
      expect(document.body.textContent).toContain('该操作确认后将立即执行（不进入延迟撤回队列）')

      const okBtn = document.body.querySelector('footer .btn--warning') ?? document.body.querySelector('footer .btn--primary')
      expect(okBtn).not.toBeNull()
      okBtn!.dispatchEvent(clickEvent())
      await flushAsync()

      expect(cancelSpy).toHaveBeenCalledTimes(1)
      expect(cancelSpy).toHaveBeenCalledWith('job-zombie-1')
      expect(activeJobCount.value).toBe(0)

      jobsApp.unmount()
      modalApp.unmount()
    } finally {
      state.jobs = prevJobs
      state.jobsLoaded = prevJobsLoaded
    }
  })
})
