import './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildCommandCatalog, searchCommandCatalog } from '../src/lib/navigation'
import { copy, selectElementText } from '../src/lib/format'
import { buildDraftFromConfigProfile } from '../src/lib/accountInput'
import { useOverlayStack } from '../src/composables/useOverlayStack'
import { FakeElement, FakeKeyboardEvent } from './setup-env'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { state } from '../src/store/state'
import { bulk, requestRestart, requestStop } from '../src/store/actions'
import type { ConfigProfileDTO } from '../src/api/types'

describe('Wave P1-A: ⌘K 新手同义词 100% 召回与快捷动作 (M-P1-06)', () => {
  const catalog = buildCommandCatalog()

  const CASES: Array<[term: string, expectedIdPattern: RegExp]> = [
    ['放行端口', /^segment:rules|^nav:network/],
    ['端口', /^segment:rules|^nav:network/],
    ['443', /^segment:rules|^nav:network/],
    ['80', /^segment:rules|^nav:network/],
    ['入站', /^segment:rules|^nav:network/],
    ['面容', /^setting:passkey|^nav:settings-auth/],
    ['指纹', /^setting:passkey|^nav:settings-auth/],
    ['Passkey', /^setting:passkey|^nav:settings-auth/],
    ['添加账号', /^action:add-account|^segment:accounts|^nav:accounts/],
    ['导入', /^action:add-account|^segment:accounts|^segment:backup|^setting:backup/],
    ['免费额度', /^segment:inventory|^nav:accounts/],
    ['Always Free', /^segment:inventory|^action:new-hunt|^segment:hunt|^nav:accounts/],
    ['库存', /^segment:capacity|^segment:hunt|^action:new-hunt/],
    ['ARM', /^segment:capacity|^segment:hunt|^action:new-hunt|^segment:inventory/],
    ['AMD', /^segment:capacity|^segment:hunt|^action:new-hunt|^segment:inventory/],
    ['可用区', /^segment:capacity|^segment:hunt|^action:new-hunt/],
    ['串口', /^segment:console|^nav:instances/],
    ['SSH', /^segment:console|^nav:instances/],
    ['终端', /^segment:console|^nav:instances/],
    ['10TB', /^segment:traffic|^nav:accounts/],
    ['免费流量', /^segment:traffic|^nav:accounts/],
    ['出站', /^segment:traffic|^segment:rules|^nav:accounts/],
    ['Claude', /^nav:api-mcp/],
    ['Cursor', /^nav:api-mcp/],
    ['uTools', /^nav:api-mcp/],
    ['Gemini', /^nav:api-mcp/],
    ['改密码', /^setting:password|^nav:settings-auth/],
    ['换IP', /^segment:ip-rotate|^nav:hunt/],
    ['DDNS', /^segment:ip-rotate|^segment:cloudflareDns|^nav:hunt/],
    ['救砖', /^segment:console|^nav:instances/],
    ['Cloud Shell', /^segment:console|^nav:instances/],
    ['Telegram', /^segment:notify|^setting:tgbot|^nav:settings-integrations/],
    ['日报', /^setting:tgbot|^nav:settings-integrations/],
    ['通知', /^segment:notify|^setting:tgbot|^nav:settings-integrations/],
    ['备份', /^segment:backup|^setting:backup|^nav:settings-maintenance/],
    ['审计', /^segment:audit|^nav:settings-maintenance/]
  ]

  it('36 个高频新手词全部命中且指向正确路由/设置/快捷动作', () => {
    for (const [term, pattern] of CASES) {
      const hits = searchCommandCatalog(term, catalog)
      assert.ok(hits.length > 0, `⌘K keyword "${term}" returned 0 hits`)
      assert.ok(
        hits.some(h => pattern.test(h.id)),
        `⌘K keyword "${term}" returned [${hits.map(h => h.id).join(', ')}], expected match ${pattern}`
      )
    }
  })

  it('包含「添加 OCI 账号」与「新建抢机任务」两个快捷动作', () => {
    const addHits = searchCommandCatalog('添加 OCI 账号', catalog)
    assert.equal(addHits[0]?.action, 'add-account')
    const huntHits = searchCommandCatalog('新建抢机任务', catalog)
    assert.equal(huntHits[0]?.action, 'new-hunt')
  })
})

describe('Wave P1-A: copy() 真实成败返回值 (M-P1-18)', () => {
  it('Clipboard API 不可用且 execCommand 失败或缺失时返回 false，成功时返回 true', async () => {
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const doc = document as unknown as {
      execCommand?: (cmd: string) => boolean
      createElement: typeof document.createElement
      body: { appendChild: (el: unknown) => void }
    }
    const origExec = doc.execCommand
    const origCreate = doc.createElement
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new Error('denied') } }
      })
      doc.createElement = ((tag: string) => {
        const el = origCreate.call(document, tag) as unknown as Record<string, unknown>
        el.focus = () => {}
        el.select = () => {}
        el.setSelectionRange = () => {}
        return el as unknown as HTMLElement
      }) as typeof document.createElement

      // execCommand returns false -> copy returns false
      doc.execCommand = () => false
      assert.equal(await copy('secret-1'), false)

      // execCommand throws -> copy returns false
      doc.execCommand = () => { throw new Error('unsupported') }
      assert.equal(await copy('secret-2'), false)

      // execCommand returns true -> copy returns true
      doc.execCommand = () => true
      assert.equal(await copy('secret-3'), true)

      // Clipboard API succeeds -> copy returns true
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => undefined }
      })
      doc.execCommand = () => false
      assert.equal(await copy('secret-4'), true)
    } finally {
      if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard)
      doc.execCommand = origExec
      doc.createElement = origCreate
    }
  })
})

describe('Wave P1-A: parse-config 多 profile 切换回填 (M-P1-05)', () => {
  const profiles: ConfigProfileDTO[] = [
    {
      name: 'DEFAULT',
      userOcid: 'ocid1.user.oc1..aaa',
      fingerprint: 'aa:bb:cc:dd',
      tenancyOcid: 'ocid1.tenancy.oc1..aaa',
      region: 'ap-tokyo-1',
      keyFile: '~/.oci/tokyo.pem',
      hasPassPhrase: false,
      complete: true,
      missing: null,
      suggestedCode: 'TYO'
    },
    {
      name: 'osaka-prod',
      userOcid: 'ocid1.user.oc1..bbb',
      fingerprint: '11:22:33:44',
      tenancyOcid: 'ocid1.tenancy.oc1..bbb',
      region: 'ap-osaka-1',
      keyFile: '~/.oci/osaka.pem',
      hasPassPhrase: false,
      complete: true,
      missing: null,
      suggestedCode: 'OSA'
    }
  ]

  it('切换第 2 个 profile 立即更新全部凭据、自动别名与短代号，且保留用户手填值', () => {
    const first = buildDraftFromConfigProfile(profiles[0]!, {
      locale: 'zh-CN',
      existingCodes: []
    })
    assert.equal(first.region, 'ap-tokyo-1')
    assert.equal(first.tenancy, 'ocid1.tenancy.oc1..aaa')
    assert.equal(first.code, 'TYO')

    // 未手改别名时，切换到 profile 2 同步更新别名和短代号
    const second = buildDraftFromConfigProfile(profiles[1]!, {
      locale: 'zh-CN',
      existingCodes: [],
      currentAlias: first.alias,
      lastSuggestedAlias: first.suggestedAlias
    })
    assert.equal(second.region, 'ap-osaka-1')
    assert.equal(second.user, 'ocid1.user.oc1..bbb')
    assert.equal(second.fingerprint, '11:22:33:44')
    assert.equal(second.code, 'OSA')
    assert.notEqual(second.alias, first.alias)

    // 用户手填别名和短代号后切换 profile，保留用户手填内容但更新凭据字段
    const kept = buildDraftFromConfigProfile(profiles[0]!, {
      locale: 'zh-CN',
      existingCodes: [],
      currentAlias: '我的自定义别名',
      lastSuggestedAlias: second.suggestedAlias,
      manualCode: true,
      currentCode: 'CUS'
    })
    assert.equal(kept.tenancy, 'ocid1.tenancy.oc1..aaa')
    assert.equal(kept.alias, '我的自定义别名')
    assert.equal(kept.code, 'CUS')
  })
})

describe('Wave P1-A: 单机与批量关机/软重启接入 Tier 1 L2 确认与目标标识 (M-P1-01)', () => {
  it('requestStop / requestRestart / bulk(stop|restart) 均弹出 L2 确认框并携带目标信息', async () => {
    const prevAccounts = state.accounts
    const prevInstances = state.instances
    const prevConfirm = state.confirm
    state.selection.clear()
    try {
      state.accounts = [
        {
          id: 'acct-1', alias: 'Tokyo', code: 'TYO', colorIndex: 1,
          tenancyOcid: 't1', tenancyTail: 't1', regions: ['ap-tokyo-1'], status: 'ok',
          lastCheckedAt: null, statusMessage: '', tier: 'unknown', subscriptionRead: false,
          trialEndsAt: null, openedAt: null, email: '', fingerprint: '',
          quota: { ocpuUsed: 0, ocpuLimit: 4, memUsed: 0, memLimit: 24, blockUsed: 0, blockLimit: 200, microUsed: 0, microLimit: 2, unlimited: { ocpu: false, mem: false, block: false, micro: false } },
          quotaRegion: 'ap-tokyo-1', createdAt: ''
        }
      ]
      state.instances = [
        {
          id: 'inst-1', accountId: 'acct-1', name: 'web-01', ocidTail: '0001',
          region: 'ap-tokyo-1', ad: 'AD-1', adFull: 'x:AP-TOKYO-1-AD-1',
          shape: 'VM.Standard.A1.Flex', ocpu: 2, memGb: 12, baseline: '',
          publicIp: '192.0.2.10', privateIp: '10.0.0.2', ipv6: [], secondaryIpv4: [], secondaryIpv6: [],
          sshUser: 'ubuntu', osFamily: 'ubuntu', bootGb: 50, bootLimitGb: 200, vpu: 10,
          runningSince: null, note: '', createdAt: '', state: 'RUNNING'
        }
      ]

      state.confirm = null
      requestStop('inst-1')
      assert.equal(state.confirm?.level, 2)
      assert.equal(state.confirm?.target, '[TYO] ap-tokyo-1 · web-01')

      state.confirm = null
      requestRestart('inst-1')
      assert.equal(state.confirm?.level, 2)
      assert.equal(state.confirm?.target, '[TYO] ap-tokyo-1 · web-01')

      state.confirm = null
      state.selection.add('inst-1')
      await bulk('stop')
      assert.equal(state.confirm?.level, 2)
      assert.ok(state.confirm?.target?.includes('TYO'))

      state.confirm = null
      await bulk('restart')
      assert.equal(state.confirm?.level, 2)
      assert.ok(state.confirm?.target?.includes('TYO'))
    } finally {
      state.accounts = prevAccounts
      state.instances = prevInstances
      state.confirm = prevConfirm
      state.selection.clear()
    }
  })
})

describe('Round 2 缺陷修复单测（P1-02 焦点循环 + P2-01 selectElementText 返回值）', () => {
  it('useOverlayStack 对 Tab / Shift+Tab 从中间节点始终 preventDefault 并按可见节点循环聚焦', async () => {
    const open = ref(true)
    const container = new FakeElement('ASIDE')
    const link = container.appendChild(new FakeElement('A'))
    link.setAttribute('href', '#/overview')
    const closeBtn = container.appendChild(new FakeElement('BUTTON'))
    const navBtn = container.appendChild(new FakeElement('BUTTON'))

    const Harness = defineComponent({
      setup() {
        useOverlayStack({
          active: open,
          onEscape: () => { open.value = false },
          getContainer: () => container as unknown as HTMLElement
        })
        return () => h('div')
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.mount(host as unknown as Element)
    await nextTick()

    // 焦点位于第 2 个节点（closeBtn）时按 Shift+Tab，必须主动 preventDefault 并精准移至第 1 个节点（link）
    closeBtn.focus()
    const shiftEvt = new FakeKeyboardEvent('keydown', { key: 'Tab', shiftKey: true })
    window.dispatchEvent(shiftEvt as unknown as Event)
    assert.equal(shiftEvt.defaultPrevented, true)
    assert.equal(document.activeElement, link)

    // 再按 Shift+Tab 循环至末尾节点（navBtn）
    const shiftWrap = new FakeKeyboardEvent('keydown', { key: 'Tab', shiftKey: true })
    window.dispatchEvent(shiftWrap as unknown as Event)
    assert.equal(shiftWrap.defaultPrevented, true)
    assert.equal(document.activeElement, navBtn)

    // 正向 Tab 循环回首节点（link）
    const fwdWrap = new FakeKeyboardEvent('keydown', { key: 'Tab' })
    window.dispatchEvent(fwdWrap as unknown as Event)
    assert.equal(fwdWrap.defaultPrevented, true)
    assert.equal(document.activeElement, link)

    app.unmount()
  })

  it('selectElementText 在无元素或无选区时返回 false，选中非空文本时返回 true', () => {
    assert.equal(selectElementText(null), false)
    assert.equal(selectElementText(undefined), false)

    const emptyEl = new FakeElement('PRE')
    emptyEl.textContent = '   '
    assert.equal(selectElementText(emptyEl as unknown as Element), false)

    const origCreateRange = (document as unknown as Record<string, unknown>).createRange
    const origGetSelection = (window as unknown as Record<string, unknown>).getSelection
    try {
      let selected = ''
      ;(document as unknown as Record<string, unknown>).createRange = () => ({
        selectNodeContents(node: { textContent?: string }) {
          selected = node.textContent ?? ''
        }
      })
      ;(window as unknown as Record<string, unknown>).getSelection = () => ({
        removeAllRanges() { /* noop */ },
        addRange() { /* noop */ },
        toString() { return selected }
      })
      const disconnectedEl = new FakeElement('PRE')
      const disconnectedTxt = new FakeElement('#TEXT')
      disconnectedTxt.textContent = 'Allow group CFOCI to read usage-report'
      disconnectedEl.appendChild(disconnectedTxt)
      disconnectedEl.isConnected = false
      assert.equal(selectElementText(disconnectedEl as unknown as Element), false)

      const codeEl = new FakeElement('PRE')
      const codeTxt = new FakeElement('#TEXT')
      codeTxt.textContent = 'Allow group CFOCI to read usage-report'
      codeEl.appendChild(codeTxt)
      assert.equal(selectElementText(codeEl as unknown as Element), true)
    } finally {
      ;(document as unknown as Record<string, unknown>).createRange = origCreateRange
      ;(window as unknown as Record<string, unknown>).getSelection = origGetSelection
    }
  })
})
