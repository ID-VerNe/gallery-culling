/**
 * 时间戳版本号脚本测试（issue #328）。
 *
 * 锁住四件事：UTC+8 生成去前导零的 `yyyy.MMdd.HHmm`（严格 semver 且三段 ≤ 65535）、
 * 同分钟 tag 冲突按分钟推进、四处版本文件同步写入、CLI 的 `--apply --github-output` 行为。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatTimestampVersion,
  isValidTimestampVersion,
  parseReleaseVersionArgs,
  resolveNextReleaseVersion,
  rewriteVersionFiles,
  runCli,
  selectNextTimestampVersion,
} from './release-version.mjs';
import { validateVersion } from './release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT = path.join(__dirname, 'release-version.mjs');

function makeFixtureRoot({ pkgEol = '\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-release-version-'));
  fs.mkdirSync(path.join(root, 'src-tauri'), { recursive: true });
  const files = {
    pkg: {
      name: 'demo',
      version: '2.0.21',
      scripts: { build: 'echo ok' },
      dependencies: { react: '^19.0.0' },
    },
    lock: {
      name: 'demo',
      version: '2.0.21',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'demo', version: '2.0.21', dependencies: { react: '^19.0.0' } },
        'node_modules/react': { version: '19.1.0' },
      },
    },
    tauri: { productName: 'demo', version: '2.0.21', build: {} },
  };
  const toText = (obj, eol) => JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol;
  fs.writeFileSync(path.join(root, 'package.json'), toText(files.pkg, pkgEol), 'utf8');
  fs.writeFileSync(path.join(root, 'package-lock.json'), toText(files.lock, '\n'), 'utf8');
  fs.writeFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), toText(files.tauri, '\n'), 'utf8');
  return { root, files };
}

describe('formatTimestampVersion —— UTC+8 的 yyyy.MMdd.HHmm（去前导零）', () => {
  it('UTC 时间转成 UTC+8 的版本号', () => {
    expect(formatTimestampVersion(new Date('2026-12-29T04:05:00Z'))).toBe('2026.1229.1205');
    expect(formatTimestampVersion(new Date('2026-12-29T03:05:00Z'))).toBe('2026.1229.1105');
  });

  it('日期与时刻的前导零都被去掉，仍可按整数还原', () => {
    // CST 2026-01-05 09:05 → 1 月 5 日 / 09:05
    expect(formatTimestampVersion(new Date('2026-01-05T01:05:00Z'))).toBe('2026.105.905');
    // CST 2026-01-06 00:05 → patch 是 5，不是 0005
    expect(formatTimestampVersion(new Date('2026-01-05T16:05:00Z'))).toBe('2026.106.5');
    // CST 2026-01-01 00:00 → patch 是 0
    expect(formatTimestampVersion(new Date('2025-12-31T16:00:00Z'))).toBe('2026.101.0');
  });

  it('跨日、跨月、跨年都按 UTC+8 计算', () => {
    expect(formatTimestampVersion(new Date('2026-12-31T15:59:00Z'))).toBe('2026.1231.2359');
    expect(formatTimestampVersion(new Date('2026-12-31T16:00:00Z'))).toBe('2027.101.0');
    expect(formatTimestampVersion(new Date('2026-02-28T16:00:00Z'))).toBe('2026.301.0');
  });

  it('生成结果始终是严格 semver 且三段 ≤ 65535', () => {
    const samples = [
      new Date('2026-01-01T00:00:00Z'),
      new Date('2026-06-15T07:30:00Z'),
      new Date('2026-12-31T23:59:00Z'),
      new Date('2026-01-05T01:05:00Z'),
    ];
    for (const sample of samples) {
      const version = formatTimestampVersion(sample);
      expect(validateVersion(version)).toBe(version);
      expect(isValidTimestampVersion(version)).toBe(true);
      const [major, minor, patch] = version.split('.').map(Number);
      expect(major).toBeLessThanOrEqual(65535);
      expect(minor).toBeLessThanOrEqual(65535);
      expect(patch).toBeLessThanOrEqual(65535);
    }
  });

  it('拒绝无效时间与无效时区偏移', () => {
    expect(() => formatTimestampVersion(new Date('not-a-date'))).toThrow(/无效时间/);
    expect(() => formatTimestampVersion('2026-12-29', {})).toThrow(/无效时间/);
    expect(() => formatTimestampVersion(new Date(), { offsetHours: Number.NaN })).toThrow(/无效时区偏移/);
  });

  it('offsetHours 可覆写（0 表示按 UTC）', () => {
    expect(formatTimestampVersion(new Date('2026-12-29T04:05:00Z'), { offsetHours: 0 })).toBe('2026.1229.405');
  });
});

describe('isValidTimestampVersion —— 严格校验格式与日历合法性', () => {
  it('接受合法时间戳版本', () => {
    for (const version of ['2026.1229.1205', '2026.105.905', '2026.101.0', '2024.229.2359']) {
      expect(isValidTimestampVersion(version), version).toBe(true);
    }
  });

  it('拒绝非时间戳、前导零、越界日期/时刻与非法 semver', () => {
    const invalid = [
      '2.0.21',
      'v2026.1229.1205',
      '2026.1229.041205',
      '2026.1229.1205.0',
      '2026.1229',
      '2026.1229.2400',
      '2026.1229.1260',
      '2026.1301.1205',
      '2026.229.1205',
      '2026.1000.1205',
      '',
      null,
      undefined,
      202612291205,
    ];
    for (const version of invalid) {
      expect(isValidTimestampVersion(version), String(version)).toBe(false);
    }
    expect(isValidTimestampVersion('2026.1229.2359')).toBe(true);
  });
});

describe('selectNextTimestampVersion —— 同分钟 tag 冲突按分钟推进', () => {
  const now = new Date('2026-12-29T04:05:00Z'); // CST 12:05

  it('没有冲突时直接用当前分钟', () => {
    expect(selectNextTimestampVersion({ now, existingTags: [] })).toBe('2026.1229.1205');
    expect(selectNextTimestampVersion({ now, existingTags: ['v2.0.21'] })).toBe('2026.1229.1205');
  });

  it('同一分钟 tag 已存在时 +1 分钟，并连续跳过已占用分钟', () => {
    expect(selectNextTimestampVersion({ now, existingTags: ['v2026.1229.1205'] })).toBe('2026.1229.1206');
    expect(
      selectNextTimestampVersion({
        now,
        existingTags: ['v2026.1229.1205', 'v2026.1229.1206', 'v2026.1229.1207'],
      }),
    ).toBe('2026.1229.1208');
    // 不带 v 的裸版本也视为已占用，避免重复。
    expect(selectNextTimestampVersion({ now, existingTags: ['2026.1229.1205'] })).toBe('2026.1229.1206');
  });

  it('推进时正确跨小时、跨日、跨月', () => {
    expect(
      selectNextTimestampVersion({
        now: new Date('2026-12-29T04:59:00Z'), // CST 12:59
        existingTags: ['v2026.1229.1259'],
      }),
    ).toBe('2026.1229.1300');
    expect(
      selectNextTimestampVersion({
        now: new Date('2026-12-29T15:59:00Z'), // CST 23:59
        existingTags: ['v2026.1229.2359'],
      }),
    ).toBe('2026.1230.0');
    expect(
      selectNextTimestampVersion({
        now: new Date('2026-01-31T15:59:00Z'), // CST 1 月 31 日 23:59
        existingTags: ['v2026.131.2359'],
      }),
    ).toBe('2026.201.0');
  });

  it('拒绝非数组 existingTags 与无效时间', () => {
    expect(() => selectNextTimestampVersion({ now, existingTags: 'v2026.1229.1205' })).toThrow(/必须是数组/);
    expect(() => selectNextTimestampVersion({ now: new Date('bad'), existingTags: [] })).toThrow(/无效时间/);
  });
});

describe('resolveNextReleaseVersion —— 从 git tag 计算', () => {
  it('读取 v* tag 并避开已占用的时间戳', () => {
    const calls = [];
    const exec = (file, args, opts) => {
      calls.push({ file, args, opts });
      return 'v2.0.21\nv2026.1229.1205\n';
    };
    const version = resolveNextReleaseVersion({
      rootDir: 'C:/repo',
      now: new Date('2026-12-29T04:05:00Z'),
      exec,
    });
    expect(version).toBe('2026.1229.1206');
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('git');
    expect(calls[0].args).toEqual(['tag', '--list', 'v*']);
    expect(calls[0].opts.cwd).toBe('C:/repo');
  });
});

describe('rewriteVersionFiles —— 同步四处版本号并保留原格式', () => {
  it('四处版本同步更新，其他字段与 CRLF 换行保持不变', () => {
    const { root } = makeFixtureRoot({ pkgEol: '\r\n' });
    try {
      const result = rewriteVersionFiles({ rootDir: root, version: '2026.1229.1205' });
      expect(result.version).toBe('2026.1229.1205');

      const pkgText = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
      const lockText = fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8');
      const tauriText = fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8');
      expect(pkgText).toContain('"version": "2026.1229.1205"');
      expect(pkgText.replace(/\r\n/g, '')).not.toContain('\n');
      expect(pkgText.endsWith('\r\n')).toBe(true);

      const pkg = JSON.parse(pkgText);
      const lock = JSON.parse(lockText);
      const tauri = JSON.parse(tauriText);
      expect(pkg.version).toBe('2026.1229.1205');
      expect(pkg.scripts).toEqual({ build: 'echo ok' });
      expect(pkg.dependencies).toEqual({ react: '^19.0.0' });
      expect(lock.version).toBe('2026.1229.1205');
      expect(lock.packages[''].version).toBe('2026.1229.1205');
      expect(lock.packages['node_modules/react'].version).toBe('19.1.0');
      expect(tauri.version).toBe('2026.1229.1205');
      expect(tauri.productName).toBe('demo');
      expect(tauriText.endsWith('\n')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('拒绝非时间戳版本号，且不修改任何文件', () => {
    const { root } = makeFixtureRoot();
    try {
      const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
      expect(() => rewriteVersionFiles({ rootDir: root, version: '2.0.21' })).toThrow(/非法时间戳版本号/);
      expect(() => rewriteVersionFiles({ rootDir: root, version: '2026.1229.041205' })).toThrow(/非法时间戳版本号/);
      expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('任一文件缺字段时整体失败，不留下半写状态', () => {
    const { root } = makeFixtureRoot();
    try {
      const lockPath = path.join(root, 'package-lock.json');
      const badLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      delete badLock.packages[''].version;
      fs.writeFileSync(lockPath, JSON.stringify(badLock, null, 2) + '\n', 'utf8');
      const pkgBefore = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
      const tauriBefore = fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8');
      expect(() => rewriteVersionFiles({ rootDir: root, version: '2026.1229.1205' })).toThrow(/packages\[""\]\.version/);
      expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(pkgBefore);
      expect(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).toBe(tauriBefore);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('写后读回复核不一致时报警', () => {
    const { root } = makeFixtureRoot();
    try {
      const write = (filePath, text) => {
        // 故意让 package.json 写不进去（模拟半写），读回复核应拦截。
        if (filePath.endsWith('package.json')) return;
        fs.writeFileSync(filePath, text, 'utf8');
      };
      expect(() => rewriteVersionFiles({ rootDir: root, version: '2026.1229.1205', write })).toThrow(/写入后校验失败/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CLI 与参数解析', () => {
  it('parseReleaseVersionArgs 解析 --apply / --version / --github-output / --root，未知参数报错', () => {
    expect(
      parseReleaseVersionArgs(['--apply', '--version', '2026.1229.1205', '--github-output', 'out.txt', '--root', 'C:/tmp']),
    ).toEqual({
      apply: true,
      version: '2026.1229.1205',
      githubOutput: 'out.txt',
      rootDir: path.resolve('C:/tmp'),
    });
    expect(() => parseReleaseVersionArgs(['--unknown'])).toThrow(/未知参数/);
    expect(() => parseReleaseVersionArgs(['--version'])).toThrow(/缺少参数值/);
    expect(() => parseReleaseVersionArgs(['--github-output', '--apply'])).toThrow(/缺少文件路径/);
  });

  it('runCli --apply 写入四处版本并向 GITHUB_OUTPUT 追加 version/tag', () => {
    const { root } = makeFixtureRoot();
    try {
      const out = path.join(root, 'github-output.txt');
      fs.writeFileSync(out, 'existing=1\n', 'utf8');
      const result = runCli({
        argv: ['--root', root, '--apply', '--version', '2026.1229.1205', '--github-output', out],
      });
      expect(result).toEqual({ version: '2026.1229.1205', tag: 'v2026.1229.1205' });
      expect(fs.readFileSync(out, 'utf8')).toBe('existing=1\nversion=2026.1229.1205\ntag=v2026.1229.1205\n');
      expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version).toBe('2026.1229.1205');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('CLI 入口可执行且非法 --version 以非 0 退出', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--version', '2.0.21'], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toMatch(/非法时间戳版本号/);
  });
});

describe('仓库版本基线（issue #328）', () => {
  it('package.json / package-lock.json 两处 / tauri.conf.json 已切到一致的时间戳版本', () => {
    const repoRoot = path.join(__dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
    const tauri = JSON.parse(fs.readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'));
    expect(isValidTimestampVersion(pkg.version)).toBe(true);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
    expect(tauri.version).toBe(pkg.version);
  });
});