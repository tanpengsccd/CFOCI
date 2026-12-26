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

const webRequire = createRequire(path.join(webDir, 'package.json'))
const { build } = webRequire('esbuild') as typeof import('esbuild')
const { compileScript, compileTemplate, parse } = webRequire('@vue/compiler-sfc') as {
  parse: (src: string, opts: { filename: string }) => { descriptor: any }
  compileScript: (desc: any, opts: { id: string }) => { content: string; bindings?: any }
  compileTemplate: (opts: any) => { code: string }
}

let tmpDir = ''
let mod: any = null

async function loadClientHarness() {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cfoci-cap-top-v3-'))
  const entryPath = path.join(tmpDir, 'entry.ts')
  const outPath = path.join(tmpDir, 'harness.mjs')

  writeFileSync(
    entryPath,
    `export { createApp, defineComponent, h, nextTick } from 'vue'
export { routeLocationKey, routerKey } from 'vue-router'
export { default as AppTopBar } from '@/components/AppTopBar.vue'
export { default as CapacityView } from '@/views/CapacityView.vue'
export { ApiError, capacity as capApi, notifications as notifyApi } from '@/api'
export { clearAllPageCaches } from '@/composables/usePageCache'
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
  mod = await loadClientHarness()
}, 20_000)

afterAll(() => {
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
