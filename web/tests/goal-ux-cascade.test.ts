import './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { routeLocationKey, routerKey } from 'vue-router'
import { FakeElement } from './setup-env'
import {
  beginApiLoading,
  beginChunkLoading,
  globalProgressActive,
  globalProgressFinishing,
  optimisticSubTab,
  pulseTabSwitch,
  resetGlobalProgressForTesting,
  setOptimisticSubTab,
  shouldTrackApiPath
} from '@/lib/progress'
import { clearPendingRoute, pendingRoute, routeLoading, setPendingRoute } from '@/router/loading'
import { resolveOptimisticBreadcrumbs } from '@/lib/navigation'
import { applyFreshParsedConfig } from '@/lib/accountInput'
import { ipv6LeaseHint } from '@/lib/adapt'
import {
  accounts as accountsApi,
  ApiError,
  capacity as capacityApi,
  cloudflare as cloudflareApi,
  formatDetailedError,
  formatDetailedErrorText,
  hunt as huntApi,
  insights as insightsApi,
  launch as launchApi,
  network as networkApi,
  tgbot as tgbotApi
} from '@/api'
import { state } from '@/store/state'
import { locale, t } from '@/i18n'
import App from '@/App.vue'
import AppTopBar from '@/components/AppTopBar.vue'
import AddAccountDrawer from '@/views/drawers/AddAccountDrawer.vue'
import FirewallRulesModal from '@/components/modals/FirewallRulesModal.vue'
import CloudflareDnsTab from '@/features/network/CloudflareDnsTab.vue'
import InstanceNetworkTab from '@/features/instance-detail/InstanceNetworkTab.vue'
import TgBotSettingsPanel from '@/features/settings/TgBotSettingsPanel.vue'
import { useLaunchDraft } from '@/features/launch/useLaunchDraft'
import { computed, ref } from 'vue'
import { instances as instancesApi, instanceOps } from '@/api'

function flushTick(ms = 25): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeClickEvent() {
  return { type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event
}

// 合法最小 ASN.1 结构的虚拟测试私钥（不含真实密钥，用于离线格式校验通过）
const DEMO_PEM = ['-----BEGIN ' + 'PRIVATE KEY-----', 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A', '-----END ' + 'PRIVATE KEY-----'].join('\n')

describe('Goal UX #1: 全局顶部快闪进度条协调器与静默请求隔离', () => {
  it('统一追踪路由加载、异步分包、子标签切换与前台 API，并排除静默心跳与后台轮询', async (ctx) => {
    ctx.after(() => {
      routeLoading.value = false
      resetGlobalProgressForTesting()
    })

    resetGlobalProgressForTesting()
    routeLoading.value = false
    assert.equal(globalProgressActive.value, false)

    // 1. 路由切换立即点亮进度条
    routeLoading.value = true
    assert.equal(globalProgressActive.value, true)
    routeLoading.value = false
    await nextTick()
    assert.equal(globalProgressActive.value, false)

    // 2. 并发分包加载（ref-count）直到全部结束才关闭
    const endChunk1 = beginChunkLoading()
    const endChunk2 = beginChunkLoading()
    assert.equal(globalProgressActive.value, true)
    endChunk1()
    assert.equal(globalProgressActive.value, true, 'Progress must stay active until all chunks finish')
    endChunk2()
    assert.equal(globalProgressActive.value, false)
    assert.equal(globalProgressFinishing.value, true, 'Finishing sweep should trigger briefly on completion')

    // 3. 前台业务 API 计数与静默路径过滤
    assert.equal(shouldTrackApiPath('/api/workspace/summary'), true)
    assert.equal(shouldTrackApiPath('/api/network/security-lists'), true)
    assert.equal(shouldTrackApiPath('/api/instances/inst-1/ipv6'), true)
    assert.equal(shouldTrackApiPath('/api/health'), false, '/api/health must stay silent')
    assert.equal(shouldTrackApiPath('/api/events?lang=zh-CN'), false, '/api/events must stay silent')
    assert.equal(shouldTrackApiPath('/api/status'), false, '/api/status must stay silent')
    assert.equal(shouldTrackApiPath('/api/hunt', { silent: true }), false, 'Explicit silent background poll must stay silent')

    const endApi = beginApiLoading()
    assert.equal(globalProgressActive.value, true)
    endApi()
    assert.equal(globalProgressActive.value, false)

    // 4. 子标签点击 0ms 瞬时快闪脉冲（最小可见脉冲 120ms，随后自动熄灭）
    pulseTabSwitch(120)
    assert.equal(globalProgressActive.value, true)
    await flushTick(155)
    assert.equal(globalProgressActive.value, false)

    // 5. 静态断言 LoadingBar global 模式满足视口最顶层 3px z-index 9999 + reduced-motion 降级
    const lbCode = readFileSync('src/components/LoadingBar.vue', 'utf8')
    assert.match(lbCode, /position:\s*fixed/)
    assert.match(lbCode, /height:\s*3px/)
    assert.match(lbCode, /z-index:\s*9999/)
    assert.match(lbCode, /prefers-reduced-motion:\s*reduce/)
  })
})

describe('Goal UX #1: 0ms 乐观顶部面包屑与路由慢网等结构骨架（零白屏）', () => {
  it('pendingRoute 生效瞬间 AppTopBar 0ms 指向目标路径、展示微弱加载提示，且 App.vue 主区立即渲染骨架', async (ctx) => {
    const prevAuthed = state.authed
    const prevRouteLoading = routeLoading.value
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    state.authed = true
    resetGlobalProgressForTesting()
    clearPendingRoute()
    routeLoading.value = false

    ctx.after(() => {
      state.authed = prevAuthed
      routeLoading.value = prevRouteLoading
      locale.value = prevLocale
      clearPendingRoute()
      resetGlobalProgressForTesting()
    })

    // 1. 纯函数校验：当前仍在 '/'，点击跳转 '/network?tab=rules'，0ms 乐观面包屑立刻切到目标页
    const current = { path: '/', query: {} }
    const pending = { path: '/network', query: { tab: 'rules' } }
    const crumbs = resolveOptimisticBreadcrumbs(current, pending, 'zh-CN')
    assert.equal(crumbs[0]?.label, 'CFOCI')
    assert.ok(crumbs.some(c => /安全组规则|防火墙/.test(c.label)), `Expected firewall breadcrumb leaf, got ${JSON.stringify(crumbs)}`)

    // 支持页内子标签乐观覆写末级
    const withSub = resolveOptimisticBreadcrumbs(
      { path: '/settings', query: { section: 'general' } },
      null,
      'zh-CN',
      { path: '/settings', zh: '安全与认证', en: 'Security & Auth' }
    )
    assert.equal(withSub[withSub.length - 1]?.label, '安全与认证')

    // 2. 挂载 AppTopBar：写入 pendingRoute 与 routeLoading，0ms 切换面包屑并展示加载微提示
    const topTarget = new FakeElement('DIV')
    const topApp = createApp(AppTopBar)
    topApp.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) { return () => h('a', {}, slots.default?.()) }
    }))
    topApp.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    topApp.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { topApp.unmount() })
    topApp.mount(topTarget as unknown as Element)
    await nextTick()

    assert.equal(Boolean(topTarget.querySelector('[data-breadcrumb-loading]')), false)

    setPendingRoute({ path: '/network', query: { tab: 'rules' } })
    routeLoading.value = true
    await nextTick()

    const crumbNav = topTarget.querySelector('.top__crumbs')
    assert.ok(crumbNav?.textContent.includes('安全组规则'), 'AppTopBar breadcrumb must switch to pending target at 0ms')
    assert.equal(Boolean(topTarget.querySelector('[data-breadcrumb-loading]')), true, 'Breadcrumb loading indicator must appear while loading')

    clearPendingRoute()
    setOptimisticSubTab({ path: '/', zh: '实例平铺预览', en: 'Flat Table Preview' })
    await nextTick()
    assert.ok(crumbNav?.textContent.includes('实例平铺预览'), 'Optimistic sub-tab label must reflect immediately')
    setOptimisticSubTab(null)
    setPendingRoute({ path: '/network', query: { tab: 'rules' } })
    await nextTick()

    // 3. 挂载 App.vue：pendingRoute + routeLoading 时主内容区渲染等结构骨架屏而非空白
    const appTarget = new FakeElement('DIV')
    const rootApp = createApp(App)
    rootApp.component('RouterView', defineComponent({ render: () => h('div', { 'data-mock-view': '' }) }))
    rootApp.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) { return () => h('a', {}, slots.default?.()) }
    }))
    rootApp.provide(routeLocationKey, { path: '/', query: {}, params: {}, meta: {} } as never)
    rootApp.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { rootApp.unmount() })
    rootApp.mount(appTarget as unknown as Element)
    await nextTick()

    assert.equal(Boolean(appTarget.querySelector('[data-global-progress]')?.classList.contains('is-on')), true)
    assert.equal(Boolean(appTarget.querySelector('[data-page-skeleton]')), true, 'App main area must display structural skeleton during route chunk load')
    assert.equal(Boolean(appTarget.querySelector('[data-mock-view]')), false)

    clearPendingRoute()
    routeLoading.value = false
    await nextTick()
    assert.equal(Boolean(appTarget.querySelector('[data-page-skeleton]')), false)
    assert.equal(Boolean(appTarget.querySelector('[data-mock-view]')), true)
    assert.equal(pendingRoute.value, null)
    assert.equal(optimisticSubTab.value, null)
  })
})

describe('Goal UX #2: AddAccountDrawer 一次性解析即清 + 全量原子级联清除', () => {
  it('applyFreshParsedConfig 严格按 B 配置真实字段填充，缺失字段保持空白并清空粘贴框与私钥', () => {
    const res = applyFreshParsedConfig(
      {
        name: 'DEFAULT',
        userOcid: 'ocid1.user.oc1..accountb',
        tenancyOcid: 'ocid1.tenancy.oc1..accountb',
        fingerprint: '',
        region: '',
        keyFile: '',
        hasPassPhrase: false,
        complete: false,
        missing: ['fingerprint', 'region'],
        suggestedCode: ''
      },
      { locale: 'zh-CN', existingCodes: ['TYO'] }
    )
    assert.equal(res.paste, '')
    assert.equal(res.key, '')
    assert.equal(res.user, 'ocid1.user.oc1..accountb')
    assert.equal(res.tenancy, 'ocid1.tenancy.oc1..accountb')
    assert.equal(res.fingerprint, '')
    assert.equal(res.region, '')
    assert.equal(res.alias, '')
    assert.equal(res.code, '')
    assert.deepEqual(res.missingFields, ['fingerprint', 'region'])
  })

  it('A 账号全量解析 + PEM + 401 失效报错 → 不关窗粘贴仅含部分字段的 B 配置 → 粘贴框清空且 A 全部字段/私钥/401 报错零残留', async (ctx) => {
    const prevAccounts = state.accounts
    const prevLocale = locale.value
    state.accounts = []
    locale.value = 'zh-CN'
    ctx.after(() => {
      state.accounts = prevAccounts
      locale.value = prevLocale
    })

    ctx.mock.method(accountsApi, 'parseConfig', async (raw: string) => {
      if (raw.includes('account-a')) {
        return {
          profiles: [{
            name: 'DEFAULT',
            userOcid: 'ocid1.user.oc1..account-a',
            tenancyOcid: 'ocid1.tenancy.oc1..account-a',
            fingerprint: 'aa:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff',
            region: 'ap-tokyo-1',
            keyFile: '~/.oci/account-a.pem',
            hasPassPhrase: false,
            complete: true,
            missing: null,
            suggestedCode: 'TYO'
          }]
        }
      }
      if (raw.includes('account-b')) {
        return {
          profiles: [{
            name: 'DEFAULT',
            userOcid: 'ocid1.user.oc1..account-b',
            tenancyOcid: 'ocid1.tenancy.oc1..account-b',
            fingerprint: '',
            region: '',
            keyFile: '',
            hasPassPhrase: false,
            complete: false,
            missing: ['fingerprint', 'region'],
            suggestedCode: ''
          }]
        }
      }
      return { profiles: [] }
    })

    ctx.mock.method(accountsApi, 'checkDraft', async () => ({
      ok: false,
      steps: [{ key: 'auth', label: '身份鉴权', ok: false, detail: '401 NotAuthenticated' }],
      errorCode: 'NotAuthenticated',
      errorText: '401 NotAuthenticated: 账号凭据已失效',
      accountMayBeInvalid: true,
      advice: '账号可能已失效'
    }))

    const target = new FakeElement('DIV')
    const app = createApp(AddAccountDrawer)
    ctx.after(() => { app.unmount() })
    const vm = app.mount(target as unknown as Element) as any
    const doc = globalThis.document as unknown as FakeElement

    // 1. 粘贴 A 全量配置并解析
    vm.$.setupState.form.paste = '[DEFAULT]\nuser=ocid1.user.oc1..account-a\ntenancy=ocid1.tenancy.oc1..account-a\nfingerprint=aa:11\nregion=ap-tokyo-1'
    await nextTick()
    const parseBtn1 = doc.querySelector('[data-parse-config-btn]')
    assert.ok(parseBtn1)
    parseBtn1.dispatchEvent(makeClickEvent())
    await flushTick()
    await nextTick()

    assert.equal(vm.$.setupState.form.paste, '', 'Parser textarea must auto-clear immediately after parsing A')
    assert.equal(vm.$.setupState.form.region, 'ap-tokyo-1')
    assert.equal(vm.$.setupState.form.fingerprint, 'aa:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff')
    assert.equal(vm.$.setupState.form.code, 'TYO')
    assert.ok(vm.$.setupState.form.alias.length > 0)
    assert.equal(vm.$.setupState.keyFileHint, '~/.oci/account-a.pem')
    assert.ok(doc.querySelector('[data-parse-feedback]'), 'Inline feedback banner must appear after parse')

    // 2. 填入 A 的私钥并触发 401「账号可能已失效」校验失败
    vm.$.setupState.form.key = DEMO_PEM
    await nextTick()
    await vm.$.setupState.runTest()
    await flushTick()
    await nextTick()

    assert.equal(vm.$.setupState.accountMayBeInvalid, true)
    assert.ok(doc.querySelector('[data-account-invalid-banner]'), '401 invalid-account banner must be visible')

    // 3. 不关闭弹窗，直接粘贴仅含部分字段（缺少 region 与 fingerprint）的 B 配置并解析
    vm.$.setupState.form.paste = '[DEFAULT]\nuser=ocid1.user.oc1..account-b\ntenancy=ocid1.tenancy.oc1..account-b'
    await nextTick()
    const parseBtn2 = doc.querySelector('[data-parse-config-btn]')
    assert.ok(parseBtn2)
    parseBtn2.dispatchEvent(makeClickEvent())
    await flushTick()
    await nextTick()

    // 全部断言：B 精确生效，A 的所有残留（region / fingerprint / key / alias / code / keyFileHint / 401 错误 / 校验步骤）全部归零
    assert.equal(vm.$.setupState.form.paste, '', 'Parser textarea must auto-clear again after parsing B')
    assert.equal(vm.$.setupState.form.user, 'ocid1.user.oc1..account-b')
    assert.equal(vm.$.setupState.form.tenancy, 'ocid1.tenancy.oc1..account-b')
    assert.equal(vm.$.setupState.form.region, '', 'Missing region in B must remain blank, never keep A region')
    assert.equal(vm.$.setupState.form.fingerprint, '', 'Missing fingerprint in B must remain blank, never keep A fingerprint')
    assert.equal(vm.$.setupState.form.key, '', 'Previous PEM private key from A must be atomically cleared')
    assert.equal(vm.$.setupState.form.alias, '', 'Previous alias from A must be cleared')
    assert.equal(vm.$.setupState.form.code, '', 'Previous short code from A must be cleared')
    assert.equal(vm.$.setupState.keyFileHint, '', 'Previous key_file hint from A must be cleared')
    assert.equal(vm.$.setupState.accountMayBeInvalid, false, 'Previous 401 invalid state must be cleared')
    assert.equal(vm.$.setupState.testError, '', 'Previous testError must be cleared')
    assert.equal(vm.$.setupState.saveError, '', 'Previous saveError must be cleared')
    assert.equal(vm.$.setupState.steps.length, 0, 'Previous check steps must be cleared')
    assert.equal(doc.querySelector('[data-account-invalid-banner]'), null, '401 banner must disappear completely')

    // 4. 粘贴非法文本时提示错误且不默默清空粘贴框
    vm.$.setupState.form.paste = 'not-a-valid-config'
    await nextTick()
    doc.querySelector('[data-parse-config-btn]')?.dispatchEvent(makeClickEvent())
    await flushTick()
    await nextTick()
    assert.ok(doc.querySelector('[data-parse-error]'), 'Invalid config must show inline format guidance')
    assert.equal(vm.$.setupState.form.paste, 'not-a-valid-config', 'Invalid config input must stay so user can fix it')

    // 5. 上传有效私钥后改选加密私钥文件，必须清空旧私钥且保留错误提示不被 watch 覆盖
    const credComp = vm.$.setupState.credential
    assert.ok(credComp)
    await credComp.importFile({ name: 'valid.key', size: DEMO_PEM.length, text: async () => DEMO_PEM } as File)
    await nextTick()
    assert.equal(vm.$.setupState.form.key, DEMO_PEM)
    await credComp.importFile({ name: 'locked.txt', size: 22, text: async () => 'Proc-Type: 4,ENCRYPTED' } as File)
    await nextTick()
    assert.equal(vm.$.setupState.form.key, '')
    const credErr = doc.querySelector('.dropzone .is-err')
    assert.ok(credErr && /passphrase|口令/.test(credErr.textContent), 'Encrypted PEM error must remain visible after modelValue clears')

    // 6. 点击「重置表单」一键彻底清空（含加密文件报错）
    doc.querySelector('[data-reset-account-form]')?.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.equal(vm.$.setupState.form.paste, '')
    assert.equal(vm.$.setupState.form.user, '')
    assert.equal(vm.$.setupState.form.tenancy, '')
    assert.equal(vm.$.setupState.parseError, '')
    assert.equal(doc.querySelector('.dropzone .is-err'), null)
  })
})

describe('Goal UX #2 & #3: 全站联动表单级联清除 + IPv6 排障细节 + 关于文案同步', () => {
  it('useLaunchDraft 切换账号与规格时原子清空旧账号配额、AD、镜像、子网与探测结果', async (ctx) => {
    const prevAccounts = state.accounts
    const prevDrawer = state.drawer
    state.accounts = [
      {
        id: 'acct-a', alias: 'Account A', code: 'TYO', colorIndex: 1,
        tenancyOcid: 't-a', tenancyTail: 'a', regions: ['ap-tokyo-1'], status: 'ok',
        lastCheckedAt: null, statusMessage: '', tier: 'unknown', subscriptionRead: false,
        trialEndsAt: null, openedAt: null, email: '', fingerprint: '',
        quota: { ocpuUsed: 2, ocpuLimit: 4, memUsed: 12, memLimit: 24, blockUsed: 50, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } },
        quotaRegion: 'ap-tokyo-1', createdAt: ''
      },
      {
        id: 'acct-b', alias: 'Account B', code: 'OSA', colorIndex: 2,
        tenancyOcid: 't-b', tenancyTail: 'b', regions: ['ap-osaka-1'], status: 'ok',
        lastCheckedAt: null, statusMessage: '', tier: 'unknown', subscriptionRead: false,
        trialEndsAt: null, openedAt: null, email: '', fingerprint: '',
        quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } },
        quotaRegion: 'ap-osaka-1', createdAt: ''
      }
    ]
    state.drawer = { kind: 'create-instance', accountId: 'acct-a', region: 'ap-tokyo-1' }

    ctx.after(() => {
      state.accounts = prevAccounts
      state.drawer = prevDrawer
    })

    ctx.mock.method(launchApi, 'presets', async () => ({ presets: [] }))
    ctx.mock.method(huntApi, 'list', async () => ({ tasks: [], limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 } }))
    ctx.mock.method(launchApi, 'availabilityDomains', async (_acc: string, reg: string) => ({
      availabilityDomains: [{ id: `ad-${reg}`, name: `${reg}-AD-1` }]
    }))
    ctx.mock.method(launchApi, 'shapes', async () => ({
      shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 1, memoryInGBs: 6, processorDescription: 'ARM' }]
    }))
    ctx.mock.method(launchApi, 'images', async (_acc: string, reg: string) => ({
      images: [{ id: `img-${reg}`, displayName: `Ubuntu-${reg}`, operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: new Date().toISOString() }]
    }))
    ctx.mock.method(networkApi, 'subnets', async (_acc: string, reg: string) => ({
      subnets: [{ id: `sn-${reg}`, displayName: `Subnet-${reg}`, cidrBlock: '10.0.0.0/24', vcnId: `vcn-${reg}`, lifecycleState: 'AVAILABLE', prohibitPublicIpOnVnic: false }]
    }))
    ctx.mock.method(insightsApi, 'quota', async (accId: string) => ({
      quotas: [{
        accountId: accId,
        region: accId === 'acct-a' ? 'ap-tokyo-1' : 'ap-osaka-1',
        items: [{ key: 'ocpu', name: 'ocpu', known: true, used: accId === 'acct-a' ? 2 : 0, limit: 4, unlimited: false }]
      }]
    }))
    ctx.mock.method(capacityApi, 'probe', async () => ({
      region: 'ap-tokyo-1', shape: 'VM.Standard.A1.Flex', results: []
    }))

    let draft!: ReturnType<typeof useLaunchDraft>
    const Harness = defineComponent({
      setup() {
        draft = useLaunchDraft()
        return () => h('div')
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(host as unknown as Element)
    await flushTick(50)
    await nextTick()

    draft.form.subnetId = 'sn-ap-tokyo-1'
    draft.form.autoVcn = false
    draft.osFilter.value = 'Ubuntu'
    draft.probeResult.value = { region: 'ap-tokyo-1', shape: 'VM.Standard.A1.Flex', results: [] }
    draft.probeError.value = 'stale probe err'
    draft.optionError.value = 'stale option err'
    assert.equal(draft.quota.ocpuUsed, 2)

    // 切换目标账号 A -> B：立刻清空 A 的所有区域/子网/镜像/探测/配额残留
    draft.form.accountId = 'acct-b'
    await nextTick()
    assert.equal(draft.form.subnetId, '', 'Subnet from account A must clear immediately on account switch')
    assert.equal(draft.form.autoVcn, true, 'autoVcn must reset to true on account switch')
    assert.equal(draft.osFilter.value, '', 'OS filter must clear on account switch')
    assert.equal(draft.probeResult.value, null, 'Capacity probe result from account A must clear')
    assert.equal(draft.probeError.value, '', 'Probe error from account A must clear')
    assert.equal(draft.optionError.value, '', 'Option error from account A must clear')

    await flushTick(50)
    await nextTick()
    assert.equal(draft.form.region, 'ap-osaka-1')
    assert.equal(draft.form.imageId, 'img-ap-osaka-1')
    assert.equal(draft.quota.ocpuUsed, 0)

    // 修改 OCPU 时同样清空旧容量探测结果
    draft.probeResult.value = { region: 'ap-osaka-1', shape: 'VM.Standard.A1.Flex', results: [] }
    draft.form.ocpu = 4
    await nextTick()
    assert.equal(draft.probeResult.value, null, 'Changing OCPU must invalidate previous capacity probe')
  })

  it('FirewallRulesModal 切换安全列表时清空自定义规则草稿、编辑态与冲突提示', async (ctx) => {
    const prevAccounts = state.accounts
    state.accounts = [{
      id: 'acct-fw', alias: 'FW', code: 'TYO', colorIndex: 1,
      tenancyOcid: 't', tenancyTail: 't', regions: ['ap-tokyo-1'], status: 'ok',
      lastCheckedAt: null, statusMessage: '', tier: 'unknown', subscriptionRead: false,
      trialEndsAt: null, openedAt: null, email: '', fingerprint: '',
      quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } },
      quotaRegion: 'ap-tokyo-1', createdAt: ''
    }]
    ctx.after(() => { state.accounts = prevAccounts })

    ctx.mock.method(networkApi, 'securityLists', async () => ({
      securityLists: [
        { id: 'sl-1', displayName: 'List 1', etag: 'e1', rulesVersion: 'v1', ingressSecurityRules: [], egressSecurityRules: [] },
        { id: 'sl-2', displayName: 'List 2', etag: 'e2', rulesVersion: 'v2', ingressSecurityRules: [], egressSecurityRules: [] }
      ]
    }))

    const host = new FakeElement('DIV')
    const app = createApp(FirewallRulesModal, {
      request: {
        kind: 'firewall',
        instanceId: 'inst-1',
        accountId: 'acct-fw',
        region: 'ap-tokyo-1',
        instanceName: 'web-1',
        securityListId: 'sl-1'
      }
    })
    ctx.after(() => { app.unmount() })
    const vm = app.mount(host as unknown as Element) as any
    await flushTick()
    await nextTick()

    vm.$.setupState.customForm.ports = '8080'
    vm.$.setupState.customForm.description = 'draft-for-sl-1'
    vm.$.setupState.conflictMessage = '409 stale conflict'
    vm.$.setupState.editingKey = 'ingress:0'

    vm.$.setupState.selectedListId = 'sl-2'
    await nextTick()

    assert.equal(vm.$.setupState.customForm.ports, '', 'Custom rule port draft must clear on security list switch')
    assert.equal(vm.$.setupState.customForm.description, '', 'Custom rule description must clear on security list switch')
    assert.equal(vm.$.setupState.conflictMessage, '', '409 conflict banner must clear on security list switch')
    assert.equal(vm.$.setupState.editingKey, null, 'Row edit state must exit on security list switch')
  })

  it('CloudflareDnsTab 切换 Zone 清空旧记录与报错，且同步表单切无 IPv6 实例时不残留旧 IP', async (ctx) => {
    const prevInstances = state.instances
    state.instances = [
      {
        id: 'i-v4-only', accountId: 'acct-1', name: 'v4-node', ocidTail: '0001',
        region: 'ap-tokyo-1', ad: 'AD-1', adFull: 'AD-1', shape: 'VM.Standard.A1.Flex',
        ocpu: 2, memGb: 12, baseline: '', publicIp: '203.0.113.10', privateIp: '10.0.0.2',
        ipv6: [], secondaryIpv4: [], secondaryIpv6: [], sshUser: 'ubuntu', osFamily: 'ubuntu',
        bootGb: 50, bootLimitGb: 200, vpu: 10, runningSince: null, note: '', createdAt: '', state: 'RUNNING'
      }
    ]
    ctx.after(() => { state.instances = prevInstances })

    ctx.mock.method(cloudflareApi, 'status', async () => ({
      configured: true,
      defaultZoneId: 'z-1',
      permissions: {
        tokenVerify: { status: 'ok' as const },
        zonesRead: { status: 'ok' as const },
        dnsRead: { status: 'ok' as const },
        dnsWrite: { status: 'ok' as const }
      }
    }))
    ctx.mock.method(cloudflareApi, 'zones', async () => ({
      items: [
        { id: 'z-1', name: 'a.example.com', status: 'active' },
        { id: 'z-2', name: 'b.example.com', status: 'active' }
      ]
    }))
    ctx.mock.method(cloudflareApi, 'records', async (zoneId: string) => ({
      items: [{ id: `rec-${zoneId}`, type: 'A', name: `node.${zoneId}.example.com`, content: '203.0.113.10', ttl: 1, proxied: false }]
    }))

    const host = new FakeElement('DIV')
    const app = createApp(CloudflareDnsTab)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    const vm = app.mount(host as unknown as Element) as any
    await flushTick(40)
    await nextTick()

    assert.equal(vm.$.setupState.records.length, 1)
    vm.$.setupState.filterName = 'stale-filter'
    vm.$.setupState.recordsError = 'stale-zone-error'

    // 切换 Zone 立刻清空旧筛选与旧报错
    vm.$.setupState.selectedZoneId = 'z-2'
    await nextTick()
    assert.equal(vm.$.setupState.filterName, '', 'Filter keyword must clear on Zone switch')
    assert.equal(vm.$.setupState.recordsError, '', 'Previous Zone error must clear on Zone switch')

    // 同步表单：实例仅有 IPv4，切换为 IPv6 时必须清空旧 IPv4 绝不残留
    vm.$.setupState.openSyncDrawer()
    await nextTick()
    assert.equal(vm.$.setupState.syncForm.ip, '203.0.113.10')
    vm.$.setupState.syncForm.ipVersion = 'ipv6'
    await nextTick()
    assert.equal(vm.$.setupState.syncForm.ip, '', 'Switching to IPv6 on IPv4-only instance must clear previous IPv4')
  })

  it('IPv6 结构化错误完整保留 step/stepLabel/ociCode/hint/partialProgress，InstanceNetworkTab 完整展示成功 osHint+warnings 与失败修复建议', async (ctx) => {
    const err = new ApiError(400, {
      code: 'ipv6_enable_subnet_ipv6_failed',
      message: '步骤「为纯 IPv4 子网添加 IPv6 /64 前缀」失败（OCI InvalidParameter (400)）：overlap。建议：请检查 VCN 是否已启用 /56 IPv6 CIDR 块',
      error: '步骤「为纯 IPv4 子网添加 IPv6 /64 前缀」失败（OCI InvalidParameter (400)）：overlap。建议：请检查 VCN 是否已启用 /56 IPv6 CIDR 块',
      step: 'enable_subnet_ipv6',
      stepLabel: '为纯 IPv4 子网添加 IPv6 /64 前缀',
      ociCode: 'InvalidParameter',
      ociStatus: 400,
      ociMessage: 'overlap',
      hint: '请检查 VCN 是否已启用 /56 IPv6 CIDR 块',
      advice: '请检查 VCN 是否已启用 /56 IPv6 CIDR 块',
      partialProgress: {
        completedSteps: ['已为 VCN cfoci-vcn 开通 IPv6 前缀 2001:db8:4000:aa00::/56'],
        warnings: ['安全列表写权限不足，已跳过自动放行'],
        mutatedCloudState: true
      }
    })
    assert.equal(err.step, 'enable_subnet_ipv6')
    assert.equal(err.stepLabel, '为纯 IPv4 子网添加 IPv6 /64 前缀')
    assert.equal(err.ociCode, 'InvalidParameter')
    assert.equal(err.ociStatus, 400)
    assert.equal(err.hint, '请检查 VCN 是否已启用 /56 IPv6 CIDR 块')
    assert.equal(err.partialProgress?.completedSteps?.length, 1)
    const info = formatDetailedError(err)
    assert.equal(info.step, 'enable_subnet_ipv6')
    assert.equal(info.stepLabel, '为纯 IPv4 子网添加 IPv6 /64 前缀')
    assert.equal(info.ociCode, 'InvalidParameter')
    assert.equal(info.hint, '请检查 VCN 是否已启用 /56 IPv6 CIDR 块')
    assert.equal(info.partialProgress?.mutatedCloudState, true)
    const formatted = formatDetailedErrorText(err)
    assert.ok(formatted.includes('enable_subnet_ipv6'))
    assert.ok(formatted.includes('InvalidParameter'))
    assert.ok(formatted.includes('请检查 VCN 是否已启用 /56 IPv6 CIDR 块'))

    const prevLocale = locale.value
    const prevConfirm = state.confirm
    const prevToast = state.toast
    const prevPrivacyMode = state.privacyMode
    ctx.after(() => {
      locale.value = prevLocale
      state.confirm = prevConfirm
      state.toast = prevToast
      state.privacyMode = prevPrivacyMode
    })
    locale.value = 'zh-CN'
    state.privacyMode = true

    const oracleHint = ipv6LeaseHint('oracle', true, true)
    assert.equal(oracleHint.command, 'sudo dhclient -6')
    assert.match(oracleHint.note, /dhclient -6/)
    const ubuntuHint = ipv6LeaseHint('ubuntu', true, true)
    assert.equal(ubuntuHint.command, 'sudo netplan apply')

    // 挂载 InstanceNetworkTab 验证前后端 IPv6 成功（address + osHint + warnings + steps）与失败（stepLabel + ociCode + hint + partialProgress）全量渲染
    ctx.mock.method(instanceOps, 'nlb500mStatus', async () => ({ enabled: false }))
    ctx.mock.method(accountsApi, 'permissions', async () => ({ report: null }))
    ctx.mock.method(instancesApi, 'list', async () => ({ instances: [], sync: { syncing: false, lastSync: '' } }))
    const addIpv6Mock = ctx.mock.method(instancesApi, 'addIpv6', async () => ({
      job: {
        id: 'job-v6-ok',
        kind: 'instance.enable_ipv6',
        title: '分配 IPv6 地址（jp-v4）',
        status: 'succeeded',
        progress: 100,
        summary: '云端已分配 IPv6 地址 2001:db8:1::10；如小鸡系统内尚未自动生效，需在实例内执行 DHCPv6 / dhclient -6 或重启网卡',
        error: '',
        accountId: 'acct-jp',
        instanceId: 'inst-jp-1',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        result: {
          address: '2001:db8:1::10',
          ipv6Id: 'ocid1.ipv6.oc1..demo',
          vnicId: 'vnic-jp-1',
          subnetId: 'sn-jp-1',
          vcnId: 'vcn-jp-1',
          vcnIpv6Cidr: '2001:db8::/56',
          subnetIpv6Cidr: '2001:db8:1::/64',
          steps: [
            '已为 VCN cfoci-vcn 开通 IPv6 前缀 2001:db8::/56',
            '已为子网 cfoci-pub 开通 IPv6 前缀 2001:db8:1::/64',
            '云端已分配 IPv6 地址 2001:db8:1::10；如小鸡系统内尚未自动生效，需在实例内执行 DHCPv6 / dhclient -6 或重启网卡'
          ],
          warnings: ['安全列表缺少 manage security-lists 权限，请手动放行 ::/0 出站'],
          osHint: '云端已分配 IPv6 地址 2001:db8:1::10；如小鸡系统内尚未自动生效，需在实例内执行 DHCPv6 / dhclient -6 或重启网卡',
          subrequestsUsed: 14
        }
      }
    }))

    const mockInst = {
      id: 'inst-jp-1', accountId: 'acct-jp', name: 'jp-v4', ocidTail: '0001',
      region: 'ap-tokyo-1', ad: 'AD-1', adFull: 'AD-1', shape: 'VM.Standard.A1.Flex',
      ocpu: 2, memGb: 12, baseline: '', publicIp: '198.51.100.10', privateIp: '10.0.0.2',
      ipv6: [], secondaryIpv4: [], secondaryIpv6: [], sshUser: 'opc', osFamily: 'oracle' as const,
      bootGb: 50, bootLimitGb: 200, vpu: 10, runningSince: null, note: '', createdAt: '', state: 'RUNNING' as const
    }
    const mockVnic = {
      vnicId: 'vnic-jp-1', attachmentId: 'att-1', displayName: 'primary', isPrimary: true,
      nicIndex: 0, privateIp: '10.0.0.2', publicIp: '198.51.100.10', publicIpType: 'EPHEMERAL',
      ipv6: [], vcnName: 'cfoci-vcn', subnetName: 'cfoci-pub', macAddress: '02:00:17:00:00:01',
      subnetId: 'sn-jp-1', secondaryIps: []
    }
    const mockCtx: any = {
      inst: computed(() => mockInst),
      account: computed(() => ({ id: 'acct-jp', code: 'TYO', alias: 'JP' })),
      detail: ref({ instance: { availabilityDomain: 'AD-1' }, vnics: [mockVnic], maxVnics: 2 }),
      detailLoading: ref(false),
      orderedVnics: computed(() => [mockVnic]),
      primaryVnic: computed(() => mockVnic),
      locked: computed(() => false),
      getId: () => 'inst-jp-1',
      loadDetail: async () => {},
      shownIp: (ip: string) => ip
    }

    const host = new FakeElement('DIV')
    const app = createApp(InstanceNetworkTab, { ctx: mockCtx })
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(host as unknown as Element)
    await nextTick()

    // 1. 触发分配 IPv6 成功：展示地址、osHint（含 dhclient -6）、warnings 与 steps
    host.querySelector('[data-add-ipv6-btn]')?.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.ok(state.confirm?.onConfirm, 'Clicking add IPv6 must open confirmation')
    await state.confirm.onConfirm()
    await flushTick(30)
    await nextTick()

    assert.equal(addIpv6Mock.mock.calls.length, 1)
    assert.ok(host.querySelector('[data-ipv6-success]'), 'Success banner must be visible')
    assert.ok(host.querySelector('[data-ipv6-os-hint]')?.textContent.includes('dhclient -6'), 'Backend osHint must render in success banner')
    assert.ok(host.querySelector('[data-ipv6-warnings]')?.textContent.includes('安全列表'), 'Backend warnings must render in success banner')
    const maskedStepsText = host.querySelector('[data-ipv6-steps]')?.textContent ?? ''
    assert.ok(!maskedStepsText.includes('2001:db8::/56'), 'Default privacyMode=true must mask IPv6 CIDR in success banner steps')
    assert.ok(maskedStepsText.includes('2001:db8:••••/56'), 'Masked IPv6 CIDR must render in success banner steps under privacyMode=true')
    state.privacyMode = false
    await nextTick()
    assert.ok(host.querySelector('[data-ipv6-steps]')?.textContent.includes('2001:db8::/56'), 'Completed steps must render plaintext CIDR when privacyMode=false')

    // 2. 模拟后端返回结构化 Ipv6ProvisionError：展示 stepLabel、ociCode、hint 与 partialProgress（默认隐私脱敏 + 关闭隐私模式明文验证）
    state.privacyMode = true
    addIpv6Mock.mock.mockImplementationOnce(async () => { throw err })
    host.querySelector('[data-add-ipv6-btn]')?.dispatchEvent(makeClickEvent())
    await nextTick()
    await state.confirm!.onConfirm()
    await flushTick(30)
    await nextTick()

    assert.ok(host.querySelector('[data-ipv6-error]'), 'Error banner must be visible on failure')
    assert.ok(host.querySelector('[data-ipv6-step]')?.textContent.includes('为纯 IPv4 子网添加 IPv6 /64 前缀'), 'Chinese stepLabel must render in error badge')
    assert.ok(host.querySelector('[data-ipv6-oci-code]')?.textContent.includes('InvalidParameter'), 'ociCode must render in error banner')
    assert.ok(host.querySelector('[data-ipv6-hint]')?.textContent.includes('请检查 VCN 是否已启用 /56 IPv6 CIDR 块'), 'Backend hint/advice must render in error banner')
    const maskedPartialText = host.querySelector('[data-ipv6-partial-steps]')?.textContent ?? ''
    assert.ok(!maskedPartialText.includes('2001:db8:4000:aa00::/56'), 'Default privacyMode=true must mask IPv6 CIDR in error banner partialProgress')
    assert.ok(maskedPartialText.includes('2001:db8:••••/56'), 'Masked IPv6 CIDR must render in error banner partialProgress under privacyMode=true')
    state.privacyMode = false
    await nextTick()
    assert.ok(host.querySelector('[data-ipv6-partial-steps]')?.textContent.includes('2001:db8:4000:aa00::/56'), 'Completed partialProgress steps must render plaintext CIDR when privacyMode=false')
    // P2-1: 弹窗内已有完整内联 [data-ipv6-error] 横幅时，Toast 仅给简明摘要绝不冗长裁字
    assert.ok(state.toast?.body && state.toast.body.length <= 120, `IPv6 error toast body should stay concise, got: ${state.toast?.body}`)
    assert.match(state.toast?.body ?? '', /InvalidParameter/)
    assert.match(state.toast?.body ?? '', /弹窗内诊断/)

    // 设置页关于/同步文案已同步为默认手动刷新 + L1/D1 缓存 + WebSocket 休眠推送（自动降级 SSE）
    const syncCopyZh = t.settingsPage.vSync(5)
    assert.match(syncCopyZh, /手动刷新/)
    assert.match(syncCopyZh, /WebSocket/)
    assert.match(syncCopyZh, /SSE/)
    assert.equal(syncCopyZh.includes('全量同步一次'), false)
  })
})

describe('Phase 3.5 清零回归门禁（P0 Scoped :global 拦截、P1-2 移动端顶栏、P2 竞态/Toast/表单清除、P3 细节）', () => {
  it('P0 永久静态门禁：全仓 web/src/**/*.vue 的 <style scoped> 块严禁出现 :global(...) 后代选择器', () => {
    const walkVue = (dir: string): string[] => {
      const out: string[] = []
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) out.push(...walkVue(full))
        else if (name.endsWith('.vue')) out.push(full)
      }
      return out
    }
    const scopedBlockRe = /<style\b[^>]*\bscoped\b[^>]*>([\s\S]*?)<\/style>/gi
    const forbiddenGlobalRe = /:global\([^)]+\)\s+/
    for (const file of walkVue('src')) {
      const code = readFileSync(file, 'utf8')
      for (const match of code.matchAll(scopedBlockRe)) {
        const css = (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
        const bad = css.match(forbiddenGlobalRe)
        assert.equal(
          bad,
          null,
          `${file} <style scoped> must NOT contain :global(...) descendant selector (stripped by Vue scoped compiler): ${bad?.[0] ?? ''}`
        )
      }
    }

    // 确认 LoadingBar 与 AccountWorkbenchView 已迁入非 scoped <style> 且使用明确语义类名
    const lbCode = readFileSync('src/components/LoadingBar.vue', 'utf8')
    assert.match(lbCode, /<style>[\s\S]*html\.dark\s+\.cf-lbar--global\s+\.cf-lbar__beam[\s\S]*<\/style>/)
    assert.match(lbCode, /<style>[\s\S]*html\[data-motion='reduced'\]\s+\.cf-lbar--global\.is-on\s+\.cf-lbar__beam[\s\S]*<\/style>/)
    assert.match(lbCode, /<style>[\s\S]*html\[data-motion='reduced'\]\s+\.cf-lbar--global\.is-on\s+\.cf-lbar__pulse[\s\S]*<\/style>/)

    const wbCode = readFileSync('src/views/AccountWorkbenchView.vue', 'utf8')
    assert.match(wbCode, /<style>[\s\S]*html\[data-motion='reduced'\]\s+\.wb-act-btn:active:not\(:disabled\)[\s\S]*<\/style>/)

    // P3-3: App.vue 已移除无引用死样式 .route-lbar
    const appCode = readFileSync('src/App.vue', 'utf8')
    assert.equal(appCode.includes('.route-lbar'), false, 'App.vue must not keep dead .route-lbar CSS rule')

    // P2-1: BottomStack 弹窗态 Toast 最大高度已放宽至 min(34dvh, 220px)
    const bsCode = readFileSync('src/components/cfsmx/BottomStack.vue', 'utf8')
    assert.match(bsCode, /min\(34dvh,\s*220px\)/)
    assert.equal(bsCode.includes('122px'), false, 'BottomStack modal Toast must not hard-clip at 122px')
  })

  it('P1-2: AppTopBar 移动端（< 640px）将外观与后台作业收纳进用户菜单，并收敛加载指示器至 <= 18px', async (ctx) => {
    const prevLocale = locale.value
    locale.value = 'zh-CN'
    ctx.after(() => { locale.value = prevLocale })

    const topCode = readFileSync('src/components/AppTopBar.vue', 'utf8')
    assert.match(topCode, /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*\[data-theme-toggle\][\s\S]*\.top__jobs\s*\{\s*display:\s*none;\s*\}/)
    assert.match(topCode, /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*\.top__loading-pill\s*\{[\s\S]*width:\s*16px/)
    assert.match(topCode, /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*\.top__loading-text\s*\{\s*display:\s*none;\s*\}/)

    const target = new FakeElement('DIV')
    const app = createApp(AppTopBar)
    app.component('RouterLink', defineComponent({
      props: { to: [String, Object] },
      setup(_, { slots }) { return () => h('a', {}, slots.default?.()) }
    }))
    app.provide(routeLocationKey, { path: '/settings', query: { section: 'general' }, params: {}, meta: {} } as never)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(target as unknown as Element)
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    target.querySelector('.top__avatar')?.dispatchEvent(makeClickEvent())
    await nextTick()
    assert.ok(doc.querySelector('[data-mobile-theme-toggle]'), 'User menu must include mobile theme toggle')
    assert.ok(doc.querySelector('[data-mobile-jobs-btn]'), 'User menu must include mobile background jobs trigger')
  })

  it('P2-2 + P2-3 + P3-1: AddAccountDrawer 401 自动滚入视口、文案修正为下方/below，且异步校验 finally 按 revision 隔离不误关新请求 loading', async (ctx) => {
    const prevAccounts = state.accounts
    const prevLocale = locale.value
    state.accounts = []
    locale.value = 'zh-CN'

    let scrollIntoViewCalls = 0
    const origScrollIntoView = (FakeElement.prototype as any).scrollIntoView
    ;(FakeElement.prototype as any).scrollIntoView = function () {
      scrollIntoViewCalls += 1
    }

    ctx.after(() => {
      state.accounts = prevAccounts
      locale.value = prevLocale
      if (origScrollIntoView === undefined) delete (FakeElement.prototype as any).scrollIntoView
      else (FakeElement.prototype as any).scrollIntoView = origScrollIntoView
    })

    let resolveCheckA!: (v: any) => void
    let resolveCheckB!: (v: any) => void
    let checkCall = 0
    ctx.mock.method(accountsApi, 'checkDraft', () => new Promise(resolve => {
      checkCall += 1
      if (checkCall === 1) resolveCheckA = resolve
      else resolveCheckB = resolve
    }))

    let resolvePermA!: (v: any) => void
    let resolvePermB!: (v: any) => void
    let permCall = 0
    ctx.mock.method(accountsApi, 'checkDraftPermissions', () => new Promise(resolve => {
      permCall += 1
      if (permCall === 1) resolvePermA = resolve
      else resolvePermB = resolve
    }))

    const target = new FakeElement('DIV')
    const app = createApp(AddAccountDrawer)
    ctx.after(() => { app.unmount() })
    const vm = app.mount(target as unknown as Element) as any
    const doc = globalThis.document as unknown as FakeElement

    // 填入账号 A 凭据并启动在途测试
    vm.$.setupState.form.tenancy = 'ocid1.tenancy.oc1..a'
    vm.$.setupState.form.user = 'ocid1.user.oc1..a'
    vm.$.setupState.form.fingerprint = 'aa:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff'
    vm.$.setupState.form.region = 'ap-tokyo-1'
    vm.$.setupState.form.key = DEMO_PEM
    await nextTick()

    const testA = vm.$.setupState.runTest()
    await nextTick()
    assert.equal(vm.$.setupState.testing, true)

    // 在 A 校验在途时切换到账号 B 凭据：clearVerificationAndErrors 必须立刻重置 testing=false
    vm.$.setupState.form.user = 'ocid1.user.oc1..b'
    await nextTick()
    assert.equal(vm.$.setupState.testing, false, 'Changing credentials while A is in-flight must reset testing immediately')

    // 立刻启动账号 B 的测试，随后让 A 的陈旧请求较晚返回：绝不能把 B 的 testing 提前关掉，也不能把 A 的 401 写入 B
    const testB = vm.$.setupState.runTest()
    await nextTick()
    assert.equal(vm.$.setupState.testing, true)

    resolveCheckA({
      ok: false,
      steps: [{ key: 'auth', label: 'A', ok: false, detail: '401' }],
      errorCode: 'NotAuthenticated',
      errorText: 'stale A error',
      accountMayBeInvalid: true
    })
    await testA
    await nextTick()
    assert.equal(vm.$.setupState.testing, true, 'Stale A finally must NOT flip B testing to false')
    assert.equal(vm.$.setupState.accountMayBeInvalid, false, 'Stale A 401 must NOT overwrite B state')

    // B 校验返回 401：触发 invalid-banner 自动滚入视口，且文案修正为「下方」而非「上方」
    resolveCheckB({
      ok: false,
      steps: [{ key: 'auth', label: '身份鉴权', ok: false, detail: '401' }],
      errorCode: 'NotAuthenticated',
      errorText: 'B 401 invalid',
      accountMayBeInvalid: true
    })
    await testB
    await nextTick()
    await nextTick()
    assert.equal(vm.$.setupState.testing, false)
    assert.equal(vm.$.setupState.accountMayBeInvalid, true)
    assert.ok(scrollIntoViewCalls >= 1, '401 invalid banner must auto scrollIntoView into modal viewport')
    const banner = doc.querySelector('[data-account-invalid-banner]')
    assert.ok(banner?.textContent.includes('下方'), 'Chinese 401 hint must say 下方')
    assert.equal(banner?.textContent.includes('上方'), false, 'Chinese 401 hint must not say 上方')

    locale.value = 'en'
    await nextTick()
    assert.ok(banner?.textContent.includes('below'), 'English 401 hint must say below')
    assert.equal(banner?.textContent.includes('above'), false, 'English 401 hint must not say above')

    // 验证 runPermCheck 的 revision 守卫同样隔离 A/B 并发
    const permA = vm.$.setupState.runPermCheck()
    await nextTick()
    assert.equal(vm.$.setupState.permLoading, true)
    vm.$.setupState.form.user = 'ocid1.user.oc1..c'
    await nextTick()
    assert.equal(vm.$.setupState.permLoading, false)
    const permB = vm.$.setupState.runPermCheck()
    await nextTick()
    assert.equal(vm.$.setupState.permLoading, true)
    const emptyReport = {
      checkedAt: new Date().toISOString(),
      policy: 'ok' as const,
      groups: [],
      summary: { ok: 1, missing: 0, unknown: 0, total: 1 },
      items: []
    }
    resolvePermA({ report: { ...emptyReport, summary: { ok: 0, missing: 1, unknown: 0, total: 1 } } })
    await permA
    await nextTick()
    assert.equal(vm.$.setupState.permLoading, true, 'Stale permA finally must NOT turn off permB loading')
    resolvePermB({ report: emptyReport })
    await permB
    await nextTick()
    assert.equal(vm.$.setupState.permLoading, false)
  })

  it('P2-4: useLaunchDraft probeLiveCapacity / loadImages / loadSubnets 并发竞态隔离，旧上下文迟到回包不污染新账号与 loading 状态', async (ctx) => {
    const prevAccounts = state.accounts
    const prevDrawer = state.drawer
    state.accounts = [
      {
        id: 'race-a', alias: 'Race A', code: 'TYO', colorIndex: 1,
        tenancyOcid: 't-a', tenancyTail: 'a', regions: ['ap-tokyo-1'], status: 'ok',
        lastCheckedAt: null, statusMessage: '', tier: 'unknown', subscriptionRead: false,
        trialEndsAt: null, openedAt: null, email: '', fingerprint: '',
        quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } },
        quotaRegion: 'ap-tokyo-1', createdAt: ''
      },
      {
        id: 'race-b', alias: 'Race B', code: 'OSA', colorIndex: 2,
        tenancyOcid: 't-b', tenancyTail: 'b', regions: ['ap-osaka-1'], status: 'ok',
        lastCheckedAt: null, statusMessage: '', tier: 'unknown', subscriptionRead: false,
        trialEndsAt: null, openedAt: null, email: '', fingerprint: '',
        quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } },
        quotaRegion: 'ap-osaka-1', createdAt: ''
      }
    ]
    state.drawer = { kind: 'create-instance', accountId: 'race-a', region: 'ap-tokyo-1' }
    ctx.after(() => {
      state.accounts = prevAccounts
      state.drawer = prevDrawer
    })

    const deferredImages: Record<string, Array<(v: any) => void>> = {}
    const deferredSubnets: Record<string, Array<(v: any) => void>> = {}
    const deferredProbes: Array<(v: any) => void> = []

    ctx.mock.method(launchApi, 'presets', async () => ({ presets: [] }))
    ctx.mock.method(huntApi, 'list', async () => ({ tasks: [], limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 } }))
    ctx.mock.method(launchApi, 'availabilityDomains', async (_acc: string, reg: string) => ({
      availabilityDomains: [{ id: `ad-${reg}`, name: `${reg}-AD-1` }]
    }))
    ctx.mock.method(launchApi, 'shapes', async () => ({
      shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 1, memoryInGBs: 6, processorDescription: 'ARM' }]
    }))
    ctx.mock.method(launchApi, 'images', (_acc: string, reg: string) => new Promise(resolve => {
      ;(deferredImages[reg] ??= []).push(resolve)
    }))
    ctx.mock.method(networkApi, 'subnets', (_acc: string, reg: string) => new Promise(resolve => {
      ;(deferredSubnets[reg] ??= []).push(resolve)
    }))
    ctx.mock.method(insightsApi, 'quota', async () => ({ quotas: [] }))
    ctx.mock.method(capacityApi, 'probe', () => new Promise(resolve => {
      deferredProbes.push(resolve)
    }))

    let draft!: ReturnType<typeof useLaunchDraft>
    const Harness = defineComponent({
      setup() {
        draft = useLaunchDraft()
        return () => h('div')
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.provide(routerKey, { push: async () => {}, replace: async () => {} } as never)
    ctx.after(() => { app.unmount() })
    app.mount(host as unknown as Element)
    await flushTick(30)
    await nextTick()

    // 启动 A 的实时探测（挂起），此时 A 的 images 与 subnets 也在途
    const probeA = draft.probeLiveCapacity()
    await nextTick()
    assert.equal(draft.probing.value, true)
    assert.equal(draft.loadingImages.value, true)
    assert.equal(draft.loadingSubnets.value, true)

    // 切换至账号 B：旧探测立即失效且 probing 归 false，随后发起 B 的探测与资源加载
    draft.form.accountId = 'race-b'
    await flushTick(30)
    await nextTick()
    assert.equal(draft.probing.value, false, 'Switching account must reset probing immediately')
    assert.equal(draft.loadingImages.value, true)
    assert.equal(draft.loadingSubnets.value, true)

    const probeB = draft.probeLiveCapacity()
    await nextTick()
    assert.equal(draft.probing.value, true)

    // 让 A 的旧 probe / images / subnets 迟到返回：不得覆盖 B 的结果，也不得提前关掉 B 的 loading
    deferredProbes[0]?.({ region: 'ap-tokyo-1', shape: 'VM.Standard.A1.Flex', results: [] })
    await probeA
    for (const r of deferredImages['ap-tokyo-1'] ?? []) {
      r({ images: [{ id: 'stale-img-tokyo', displayName: 'Stale Tokyo', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: new Date().toISOString() }] })
    }
    for (const r of deferredSubnets['ap-tokyo-1'] ?? []) {
      r({ subnets: [{ id: 'stale-sn-tokyo', displayName: 'Stale Tokyo SN', cidrBlock: '10.0.0.0/24', vcnId: 'vcn-a', lifecycleState: 'AVAILABLE', prohibitPublicIpOnVnic: false }] })
    }
    await flushTick(20)
    await nextTick()

    assert.equal(draft.probing.value, true, 'Stale probe A finally must NOT flip probe B probing to false')
    assert.equal(draft.probeResult.value, null, 'Stale probe A result must NOT overwrite B')
    assert.equal(draft.loadingImages.value, true, 'Stale images A finally must NOT flip B loadingImages to false')
    assert.equal(draft.loadingSubnets.value, true, 'Stale subnets A finally must NOT flip B loadingSubnets to false')
    assert.equal(draft.images.value.length, 0, 'Stale images A must NOT pollute B')
    assert.equal(draft.subnets.value.length, 0, 'Stale subnets A must NOT pollute B')

    // 让 B 的真实请求完成：结果正常写入，loading 正确归 false
    deferredProbes[1]?.({ region: 'ap-osaka-1', shape: 'VM.Standard.A1.Flex', results: [] })
    await probeB
    for (const r of deferredImages['ap-osaka-1'] ?? []) {
      r({ images: [{ id: 'img-osaka-ok', displayName: 'Ubuntu Osaka', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: new Date().toISOString() }] })
    }
    for (const r of deferredSubnets['ap-osaka-1'] ?? []) {
      r({ subnets: [{ id: 'sn-osaka-ok', displayName: 'Subnet Osaka', cidrBlock: '10.1.0.0/24', vcnId: 'vcn-b', lifecycleState: 'AVAILABLE', prohibitPublicIpOnVnic: false }] })
    }
    await flushTick(20)
    await nextTick()

    assert.equal(draft.probing.value, false)
    assert.equal(draft.probeResult.value?.region, 'ap-osaka-1')
    assert.equal(draft.loadingImages.value, false)
    assert.equal(draft.loadingSubnets.value, false)
    assert.equal(draft.form.imageId, 'img-osaka-ok')
    assert.equal(draft.subnets.value[0]?.id, 'sn-osaka-ok')
  })

  it('P2-5: TgBotSettingsPanel 编辑任意表单字段后即时清空陈旧 formError', async (ctx) => {
    const prevLocation = (globalThis.window as any).location
    ;(globalThis.window as any).location = { origin: 'https://panel.example.com' }
    ctx.after(() => {
      if (prevLocation === undefined) delete (globalThis.window as any).location
      else (globalThis.window as any).location = prevLocation
    })
    ctx.mock.method(tgbotApi, 'getConfig', async () => ({
      enabled: false,
      mode: 'webhook',
      running: false,
      hasBotToken: false,
      tokenHint: '',
      hasWebhookSecret: false,
      webhookUrl: '',
      chatIds: [],
      dailyReportEnabled: false,
      dailyReportHour: 9,
      dailyReportTimezone: 'Asia/Shanghai',
      lastUpdateAt: null,
      lastError: ''
    }))

    const host = new FakeElement('DIV')
    const app = createApp(TgBotSettingsPanel)
    ctx.after(() => { app.unmount() })
    const vm = app.mount(host as unknown as Element) as any
    await flushTick(20)
    await nextTick()

    // 故意制造非法每日推送小时触发校验失败
    vm.$.setupState.form.enabled = true
    vm.$.setupState.form.botToken = '123456:demo_token_placeholder'
    vm.$.setupState.form.chatIdsText = '10001'
    vm.$.setupState.form.dailyReportEnabled = true
    vm.$.setupState.form.dailyReportHour = 99
    await vm.$.setupState.saveConfig()
    await nextTick()
    assert.ok(vm.$.setupState.formError.length > 0, 'Invalid form must set formError')

    // 修改表单输入后陈旧 formError 立即归零
    vm.$.setupState.form.dailyReportHour = 9
    await nextTick()
    assert.equal(vm.$.setupState.formError, '', 'Editing TgBot form must clear stale formError immediately')
  })
})
