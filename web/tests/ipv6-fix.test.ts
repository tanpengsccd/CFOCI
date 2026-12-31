/**
 * Wave A IPv6 全链路前端回归测试（严禁绕过弹窗直接调 onConfirm）：
 * - P0-1：真实挂载 DangerConfirmModal + InstanceNetworkTab，通过确认弹窗点击触发 addIpv6，
 *         断言 undoable: false、0ms 立即发出 POST、BottomStack 零 10s 倒计时、单飞锁防连点、
 *         detailLoading 刷新不吞掉 .ipv6-banner；
 * - P0-2：AccountWorkbenchView（分组桌面 / 平铺桌面 / 移动端卡片）与 InstanceOverviewTab 完整渲染 inst.ipv6 与隐私脱敏；
 * - P0-3：HTTP 202 + WS instance.network + WS job.updated 连续触发合并为 1 次 detail 请求；
 *         ipv6Degraded 降级态温和提示且绝不误报「未启用」；
 * - P2-1：JobsView 渲染 IPv6 结构化 steps / stepLabel / ociCode / ociMessage / partialProgress / osHint / warnings。
 */
import './setup-env'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { build, type Plugin } from 'esbuild'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FakeElement } from './setup-env'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')

interface LoadedTestHarness {
  vue: typeof import('vue')
  vueRouter: typeof import('vue-router')
  state: any
  useBottomStack: () => { undoState: { tasks: any[] }; tasks: { value: any[] }; hasUndoTasks: { value: boolean } }
  clearAllUndoTasks: () => void
  applyEvent: (ev: any) => void
  trackJob: (job: any, opts?: any) => void
  finishJob: (job: any) => void
  clearJobCallbacks: () => void
  setLocale: (l: 'zh-CN' | 'en') => void
  clearAllPageCaches: () => void
  instancesApi: any
  workspaceApi: any
  invalidateInstanceDetailCache: (id?: string) => void
  resetInstanceDetailCoalesceForTesting: () => void
  useInstanceDetail: (getId: () => string) => any
  InstanceNetworkTab: any
  InstanceOverviewTab: any
  DangerConfirmModal: any
  AccountWorkbenchView: any
  JobsView: any
}

let tmpDir = ''
let H!: LoadedTestHarness

function makeVueSfcPlugin(): Plugin {
  return {
    name: 'vue-sfc-client-loader',
    setup(b) {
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

      b.onLoad({ filter: /\.vue$/ }, (args) => {
        const source = readFileSync(args.path, 'utf8')
        const { descriptor } = parse(source, { filename: args.path })
        const id = path.basename(args.path).replace(/[^a-zA-Z0-9]/g, '_')
        const hasScript = !!(descriptor.script || descriptor.scriptSetup)
        let scriptCode = 'const _sfc_main = {}\n'
        let bindingMetadata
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
}

function makeClickEvent() {
  return {
    type: 'click',
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {}
  }
}

async function flushMicrotasks(ms = 20) {
  await new Promise(resolve => setTimeout(resolve, ms))
  await H.vue.nextTick()
}

function setViewportWidth(width: number) {
  ;(window as any).requestAnimationFrame = (cb: () => void) => {
    cb()
    return 1
  }
  ;(window as any).innerWidth = width
  window.dispatchEvent({ type: 'resize' } as Event)
}

function mountComponent(component: any, props?: Record<string, unknown>, extraProvides?: Array<[any, any]>) {
  const host = new FakeElement('DIV')
  const app = H.vue.createApp(component, props)
  const providedKeys = new Set((extraProvides ?? []).map(([k]) => k))
  if (!providedKeys.has(H.vueRouter.routerKey)) {
    app.provide(H.vueRouter.routerKey, { push: async () => {}, replace: async () => {} } as never)
  }
  if (extraProvides) {
    for (const [k, v] of extraProvides) app.provide(k, v)
  }
  app.mount(host as unknown as Element)
  return { host, app }
}

function resetStoreState() {
  H.state.confirm = null
  H.state.toast = null
  H.state.privacyMode = false
  H.state.options.adminActionDelaySecs = 10
  H.state.jobs = []
  H.state.jobsLoaded = true
  H.state.instances = []
  H.state.accounts = []
  H.state.accountFilter.clear()
  H.state.regionFilter.clear()
  H.state.selection.clear()
  H.state.networkChanged = { id: '', at: 0 }
  H.clearAllUndoTasks()
  H.clearJobCallbacks()
  H.clearAllPageCaches()
  H.resetInstanceDetailCoalesceForTesting()
  document.body.children = []
}

describe('CFOCI Wave A IPv6 前端全链路回归门禁（P0-1 / P0-2 / P0-3 / P2-1）', () => {
  beforeAll(async () => {
    // 补全 CSS Transition 所需的零耗时计算属性与 ownerDocument（含 forceReflow），确保真实 <Transition> 在 Node DOM shim 中无错进退场
    if (!('ownerDocument' in FakeElement.prototype)) {
      Object.defineProperty(FakeElement.prototype, 'ownerDocument', {
        get: () => document,
        configurable: true
      })
    }
    ;(document.body as any).offsetHeight = 900
    const origGetComputedStyle = (window as any).getComputedStyle
    const patchedGetComputedStyle = (el: any) => ({
      ...(origGetComputedStyle ? origGetComputedStyle(el) : { display: 'block', visibility: 'visible' }),
      transitionDelay: '0s',
      transitionDuration: '0s',
      animationDelay: '0s',
      animationDuration: '0s',
      transitionProperty: 'none'
    })
    ;(window as any).getComputedStyle = patchedGetComputedStyle
    ;(globalThis as any).getComputedStyle = patchedGetComputedStyle

    tmpDir = mkdtempSync(path.join(tmpdir(), 'cfoci-ipv6-fix-test-'))
    const entryFile = path.join(tmpDir, 'harness-entry.ts')
    const outFile = path.join(tmpDir, 'harness-bundle.mjs')
    writeFileSync(
      entryFile,
      `export * as vue from 'vue'
export * as vueRouter from 'vue-router'
export { state } from '@/store/state'
export { useBottomStack, clearAllUndoTasks } from '@/store/bottomStack'
export { applyEvent } from '@/store/events'
export { trackJob, finishJob, clearJobCallbacks } from '@/store/jobs'
export { setLocale } from '@/i18n'
export { clearAllPageCaches } from '@/composables/usePageCache'
export {
  instances as instancesApi,
  workspace as workspaceApi,
  invalidateInstanceDetailCache,
  resetInstanceDetailCoalesceForTesting
} from '@/api'
export { useInstanceDetail } from '@/features/instance-detail/useInstanceDetail'
export { default as InstanceNetworkTab } from '@/features/instance-detail/InstanceNetworkTab.vue'
export { default as InstanceOverviewTab } from '@/features/instance-detail/InstanceOverviewTab.vue'
export { default as DangerConfirmModal } from '@/components/cfsmx/DangerConfirmModal.vue'
export { default as AccountWorkbenchView } from '@/views/AccountWorkbenchView.vue'
export { default as JobsView } from '@/views/JobsView.vue'
`,
      'utf8'
    )

    await build({
      entryPoints: [entryFile],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      absWorkingDir: webDir,
      tsconfig: path.join(webDir, 'tsconfig.json'),
      nodePaths: [path.join(webDir, 'node_modules')],
      external: ['node:*'],
      plugins: [makeVueSfcPlugin()],
      define: {
        'import.meta.env.VITE_DEMO': '"false"',
        'import.meta.env.VITE_APP_VERSION': '"test"',
        __CFOCI_BUILD_VERSION__: '"3.0.0"',
        __CFOCI_BUILD_CHANNEL__: '"beta"',
        __CFOCI_BUILD_COMMIT__: '""'
      }
    })

    H = (await import(pathToFileURL(outFile).href)) as LoadedTestHarness
  }, 30_000)

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    H.setLocale('zh-CN')
    resetStoreState()
    setViewportWidth(1440)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetStoreState()
    setViewportWidth(1440)
  })

  it('P0-1: 真实挂载 DangerConfirmModal 点击确认触发 addIpv6，undoable=false 0ms 发 POST、零 10s 撤回条、单飞锁防重且刷新不吞掉横幅', async () => {
    // 明确保持默认 10 秒延迟撤回设置，验证 addIpv6 传 undoable: false 绕过 10s 队列立即执行
    H.state.options.adminActionDelaySecs = 10

    let resolvePost!: (val: any) => void
    const postPromise = new Promise<any>(resolve => { resolvePost = resolve })
    const addIpv6Spy = vi.spyOn(H.instancesApi, 'addIpv6').mockImplementation(() => postPromise)
    vi.spyOn(H.instancesApi, 'list').mockResolvedValue({
      instances: [{
        id: 'inst-jp-p01',
        accountId: 'acct-jp',
        region: 'ap-tokyo-1',
        compartmentId: 'comp-1',
        displayName: 'jp-pure-v4',
        availabilityDomain: 'JP:AP-TOKYO-1-AD-1',
        faultDomain: 'FD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 2,
        memoryGb: 12,
        baselineOcpuUtilization: '',
        lifecycleState: 'RUNNING',
        imageId: 'img-1',
        imageOs: 'Oracle Linux',
        publicIp: '198.51.100.10',
        privateIp: '10.0.0.2',
        ipv6: '2001:db8:4000:aa03::abcd',
        vnicId: 'vnic-jp-1',
        subnetId: 'sn-jp-1',
        bootVolumeId: 'bv-1',
        bootVolumeGb: 50,
        bootVolumeVpus: 10,
        timeCreated: '',
        runningSince: null,
        note: '',
        syncedAt: '',
        lastError: '',
        accountAlias: 'JP',
        accountCode: 'TYO',
        accountColorIndex: 1
      }],
      sync: { syncing: false, lastSync: '' }
    })

    const mockInst = {
      id: 'inst-jp-p01',
      accountId: 'acct-jp',
      name: 'jp-pure-v4',
      ocidTail: '0001',
      region: 'ap-tokyo-1',
      ad: 'AD-1',
      adFull: 'JP:AP-TOKYO-1-AD-1',
      shape: 'VM.Standard.A1.Flex',
      ocpu: 2,
      memGb: 12,
      baseline: '',
      publicIp: '198.51.100.10',
      privateIp: '10.0.0.2',
      ipv6: [] as string[],
      secondaryIpv4: [] as string[],
      secondaryIpv6: [] as string[],
      sshUser: 'opc',
      osFamily: 'oracle' as const,
      bootGb: 50,
      bootLimitGb: 200,
      vpu: 10,
      runningSince: null,
      note: '',
      createdAt: '',
      state: 'RUNNING' as const
    }
    H.state.instances = [mockInst]

    const detailRef = H.vue.ref({
      instance: {
        id: 'inst-jp-p01',
        accountId: 'acct-jp',
        region: 'ap-tokyo-1',
        compartmentId: 'comp-1',
        displayName: 'jp-pure-v4',
        availabilityDomain: 'AD-1',
        faultDomain: 'FD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 2,
        memoryGb: 12,
        baselineOcpuUtilization: '',
        lifecycleState: 'RUNNING',
        imageId: 'img-1',
        imageOs: 'Oracle Linux',
        publicIp: '198.51.100.10',
        privateIp: '10.0.0.2',
        ipv6: '',
        vnicId: 'vnic-jp-1',
        subnetId: 'sn-jp-1',
        bootVolumeId: 'bv-1',
        bootVolumeGb: 50,
        bootVolumeVpus: 10,
        timeCreated: '',
        runningSince: null,
        note: '',
        syncedAt: '',
        lastError: '',
        accountAlias: 'JP',
        accountCode: 'TYO',
        accountColorIndex: 1
      },
      vnics: [
        {
          vnicId: 'vnic-jp-1',
          attachmentId: 'att-1',
          displayName: 'primary',
          isPrimary: true,
          nicIndex: 0,
          privateIp: '10.0.0.2',
          publicIp: '198.51.100.10',
          publicIpType: 'EPHEMERAL',
          ipv6: [] as string[],
          ipv6Info: [] as Array<{ address: string; timeCreated?: string }>,
          vcnName: 'cfoci-vcn',
          subnetName: 'cfoci-pub',
          macAddress: '02:00:17:00:00:01',
          subnetId: 'sn-jp-1',
          secondaryIps: []
        }
      ],
      bootVolume: null,
      bootVolumeAttachmentId: '',
      blockVolumes: [],
      metadata: null,
      maxVnics: 2
    })
    const detailLoading = H.vue.ref(false)
    const loadDetailSpy = vi.fn(async () => {
      detailLoading.value = true
      await new Promise(r => setTimeout(r, 10))
      detailLoading.value = false
    })

    const mockCtx: any = {
      inst: H.vue.computed(() => H.state.instances[0]),
      account: H.vue.computed(() => ({ id: 'acct-jp', code: 'TYO', alias: 'JP' })),
      detail: detailRef,
      detailLoading,
      orderedVnics: H.vue.computed(() => detailRef.value.vnics ?? []),
      primaryVnic: H.vue.computed(() => detailRef.value.vnics?.[0]),
      secondaryVnics: H.vue.computed(() => []),
      locked: H.vue.computed(() => false),
      getId: () => 'inst-jp-p01',
      loadDetail: loadDetailSpy,
      shownIp: (ip: string) => ip
    }

    const { app: modalApp } = mountComponent(H.DangerConfirmModal)
    const { host: tabHost, app: tabApp } = mountComponent(H.InstanceNetworkTab, { ctx: mockCtx })
    await H.vue.nextTick()

    try {
      // 1. 点击卡片内「开启 IPv6」按钮 -> 弹出真实 DangerConfirmModal
      const addBtn = tabHost.querySelector('[data-add-ipv6-btn]')
      expect(addBtn).not.toBeNull()
      addBtn!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()

      expect(H.state.confirm).not.toBeNull()
      expect(H.state.confirm?.undoable).toBe(false)
      // DangerConfirmModal 挂载于 document.body，展示立即执行文案而非 10 秒倒计时
      const modalText = document.body.textContent
      expect(modalText).toContain('确认后将立即执行')
      expect(modalText).not.toContain('10 秒全局延迟撤回')

      // 2. 真实点击 DangerConfirmModal 里的确认按钮（严禁直接调 state.confirm.onConfirm()！）
      const confirmBtn = document.body.querySelector('footer .btn--warning')
      expect(confirmBtn).not.toBeNull()
      confirmBtn!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()

      // 3. 断言 0ms 立即发出 POST 且零 10s 倒计时撤回任务
      expect(H.useBottomStack().tasks.value).toHaveLength(0)
      expect(addIpv6Spy).toHaveBeenCalledTimes(1)
      expect(addIpv6Spy).toHaveBeenCalledWith('inst-jp-p01', 'vnic-jp-1')

      // 4. 断言立即进入分阶段进度横幅 + 单飞锁禁用连点
      expect(tabHost.querySelector('[data-ipv6-progress]')).not.toBeNull()
      expect(tabHost.querySelector('[data-ipv6-stage-bar]')).not.toBeNull()
      expect(tabHost.querySelector('[data-add-ipv6-btn]')?.disabled).toBe(true)

      // 再次点击不会触发第 2 次请求
      tabHost.querySelector('[data-add-ipv6-btn]')?.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      expect(addIpv6Spy).toHaveBeenCalledTimes(1)

      // 5. 模拟刷新详情（detailLoading=true）：.ipv6-banner 与卡片必须保留，绝不被 SkeletonRows 吞掉！
      detailLoading.value = true
      await H.vue.nextTick()
      expect(tabHost.querySelector('[data-ipv6-progress]')).not.toBeNull()
      expect(tabHost.querySelector('[data-detail-refreshing]')).not.toBeNull()
      detailLoading.value = false
      await H.vue.nextTick()

      // 6. POST 202 返回成功：立即乐观回填 VNIC 与 store.instances 的 IPv6
      resolvePost({
        job: {
          id: 'job-v6-1',
          kind: 'instance.enable_ipv6',
          title: '分配 IPv6 地址（jp-pure-v4）',
          accountId: 'acct-jp',
          instanceId: 'inst-jp-p01',
          status: 'succeeded',
          progress: 100,
          steps: [],
          summary: '已分配 IPv6',
          result: {
            address: '2001:db8:4000:aa03::abcd',
            vnicId: 'vnic-jp-1',
            subnetIpv6Cidr: '2001:db8:4000:aa03::/64',
            vcnWorkRequestId: 'wr-vcn-1',
            steps: ['已为 VCN 开通 /56', '已为子网分配 /64'],
            osHint: '请在小鸡内执行 dhclient -6'
          },
          createdAt: new Date().toISOString()
        }
      })
      await flushMicrotasks(25)

      expect(tabHost.querySelector('[data-ipv6-success]')).not.toBeNull()
      expect(detailRef.value.vnics?.[0]?.ipv6).toContain('2001:db8:4000:aa03::abcd')
      expect(H.state.instances[0]?.ipv6).toContain('2001:db8:4000:aa03::abcd')
      // 刷新期间成功横幅同样不能被吞掉
      detailLoading.value = true
      await H.vue.nextTick()
      expect(tabHost.querySelector('[data-ipv6-success]')).not.toBeNull()
    } finally {
      tabApp.unmount()
      modalApp.unmount()
    }
  })

  it('P0-3(a): HTTP 202 + WS instance.network + WS job.updated 连续触发合并为 1 次 GET /api/instances/:id', async () => {
    const fetchCalls: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      fetchCalls.push(url)
      if (url.includes('/api/instances/inst-storm-1')) {
        await new Promise(r => setTimeout(r, 15))
        return new Response(JSON.stringify({
          instance: { id: 'inst-storm-1', displayName: 'storm-vm', ipv6: '2001:db8::99' },
          vnics: [{
            vnicId: 'vnic-1', attachmentId: 'att-1', displayName: 'pri', isPrimary: true, nicIndex: 0,
            privateIp: '10.0.0.2', publicIp: '198.51.100.2', ipv6: ['2001:db8::99'], macAddress: 'aa:bb', subnetId: 'sn-1'
          }],
          bootVolume: null,
          bootVolumeAttachmentId: '',
          blockVolumes: [],
          metadata: null
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/instances')) {
        return new Response(JSON.stringify({ instances: [], sync: { syncing: false, lastSync: '' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch

    try {
      H.state.jobs = [{
        id: 'job-storm-1',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6',
        accountId: 'acct-1',
        instanceId: 'inst-storm-1',
        status: 'running',
        progress: 50,
        steps: [],
        createdAt: new Date().toISOString()
      }]

      let wsCtx: any
      const Wrapper = {
        setup() {
          wsCtx = H.useInstanceDetail(() => 'inst-storm-1')
          return () => null
        }
      }
      const { app } = mountComponent(Wrapper)
      await flushMicrotasks(35)
      const initialDetailCalls = fetchCalls.filter(u => u.endsWith('/api/instances/inst-storm-1')).length
      expect(initialDetailCalls).toBe(1)

      // 模拟 addIpv6 写操作清缓存后，100ms 内连续涌入：
      // 1) WS instance.network  2) WS job.updated(succeeded)  3) HTTP 202 手动 loadDetail()
      H.invalidateInstanceDetailCache('inst-storm-1')
      H.applyEvent({
        type: 'instance.network',
        accountId: 'acct-1',
        instanceId: 'inst-storm-1',
        state: 'IPV6_ASSIGNED'
      })
      H.applyEvent({
        type: 'job.updated',
        accountId: 'acct-1',
        instanceId: 'inst-storm-1',
        data: {
          id: 'job-storm-1',
          kind: 'instance.enable_ipv6',
          title: '分配 IPv6',
          accountId: 'acct-1',
          instanceId: 'inst-storm-1',
          status: 'succeeded',
          progress: 100,
          steps: [],
          createdAt: new Date().toISOString()
        }
      })
      void wsCtx.loadDetail()
      await flushMicrotasks(45)

      const postMutationDetailCalls =
        fetchCalls.filter(u => u.endsWith('/api/instances/inst-storm-1')).length - initialDetailCalls
      expect(postMutationDetailCalls).toBe(1)
      app.unmount()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('P0-3(b): ipv6Degraded 降级态温和提示且绝不把受限状态误报为「未启用」', async () => {
    const detailRef = H.vue.ref({
      instance: {
        id: 'inst-deg-1',
        accountId: 'acct-1',
        region: 'ap-tokyo-1',
        compartmentId: 'comp-1',
        displayName: 'deg-vm',
        availabilityDomain: 'AD-1',
        faultDomain: 'FD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 1,
        memoryGb: 6,
        baselineOcpuUtilization: '',
        lifecycleState: 'RUNNING',
        imageId: 'img-1',
        imageOs: 'Oracle Linux',
        publicIp: '198.51.100.30',
        privateIp: '10.0.0.30',
        ipv6: '',
        vnicId: 'vnic-deg-1',
        subnetId: 'sn-1',
        bootVolumeId: 'bv-1',
        bootVolumeGb: 50,
        bootVolumeVpus: 10,
        timeCreated: '',
        runningSince: null,
        note: '',
        syncedAt: '',
        lastError: '',
        accountAlias: 'JP',
        accountCode: 'TYO',
        accountColorIndex: 1
      },
      ipv6Degraded: true,
      ipv6FetchError: 'OCI TooManyRequests (429): Rate limit exceeded',
      vnics: [
        {
          vnicId: 'vnic-deg-1',
          attachmentId: 'att-deg-1',
          displayName: 'primary',
          isPrimary: true,
          nicIndex: 0,
          privateIp: '10.0.0.30',
          publicIp: '198.51.100.30',
          ipv6: [],
          ipv6Info: [],
          ipv6Degraded: true,
          ipv6FetchError: 'OCI TooManyRequests (429): Rate limit exceeded',
          macAddress: '02:00:17:00:00:30',
          subnetId: 'sn-1',
          vcnName: 'vcn-1',
          subnetName: 'sub-1'
        }
      ],
      bootVolume: null,
      bootVolumeAttachmentId: '',
      blockVolumes: [],
      metadata: null,
      maxVnics: 2
    })

    const loadDetailSpy = vi.fn(async () => {})
    const mockCtx: any = {
      inst: H.vue.computed(() => ({
        id: 'inst-deg-1',
        accountId: 'acct-1',
        name: 'deg-vm',
        ocidTail: '0030',
        region: 'ap-tokyo-1',
        ad: 'AD-1',
        adFull: 'AD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpu: 1,
        memGb: 6,
        baseline: '',
        publicIp: '198.51.100.30',
        privateIp: '10.0.0.30',
        ipv6: [],
        secondaryIpv4: [],
        secondaryIpv6: [],
        sshUser: 'opc',
        osFamily: 'oracle' as const,
        bootGb: 50,
        bootLimitGb: 200,
        vpu: 10,
        runningSince: null,
        note: '',
        createdAt: '',
        state: 'RUNNING' as const
      })),
      account: H.vue.computed(() => ({ id: 'acct-1', code: 'TYO', alias: 'JP' })),
      detail: detailRef,
      detailLoading: H.vue.ref(false),
      orderedVnics: H.vue.computed(() => detailRef.value.vnics ?? []),
      primaryVnic: H.vue.computed(() => detailRef.value.vnics?.[0]),
      secondaryVnics: H.vue.computed(() => []),
      locked: H.vue.computed(() => false),
      getId: () => 'inst-deg-1',
      loadDetail: loadDetailSpy,
      shownIp: (ip: string) => ip
    }

    const { host, app } = mountComponent(H.InstanceNetworkTab, { ctx: mockCtx })
    await H.vue.nextTick()

    try {
      const degBanner = host.querySelector('[data-ipv6-degraded]')
      expect(degBanner).not.toBeNull()
      expect(degBanner!.textContent).toContain('TooManyRequests')
      // 严禁把降级状态渲染成「未启用」
      expect(host.textContent).not.toContain('未启用')
      expect(host.textContent).toContain('实时读取受限')

      // 点击降级横幅内的重新读取按钮触发强刷
      host.querySelector('[data-ipv6-degraded-retry]')?.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      expect(loadDetailSpy).toHaveBeenCalledTimes(1)

      // 降级但带有 VNIC 快照/本地缓存地址时：保留展示有效地址 + 温和提示
      detailRef.value.vnics[0]!.ipv6 = ['2001:db8:4000:aa03::77']
      await H.vue.nextTick()
      expect(host.querySelector('[data-ipv6-degraded]')?.textContent).toContain('网卡快照与本地缓存')
      expect(host.textContent).toContain('2001:db8:4000:aa03::77')
    } finally {
      app.unmount()
    }
  })

  it('P0-2: AccountWorkbenchView（分组桌面 / 平铺桌面 / 移动端卡片）与 InstanceOverviewTab 完整回显 IPv6 并支持隐私脱敏', async () => {
    const mockSummary = {
      accounts: [{
        id: 'acct-jp',
        alias: 'Japan-NRT',
        name: 'Japan-NRT',
        code: 'NRT',
        colorIndex: 1,
        color: 1,
        tenancyOcid: 'ocid1.tenancy.oc1..mock',
        userOcid: 'ocid1.user.oc1..mock',
        fingerprint: 'aa:bb:cc:dd',
        defaultRegion: 'ap-tokyo-1',
        compartmentOcid: 'ocid1.tenancy.oc1..mock',
        enabled: true,
        status: 'ok',
        statusMessage: '',
        lastCheckedAt: new Date().toISOString(),
        subscribedRegions: ['ap-tokyo-1'],
        regions: ['ap-tokyo-1'],
        homeRegion: 'ap-tokyo-1',
        email: 'demo@example.com',
        tenancyName: 'demo',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        activeHuntCount: 0,
        lastError: '',
        permScore: 100,
        remainingArmOcpu: 2,
        remainingArmMemGb: 12,
        remainingAmdMicro: 2,
        remainingFreeDiskGb: 150,
        idleVolumeGb: 0,
        idleVolumeCount: 0,
        monthlyEgressGb: 12.5,
        monthlyEgressLimitGb: 10240,
        creatableSummary: '可建',
        resourcesAt: new Date().toISOString()
      }],
      instances: [{
        id: 'inst-v6-wb',
        accountId: 'acct-jp',
        accountName: 'Japan-NRT',
        accountAlias: 'Japan-NRT',
        accountCode: 'NRT',
        accountColorIndex: 1,
        accountColor: 1,
        region: 'ap-tokyo-1',
        compartmentId: 'comp-1',
        displayName: 'tokyo-dualstack',
        availabilityDomain: 'JP:AP-TOKYO-1-AD-1',
        faultDomain: 'FD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 2,
        memoryGb: 12,
        memoryInGBs: 12,
        baselineOcpuUtilization: '',
        lifecycleState: 'RUNNING',
        imageId: 'img-1',
        imageOs: 'Canonical Ubuntu',
        publicIp: '198.51.100.88',
        privateIp: '10.0.0.88',
        ipv6: '2001:db8:4000:aa01::10,2001:db8:4000:aa01::11',
        secondaryIpv6: '2001:db8:4000:bb02::20',
        vnicId: 'vnic-1',
        subnetId: 'sn-1',
        bootVolumeId: 'bv-1',
        bootVolumeGb: 50,
        bootVolumeVpus: 10,
        vpu: 10,
        timeCreated: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        runningSince: null,
        note: '',
        syncedAt: new Date().toISOString(),
        lastError: '',
        monthlyEgressGb: 12.5,
        openPorts: ['22', '443'],
        openPortsKnown: true,
        securityListId: 'sl-1',
        securityListName: 'default',
        securityListIds: ['sl-1'],
        sharedSubnetInstanceCount: 1
      }]
    }

    vi.spyOn(H.workspaceApi, 'summary').mockResolvedValue(mockSummary)
    const routeObj = H.vue.reactive({ path: '/', query: {} as Record<string, string> })
    const routerMock = {
      replace: vi.fn(async (loc: { query?: Record<string, string> }) => {
        routeObj.query = loc.query ?? {}
      }),
      push: vi.fn(async () => {})
    }

    // 1. 分组视图桌面端
    setViewportWidth(1440)
    const { host: wbHost, app: wbApp } = mountComponent(H.AccountWorkbenchView, undefined, [
      [H.vueRouter.routeLocationKey, routeObj as never],
      [H.vueRouter.routerKey, routerMock as never]
    ])
    await flushMicrotasks(25)

    try {
      const groupedChip = wbHost.querySelector('[data-inst-ipv6]')
      expect(groupedChip).not.toBeNull()
      expect(groupedChip!.textContent).toContain('2001:db8:4000:aa01::10')
      expect(groupedChip!.textContent).toContain('+2')

      // 2. 隐私脱敏模式下 IPv6 自动打码
      H.state.privacyMode = true
      await H.vue.nextTick()
      expect(wbHost.querySelector('[data-inst-ipv6]')?.textContent).toContain('2001:db8:')
      expect(wbHost.querySelector('[data-inst-ipv6]')?.textContent).not.toContain('aa01::10')
      H.state.privacyMode = false
      await H.vue.nextTick()

      // 3. 移动端卡片视图（分组）
      setViewportWidth(390)
      await H.vue.nextTick()
      expect(wbHost.querySelector('[data-inst-ipv6]')?.textContent).toContain('2001:db8:4000:aa01::10')

      // 4. 切换至平铺视图（桌面端）
      setViewportWidth(1440)
      await H.vue.nextTick()
      const flatRadio = wbHost.querySelectorAll('[role="radio"]').find(el => el.textContent.includes('实例平铺'))
      expect(flatRadio).toBeDefined()
      flatRadio!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      const flatChip = wbHost.querySelector('[data-flat-row] [data-inst-ipv6]')
      expect(flatChip).not.toBeNull()
      expect(flatChip!.textContent).toContain('2001:db8:4000:aa01::10')

      // 5. 平铺视图移动端卡片
      setViewportWidth(390)
      await H.vue.nextTick()
      expect(wbHost.querySelector('[data-inst-ipv6]')?.textContent).toContain('2001:db8:4000:aa01::10')
    } finally {
      wbApp.unmount()
    }

    // 6. InstanceOverviewTab 展示主/辅 IPv6 与隐私脱敏
    const overviewCtx: any = {
      inst: H.vue.computed(() => ({
        id: 'inst-v6-wb',
        accountId: 'acct-jp',
        name: 'tokyo-dualstack',
        ocidTail: 'v6wb',
        region: 'ap-tokyo-1',
        ad: 'AD-1',
        adFull: 'JP:AP-TOKYO-1-AD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpu: 2,
        memGb: 12,
        baseline: '',
        publicIp: '198.51.100.88',
        privateIp: '10.0.0.88',
        ipv6: ['2001:db8:4000:aa01::10'],
        secondaryIpv4: [],
        secondaryIpv6: ['2001:db8:4000:bb02::20'],
        sshUser: 'ubuntu',
        osFamily: 'ubuntu' as const,
        bootGb: 50,
        bootLimitGb: 200,
        vpu: 10,
        runningSince: null,
        note: '',
        createdAt: '',
        state: 'RUNNING' as const
      })),
      account: H.vue.computed(() => ({ id: 'acct-jp', alias: 'Japan-NRT', code: 'NRT' })),
      color: H.vue.computed(() => 'var(--primary)'),
      uptimeDetail: H.vue.computed(() => '1 天'),
      detail: H.vue.ref(null),
      primaryVnic: H.vue.computed(() => undefined),
      secondaryVnics: H.vue.computed(() => []),
      sshKeys: H.vue.computed(() => ''),
      cloudInit: H.vue.computed(() => '')
    }
    const { host: ovHost, app: ovApp } = mountComponent(H.InstanceOverviewTab, { ctx: overviewCtx })
    await H.vue.nextTick()

    try {
      const netCard = ovHost.querySelector('[data-overview-network]')
      expect(netCard).not.toBeNull()
      expect(netCard!.textContent).toContain('2001:db8:4000:aa01::10')
      expect(netCard!.textContent).toContain('2001:db8:4000:bb02::20')

      H.state.privacyMode = true
      await H.vue.nextTick()
      expect(netCard!.textContent).toContain('2001:db8:')
      expect(netCard!.textContent).not.toContain('aa01::10')
    } finally {
      ovApp.unmount()
    }
  })

  it('P2-1: JobsView 展开后台任务时完整渲染 IPv6 结构化 steps / stepLabel / ociCode / ociMessage / partialProgress / osHint / warnings', async () => {
    H.state.jobsLoaded = true
    H.state.jobs = [
      {
        id: 'job-v6-ok',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6 地址（tokyo-ok）',
        accountId: 'acct-jp',
        instanceId: 'inst-1',
        status: 'succeeded',
        progress: 100,
        steps: [],
        summary: '已分配 IPv6',
        result: {
          address: '2001:db8:4000:aa03::abcd',
          subnetIpv6Cidr: '2001:db8:4000:aa03::/64',
          vcnWorkRequestId: 'wr-vcn-ok-1',
          steps: [
            '已为 VCN 开通 IPv6 前缀 2001:db8:4000:aa00::/56',
            '已为子网分配 IPv6 前缀 2001:db8:4000:aa03::/64'
          ],
          warnings: ['安全列表自动放行 IPv6 出站 ::/0 受限，请手动检查'],
          osHint: '云端已分配 2001:db8:4000:aa03::abcd；请在小鸡内执行 dhclient -6'
        },
        createdAt: new Date().toISOString()
      },
      {
        id: 'job-v6-fail',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6 地址（tokyo-fail）',
        accountId: 'acct-jp',
        instanceId: 'inst-2',
        status: 'failed',
        progress: 100,
        steps: [],
        error: '步骤「等待子网 IPv6 /64 前缀生效」失败',
        result: {
          step: 'poll_subnet_ipv6',
          stepLabel: '等待子网 IPv6 /64 前缀生效',
          ociCode: 'Conflict',
          ociStatus: 409,
          ociMessage: 'Subnet CIDR propagation still in progress',
          hint: '等待 3-5 秒后重新点击分配即可跳过已完成步骤',
          partialProgress: {
            completedSteps: ['已为 VCN 开通 IPv6 前缀 2001:db8:4000:aa00::/56'],
            warnings: ['检测到私有子网，跳过自动修改 IGW 路由表'],
            subnetWorkRequestId: 'wr-sub-pending-9',
            mutatedCloudState: true
          }
        },
        createdAt: new Date().toISOString()
      }
    ]

    const { host, app } = mountComponent(H.JobsView, { embedded: true })
    await H.vue.nextTick()

    try {
      const heads = host.querySelectorAll('.job__head')
      expect(heads).toHaveLength(2)
      heads[0]!.dispatchEvent(makeClickEvent())
      heads[1]!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()

      const details = host.querySelectorAll('[data-job-ipv6-details]')
      expect(details).toHaveLength(2)

      // 成功任务校验
      const okBox = details[0]!
      expect(okBox.querySelector('[data-job-ipv6-address]')?.textContent).toContain('2001:db8:4000:aa03::abcd')
      expect(okBox.querySelector('[data-job-os-hint]')?.textContent).toContain('dhclient -6')
      expect(okBox.querySelector('[data-job-warnings]')?.textContent).toContain('安全列表')
      expect(okBox.querySelector('[data-job-result-steps]')?.textContent).toContain('2001:db8:4000:aa00::/56')
      expect(okBox.querySelector('[data-job-work-request]')?.textContent).toContain('wr-vcn-ok-1')

      // 失败任务校验
      const failBox = details[1]!
      expect(failBox.querySelector('[data-job-step-label]')?.textContent).toContain('等待子网 IPv6 /64 前缀生效')
      expect(failBox.querySelector('[data-job-oci-code]')?.textContent).toContain('Conflict (409)')
      expect(failBox.querySelector('[data-job-oci-message]')?.textContent).toContain('Subnet CIDR propagation')
      expect(failBox.querySelector('[data-job-hint]')?.textContent).toContain('重新点击分配')
      expect(failBox.querySelector('[data-job-partial-steps]')?.textContent).toContain('2001:db8:4000:aa00::/56')
      expect(failBox.querySelector('[data-job-warnings]')?.textContent).toContain('私有子网')
      expect(failBox.querySelector('[data-job-work-request]')?.textContent).toContain('wr-sub-pending-9')
    } finally {
      app.unmount()
    }
  })

  it('P2-PRIVACY: JobsView 在 privacyMode=true 下对 title / summary / error / steps / workRequestIds / subnetIpv6Cidr / diagnostics 全字段响应式脱敏', async () => {
    H.state.privacyMode = true
    H.state.jobsLoaded = true
    H.state.jobs = [
      {
        id: 'job-v6-priv-ok',
        kind: 'instance.enable_ipv6',
        title: '调整引导卷 (ocid1.bootvolume.oc1.ap-tokyo-1.aaaa1111bbbb)',
        accountId: 'acct-jp',
        instanceId: 'inst-1',
        status: 'succeeded',
        progress: 100,
        steps: [
          { at: new Date().toISOString(), text: '已向子网 2001:db8:4000:aa03::/64 绑定主网卡 198.51.100.42（WR ocid1.workrequest.oc1.ap-tokyo-1.cccc2222dddd）' }
        ],
        summary: '已分配 IPv6 2001:db8:4000:aa03::abcd（保留出站 ::/0）',
        result: {
          address: '2001:db8:4000:aa03::abcd',
          subnetIpv6Cidr: '2001:db8:4000:aa03::/64',
          vcnWorkRequestId: 'ocid1.workrequest.oc1.ap-tokyo-1.eeee3333ffff',
          steps: ['已为 VCN 开通 IPv6 前缀 2001:db8:4000:aa00::/56'],
          warnings: ['实例 198.51.100.42 安全列表 ::/0 需复核'],
          osHint: '云端已分配 2001:db8:4000:aa03::abcd；请在小鸡内执行 dhclient -6'
        },
        createdAt: new Date().toISOString()
      },
      {
        id: 'job-v6-priv-fail',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6 地址（tokyo-fail）',
        accountId: 'acct-jp',
        instanceId: 'inst-2',
        status: 'failed',
        progress: 100,
        steps: [],
        error: '资源 ocid1.subnet.oc1.ap-tokyo-1.gggg4444hhhh 的段 2001:db8:4000:aa09::/64 冲突',
        result: {
          step: 'poll_subnet_ipv6',
          stepLabel: '等待子网 IPv6 /64 前缀生效',
          ociCode: 'Conflict',
          ociStatus: 409,
          ociMessage: 'Subnet ocid1.subnet.oc1.ap-tokyo-1.gggg4444hhhh CIDR 2001:db8:4000:aa09::/64 conflict',
          hint: '检查子网 ocid1.subnet.oc1.ap-tokyo-1.gggg4444hhhh 后重试',
          partialProgress: {
            completedSteps: ['已完成 VCN 2001:db8:4000:aa00::/56'],
            warnings: ['检测到节点 198.51.100.99 位于私有子网'],
            subnetWorkRequestId: 'ocid1.workrequest.oc1.ap-tokyo-1.iiii5555jjjj',
            mutatedCloudState: true
          }
        },
        createdAt: new Date().toISOString()
      }
    ]

    const { host, app } = mountComponent(H.JobsView, { embedded: true })
    await H.vue.nextTick()

    try {
      const heads = host.querySelectorAll('.job__head')
      expect(heads).toHaveLength(2)
      heads[0]!.dispatchEvent(makeClickEvent())
      heads[1]!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()

      const maskedText = host.textContent || ''
      for (const secret of [
        'aaaa1111bbbb',
        'cccc2222dddd',
        'eeee3333ffff',
        'gggg4444hhhh',
        'iiii5555jjjj',
        'aa03::abcd',
        'aa03::/64',
        'aa00::/56',
        'aa09::/64',
        '198.51.100.42',
        '198.51.100.99'
      ]) {
        expect(maskedText, `JobsView privacyMode=true 必须打码 ${secret}`).not.toContain(secret)
      }
      expect(host.querySelector('[data-job-summary]')?.textContent).toContain('2001:db8:••••')
      expect(host.querySelector('[data-job-summary]')?.textContent).toContain('::/0')
      expect(host.querySelector('[data-job-steps]')?.textContent).toContain('2001:db8:••••/64')
      expect(host.querySelector('[data-job-steps]')?.textContent).toContain('198.51.•.•')
      expect(host.querySelector('[data-job-subnet-cidr]')?.textContent).toContain('2001:db8:••••/64')
      expect(host.querySelector('[data-job-work-request]')?.textContent).toContain('ocid1.workrequest•••ffff')

      // 切回明文模式后立即响应式恢复原文
      H.state.privacyMode = false
      await H.vue.nextTick()
      const plainText = host.textContent || ''
      expect(plainText).toContain('2001:db8:4000:aa03::abcd')
      expect(plainText).toContain('2001:db8:4000:aa03::/64')
      expect(plainText).toContain('ocid1.workrequest.oc1.ap-tokyo-1.eeee3333ffff')
    } finally {
      H.state.privacyMode = false
      app.unmount()
    }
  })

  it('T2-P1-3: 隐私脱敏开启态下 IPv6 横幅中的 steps / completedSteps / warnings / osHint / workRequestIds 响应式脱敏，零明文 IPv6/CIDR/OCID 泄漏', async () => {
    H.state.privacyMode = true
    const addIpv6Spy = vi.spyOn(H.instancesApi, 'addIpv6')
    vi.spyOn(H.instancesApi, 'list').mockResolvedValue({
      instances: [{
        id: 'inst-priv-v6',
        accountId: 'acct-jp',
        region: 'ap-osaka-1',
        compartmentId: 'comp-1',
        displayName: 'osaka-priv',
        availabilityDomain: 'JP:AP-OSAKA-1-AD-1',
        faultDomain: 'FD-1',
        shape: 'VM.Standard.A1.Flex',
        ocpus: 2,
        memoryGb: 12,
        baselineOcpuUtilization: '',
        lifecycleState: 'RUNNING',
        imageId: 'img-1',
        imageOs: 'Oracle Linux',
        publicIp: '198.51.100.88',
        privateIp: '10.0.0.8',
        ipv6: '2001:db8:2::88',
        vnicId: 'vnic-priv-1',
        subnetId: 'sn-priv-1',
        bootVolumeId: 'bv-1',
        bootVolumeGb: 50,
        bootVolumeVpus: 10,
        timeCreated: '',
        runningSince: null,
        note: '',
        syncedAt: '',
        lastError: '',
        accountAlias: 'Osaka',
        accountCode: 'KIX',
        accountColorIndex: 1
      }],
      sync: { syncing: false, lastSync: '' }
    })

    const mockInst = {
      id: 'inst-priv-v6',
      accountId: 'acct-jp',
      name: 'osaka-priv',
      ocidTail: '0099',
      region: 'ap-osaka-1',
      ad: 'AD-1',
      adFull: 'JP:AP-OSAKA-1-AD-1',
      shape: 'VM.Standard.A1.Flex',
      ocpu: 2,
      memGb: 12,
      baseline: '',
      publicIp: '198.51.100.88',
      privateIp: '10.0.0.8',
      ipv6: [] as string[],
      secondaryIpv4: [] as string[],
      secondaryIpv6: [] as string[],
      sshUser: 'opc',
      osFamily: 'oracle' as const,
      bootGb: 50,
      bootLimitGb: 200,
      vpu: 10,
      runningSince: null,
      note: '',
      createdAt: '',
      state: 'RUNNING' as const
    }
    H.state.instances = [mockInst]

    const detailRef = H.vue.ref({
      instance: { id: 'inst-priv-v6', displayName: 'osaka-priv', ipv6: '' },
      vnics: [
        {
          vnicId: 'vnic-priv-1',
          attachmentId: 'att-priv-1',
          displayName: 'primary',
          isPrimary: true,
          nicIndex: 0,
          privateIp: '10.0.0.8',
          publicIp: '198.51.100.88',
          publicIpType: 'EPHEMERAL',
          ipv6: [] as string[],
          ipv6Info: [] as Array<{ address: string; timeCreated?: string }>,
          vcnName: 'cfoci-vcn',
          subnetName: 'cfoci-pub',
          macAddress: '02:00:17:00:00:88',
          subnetId: 'sn-priv-1',
          secondaryIps: []
        }
      ],
      bootVolume: null,
      bootVolumeAttachmentId: '',
      blockVolumes: [],
      metadata: null,
      maxVnics: 2
    })
    const detailLoading = H.vue.ref(false)
    const mockCtx: any = {
      inst: H.vue.computed(() => H.state.instances[0]),
      account: H.vue.computed(() => ({ id: 'acct-jp', code: 'KIX', alias: 'Osaka' })),
      detail: detailRef,
      detailLoading,
      orderedVnics: H.vue.computed(() => detailRef.value.vnics ?? []),
      primaryVnic: H.vue.computed(() => detailRef.value.vnics?.[0]),
      secondaryVnics: H.vue.computed(() => []),
      locked: H.vue.computed(() => false),
      getId: () => 'inst-priv-v6',
      loadDetail: vi.fn(async () => {}),
      shownIp: (ip: string) => ip
    }

    // 1) 成功横幅隐私脱敏 + 响应式切换明文
    addIpv6Spy.mockResolvedValueOnce({
      job: {
        id: 'job-priv-ok-1',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6 地址（osaka-priv）',
        accountId: 'acct-jp',
        instanceId: 'inst-priv-v6',
        status: 'succeeded',
        progress: 100,
        steps: [],
        summary: '已分配 IPv6 2001:db8:2::88',
        result: {
          address: '2001:db8:2::88',
          vnicId: 'vnic-priv-1',
          vcnWorkRequestId: 'ocid1.workrequest.oc1.ap-osaka-1.demovcnwr',
          subnetWorkRequestId: 'ocid1.workrequest.oc1.ap-osaka-1.demosubwr',
          steps: [
            '已为 VCN 开通 IPv6 前缀 2001:db8:2::/56',
            '已为子网分配 IPv6 前缀 2001:db8:2::/64',
            '已添加 IPv6 默认出网路由 ::/0 -> IGW'
          ],
          warnings: [
            '安全列表 ocid1.securitylist.oc1.ap-osaka-1.demosl1234 需放行 2001:db8:2::/64 出站'
          ],
          osHint: '云端已分配 2001:db8:2::88；请执行 dhclient -6'
        },
        createdAt: new Date().toISOString()
      }
    })

    const { app: modalApp } = mountComponent(H.DangerConfirmModal)
    const { host: tabHost, app: tabApp } = mountComponent(H.InstanceNetworkTab, { ctx: mockCtx })
    await H.vue.nextTick()

    try {
      tabHost.querySelector('[data-add-ipv6-btn]')!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      document.body.querySelector('footer .btn--warning')!.dispatchEvent(makeClickEvent())
      await flushMicrotasks(25)

      const banner = tabHost.querySelector('[data-ipv6-success]')
      expect(banner).not.toBeNull()
      const maskedText = banner!.textContent
      // 严禁泄漏明文 IPv6、CIDR、WorkRequest OCID 或安全列表 OCID
      expect(maskedText).not.toContain('2001:db8:2::88')
      expect(maskedText).not.toContain('2001:db8:2::/56')
      expect(maskedText).not.toContain('2001:db8:2::/64')
      expect(maskedText).not.toContain('ocid1.workrequest.oc1.ap-osaka-1.demovcnwr')
      expect(maskedText).not.toContain('ocid1.workrequest.oc1.ap-osaka-1.demosubwr')
      expect(maskedText).not.toContain('ocid1.securitylist.oc1.ap-osaka-1.demosl1234')
      // 必须展示脱敏后格式且保留通用默认路由 ::/0
      expect(maskedText).toContain('2001:db8:••••/56')
      expect(maskedText).toContain('2001:db8:••••/64')
      expect(maskedText).toContain('ocid1.workrequest•••cnwr')
      expect(maskedText).toContain('ocid1.workrequest•••ubwr')
      expect(maskedText).toContain('::/0')

      // 关闭隐私模式后必须响应式立刻还原明文（证明非一次性静态替换）
      H.state.privacyMode = false
      await H.vue.nextTick()
      const plainText = banner!.textContent
      expect(plainText).toContain('2001:db8:2::88')
      expect(plainText).toContain('2001:db8:2::/56')
      expect(plainText).toContain('2001:db8:2::/64')
      expect(plainText).toContain('ocid1.workrequest.oc1.ap-osaka-1.demovcnwr')

      // 2) 失败横幅（completedSteps + warnings + workRequestIds）同样响应式脱敏
      H.state.privacyMode = true
      await H.vue.nextTick()
      addIpv6Spy.mockResolvedValueOnce({
        job: {
          id: 'job-priv-fail-2',
          kind: 'instance.enable_ipv6',
          title: '分配 IPv6 地址（osaka-priv）',
          accountId: 'acct-jp',
          instanceId: 'inst-priv-v6',
          status: 'failed',
          progress: 100,
          steps: [],
          error: '已为 VCN (ocid1.vcn.oc1.ap-osaka-1.demovcn99) 提交 2001:db8:9::/56 仍未就绪',
          result: {
            step: 'poll_subnet_ipv6',
            stepLabel: '等待子网 IPv6 /64 前缀生效',
            ociCode: 'Conflict',
            hint: '请稍后重试子网 2001:db8:9::/64',
            partialProgress: {
              completedSteps: ['已为 VCN 开通 IPv6 前缀 2001:db8:9::/56'],
              warnings: ['路由表 ocid1.routetable.oc1.ap-osaka-1.demort77 受限'],
              subnetWorkRequestId: 'ocid1.workrequest.oc1.ap-osaka-1.demofailwr'
            }
          },
          createdAt: new Date().toISOString()
        }
      })
      tabHost.querySelector('[data-add-ipv6-btn]')!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      document.body.querySelector('footer .btn--warning')!.dispatchEvent(makeClickEvent())
      await flushMicrotasks(25)

      const errBanner = tabHost.querySelector('[data-ipv6-error]')
      expect(errBanner).not.toBeNull()
      const errMasked = errBanner!.textContent
      expect(errMasked).not.toContain('2001:db8:9::/56')
      expect(errMasked).not.toContain('2001:db8:9::/64')
      expect(errMasked).not.toContain('ocid1.vcn.oc1.ap-osaka-1.demovcn99')
      expect(errMasked).not.toContain('ocid1.routetable.oc1.ap-osaka-1.demort77')
      expect(errMasked).not.toContain('ocid1.workrequest.oc1.ap-osaka-1.demofailwr')
      expect(errMasked).toContain('2001:db8:••••/56')
      expect(errMasked).toContain('ocid1.workrequest•••ilwr')
    } finally {
      tabApp.unmount()
      modalApp.unmount()
    }
  })

  it('T2-P1-6 + T2-P1-4: 抽屉打开 <1500ms 内写操作后正常发 1 次详情刷新不被吞掉；同弹窗 IPv6 成功 Toast 自动消失（6000ms 而非永驻 0）', async () => {
    const addIpv6Spy = vi.spyOn(H.instancesApi, 'addIpv6').mockResolvedValue({
      job: {
        id: 'job-fast-write-1',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6 地址（fast-vm）',
        accountId: 'acct-jp',
        instanceId: 'inst-fast-1',
        status: 'succeeded',
        progress: 100,
        steps: [],
        summary: '已分配 IPv6',
        result: {
          address: '2001:db8:7000::11',
          vnicId: 'vnic-fast-1',
          steps: ['已分配 IPv6 地址 2001:db8:7000::11']
        },
        createdAt: new Date().toISOString()
      }
    })
    vi.spyOn(H.instancesApi, 'list').mockResolvedValue({ instances: [], sync: { syncing: false, lastSync: '' } })

    const mockInst = {
      id: 'inst-fast-1',
      accountId: 'acct-jp',
      name: 'fast-vm',
      ocidTail: '0011',
      region: 'ap-tokyo-1',
      ad: 'AD-1',
      adFull: 'JP:AP-TOKYO-1-AD-1',
      shape: 'VM.Standard.A1.Flex',
      ocpu: 1,
      memGb: 6,
      baseline: '',
      publicIp: '198.51.100.11',
      privateIp: '10.0.0.11',
      ipv6: [] as string[],
      secondaryIpv4: [] as string[],
      secondaryIpv6: [] as string[],
      sshUser: 'opc',
      osFamily: 'oracle' as const,
      bootGb: 50,
      bootLimitGb: 200,
      vpu: 10,
      runningSince: null,
      note: '',
      createdAt: '',
      state: 'RUNNING' as const
    }
    H.state.instances = [mockInst]

    const detailRef = H.vue.ref({
      instance: { id: 'inst-fast-1', displayName: 'fast-vm', ipv6: '' },
      vnics: [
        {
          vnicId: 'vnic-fast-1',
          attachmentId: 'att-fast-1',
          displayName: 'primary',
          isPrimary: true,
          nicIndex: 0,
          privateIp: '10.0.0.11',
          publicIp: '198.51.100.11',
          publicIpType: 'EPHEMERAL',
          ipv6: [] as string[],
          ipv6Info: [],
          vcnName: 'cfoci-vcn',
          subnetName: 'cfoci-pub',
          macAddress: '02:00:17:00:00:11',
          subnetId: 'sn-fast-1',
          secondaryIps: []
        }
      ],
      bootVolume: null,
      bootVolumeAttachmentId: '',
      blockVolumes: [],
      metadata: null,
      maxVnics: 2
    })
    const detailLoading = H.vue.ref(false)
    const loadDetailSpy = vi.fn(async () => {
      detailLoading.value = true
      await new Promise(r => setTimeout(r, 5))
      detailLoading.value = false
    })
    const mockCtx: any = {
      inst: H.vue.computed(() => H.state.instances[0]),
      account: H.vue.computed(() => ({ id: 'acct-jp', code: 'TYO', alias: 'Tokyo' })),
      detail: detailRef,
      detailLoading,
      orderedVnics: H.vue.computed(() => detailRef.value.vnics ?? []),
      primaryVnic: H.vue.computed(() => detailRef.value.vnics?.[0]),
      secondaryVnics: H.vue.computed(() => []),
      locked: H.vue.computed(() => false),
      getId: () => 'inst-fast-1',
      loadDetail: loadDetailSpy,
      shownIp: (ip: string) => ip
    }

    const timeoutSpy = vi.spyOn(window, 'setTimeout')
    const { app: modalApp } = mountComponent(H.DangerConfirmModal)
    const { host: tabHost, app: tabApp } = mountComponent(H.InstanceNetworkTab, { ctx: mockCtx })
    await H.vue.nextTick()

    try {
      // 模拟抽屉刚刚打开：detailLoading 刚完成（距现在 < 50ms，远小于 1500ms）
      detailLoading.value = true
      await H.vue.nextTick()
      detailLoading.value = false
      await H.vue.nextTick()
      loadDetailSpy.mockClear()

      // 立即在打开抽屉 < 1500ms 内点击分配 IPv6 并确认
      tabHost.querySelector('[data-add-ipv6-btn]')!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      document.body.querySelector('footer .btn--warning')!.dispatchEvent(makeClickEvent())
      await flushMicrotasks(30)

      expect(addIpv6Spy).toHaveBeenCalledTimes(1)
      // T2-P1-6 关键断言：写后首次详情刷新绝不被 1500ms 窗口吞掉，必须实发 1 次
      expect(loadDetailSpy).toHaveBeenCalledTimes(1)

      // T2-P1-4 & R2-P2-1 关键断言：同弹窗内已有完整绿色 .ipv6-banner 时，成功 Toast 保持单行紧凑（不重复塞入 dhclient -6 命令复制框）且 6000ms 自动消失
      expect(H.state.toast).not.toBeNull()
      expect(H.state.toast.command).toBeUndefined()
      expect(String(H.state.toast.body ?? '')).not.toContain('\n')
      expect(String(H.state.toast.body ?? '')).not.toContain('dhclient')
      const scheduledToastAutoDismiss = timeoutSpy.mock.calls.some((call) => call[1] === 6000)
      expect(scheduledToastAutoDismiss).toBe(true)
    } finally {
      tabApp.unmount()
      modalApp.unmount()
    }
  })

  it('R2-P2-1: 弹窗关闭后（sameModal=false）IPv6 分配成功仍保留完整诊断与 dhclient -6 命令复制框并持久展示（duration=0）', async () => {
    const inst = {
      id: 'inst-unmounted-v6',
      accountId: 'acct-jp',
      name: 'osa-v6-closed-modal',
      region: 'ap-osaka-1',
      ad: 'AD-1',
      state: 'RUNNING',
      shape: 'VM.Standard.A1.Flex',
      ocpu: 2,
      memGb: 12,
      bootGb: 50,
      vpu: 10,
      publicIp: '198.51.100.77',
      privateIp: '10.0.0.77',
      ipv6: [] as string[],
      secondaryIpv6: [] as string[],
      osFamily: 'ubuntu'
    }
    const detailRef = H.vue.ref({
      instance: { id: 'inst-unmounted-v6', displayName: 'osa-v6-closed-modal', ipv6: '' },
      vnics: [{
        vnicId: 'vnic-closed-1',
        attachmentId: 'att-closed-1',
        displayName: 'Primary VNIC',
        isPrimary: true,
        nicIndex: 0,
        subnetId: 'subnet-1',
        vcnId: 'vcn-1',
        vcnName: 'cfoci-vcn',
        subnetName: 'cfoci-pub',
        macAddress: '02:00:17:00:00:77',
        privateIp: '10.0.0.77',
        publicIp: '198.51.100.77',
        publicIpType: 'EPHEMERAL',
        ipv6: [] as string[],
        ipv6Info: [],
        secondaryIps: []
      }],
      bootVolume: null,
      bootVolumeAttachmentId: '',
      blockVolumes: [],
      metadata: null,
      maxVnics: 2
    })
    const detailLoading = H.vue.ref(false)
    H.state.instances = [inst]
    H.state.accounts = [{ id: 'acct-jp', alias: 'Osaka', code: 'OSK', colorIndex: 2, status: 'ok', regions: ['ap-osaka-1'] }]

    const pendingJob = {
      id: 'job-closed-modal-v6',
      kind: 'instance.enable_ipv6',
      title: '分配 IPv6 地址（osa-v6-closed-modal）',
      accountId: 'acct-jp',
      instanceId: inst.id,
      status: 'running',
      progress: 35,
      steps: [],
      createdAt: new Date().toISOString()
    }
    vi.spyOn(H.instancesApi, 'addIpv6').mockResolvedValue({ job: pendingJob })
    vi.spyOn(H.instancesApi, 'list').mockResolvedValue({ instances: [], sync: { syncing: false, lastSync: '' } })

    const { host: modalHost, app: modalApp } = mountComponent(H.DangerConfirmModal)
    const { host: tabHost, app: tabApp } = mountComponent(H.InstanceNetworkTab, {
      ctx: {
        getId: () => inst.id,
        inst: H.vue.computed(() => inst),
        account: H.vue.computed(() => ({ id: 'acct-jp', code: 'OSK', alias: 'Osaka' })),
        detail: detailRef,
        detailLoading,
        orderedVnics: H.vue.computed(() => detailRef.value.vnics ?? []),
        primaryVnic: H.vue.computed(() => detailRef.value.vnics?.[0]),
        secondaryVnics: H.vue.computed(() => []),
        locked: H.vue.computed(() => false),
        loadDetail: vi.fn(async () => {}),
        shownIp: (ip: string) => ip
      }
    })
    await H.vue.nextTick()

    try {
      tabHost.querySelector('[data-add-ipv6-btn]')!.dispatchEvent(makeClickEvent())
      await H.vue.nextTick()
      document.body.querySelector('footer .btn--warning')!.dispatchEvent(makeClickEvent())
      await flushMicrotasks(20)

      // 模拟用户在任务完成前关闭了详情弹窗（卸载组件 -> isMounted = false -> sameModal = false）
      tabApp.unmount()
      H.state.toast = null
      const timeoutSpy = vi.spyOn(window, 'setTimeout')

      H.applyEvent({
        type: 'job.updated',
        accountId: 'acct-jp',
        instanceId: inst.id,
        data: {
          ...pendingJob,
          status: 'succeeded',
          progress: 100,
          result: {
            address: '2001:db8:4000::99',
            vnicId: 'vnic-closed-1',
            osHint: '请在实例内执行 sudo dhclient -6 获取 IPv6 租约'
          }
        }
      })
      await flushMicrotasks(20)

      expect(H.state.toast).not.toBeNull()
      expect(H.state.toast.command).toBe('sudo netplan apply')
      expect(String(H.state.toast.body ?? '')).toContain('2001:db8:4000::99')
      expect(String(H.state.toast.body ?? '')).toContain('sudo dhclient -6')
      expect(timeoutSpy.mock.calls.some((call) => call[1] === 6000)).toBe(false)
    } finally {
      modalApp.unmount()
      void modalHost
    }
  })

  it('T1-P2-3: WS job.updated(succeeded) 先于 HTTP 202 到达 trackJob 时仅刷新 1 次实例列表并补执行自定义 onSuccess 回调', async () => {
    const listSpy = vi.spyOn(H.instancesApi, 'list').mockResolvedValue({
      instances: [],
      sync: { syncing: false, lastSync: '' }
    })

    const runningJob = {
      id: 'job-race-202',
      kind: 'instance.enable_ipv6',
      title: '分配 IPv6 地址（race-vm）',
      accountId: 'acct-jp',
      instanceId: 'inst-race-1',
      status: 'running',
      progress: 50,
      steps: [],
      createdAt: new Date().toISOString()
    }
    const succeededJob = {
      ...runningJob,
      status: 'succeeded',
      progress: 100,
      summary: '已分配 IPv6',
      result: { address: '2001:db8:8000::88', vnicId: 'vnic-race-1' }
    }

    // 1. 模拟 createJob WS 推送 running 状态
    H.applyEvent({ type: 'job.updated', accountId: 'acct-jp', instanceId: 'inst-race-1', data: runningJob })
    // 2. 模拟 updateJob WS 先于 HTTP 202 到达（此时 jobCallbacks 为空）
    H.applyEvent({ type: 'job.updated', accountId: 'acct-jp', instanceId: 'inst-race-1', data: succeededJob })
    await flushMicrotasks(15)
    expect(listSpy).toHaveBeenCalledTimes(1)

    // 3. 5ms 后 HTTP 202 返回调用 trackJob(job, { onSuccess })
    const customOnSuccess = vi.fn()
    H.state.toast = null
    H.trackJob(succeededJob, { onSuccess: customOnSuccess })
    await flushMicrotasks(15)

    // 关键断言：不重复 refreshInstances()、补执行一次 customOnSuccess、不重复发通用 Toast
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(customOnSuccess).toHaveBeenCalledTimes(1)
    expect(customOnSuccess).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-race-202', status: 'succeeded' }))
    expect(H.state.toast).toBeNull()

    // 4. 即使再次调用 finishJob 也不会重放回调或触发刷新
    H.finishJob(succeededJob)
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(customOnSuccess).toHaveBeenCalledTimes(1)
  })
})
