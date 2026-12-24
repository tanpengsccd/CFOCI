/** 只接收请求数据。逐层复制 Vue 代理中的对象和数组，避免冻结表单本身。 */
export function snapshot<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const copy = Array.isArray(value)
    ? value.map(snapshot)
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)]))
  return Object.freeze(copy) as T
}

export function targetLabel(code: string, region: string, name: string) {
  return `[${code}] ${region} · ${name}`
}
