import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BUILD_META_CACHE = path.join(ROOT_DIR, '.wrangler', 'build-meta.json');

/**
 * 归一化发布通道：beta / prerelease / canary 归 beta，stable / main / release / prod 归 stable。
 * @param {string | null | undefined} raw
 * @returns {'stable' | 'beta' | ''}
 */
export function normalizeReleaseChannel(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return '';
  if (value === 'beta' || value === 'prerelease' || value === 'pre-release' || value === 'canary') {
    return 'beta';
  }
  if (value === 'stable' || value === 'main' || value === 'release' || value === 'prod' || value === 'production') {
    return 'stable';
  }
  return '';
}

/**
 * 归一化 6–40 位十六进制提交哈希为 7 位小写短 SHA，过滤 unknown/none/dev。
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function normalizeCommitSha(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const lower = value.toLowerCase();
  if (lower === 'unknown' || lower === 'none' || lower === 'dev') return '';
  const cleaned = value.replace(/^sha-/i, '');
  if (!/^[0-9a-f]{6,40}$/i.test(cleaned)) return '';
  return cleaned.slice(0, 7).toLowerCase();
}

function readPackageVersion(pkgPath = path.join(ROOT_DIR, 'package.json')) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // fallback below
  }
  return '3.0.0';
}

function readCachedBuildMeta(cachePath) {
  if (!cachePath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      version: typeof raw.version === 'string' ? raw.version.trim() : '',
      channel: normalizeReleaseChannel(raw.channel),
      commit: normalizeCommitSha(raw.commit),
    };
  } catch {
    return null;
  }
}

/**
 * 判断环境对象是否显式携带任意构建期通道/版本/提交元数据（如 Cloudflare Workers Builds、Docker、GitHub Actions）。
 * @param {Record<string, string | undefined>} env
 */
export function hasExplicitBuildEnv(env = process.env) {
  return Boolean(
    (env.APP_VERSION || '').trim() ||
    (env.VITE_APP_VERSION || '').trim() ||
    (env.CFOCI_CHANNEL || '').trim() ||
    (env.VITE_APP_CHANNEL || '').trim() ||
    (env.WORKERS_CI_BRANCH || '').trim() ||
    (env.CHANNEL || '').trim() ||
    (env.CFOCI_COMMIT_SHA || '').trim() ||
    (env.WORKERS_CI_COMMIT_SHA || '').trim() ||
    (env.COMMIT_SHA || '').trim() ||
    (env.GITHUB_SHA || '').trim()
  );
}

/**
 * 前端（Vite）与后端（Cloudflare Worker / Docker esbuild）共用的单一构建元数据真源解析器。
 *
 * 优先级：
 * 1. 当前构建进程环境变量（CFOCI_CHANNEL / VITE_APP_CHANNEL > WORKERS_CI_BRANCH > CHANNEL）；
 * 2. 若未传当前构建变量且显式启用了 fallbackCachePath（例如 build 阶段落盘到 .wrangler/build-meta.json），回退读取；
 * 3. 若版本号含预发布连字符（如 3.1.0-beta.1）归 beta，否则归 stable。
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ pkgVersion?: string; fallbackCachePath?: string | null }} [opts]
 * @returns {{ version: string; channel: 'stable' | 'beta'; commit: string }}
 */
export function resolveBuildMeta(env = process.env, opts = {}) {
  const pkgVersion = (opts.pkgVersion || '').trim() || readPackageVersion();
  const cached = opts.fallbackCachePath ? readCachedBuildMeta(opts.fallbackCachePath) : null;

  const envVersion = (env.APP_VERSION || env.VITE_APP_VERSION || '').trim();
  const version = envVersion || cached?.version || pkgVersion;

  const rawBranch = (env.WORKERS_CI_BRANCH || '').trim();
  const branchChannel = rawBranch ? (rawBranch === 'beta' ? 'beta' : 'stable') : '';

  const explicitEnvChannel =
    normalizeReleaseChannel(env.CFOCI_CHANNEL) ||
    normalizeReleaseChannel(env.VITE_APP_CHANNEL) ||
    branchChannel ||
    normalizeReleaseChannel(env.CHANNEL);

  const channel =
    explicitEnvChannel ||
    cached?.channel ||
    (version.includes('-') ? 'beta' : 'stable');

  const commit =
    normalizeCommitSha(env.CFOCI_COMMIT_SHA) ||
    normalizeCommitSha(env.WORKERS_CI_COMMIT_SHA) ||
    normalizeCommitSha(env.COMMIT_SHA) ||
    normalizeCommitSha(env.GITHUB_SHA) ||
    cached?.commit ||
    '';

  return { version, channel, commit };
}

/**
 * 将构建期解析出的元数据同步到 .gitignore 忽略的 .wrangler/build-meta.json：
 * - 当存在 CI/构建环境变量时写入缓存，确保 Workers Builds 即使拆离 build/deploy 环境也能共享同一真源；
 * - 当本地无 CI 环境变量时主动删除旧缓存，防止历史 beta 缓存污染本地 dry-run。
 *
 * @param {{ version: string; channel: 'stable' | 'beta'; commit: string }} meta
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [cachePath]
 */
export function syncBuildMetaCache(meta, env = process.env, cachePath = DEFAULT_BUILD_META_CACHE) {
  try {
    if (hasExplicitBuildEnv(env)) {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    } else if (fs.existsSync(cachePath)) {
      fs.rmSync(cachePath, { force: true });
    }
  } catch {
    // 忽略只读文件系统场景，不阻断构建
  }
}
