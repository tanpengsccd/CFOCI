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

export interface FreshParsedAccountResult extends AppliedProfileDraft {
  paste: ''
  key: ''
  keyFileHint: string
  missingFields: string[]
  hasPassPhrase: boolean
  complete: boolean
  manualCode: false
}

/**
 * 一次性 OCI config 解析后的原子级联填充：
 * 与多 profile 切换不同，粘贴新配置时必须彻底清空旧账号的别名、短代号、私钥、缺失字段与旧报错，
 * 仅回填新配置中实际存在的非空字段（缺失项保持空白，绝不残留上一个账号的旧值），并清空原始粘贴框。
 */
export function applyFreshParsedConfig(
  p: ConfigProfileDTO,
  opts: {
    locale: 'zh-CN' | 'en'
    existingCodes: string[]
  }
): FreshParsedAccountResult {
  const tenancy = (p.tenancyOcid ?? '').trim()
  const user = (p.userOcid ?? '').trim()
  const fingerprint = (p.fingerprint ?? '').trim()
  const region = (p.region ?? '').trim()
  const profileName = (p.name ?? '').trim()
  const keyFileHint = (p.keyFile ?? '').trim()

  const foundFields: string[] = []
  const missingFields: string[] = []
  const entries: Array<[string, string]> = [
    ['user', user],
    ['fingerprint', fingerprint],
    ['tenancy', tenancy],
    ['region', region]
  ]
  for (const [k, v] of entries) {
    if (v) foundFields.push(k)
    else missingFields.push(k)
  }

  // 若配置里既没有 profile 名（或仅默认 DEFAULT）也没有 region，生成干净的新建议别名，绝不继承旧别名
  const suggestedAlias = (region || (profileName && profileName.toUpperCase() !== 'DEFAULT'))
    ? suggestAlias(profileName || 'DEFAULT', region, opts.locale)
    : ''
  const code = (region || (profileName && profileName.toUpperCase() !== 'DEFAULT'))
    ? suggestAccountCode(profileName || 'DEFAULT', region, opts.existingCodes)
    : ''

  return {
    paste: '',
    key: '',
    tenancy,
    user,
    fingerprint,
    region,
    profileName,
    alias: suggestedAlias,
    suggestedAlias,
    code,
    foundFields,
    missingFields,
    keyFileHint,
    hasPassPhrase: !!p.hasPassPhrase,
    complete: missingFields.length === 0,
    manualCode: false
  }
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
