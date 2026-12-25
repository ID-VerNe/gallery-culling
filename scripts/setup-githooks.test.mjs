/**
 * `scripts/setup-githooks.mjs` 的单测与集成测试。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOOKS_PATH, isCI, setupGitHooks } from './setup-githooks.mjs';

describe('isCI', () => {
  it('CI=true / CI=1 / GITHUB_ACTIONS=true 识别为 CI', () => {
    expect(isCI({ CI: 'true' })).toBe(true);
    expect(isCI({ CI: '1' })).toBe(true);
    expect(isCI({ GITHUB_ACTIONS: 'true' })).toBe(true);
  });

  it('未设置、空串、CI=false、CI=0 识别为非 CI', () => {
    expect(isCI({})).toBe(false);
    expect(isCI({ CI: '' })).toBe(false);
    expect(isCI({ CI: 'false' })).toBe(false);
    expect(isCI({ CI: '0' })).toBe(false);
  });
});

describe('setupGitHooks —— 纯逻辑分支', () => {
  it('CI 环境下跳过且不调用 git', () => {
    const calls = [];
    const result = setupGitHooks({
      cwd: '/repo',
      env: { CI: 'true' },
      exists: () => true,
      runGit: (args) => {
        calls.push(args);
        return '';
      },
    });
    expect(result.status).toBe('skipped');
    expect(calls).toEqual([]);
  });

  it('缺少 .githooks 目录时跳过', () => {
    const calls = [];
    const result = setupGitHooks({
      cwd: '/repo',
      env: {},
      exists: () => false,
      runGit: (args) => {
        calls.push(args);
        return '';
      },
    });
    expect(result.status).toBe('skipped');
    expect(calls).toEqual([]);
  });

  it('非 git 工作区（git rev-parse 抛错或返回 false）时安全跳过', () => {
    const onError = setupGitHooks({
      cwd: '/not-a-repo',
      env: {},
      exists: () => true,
      runGit: () => {
        throw new Error('not a git repository');
      },
    });
    expect(onError.status).toBe('skipped');

    const onFalse = setupGitHooks({
      cwd: '/bare',
      env: {},
      exists: () => true,
      runGit: () => 'false',
    });
    expect(onFalse.status).toBe('skipped');
  });

  it('core.hooksPath 已为 .githooks 时保持不变', () => {
    const calls = [];
    const result = setupGitHooks({
      cwd: '/repo',
      env: {},
      exists: () => true,
      runGit: (args) => {
        calls.push(args);
        if (args[0] === 'rev-parse') return 'true';
        if (args[0] === 'config' && args[1] === '--get') return HOOKS_PATH;
        return '';
      },
    });
    expect(result.status).toBe('unchanged');
    expect(calls).toEqual([
      ['rev-parse', '--is-inside-work-tree'],
      ['config', '--get', 'core.hooksPath'],
    ]);
  });

  it('core.hooksPath 未配置或为其它值时设置为 .githooks', () => {
    const calls = [];
    const result = setupGitHooks({
      cwd: '/repo',
      env: {},
      exists: () => true,
      runGit: (args) => {
        calls.push(args);
        if (args[0] === 'rev-parse') return 'true';
        if (args[0] === 'config' && args[1] === '--get') {
          throw new Error('key not set');
        }
        return '';
      },
    });
    expect(result.status).toBe('configured');
    expect(calls).toEqual([
      ['rev-parse', '--is-inside-work-tree'],
      ['config', '--get', 'core.hooksPath'],
      ['config', 'core.hooksPath', HOOKS_PATH],
    ]);
  });
});

describe('setupGitHooks —— 真实 git 仓库集成', () => {
  it('在全新 git 仓库里自动设置 core.hooksPath=.githooks，且重复运行幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-githooks-repo-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      mkdirSync(join(dir, '.githooks'));

      const first = setupGitHooks({ cwd: dir, env: {} });
      expect(first.status).toBe('configured');

      const configured = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
      expect(configured).toBe('.githooks');

      const second = setupGitHooks({ cwd: dir, env: {} });
      expect(second.status).toBe('unchanged');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('在非 git 临时目录里安全跳过不报错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-githooks-nongit-'));
    try {
      mkdirSync(join(dir, '.githooks'));
      const result = setupGitHooks({ cwd: dir, env: {} });
      expect(result.status).toBe('skipped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
