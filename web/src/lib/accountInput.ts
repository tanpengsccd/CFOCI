export { suggestAlias, suggestAccountCode } from '../../../worker/src/accountIdentity'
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
