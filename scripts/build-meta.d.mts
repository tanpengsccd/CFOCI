export type BuildReleaseChannel = 'stable' | 'beta'

export interface ResolvedBuildMeta {
  version: string
  channel: BuildReleaseChannel
  commit: string
}

export declare const DEFAULT_BUILD_META_CACHE: string
export declare function normalizeReleaseChannel(raw?: string | null): BuildReleaseChannel | ''
export declare function normalizeCommitSha(raw?: string | null): string
export declare function hasExplicitBuildEnv(env?: Record<string, string | undefined>): boolean
export declare function resolveBuildMeta(
  env?: Record<string, string | undefined>,
  opts?: { pkgVersion?: string; fallbackCachePath?: string | null }
): ResolvedBuildMeta
export declare function syncBuildMetaCache(
  meta: ResolvedBuildMeta,
  env?: Record<string, string | undefined>,
  cachePath?: string
): void
