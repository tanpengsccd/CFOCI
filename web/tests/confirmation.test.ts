import './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { reactive } from 'vue'
import { defaultInstanceTarget, getScopedAccounts, resolveDefaultAccountScope } from '../src/lib/accountScope'
import { snapshot, targetLabel } from '../src/lib/confirmation'
import { state } from '../src/store/state'
import { closeDrawerIf, openDrawer } from '../src/store/ui'

const accounts = [
  { id: 'a', regions: ['osaka'] },
  { id: 'b', regions: ['tokyo', 'seoul'] },
  { id: 'c', regions: ['tokyo'] }
]
function filters(ids: string[], regions: string[] = []) {
  return { accountFilter: new Set(ids), regionFilter: new Set(regions) }
}

describe('resolveDefaultAccountScope', () => {
  it('单选和区域优先于旧模板', () => {
    assert.deepEqual(
      resolveDefaultAccountScope(accounts, filters(['b'], ['seoul']), {
        accountId: 'a', region: 'osaka'
      }),
      { accountId: 'b', region: 'seoul' }
    )
  })

  it('多选仅保留范围内的旧账号，不可用账号不会回退到范围外', () => {
    const selected = filters(['b', 'c'])
    assert.deepEqual(getScopedAccounts(accounts, selected), accounts.slice(1))
    assert.equal(resolveDefaultAccountScope(accounts, selected, { accountId: 'a' }).accountId, 'b')
    assert.equal(resolveDefaultAccountScope(accounts, selected, { accountId: 'c' }).accountId, 'c')
    assert.deepEqual(resolveDefaultAccountScope(accounts, filters(['disabled'])), { accountId: '', region: '' })
  })

  it('空选与全选均允许复用可用账号，顶栏区域匹配优先', () => {
    for (const ids of [[], ['a', 'b', 'c']]) {
      assert.deepEqual(getScopedAccounts(accounts, filters(ids)), accounts)
      assert.equal(resolveDefaultAccountScope(accounts, filters(ids), { accountId: 'c' }).accountId, 'c')
      assert.equal(resolveDefaultAccountScope(accounts, filters(ids, ['seoul'])).accountId, 'b')
    }
  })

  it('实例任务不会混用其他账号或区域的第一台实例', () => {
    const instances = [
      { accountId: 'a', region: 'osaka', state: 'RUNNING' },
      { accountId: 'b', region: 'tokyo', state: 'RUNNING' }
    ]
    assert.equal(defaultInstanceTarget(accounts, instances, filters(['b', 'c'])).instance, instances[1])
    assert.deepEqual(defaultInstanceTarget(accounts, instances, filters(['b'], ['seoul'])), {
      accountId: 'b', region: 'seoul', instance: undefined
    })
  })
})

describe('确认快照与抽屉保护', () => {
  it('确认前深复制嵌套 Vue 代理，后续编辑不改变延迟请求', () => {
    const draft = reactive({ accountId: 'a', ingress: [{ options: { min: 22 } }], ads: ['AD-1'] })
    const frozen = snapshot({ ...draft })
    draft.accountId = 'b'
    draft.ingress[0]!.options.min = 443
    draft.ads.push('AD-2')
    assert.deepEqual(frozen, { accountId: 'a', ingress: [{ options: { min: 22 } }], ads: ['AD-1'] })
    assert.equal(Object.isFrozen(frozen.ingress[0]!.options), true)
    assert.equal(Object.isFrozen(frozen.ads), true)
    assert.equal(targetLabel('AAA', 'osaka', 'demo'), '[AAA] osaka · demo')
  })

  it('旧任务仅可关闭原抽屉，不能关闭切换或重开的抽屉', () => {
    openDrawer({ kind: 'instance', id: 'a' })
    const original = state.drawer
    openDrawer({ kind: 'account', id: 'b' })
    assert.equal(closeDrawerIf(original), false)
    assert.deepEqual(state.drawer, { kind: 'account', id: 'b' })
    openDrawer({ kind: 'instance', id: 'a' })
    assert.equal(closeDrawerIf(original), false)
    assert.equal(closeDrawerIf(state.drawer), true)
    assert.equal(state.drawer, null)
  })
})
