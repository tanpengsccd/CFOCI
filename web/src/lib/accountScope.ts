type ScopedAccount = { id: string; regions: readonly string[] }
type Filters = { accountFilter: ReadonlySet<string>; regionFilter: ReadonlySet<string> }

export function getScopedAccounts<T extends ScopedAccount>(accounts: readonly T[], filter: Filters) {
  return accounts.filter(a => !filter.accountFilter.size || filter.accountFilter.has(a.id))
}

export function getDefaultScopedRegion(regions: readonly string[], filter: Filters, preferred?: string) {
  const matches = regions.filter(r => filter.regionFilter.has(r))
  const available = matches.length ? matches : regions
  return preferred && available.includes(preferred) ? preferred : available[0] ?? ''
}

export function resolveDefaultAccountScope(
  accounts: readonly ScopedAccount[], filter: Filters, preferred?: { accountId?: string; region?: string }
) {
  const scoped = getScopedAccounts(accounts, filter)
  const matching = scoped.filter(a => a.regions.some(r => filter.regionFilter.has(r)))
  const candidates = matching.length ? matching : scoped
  const account = candidates.find(a => a.id === preferred?.accountId) ?? candidates[0]
  return {
    accountId: account?.id ?? '',
    region: getDefaultScopedRegion(account?.regions ?? [], filter,
      preferred?.accountId === account?.id ? preferred?.region : undefined)
  }
}

// 后台轮询会替换账号对象。只有可用范围或筛选变化时才重置手动选择。
export function scopeKey(accounts: readonly ScopedAccount[], filter: Filters) {
  return JSON.stringify([accounts.map(a => [a.id, a.regions]), [...filter.accountFilter], [...filter.regionFilter]])
}

export function defaultInstanceTarget<T extends { state: string; accountId: string; region: string }>(
  accounts: readonly ScopedAccount[], instances: readonly T[], filter: Filters
) {
  const scoped = getScopedAccounts(accounts, filter)
  const instance = instances.find(i => i.state !== 'TERMINATED' &&
    scoped.some(a => a.id === i.accountId) && (!filter.regionFilter.size || filter.regionFilter.has(i.region)))
  const scope = resolveDefaultAccountScope(scoped, filter)
  return { accountId: instance?.accountId ?? scope.accountId, region: instance?.region ?? scope.region, instance }
}
