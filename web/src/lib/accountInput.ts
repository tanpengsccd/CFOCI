import type { ConfigProfileDTO } from '@/api/types'
import { suggestAlias, suggestAccountCode } from '../../../worker/src/accountIdentity'
export { suggestAlias, suggestAccountCode }

export interface AppliedProfileDraft {
  tenancy: string
  user: string
  fingerprint: string
  region: string
  profileName: string
  alias: string
  suggestedAlias: string
  code: string
  foundFields: string[]
}

/**
 * 将后端 /api/accounts/parse-config 返回的指定 profile 回填为表单字段，
 * 保留用户手填别名/短代号，仅在别名未改动（为空或等于上次建议别名）时随 profile 切换更新。
 */
export function buildDraftFromConfigProfile(
  p: ConfigProfileDTO,
  opts: {
    locale: 'zh-CN' | 'en'
    existingCodes: string[]
    currentAlias?: string
    lastSuggestedAlias?: string
    manualCode?: boolean
    currentCode?: string
  }
): AppliedProfileDraft {
  const nextSuggestedAlias = suggestAlias(p.name, p.region, opts.locale)
  const curAlias = (opts.currentAlias ?? '').trim()
  const prevSuggested = (opts.lastSuggestedAlias ?? '').trim()
  const alias = (!curAlias || (prevSuggested && curAlias === prevSuggested))
    ? nextSuggestedAlias
    : curAlias
  const code = opts.manualCode && opts.currentCode
    ? opts.currentCode
    : suggestAccountCode(p.name, p.region, opts.existingCodes)
  const foundFields = ['user', 'fingerprint', 'tenancy', 'region']
    .filter(k => !(p.missing ?? []).includes(k))
  return {
    tenancy: p.tenancyOcid,
    user: p.userOcid,
    fingerprint: p.fingerprint,
    region: p.region,
    profileName: p.name,
    alias,
    suggestedAlias: nextSuggestedAlias,
    code,
    foundFields
  }
}
export function pemIssue(text: string) {
  if (/ENCRYPTED/.test(text)) return 'pemEncrypted'
  if (/PUBLIC KEY/.test(text)) return 'pemIsPublic'
  const match = /^-----BEGIN ((?:RSA )?PRIVATE KEY)-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END \1-----(?:\s+OCI_API_KEY)?$/.exec(text.trim())
  if (!match) return 'pemNoBlock'
  try {
    if (atob(match[2]!.replace(/\s/g, '')).charCodeAt(0) !== 0x30) return 'pemNoBlock'
  } catch { return 'pemNoBlock' }
  return ''
}

export function isOciConfig(text: string) {
  return !/PRIVATE KEY/.test(text) && /^\s*(?:user|tenancy|fingerprint|region)\s*[:=]/im.test(text)
}

/** 拼接错误码与详情时去重前缀，避免出现 `NotAuthenticated · NotAuthenticated · ...` */
export function formatCheckError(errorCode?: string | null, errorText?: string | null): string {
  const code = (errorCode ?? '').trim()
  const text = (errorText ?? '').trim()
  if (!code) return text
  if (!text) return code
  if (text.toLowerCase().startsWith(code.toLowerCase())) return text
  return `${code} · ${text}`
}
