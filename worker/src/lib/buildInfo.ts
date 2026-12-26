import { version as pkgVersion } from '../../../package.json';
import type { Env } from '../types/env';

export type ReleaseChannel = 'stable' | 'beta';

export interface BuildInfo {
  version: string;
  channel: ReleaseChannel;
  commit: string;
}

declare const __CFOCI_BUILD_VERSION__: string | undefined;
declare const __CFOCI_BUILD_CHANNEL__: string | undefined;
declare const __CFOCI_BUILD_COMMIT__: string | undefined;

export const PACKAGE_VERSION: string =
  typeof pkgVersion === 'string' && pkgVersion.trim()
    ? pkgVersion.trim()
    : '3.0.0';

function readBuildDefine(getter: () => string | undefined): string {
  try {
    const value = getter();
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

export function normalizeReleaseChannel(raw?: string | null): ReleaseChannel | '' {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return '';
  if (value === 'beta' || value === 'prerelease' || value === 'pre-release' || value === 'canary') {
    return 'beta';
  }
  if (value === 'stable' || value === 'main' || value === 'release' || value === 'prod' || value === 'production') {
    return 'stable';
  }
  return '';
}

export function normalizeCommitSha(raw?: string | null): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  const lower = value.toLowerCase();
  if (lower === 'unknown' || lower === 'none' || lower === 'dev') return '';
  const cleaned = value.replace(/^sha-/i, '');
  if (!/^[0-9a-f]{6,40}$/i.test(cleaned)) return '';
  return cleaned.slice(0, 7).toLowerCase();
}

export interface BuildDefinesInput {
  version?: string;
  channel?: string;
  commit?: string;
}

export function resolveBuildInfo(
  env?: Partial<Env> | null,
  definesOverride?: BuildDefinesInput,
): BuildInfo {
  const buildVersion =
    definesOverride?.version !== undefined
      ? definesOverride.version.trim()
      : readBuildDefine(() => __CFOCI_BUILD_VERSION__);
  const buildChannel =
    definesOverride?.channel !== undefined
      ? definesOverride.channel.trim()
      : readBuildDefine(() => __CFOCI_BUILD_CHANNEL__);
  const buildCommit =
    definesOverride?.commit !== undefined
      ? definesOverride.commit.trim()
      : readBuildDefine(() => __CFOCI_BUILD_COMMIT__);

  const version = env?.APP_VERSION?.trim() || buildVersion || PACKAGE_VERSION;

  const branchRaw = env?.WORKERS_CI_BRANCH?.trim() ?? '';
  const branchChannel: ReleaseChannel | '' = branchRaw
    ? (branchRaw === 'beta' ? 'beta' : 'stable')
    : '';

  const explicitChannel =
    normalizeReleaseChannel(env?.CFOCI_CHANNEL) ||
    branchChannel ||
    normalizeReleaseChannel(buildChannel);

  const channel: ReleaseChannel =
    explicitChannel || (version.includes('-') ? 'beta' : 'stable');

  const commit =
    normalizeCommitSha(env?.CFOCI_COMMIT_SHA) ||
    normalizeCommitSha(env?.WORKERS_CI_COMMIT_SHA) ||
    normalizeCommitSha(buildCommit);

  return { version, channel, commit };
}
