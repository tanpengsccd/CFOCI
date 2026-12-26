import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertValidStableVersion,
  bumpWorkspaceVersions,
  classifyCommitSubject,
  hasWorkflowPathChanges,
  isValidStableVersion,
  parseSemver,
  renderBetaReleaseNotes,
  renderStableReleaseNotes,
  resolveDockerMeta,
  resolveReleasePlan,
  ROLLING_BETA_TAG,
} from './release-meta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SAMPLE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function parseYamlFile(filePath) {
  const pyScript = `
import json, sys, yaml
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    data = yaml.safe_load(f)
print(json.dumps(data, default=str))
`;
  try {
    const out = execFileSync('python3', ['-c', pyScript, filePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(out);
  } catch {
    const rbScript = `
require 'yaml'
require 'json'
data = YAML.safe_load(File.read(ARGV[0]), permitted_classes: [Date, Time, Symbol])
puts JSON.generate(data)
`;
    const out = execFileSync('ruby', ['-e', rbScript, filePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(out);
  }
}

describe('Docker 双通道镜像标签安全分流（resolveDockerMeta）', () => {
  it('beta 分支仅产出 :beta 与 :sha-xxxxxx，严禁污染 :latest / :X.Y / :X.Y.Z', () => {
    const meta = resolveDockerMeta({
      ref: 'refs/heads/beta',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      imageRepo: 'tanpengsccd/CFOCI',
    });

    assert.equal(meta.is_beta, true);
    assert.equal(meta.is_main, false);
    assert.equal(meta.is_stable_tag, false);
    assert.equal(meta.is_prerelease_tag, false);
    assert.equal(meta.channel, 'beta');
    assert.equal(meta.version, '3.0.0');
    assert.equal(meta.major_minor, '');
    assert.equal(meta.short_sha, 'a1b2c3d');
    assert.equal(meta.docker_sha, 'a1b2c3');
    assert.deepEqual(meta.tag_names, ['beta', 'sha-a1b2c3']);
    assert.equal(meta.tag_names.includes('latest'), false);
    assert.equal(meta.tag_names.includes('3.0'), false);
    assert.equal(meta.tag_names.includes('3.0.0'), false);
    assert.deepEqual(meta.tags, [
      'ghcr.io/tanpengsccd/cfoci:beta',
      'ghcr.io/tanpengsccd/cfoci:sha-a1b2c3',
    ]);
  });

  it('预发布 Tag (v3.1.0-beta.1) 仅产出 :beta、:3.1.0-beta.1 与 :sha-xxxxxx，严禁污染 :latest 与 :3.1', () => {
    const meta = resolveDockerMeta({
      ref: 'refs/tags/v3.1.0-beta.1',
      sha: SAMPLE_SHA,
      pkgVersion: '3.1.0-beta.1',
      imageRepo: 'tanpengsccd/CFOCI',
    });

    assert.equal(meta.is_beta, true);
    assert.equal(meta.is_prerelease_tag, true);
    assert.equal(meta.is_stable_tag, false);
    assert.equal(meta.is_main, false);
    assert.equal(meta.channel, 'beta');
    assert.equal(meta.version, '3.1.0-beta.1');
    assert.equal(meta.major_minor, '');
    assert.deepEqual(meta.tag_names, ['beta', '3.1.0-beta.1', 'sha-a1b2c3']);
    assert.equal(meta.tag_names.includes('latest'), false);
    assert.equal(meta.tag_names.includes('3.1'), false);
  });

  it('拒绝显式 channel=stable 强行发布预发布版本', () => {
    assert.throws(
      () =>
        resolveDockerMeta({
          ref: 'refs/tags/v3.1.0-beta.1',
          sha: SAMPLE_SHA,
          pkgVersion: '3.1.0-beta.1',
          channelOverride: 'stable',
        }),
      /拒绝将预发布版本/,
    );
  });

  it('正式 Tag (v3.0.0) 产出 :latest、:3.0.0、:3.0 与 :sha-xxxxxx', () => {
    const meta = resolveDockerMeta({
      ref: 'refs/tags/v3.0.0',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      imageRepo: 'tanpengsccd/CFOCI',
    });

    assert.equal(meta.is_stable_tag, true);
    assert.equal(meta.is_prerelease_tag, false);
    assert.equal(meta.is_beta, false);
    assert.equal(meta.is_main, false);
    assert.equal(meta.channel, 'stable');
    assert.equal(meta.version, '3.0.0');
    assert.equal(meta.major_minor, '3.0');
    assert.deepEqual(meta.tag_names, ['latest', '3.0.0', '3.0', 'sha-a1b2c3']);
  });

  it('main 分支产出 :latest、:<pkg-version>、:<major>.<minor> 与 :sha-xxxxxx', () => {
    const meta = resolveDockerMeta({
      ref: 'refs/heads/main',
      sha: SAMPLE_SHA,
      pkgVersion: '3.2.4',
      imageRepo: 'tanpengsccd/CFOCI',
    });

    assert.equal(meta.is_main, true);
    assert.equal(meta.is_stable_tag, false);
    assert.equal(meta.is_beta, false);
    assert.equal(meta.channel, 'stable');
    assert.equal(meta.version, '3.2.4');
    assert.equal(meta.major_minor, '3.2');
    assert.deepEqual(meta.tag_names, ['latest', '3.2.4', '3.2', 'sha-a1b2c3']);
  });

  it('非主线 feat 分支在 channel=auto 下仅推 :sha-xxxxxx，不覆写 :beta 或 :latest', () => {
    const meta = resolveDockerMeta({
      ref: 'refs/heads/feat/rebrand-cfoci',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      channelOverride: 'auto',
    });

    assert.equal(meta.is_beta, false);
    assert.equal(meta.is_main, false);
    assert.deepEqual(meta.tag_names, ['sha-a1b2c3']);
    assert.equal(meta.tag_names.includes('latest'), false);
    assert.equal(meta.tag_names.includes('beta'), false);
  });
});

describe('双轨 Release 计划判定与中文 Release Notes 生成', () => {
  it('beta 分支固定使用 beta-latest 滚动标签（永不与 beta 分支同名冲突）并生成完整中文 Beta 说明', () => {
    const plan = resolveReleasePlan({
      ref: 'refs/heads/beta',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      channelOverride: 'beta',
    });

    assert.equal(plan.channel, 'beta');
    assert.equal(plan.tag, ROLLING_BETA_TAG);
    assert.notEqual(plan.tag, 'beta');
    assert.equal(plan.move_rolling_tag, true);
    assert.equal(plan.prerelease, true);
    assert.equal(plan.latest, false);
    assert.match(plan.title, /v3\.0\.0-beta/);
    assert.match(plan.title, /a1b2c3d/);

    const notes = renderBetaReleaseNotes({
      version: plan.version,
      shortSha: plan.short_sha,
      dockerSha: plan.docker_sha,
      builtAtIso: '2026-12-26T04:30:00Z',
      prevStableTag: 'v3.0.0',
      commits: [
        { sha: '1111111', subject: 'feat(workbench): add compact view toggle' },
        { sha: '2222222', subject: 'fix(cache): avoid stale quota banner' },
        { sha: '3333333', subject: 'Merge branch main into beta' },
      ],
    });

    assert.match(notes, /Beta 测试通道（滚动更新）/);
    assert.match(notes, /https:\/\/github\.com\/tanpengsccd\/CFOCI\/releases\/latest/);
    assert.match(notes, /v3\.0\.0-beta/);
    assert.match(notes, /ghcr\.io\/tanpengsccd\/cfoci:beta/);
    assert.match(notes, /Non-production branch builds/);
    assert.match(notes, /✨ 新功能/);
    assert.match(notes, /🐛 问题修复/);
    assert.equal(notes.includes('Merge branch main into beta'), false);
  });

  it('首版正式发布（无前序 v* 标签）自动包含 CFOCI v3 核心能力亮点与一键升级指引', () => {
    const plan = resolveReleasePlan({
      ref: 'refs/tags/v3.0.0',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      channelOverride: 'stable',
    });

    assert.equal(plan.channel, 'stable');
    assert.equal(plan.tag, 'v3.0.0');
    assert.equal(plan.prerelease, false);
    assert.equal(plan.latest, true);
    assert.equal(plan.move_rolling_tag, false);

    const notes = renderStableReleaseNotes({
      tag: plan.tag,
      version: plan.version,
      shortSha: plan.short_sha,
      dockerSha: plan.docker_sha,
      prevStableTag: '',
      commits: [
        { sha: 'aaaa111', subject: 'feat(v3): account-first workbench' },
      ],
    });

    assert.match(notes, /CFOCI v3 核心能力亮点/);
    assert.match(notes, /WebSocket Hibernation/);
    assert.match(notes, /开源同好一键升级指引/);
    assert.match(notes, /Upstream Sync/);
    assert.match(notes, /docker compose pull cfoci && docker compose up -d cfoci/);
    assert.match(notes, /:3\.0\.0/);
    assert.match(notes, /:3\.0`/);
    assert.match(notes, /自动幂等补齐表结构与索引/);
  });

  it('常规多提交正式发布按四类分组输出，并包含 notes_extra 与完整对比链接', () => {
    const notes = renderStableReleaseNotes({
      tag: 'v3.1.0',
      version: '3.1.0',
      shortSha: 'a1b2c3d',
      dockerSha: 'a1b2c3',
      prevStableTag: 'v3.0.0',
      notesExtra: '本版新增多区域配额预警阈值自定义。',
      commits: [
        { sha: '1000001', subject: 'feat(quota): custom warning threshold' },
        { sha: '1000002', subject: 'fix(oci): retry 429 with jitter' },
        { sha: '1000003', subject: 'perf(d1): eliminate temp b-tree sort' },
        { sha: '1000004', subject: 'docs(deploy): add reverse proxy notes' },
      ],
    });

    assert.match(notes, /版本特别说明/);
    assert.match(notes, /本版新增多区域配额预警阈值自定义/);
    assert.match(notes, /✨ 新功能/);
    assert.match(notes, /🐛 问题修复/);
    assert.match(notes, /⚡ 性能、安全与运维加固/);
    assert.match(notes, /📚 文档与工程/);
    assert.match(notes, /compare\/v3\.0\.0\.\.\.v3\.1\.0/);
    assert.equal(classifyCommitSubject('ci(release): gate docker workflow'), 'hardening');
  });

  it('正式发布严格拒绝 Tag 与 package.json 不一致或预发布 Tag', () => {
    assert.throws(
      () =>
        resolveReleasePlan({
          ref: 'refs/tags/v3.0.0',
          sha: SAMPLE_SHA,
          pkgVersion: '3.0.1',
          channelOverride: 'stable',
        }),
      /版本号不一致/,
    );
    assert.throws(
      () =>
        resolveReleasePlan({
          ref: 'refs/tags/v3.1.0-beta.1',
          sha: SAMPLE_SHA,
          pkgVersion: '3.1.0-beta.1',
          channelOverride: 'stable',
        }),
      /必须严格匹配 vX\.Y\.Z/,
    );
  });
});

describe('Semver 校验、Workflow 变更检测与多包升版工具', () => {
  it('严格校验正式版本号，拒绝带 v 前缀、预发布后缀与非法格式', () => {
    for (const ok of ['3.0.0', '0.1.0', '10.20.30']) {
      assert.equal(isValidStableVersion(ok), true);
      assert.equal(assertValidStableVersion(ok), ok);
      assert.equal(parseSemver(ok)?.isStable, true);
    }

    for (const bad of ['', 'v3.0.0', '3.0.0-beta.1', '3.0.0-rc.1', '3.0', '03.0.0', '3.0.0+build', 'latest']) {
      assert.equal(isValidStableVersion(bad), false, `Expected "${bad}" to be rejected`);
      assert.throws(() => assertValidStableVersion(bad), /非法正式版本号/);
    }
  });

  it('精准检测 .github/workflows/ 路径变更并能在临时目录同步升版 package*.json', () => {
    assert.equal(hasWorkflowPathChanges(['README.md', 'worker/src/index.ts']), false);
    assert.equal(hasWorkflowPathChanges(['README.md', '.github/workflows/ci.yml']), true);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfoci-release-bump-'));
    try {
      fs.mkdirSync(path.join(tmp, 'web'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'cfoci', version: '3.0.0' }, null, 2));
      fs.writeFileSync(
        path.join(tmp, 'package-lock.json'),
        JSON.stringify({ name: 'cfoci', version: '3.0.0', packages: { '': { version: '3.0.0' } } }, null, 2),
      );
      fs.writeFileSync(path.join(tmp, 'web', 'package.json'), JSON.stringify({ name: 'cfoci-web', version: '3.0.0' }, null, 2));

      const updated = bumpWorkspaceVersions(tmp, '3.1.0');
      assert.deepEqual(updated, ['package.json', 'package-lock.json', 'web/package.json']);
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8')).version, '3.1.0');
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package-lock.json'), 'utf8')).packages[''].version, '3.1.0');
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'web', 'package.json'), 'utf8')).version, '3.1.0');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('GitHub Actions Workflows 语法、40 位 SHA 钉死与安全门禁校验', () => {
  const wfDir = path.join(REPO_ROOT, '.github', 'workflows');
  const wfFiles = fs.readdirSync(wfDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();

  it('全部 .github/workflows/*.yml 语法合法可解析，且所有第三方 Action 均钉死 40 位 commit SHA', () => {
    assert.ok(wfFiles.includes('ci.yml'));
    assert.ok(wfFiles.includes('docker.yml'));
    assert.ok(wfFiles.includes('release.yml'));
    assert.ok(wfFiles.includes('promote-release.yml'));
    assert.ok(wfFiles.includes('sync.yml'));

    const pinnedShaRe = /^[^@\s]+@[0-9a-f]{40}$/;

    for (const file of wfFiles) {
      const fullPath = path.join(wfDir, file);
      const doc = parseYamlFile(fullPath);
      assert.ok(doc && typeof doc === 'object', `${file} must parse as a YAML mapping`);
      assert.ok(doc.jobs && typeof doc.jobs === 'object', `${file} must declare jobs`);

      // 校验每个 job 与 step 中的 uses:
      for (const [jobId, job] of Object.entries(doc.jobs)) {
        if (typeof job.uses === 'string' && !job.uses.startsWith('./')) {
          assert.match(job.uses, pinnedShaRe, `${file} job ${jobId} uses must be pinned to 40-char SHA`);
        }
        for (const step of job.steps ?? []) {
          if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
            assert.match(step.uses, pinnedShaRe, `${file} job ${jobId} step uses "${step.uses}" must be pinned to 40-char SHA`);
          }
        }
      }
    }
  });

  it('强制门控不变量：docker.yml 移除独立 push 触发且禁止按 startsWith(refs/tags/v) 直发 latest；顶层最小权限', () => {
    const ci = parseYamlFile(path.join(wfDir, 'ci.yml'));
    const docker = parseYamlFile(path.join(wfDir, 'docker.yml'));
    const release = parseYamlFile(path.join(wfDir, 'release.yml'));
    const promote = parseYamlFile(path.join(wfDir, 'promote-release.yml'));

    // 顶层最小权限 contents: read
    for (const [name, wf] of [['ci.yml', ci], ['docker.yml', docker], ['release.yml', release], ['promote-release.yml', promote]]) {
      assert.deepEqual(wf.permissions, { contents: 'read' }, `${name} top-level permissions must be contents: read`);
    }

    // PyYAML safe_load 把 YAML 1.1 未加引号的 `on` 键解析为布尔 True -> JSON 中成为 "true"
    const getTriggers = (wf) => wf.on ?? wf.true;

    // docker.yml 不再允许独立 on: push
    const dockerTriggers = getTriggers(docker);
    assert.equal('push' in dockerTriggers, false, 'docker.yml must NOT trigger directly on push');
    assert.ok('workflow_call' in dockerTriggers, 'docker.yml must support workflow_call');
    assert.ok('workflow_dispatch' in dockerTriggers, 'docker.yml must support workflow_dispatch');

    // docker.yml 源码中严禁旧式预发布污染 :latest 的写法
    const dockerRaw = fs.readFileSync(path.join(wfDir, 'docker.yml'), 'utf8');
    assert.equal(dockerRaw.includes("startsWith(github.ref, 'refs/tags/v')"), false, 'docker.yml must use steps.resolve outputs instead of raw refs/tags/v');
    assert.match(dockerRaw, /steps\.resolve\.outputs\.is_stable_tag/);
    assert.match(dockerRaw, /CHANNEL=\$\{\{ steps\.resolve\.outputs\.channel \}\}/);
    assert.match(dockerRaw, /COMMIT_SHA=\$\{\{ steps\.resolve\.outputs\.short_sha \}\}/);

    // ci.yml 受 5 路门控后再调 publish-docker 与 publish-release
    assert.deepEqual(ci.jobs['publish-docker'].needs, ['worker', 'frontend', 'mcp-bridge', 'sanitize', 'docker-smoke']);
    assert.deepEqual(ci.jobs['publish-release'].needs, ['publish-docker']);
    assert.ok('workflow_call' in getTriggers(ci), 'ci.yml must support workflow_call');

    // promote-release.yml 顺序门控 preflight -> verify_ci -> promote -> publish_docker -> publish_release
    assert.deepEqual(promote.jobs.verify_ci.needs, ['preflight']);
    assert.deepEqual(promote.jobs.promote.needs, ['preflight', 'verify_ci']);
    assert.deepEqual(promote.jobs.publish_docker.needs, ['promote']);
    assert.deepEqual(promote.jobs.publish_release.needs, ['promote', 'publish_docker']);
  });
});
