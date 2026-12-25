import './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { routeLocationKey, routerKey } from 'vue-router'
import { FakeElement, FakeKeyboardEvent } from './setup-env'
import {
  ApiError,
  accounts as accountsApi,
  apiMcp,
  auth as authApi,
  http,
  hunt as huntApi,
  insights as insightsApi,
  instances as instancesApi,
  jobs as jobsApi,
  launch as launchApi,
  network as networkApi,
  workspace as workspaceApi
} from '@/api'
import type { JobDTO, WorkspaceSummaryDTO } from '@/api/types'
import {
  HUNT_DIRTY_EVENT,
  PAGE_CACHE_KEYS,
  clearAllPageCaches,
  getPageCache,
  markHuntDirty,
  markWorkspaceDirty,
  setPageCache
} from '@/composables/usePageCache'
import { useOverlayStack } from '@/composables/useOverlayStack'
import { ALWAYS_FREE, armFreeText } from '@/lib/freetier'
import { formatBitRate } from '@/lib/format'
import { safeStorageGet, safeStorageGetNullable, safeStorageRemove, safeStorageSet } from '@/lib/safeStorage'
import { formatTrafficBps } from '@/lib/wave3'
import { clearAllUndoTasks, scheduleUndoAction, useBottomStack } from '@/store/bottomStack'
import { applyEvent, resetSessionState } from '@/store/events'
import { finishJob } from '@/store/jobs'
import { clearSecondaryAuth, requestSecondaryPassword, secondaryAuthState } from '@/store/secondaryAuth'
import { state } from '@/store/state'
import { locale } from '@/i18n'
import FirewallRulesModal from '@/components/modals/FirewallRulesModal.vue'
import AccountWorkbenchView from '@/views/AccountWorkbenchView.vue'
import CreateInstanceDrawer from '@/views/drawers/CreateInstanceDrawer.vue'
import HuntView from '@/views/HuntView.vue'
import JobsView from '@/views/JobsView.vue'
import ApiMcpView from '@/views/ApiMcpView.vue'

function flushTick(ms = 20): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeAccountDTO(over: Partial<WorkspaceSummaryDTO['accounts'][number]> = {}): WorkspaceSummaryDTO['accounts'][number] {
  return {
    id: over.id ?? 'acct-1',
    alias: over.alias ?? 'Tokyo Main',
    name: over.name ?? over.alias ?? 'Tokyo Main',
    code: over.code ?? 'TYO',
    colorIndex: over.colorIndex ?? 1,
    color: over.color ?? 1,
    tenancyOcid: over.tenancyOcid ?? 'ocid1.tenancy.oc1..demo',
    userOcid: over.userOcid ?? 'ocid1.user.oc1..demo',
    fingerprint: over.fingerprint ?? 'aa:bb',
    defaultRegion: over.defaultRegion ?? 'ap-tokyo-1',
    compartmentOcid: over.compartmentOcid ?? 'ocid1.tenancy.oc1..demo',
    enabled: over.enabled ?? true,
    status: over.status ?? 'ok',
    statusMessage: over.statusMessage ?? '',
    lastError: over.lastError ?? '',
    lastCheckedAt: over.lastCheckedAt ?? new Date().toISOString(),
    subscribedRegions: over.subscribedRegions ?? ['ap-tokyo-1'],
    homeRegion: over.homeRegion ?? 'ap-tokyo-1',
    regions: over.regions ?? ['ap-tokyo-1'],
    email: over.email ?? 'demo@example.com',
    tenancyName: over.tenancyName ?? 'demo',
    createdAt: over.createdAt ?? new Date().toISOString(),
    updatedAt: over.updatedAt ?? new Date().toISOString(),
    activeHuntCount: over.activeHuntCount ?? 0,
    permScore: over.permScore ?? 100,
    remainingArmOcpu: over.remainingArmOcpu ?? 2,
    remainingArmMemGb: over.remainingArmMemGb ?? 12,
    remainingAmdMicro: over.remainingAmdMicro ?? 2,
    remainingFreeDiskGb: over.remainingFreeDiskGb ?? 150,
    idleVolumeGb: over.idleVolumeGb ?? 0,
    idleVolumeCount: over.idleVolumeCount ?? 0,
    monthlyEgressGb: over.monthlyEgressGb ?? 10,
    monthlyEgressLimitGb: over.monthlyEgressLimitGb ?? 10240,
    creatableSummary: over.creatableSummary ?? '',
    quotaEstimated: over.quotaEstimated ?? false,
    resourcesAt: over.resourcesAt ?? new Date().toISOString(),
    syncState: over.syncState ?? 'cached',
    syncWarning: over.syncWarning ?? '',
    syncedAt: over.syncedAt ?? Date.now(),
    quotaSyncedAt: over.quotaSyncedAt ?? Date.now(),
    cooldownUntil: 'cooldownUntil' in over ? (over.cooldownUntil ?? null) : null,
    cooldownRemainingSec: over.cooldownRemainingSec ?? 0,
    rateLimited: over.rateLimited ?? false,
    pendingRefresh: over.pendingRefresh ?? false
  }
}

describe('Stage 1B [M-P1-25]: setup-env 后代选择器真实匹配自检（杜绝假通过）', () => {
  it('反例验证：[data-firewall-custom-form] select 与 [data-account-card] [role="alert"] 真实命中嵌套节点', () => {
    const root = new FakeElement('DIV')

    const form = new FakeElement('FORM')
    form.setAttribute('data-firewall-custom-form', '')
    const nestedWrap = new FakeElement('DIV')
    const badSelect = new FakeElement('SELECT')
    nestedWrap.appendChild(badSelect)
    form.appendChild(nestedWrap)

    const outsideSelect = new FakeElement('SELECT')
    root.appendChild(form)
    root.appendChild(outsideSelect)

    const card = new FakeElement('ARTICLE')
    card.setAttribute('data-account-card', '')
    const alertDiv = new FakeElement('DIV')
    alertDiv.setAttribute('role', 'alert')
    alertDiv.className = 'err-banner danger'
    card.appendChild(alertDiv)
    root.appendChild(card)

    assert.equal(root.querySelectorAll('[data-firewall-custom-form] select').length, 1)
    assert.equal(root.querySelectorAll('[data-firewall-custom-form] select')[0], badSelect)
    assert.equal(root.querySelector('[data-account-card] [role="alert"]'), alertDiv)
    assert.equal(root.querySelector('[data-account-card] > div.err-banner[role="alert"]'), alertDiv)
    assert.equal(alertDiv.closest('[data-account-card]'), card)
    assert.equal(outsideSelect.closest('[data-firewall-custom-form]'), null)
  })
})

describe('Stage 1B [M-P0-04]: 防火墙删规则 409 乐观锁（If-Match + expectedRulesVersion + 冻结 ETag 不可被 dry-run 覆盖）', () => {
  it('deleteSecurityRuleDryRun 与 deleteSecurityRule 同步透传 If-Match 头与 body/query 版本锚点', async (ctx) => {
    const delMock = ctx.mock.method(http, 'del', async () => ({ dryRun: true, valid: true }))

    await networkApi.deleteSecurityRuleDryRun('acct-1', 'sl-1', {
      region: 'ap-tokyo-1',
      direction: 'ingress',
      index: 0,
      expectedEtag: 'etag-frozen-1',
      expectedRulesVersion: 'rv-frozen-1'
    })

    await networkApi.deleteSecurityRule('acct-1', 'sl-1', {
      region: 'ap-tokyo-1',
      direction: 'ingress',
      index: 0,
      confirm: true,
      expectedEtag: 'etag-frozen-1',
      expectedRulesVersion: 'rv-frozen-1'
    })

    assert.equal(delMock.mock.calls.length, 2)
    for (const call of delMock.mock.calls) {
      const opts = call.arguments[1] as {
        headers?: Record<string, string>
        query?: Record<string, unknown>
        body?: Record<string, unknown>
      }
      assert.equal(opts.headers?.['If-Match'], 'etag-frozen-1')
      assert.equal(opts.query?.expectedEtag, 'etag-frozen-1')
      assert.equal(opts.query?.expectedRulesVersion, 'rv-frozen-1')
      assert.equal(opts.body?.expectedEtag, 'etag-frozen-1')
      assert.equal(opts.body?.expectedRulesVersion, 'rv-frozen-1')
    }
  })

  it('FirewallRulesModal 删除规则始终使用冻结快照 frozen.etag / frozen.rulesVersion，严禁用 dry.expectedEtag 覆盖，遇 409 展示冲突横幅', async (ctx) => {
    const prevAccounts = state.accounts
    const prevConfirm = state.confirm
    state.accounts = [{
      id: 'acct-del', alias: 'Tokyo Del', code: 'TYO', colorIndex: 1,
      tenancyOcid: 'ocid1.tenancy.oc1..del', tenancyTail: 'del',
      regions: ['ap-tokyo-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-tokyo-1', createdAt: '',
      quota: { ocpuUsed: 0, ocpuLimit: 2, memUsed: 0, memLimit: 12, blockUsed: 50, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    ctx.after(() => {
      state.accounts = prevAccounts
      state.confirm = prevConfirm
    })

    ctx.mock.method(networkApi, 'securityLists', async () => ({
      securityLists: [{
        id: 'sl-del-1',
        displayName: 'Default SL',
        vcnId: 'vcn-1',
        etag: 'etag-v1-frozen',
        rulesVersion: 'rv-v1-frozen',
        noEgress: false,
        allowAllRules: [],
        ingressSecurityRules: [
          { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 443, max: 443 } }, description: 'HTTPS' }
        ],
        egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }]
      }]
    }))

    const dryDelMock = ctx.mock.method(networkApi, 'deleteSecurityRuleDryRun', async () => ({
      dryRun: true as const,
      // 模拟并发写入后服务端返回新 ETag，前端严禁用它覆盖用户读取时的 frozen.etag
      expectedEtag: 'etag-v2-concurrent-hijack',
      valid: true,
      action: 'delete' as const,
      unchanged: false,
      direction: 'ingress' as const,
      warnings: [],
      summary: 'Delete TCP 443',
      ingressCount: 0,
      egressCount: 1
    }))

    const realDelMock = ctx.mock.method(networkApi, 'deleteSecurityRule', async () => {
      throw new ApiError(409, { code: 'version_conflict', message: 'ETag mismatch on server' })
    })

    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(FirewallRulesModal, {
          request: {
            kind: 'firewall',
            instanceId: 'inst-1',
            accountId: 'acct-del',
            region: 'ap-tokyo-1',
            instanceName: 'tyo-1',
            publicIp: '203.0.113.10',
            securityListId: 'sl-del-1'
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
    const delBtn = doc.querySelector('.fw-row button.btn--danger')
    assert.ok(delBtn, 'Delete button on rule row must render')
    delBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await flushTick()
    await nextTick()

    assert.equal(dryDelMock.mock.calls.length, 1)
    const dryBody = dryDelMock.mock.calls[0]?.arguments[2] as { expectedEtag?: string; expectedRulesVersion?: string }
    assert.equal(dryBody.expectedEtag, 'etag-v1-frozen')
    assert.equal(dryBody.expectedRulesVersion, 'rv-v1-frozen')
    assert.ok(state.confirm, 'Confirm modal must open before deletion')

    await state.confirm.onConfirm()
    await nextTick()

    assert.equal(realDelMock.mock.calls.length, 1)
    const realBody = realDelMock.mock.calls[0]?.arguments[2] as { expectedEtag?: string; expectedRulesVersion?: string; confirm?: boolean }
    assert.equal(realBody.expectedEtag, 'etag-v1-frozen', 'Must NOT overwrite frozen.etag with dry.expectedEtag')
    assert.equal(realBody.expectedRulesVersion, 'rv-v1-frozen')
    assert.equal(realBody.confirm, true)
    assert.ok(doc.querySelector('[data-firewall-conflict-banner]'), '409 must show conflict banner')
  })
})

describe('Stage 1B [M-P0-05]: 登出/401 彻底清空延迟撤回队列与二级验密状态（零明文密码留存）', () => {
  it('resetSessionState 立即清空 BottomStack 撤回任务、归零 verifiedUntil 且模块不存储明文密码', async () => {
    const { undoState } = useBottomStack()
    clearAllUndoTasks()
    clearSecondaryAuth()

    let leakedExec = false
    scheduleUndoAction({
      title: 'Danger queued before logout',
      delaySecs: 10,
      run: async () => { leakedExec = true }
    })
    assert.equal(undoState.tasks.length, 1)

    secondaryAuthState.verifiedUntil = Date.now() + 300_000
    assert.equal('lastPassword' in secondaryAuthState, false, 'secondaryAuthState must never store plaintext lastPassword')

    const pendingAuth = requestSecondaryPassword({ force: true })
    assert.ok(secondaryAuthState.request)

    resetSessionState()

    assert.equal(undoState.tasks.length, 0, 'All undo tasks must be cancelled on resetSessionState')
    assert.equal(secondaryAuthState.verifiedUntil, 0, 'Secondary auth window must be cleared on resetSessionState')
    assert.equal(secondaryAuthState.request, null)
    const resolved = await pendingAuth
    assert.equal(resolved.verified, false)
    assert.equal(leakedExec, false)
  })
})

describe('Stage 1B [M-P0-03]: 9 步自动救砖一次性密码查阅（Tier 2 验密 + 隐私脱敏 + 历史兼容）', () => {
  it('JobsView 对 passwordClaimable=true 展示查阅按钮、验密后调用 reveal-rescue-password 并遵守隐私脱敏', async (ctx) => {
    const prevJobs = state.jobs
    const prevJobsLoaded = state.jobsLoaded
    const prevPrivacy = state.privacyMode
    const prevAcctFilter = new Set(state.accountFilter)
    const prevRegFilter = new Set(state.regionFilter)
    state.accountFilter.clear()
    state.regionFilter.clear()
    state.jobsLoaded = true
    state.privacyMode = true
    const rescueJob: JobDTO = {
      id: 'job-rescue-1',
      kind: 'instance.auto_rescue',
      title: '自动救砖 tyo-1',
      status: 'succeeded',
      progress: 100,
      step: 'done',
      steps: [],
      summary: '9 步自动救砖完成',
      error: '',
      result: { passwordClaimable: true, instanceName: 'tyo-1' },
      accountId: 'acct-1',
      instanceId: 'inst-1',
      region: 'ap-tokyo-1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    state.jobs = [rescueJob]
    ctx.after(() => {
      state.jobs = prevJobs
      state.jobsLoaded = prevJobsLoaded
      state.privacyMode = prevPrivacy
      state.accountFilter.clear()
      prevAcctFilter.forEach(x => state.accountFilter.add(x))
      state.regionFilter.clear()
      prevRegFilter.forEach(x => state.regionFilter.add(x))
      clearSecondaryAuth()
    })

    const revealMock = ctx.mock.method(jobsApi, 'revealRescuePassword', async () => ({
      password: 'Rescue#OneTime2026',
      claimed: true
    }))

    const target = new FakeElement('DIV')
    const app = createApp(JobsView, { embedded: true })
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()

    // 先点击展开已完成任务的详情抽屉区
    const jobHead = target.querySelector('.job__head')
    assert.ok(jobHead, 'Job row header must render')
    jobHead.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()

    const revealBtn = target.querySelector('[data-reveal-rescue-password]')
    assert.ok(revealBtn, 'Must render one-time rescue password reveal button')
    revealBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()

    assert.ok(secondaryAuthState.request, 'Must prompt Tier 2 password verification before revealing rescue password')
    secondaryAuthState.request.resolve({ verified: true, password: 'AdminPassword123!' })
    await flushTick()
    await nextTick()

    assert.equal(revealMock.mock.calls.length, 1)
    assert.equal(revealMock.mock.calls[0]?.arguments[0], 'job-rescue-1')

    const pwEl = target.querySelector('[data-rescue-password-value]')
    assert.ok(pwEl, 'Revealed password element must render')
    assert.equal(pwEl.textContent.includes('Rescue#OneTime2026'), false, 'Privacy mode ON must mask revealed rescue password')

    state.privacyMode = false
    await nextTick()
    assert.equal(pwEl.textContent.trim(), 'Rescue#OneTime2026', 'Disabling privacy mode reveals plaintext rescue password')
  })
})

describe('Stage 1B [M-P1-13 & M-P2-14 & M-P1-18]: 配额单源、PAYG 三态与峰值带宽 bits/s 一致性', () => {
  it('formatTrafficBps 与 formatBitRate 严格保持 bits/s 语义一致', () => {
    assert.equal(formatTrafficBps(8_000_000), '8 Mbps')
    assert.equal(formatBitRate(1_000_000), '8 Mbps')
    assert.equal(formatTrafficBps(0), '0 bps')
  })

  it('AccountWorkbenchView 兜底映射不硬截断超过 4C/24G 的真实限额', async (ctx) => {
    const prevAccounts = state.accounts
    const prevInstances = state.instances
    const prevLoading = state.loading
    clearAllPageCaches()
    state.loading = false
    state.instances = []
    state.accounts = [{
      id: 'acct-trial', alias: 'Trial 16C', code: 'TRL', colorIndex: 1,
      tenancyOcid: 'ocid1.tenancy.oc1..trl', tenancyTail: 'trl',
      regions: ['ap-tokyo-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-tokyo-1', createdAt: '',
      quota: {
        ocpuUsed: 4, ocpuLimit: 16, memUsed: 24, memLimit: 96,
        blockUsed: 50, blockLimit: 500, microUsed: 0, microLimit: 4,
        unlimited: { ocpu: false, mem: false, block: false, micro: false }
      }
    }]
    ctx.after(() => {
      state.accounts = prevAccounts
      state.instances = prevInstances
      state.loading = prevLoading
      clearAllPageCaches()
    })

    ctx.mock.method(workspaceApi, 'summary', async () => ({ accounts: [], instances: [] }))

    const target = new FakeElement('DIV')
    const app = createApp(AccountWorkbenchView)
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()

    assert.match(target.textContent, /12\s*(?:核|C)\/72GB/, 'Must show real 12C/72GB headroom without Math.min(4, limit) truncation')
    assert.match(target.textContent, /450\s*GB/, 'Must show real 450 GB disk headroom without Math.min(200, limit) truncation')
    app.unmount()
  })

  it('CreateInstanceDrawer 对 PAYG unlimited 配额展示「无上限」而非卡在「读取中」，且文案引用 freetier.ts 单源', async (ctx) => {
    const prevAccounts = state.accounts
    const prevDrawer = state.drawer
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    state.accounts = [{
      id: 'acct-payg', alias: 'PAYG Tokyo', code: 'PAY', colorIndex: 2,
      tenancyOcid: 'ocid1.tenancy.oc1..pay', tenancyTail: 'pay',
      regions: ['ap-tokyo-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'paid', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-tokyo-1', createdAt: '',
      quota: {
        ocpuUsed: 6, ocpuLimit: 0, memUsed: 36, memLimit: 0,
        blockUsed: 120, blockLimit: 0, microUsed: 1, microLimit: 0,
        unlimited: { ocpu: true, mem: true, block: true, micro: true }
      }
    }]
    state.drawer = {
      kind: 'create-instance',
      defaultMode: 'now',
      accountId: 'acct-payg',
      region: 'ap-tokyo-1',
      lockedAccount: true
    }
    ctx.after(() => {
      state.accounts = prevAccounts
      state.drawer = prevDrawer
      locale.value = prevLocale
    })

    ctx.mock.method(launchApi, 'presets', async () => ({ presets: [] }))
    ctx.mock.method(launchApi, 'availabilityDomains', async () => ({ availabilityDomains: [{ id: 'ad-1', name: 'AD-1' }] }))
    ctx.mock.method(launchApi, 'shapes', async () => ({
      shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 4, memoryInGBs: 24, ocpuOptions: { min: 1, max: 64 }, memoryOptions: { minInGBs: 1, maxInGBs: 256, maxPerOcpuInGBs: 6 } }]
    }))
    ctx.mock.method(launchApi, 'images', async () => ({
      images: [{ id: 'img-1', displayName: 'Ubuntu 24.04', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: new Date().toISOString() }]
    }))
    ctx.mock.method(networkApi, 'subnets', async () => ({ subnets: [] }))
    ctx.mock.method(huntApi, 'list', async () => ({ tasks: [], limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60 } }))
    ctx.mock.method(insightsApi, 'quota', async () => ({
      quotas: [{
        accountId: 'acct-payg',
        region: 'ap-tokyo-1',
        items: [
          { key: 'ocpu', label: 'ARM OCPU', used: 6, limit: 100000000, unit: '', known: true, unlimited: true },
          { key: 'memory', label: 'ARM Memory', used: 36, limit: 100000000, unit: 'GB', known: true, unlimited: true },
          { key: 'block', label: 'Block Storage', used: 120, limit: 100000000, unit: 'GB', known: true, unlimited: true },
          { key: 'micro', label: 'AMD Micro', used: 1, limit: 100000000, unit: '', known: true, unlimited: true }
        ]
      }]
    }))

    const target = new FakeElement('DIV')
    const app = createApp(CreateInstanceDrawer)
    ctx.after(() => { app.unmount() })
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick(30)
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const armTag = doc.querySelector('[data-launch-quota-arm]')
    assert.ok(armTag)
    assert.match(armTag.textContent, /无上限（已用 6 核/)
    assert.equal(armTag.textContent.includes('读取中'), false, 'PAYG account must NOT stay stuck on Checking/读取中')

    const strip = doc.querySelector('[data-launch-quota-strip]')
    assert.ok(strip)
    assert.ok(strip.textContent.includes(armFreeText), `Quota strip must use single-source armFreeText (${armFreeText})`)
    assert.ok(strip.textContent.includes(`${ALWAYS_FREE.blockGB} GB`))
  })
})

describe('Stage 1B [M-P1-19 & M-P1-20]: job.kind 命名兼容与换 IP SSE 不误弹红错', () => {
  it('finishJob 兼容 instances.sync 与 instances.bulk 命名并正确触发刷新与缓存失效', async (ctx) => {
    const prevToast = state.toast
    ctx.after(() => { state.toast = prevToast; clearAllPageCaches() })

    const acctListMock = ctx.mock.method(accountsApi, 'list', async () => ({ accounts: [] }))
    const instListMock = ctx.mock.method(instancesApi, 'list', async () => ({ instances: [] }))

    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, { accounts: [], instances: [] })
    finishJob({
      id: 'job-sync-1', kind: 'instances.sync', title: '同步实例', status: 'succeeded',
      progress: 100, step: 'done', summary: 'ok', error: '', result: { accounts: 1, instances: 2, errors: [] },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    })
    await flushTick()
    assert.ok(acctListMock.mock.calls.length >= 1, 'instances.sync must trigger loadAccounts()')
    assert.equal(state.toast?.tone, 'success')
    assert.equal(getPageCache(PAGE_CACHE_KEYS.workspaceSummary), null, 'instances.sync must invalidate workspace L1 cache')

    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, { accounts: [], instances: [] })
    finishJob({
      id: 'job-bulk-1', kind: 'instances.bulk', title: '批量操作', status: 'succeeded',
      progress: 100, step: 'done', summary: 'ok', error: '',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    })
    await flushTick()
    assert.ok(instListMock.mock.calls.length >= 1, 'instances.bulk must trigger refreshInstances()')
    assert.equal(getPageCache(PAGE_CACHE_KEYS.workspaceSummary), null, 'instances.bulk must invalidate workspace L1 cache')
  })

  it('SSE instance.network 收到 IP_CHANGED 或无 state 时不弹红错；仅 FAILED 或携带 message 时弹红错', (ctx) => {
    const prevToast = state.toast
    ctx.after(() => { state.toast = prevToast; clearAllPageCaches() })
    ctx.mock.method(instancesApi, 'list', async () => ({ instances: [] }))

    state.toast = null
    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, { accounts: [], instances: [] })
    applyEvent({ type: 'instance.network', instanceId: 'inst-1', state: 'IP_CHANGED' })
    assert.equal(state.toast, null, 'IP_CHANGED SSE must not pop red error toast')
    assert.equal(getPageCache(PAGE_CACHE_KEYS.workspaceSummary), null, 'instance.network must invalidate workspace L1 cache')

    applyEvent({ type: 'instance.network', instanceId: 'inst-1' })
    assert.equal(state.toast, null, 'Stateless instance.network without message must not pop red error toast')

    applyEvent({ type: 'instance.network', instanceId: 'inst-1', state: 'FAILED' })
    assert.equal(state.toast?.tone, 'danger', 'FAILED instance.network must pop danger toast')
  })
})

describe('Stage 1B [M-P1-21 & M-P1-07]: L1 冷却扣除已流逝时间、并发竞态、单号不锁全局刷新与 pendingRefresh 提示', () => {
  it('L1 缓存切页恢复扣除 storedAt 已流逝时间；单号冷却不锁全局刷新；pendingRefresh 显示温和提示', async (ctx) => {
    const prevLocale = locale.value
    const prevLoading = state.loading
    const prevAccounts = state.accounts
    const prevInstances = state.instances
    locale.value = 'zh-CN'
    state.loading = false
    state.accounts = []
    state.instances = []
    clearAllPageCaches()
    ctx.after(() => {
      locale.value = prevLocale
      state.loading = prevLoading
      state.accounts = prevAccounts
      state.instances = prevInstances
      clearAllPageCaches()
    })

    const cachedStoredAt = Date.now() - 35_000 // 35 秒前写入缓存
    setPageCache<WorkspaceSummaryDTO>(PAGE_CACHE_KEYS.workspaceSummary, {
      accounts: [
        makeAccountDTO({ id: 'acct-ready', alias: 'Tokyo Ready', code: 'TYO', cooldownRemainingSec: 0, cooldownUntil: null }),
        makeAccountDTO({
          id: 'acct-cooling',
          alias: 'Osaka Cooling',
          code: 'OSA',
          cooldownRemainingSec: 45, // 35 秒前还剩 45s -> 现在只应剩 ~10s，绝不能重置为 45s
          cooldownUntil: null,
          pendingRefresh: true
        })
      ],
      instances: [],
      meta: { cached: true, syncedAt: cachedStoredAt, cooldownRemainingSec: 0, rateLimited: false }
    }, cachedStoredAt)

    const summaryMock = ctx.mock.method(workspaceApi, 'summary', async () => ({
      accounts: [makeAccountDTO({ id: 'acct-ready' })],
      instances: []
    }))

    const target = new FakeElement('DIV')
    const app = createApp(AccountWorkbenchView)
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()

    assert.equal(summaryMock.mock.calls.length, 0, 'Fresh L1 cache must not trigger refetch')

    // 1. 单号冷却时，顶部全局刷新按钮保持可点
    const globalBtn = target.querySelector('[data-refresh-btn]')
    assert.ok(globalBtn)
    assert.equal(globalBtn.disabled, false, 'Single cooling account must NOT lock global refresh button')

    // 2. pendingRefresh 账号卡片渲染温和待补刷提示且无红错 role="alert"
    const osaCard = target.querySelector('[data-account-id="acct-cooling"]')
    assert.ok(osaCard)
    assert.ok(osaCard.querySelector('[data-account-pending-refresh]'), 'Must render mild pendingRefresh status bar')
    assert.equal(osaCard.querySelector('[role="alert"]'), null, 'pendingRefresh must NEVER render red error alert')

    // 3. 冷却倒计时已扣除 storedAt 经过的 35s（应在 1..12s 区间，绝非 45s）
    const retryBtn = osaCard.querySelector('[data-account-retry-btn]')
    assert.ok(retryBtn)
    assert.equal(retryBtn.disabled, true)
    const secMatch = retryBtn.textContent.match(/(\d+)s/)
    assert.ok(secMatch, `Expected cooldown seconds in retry button, got: ${retryBtn.textContent}`)
    const shownSec = Number(secMatch[1])
    assert.ok(shownSec >= 1 && shownSec <= 12, `Expected elapsed-deducted cooldown (<=12s), got ${shownSec}s`)

    app.unmount()
  })

  it('并发 fetchSummary 乱序返回时丢弃过期响应，保留最新请求结果', async (ctx) => {
    const prevLoading = state.loading
    const prevAccounts = state.accounts
    const prevInstances = state.instances
    state.loading = false
    state.accounts = []
    state.instances = []
    clearAllPageCaches()
    ctx.after(() => {
      state.loading = prevLoading
      state.accounts = prevAccounts
      state.instances = prevInstances
      clearAllPageCaches()
    })

    let resolveFirst!: (val: WorkspaceSummaryDTO) => void
    let resolveSecond!: (val: WorkspaceSummaryDTO) => void
    let callCount = 0
    ctx.mock.method(workspaceApi, 'summary', () => {
      callCount++
      return new Promise<WorkspaceSummaryDTO>((resolve) => {
        if (callCount === 1) resolveFirst = resolve
        else resolveSecond = resolve
      })
    })

    const target = new FakeElement('DIV')
    const app = createApp(AccountWorkbenchView)
    app.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()
    assert.equal(callCount, 1)

    // 触发第 2 次请求（模拟工作台变脏触发刷新）
    markWorkspaceDirty('acct-new')
    await nextTick()
    assert.equal(callCount, 2)

    // 第 2 次新请求先返回
    resolveSecond({
      accounts: [makeAccountDTO({ id: 'acct-new', alias: 'Fresh Second Result', code: 'NEW' })],
      instances: []
    })
    await flushTick()
    await nextTick()
    assert.ok(target.textContent.includes('Fresh Second Result'))

    // 第 1 次旧请求后返回，必须被 fetchSeq 丢弃
    resolveFirst({
      accounts: [makeAccountDTO({ id: 'acct-old', alias: 'Stale First Result', code: 'OLD' })],
      instances: []
    })
    await flushTick()
    await nextTick()

    assert.ok(target.textContent.includes('Fresh Second Result'), 'Latest response must stay visible')
    assert.equal(target.textContent.includes('Stale First Result'), false, 'Stale out-of-order response must be discarded')
    app.unmount()
  })
})

describe('Stage 1B [M-P1-22]: 全局脏缓存协同（markWorkspaceDirty / markHuntDirty / 延迟删任务清缓存）', () => {
  it('markHuntDirty 同步清缓存并通知已挂载 HuntView 重载；卸载后确认删除任务仍清缓存', async (ctx) => {
    const prevAccounts = state.accounts
    const prevConfirm = state.confirm
    clearAllPageCaches()
    state.accounts = [{
      id: 'acct-h1', alias: 'Osaka', code: 'OSA', colorIndex: 1,
      tenancyOcid: 'ocid1.tenancy.oc1..osa', tenancyTail: 'osa',
      regions: ['ap-osaka-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-osaka-1', createdAt: '',
      quota: { ocpuUsed: 0, ocpuLimit: 2, memUsed: 0, memLimit: 12, blockUsed: 50, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    ctx.after(() => {
      state.accounts = prevAccounts
      state.confirm = prevConfirm
      clearAllPageCaches()
    })

    const task = {
      id: 'hunt-ghost-1',
      accountId: 'acct-h1',
      region: 'ap-osaka-1',
      name: 'osa-arm-1',
      displayName: 'osa-arm-1',
      state: 'running',
      targetCount: 1,
      succeededCount: 0,
      attempts: 1,
      intervalSeconds: 60,
      precheckCapacity: true,
      lastClass: '',
      lastError: '',
      lastAd: 'AD-1',
      lastTryAt: new Date().toISOString(),
      nextAt: new Date(Date.now() + 30_000).toISOString(),
      instanceId: '',
      maxAttempts: 0,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      shape: 'VM.Standard.A1.Flex',
      ocpus: 2,
      memoryGb: 12,
      ads: ['AD-1']
    }

    const listMock = ctx.mock.method(huntApi, 'list', async () => ({
      tasks: [task],
      limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 }
    }))
    const removeMock = ctx.mock.method(huntApi, 'remove', async () => ({ notice: 'deleted' }))

    let huntEventFired = 0
    const onEvt = () => { huntEventFired++ }
    window.addEventListener(HUNT_DIRTY_EVENT, onEvt)
    ctx.after(() => window.removeEventListener(HUNT_DIRTY_EVENT, onEvt))

    const target = new FakeElement('DIV')
    const app = createApp(HuntView)
    app.provide(routeLocationKey, { path: '/tasks', query: {}, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick()
    await nextTick()
    assert.equal(listMock.mock.calls.length, 1)

    // 1. 外部创建抢机触发 markHuntDirty -> 立即清缓存并触发已挂载 HuntView 重拉
    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, { accounts: [], instances: [] })
    markHuntDirty('acct-h1')
    await flushTick()
    assert.equal(huntEventFired, 1)
    assert.equal(listMock.mock.calls.length, 2, 'HuntView must reload immediately upon cfoci:hunt-dirty')
    assert.equal(getPageCache(PAGE_CACHE_KEYS.workspaceSummary), null)

    // 2. 点击删除 -> 确认框携带跨账号 target (M-P2-19) -> 先卸载 HuntView 模拟离开页面 -> 再执行延迟确认回调
    const delBtn = target.querySelector('[data-hunt-task-id="hunt-ghost-1"] button.btn--warning')
    assert.ok(delBtn)
    delBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()
    assert.ok(state.confirm)
    assert.match(state.confirm.target || '', /\[OSA\]/, 'Hunt delete confirmation must include cross-account target label')

    setPageCache(PAGE_CACHE_KEYS.workspaceSummary, { accounts: [], instances: [] })
    app.unmount()

    await state.confirm.onConfirm()
    assert.equal(removeMock.mock.calls.length, 1)
    assert.equal(getPageCache(PAGE_CACHE_KEYS.huntList), null, 'Delayed delete after unmount must clear huntList cache (no ghost task)')
    assert.equal(getPageCache(PAGE_CACHE_KEYS.workspaceSummary), null, 'Delayed delete must also invalidate workspaceSummary cache')
  })
})

describe('Stage 1B [M-P1-23]: safeStorage 禁用存储容错', () => {
  it('localStorage 抛 SecurityError 时返回安全默认值且绝不崩溃', (ctx) => {
    const prevStorage = globalThis.localStorage
    ctx.after(() => {
      Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true, writable: true })
    })
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem() { throw new Error('SecurityError: storage disabled') },
        setItem() { throw new Error('SecurityError: storage disabled') },
        removeItem() { throw new Error('SecurityError: storage disabled') }
      }
    })

    assert.equal(safeStorageGet('k', 'fallback'), 'fallback')
    assert.equal(safeStorageGetNullable('k'), null)
    assert.equal(safeStorageSet('k', 'v'), false)
    assert.equal(safeStorageRemove('k'), false)
  })
})

describe('Stage 1B [M-P1-24]: 防火墙快捷端口防重复与高危警告二次确认', () => {
  it('已放行端口标出已放行态；遇到 duplicate_rule 拦截提交；遇到 public_ssh_exposed 弹确认框', async (ctx) => {
    const prevAccounts = state.accounts
    const prevConfirm = state.confirm
    state.accounts = [{
      id: 'acct-qp', alias: 'Tokyo QP', code: 'TYO', colorIndex: 1,
      tenancyOcid: 'ocid1.tenancy.oc1..qp', tenancyTail: 'qp',
      regions: ['ap-tokyo-1'], status: 'ok', lastCheckedAt: null, statusMessage: '',
      tier: 'trial', subscriptionRead: true, trialEndsAt: null, openedAt: null,
      email: '', fingerprint: '', quotaRegion: 'ap-tokyo-1', createdAt: '',
      quota: { ocpuUsed: 0, ocpuLimit: 2, memUsed: 0, memLimit: 12, blockUsed: 50, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } }
    }]
    ctx.after(() => {
      state.accounts = prevAccounts
      state.confirm = prevConfirm
    })

    ctx.mock.method(networkApi, 'securityLists', async () => ({
      securityLists: [{
        id: 'sl-qp-1',
        displayName: 'Default SL',
        vcnId: 'vcn-1',
        etag: 'etag-qp-1',
        rulesVersion: 'rv-qp-1',
        noEgress: false,
        allowAllRules: [],
        // 80 端口已放行，22 与 443 未放行
        ingressSecurityRules: [
          { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 80, max: 80 } }, description: 'HTTP' }
        ],
        egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }]
      }]
    }))

    let mode: 'duplicate' | 'ssh_high' = 'duplicate'
    ctx.mock.method(networkApi, 'addSecurityRuleDryRun', async () => ({
      dryRun: true as const,
      expectedEtag: 'etag-qp-1',
      valid: true,
      action: 'add' as const,
      unchanged: false,
      direction: 'ingress' as const,
      warnings: mode === 'duplicate'
        ? [{ code: 'duplicate_rule', severity: 'low' as const, message: 'Duplicate rule' }]
        : [{ code: 'public_ssh_exposed', severity: 'high' as const, message: '0.0.0.0/0 SSH 暴露高风险' }],
      summary: 'Dry run summary',
      ingressCount: 2,
      egressCount: 1
    }))
    const addMock = ctx.mock.method(networkApi, 'addSecurityRule', async () => ({
      id: 'sl-qp-1',
      displayName: 'Default SL',
      vcnId: 'vcn-1',
      etag: 'etag-qp-2',
      rulesVersion: 'rv-qp-2',
      noEgress: false,
      allowAllRules: [],
      ingressSecurityRules: [],
      egressSecurityRules: []
    }))

    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(FirewallRulesModal, {
          request: {
            kind: 'firewall',
            instanceId: 'inst-qp-1',
            accountId: 'acct-qp',
            region: 'ap-tokyo-1',
            instanceName: 'tyo-qp',
            publicIp: '203.0.113.20',
            securityListId: 'sl-qp-1'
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
    const httpChip = doc.querySelector('[data-quick-port="80"]')
    assert.ok(httpChip)
    assert.equal(httpChip.getAttribute('data-quick-port-allowed'), 'true', 'Already-allowed port 80 must be marked as allowed')
    assert.equal(httpChip.disabled, true)

    // 1. 443 命中 duplicate_rule 警告时短路拦截，绝不调用 addSecurityRule
    mode = 'duplicate'
    const httpsChip = doc.querySelector('[data-quick-port="443"]')
    assert.ok(httpsChip)
    httpsChip.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await flushTick()
    assert.equal(addMock.mock.calls.length, 0, 'duplicate_rule warning must block duplicate submission')

    // 2. 22 命中 public_ssh_exposed 高危警告时弹出二次确认框，未确认前绝不直接写入
    mode = 'ssh_high'
    state.confirm = null
    const sshChip = doc.querySelector('[data-quick-port="22"]')
    assert.ok(sshChip)
    sshChip.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await flushTick()
    assert.equal(addMock.mock.calls.length, 0, 'public_ssh_exposed must require explicit confirmation first')
    assert.ok(state.confirm, 'public_ssh_exposed must open confirm modal')
  })
})

describe('Stage 1B [M-P2-13 & M-P2-16]: 令牌隐私脱敏与浮层栈 IME 防误关', () => {
  it('ApiMcpView 在隐私脱敏开启时遮罩新签发令牌并展示防窥提示', async (ctx) => {
    const prevPrivacy = state.privacyMode
    const prevAccounts = state.accounts
    state.privacyMode = true
    state.accounts = []
    ctx.after(() => {
      state.privacyMode = prevPrivacy
      state.accounts = prevAccounts
    })

    ctx.mock.method(apiMcp, 'listTokens', async () => ({ items: [] }))
    ctx.mock.method(apiMcp, 'info', async () => ({
      version: '2.0.1',
      mcpEndpoint: '/mcp',
      openapiUrl: '/api/v1/openapi.json',
      oauthProtectedResourceUrl: '/.well-known/oauth-protected-resource',
      oauthAuthServerUrl: '/.well-known/oauth-authorization-server',
      toolCount: 24,
      resourceCount: 5,
      promptCount: 3,
      tools: [],
      resources: [],
      prompts: []
    }))
    ctx.mock.method(authApi, 'me', async () => ({
      username: 'admin',
      totpEnabled: false,
      passwordVerifiedUntil: Math.floor(Date.now() / 1000) + 300
    }))
    const demoIssuedToken = ['cfoci', 'demo', 'placeholder', '9988'].join('_')
    ctx.mock.method(apiMcp, 'createToken', async () => ({
      token: demoIssuedToken,
      item: {
        id: 'tok-1', name: 'CLI', scope: 'read' as const, kind: 'static' as const,
        tokenPrefix: demoIssuedToken.slice(0, 10), createdAt: new Date().toISOString(),
        expiresAt: null, lastUsedAt: null, revokedAt: null
      }
    }))

    const target = new FakeElement('DIV')
    const app = createApp(ApiMcpView)
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()
    await flushTick()

    // 打开签发弹窗 -> 输入名称 -> 两步提交
    const issueBtn = target.querySelector('button.btn--primary')
    assert.ok(issueBtn)
    issueBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const nameInput = doc.querySelector('#token-name') as unknown as FakeElement & { value: string }
    assert.ok(nameInput)
    nameInput.value = 'CLI Test'
    nameInput.dispatchEvent({ type: 'input', target: nameInput } as unknown as Event)
    nameInput.dispatchEvent({ type: 'change', target: nameInput } as unknown as Event)
    await nextTick()

    const form = doc.querySelector('#modal-submitIssueToken')
    assert.ok(form)
    // 第一步：切至确认视图
    form.dispatchEvent({ type: 'submit', preventDefault() {} } as unknown as Event)
    await flushTick()
    await nextTick()
    // 第二步：提交签发
    form.dispatchEvent({ type: 'submit', preventDefault() {} } as unknown as Event)
    await flushTick()
    await nextTick()

    const tokenEl = target.querySelector('[data-issued-token-value]')
    assert.ok(tokenEl, 'Issued token display element must render')
    assert.equal(tokenEl.textContent.includes(demoIssuedToken), false, 'Privacy mode ON must mask newly issued token')
    assert.ok(target.querySelector('[data-issued-token-privacy-hint]'), 'Privacy hint must render when privacy mode is on')

    state.privacyMode = false
    await nextTick()
    assert.equal(tokenEl.textContent.trim(), demoIssuedToken)
  })

  it('useOverlayStack 忽略 IME 组合态 Escape（isComposing / keyCode 229），正常 Escape 阻断同级监听', async () => {
    const open = ref(true)
    let escaped = 0
    let peerReceived = 0

    const target = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        useOverlayStack({
          active: open,
          onEscape: () => { escaped++; open.value = false },
          trapFocus: false
        })
        return () => h('div')
      }
    }))
    app.mount(target as unknown as Element)
    await nextTick()

    const peerListener = () => { peerReceived++ }
    window.addEventListener('keydown', peerListener, true)

    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape', isComposing: true }) as unknown as Event)
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape', keyCode: 229 }) as unknown as Event)
    assert.equal(escaped, 0, 'IME composing Escape must not close overlay')
    assert.equal(open.value, true)

    peerReceived = 0
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape' }) as unknown as Event)
    assert.equal(escaped, 1)
    assert.equal(open.value, false)
    assert.equal(peerReceived, 0, 'stopImmediatePropagation must prevent peer keydown listeners from firing')

    window.removeEventListener('keydown', peerListener, true)
    app.unmount()
  })
})
