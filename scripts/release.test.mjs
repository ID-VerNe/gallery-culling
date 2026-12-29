/**
 * 发版前 e2e 闸门与 `--publish` 全链单测（issue #57 / #83）。
 *
 * 为什么值得测：这个闸门坏了同样是**静默放行**——它不红，就没有任何东西提醒
 * 「这次发版没跑真窗口 e2e」，而底栏命中 / 静息收起 / 左手别名这类回归
 * （#45 / #46 / #47）只有真窗口能暴露。所以三条判定（通过放行 / 失败中止 /
 * 显式跳过留痕）以及 `--publish` 的 execFileSync 参数数组、输入校验、draft 复用
 * 与按 releaseId 上传都要能被单独造数据打红。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assertCiTagRelease,
  assertE2eUiPassed,
  decideAssetUpload,
  decideOriginManifest,
  decidePublishBranch,
  decideTag,
  decideUpdaterVersion,
  E2E_UI_ARGS,
  evaluateE2eUiGate,
  evaluateLatest,
  main,
  parseArgs,
  publishRelease,
  resolveSigningKey,
  runE2eUiGate,
  selectReleaseForTag,
  sha256File,
  SIGNING_KEY_ENV,
  SIGNING_KEY_PASSWORD_ENV,
  stabilizePubDate,
  summarizePublish,
  TAURI_BUILD_ARGS,
  validateCommitSha,
  validateReleaseId,
  validateRepo,
  validateTagRelease,
  validateVersion,
} from './release.mjs';

/** 造一个 execFileSync 同形状的桩：记录 (file, args, opts)，按需抛带 status 的错误。 */
function stubExec({ status = 0 } = {}) {
  const calls = [];
  const exec = (file, args, opts) => {
    calls.push({ file, args, opts });
    if (status !== 0) {
      const err = new Error('e2e failed');
      err.status = status;
      throw err;
    }
  };
  return { exec, calls };
}

function sameCall(call, file, args) {
  return (
    call.file === file &&
    Array.isArray(call.args) &&
    call.args.length === args.length &&
    call.args.every((item, idx) => item === args[idx])
  );
}

function findCallIndex(calls, file, args) {
  return calls.findIndex((call) => sameCall(call, file, args));
}

describe('通过放行', () => {
  it('退出码 0 判 pass，不抛错', () => {
    const verdict = assertE2eUiPassed({ exitCode: 0 });
    expect(verdict.ok).toBe(true);
    expect(verdict.kind).toBe('pass');
  });

  it('runE2eUiGate 成功时只执行一次 npm run e2e:ui，并把 cwd / env 透传下去', () => {
    const { exec, calls } = stubExec();
    const env = { PATH: 'x' };
    const verdict = runE2eUiGate({ exec, rootDir: 'C:/repo', env });
    expect(verdict.ok).toBe(true);
    expect(calls).toEqual([
      {
        file: 'npm',
        args: E2E_UI_ARGS,
        opts: { stdio: 'inherit', cwd: 'C:/repo', env, shell: process.platform === 'win32' },
      },
    ]);
  });
});

describe('失败中止', () => {
  it('退出码 1 判真回归，下一步指向 FAIL 行与重跑，而不是让人去查环境', () => {
    const verdict = evaluateE2eUiGate({ exitCode: 1 });
    expect(verdict.ok).toBe(false);
    expect(verdict.kind).toBe('regression');
    expect(verdict.message).toContain('真回归');
    expect(verdict.message).toContain('FAIL');
    expect(verdict.message).toContain('npm run e2e:ui');
    expect(() => assertE2eUiPassed({ exitCode: 1 })).toThrow(/真回归/);
  });

  it('退出码 2 判环境问题，下一步指向端口 / WebView2 / 日志', () => {
    const verdict = evaluateE2eUiGate({ exitCode: 2 });
    expect(verdict.ok).toBe(false);
    expect(verdict.kind).toBe('environment');
    expect(verdict.message).toContain('环境问题');
    expect(verdict.message).toContain('1420');
    expect(verdict.message).toContain('WebView2');
    expect(() => assertE2eUiPassed({ exitCode: 2 })).toThrow(/环境问题/);
  });

  it('未知退出码按失败处理，不静默放行', () => {
    const verdict = evaluateE2eUiGate({ exitCode: 7 });
    expect(verdict.ok).toBe(false);
    expect(verdict.kind).toBe('unknown');
    expect(verdict.message).toContain('7');
  });

  it('命令抛错时把 err.status 交给判定并中止（不是吞掉继续打包）', () => {
    const { exec } = stubExec({ status: 1 });
    expect(() => runE2eUiGate({ exec, rootDir: '.', env: {} })).toThrow(/真回归/);
  });
});

describe('显式跳过留痕', () => {
  it('SKIP_E2E=1 不执行命令，但必须打印含 SKIP_E2E 与「跳过」的警告', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { exec, calls } = stubExec();
    const verdict = runE2eUiGate({ exec, rootDir: '.', env: { SKIP_E2E: '1' } });

    expect(verdict.ok).toBe(true);
    expect(verdict.skipped).toBe(true);
    expect(calls).toEqual([]);

    const text = warn.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(text).toContain('SKIP_E2E');
    expect(text).toContain('跳过');
    warn.mockRestore();
  });

  it('只有 SKIP_E2E=1 才算跳过，其他值照常执行', () => {
    const { exec, calls } = stubExec();
    runE2eUiGate({ exec, rootDir: '.', env: { SKIP_E2E: '0' } });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('npm');
    expect(calls[0].args).toEqual(E2E_UI_ARGS);
  });
});

describe('输入校验 —— 非法 version / repo / releaseId / commitSha 在子进程前拒绝', () => {
  it('validateVersion 只接受严格 semver', () => {
    expect(validateVersion('2.0.20')).toBe('2.0.20');
    expect(validateVersion('2.0.20-rc.1+build.5')).toBe('2.0.20-rc.1+build.5');
    // issue #328：时间戳版本必须去前导零才是严格 semver。
    expect(validateVersion('2026.1229.1205')).toBe('2026.1229.1205');
    expect(() => validateVersion('2026.1229.041205')).toThrow(/非法版本号/);
    expect(() => validateVersion('v2.0.20')).toThrow(/非法版本号/);
    expect(() => validateVersion('2.0.20 && whoami')).toThrow(/非法版本号/);
    expect(() => validateVersion('')).toThrow(/非法版本号/);
  });

  it('validateRepo 只接受 owner/repo', () => {
    expect(validateRepo('ID-VerNe/gallery-culling')).toBe('ID-VerNe/gallery-culling');
    expect(() => validateRepo('owner/repo;rm -rf /')).toThrow(/非法仓库名/);
    expect(() => validateRepo('../evil/repo')).toThrow(/非法仓库名/);
    expect(() => validateRepo('no-slash')).toThrow(/非法仓库名/);
  });

  it('validateReleaseId 只接受正整数', () => {
    expect(validateReleaseId(7)).toBe(7);
    expect(validateReleaseId('42')).toBe(42);
    expect(() => validateReleaseId(0)).toThrow(/非法 releaseId/);
    expect(() => validateReleaseId(-1)).toThrow(/非法 releaseId/);
    expect(() => validateReleaseId('7;evil')).toThrow(/非法 releaseId/);
  });

  it('validateCommitSha 只接受 7-40 位十六进制 SHA', () => {
    expect(validateCommitSha('abc1234567')).toBe('abc1234567');
    expect(validateCommitSha('cfdb5a10ccf1eeaf2f7744e0e1d3047635eb4c05')).toBe(
      'cfdb5a10ccf1eeaf2f7744e0e1d3047635eb4c05',
    );
    expect(() => validateCommitSha('not-a-sha')).toThrow(/非法 commitSha/);
    expect(() => validateCommitSha('abc1234 && echo hi')).toThrow(/非法 commitSha/);
  });
});

describe('main —— e2e 失败即中止，updater.json 不落盘', () => {
  it('只调一次 e2e、不进签名构建、不产出 updater.json', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gate-'));
    try {
      fs.mkdirSync(path.join(rootDir, 'src-tauri'), { recursive: true });
      fs.writeFileSync(
        path.join(rootDir, 'src-tauri', 'tauri.conf.json'),
        JSON.stringify({ version: '9.9.9', productName: 'gallery-culling' }),
        'utf8',
      );

      const { exec, calls } = stubExec({ status: 1 });
      await expect(main({ rootDir, exec, env: {} })).rejects.toThrow(/真回归/);

      expect(calls.map((c) => [c.file, c.args])).toEqual([['npm', E2E_UI_ARGS]]);
      expect(fs.existsSync(path.join(rootDir, 'updater.json'))).toBe(false);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('非法 version 在任何子进程之前即失败', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-bad-ver-'));
    try {
      fs.mkdirSync(path.join(rootDir, 'src-tauri'), { recursive: true });
      fs.writeFileSync(
        path.join(rootDir, 'src-tauri', 'tauri.conf.json'),
        JSON.stringify({ version: '9.9.9;whoami', productName: 'gallery-culling' }),
        'utf8',
      );

      const { exec, calls } = stubExec();
      await expect(main({ rootDir, exec, env: {} })).rejects.toThrow(/非法版本号/);
      expect(calls).toEqual([]);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

/**
 * `--publish` 全链模式（issue #83）。
 */

/** 造一次发版的最小磁盘现场：tauri.conf.json + 假 setup.exe + 假 .sig + 假私钥。 */
function makeReleaseFixture({
  version = '9.9.9',
  productName = 'gallery-culling',
  existingUpdater = null,
  dirPrefix = 'release-publish-',
} = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), dirPrefix));
  fs.mkdirSync(path.join(rootDir, 'src-tauri'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify({ version, productName }),
    'utf8',
  );
  fs.writeFileSync(path.join(rootDir, 'updater.key'), 'FAKE-KEY', 'utf8');
  if (existingUpdater) {
    fs.writeFileSync(path.join(rootDir, 'updater.json'), JSON.stringify(existingUpdater, null, 2), 'utf8');
  }
  const nsisDir = path.join(rootDir, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
  fs.mkdirSync(nsisDir, { recursive: true });
  const setupExe = path.join(nsisDir, `${productName}_${version}_x64-setup.exe`);
  fs.writeFileSync(setupExe, 'FAKE-BINARY', 'utf8');
  fs.writeFileSync(`${setupExe}.sig`, 'FAKE-SIG', 'utf8');
  return { rootDir, setupExe };
}

/**
 * `--publish` 编排用的 execFileSync 桩：按 (file, args) 返回预置 stdout，并记录结构化调用。
 *
 * 与真实 GitHub REST API 一致：
 * - `GET repos/.../releases?per_page=100`（带 `--paginate --slurp`）返回包含 published 与 draft 的分页数组；
 * - `GET repos/.../releases/tags/<tag>` 只返回已发布（`draft: false`）的 Release，对 draft 或不存在抛 HTTP 404。
 */
function stubPublishExec({
  setupExe,
  repo = 'ID-VerNe/gallery-culling',
  branch = 'master',
  dirty = true,
  tagExists = false,
  tagSha = null,
  headSha: initialHeadSha = 'abc1234567',
  releaseExists = false,
  releaseDraft = false,
  releaseId = 7,
  createdReleaseId = 7,
  releases = null,
  assetPresent = false,
  existingAssetDigest = null,
  finalDigest = null,
  latestTag = 'v9.9.9',
  ghProbeError = null,
  ghCreateError = null,
  uploadError = null,
  publishError = null,
  originUpdater = undefined,
  ancestorFails = false,
  pushMismatch = false,
}) {
  const calls = [];
  const digest = sha256File(setupExe);
  const assetName = path.basename(setupExe);
  let headSha = initialHeadSha;
  let originMasterSha = initialHeadSha;
  const defaultOriginUpdater = JSON.stringify({
    version: 'v9.9.8',
    notes: 'prev',
    pub_date: '2026-01-01T00:00:00.000Z',
    platforms: { 'windows-x86_64': { signature: 'PREV-SIG', url: 'https://x/prev.exe' } },
  });

  // 维护内存中的 Release 列表，模拟真实 GitHub REST API 状态机
  const stateReleases = Array.isArray(releases)
    ? releases.map((r) => ({ ...r, assets: Array.isArray(r.assets) ? [...r.assets] : [] }))
    : releaseExists
      ? [
          {
            id: releaseId,
            tag_name: 'v9.9.9',
            draft: releaseDraft,
            html_url: 'https://github.com/ID-VerNe/gallery-culling/releases/tag/v9.9.9',
            assets: assetPresent
              ? [{ name: assetName, size: 12, digest: existingAssetDigest || digest }]
              : [],
          },
        ]
      : [];

  const exec = (file, args = [], opts = {}) => {
    calls.push({ file, args, opts });

    if (file === 'npm') {
      if (
        (args.length === 2 && args[0] === 'run' && args[1] === 'e2e:ui') ||
        (args.length === 3 && args[0] === 'run' && args[1] === 'tauri' && args[2] === 'build')
      ) {
        return '';
      }
      throw new Error(`桩未覆盖的 npm 命令: ${JSON.stringify(args)}`);
    }

    if (file === 'git') {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return branch;
      if (args[0] === 'show' && args[1] === 'origin/master:updater.json') {
        if (originUpdater === null) {
          const err = new Error("fatal: path 'updater.json' does not exist in 'origin/master'");
          err.status = 128;
          throw err;
        }
        return originUpdater === undefined ? defaultOriginUpdater : originUpdater;
      }
      if (args[0] === 'status' && args[1] === '--porcelain') return dirty ? ' M updater.json' : '';
      if (args[0] === 'add') return '';
      if (args[0] === 'commit') {
        headSha = 'def7654321';
        return '';
      }
      if (args[0] === 'push' && args[1] === 'origin' && args[2] === 'master') {
        if (!pushMismatch) originMasterSha = headSha;
        return '';
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return headSha;
      if (args[0] === 'rev-parse' && args[1] === 'origin/master') return originMasterSha;
      if (args[0] === 'tag' && args[1] === '--list') return tagExists ? 'v9.9.9' : '';
      if (args[0] === 'rev-list' && args[1] === '-n1') return tagSha;
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        if (ancestorFails) {
          const err = new Error('Command failed: git merge-base --is-ancestor');
          err.status = 1;
          throw err;
        }
        return '';
      }
      if (args[0] === 'tag' && args[1] === '-a') return '';
      if (args[0] === 'push' && args[1] === 'origin' && args[2]?.startsWith('v')) return '';
      throw new Error(`桩未覆盖的 git 命令: ${JSON.stringify(args)}`);
    }

    if (file === 'gh') {
      if (
        args[0] === 'repo' &&
        args[1] === 'view' &&
        args[2] === '--json' &&
        args[3] === 'nameWithOwner'
      ) {
        return repo;
      }

      // 分页列举 Release（含 draft 与 published）
      if (
        args[0] === 'api' &&
        args.includes('--paginate') &&
        args.includes('--slurp') &&
        args.some((a) => a.endsWith('/releases?per_page=100'))
      ) {
        if (ghProbeError) throw ghProbeError;
        // 模拟 --slurp 返回二维分页数组
        return JSON.stringify([stateReleases]);
      }

      // POST 创建 draft Release
      if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST' && args[3] === `repos/${repo}/releases`) {
        if (ghCreateError) throw ghCreateError;
        const created = {
          id: createdReleaseId,
          tag_name: 'v9.9.9',
          draft: true,
          html_url: 'https://github.com/ID-VerNe/gallery-culling/releases/tag/v9.9.9',
          assets: [],
        };
        stateReleases.push(created);
        return JSON.stringify(created);
      }

      // REST 按 releaseId 上传资产
      if (
        args[0] === 'api' &&
        args[1] === '-X' &&
        args[2] === 'POST' &&
        args[3]?.startsWith(`https://uploads.github.com/repos/${repo}/releases/`)
      ) {
        if (uploadError) throw uploadError;
        const match = args[3].match(/\/releases\/(\d+)\/assets\?name=/);
        const targetId = match ? Number(match[1]) : null;
        const target = stateReleases.find((r) => r.id === targetId);
        if (target) {
          target.assets.push({ name: assetName, size: 12, digest: finalDigest || digest });
        }
        return JSON.stringify({ name: assetName, size: 12 });
      }

      // GET /releases/:id/assets
      if (args[0] === 'api' && /\/releases\/\d+\/assets$/.test(args[1] ?? '')) {
        return '[]';
      }

      // PATCH 置 draft=false
      if (args[0] === 'api' && args[1] === '-X' && args[2] === 'PATCH') {
        if (publishError) throw publishError;
        const match = args[3]?.match(/\/releases\/(\d+)$/);
        const targetId = match ? Number(match[1]) : null;
        const target = stateReleases.find((r) => r.id === targetId);
        if (target) target.draft = false;
        return JSON.stringify({ id: targetId ?? releaseId, draft: false });
      }

      // GET /releases/tags/v9.9.9 —— 真实 GitHub API 只返回已发布 Release，draft 必须 404
      if (args[0] === 'api' && args[1] === `repos/${repo}/releases/tags/v9.9.9`) {
        const published = stateReleases.find((r) => r.tag_name === 'v9.9.9' && !r.draft);
        if (!published) {
          const err = new Error('HTTP 404: Not Found');
          err.status = 1;
          throw err;
        }
        const resolvedAssets =
          published.assets.length > 0
            ? published.assets.map((a) => ({
                ...a,
                digest: finalDigest || a.digest || digest,
              }))
            : [{ name: assetName, size: 12, digest: finalDigest || digest }];
        return JSON.stringify({
          ...published,
          assets: resolvedAssets,
        });
      }

      // GET /releases/latest
      if (
        args[0] === 'api' &&
        args[1] === `repos/${repo}/releases/latest` &&
        args[2] === '--jq' &&
        args[3] === '.tag_name'
      ) {
        return latestTag;
      }

      throw new Error(`桩未覆盖的 gh 命令: ${JSON.stringify(args)}`);
    }

    throw new Error(`桩未覆盖的可执行文件: ${file} ${JSON.stringify(args)}`);
  };

  return { exec, calls };
}

describe('parseArgs —— 只有 --publish 打开全链', () => {
  it('默认不带 --publish', () => {
    expect(parseArgs([])).toEqual({ publish: false });
    expect(parseArgs(['--gates'])).toEqual({ publish: false });
  });

  it('识别 --publish，且不吞掉其他参数', () => {
    expect(parseArgs(['--publish'])).toEqual({ publish: true });
    expect(parseArgs(['--publish', '--verbose'])).toEqual({ publish: true });
  });
});

describe('selectReleaseForTag —— 准确识别 draft、优先已发布、拒绝重复 draft', () => {
  it('无匹配 tag → null', () => {
    expect(
      selectReleaseForTag({
        releases: [{ id: 1, tag_name: 'v1.0.0', draft: false }],
        tag: 'v9.9.9',
      }),
    ).toBeNull();
  });

  it('同时存在已发布与 draft 时优先返回已发布 Release', () => {
    const picked = selectReleaseForTag({
      releases: [
        { id: 10, tag_name: 'v9.9.9', draft: true },
        { id: 11, tag_name: 'v9.9.9', draft: false },
      ],
      tag: 'v9.9.9',
    });
    expect(picked.id).toBe(11);
    expect(picked.draft).toBe(false);
  });

  it('仅有单个 draft 时复用该 draft', () => {
    const picked = selectReleaseForTag({
      releases: [{ id: 42, tag_name: 'v9.9.9', draft: true }],
      tag: 'v9.9.9',
    });
    expect(picked.id).toBe(42);
    expect(picked.draft).toBe(true);
  });

  it('同一 tag 下有多个 draft 时抛错并列出全部重复 draft ID', () => {
    expect(() =>
      selectReleaseForTag({
        releases: [
          { id: 101, tag_name: 'v9.9.9', draft: true },
          { id: 202, tag_name: 'v9.9.9', draft: true },
        ],
        tag: 'v9.9.9',
      }),
    ).toThrow(/101.*202/);
  });
});

describe('decideUpdaterVersion —— 拒绝把旧清单发进新 Release', () => {
  it('一致时返回 tag', () => {
    expect(decideUpdaterVersion({ confVersion: '2.0.9', updaterVersion: 'v2.0.9' })).toBe('v2.0.9');
  });

  it('不一致即中止，文案指明下一步', () => {
    expect(() =>
      decideUpdaterVersion({ confVersion: '2.0.10', updaterVersion: 'v2.0.9' }),
    ).toThrow(/不一致/);
  });
});

describe('decideOriginManifest —— 远端清单签名校验与幂等跳过', () => {
  const makeManifest = (version, signature) => ({
    version,
    platforms: { 'windows-x86_64': { signature, url: 'https://x/y.exe' } },
  });

  it('远端无清单或仍是上一版本 → publish', () => {
    expect(
      decideOriginManifest({
        originUpdater: null,
        freshUpdater: makeManifest('v9.9.9', 'SIG'),
        tag: 'v9.9.9',
      }),
    ).toEqual({ action: 'publish' });
    expect(
      decideOriginManifest({
        originUpdater: makeManifest('v9.9.8', 'OLD'),
        freshUpdater: makeManifest('v9.9.9', 'SIG'),
        tag: 'v9.9.9',
      }),
    ).toEqual({ action: 'publish' });
  });

  it('远端已是本版本且签名一致 → skip', () => {
    expect(
      decideOriginManifest({
        originUpdater: makeManifest('v9.9.9', 'SIG'),
        freshUpdater: makeManifest('v9.9.9', 'SIG'),
        tag: 'v9.9.9',
      }),
    ).toEqual({ action: 'skip' });
  });

  it('远端已是本版本但签名不一致 → 中止', () => {
    expect(() =>
      decideOriginManifest({
        originUpdater: makeManifest('v9.9.9', 'OLD-SIG'),
        freshUpdater: makeManifest('v9.9.9', 'NEW-SIG'),
        tag: 'v9.9.9',
      }),
    ).toThrow(/签名与已发布清单不一致/);
  });
});

describe('decideTag —— 已发出的 tag 不被重写', () => {
  it('远端没有 tag → create', () => {
    expect(decideTag({ existingTagSha: null, updaterSha: 'abc' })).toEqual({ action: 'create' });
  });

  it('已存在且指向同一提交 → exists（幂等重跑不重复打 tag）', () => {
    expect(decideTag({ existingTagSha: 'abc', updaterSha: 'abc' })).toEqual({ action: 'exists' });
  });

  it('已存在但指向别的提交 → 中止，不挪 tag', () => {
    expect(() => decideTag({ existingTagSha: 'def', updaterSha: 'abc' })).toThrow(/tag 已存在/);
  });
});

describe('decideAssetUpload —— 同名资产按 digest 判定', () => {
  it('远端没有同名资产 → upload', () => {
    expect(
      decideAssetUpload({ existingAssets: [], assetName: 'x.exe', localDigest: 'sha256:aaa' }),
    ).toEqual({ action: 'upload' });
  });

  it('digest 一致 → skip（重跑不重复上传）', () => {
    expect(
      decideAssetUpload({
        existingAssets: [{ name: 'x.exe', digest: 'sha256:AAA' }],
        assetName: 'x.exe',
        localDigest: 'sha256:aaa',
      }),
    ).toEqual({ action: 'skip' });
  });

  it('digest 不一致 → 中止（同名资产不能覆盖）', () => {
    expect(() =>
      decideAssetUpload({
        existingAssets: [{ name: 'x.exe', digest: 'sha256:bbb' }],
        assetName: 'x.exe',
        localDigest: 'sha256:aaa',
      }),
    ).toThrow(/digest 不一致/);
  });
});

describe('evaluateLatest —— latest 必须指向本版本', () => {
  it('指向本版本 → ok', () => {
    const verdict = evaluateLatest({ latestTag: 'v9.9.9', tag: 'v9.9.9' });
    expect(verdict.ok).toBe(true);
    expect(verdict.match).toBe(true);
  });

  it('指向别的版本 / 不可得 → 不 ok，文案说明 Release 可能仍是 draft', () => {
    const verdict = evaluateLatest({ latestTag: 'v9.9.8', tag: 'v9.9.9' });
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain('draft');
    expect(evaluateLatest({ latestTag: '', tag: 'v9.9.9' }).ok).toBe(false);
  });
});

describe('summarizePublish —— 结构化终态', () => {
  const base = {
    version: '2.0.10',
    tag: 'v2.0.10',
    commitSha: 'abc1234def',
    releaseUrl: 'https://github.com/ID-VerNe/gallery-culling/releases/tag/v2.0.10',
    assetName: 'gallery-culling_2.0.10_x64-setup.exe',
    assetSize: 100,
    localDigest: 'sha256:AAA',
    remoteDigest: 'sha256:aaa',
    latestTag: 'v2.0.10',
  };

  it('全部对上 → status=PUBLISHED，且每个字段都是一行 key=value', () => {
    const text = summarizePublish(base);
    expect(text).toContain('version=v2.0.10');
    expect(text).toContain('tag=v2.0.10 -> abc1234');
    expect(text).toContain(`release=${base.releaseUrl}`);
    expect(text).toContain('digest=sha256:aaa match=yes');
    expect(text).toContain('latest=v2.0.10 match=yes');
    expect(text).toContain('status=PUBLISHED');
  });

  it('digest 或 latest 任意一项不符 → status=FAILED（不伪装成功）', () => {
    expect(summarizePublish({ ...base, remoteDigest: 'sha256:bbb' })).toContain('status=FAILED');
    expect(summarizePublish({ ...base, latestTag: 'v2.0.9' })).toContain('status=FAILED');
  });

  it('空事实（什么都没发生）不能打印成 PUBLISHED', () => {
    expect(summarizePublish({})).toContain('status=FAILED');
  });

  it('失败路径由调用方显式传 status=FAILED，不被派生值翻绿', () => {
    expect(summarizePublish({ ...base, status: 'FAILED' })).toContain('status=FAILED');
  });
});

describe('main —— 默认模式不碰 git / gh', () => {
  it('只跑 e2e 与签名构建，updater.json 照常落盘', async () => {
    const { rootDir } = makeReleaseFixture();
    try {
      const { exec, calls } = stubExec();
      await main({ rootDir, exec, env: {} });
      expect(calls.map((c) => [c.file, c.args])).toEqual([
        ['npm', E2E_UI_ARGS],
        ['npm', TAURI_BUILD_ARGS],
      ]);
      expect(fs.existsSync(path.join(rootDir, 'updater.json'))).toBe(true);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('decidePublishBranch —— 只允许在 master 发版', () => {
  it('master → 放行', () => {
    expect(decidePublishBranch({ currentBranch: 'master' })).toEqual({ action: 'ok' });
  });

  it('别的分支 → 中止（tag 会打在 HEAD，清单却进不了 master）', () => {
    expect(() => decidePublishBranch({ currentBranch: 'feat/x' })).toThrow(/只允许在 master/);
    expect(() => decidePublishBranch({ currentBranch: '' })).toThrow(/游离 HEAD/);
  });
});

describe('stabilizePubDate —— 重跑不再造新提交', () => {
  const platforms = { 'windows-x86_64': { signature: 'SIG', url: 'https://x/y.exe' } };

  it('除 pub_date 外完全一致 → 沿用旧 pub_date（否则每次重跑都会新提交、tag 对不上 HEAD）', () => {
    const previous = { version: 'v9.9.9', notes: 'n', pub_date: '2026-01-01T00:00:00.000Z', platforms };
    const next = { version: 'v9.9.9', notes: 'n', pub_date: '2026-02-02T00:00:00.000Z', platforms };
    expect(stabilizePubDate({ previous, next }).pub_date).toBe('2026-01-01T00:00:00.000Z');
  });

  it('签名或版本变了 → 用新的 pub_date', () => {
    const previous = { version: 'v9.9.9', notes: 'n', pub_date: '2026-01-01T00:00:00.000Z', platforms };
    const changed = {
      ...previous,
      platforms: { 'windows-x86_64': { ...platforms['windows-x86_64'], signature: 'NEW' } },
    };
    const next = { ...changed, pub_date: '2026-02-02T00:00:00.000Z' };
    expect(stabilizePubDate({ previous, next }).pub_date).toBe('2026-02-02T00:00:00.000Z');
  });

  it('没有旧清单 → 原样返回', () => {
    const next = { version: 'v9.9.9', pub_date: '2026-02-02T00:00:00.000Z' };
    expect(stabilizePubDate({ previous: null, next })).toBe(next);
  });
});

describe('main —— --publish 全链', () => {
  it('严格顺序：tag → 建 draft Release → 按 releaseId 传 NSIS 资产 → 发布 → 复核 → 最后提交并 push updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({ setupExe });
      await main({ rootDir, exec, env: { RELEASE_NOTES: '本次发版说明' }, argv: ['--publish'] });

      // 所有 git / gh 调用必须显式 shell: false
      for (const call of calls) {
        if (call.file === 'git' || call.file === 'gh') {
          expect(call.opts.shell).toBe(false);
        }
      }

      const tagIdx = findCallIndex(calls, 'git', ['tag', '-a', 'v9.9.9', '-m', 'v9.9.9', 'abc1234567']);
      const pushTagIdx = findCallIndex(calls, 'git', ['push', 'origin', 'v9.9.9']);
      const listReleasesIdx = findCallIndex(calls, 'gh', [
        'api',
        '--paginate',
        '--slurp',
        'repos/ID-VerNe/gallery-culling/releases?per_page=100',
      ]);
      const createReleaseIdx = calls.findIndex(
        (c) => c.file === 'gh' && c.args[0] === 'api' && c.args[2] === 'POST' && c.args[3] === 'repos/ID-VerNe/gallery-culling/releases',
      );
      const uploadIdx = findCallIndex(calls, 'gh', [
        'api',
        '-X',
        'POST',
        `https://uploads.github.com/repos/ID-VerNe/gallery-culling/releases/7/assets?name=${encodeURIComponent(path.basename(setupExe))}`,
        '-H',
        'Content-Type: application/octet-stream',
        '--input',
        setupExe,
      ]);
      const publishIdx = findCallIndex(calls, 'gh', [
        'api',
        '-X',
        'PATCH',
        'repos/ID-VerNe/gallery-culling/releases/7',
        '-F',
        'draft=false',
      ]);
      const latestIdx = findCallIndex(calls, 'gh', [
        'api',
        'repos/ID-VerNe/gallery-culling/releases/latest',
        '--jq',
        '.tag_name',
      ]);
      const addIdx = findCallIndex(calls, 'git', ['add', '--', 'updater.json']);
      const commitIdx = findCallIndex(calls, 'git', [
        'commit',
        '-m',
        'chore(release): 更新 updater.json 至 v9.9.9',
        '--',
        'updater.json',
      ]);
      const pushMasterIdx = findCallIndex(calls, 'git', ['push', 'origin', 'master']);
      const verifyOriginMasterIdx = findCallIndex(calls, 'git', ['rev-parse', 'origin/master']);

      expect(tagIdx).toBeGreaterThan(-1);
      expect(pushTagIdx).toBeGreaterThan(tagIdx);
      expect(listReleasesIdx).toBeGreaterThan(pushTagIdx);
      expect(createReleaseIdx).toBeGreaterThan(listReleasesIdx);
      expect(uploadIdx).toBeGreaterThan(createReleaseIdx);
      expect(publishIdx).toBeGreaterThan(uploadIdx);
      expect(latestIdx).toBeGreaterThan(publishIdx);
      expect(addIdx).toBeGreaterThan(latestIdx);
      expect(commitIdx).toBeGreaterThan(addIdx);
      expect(pushMasterIdx).toBeGreaterThan(commitIdx);
      expect(verifyOriginMasterIdx).toBeGreaterThan(pushMasterIdx);

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=PUBLISHED');
      expect(text).toContain('tag=v9.9.9 -> abc1234');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('路径含空格与 %TEMP% 时原样作为参数元素传入，不经 shell 展开', async () => {
    const { rootDir, setupExe } = makeReleaseFixture({ dirPrefix: 'release %TEMP% space ' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({ setupExe });
      await main({ rootDir, exec, env: { RELEASE_NOTES: 'notes' }, argv: ['--publish'] });

      const uploadCall = calls.find(
        (c) => c.file === 'gh' && c.args[2] === 'POST' && c.args[3]?.includes('/assets?name='),
      );
      expect(uploadCall).toBeTruthy();
      expect(uploadCall.opts.shell).toBe(false);
      expect(uploadCall.args).toContain('--input');
      expect(uploadCall.args[uploadCall.args.indexOf('--input') + 1]).toBe(setupExe);
      expect(setupExe).toContain('%TEMP%');
      expect(setupExe).toContain(' ');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('非法 repo / releaseId / commitSha 在后续子进程前即中止', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // 非法 repo
      {
        const { exec, calls } = stubPublishExec({ setupExe, repo: 'bad repo/name' });
        await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(/非法仓库名/);
        expect(calls.some((c) => c.file === 'gh' && c.args[0] === 'api')).toBe(false);
      }
      // 非法 releaseId
      {
        const { exec, calls } = stubPublishExec({ setupExe, createdReleaseId: 'not-an-id' });
        await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(/非法 releaseId/);
        expect(calls.some((c) => c.file === 'gh' && c.args[3]?.includes('/assets?name='))).toBe(false);
      }
      // 非法 commitSha
      {
        const { exec, calls } = stubPublishExec({ setupExe, headSha: 'bad;sha' });
        await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(/非法 headSha/);
        expect(calls.some((c) => c.file === 'git' && c.args[0] === 'merge-base')).toBe(false);
      }
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('asset 失败后重跑：存在单个 draft 且无资产 → 复用该 draft ID（不建重复草稿）、按 ID 上传并发布', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        tagExists: true,
        tagSha: 'abc1234567',
        releaseExists: true,
        releaseDraft: true,
        releaseId: 99,
        assetPresent: false,
      });
      await main({ rootDir, exec, env: {}, argv: ['--publish'] });

      expect(
        calls.some(
          (c) => c.file === 'gh' && c.args[2] === 'POST' && c.args[3] === 'repos/ID-VerNe/gallery-culling/releases',
        ),
      ).toBe(false);
      expect(
        findCallIndex(calls, 'gh', [
          'api',
          '-X',
          'POST',
          `https://uploads.github.com/repos/ID-VerNe/gallery-culling/releases/99/assets?name=${encodeURIComponent(path.basename(setupExe))}`,
          '-H',
          'Content-Type: application/octet-stream',
          '--input',
          setupExe,
        ]),
      ).toBeGreaterThan(-1);
      expect(
        findCallIndex(calls, 'gh', [
          'api',
          '-X',
          'PATCH',
          'repos/ID-VerNe/gallery-culling/releases/99',
          '-F',
          'draft=false',
        ]),
      ).toBeGreaterThan(-1);

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=PUBLISHED');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('publish 失败后重跑：单个 draft 且已有同 digest 资产 → 复用 draft、跳过上传、直接 PATCH draft=false 并发布', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        tagExists: true,
        tagSha: 'abc1234567',
        releaseExists: true,
        releaseDraft: true,
        releaseId: 77,
        assetPresent: true,
      });
      await main({ rootDir, exec, env: {}, argv: ['--publish'] });

      expect(
        calls.some(
          (c) => c.file === 'gh' && c.args[2] === 'POST' && c.args[3] === 'repos/ID-VerNe/gallery-culling/releases',
        ),
      ).toBe(false);
      expect(calls.some((c) => c.file === 'gh' && c.args[3]?.includes('/assets?name='))).toBe(false);
      expect(
        findCallIndex(calls, 'gh', [
          'api',
          '-X',
          'PATCH',
          'repos/ID-VerNe/gallery-culling/releases/77',
          '-F',
          'draft=false',
        ]),
      ).toBeGreaterThan(-1);

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=PUBLISHED');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('存在重复 draft → 在 stage=release 中止并列出全部重复 draft ID，不做远端回滚也不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        tagExists: true,
        tagSha: 'abc1234567',
        releases: [
          { id: 101, tag_name: 'v9.9.9', draft: true, assets: [] },
          { id: 202, tag_name: 'v9.9.9', draft: true, assets: [] },
        ],
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /101.*202/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=release');
      expect(calls.some((c) => c.file === 'gh' && c.args[2] === 'POST')).toBe(false);
      expect(calls.some((c) => c.file === 'gh' && c.args[2] === 'PATCH')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('同一版本完整重跑：tag / Release / 资产 / origin/master 清单均已一致 → 全部跳过，仍报 PUBLISHED', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        dirty: false,
        tagExists: true,
        tagSha: 'abc1234567',
        releaseExists: true,
        releaseDraft: false,
        assetPresent: true,
        originUpdater: JSON.stringify({
          version: 'v9.9.9',
          notes: 'n',
          pub_date: '2026-01-01T00:00:00.000Z',
          platforms: { 'windows-x86_64': { signature: 'FAKE-SIG', url: 'https://x/y.exe' } },
        }),
      });
      await main({ rootDir, exec, env: {}, argv: ['--publish'] });

      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'tag' && c.args[1] === '-a')).toBe(false);
      expect(calls.some((c) => c.file === 'gh' && c.args[3]?.includes('/assets?name='))).toBe(false);
      expect(
        calls.some(
          (c) => c.file === 'gh' && c.args[2] === 'POST' && c.args[3] === 'repos/ID-VerNe/gallery-culling/releases',
        ),
      ).toBe(false);
      expect(calls.some((c) => c.file === 'gh' && c.args[2] === 'PATCH')).toBe(false);

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=PUBLISHED');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('半途失败后重跑：Release 与资产已就绪但 origin/master 仍是旧版 → 跳过已完成的 GitHub 步骤，复核后推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        dirty: true,
        tagExists: true,
        tagSha: 'abc1234567',
        releaseExists: true,
        releaseDraft: false,
        assetPresent: true,
      });
      await main({ rootDir, exec, env: {}, argv: ['--publish'] });

      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'tag' && c.args[1] === '-a')).toBe(false);
      expect(
        calls.some(
          (c) => c.file === 'gh' && c.args[2] === 'POST' && c.args[3] === 'repos/ID-VerNe/gallery-culling/releases',
        ),
      ).toBe(false);
      expect(calls.some((c) => c.file === 'gh' && c.args[3]?.includes('/assets?name='))).toBe(false);
      expect(calls.some((c) => c.file === 'gh' && c.args[2] === 'PATCH')).toBe(false);

      const latestIdx = findCallIndex(calls, 'gh', [
        'api',
        'repos/ID-VerNe/gallery-culling/releases/latest',
        '--jq',
        '.tag_name',
      ]);
      const pushMasterIdx = findCallIndex(calls, 'git', ['push', 'origin', 'master']);
      expect(latestIdx).toBeGreaterThan(-1);
      expect(pushMasterIdx).toBeGreaterThan(latestIdx);

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=PUBLISHED');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('HEAD 尚未推送到 origin/master → 在 stage=tag 中止，不打 tag、不发 gh、不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        ancestorFails: true,
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /尚未存在于 origin\/master/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=tag');
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'tag' && c.args[1] === '-a')).toBe(false);
      expect(calls.some((c) => c.file === 'gh')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('tag 已存在但 origin/master 不含该提交 → 中止，打印 status=FAILED stage=tag，且一个 gh 命令都不发', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        tagExists: true,
        tagSha: 'abc1234567',
        ancestorFails: true,
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /origin\/master 不含该提交/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=tag');
      expect(calls.some((c) => c.file === 'gh')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('origin/master 已发布本版本但重建签名不一致 → 在 stage=manifest 中止，不打 tag、不发 gh、不 push', async () => {
    const existingUpdater = {
      version: 'v9.9.9',
      notes: 'n',
      pub_date: '2026-01-01T00:00:00.000Z',
      platforms: { 'windows-x86_64': { signature: 'OLD-SIG', url: 'https://x/y.exe' } },
    };
    const { rootDir, setupExe } = makeReleaseFixture({ existingUpdater });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        tagExists: true,
        tagSha: 'abc1234567',
        dirty: true,
        originUpdater: JSON.stringify(existingUpdater),
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /签名与已发布清单不一致/,
      );

      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'tag')).toBe(false);
      expect(calls.some((c) => c.file === 'gh')).toBe(false);

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('stage=manifest');
      expect(text).toContain('status=FAILED');
      expect(text).not.toContain('status=PUBLISHED');
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('同一 fixture 连跑两次（--publish）：updater.json 逐字节相同（pub_date 不被刷新）', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec } = stubPublishExec({ setupExe });
      await main({ rootDir, exec, env: {}, argv: ['--publish'] });
      const first = fs.readFileSync(path.join(rootDir, 'updater.json'), 'utf8');
      await main({ rootDir, exec, env: {}, argv: ['--publish'] });
      const second = fs.readFileSync(path.join(rootDir, 'updater.json'), 'utf8');
      expect(second).toBe(first);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('不在 master 分支 → 在 stage=branch 中止，不打 tag 也不碰任何 gh', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({ setupExe, branch: 'feat/83-release-publish' });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /只允许在 master/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('stage=branch');
      expect(calls.some((c) => c.file === 'gh')).toBe(false);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'tag')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('gh 探测报的错误（如鉴权）必须原样抛出，且不推 updater.json 到 master', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        ghProbeError: new Error('HTTP 401: Bad credentials'),
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /Bad credentials/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=release');
      expect(calls.some((c) => c.file === 'gh' && c.args[2] === 'POST')).toBe(false);
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('release 创建失败 → status=FAILED stage=release，且不提交不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        ghCreateError: new Error('HTTP 500: Internal Server Error'),
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /Internal Server Error/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=release');
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('asset 上传失败 → status=FAILED stage=asset，且不提交不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        uploadError: new Error('network timeout during upload'),
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /network timeout/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=asset');
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('Release 已有同名资产但重建产物 digest 不一致 → stage=asset 中止，不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        tagExists: true,
        tagSha: 'abc1234567',
        releaseExists: true,
        releaseDraft: false,
        assetPresent: true,
        existingAssetDigest: 'sha256:0000000000000000',
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /digest 不一致/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=asset');
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('publish（draft=false）失败 → status=FAILED stage=publish，且不提交不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({
        setupExe,
        publishError: new Error('HTTP 502: Bad Gateway'),
      });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /Bad Gateway/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=publish');
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('verify 阶段 releases/latest 不匹配 → status=FAILED stage=verify，且不提交不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({ setupExe, latestTag: 'v9.9.8' });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /releases\/latest 指向 v9\.9\.8/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=verify');
      expect(text).not.toContain('status=PUBLISHED');
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('远端资产 digest 与本地不一致 → 中止，不报 PUBLISHED，且不推 updater.json', async () => {
    const { rootDir, setupExe } = makeReleaseFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { exec, calls } = stubPublishExec({ setupExe, finalDigest: 'sha256:deadbeef' });
      await expect(main({ rootDir, exec, env: {}, argv: ['--publish'] })).rejects.toThrow(
        /不能确认用户装到的是同一份安装包/,
      );

      const text = log.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(text).toContain('status=FAILED');
      expect(text).toContain('stage=verify');
      expect(text).not.toContain('status=PUBLISHED');
      expect(findCallIndex(calls, 'git', ['add', '--', 'updater.json'])).toBe(-1);
      expect(calls.some((c) => c.file === 'git' && c.args[0] === 'commit')).toBe(false);
      expect(findCallIndex(calls, 'git', ['push', 'origin', 'master'])).toBe(-1);
    } finally {
      log.mockRestore();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('直接调用 publishRelease 传入非法 version → 在任何子进程前即中止', () => {
    const { exec, calls } = stubExec();
    expect(() => publishRelease({ exec, version: 'bad version' })).toThrow(/非法版本号/);
    expect(calls).toEqual([]);
  });
});

describe('resolveSigningKey —— CI env 私钥优先、本地 updater.key 兜底（issue #314）', () => {
  function makeKeyDir({ withFile = true } = {}) {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-key-'));
    if (withFile) fs.writeFileSync(path.join(rootDir, 'updater.key'), 'FILE-KEY', 'utf8');
    return rootDir;
  }

  it('env 非空即用 env（即使本地也有 updater.key）', () => {
    const rootDir = makeKeyDir();
    try {
      expect(resolveSigningKey({ rootDir, env: { [SIGNING_KEY_ENV]: 'ENV-KEY' } })).toEqual({
        key: 'ENV-KEY',
        source: 'env',
      });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('env 缺省或只有空白时回退本地 updater.key', () => {
    const rootDir = makeKeyDir();
    try {
      expect(resolveSigningKey({ rootDir, env: {} })).toEqual({ key: 'FILE-KEY', source: 'file' });
      expect(resolveSigningKey({ rootDir, env: { [SIGNING_KEY_ENV]: '   ' } })).toEqual({
        key: 'FILE-KEY',
        source: 'file',
      });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('两者都没有 → missing + 空串，不抛错', () => {
    const rootDir = makeKeyDir({ withFile: false });
    try {
      expect(resolveSigningKey({ rootDir, env: {} })).toEqual({ key: '', source: 'missing' });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('validateTagRelease —— CI tag 名与版本、master HEAD 必须一致（issue #314）', () => {
  const sha = 'abc1234567890abc1234567890abc1234567890a';

  it('tag = v<version> 且指向 HEAD → 通过', () => {
    expect(
      validateTagRelease({ tag: 'v2.0.20', version: '2.0.20', tagSha: sha, headSha: sha }),
    ).toEqual({ ok: true, tag: 'v2.0.20' });
  });

  it('tag 与 tauri.conf.json 版本不一致 → 中止并提示先 bump 版本', () => {
    expect(() =>
      validateTagRelease({ tag: 'v2.0.21', version: '2.0.20', tagSha: sha, headSha: sha }),
    ).toThrow(/不一致/);
    expect(() =>
      validateTagRelease({ tag: 'v2.0.21', version: '2.0.20', tagSha: sha, headSha: sha }),
    ).toThrow(/bump/);
  });

  it('tag 不指向 master HEAD 或读不到 SHA → 中止', () => {
    expect(() =>
      validateTagRelease({
        tag: 'v2.0.20',
        version: '2.0.20',
        tagSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        headSha: sha,
      }),
    ).toThrow(/master HEAD/);
    expect(() =>
      validateTagRelease({ tag: 'v2.0.20', version: '2.0.20', tagSha: '', headSha: sha }),
    ).toThrow(/master HEAD/);
  });
});

describe('assertCiTagRelease —— 仅 GitHub Actions tag 推送触发校验（issue #314）', () => {
  const ciTagEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: 'v9.9.9',
  };
  const sha = 'abc1234567890abc1234567890abc1234567890a';

  it('非 Actions 或非 tag（workflow_dispatch 分支）跳过，不发任何 git 调用', () => {
    const calls = [];
    const exec = (...args) => {
      calls.push(args);
      return '';
    };
    expect(assertCiTagRelease({ rootDir: '.', exec, env: {}, version: '9.9.9' }).skipped).toBe(
      true,
    );
    expect(
      assertCiTagRelease({
        rootDir: '.',
        exec,
        env: { ...ciTagEnv, GITHUB_REF_TYPE: 'branch' },
        version: '9.9.9',
      }).skipped,
    ).toBe(true);
    expect(calls).toEqual([]);
  });

  it('Actions tag 推送：比 refs/tags/<tag>^{commit} 与 HEAD，一致则通过', () => {
    const calls = [];
    const exec = (file, args, opts) => {
      calls.push({ file, args, opts });
      return `${sha}\n`;
    };
    const result = assertCiTagRelease({
      rootDir: 'C:/repo',
      exec,
      env: ciTagEnv,
      version: '9.9.9',
    });
    expect(result).toEqual({ skipped: false, tag: 'v9.9.9', sha });
    expect(calls.map((c) => [c.file, c.args])).toEqual([
      ['git', ['rev-parse', 'refs/tags/v9.9.9^{commit}']],
      ['git', ['rev-parse', 'HEAD']],
    ]);
    expect(calls.every((c) => c.opts.shell === false)).toBe(true);
  });

  it('tag 指向别的提交 → 抛错，不静默放行', () => {
    let n = 0;
    const exec = () => (n++ === 0 ? 'deadbeef0000\n' : `${sha}\n`);
    expect(() =>
      assertCiTagRelease({ rootDir: 'C:/repo', exec, env: ciTagEnv, version: '9.9.9' }),
    ).toThrow(/master HEAD/);
  });
});

describe('main —— 签名私钥 env 透传与 CI tag 前置校验（issue #314）', () => {
  function findTauriBuild(calls) {
    return calls.find(
      (c) => c.file === 'npm' && Array.isArray(c.args) && c.args[1] === 'tauri' && c.args[2] === 'build',
    );
  }

  it('干净检出（无 updater.key）时把 env 私钥/密码透传给 tauri build，不再被空串覆盖', async () => {
    const { rootDir } = makeReleaseFixture();
    try {
      fs.rmSync(path.join(rootDir, 'updater.key'), { force: true });
      const { exec, calls } = stubExec();
      await main({
        rootDir,
        exec,
        env: {
          [SIGNING_KEY_ENV]: 'CI-ENV-KEY',
          [SIGNING_KEY_PASSWORD_ENV]: 'CI-PASSWORD',
        },
      });
      const build = findTauriBuild(calls);
      expect(build).toBeTruthy();
      expect(build.opts.env[SIGNING_KEY_ENV]).toBe('CI-ENV-KEY');
      expect(build.opts.env[SIGNING_KEY_PASSWORD_ENV]).toBe('CI-PASSWORD');
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('本地无 env 时仍读取 updater.key（密码缺省为空串）', async () => {
    const { rootDir } = makeReleaseFixture();
    try {
      const { exec, calls } = stubExec();
      await main({ rootDir, exec, env: {} });
      const build = findTauriBuild(calls);
      expect(build).toBeTruthy();
      expect(build.opts.env[SIGNING_KEY_ENV]).toBe('FAKE-KEY');
      expect(build.opts.env[SIGNING_KEY_PASSWORD_ENV]).toBe('');
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('CI tag 指向非 HEAD 提交 → 在 e2e 与构建之前中止', async () => {
    const { rootDir } = makeReleaseFixture();
    try {
      const calls = [];
      const exec = (file, args) => {
        calls.push({ file, args });
        if (file === 'git') {
          return args[1] === 'HEAD'
            ? 'abc1234567890abc1234567890abc1234567890a\n'
            : 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n';
        }
        return '';
      };
      await expect(
        main({
          rootDir,
          exec,
          env: {
            GITHUB_ACTIONS: 'true',
            GITHUB_REF_TYPE: 'tag',
            GITHUB_REF_NAME: 'v9.9.9',
          },
        }),
      ).rejects.toThrow(/master HEAD/);
      expect(calls.some((c) => c.file === 'npm')).toBe(false);
      expect(fs.existsSync(path.join(rootDir, 'updater.json'))).toBe(false);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('release workflow —— 自动发版契约（issue #314 / #328）', () => {
  const workflowPath = path.join(process.cwd(), '.github', 'workflows', 'release.yml');

  it('存在且由 push master + workflow_dispatch 触发，并具备写权限', () => {
    expect(fs.existsSync(workflowPath)).toBe(true);
    const yml = fs.readFileSync(workflowPath, 'utf8');
    expect(yml).toMatch(/on:\s*\n\s*push:\s*\n\s*branches:\s*\[\s*master\s*\]/);
    expect(yml).toMatch(/workflow_dispatch:/);
    expect(yml).toMatch(/permissions:\s*\n\s*contents:\s*write/);
    // issue #328：不再要求手工 bump 后再推 tag 触发。
    expect(yml).not.toMatch(/push:\s*\n\s*tags:/);
    expect(yml).not.toMatch(/\n\s*-\s*'v\*'/);
    expect(yml).not.toMatch(/schedule:/);
  });

  it('检出 master（避开 detached HEAD）+ 传入 secret 私钥 + 走 release.mjs --publish', () => {
    const yml = fs.readFileSync(workflowPath, 'utf8');
    expect(yml).toMatch(/ref:\s*master/);
    expect(yml).toMatch(/fetch-depth:\s*0/);
    expect(yml).toMatch(/fetch-tags:\s*true/);
    expect(yml).toMatch(/TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
    expect(yml).toMatch(/node scripts\/release\.mjs --publish/);
    expect(yml).toMatch(/dry_run/);
    // 不允许在 CI 里跳过真窗口 e2e 闸门。
    expect(yml).not.toMatch(/SKIP_E2E/);
  });

  it('构建前调用 release-version.mjs 计算并写入 UTC+8 时间戳版本', () => {
    const yml = fs.readFileSync(workflowPath, 'utf8');
    expect(yml).toMatch(/node scripts\/release-version\.mjs --apply --github-output \$env:GITHUB_OUTPUT/);
    // 发版说明不再依赖预置 tag 注解；dispatch notes 之外从上次 tag 以来的提交生成。
    expect(yml).not.toMatch(/不照抄 abdm-rs 的时间戳版本/);
  });
});

describe('tauri 打包目标契约（issue #330）', () => {
  it('bundle.targets 仅 NSIS——MSI/WiX 的版本 major 上限 255，时间戳年份 2026 会直接打挂发版', () => {
    const confPath = path.join(process.cwd(), 'src-tauri', 'tauri.conf.json');
    const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
    expect(conf.bundle.targets).toEqual(['nsis']);
  });
});
