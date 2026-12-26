import { formatDisplayVersion } from '@/lib/format'

export type ReleaseChannel = 'stable' | 'beta'

export interface ClientBuildInfo {
  version: string
  channel: ReleaseChannel
  commit: string
}

export const RELEASES_URL = 'https://github.com/tanpengsccd/CFOCI/releases'

function readGlobalDefine(getter: () => string | undefined): string {
  try {
    const value = getter()
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

export function normalizeReleaseChannel(raw?: string | null): ReleaseChannel | '' {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return ''
  if (value === 'beta' || value === 'prerelease' || value === 'pre-release' || value === 'canary') {
    return 'beta'
  }
  if (value === 'stable' || value === 'main' || value === 'release' || value === 'prod' || value === 'production') {
    return 'stable'
  }
  return ''
}

export function normalizeCommitSha(raw?: string | null): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  const lower = value.toLowerCase()
  if (lower === 'unknown' || lower === 'none' || lower === 'dev') return ''
  const cleaned = value.replace(/^sha-/i, '')
  if (!/^[0-9a-f]{6,40}$/i.test(cleaned)) return ''
  return cleaned.slice(0, 7).toLowerCase()
}

/**
 * 格式化带 v 前缀的展示版本号（如 3.0.0 → v3.0.0，v3.0.0 → v3.0.0；dev/unknown 返回空串）。
 */
export function formatReleaseVersion(raw?: string | null): string {
  const clean = formatDisplayVersion(raw)
  if (!clean) return ''
  return /^\d/.test(clean) ? `v${clean}` : clean
}

export function getEmbeddedBuildInfo(): ClientBuildInfo {
  const version = readGlobalDefine(() => __CFOCI_BUILD_VERSION__) || '3.0.0'
  const rawChannel = normalizeReleaseChannel(readGlobalDefine(() => __CFOCI_BUILD_CHANNEL__))
  const channel: ReleaseChannel = rawChannel || (version.includes('-') ? 'beta' : 'stable')
  const commit = normalizeCommitSha(readGlobalDefine(() => __CFOCI_BUILD_COMMIT__))
  return { version, channel, commit }
}

/**
 * 合并服务端 `/api/status` 返回值与前端构建期注入元数据：
 * - 服务端显式返回 `beta` 时优先采用；
 * - Cloudflare Workers Builds 在 `beta` 分支构建前端时会写入 `WORKERS_CI_BRANCH=beta`，
 *   即使 Worker 运行时未手配 `CFOCI_CHANNEL`，同版本下也能精准展示 Beta 通道与短提交哈希。
 */
export function resolveClientBuildInfo(
  server?: { version?: string | null; channel?: string | null; commit?: string | null } | null,
  embedded: ClientBuildInfo = getEmbeddedBuildInfo()
): ClientBuildInfo {
  const serverVersion = formatDisplayVersion(server?.version)
  const version = serverVersion || embedded.version
  const serverChannel = normalizeReleaseChannel(server?.channel)
  let channel: ReleaseChannel
  if (serverChannel === 'beta') {
    channel = 'beta'
  } else if (embedded.channel === 'beta' && (!serverChannel || !serverVersion || serverVersion === embedded.version)) {
    channel = 'beta'
  } else if (serverChannel === 'stable') {
    channel = version.includes('-') ? 'beta' : 'stable'
  } else {
    channel = version.includes('-') ? 'beta' : embedded.channel
  }
  const commit = normalizeCommitSha(server?.commit) || normalizeCommitSha(embedded.commit)
  return { version, channel, commit }
}
