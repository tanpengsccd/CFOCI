import './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { FakeElement } from './setup-env'
import {
  REFRESH_INTERVAL_PRESETS,
  buildGridTemplate,
  clampColWidth,
  computeTotalMinWidth,
  formatEgressGb,
  groupAndSortAccounts,
  loadPersistedWidths,
  matchesAccountSearch,
  matchesStatusFilter,
  matchesWorkspaceSearch,
  normalizeRefreshInterval,
  paginateItems,
  portMatchesQuery,
  resolveCreatableBadge,
  savePersistedWidths,
  sortWorkspaceInstances,
  type ResizableColumnDef,
  type WorkspaceAccountModel,
  type WorkspaceInstanceModel
} from '@/lib/workspaceTable'
import {
  PAGE_CACHE_KEYS,
  clearAllPageCaches,
  getPageCache,
  isPageCacheFresh,
  resetPageCacheMemoryForTesting,
  setPageCache
} from '@/composables/usePageCache'
import StickyPaginationBar from '@/components/cfsmx/StickyPaginationBar.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import RefreshControlBar from '@/components/cfsmx/RefreshControlBar.vue'
import FirewallRulesModal from '@/components/modals/FirewallRulesModal.vue'
import CreateInstanceDrawer from '@/views/drawers/CreateInstanceDrawer.vue'
import AccountWorkbenchView from '@/views/AccountWorkbenchView.vue'
import HuntView from '@/views/HuntView.vue'
import AppSidebar from '@/components/AppSidebar.vue'
import { formatReleaseVersion, RELEASES_URL, resolveClientBuildInfo } from '@/lib/buildInfo'
import { ApiError, hunt as huntApi, insights as insightsApi, launch as launchApi, network as networkApi, workspace as workspaceApi } from '@/api'
import { state } from '@/store/state'
import { resetSessionState } from '@/store/events'
import { locale } from '@/i18n'
import { routeLocationKey, routerKey } from 'vue-router'

function makeAccount(over: Partial<WorkspaceAccountModel> = {}): WorkspaceAccountModel {
  return {
    id: over.id ?? 'acct-1',
    alias: over.alias ?? 'Tokyo Main',
    code: over.code ?? 'TYO',
    colorIndex: over.colorIndex ?? 1,
    homeRegion: over.homeRegion ?? 'ap-tokyo-1',
    regions: over.regions ?? ['ap-tokyo-1'],
    status: over.status ?? 'ok',
    permScore: 'permScore' in over ? (over.permScore ?? null) : 96,
    activeHuntCount: over.activeHuntCount ?? 0,
    remainingArmOcpu: 'remainingArmOcpu' in over ? (over.remainingArmOcpu ?? null) : 2,
    remainingArmMemGb: 'remainingArmMemGb' in over ? (over.remainingArmMemGb ?? null) : 12,
    remainingAmdMicro: 'remainingAmdMicro' in over ? (over.remainingAmdMicro ?? null) : 2,
    remainingFreeDiskGb: 'remainingFreeDiskGb' in over ? (over.remainingFreeDiskGb ?? null) : 100,
    idleVolumeGb: 'idleVolumeGb' in over ? (over.idleVolumeGb ?? null) : 0,
    idleVolumeCount: 'idleVolumeCount' in over ? (over.idleVolumeCount ?? null) : 0,
    monthlyEgressGb: 'monthlyEgressGb' in over ? (over.monthlyEgressGb ?? null) : 500,
    monthlyEgressLimitGb: over.monthlyEgressLimitGb ?? 10240,
    creatableSummary: over.creatableSummary ?? '',
    resourcesAt: 'resourcesAt' in over ? (over.resourcesAt ?? null) : null
  }
}

function makeInst(over: Partial<WorkspaceInstanceModel> = {}): WorkspaceInstanceModel {
  return {
    id: over.id ?? 'inst-1',
    accountId: over.accountId ?? 'acct-1',
    accountAlias: over.accountAlias ?? 'Tokyo Main',
    accountCode: over.accountCode ?? 'TYO',
    accountColorIndex: over.accountColorIndex ?? 1,
    name: over.name ?? 'tyo-arm-01',
    region: over.region ?? 'ap-tokyo-1',
    ad: over.ad ?? 'AD-1',
    shape: over.shape ?? 'VM.Standard.A1.Flex',
    ocpu: over.ocpu ?? 2,
    memGb: over.memGb ?? 12,
    bootGb: over.bootGb ?? 50,
    vpu: over.vpu ?? 10,
    publicIp: over.publicIp ?? '203.0.113.10',
    privateIp: over.privateIp ?? '10.0.0.10',
    ipv6: over.ipv6 ?? [],
    state: over.state ?? 'RUNNING',
    monthlyEgressGb: 'monthlyEgressGb' in over ? (over.monthlyEgressGb ?? null) : 320,
    openPorts: over.openPorts ?? ['22', '443', '8000-8080'],
    openPortsKnown: over.openPortsKnown ?? true,
    securityListId: 'securityListId' in over ? (over.securityListId ?? null) : 'sl-1',
    securityListName: 'securityListName' in over ? (over.securityListName ?? null) : 'Default Security List',
    securityListIds: over.securityListIds ?? ['sl-1'],
    sharedSubnetInstanceCount: 'sharedSubnetInstanceCount' in over ? (over.sharedSubnetInstanceCount ?? null) : 2
  }
}

describe('CFOCI v3: 分组与平铺多维排序、端口检索与分页引擎', () => {
  const acctA = makeAccount({
    id: 'a', alias: 'Alpha', code: 'TYO',
    monthlyEgressGb: 1200, remainingFreeDiskGb: 50, remainingArmOcpu: 0, remainingArmMemGb: 0, remainingAmdMicro: 1
  })
  const acctB = makeAccount({
    id: 'b', alias: 'Beta', code: 'OSA',
    monthlyEgressGb: 200, remainingFreeDiskGb: 150, remainingArmOcpu: 4, remainingArmMemGb: 24, remainingAmdMicro: 2
  })
  const acctC = makeAccount({
    id: 'c', alias: 'Gamma', code: 'SIN',
    monthlyEgressGb: null, remainingFreeDiskGb: null, remainingArmOcpu: null, remainingArmMemGb: null, remainingAmdMicro: null
  })
  const map = new Map([acctA, acctB, acctC].map(a => [a.id, a]))

  const insts = [
    makeInst({ id: 'i1', accountId: 'a', name: 'arm-4c', ocpu: 4, memGb: 24, bootGb: 100, monthlyEgressGb: 900 }),
    makeInst({ id: 'i2', accountId: 'b', name: 'amd-micro', ocpu: 1, memGb: 1, bootGb: 50, monthlyEgressGb: 120 }),
    makeInst({ id: 'i3', accountId: 'c', name: 'arm-2c', ocpu: 2, memGb: 12, bootGb: 200, monthlyEgressGb: null })
  ]

  it('平铺模式支持全部 6 个排序维度且空值恒排末尾', () => {
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'egress', 'desc').map(i => i.id), ['i1', 'i2', 'i3'])
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'egress', 'asc').map(i => i.id), ['i2', 'i1', 'i3'])
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'disk', 'desc').map(i => i.id), ['i3', 'i1', 'i2'])
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'remainingDisk', 'desc').map(i => i.id), ['i2', 'i1', 'i3'])
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'remainingCores', 'desc').map(i => i.id), ['i2', 'i1', 'i3'])
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'shape', 'desc').map(i => i.id), ['i1', 'i3', 'i2'])
    assert.deepEqual(sortWorkspaceInstances(insts, map, 'shape', 'asc').map(i => i.id), ['i2', 'i3', 'i1'])
  })

  it('分组模式联动重排账号卡片与账号内实例', () => {
    const byRemCores = groupAndSortAccounts([acctA, acctB, acctC], insts, 'remainingCores', 'desc')
    assert.deepEqual(byRemCores.map(g => g.account.id), ['b', 'a', 'c'])

    const byEgress = groupAndSortAccounts([acctA, acctB, acctC], insts, 'egress', 'desc')
    assert.deepEqual(byEgress.map(g => g.account.id), ['a', 'b', 'c'])

    const byDisk = groupAndSortAccounts([acctA, acctB, acctC], insts, 'disk', 'desc')
    assert.deepEqual(byDisk.map(g => g.account.id), ['c', 'a', 'b'])
  })

  it('支持精确端口、端口区间与 all 全通检索，以及状态单选过滤', () => {
    assert.equal(portMatchesQuery(['22', '443', '8000-8080'], '443'), true)
    assert.equal(portMatchesQuery(['22', '443', '8000-8080'], '8040'), true)
    assert.equal(portMatchesQuery(['22', '443', '8000-8080'], '3306'), false)
    assert.equal(portMatchesQuery(['all'], '5432'), true)

    const inst = makeInst({ openPorts: ['22', '8000-8100'], publicIp: '198.51.100.7' })
    assert.equal(matchesWorkspaceSearch(inst, acctA, '8050'), true)
    assert.equal(matchesWorkspaceSearch(inst, acctA, '198.51.100'), true)
    assert.equal(matchesAccountSearch(acctA, [inst], '8050'), true)
    assert.equal(matchesStatusFilter('RUNNING', 'running'), true)
    assert.equal(matchesStatusFilter('STOPPED', 'running'), false)
    assert.equal(matchesStatusFilter('TERMINATED', 'all'), false)
  })

  it('可建结论徽标与流量格式化输出正确', () => {
    assert.equal(resolveCreatableBadge(acctB, 'zh-CN').tone, 'emerald')
    assert.equal(resolveCreatableBadge(acctA, 'zh-CN').tone, 'warning')
    assert.equal(resolveCreatableBadge(makeAccount({ status: 'error' }), 'zh-CN').tone, 'danger')
    assert.equal(formatEgressGb(null), '—')
    assert.equal(formatEgressGb(2048), '2.00 TB')
    assert.equal(formatEgressGb(12.34), '12.3 GB')
  })

  it('分页切片自动夹紧合法页码且校验 10/20/50 合法每页条数', () => {
    const items = Array.from({ length: 45 }, (_, i) => i + 1)
    const p1 = paginateItems(items, 1, 20)
    assert.equal(p1.totalPages, 3)
    assert.equal(p1.startIndex, 1)
    assert.equal(p1.endIndex, 20)
    assert.equal(p1.items.length, 20)

    const clamped = paginateItems(items, 99, 20)
    assert.equal(clamped.page, 3)
    assert.equal(clamped.items.length, 5)

    const fallback = paginateItems(items, 1, 17)
    assert.equal(fallback.pageSize, 20)
  })
})

describe('CFOCI v3: 表头列宽拖拽夹紧、持久化与双击复位', () => {
  const cols: ResizableColumnDef[] = [
    { key: 'instance', labelZh: '实例', labelEn: 'Instance', defaultWidth: 220, minWidth: 160, maxWidth: 400, resizable: true },
    { key: 'ip', labelZh: '公网 IP', labelEn: 'IP', defaultWidth: 160, minWidth: 120, maxWidth: 240, resizable: true },
    { key: 'actions', labelZh: '操作', labelEn: 'Actions', defaultWidth: 240, minWidth: 220, maxWidth: 300, resizable: false }
  ]

  it('列宽拖拽限制在 [minWidth, maxWidth] 并完整持久化与双击复位', () => {
    const mem = new Map<string, string>()
    const store = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v) }
    }
    const key = 'cfoci-cols.test'
    assert.equal(clampColWidth(cols[1]!, 80), 120)
    assert.equal(clampColWidth(cols[1]!, 999), 240)

    savePersistedWidths(key, { ip: 210, instance: 300 }, store)
    const loaded = loadPersistedWidths(key, cols, store)
    assert.deepEqual(loaded, { ip: 210, instance: 300 })
    assert.equal(buildGridTemplate(cols, loaded), '300px 210px 240px')
    assert.equal(computeTotalMinWidth(cols, loaded), 750)

    // 双击复位某列：删掉自定义宽度后回退默认宽度
    delete loaded.ip
    savePersistedWidths(key, loaded, store)
    const afterReset = loadPersistedWidths(key, cols, store)
    assert.equal(afterReset.ip, undefined)
    assert.equal(buildGridTemplate(cols, afterReset), '300px 160px 240px')
  })
})

describe('CFOCI v3: 顶/底毛玻璃翻页停靠条与抬升分段器（零 <select>）', () => {
  it('StickyPaginationBar 使用行内 Radio 10/20/50 替代下拉框并正确触发翻页与条数变更', async () => {
    const page = ref(2)
    const pageSize = ref(20)
    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(StickyPaginationBar, {
          position: 'top',
          totalCount: 65,
          totalPages: 4,
          page: page.value,
          pageSize: pageSize.value,
          'onUpdate:page': (v: number) => { page.value = v },
          'onUpdate:pageSize': (v: number) => { pageSize.value = v }
        })
      }
    }))
    app.mount(target as unknown as Element)
    await nextTick()

    assert.equal(target.querySelectorAll('select').length, 0, 'StickyPaginationBar must not render <select>')
    const radiogroup = target.querySelector('[role="radiogroup"]')
    assert.ok(radiogroup, 'Page size must use accessible radiogroup')
    const radios = target.querySelectorAll('[role="radio"]')
    assert.equal(radios.length, 3, 'Must expose 10 / 20 / 50 radio options')
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'true')

    radios[2]?.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()
    assert.equal(pageSize.value, 50)
    app.unmount()
  })

  it('SegmentedControl 激活态使用抬升卡片表面而非实心翡翠绿抢主 CTA', async () => {
    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(SegmentedControl, {
          modelValue: 'grouped',
          options: [
            { value: 'grouped', label: '按账号分组' },
            { value: 'flat', label: '实例平铺' }
          ],
          ariaLabel: '视图模式'
        })
      }
    }))
    app.mount(target as unknown as Element)
    await nextTick()

    const activeBtn = target.querySelector('[aria-checked="true"]')
    assert.ok(activeBtn)
    const cls = activeBtn.className
    assert.ok(cls.includes('bg-card'), `Expected elevated card surface class, got: ${cls}`)
    assert.ok(!cls.includes('bg-primary'), `SegmentedControl active state must not use solid bg-primary: ${cls}`)
    app.unmount()
  })
})

describe('CFOCI v3: 防火墙顶部一键全通（dry-run + 二次确认 + 409 ETag 防覆盖 + Radio 协议）', () => {
  it('先调用 dry_run=true 预检，经二次确认后携带 expectedEtag 提交，遇 409 展示冲突横幅', async (ctx) => {
    const prevAccounts = state.accounts
    const prevConfirm = state.confirm
    state.accounts = [{
      id: 'acct-fw', alias: 'Tokyo Prod', code: 'TYO', colorIndex: 1,
      tenancyOcid: 'ocid1.tenancy.oc1..demo', tenancyTail: 'demo',
      regions: ['ap-tokyo-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-tokyo-1', createdAt: '',
      quota: { ocpuUsed: 2, ocpuLimit: 4, memUsed: 12, memLimit: 24, blockUsed: 50, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    ctx.after(() => {
      state.accounts = prevAccounts
      state.confirm = prevConfirm
    })

    const initialList = {
      id: 'sl-tokyo-1',
      displayName: 'Default Security List',
      vcnId: 'vcn-1',
      etag: 'etag-v1',
      rulesVersion: 'rv-1',
      noEgress: false,
      allowAllRules: [],
      ingressSecurityRules: [
        { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } }, description: 'SSH' }
      ],
      egressSecurityRules: [
        { protocol: 'all', destination: '0.0.0.0/0', description: 'All egress' }
      ]
    }

    ctx.mock.method(networkApi, 'securityLists', async () => ({ securityLists: [initialList] }))
    const dryMock = ctx.mock.method(networkApi, 'addSecurityRuleDryRun', async () => ({
      dryRun: true as const,
      expectedEtag: 'etag-v1',
      valid: true,
      action: 'add' as const,
      unchanged: false,
      direction: 'ingress' as const,
      warnings: [{ code: 'allow_all_ingress', severity: 'high' as const, message: '公网全通风险提醒' }],
      summary: 'Allow 0.0.0.0/0 all protocols',
      ingressCount: 2,
      egressCount: 1
    }))

    let failWith409 = false
    const addMock = ctx.mock.method(networkApi, 'addSecurityRule', async () => {
      if (failWith409) {
        throw new ApiError(409, { code: 'version_conflict', message: 'ETag mismatch on server' })
      }
      return {
        ...initialList,
        etag: 'etag-v2',
        ingressSecurityRules: [
          ...initialList.ingressSecurityRules,
          { protocol: 'all', source: '0.0.0.0/0', description: 'Allow all' }
        ],
        allowAllRules: [1]
      }
    })

    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(FirewallRulesModal, {
          request: {
            kind: 'firewall',
            instanceId: 'inst-fw-1',
            accountId: 'acct-fw',
            region: 'ap-tokyo-1',
            instanceName: 'tyo-edge-01',
            publicIp: '203.0.113.8',
            securityListId: 'sl-tokyo-1',
            sharedSubnetInstanceCount: 3
          }
        })
      }
    }))
    app.mount(target as unknown as Element)
    await nextTick()
    await new Promise(r => setTimeout(r, 15))
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const allowBtn = doc.querySelector('[data-firewall-allow-all]')
    assert.ok(allowBtn, 'Top allow-all CTA must render inside FirewallRulesModal')
    assert.ok(doc.querySelector('[data-firewall-shared-banner]'), 'Shared subnet warning banner must render when sharedSubnetInstanceCount > 1')
    assert.equal(doc.querySelectorAll('[data-firewall-custom-form] select').length, 0, 'Custom rule form must not use <select>')
    assert.ok(doc.querySelector('[data-firewall-protocol-radio]'), 'Custom rule protocol must use inline Radio')

    // 1. 点击一键放行全部 → 先 dry_run，再进入二次确认框
    allowBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await new Promise(r => setTimeout(r, 15))
    assert.equal(dryMock.mock.calls.length, 1)
    assert.equal((dryMock.mock.calls[0]?.arguments[2] as { preset?: string })?.preset, 'allow_all_in')
    assert.ok(state.confirm, 'DangerConfirmModal must open after dry-run')
    assert.equal(addMock.mock.calls.length, 0, 'Must NOT mutate before user confirms')

    // 2. 模拟 409 ETag 并发冲突 → 拦截并显示冲突提示横幅
    failWith409 = true
    await state.confirm.onConfirm()
    await nextTick()
    assert.equal(addMock.mock.calls.length, 1)
    assert.equal((addMock.mock.calls[0]?.arguments[2] as { confirm?: boolean; expectedEtag?: string })?.confirm, true)
    assert.equal((addMock.mock.calls[0]?.arguments[2] as { expectedEtag?: string })?.expectedEtag, 'etag-v1')
    assert.ok(doc.querySelector('[data-firewall-conflict-banner]'), 'HTTP 409 must surface conflict banner')

    // 3. 冲突解除后再次确认提交成功
    failWith409 = false
    await state.confirm.onConfirm()
    await nextTick()
    assert.equal(doc.querySelector('[data-firewall-conflict-banner]'), null)
    app.unmount()
  })
})

describe('CFOCI v3: 任务队列展示 targetCount 进度与一键「再抢一台同配置」克隆', () => {
  it('展示 已成功 succeededCount / targetCount 台 并调用 POST /api/hunt/:id/clone', async (ctx) => {
    const prevAccounts = state.accounts
    state.accounts = [{
      id: 'acct-h', alias: 'Osaka Lab', code: 'OSA', colorIndex: 2,
      tenancyOcid: 'ocid1.tenancy.oc1..osa', tenancyTail: 'osa',
      regions: ['ap-osaka-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-osaka-1', createdAt: '',
      quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    ctx.after(() => { state.accounts = prevAccounts })

    const baseTask = {
      id: 'hunt-multi-1',
      accountId: 'acct-h',
      region: 'ap-osaka-1',
      name: 'osa-arm-batch',
      displayName: 'osa-arm-batch',
      state: 'running',
      targetCount: 3,
      succeededCount: 1,
      createdInstanceIds: [{ id: 'inst-won-1', displayName: 'osa-arm-batch-1' }],
      attempts: 12,
      intervalSeconds: 60,
      precheckCapacity: true,
      lastClass: '',
      lastError: '',
      lastAd: 'AD-1',
      lastTryAt: new Date().toISOString(),
      nextAt: new Date(Date.now() + 30_000).toISOString(),
      instanceId: 'inst-won-1',
      maxAttempts: 0,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      shape: 'VM.Standard.A1.Flex',
      ocpus: 2,
      memoryGb: 12,
      ads: ['AD-1']
    }

    ctx.mock.method(huntApi, 'list', async () => ({
      tasks: [baseTask],
      limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 }
    }))
    const cloneMock = ctx.mock.method(huntApi, 'clone', async (id: string, body?: { targetCount?: number; startImmediately?: boolean }) => ({
      task: {
        ...baseTask,
        id: `${id}-clone-1`,
        name: 'osa-arm-batch-2',
        targetCount: body?.targetCount ?? 1,
        succeededCount: 0,
        createdInstanceIds: []
      }
    }))

    const target = new FakeElement('DIV')
    const app = createApp(HuntView)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) { return () => h('a', {}, slots.default?.()) }
    }))
    app.provide(routeLocationKey, { path: '/tasks', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()
    await new Promise(r => setTimeout(r, 15))
    await nextTick()

    const progressChip = target.querySelector('[data-hunt-progress]')
    assert.ok(progressChip, 'Must render succeededCount / targetCount progress chip')
    assert.match(progressChip.textContent, /1\s*\/\s*3/)

    const createdList = target.querySelector('[data-hunt-created-list]')
    assert.ok(createdList && createdList.textContent.includes('osa-arm-batch-1'))

    const cloneBtn = target.querySelector('[data-hunt-clone]')
    assert.ok(cloneBtn, 'Must render 1-click same-config clone button')
    cloneBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await new Promise(r => setTimeout(r, 15))
    await nextTick()

    assert.equal(cloneMock.mock.calls.length, 1)
    assert.equal(cloneMock.mock.calls[0]?.arguments[0], 'hunt-multi-1')
    assert.deepEqual(cloneMock.mock.calls[0]?.arguments[1], { targetCount: 1, startImmediately: true })
    assert.equal(target.querySelectorAll('[data-hunt-task-id]').length, 2, 'Cloned task must appear immediately in task queue')

    app.unmount()
  })

  it('CreateInstanceDrawer 锁定账号并支持 targetCount=3 与行内 Radio 短枚举提交 POST /api/hunt', async (ctx) => {
    const prevAccounts = state.accounts
    const prevDrawer = state.drawer
    const prevConfirm = state.confirm
    state.accounts = [{
      id: 'acct-lock', alias: 'Singapore Free', code: 'SIN', colorIndex: 3,
      tenancyOcid: 'ocid1.tenancy.oc1..sin', tenancyTail: 'sin',
      regions: ['ap-singapore-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-singapore-1', createdAt: '',
      quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    state.drawer = {
      kind: 'create-instance',
      defaultMode: 'hunt',
      accountId: 'acct-lock',
      region: 'ap-singapore-1',
      lockedAccount: true
    }
    ctx.after(() => {
      state.accounts = prevAccounts
      state.drawer = prevDrawer
      state.confirm = prevConfirm
    })

    ctx.mock.method(launchApi, 'presets', async () => ({ presets: [] }))
    ctx.mock.method(launchApi, 'availabilityDomains', async () => ({
      availabilityDomains: [{ id: 'ad-1', name: 'xxxx:AP-SINGAPORE-1-AD-1' }, { id: 'ad-2', name: 'xxxx:AP-SINGAPORE-1-AD-2' }]
    }))
    ctx.mock.method(launchApi, 'shapes', async () => ({
      shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 4, memoryInGBs: 24, ocpuOptions: { min: 1, max: 4 }, memoryOptions: { minInGBs: 1, maxInGBs: 24, maxPerOcpuInGBs: 6 } }]
    }))
    ctx.mock.method(launchApi, 'images', async () => ({
      images: [{ id: 'img-ubuntu-arm', displayName: 'Canonical-Ubuntu-24.04-aarch64', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: new Date().toISOString() }]
    }))
    ctx.mock.method(networkApi, 'subnets', async () => ({ subnets: [] }))
    ctx.mock.method(insightsApi, 'quota', async () => ({ quotas: [] }))
    ctx.mock.method(huntApi, 'list', async () => ({
      tasks: [],
      limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 }
    }))
    const createMock = ctx.mock.method(huntApi, 'create', async (input: any) => ({
      task: { id: 'hunt-created-3', ...input, state: 'running', attempts: 0, succeededCount: 0 },
      notice: 'Hunt started'
    }))

    const target = new FakeElement('DIV')
    const app = createApp(CreateInstanceDrawer)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()
    await new Promise(r => setTimeout(r, 25))
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const lockedBadge = doc.querySelector('[data-locked-account-badge]')
    assert.ok(lockedBadge && lockedBadge.textContent.includes('[SIN]'), 'Locked account badge must show [SIN]')
    assert.equal(doc.querySelectorAll('[data-create-instance-modal] select').length, 0, 'Must have zero native <select>')
    assert.ok(doc.querySelector('[data-hunt-target-radio]'), 'Target count inline Radio must render')
    assert.ok(doc.querySelector('[data-launch-vpu-radio]'), 'VPU inline Radio must render')
    assert.ok(doc.querySelector('[data-launch-ad-radio]'), 'AD inline Radio must render')

    // 选择「3 台」目标抢机台数并点击提交
    const targetRadios = doc.querySelector('[data-hunt-target-radio]')!.querySelectorAll('[role="radio"]')
    targetRadios[2]!.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()

    const submitBtn = doc.querySelector('[data-launch-submit]')
    assert.ok(submitBtn && !submitBtn.disabled, 'Submit button must be enabled once options load')
    submitBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()

    assert.ok(state.confirm, 'Launch/Hunt submit must open DangerConfirmModal')
    await state.confirm.onConfirm()
    await nextTick()

    assert.equal(createMock.mock.calls.length, 1)
    const sent = createMock.mock.calls[0]?.arguments[0] as Record<string, unknown>
    assert.equal(sent.accountId, 'acct-lock')
    assert.equal(sent.region, 'ap-singapore-1')
    assert.equal(sent.targetCount, 3)
    assert.equal(sent.vpu, 10)
    assert.deepEqual(sent.availabilityDomains, ['xxxx:AP-SINGAPORE-1-AD-1', 'xxxx:AP-SINGAPORE-1-AD-2'])

    app.unmount()
  })
})

describe('CFOCI v3: 静态规范门禁（零原生 <select>、零裸 Unicode UI 图标、平滑 0fr->1fr 折叠）', () => {
  const v3Files = [
    'src/views/AccountWorkbenchView.vue',
    'src/components/modals/FirewallRulesModal.vue',
    'src/components/modals/InstanceMoreMenu.vue',
    'src/components/cfsmx/StickyPaginationBar.vue',
    'src/components/cfsmx/RefreshControlBar.vue',
    'src/views/drawers/CreateInstanceDrawer.vue',
    'src/features/automation/BatchHuntDrawer.vue',
    'src/views/HuntView.vue',
    'src/components/BootVolumeEditor.vue'
  ]

  it('v3 核心页面与弹窗零原生 <select>、零 <details>、零裸 Unicode UI 图标（全站 .vue 静态防回流门禁）', () => {
    for (const rel of v3Files) {
      const code = readFileSync(rel, 'utf8')
      const tpl = (code.match(/<template>([\s\S]*)<\/template>/)?.[1] ?? '').replace(/<!--[\s\S]*?-->/g, '')
      assert.equal(/<select[\s>]/i.test(tpl), false, `${rel} must not contain native <select>`)
      assert.equal(/<details[\s>]/i.test(tpl), false, `${rel} must not contain native <details>`)
    }

    // 全站递归扫描所有 .vue 与 i18n 文案文件，拦截裸 Unicode UI 图标回流（P1-1 / P2-04）
    const walkExt = (dir: string, ext: string): string[] => {
      const out: string[] = []
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) out.push(...walkExt(full, ext))
        else if (name.endsWith(ext)) out.push(full)
      }
      return out
    }
    const rawUnicodeUiPattern = /[✓✔✕✗○●›↗ℹ⬡⚠▴▾▸▼▶⌃⌄🔒◉◡⧉⋯▤▣◷¤]/
    const targets = [
      ...walkExt('src', '.vue'),
      ...walkExt('src/i18n/messages', '.ts')
    ]
    for (const file of targets) {
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('<!--')) continue
        assert.equal(
          rawUnicodeUiPattern.test(trimmed),
          false,
          `${file}:${i + 1} must use @iconify/vue Tabler SVG instead of raw Unicode UI symbol: ${trimmed}`
        )
      }
    }
  })

  it('QA Round 1 静态规范与代码健壮性防回流（P1-01/03、P2-02/03/06、P3-01/02/03/04）', () => {
    // P3-02: ApiError 安全解析嵌套 { error: { code, message } }，绝不输出 [object Object]
    const nestedErr = new ApiError(409, {
      error: { code: 'version_conflict', message: 'ETag 已变更，请先刷新' }
    })
    assert.equal(nestedErr.code, 'version_conflict')
    assert.equal(nestedErr.message, 'ETag 已变更，请先刷新')
    assert.equal(nestedErr.message.includes('[object Object]'), false)

    // P2-02: FirewallRulesModal 不得引用未定义 --row-hover 且必须有 -webkit-backdrop-filter
    const fwCode = readFileSync('src/components/modals/FirewallRulesModal.vue', 'utf8')
    assert.equal(fwCode.includes('--row-hover'), false, 'FirewallRulesModal must not reference undefined --row-hover')
    assert.match(fwCode, /-webkit-backdrop-filter:\s*blur\(8px\)/)
    assert.match(fwCode, /btn--warning[\s\S]*data-firewall-allow-all/)

    // P2-03: 浅色 --info 对比度升级至 #0369a1 (>= 5.32:1 on #eff6ff)
    const tokensCode = readFileSync('src/styles/tokens.css', 'utf8')
    assert.match(tokensCode, /--info:\s*#0369a1/i)

    // P2-06: LoginView 零紫光 --acct-6
    const loginCode = readFileSync('src/views/LoginView.vue', 'utf8')
    assert.equal(loginCode.includes('--acct-6'), false, 'LoginView must not use purple glow --acct-6')

    // P3-01: CollapsibleSection 外框补齐 overflow-clip bg-clip-padding
    const csCode = readFileSync('src/components/cfsmx/CollapsibleSection.vue', 'utf8')
    assert.match(csCode, /overflow-clip/)
    assert.match(csCode, /bg-clip-padding/)

    // P3-03: InstanceMoreMenu 接入统一 useOverlayStack 栈
    const moreCode = readFileSync('src/components/modals/InstanceMoreMenu.vue', 'utf8')
    assert.match(moreCode, /useOverlayStack/)

    // P3-04: 旧版 4 步向导死代码已彻底清除
    for (const dead of [
      'src/features/launch/StepAccountRegion.vue',
      'src/features/launch/StepShapeQuota.vue',
      'src/features/launch/StepImageNetwork.vue',
      'src/features/launch/StepInitConfirm.vue',
      'src/features/launch/launch.css'
    ]) {
      assert.equal(existsSync(dead), false, `Dead v2 launch file should be removed: ${dead}`)
    }
  })

  it('AccountWorkbenchView 使用 CSS Grid 0fr->1fr 平滑折叠、单行 flex-nowrap、收敛列宽与分层 .acct-chip 防 390px 擦边', () => {
    const code = readFileSync('src/views/AccountWorkbenchView.vue', 'utf8')
    assert.match(code, /grid-template-rows:\s*0fr/)
    assert.match(code, /grid-template-rows:\s*1fr/)
    assert.match(code, /flex-wrap:\s*nowrap/)
    assert.match(code, /data-resize-handle/)
    assert.match(code, /wb-td--col/)
    assert.match(code, /wb-td--col-end/)
    assert.match(code, /@layer components\s*\{\s*\.acct-chip\b/)
    assert.match(code, /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*?\.acct-chip--perm\s*\{\s*display:\s*none;\s*\}/)
  })
})

describe('CFOCI v3 缓存与限流优化：L1 页面缓存、OCI 友好 RefreshControlBar 与配额超时温和降级', () => {
  it('L1 页面缓存支持内存 + sessionStorage 持久化、60s 新鲜度判定与登出/401 全量清空', () => {
    clearAllPageCaches()
    const t0 = 1_700_000_000_000
    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, { ok: true, seq: 1 }, t0)
    const memHit = getPageCache<{ ok: boolean; seq: number }>(PAGE_CACHE_KEYS.workspaceSummary)
    assert.ok(memHit)
    assert.equal(memHit.data.seq, 1)
    assert.equal(isPageCacheFresh(memHit, 60_000, t0 + 30_000), true)
    assert.equal(isPageCacheFresh(memHit, 60_000, t0 + 60_000), false)

    // 模拟 F5 刷新浏览器：清空内存 Map，仍可从 sessionStorage 0ms 瞬时恢复
    resetPageCacheMemoryForTesting()
    const sessionHit = getPageCache<{ ok: boolean; seq: number }>(PAGE_CACHE_KEYS.workspaceSummary)
    assert.ok(sessionHit)
    assert.equal(sessionHit.data.seq, 1)

    // 会话重置（登出 / 401）必须彻底清空所有 L1 缓存，不泄露跨会话信息
    resetSessionState()
    assert.equal(getPageCache(PAGE_CACHE_KEYS.workspaceSummary), null)
  })

  it('RefreshControlBar 默认手动(0)、迁移旧 15/30/60s 至 0、仅暴露 手动/5分/15分/30分 并支持冷却倒计时与部分缓存态', async (ctx) => {
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    ctx.after(() => { locale.value = prevLocale })
    assert.deepEqual([...REFRESH_INTERVAL_PRESETS], [0, 300, 900, 1800])
    assert.equal(normalizeRefreshInterval(null), 0)
    assert.equal(normalizeRefreshInterval('15'), 0)
    assert.equal(normalizeRefreshInterval('30'), 0)
    assert.equal(normalizeRefreshInterval('60'), 0)
    assert.equal(normalizeRefreshInterval('180'), 0)
    assert.equal(normalizeRefreshInterval('300'), 300)
    assert.equal(normalizeRefreshInterval('900'), 900)
    assert.equal(normalizeRefreshInterval('1800'), 1800)

    // 模拟老浏览器遗留 60s 配置 → 挂载时自动降级迁移回 0（手动）
    const key = 'cfoci-test-refresh-migrate'
    localStorage.setItem(key, '60')

    const refreshed: boolean[] = []
    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(RefreshControlBar, {
          storageKey: key,
          updatedAt: new Date().toISOString(),
          cached: true,
          syncState: 'partial',
          cooldownSec: 38,
          warningText: 'ap-osaka-1 配额查询超时，已沿用上次缓存',
          onRefresh: (force: boolean) => { refreshed.push(force) }
        })
      }
    }))
    app.mount(target as unknown as Element)
    await nextTick()

    // 1. 老 60s 已被写回 0，且默认选中「手动」
    assert.equal(localStorage.getItem(key), '0')
    const radios = target.querySelectorAll('[role="radio"]')
    assert.equal(radios.length, 4, 'Must only offer Manual / 5m / 15m / 30m')
    assert.deepEqual(radios.map(r => r.textContent.trim()), ['手动', '5分', '15分', '30分'])
    assert.equal(radios[0]?.getAttribute('aria-checked'), 'true')

    // 2. 冷却期按钮禁用并展示「冷却 38s」+ 防限流 Hover 说明
    const btn = target.querySelector('[data-refresh-btn]')
    assert.ok(btn)
    assert.equal(btn.disabled, true)
    assert.match(btn.textContent, /冷却\s*38s/)
    assert.match(btn.getAttribute('title') || '', /45 秒/)

    // 冷却期内点击不会触发 refresh 事件
    btn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    assert.equal(refreshed.length, 0)

    // 3. 状态胶囊准确展示「部分缓存（配额超时已沿用缓存）」
    const pill = target.querySelector('[data-refresh-status-pill]')
    assert.ok(pill)
    assert.equal(pill.getAttribute('data-sync-tone'), 'partial')
    assert.match(pill.textContent, /部分缓存（配额超时已沿用缓存）/)

    app.unmount()
    localStorage.removeItem(key)
  })

  it('AccountWorkbenchView 切页复用 L1 缓存不重复请求，且配额超时不计入顶部异常、温和展示缓存胶囊与单号重试', async (ctx) => {
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    clearAllPageCaches()
    const prevLoading = state.loading
    const prevAccounts = state.accounts
    const prevInstances = state.instances
    state.loading = false
    state.accounts = []
    state.instances = []
    ctx.after(() => {
      locale.value = prevLocale
      clearAllPageCaches()
      state.loading = prevLoading
      state.accounts = prevAccounts
      state.instances = prevInstances
    })

    const mockSummary = {
      accounts: [{
        id: 'acct-osa',
        alias: 'Osaka Prod',
        name: 'Osaka Prod',
        code: 'OSA',
        colorIndex: 2,
        color: 2,
        tenancyOcid: 'ocid1.tenancy.oc1..osa',
        userOcid: 'ocid1.user.oc1..osa',
        fingerprint: 'aa:bb',
        defaultRegion: 'ap-osaka-1',
        compartmentOcid: 'ocid1.tenancy.oc1..osa',
        enabled: true,
        status: 'ok' as const,
        statusMessage: '',
        lastError: '',
        lastCheckedAt: new Date().toISOString(),
        subscribedRegions: ['ap-osaka-1'],
        homeRegion: 'ap-osaka-1',
        regions: ['ap-osaka-1'],
        email: '',
        tenancyName: 'osa',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        activeHuntCount: 0,
        permScore: 100,
        remainingArmOcpu: 2,
        remainingArmMemGb: 12,
        remainingAmdMicro: 2,
        remainingFreeDiskGb: 150,
        idleVolumeGb: 0,
        idleVolumeCount: 0,
        monthlyEgressGb: 12.5,
        monthlyEgressLimitGb: 10240,
        creatableSummary: 'ARM 2 核 / 12 GB · AMD Micro 2 台 · 磁盘 150 GB',
        quotaEstimated: false,
        resourcesAt: new Date().toISOString(),
        syncState: 'partial' as const,
        syncWarning: 'ap-osaka-1 配额查询超时，已沿用上次缓存',
        syncedAt: Date.now(),
        quotaSyncedAt: Date.now() - 120_000,
        cooldownUntil: null,
        cooldownRemainingSec: 0,
        rateLimited: false
      }],
      instances: [],
      meta: {
        cached: true,
        syncedAt: Date.now(),
        cooldownRemainingSec: 0,
        rateLimited: false,
        warnings: ['ap-osaka-1 配额查询超时，已沿用上次缓存']
      }
    }

    const summaryMock = ctx.mock.method(workspaceApi, 'summary', async () => mockSummary)

    const mountWorkbench = async () => {
      const target = new FakeElement('DIV')
      const app = createApp(AccountWorkbenchView)
      app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
      app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
      app.mount(target as unknown as Element)
      await nextTick()
      await new Promise(r => setTimeout(r, 15))
      await nextTick()
      return { target, app }
    }

    // 第 1 次进入工作台：请求 1 次 GET /api/workspace/summary（不带 refresh=true）
    const first = await mountWorkbench()
    assert.equal(summaryMock.mock.calls.length, 1)
    assert.equal(summaryMock.mock.calls[0]?.arguments[0], false)

    // 顶部 KPI 显示「全部在线」，绝不报红「1 异常」
    assert.match(first.target.textContent, /全部在线/)
    assert.equal(first.target.textContent.includes('1 异常'), false)

    // 账号卡片内展示温和琥珀提示胶囊与单账号「重试刷新」按钮，绝无红底 role="alert"
    const warnEl = first.target.querySelector('[data-account-sync-warning]')
    assert.ok(warnEl, 'Must render mild amber sync warning capsule')
    assert.match(warnEl.textContent, /ap-osaka-1 配额查询超时，已沿用上次缓存/)
    assert.equal(first.target.querySelector('[data-account-card] [role="alert"]'), null, 'Must NOT render red destructive error alert on quota timeout')

    // 卸载再重新挂载（模拟切换路由后再切回工作台）：60s 内直接复用 L1 缓存，0 次多余请求！
    first.app.unmount()
    const second = await mountWorkbench()
    assert.equal(summaryMock.mock.calls.length, 1, 'Returning to workbench within 60s must reuse L1 cache without refetching')

    // 点击该账号专属「重试刷新」按钮 → 精准触发 summary(true, 'acct-osa')
    const retryBtn = second.target.querySelector('[data-account-retry-btn]')
    assert.ok(retryBtn, 'Must expose per-account retry refresh button')
    retryBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await new Promise(r => setTimeout(r, 15))
    assert.equal(summaryMock.mock.calls.length, 2)
    assert.equal(summaryMock.mock.calls[1]?.arguments[0], true)
    assert.equal(summaryMock.mock.calls[1]?.arguments[1], 'acct-osa')

    second.app.unmount()
  })
})

describe('CFOCI v3 双通道发布体系：版本与发布通道前端解析及侧栏展示', () => {
  it('formatReleaseVersion 与 resolveClientBuildInfo 正确合并服务端与构建元数据并过滤 unknown', () => {
    assert.equal(formatReleaseVersion('3.0.0'), 'v3.0.0')
    assert.equal(formatReleaseVersion('v3.0.0'), 'v3.0.0')
    assert.equal(formatReleaseVersion('3.1.0-beta.1'), 'v3.1.0-beta.1')
    assert.equal(formatReleaseVersion('dev'), '')
    assert.equal(formatReleaseVersion('unknown'), '')

    // 1. 服务端显式返回 beta 与 commit
    assert.deepEqual(
      resolveClientBuildInfo(
        { version: '3.0.0', channel: 'beta', commit: 'A1B2C3D4E5' },
        { version: '3.0.0', channel: 'stable', commit: '' }
      ),
      { version: '3.0.0', channel: 'beta', commit: 'a1b2c3d' }
    )

    // 2. Cloudflare Workers Builds beta 分支构建期注入（服务端未配 CFOCI_CHANNEL）
    assert.deepEqual(
      resolveClientBuildInfo(
        { version: '3.0.0', channel: 'stable' },
        { version: '3.0.0', channel: 'beta', commit: 'deadbee' }
      ),
      { version: '3.0.0', channel: 'beta', commit: 'deadbee' }
    )

    // 3. 正式版且无 commit 或 unknown 时保持干净空串
    assert.deepEqual(
      resolveClientBuildInfo(
        { version: '3.0.0', channel: 'stable', commit: 'unknown' },
        { version: '3.0.0', channel: 'stable', commit: '' }
      ),
      { version: '3.0.0', channel: 'stable', commit: '' }
    )
  })

  it('AppSidebar 正式版仅展示 CFOCI v3.0.0 与 Releases 链接，Beta 通道追加克制 Beta 徽标', async (ctx) => {
    const prevVersion = state.version
    const prevChannel = state.channel
    const prevCommit = state.commit
    ctx.after(() => {
      state.version = prevVersion
      state.channel = prevChannel
      state.commit = prevCommit
    })

    state.version = '3.0.0'
    state.channel = 'stable'
    state.commit = ''

    const target = new FakeElement('DIV')
    const app = createApp(AppSidebar)
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) {
        return () => h('a', { href: '#/' }, slots.default?.())
      }
    }))
    app.mount(target as unknown as Element)
    await nextTick()

    const verLink = target.querySelector('[data-sidebar-version]')
    assert.ok(verLink, 'Sidebar footer must render version link')
    assert.equal(verLink.getAttribute('href'), RELEASES_URL)
    assert.equal(verLink.getAttribute('target'), '_blank')
    assert.equal(verLink.getAttribute('rel'), 'noopener noreferrer')
    assert.match(verLink.textContent, /CFOCI v3\.0\.0/)
    assert.equal(target.querySelector('[data-channel-badge="beta"]'), null, 'Stable channel must not show Beta badge')

    state.channel = 'beta'
    state.commit = 'abc1234'
    await nextTick()
    const betaBadge = target.querySelector('[data-channel-badge="beta"]')
    assert.ok(betaBadge, 'Beta channel must render restrained Beta badge')
    assert.equal(betaBadge.textContent.trim(), 'Beta')

    app.unmount()
  })
})
