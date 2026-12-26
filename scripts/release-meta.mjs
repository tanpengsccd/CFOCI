#!/usr/bin/env node
/**
 * CFOCI 双通道发布与容器镜像元数据引擎（零外部依赖 ESM）
 *
 * 职责：
 *   1. Docker 镜像标签安全分流（彻底杜绝 beta / 预发布标签污染 :latest 与 :major.minor）
 *   2. Beta 滚动预发布（beta-latest）与 Stable 正式版（vX.Y.Z）Release Notes 自动生成
 *   3. Promote Release 前置预检（Semver 校验、祖先关系、.github/workflows/ 权限变更检测）
 *   4. 根 package.json / web/package.json 与 lockfile 同步升版
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPO_SLUG = 'tanpengsccd/CFOCI';
export const REPO_URL = `https://github.com/${REPO_SLUG}`;
export const IMAGE_REGISTRY_PREFIX = 'ghcr.io/tanpengsccd/cfoci';
export const ROLLING_BETA_TAG = 'beta-latest';

const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FULL_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const STABLE_TAG_REF_RE = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PRERELEASE_TAG_REF_RE = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/;

export function parseSemver(raw) {
  const text = String(raw ?? '').trim();
  const match = FULL_SEMVER_RE.exec(text);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ?? '';
  const version = prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
  return {
    raw: text,
    version,
    major,
    minor,
    patch,
    prerelease,
    isPrerelease: prerelease.length > 0,
    isStable: prerelease.length === 0,
  };
}

export function isValidStableVersion(raw) {
  return STABLE_VERSION_RE.test(String(raw ?? '').trim());
}

export function assertValidStableVersion(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!isValidStableVersion(trimmed)) {
    throw new Error(`非法正式版本号 "${trimmed}"：必须严格匹配 X.Y.Z（不含 v 前缀或预发布后缀）`);
  }
  return trimmed;
}

export function normalizeGitRef(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (value.startsWith('refs/')) return value;
  if (value === 'main' || value === 'beta') return `refs/heads/${value}`;
  if (/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(value)) {
    return `refs/tags/${value}`;
  }
  if (value === ROLLING_BETA_TAG) return `refs/tags/${ROLLING_BETA_TAG}`;
  return `refs/heads/${value}`;
}

export function normalizeCommitSha(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^sha-/i, '').toLowerCase();
  if (!/^[0-9a-f]{6,40}$/.test(cleaned)) {
    throw new Error(`无效 Git 提交哈希 "${raw}"`);
  }
  return {
    full: cleaned,
    short7: cleaned.slice(0, 7),
    short6: cleaned.slice(0, 6),
  };
}

/**
 * 解析 Docker 镜像发布通道与严格标签集合。
 * 硬不变量：
 *   - beta 分支仅发 :beta + :sha-xxxxxx（绝不发 :latest / :X.Y / :X.Y.Z）
 *   - 预发布 tag (vX.Y.Z-...) 仅发 :beta + :X.Y.Z-... + :sha-xxxxxx（绝不发 :latest / :X.Y）
 *   - main 分支与正式 vX.Y.Z tag 发 :latest + :X.Y.Z + :X.Y + :sha-xxxxxx
 */
export function resolveDockerMeta({
  ref,
  sha,
  pkgVersion,
  channelOverride = 'auto',
  versionOverride = '',
  imageRepo = REPO_SLUG,
}) {
  const normRef = normalizeGitRef(ref);
  const shaInfo = normalizeCommitSha(sha);
  const override = String(channelOverride ?? 'auto').trim().toLowerCase() || 'auto';
  if (!['auto', 'beta', 'stable'].includes(override)) {
    throw new Error(`无效 channel 参数 "${channelOverride}"，仅支持 auto / beta / stable`);
  }

  const isStableTag = STABLE_TAG_REF_RE.test(normRef);
  const isPrereleaseTag = PRERELEASE_TAG_REF_RE.test(normRef);
  const isRollingBetaTag = normRef === `refs/tags/${ROLLING_BETA_TAG}`;
  const isMainRef = normRef === 'refs/heads/main';
  const isBetaRef = normRef === 'refs/heads/beta';

  const tagVersion = (isStableTag || isPrereleaseTag) ? normRef.slice('refs/tags/v'.length) : '';
  const rawVersion = String(versionOverride || tagVersion || pkgVersion || '').trim();
  const parsed = parseSemver(rawVersion);
  if (!parsed) {
    throw new Error(`无法解析有效 Semver 版本号："${rawVersion}"`);
  }

  if (override === 'stable' && (isBetaRef || isRollingBetaTag || isPrereleaseTag || parsed.isPrerelease)) {
    throw new Error(
      isBetaRef || isRollingBetaTag
        ? `拒绝将 Beta 分支/滚动标签 "${normRef}" 发布到 stable 通道，请通过 Promote Release 晋升至 main`
        : `拒绝将预发布版本 "${parsed.version}" 发布到 stable 通道`,
    );
  }

  const isBeta =
    override === 'beta' ||
    (override !== 'stable' && (isBetaRef || isRollingBetaTag || isPrereleaseTag || parsed.isPrerelease));

  const isMain =
    !isBeta &&
    !isStableTag &&
    (override === 'stable' || isMainRef);

  const publishStable = !isBeta && (isStableTag || isMain) && parsed.isStable;
  const effectiveIsStableTag = publishStable && isStableTag;
  const effectiveIsPrereleaseTag = isBeta && isPrereleaseTag;
  const effectiveIsMain = publishStable && isMain;
  const channel = publishStable ? 'stable' : 'beta';
  const majorMinor = publishStable ? `${parsed.major}.${parsed.minor}` : '';

  const tagNames = [];
  if (isBeta) {
    tagNames.push('beta');
    if (effectiveIsPrereleaseTag) {
      tagNames.push(parsed.version);
    }
    tagNames.push(`sha-${shaInfo.short6}`);
  } else if (publishStable) {
    tagNames.push('latest');
    tagNames.push(parsed.version);
    tagNames.push(majorMinor);
    tagNames.push(`sha-${shaInfo.short6}`);
  } else {
    // 非 main / beta / v* 分支且未显式指定通道时，仅推提交短哈希，绝不覆盖 :beta 或 :latest
    tagNames.push(`sha-${shaInfo.short6}`);
  }

  // 防御性不变量校验
  if (channel === 'beta' || isBeta || !publishStable || isPrereleaseTag || parsed.isPrerelease) {
    if (
      tagNames.includes('latest') ||
      tagNames.includes(`${parsed.major}.${parsed.minor}`) ||
      (isBeta && !effectiveIsPrereleaseTag && tagNames.includes(parsed.version))
    ) {
      throw new Error(`安全门禁拦截：非正式通道禁止产出 :latest、:${parsed.major}.${parsed.minor} 或正式版本标签`);
    }
  }

  const imageBase = `ghcr.io/${String(imageRepo || REPO_SLUG).trim().toLowerCase()}`;
  const tags = [...new Set(tagNames)].map((tag) => `${imageBase}:${tag}`);

  return {
    ref: normRef,
    publish_stable: publishStable,
    is_stable_tag: effectiveIsStableTag,
    is_prerelease_tag: effectiveIsPrereleaseTag,
    is_main: effectiveIsMain,
    is_beta: isBeta,
    channel,
    version: parsed.version,
    major_minor: majorMinor,
    short_sha: shaInfo.short7,
    docker_sha: shaInfo.short6,
    commit_sha: shaInfo.full,
    tag_names: [...new Set(tagNames)],
    tags,
  };
}

/**
 * 判定 GitHub Release 发布计划（滚动 Beta Pre-release 或正式 Latest Release）。
 */
export function resolveReleasePlan({
  ref,
  sha,
  pkgVersion,
  channelOverride = 'auto',
  versionOverride = '',
}) {
  const normRef = normalizeGitRef(ref);
  const shaInfo = normalizeCommitSha(sha);
  const override = String(channelOverride ?? 'auto').trim().toLowerCase() || 'auto';
  if (!['auto', 'beta', 'stable'].includes(override)) {
    throw new Error(`无效发布通道 "${channelOverride}"`);
  }

  const isStableTag = STABLE_TAG_REF_RE.test(normRef);
  const isPrereleaseTag = PRERELEASE_TAG_REF_RE.test(normRef);
  const isBetaRef = normRef === 'refs/heads/beta';

  const channel =
    override === 'beta'
      ? 'beta'
      : override === 'stable'
        ? 'stable'
        : (isStableTag ? 'stable' : 'beta');

  if (channel === 'beta') {
    if (isPrereleaseTag) {
      const tag = normRef.slice('refs/tags/'.length);
      const version = tag.slice(1);
      return {
        channel: 'beta',
        tag,
        version,
        title: `CFOCI ${tag} (Pre-release)`,
        prerelease: true,
        latest: false,
        move_rolling_tag: false,
        short_sha: shaInfo.short7,
        docker_sha: shaInfo.short6,
        commit_sha: shaInfo.full,
      };
    }

    const baseVer = parseSemver(versionOverride || pkgVersion);
    if (!baseVer) {
      throw new Error(`无法解析 Beta 基线版本号："${versionOverride || pkgVersion}"`);
    }
    const baseClean = `${baseVer.major}.${baseVer.minor}.${baseVer.patch}`;
    return {
      channel: 'beta',
      tag: ROLLING_BETA_TAG,
      version: baseClean,
      title: `CFOCI Beta (v${baseClean}-beta · ${shaInfo.short7})`,
      prerelease: true,
      latest: false,
      move_rolling_tag: isBetaRef || !isPrereleaseTag,
      short_sha: shaInfo.short7,
      docker_sha: shaInfo.short6,
      commit_sha: shaInfo.full,
    };
  }

  // channel === 'stable'
  const candidateTag = normRef.startsWith('refs/tags/')
    ? normRef.slice('refs/tags/'.length)
    : (versionOverride ? `v${String(versionOverride).trim().replace(/^v/, '')}` : '');

  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(candidateTag)) {
    throw new Error(`正式 Release 标签 "${candidateTag}" 不合法：必须严格匹配 vX.Y.Z`);
  }

  const tagVersion = candidateTag.slice(1);
  const pkgClean = String(pkgVersion ?? '').trim();
  if (pkgClean !== tagVersion) {
    throw new Error(`版本号不一致：Tag 为 ${candidateTag}，但 package.json 为 ${pkgClean}`);
  }

  const parsed = parseSemver(tagVersion);
  return {
    channel: 'stable',
    tag: candidateTag,
    version: tagVersion,
    major_minor: `${parsed.major}.${parsed.minor}`,
    title: `CFOCI ${candidateTag}`,
    prerelease: false,
    latest: true,
    move_rolling_tag: false,
    short_sha: shaInfo.short7,
    docker_sha: shaInfo.short6,
    commit_sha: shaInfo.full,
  };
}

export function classifyCommitSubject(subject) {
  const text = String(subject ?? '').trim();
  if (!text) return 'docs';
  const match = /^([a-zA-Z]+)(?:\([^)]*\))?!?:\s*/.exec(text);
  const kind = match ? match[1].toLowerCase() : '';
  if (kind === 'feat') return 'feat';
  if (kind === 'fix') return 'fix';
  if (['perf', 'security', 'sec', 'refactor', 'ops', 'ci', 'build'].includes(kind)) return 'hardening';
  if (/(?:安全|限速|缓存|迁移|性能|加固|护栏|docker|workflow|ci)/i.test(text) && !/^docs\b/i.test(text)) {
    return 'hardening';
  }
  return 'docs';
}

export function groupCommits(commits, maxItems = 50) {
  const groups = {
    feat: [],
    fix: [],
    hardening: [],
    docs: [],
  };
  const seen = new Set();
  let count = 0;

  for (const item of commits ?? []) {
    if (count >= maxItems) break;
    const sha = String(item?.sha ?? '').trim().slice(0, 7);
    const subject = String(item?.subject ?? '').trim();
    if (!subject) continue;
    if (/^Merge (?:branch|pull request|remote-tracking branch)\b/i.test(subject)) continue;
    const key = `${sha}:${subject}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const bucket = classifyCommitSubject(subject);
    groups[bucket].push({ sha, subject });
    count += 1;
  }

  return { groups, total: count };
}

function formatCommitLines(entries) {
  return entries.map((c) => (c.sha ? `- ${c.subject} (\`${c.sha}\`)` : `- ${c.subject}`)).join('\n');
}

function renderGroupedSections(groups) {
  const defs = [
    ['feat', '### ✨ 新功能'],
    ['fix', '### 🐛 问题修复'],
    ['hardening', '### ⚡ 性能、安全与运维加固'],
    ['docs', '### 📚 文档与工程'],
  ];
  const parts = [];
  for (const [key, heading] of defs) {
    if (groups[key].length > 0) {
      parts.push(`${heading}\n\n${formatCommitLines(groups[key])}`);
    }
  }
  return parts.join('\n\n');
}

/**
 * 生成滚动 Beta Pre-release 中文发布说明（beta-latest / vX.Y.Z-beta.N）。
 */
export function renderBetaReleaseNotes({
  version,
  shortSha,
  dockerSha,
  builtAtIso,
  prevStableTag = '',
  commits = [],
  notesExtra = '',
  tag = ROLLING_BETA_TAG,
}) {
  const sha7 = String(shortSha ?? '').slice(0, 7);
  const sha6 = String(dockerSha ?? sha7).slice(0, 6);
  const base = parseSemver(version);
  const displayBase = base
    ? (base.isPrerelease ? `v${base.version}` : `v${base.version}-beta`)
    : `v${version}`;
  const { groups, total } = groupCommits(commits, 30);
  const grouped = renderGroupedSections(groups);
  const dockerPullTag = tag !== ROLLING_BETA_TAG && tag.startsWith('v')
    ? tag.slice(1)
    : 'beta';

  const lines = [
    `> 🧪 **Beta 测试通道（滚动更新）** · 面向尝鲜与自用验证；生产同好推荐使用 [Latest 正式版](${REPO_URL}/releases/latest)。`,
    '',
    '### 构建快照',
    '',
    `- **基线版本**：\`${displayBase}\``,
    `- **提交哈希**：\`${sha7}\``,
    `- **构建时间**：\`${builtAtIso}\``,
    `- **Docker 镜像**：\`${IMAGE_REGISTRY_PREFIX}:${dockerPullTag}\` · \`${IMAGE_REGISTRY_PREFIX}:sha-${sha6}\``,
  ];

  if (notesExtra && notesExtra.trim()) {
    lines.push('', '### 补充说明', '', notesExtra.trim());
  }

  lines.push(
    '',
    prevStableTag
      ? `## 自 \`${prevStableTag}\` 以来最新变更（最近 ${total} 条）`
      : `## 最新变更摘要（最近 ${total} 条）`,
    '',
  );

  if (grouped) {
    lines.push(grouped);
  } else {
    lines.push('- 当前快照与最新正式基线一致，无额外新增提交。');
  }

  lines.push(
    '',
    '## Beta 体验与部署指引',
    '',
    '### 1. Docker / Compose 尝鲜',
    '',
    '```bash',
    `docker pull ${IMAGE_REGISTRY_PREFIX}:beta`,
    `# 或在 docker-compose.yml 中将 image 改为 ${IMAGE_REGISTRY_PREFIX}:beta`,
    'docker compose pull cfoci && docker compose up -d cfoci',
    '```',
    '',
    '### 2. Cloudflare Workers 跟踪 `beta` 分支',
    '',
    '- 将 Cloudflare Workers Builds 生产分支绑定到 `beta`；',
    '- 请前往 Cloudflare Dashboard → **Settings → Build**，**关闭 `Non-production branch builds`**，避免非生产分支预览 `wrangler versions upload` 触发 Durable Objects `[[migrations]]` 报假错。',
  );

  return `${lines.join('\n').trim()}\n`;
}

/**
 * 生成正式 Stable Latest Release 中文发布说明（vX.Y.Z）。
 */
export function renderStableReleaseNotes({
  tag,
  version,
  shortSha,
  dockerSha,
  prevStableTag = '',
  commits = [],
  notesExtra = '',
}) {
  const parsed = parseSemver(version || String(tag ?? '').replace(/^v/, ''));
  if (!parsed || parsed.isPrerelease) {
    throw new Error(`正式 Release 说明仅接受稳定版本号，收到："${version || tag}"`);
  }
  const majorMinor = `${parsed.major}.${parsed.minor}`;
  const sha6 = String(dockerSha ?? shortSha ?? '').slice(0, 6);
  const { groups, total } = groupCommits(commits, 80);
  const grouped = renderGroupedSections(groups);

  const lines = [
    `> 🎉 **CFOCI ${tag} 正式版** · 已通过全链路 CI 门禁（Worker / Frontend / MCP Bridge / 脱敏 / Docker 冒烟）与多架构镜像验证。`,
  ];

  if (notesExtra && notesExtra.trim()) {
    lines.push('', '### 版本特别说明', '', notesExtra.trim());
  }

  const prevParsed = prevStableTag ? parseSemver(prevStableTag) : null;
  const showV3Highlights =
    !prevStableTag ||
    Boolean(prevParsed && prevParsed.major < parsed.major && parsed.minor === 0 && parsed.patch === 0);

  if (showV3Highlights) {
    lines.push(
      '',
      '## CFOCI v3 核心能力亮点',
      '',
      '- **账号优先工作台与实例平铺排序**：按账号聚合余量与配额状态，一键切换跨账号实例平铺表、端口/规格筛选与列宽持久化。',
      '- **实时推送与低耗架构**：Durable Object 优先采用 WebSocket Hibernation（空闲零 GB-s 计费），自动降级 SSE 并内置连接上限保护。',
      '- **两级持久化缓存与 OCI 限速退避**：工作台 Cache-First 秒开、默认手动刷新、单账号并发信号量与 429 退避冷却，超时沿用缓存不误判账号异常。',
      '- **Cloudflare Workers 免费额度硬保护**：统一 `SubrequestBudget` 记账（`<= 50`）、出站连接并发上限（`<= 6`）与 D1 零隐式全表 `SCAN` 门禁。',
      '- **分级安全护栏与开放生态**：Tier 0 防自锁死、Tier 1 二次确认与全局延迟撤回、Tier 2 二次验密、Passkey/TOTP、REST API v1 与 MCP + OAuth 2.1（24 项工具）。',
    );
  }

  if (grouped) {
    lines.push(
      '',
      prevStableTag ? `## 变更明细（自 \`${prevStableTag}\` 起共 ${total} 条）` : `## 本版变更摘要（${total} 条）`,
      '',
      grouped,
    );
  }

  if (prevStableTag) {
    lines.push('', `**完整提交对比**：[${prevStableTag}...${tag}](${REPO_URL}/compare/${prevStableTag}...${tag})`);
  }

  lines.push(
    '',
    '## 开源同好一键升级指引',
    '',
    '1. **Cloudflare Workers**：',
    '   - 已有 Fork / 一键克隆仓：前往你的仓库 **Actions** 页面手动运行 `Upstream Sync`（或等待每日 UTC 00:00 自动快进同步 `main`），同步后 Workers Builds 自动部署生效；',
    `   - 首次部署：点击仓库 [README](${REPO_URL}#readme) 顶部 **Deploy to Cloudflare** 按钮一键建库上线。`,
    '2. **Docker Compose**：',
    '   ```bash',
    '   docker compose pull cfoci && docker compose up -d cfoci',
    '   ```',
    `   - 支持多架构 \`linux/amd64\` / \`linux/arm64\`，可用标签：\`:latest\`、\`:${parsed.version}\`、\`:${majorMinor}\`${sha6 ? `、\`:sha-${sha6}\`` : ''}。`,
    '3. **数据迁移说明**：',
    '   - Cloudflare D1 与 Docker SQLite 在启动时自动幂等补齐表结构与索引，升级无痛不丢数据；建议生产环境升级前在面板「设置 → 备份与恢复」导出加密备份留存。',
  );

  return `${lines.join('\n').trim()}\n`;
}

/**
 * 判断变更文件列表中是否包含 .github/workflows/ 修改（用于规避 GITHUB_TOKEN workflow 权限限制）。
 */
export function hasWorkflowPathChanges(changedFiles) {
  return (changedFiles ?? []).some((file) =>
    String(file ?? '').replace(/\\/g, '/').startsWith('.github/workflows/'),
  );
}

/**
 * 同步更新 package.json / package-lock.json / web/package.json / web/package-lock.json 版本号。
 */
export function bumpWorkspaceVersions(repoRoot, nextVersion) {
  const version = assertValidStableVersion(nextVersion);
  const targets = [
    path.join(repoRoot, 'package.json'),
    path.join(repoRoot, 'package-lock.json'),
    path.join(repoRoot, 'web', 'package.json'),
    path.join(repoRoot, 'web', 'package-lock.json'),
  ];
  const updated = [];
  for (const filePath of targets) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const json = JSON.parse(raw);
    let changed = false;
    if (json.version !== version) {
      json.version = version;
      changed = true;
    }
    if (json.packages && json.packages[''] && json.packages[''].version !== version) {
      json.packages[''].version = version;
      changed = true;
    }
    if (changed) {
      fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
      updated.push(path.relative(repoRoot, filePath));
    }
  }
  return updated;
}

/* ---------- CLI 工具辅助 ---------- */

const COMMAND_VALUE_OPTIONS = {
  'resolve-docker': new Set(['cwd', 'github-output', 'ref', 'sha', 'pkg-version', 'channel', 'version', 'repo']),
  'prepare-release': new Set([
    'cwd',
    'github-output',
    'ref',
    'sha',
    'pkg-version',
    'channel',
    'version',
    'notes-extra',
    'notes-file',
  ]),
  'preflight-promote': new Set(['cwd', 'github-output', 'version', 'source']),
  'bump-version': new Set(['cwd', 'github-output', 'version']),
};

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const allowed = COMMAND_VALUE_OPTIONS[command];
  if (!allowed) {
    throw new Error(`未知命令 "${command ?? ''}"，支持：resolve-docker | prepare-release | preflight-promote | bump-version`);
  }
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--') || token === '--') {
      throw new Error(`非法命令行参数 "${token}"：仅支持白名单键值选项（--opt=value 或 --opt value）`);
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      const key = token.slice(2, eq);
      if (!allowed.has(key)) {
        throw new Error(`命令 "${command}" 不支持选项 "--${key}"`);
      }
      opts[key] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      if (!allowed.has(key)) {
        throw new Error(`命令 "${command}" 不支持选项 "--${key}"`);
      }
      if (i + 1 >= rest.length) {
        throw new Error(`选项 "--${key}" 缺少参数值`);
      }
      // 显式消费下一个 token 作为字面值（允许值以 -- 开头，如 Markdown --- 或 --channel=beta，杜绝选项注入）
      opts[key] = rest[++i];
    }
  }
  return { command, opts };
}

function writeGithubOutputs(outputFile, entries) {
  if (!outputFile) return;
  const chunks = [];
  for (const [key, value] of Object.entries(entries)) {
    const str = String(value ?? '');
    if (str.includes('\n')) {
      const delim = `CFOCI_EOF_${key.toUpperCase()}_${Date.now()}`;
      chunks.push(`${key}<<${delim}\n${str}\n${delim}\n`);
    } else {
      chunks.push(`${key}=${str}\n`);
    }
  }
  fs.appendFileSync(outputFile, chunks.join(''), 'utf8');
}

function runGit(cwd, args, allowFailure = false) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (allowFailure) return '';
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    throw new Error(`git ${args.join(' ')} 失败：${stderr}`);
  }
}

function findPreviousStableTag(repoRoot, excludeTag = '') {
  const tagsRaw = runGit(repoRoot, ['tag', '--list', 'v*', '--sort=-v:refname'], true);
  if (!tagsRaw) return '';
  for (const tag of tagsRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    if (tag === excludeTag) continue;
    if (/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
      // 仅选择当前 HEAD 历史祖先上的上一个正式版本标签
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', tag, 'HEAD'], { cwd: repoRoot, stdio: 'ignore' });
        return tag;
      } catch {
        continue;
      }
    }
  }
  return '';
}

function readGitCommits(repoRoot, prevTag, limit = 80) {
  const range = prevTag ? `${prevTag}..HEAD` : 'HEAD';
  const raw = runGit(repoRoot, ['log', range, `--max-count=${limit}`, '--pretty=format:%H%x1f%s'], true);
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split('\x1f');
      return { sha: sha ?? '', subject: rest.join('\x1f').trim() };
    });
}

function readRootPkgVersion(repoRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  return String(pkg.version ?? '').trim();
}

function main(argv = process.argv.slice(2)) {
  const { command, opts } = parseCliArgs(argv);
  const repoRoot = path.resolve(opts.cwd || process.cwd());
  const outputFile = opts['github-output'] || process.env.GITHUB_OUTPUT || '';

  if (command === 'resolve-docker') {
    const sha = opts.sha || runGit(repoRoot, ['rev-parse', 'HEAD']);
    const pkgVersion = opts['pkg-version'] || readRootPkgVersion(repoRoot);
    const meta = resolveDockerMeta({
      ref: opts.ref || process.env.GITHUB_REF || '',
      sha,
      pkgVersion,
      channelOverride: opts.channel || 'auto',
      versionOverride: opts.version || '',
      imageRepo: opts.repo || process.env.GITHUB_REPOSITORY || REPO_SLUG,
    });
    writeGithubOutputs(outputFile, {
      publish_stable: String(meta.publish_stable),
      is_stable_tag: String(meta.is_stable_tag),
      is_prerelease_tag: String(meta.is_prerelease_tag),
      is_main: String(meta.is_main),
      is_beta: String(meta.is_beta),
      channel: meta.channel,
      version: meta.version,
      major_minor: meta.major_minor,
      short_sha: meta.short_sha,
      docker_sha: meta.docker_sha,
      commit_sha: meta.commit_sha,
      tags_csv: meta.tag_names.join(','),
    });
    console.log(JSON.stringify(meta, null, 2));
    return;
  }

  if (command === 'prepare-release') {
    const sha = opts.sha || runGit(repoRoot, ['rev-parse', 'HEAD']);
    const pkgVersion = opts['pkg-version'] || readRootPkgVersion(repoRoot);
    const plan = resolveReleasePlan({
      ref: opts.ref || process.env.GITHUB_REF || '',
      sha,
      pkgVersion,
      channelOverride: opts.channel || 'auto',
      versionOverride: opts.version || '',
    });

    const prevStableTag = findPreviousStableTag(repoRoot, plan.tag);
    const limit = plan.channel === 'beta' ? 30 : 80;
    const commits = readGitCommits(repoRoot, prevStableTag, limit);
    const builtAtIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const envNotesExtra = process.env.INPUT_NOTES_EXTRA;
    const notesExtra =
      envNotesExtra !== undefined && envNotesExtra !== ''
        ? envNotesExtra
        : (opts['notes-extra'] ?? '');

    const notes =
      plan.channel === 'beta'
        ? renderBetaReleaseNotes({
            version: plan.version,
            shortSha: plan.short_sha,
            dockerSha: plan.docker_sha,
            builtAtIso,
            prevStableTag,
            commits,
            notesExtra,
            tag: plan.tag,
          })
        : renderStableReleaseNotes({
            tag: plan.tag,
            version: plan.version,
            shortSha: plan.short_sha,
            dockerSha: plan.docker_sha,
            prevStableTag,
            commits,
            notesExtra,
          });

    const notesFile = opts['notes-file'] || path.join(process.env.RUNNER_TEMP || '/tmp', `cfoci-release-${plan.tag}.md`);
    fs.mkdirSync(path.dirname(notesFile), { recursive: true });
    fs.writeFileSync(notesFile, notes, 'utf8');

    writeGithubOutputs(outputFile, {
      channel: plan.channel,
      tag: plan.tag,
      title: plan.title,
      version: plan.version,
      prerelease: String(plan.prerelease),
      latest: String(plan.latest),
      move_rolling_tag: String(plan.move_rolling_tag),
      short_sha: plan.short_sha,
      docker_sha: plan.docker_sha,
      prev_stable_tag: prevStableTag,
      notes_file: notesFile,
    });
    console.log(JSON.stringify({ ...plan, prev_stable_tag: prevStableTag, notes_file: notesFile }, null, 2));
    return;
  }

  if (command === 'preflight-promote') {
    const version = assertValidStableVersion(opts.version);
    const source = String(opts.source || 'beta').trim();
    if (!['beta', 'main'].includes(source)) {
      throw new Error(`无效 source 参数 "${source}"，仅支持 beta 或 main`);
    }
    const tagName = `v${version}`;

    const existingTag = runGit(repoRoot, ['ls-remote', '--tags', 'origin', `refs/tags/${tagName}`], true);
    if (existingTag) {
      throw new Error(`标签 ${tagName} 已存在于远端仓库，拒绝重复发版`);
    }

    let hasWorkflowChanges = false;
    let changedCount = 0;
    if (source === 'beta') {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'origin/beta'], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
      } catch {
        throw new Error('origin/main 不是 origin/beta 的祖先，请先将 main 同步回 beta 以防丢失 hotfix');
      }
      const diffRaw = runGit(repoRoot, ['diff', '--name-only', 'origin/main..origin/beta'], true);
      const changedFiles = diffRaw ? diffRaw.split(/\r?\n/).filter(Boolean) : [];
      changedCount = changedFiles.length;
      hasWorkflowChanges = hasWorkflowPathChanges(changedFiles);
    }

    const sourceSha = runGit(repoRoot, ['rev-parse', `origin/${source}`]);
    const pkgJsonRaw = runGit(repoRoot, ['show', `origin/${source}:package.json`]);
    const webPkgRaw = runGit(repoRoot, ['show', `origin/${source}:web/package.json`], true);
    const rootVer = JSON.parse(pkgJsonRaw).version;
    const webVer = webPkgRaw ? JSON.parse(webPkgRaw).version : version;
    const needsVersionBump = rootVer !== version || webVer !== version;

    const result = {
      version,
      tag_name: tagName,
      source,
      source_sha: sourceSha,
      short_sha: sourceSha.slice(0, 7),
      needs_version_bump: needsVersionBump,
      has_workflow_changes: hasWorkflowChanges,
      changed_count: changedCount,
    };

    writeGithubOutputs(outputFile, {
      version: result.version,
      tag_name: result.tag_name,
      source: result.source,
      source_sha: result.source_sha,
      short_sha: result.short_sha,
      needs_version_bump: String(result.needs_version_bump),
      has_workflow_changes: String(result.has_workflow_changes),
      changed_count: String(result.changed_count),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'bump-version') {
    const updated = bumpWorkspaceVersions(repoRoot, opts.version);
    console.log(JSON.stringify({ version: opts.version, updated }, null, 2));
    return;
  }

  throw new Error(`未知命令 "${command}"，支持：resolve-docker | prepare-release | preflight-promote | bump-version`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(`::error::${err?.message ?? String(err)}`);
    process.exit(1);
  }
}
