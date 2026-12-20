import { cidrError } from './securityRules'

const TOKEN_SPLIT_RE = /[\s,;，；\r\n]+/

/** 解析多值文本为去重后的 token 数组，保留首次出现顺序。 */
export function parseTagTokens(raw: string): string[] {
  if (!raw || !raw.trim()) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(TOKEN_SPLIT_RE)) {
    const cleaned = part.trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

/** 合并并去重已有 token 与新增输入，返回序列化字符串与新增列表。 */
export function mergeTagTokens(
  existing: string[],
  incomingRaw: string,
  validator?: (token: string) => string | boolean
): { tokens: string[]; serialized: string; invalid: { token: string; reason: string }[] } {
  const incoming = parseTagTokens(incomingRaw)
  const invalid: { token: string; reason: string }[] = []
  const merged = [...existing]
  const seen = new Set(existing)

  for (const token of incoming) {
    if (validator) {
      const result = validator(token)
      if (result === false) {
        invalid.push({ token, reason: token })
        continue
      }
      if (typeof result === 'string' && result.length > 0) {
        invalid.push({ token, reason: result })
        continue
      }
    }
    if (!seen.has(token)) {
      seen.add(token)
      merged.push(token)
    }
  }

  return {
    tokens: merged,
    serialized: merged.join(','),
    invalid
  }
}

/** 高密度表格多值列摘要：`首项 +N`；单值直接显示首项；空值显示 `—`。 */
export function formatTagSummary(values: string[] | string): { primary: string; extra: number; text: string } {
  const list = Array.isArray(values) ? values.filter(Boolean) : parseTagTokens(values)
  if (list.length === 0) return { primary: '—', extra: 0, text: '—' }
  const primary = list[0]!
  const extra = list.length - 1
  return {
    primary,
    extra,
    text: extra > 0 ? `${primary} +${extra}` : primary
  }
}

export function validateCidrToken(token: string): string {
  return cidrError(token)
}

export function validateFqdnToken(token: string): boolean {
  if (!token || token.length > 253) return false
  return /^(?:\*\.)?(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$/.test(token)
}

export function validateChatIdToken(token: string): boolean {
  return /^-?\d{5,20}$/.test(token)
}
