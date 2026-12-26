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
  parseCliArgs,
  parseSemver,
  renderBetaReleaseNotes,
  renderStableReleaseNotes,
  resolveDockerMeta,
  resolveReleasePlan,
  ROLLING_BETA_TAG,
} from './release-meta.mjs';
import {
  resolveBuildMeta,
  syncBuildMetaCache,
} from './build-meta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RELEASE_META_SCRIPT = path.join(__dirname, 'release-meta.mjs');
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

  it('拒绝显式 channel=stable 强行发布预发布版本或 beta 分支/滚动标签', () => {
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
    assert.throws(
      () =>
        resolveDockerMeta({
          ref: 'refs/heads/beta',
          sha: SAMPLE_SHA,
          pkgVersion: '3.0.0',
          channelOverride: 'stable',
        }),
      /拒绝将 Beta 分支/,
    );
    assert.throws(
      () =>
        resolveDockerMeta({
          ref: 'beta-latest',
          sha: SAMPLE_SHA,
          pkgVersion: '3.0.0',
          channelOverride: 'stable',
        }),
      /拒绝将 Beta 分支/,
    );
  });

  it('ref=v3.0.0 且显式 channel=beta 时绝不输出 :latest / :3.0 / :3.0.0 且 publish_stable=false、is_stable_tag=false', () => {
    const meta = resolveDockerMeta({
      ref: 'v3.0.0',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      channelOverride: 'beta',
      imageRepo: 'tanpengsccd/CFOCI',
    });

    assert.equal(meta.publish_stable, false);
    assert.equal(meta.is_stable_tag, false);
    assert.equal(meta.is_prerelease_tag, false);
    assert.equal(meta.is_main, false);
    assert.equal(meta.is_beta, true);
    assert.equal(meta.channel, 'beta');
    assert.equal(meta.major_minor, '');
    assert.deepEqual(meta.tag_names, ['beta', 'sha-a1b2c3']);
    assert.equal(meta.tag_names.includes('latest'), false);
    assert.equal(meta.tag_names.includes('3.0'), false);
    assert.equal(meta.tag_names.includes('3.0.0'), false);
  });

  it('正式 Tag (v3.0.0) 产出 :latest、:3.0.0、:3.0 与 :sha-xxxxxx', () => {
    const meta = resolveDockerMeta({
      ref: 'refs/tags/v3.0.0',
      sha: SAMPLE_SHA,
      pkgVersion: '3.0.0',
      imageRepo: 'tanpengsccd/CFOCI',
    });

    assert.equal(meta.publish_stable, true);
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

    assert.equal(meta.publish_stable, true);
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

    assert.equal(meta.publish_stable, false);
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
    assert.equal(notes.includes('CFOCI v3 核心能力亮点'), false);
    assert.equal(classifyCommitSubject('ci(release): gate docker workflow'), 'hardening');
  });

  it('跨主版本首版（如历史标签 v0.8.0 跨越到 v3.0.0）仍自动输出 CFOCI v3 核心能力亮点与对比链接', () => {
    const notes = renderStableReleaseNotes({
      tag: 'v3.0.0',
      version: '3.0.0',
      shortSha: 'a1b2c3d',
      dockerSha: 'a1b2c3',
      prevStableTag: 'v0.8.0',
      commits: [
        { sha: 'aaaa111', subject: 'feat(v3): rebrand CFOCI & account-first workbench' },
      ],
    });

    assert.match(notes, /## CFOCI v3 核心能力亮点/);
    assert.match(notes, /WebSocket Hibernation/);
    assert.match(notes, /compare\/v0\.8\.0\.\.\.v3\.0\.0/);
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
  it('CLI 参数解析免疫 -- 开头值截断与选项注入，并支持 INPUT_NOTES_EXTRA 环境变量透传多行正文', () => {
    // 1. 直接单测 parseCliArgs：白名单外选项与缺值抛错
    assert.throws(() => parseCliArgs(['prepare-release', '--evil=1']), /不支持选项 "--evil"/);
    assert.throws(() => parseCliArgs(['prepare-release', '--notes-extra']), /缺少参数值/);
    const parsedSpace = parseCliArgs([
      'prepare-release',
      '--channel',
      'stable',
      '--notes-extra',
      '--channel=beta',
    ]);
    assert.equal(parsedSpace.opts.channel, 'stable');
    assert.equal(parsedSpace.opts['notes-extra'], '--channel=beta');

    // 2. 真实 CLI 子进程回归测试：Markdown `---\nhello` 与 `--channel=beta` 均原样落盘、绝不变成 true 或篡改 channel
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfoci-cli-args-'));
    try {
      const notesFile1 = path.join(tmp, 'notes-hr.md');
      const out1 = execFileSync(
        process.execPath,
        [
          RELEASE_META_SCRIPT,
          'prepare-release',
          '--cwd',
          REPO_ROOT,
          '--ref',
          'refs/tags/v3.0.0',
          '--sha',
          SAMPLE_SHA,
          '--pkg-version',
          '3.0.0',
          '--channel',
          'stable',
          '--notes-extra',
          '---\nhello',
          '--notes-file',
          notesFile1,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, INPUT_NOTES_EXTRA: '' },
        },
      );
      const plan1 = JSON.parse(out1);
      const body1 = fs.readFileSync(notesFile1, 'utf8');
      assert.equal(plan1.channel, 'stable');
      assert.match(body1, /### 版本特别说明\n\n---\nhello/);
      assert.equal(body1.includes('### 版本特别说明\n\ntrue'), false);

      // `--notes-extra` 值以 `--channel=beta` 开头时绝不可注入覆盖 `--channel=stable`
      const notesFile2 = path.join(tmp, 'notes-inject.md');
      const out2 = execFileSync(
        process.execPath,
        [
          RELEASE_META_SCRIPT,
          'prepare-release',
          `--cwd=${REPO_ROOT}`,
          '--ref=refs/tags/v3.0.0',
          `--sha=${SAMPLE_SHA}`,
          '--pkg-version=3.0.0',
          '--channel=stable',
          '--notes-extra',
          '--channel=beta',
          `--notes-file=${notesFile2}`,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, INPUT_NOTES_EXTRA: '' },
        },
      );
      const plan2 = JSON.parse(out2);
      const body2 = fs.readFileSync(notesFile2, 'utf8');
      assert.equal(plan2.channel, 'stable');
      assert.equal(plan2.tag, 'v3.0.0');
      assert.match(body2, /### 版本特别说明\n\n--channel=beta/);

      // 通过 env INPUT_NOTES_EXTRA 透传多行正文
      const notesFile3 = path.join(tmp, 'notes-env.md');
      const out3 = execFileSync(
        process.execPath,
        [
          RELEASE_META_SCRIPT,
          'prepare-release',
          `--cwd=${REPO_ROOT}`,
          '--ref=refs/tags/v3.0.0',
          `--sha=${SAMPLE_SHA}`,
          '--pkg-version=3.0.0',
          '--channel=stable',
          `--notes-file=${notesFile3}`,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, INPUT_NOTES_EXTRA: '---\n第一行说明\n--channel=beta' },
        },
      );
      const plan3 = JSON.parse(out3);
      const body3 = fs.readFileSync(notesFile3, 'utf8');
      assert.equal(plan3.channel, 'stable');
      assert.match(body3, /### 版本特别说明\n\n---\n第一行说明\n--channel=beta/);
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

    // ci.yml pull_request 必须同时覆盖 main 与日常主集成分支 beta
    const ciTriggers = getTriggers(ci);
    assert.deepEqual(ciTriggers.pull_request.branches, ['main', 'beta']);

    // docker.yml 不再允许独立 on: push，且并发组按 channel 收敛
    const dockerTriggers = getTriggers(docker);
    assert.equal('push' in dockerTriggers, false, 'docker.yml must NOT trigger directly on push');
    assert.ok('workflow_call' in dockerTriggers, 'docker.yml must support workflow_call');
    assert.ok('workflow_dispatch' in dockerTriggers, 'docker.yml must support workflow_dispatch');
    assert.equal(docker.concurrency.group, "docker-${{ inputs.channel || 'auto' }}");
    assert.equal(release.concurrency.group, "release-${{ inputs.channel || 'auto' }}");

    // docker.yml 源码中严禁旧式预发布污染 :latest 的写法，正式标签严格门控于 publish_stable && !is_beta，且镜像 source 兼容 Fork
    const dockerRaw = fs.readFileSync(path.join(wfDir, 'docker.yml'), 'utf8');
    assert.equal(dockerRaw.includes("startsWith(github.ref, 'refs/tags/v')"), false, 'docker.yml must use steps.resolve outputs instead of raw refs/tags/v');
    assert.match(
      dockerRaw,
      /value=latest,enable=\$\{\{ steps\.resolve\.outputs\.publish_stable == 'true' && steps\.resolve\.outputs\.is_beta != 'true' \}\}/,
    );
    assert.match(
      dockerRaw,
      /value=\$\{\{ steps\.resolve\.outputs\.version \}\},enable=\$\{\{ steps\.resolve\.outputs\.publish_stable == 'true' && steps\.resolve\.outputs\.is_beta != 'true' \}\}/,
    );
    assert.match(
      dockerRaw,
      /value=\$\{\{ steps\.resolve\.outputs\.major_minor \}\},enable=\$\{\{ steps\.resolve\.outputs\.publish_stable == 'true' && steps\.resolve\.outputs\.is_beta != 'true' && steps\.resolve\.outputs\.major_minor != '' \}\}/,
    );
    assert.match(dockerRaw, /org\.opencontainers\.image\.source=https:\/\/github\.com\/\$\{\{ github\.repository \}\}/);
    assert.match(dockerRaw, /CHANNEL=\$\{\{ steps\.resolve\.outputs\.channel \}\}/);
    assert.match(dockerRaw, /COMMIT_SHA=\$\{\{ steps\.resolve\.outputs\.short_sha \}\}/);

    // release.yml 通过 INPUT_NOTES_EXTRA 环境变量透传多行补充说明，且正式 Release 已存在且 notes_extra 为空时保留正文
    const releaseRaw = fs.readFileSync(path.join(wfDir, 'release.yml'), 'utf8');
    assert.equal(releaseRaw.includes('--notes-extra'), false, 'release.yml should pass notes_extra via INPUT_NOTES_EXTRA env');
    assert.match(releaseRaw, /INPUT_NOTES_EXTRA:\s*\$\{\{ inputs\.notes_extra \|\| '' \}\}/);
    assert.match(releaseRaw, /保留既有 Release 正文/);

    // ci.yml 受 5 路门控后再调 publish-docker 与 publish-release
    assert.deepEqual(ci.jobs['publish-docker'].needs, ['worker', 'frontend', 'mcp-bridge', 'sanitize', 'docker-smoke']);
    assert.deepEqual(ci.jobs['publish-release'].needs, ['publish-docker']);
    assert.ok('workflow_call' in ciTriggers, 'ci.yml must support workflow_call');

    // promote-release.yml 顺序门控 + TOCTOU SHA 锁定 + 规范 refs/tags/* + 拆离 tag 推送令牌
    assert.deepEqual(promote.jobs.verify_ci.needs, ['preflight']);
    assert.equal(promote.jobs.verify_ci.with.ref, '${{ needs.preflight.outputs.source_sha }}');
    assert.deepEqual(promote.jobs.promote.needs, ['preflight', 'verify_ci']);
    assert.deepEqual(promote.jobs.publish_docker.needs, ['promote']);
    assert.equal(promote.jobs.publish_docker.with.ref, 'refs/tags/${{ needs.promote.outputs.tag_name }}');
    assert.deepEqual(promote.jobs.publish_release.needs, ['promote', 'publish_docker']);
    assert.equal(promote.jobs.publish_release.with.ref, 'refs/tags/${{ needs.promote.outputs.tag_name }}');

    const promoteRaw = fs.readFileSync(path.join(wfDir, 'promote-release.yml'), 'utf8');
    assert.match(promoteRaw, /current_source_sha=\$\(git rev-parse "origin\/\$\{INPUT_SOURCE\}"\)/);
    assert.match(promoteRaw, /git checkout -B "\$INPUT_SOURCE" "\$SOURCE_SHA"/);
    assert.match(promoteRaw, /git_with_token "\$DEFAULT_GITHUB_TOKEN" push origin "refs\/tags\/\$\{TAG_NAME\}"/);
  });
});

describe('Live Fix #3: 前后端构建期通道真源（scripts/build-meta.mjs）', () => {
  it('Cloudflare Workers Builds beta/main 与运行期/缓存回退优先级准确一致，且本地无 CI 变量时主动清除缓存', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfoci-build-meta-'));
    const cachePath = path.join(tmp, 'build-meta.json');
    try {
      const betaEnv = {
        WORKERS_CI_BRANCH: 'beta',
        WORKERS_CI_COMMIT_SHA: '144386795bb4ab2e3082760a4825571c2ec3dace',
      };
      const betaMeta = resolveBuildMeta(betaEnv, { pkgVersion: '3.0.0' });
      assert.deepEqual(betaMeta, { version: '3.0.0', channel: 'beta', commit: '1443867' });

      syncBuildMetaCache(betaMeta, betaEnv, cachePath);
      assert.equal(fs.existsSync(cachePath), true);
      assert.deepEqual(
        resolveBuildMeta({}, { pkgVersion: '3.0.0', fallbackCachePath: cachePath }),
        { version: '3.0.0', channel: 'beta', commit: '1443867' },
      );

      assert.deepEqual(
        resolveBuildMeta(
          { WORKERS_CI_BRANCH: 'main', WORKERS_CI_COMMIT_SHA: 'cb77e8ad257b6bee0da25f37c765270e248c8930' },
          { pkgVersion: '3.0.0', fallbackCachePath: cachePath },
        ),
        { version: '3.0.0', channel: 'stable', commit: 'cb77e8a' },
      );

      const localMeta = resolveBuildMeta({}, { pkgVersion: '3.0.0' });
      assert.deepEqual(localMeta, { version: '3.0.0', channel: 'stable', commit: '' });
      syncBuildMetaCache(localMeta, {}, cachePath);
      assert.equal(fs.existsSync(cachePath), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('.dockerignore 精准放行 scripts/build-meta.{mjs,d.mts} 且自动校验所有构建脚本引用的 scripts/ 文件不被误排', () => {
    const dockerignoreLines = fs
      .readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));

    // 按 Docker BuildKit .dockerignore 规则求值（含祖先目录放行与目录前缀匹配）
    function globToRegExp(pattern) {
      const clean = pattern.replace(/\/+$/, '');
      const escaped = clean
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
        .replace(/\*\*/g, '__GLOBSTAR__')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/__GLOBSTAR_SLASH__/g, '(?:.+/)?')
        .replace(/__GLOBSTAR__/g, '.*');
      return new RegExp(`^${escaped}$`);
    }

    function isExcludedPath(relPath) {
      const normalized = relPath.replace(/^\/+|\/+$/g, '');
      let excluded = false;
      for (const line of dockerignoreLines) {
        const neg = line.startsWith('!');
        const pat = (neg ? line.slice(1) : line).replace(/^\/+/, '');
        const cleanPat = pat.replace(/\/+$/, '');
        const re = globToRegExp(pat);
        // Docker patternmatcher：目录模式（不含通配符）也会匹配其后代路径，除非后续规则再覆写
        const prefixMatch = !/[*?]/.test(cleanPat) && normalized.startsWith(`${cleanPat}/`);
        if (re.test(normalized) || prefixMatch) {
          excluded = !neg;
        }
      }
      return excluded;
    }

    function isIncludedInDockerContext(relPath) {
      const parts = relPath.split('/').filter(Boolean);
      // 任一父目录被排除且未显式放行时，BuildKit 不会进入该目录
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (isExcludedPath(dir)) return false;
      }
      return !isExcludedPath(relPath);
    }

    // 1. 必须精准放行 scripts/build-meta.mjs 与 scripts/build-meta.d.mts
    assert.equal(isIncludedInDockerContext('scripts/build-meta.mjs'), true, 'scripts/build-meta.mjs must be included in Docker context');
    assert.equal(isIncludedInDockerContext('scripts/build-meta.d.mts'), true, 'scripts/build-meta.d.mts must be included in Docker context');

    // 2. 其他无关测试/运维脚本仍保持排除，不膨胀镜像构建上下文
    assert.equal(isIncludedInDockerContext('scripts/sanitize.py'), false, 'scripts/sanitize.py should stay excluded');
    assert.equal(isIncludedInDockerContext('scripts/release-meta.test.mjs'), false, 'scripts/release-meta.test.mjs should stay excluded');
    assert.equal(isIncludedInDockerContext('scripts/mcp-stdio-bridge.mjs'), false, 'scripts/mcp-stdio-bridge.mjs should stay excluded');

    // 3. 动态扫描 web/vite.config.ts 与 docker/build-worker.mjs 中引用的所有 ../scripts/* 文件（含同名 .d.mts），确保永不漏放行
    for (const buildFile of ['web/vite.config.ts', 'docker/build-worker.mjs']) {
      const src = fs.readFileSync(path.join(REPO_ROOT, buildFile), 'utf8');
      const matches = [...src.matchAll(/from\s+['"]\.\.\/(scripts\/[^'"]+)['"]/g)];
      assert.ok(matches.length > 0, `${buildFile} should reference scripts/build-meta.mjs`);
      for (const m of matches) {
        const targetRel = m[1];
        assert.equal(
          isIncludedInDockerContext(targetRel),
          true,
          `${buildFile} imports ${targetRel} which is excluded by .dockerignore`,
        );
        const dMts = targetRel.replace(/\.mjs$/, '.d.mts');
        if (dMts !== targetRel && fs.existsSync(path.join(REPO_ROOT, dMts))) {
          assert.equal(
            isIncludedInDockerContext(dMts),
            true,
            `Declaration ${dMts} for ${targetRel} is excluded by .dockerignore`,
          );
        }
      }
    }
  });
});
