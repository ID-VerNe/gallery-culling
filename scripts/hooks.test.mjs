/**
 * `.githooks/pre-push` 行为回归测试：
 *  1. 缺 node_modules 时 fail-closed（非 0 退出）并打印修法；
 *  2. SKIP_GATES=1 显式跳过时留痕并退出 0；
 *  3. 纯删除引用推送跳过 static + parity 并退出 0（即使没有 node_modules）；
 *  4. `git rev-list origin/master..HEAD` 失败时退出 2 并打印 parity 环境错误。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRE_PUSH_SRC = join(ROOT, '.githooks', 'pre-push');

/** 在 Windows（Git for Windows）与类 Unix 上解析可用的 POSIX sh。 */
function resolveSh() {
  if (process.platform !== 'win32') return 'sh';
  const candidates = [
    'C:\\Program Files\\Git\\bin\\sh.exe',
    'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
  ];
  try {
    const gitPath = execFileSync('where', ['git'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (gitPath) {
      const gitRoot = resolve(dirname(gitPath), '..');
      candidates.unshift(join(gitRoot, 'bin', 'sh.exe'), join(gitRoot, 'usr', 'bin', 'sh.exe'));
    }
  } catch {
    // ignore
  }
  return candidates.find((p) => existsSync(p)) ?? 'sh';
}

const SH = resolveSh();

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'pre-push-test-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init']);
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  copyFileSync(PRE_PUSH_SRC, join(dir, '.githooks', 'pre-push'));
  writeFileSync(join(dir, 'README.md'), 'temp\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'chore(init): 初始提交']);
  const sha = git(['rev-parse', 'HEAD']);
  return { dir, sha };
}

function runPrePush(cwd, { env = {}, stdin = '' } = {}) {
  const cleanEnv = { ...process.env, ...env };
  if (!('SKIP_GATES' in env)) delete cleanEnv.SKIP_GATES;
  if (!('SKIP_PARITY' in env)) delete cleanEnv.SKIP_PARITY;
  return spawnSync(SH, ['.githooks/pre-push', 'origin', 'https://example.invalid/repo.git'], {
    cwd,
    input: stdin,
    encoding: 'utf8',
    env: cleanEnv,
  });
}

describe('.githooks/pre-push —— fail-closed 与既有逃生口', () => {
  it('缺少 node_modules 时非 0 退出并给出 npm ci 与 SKIP_GATES=1 修法', () => {
    const { dir, sha } = makeTempRepo();
    try {
      const res = runPrePush(dir, {
        stdin: `refs/heads/feat ${sha} refs/heads/feat 0000000000000000000000000000000000000000\n`,
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('npm ci');
      expect(res.stderr).toContain('SKIP_GATES=1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('缺少 node_modules 但显式传 SKIP_GATES=1 时留痕并退出 0', () => {
    const { dir, sha } = makeTempRepo();
    try {
      const res = runPrePush(dir, {
        env: { SKIP_GATES: '1' },
        stdin: `refs/heads/feat ${sha} refs/heads/feat 0000000000000000000000000000000000000000\n`,
      });
      expect(res.status).toBe(0);
      expect(res.stderr).toContain('SKIP_GATES=1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('纯删除引用推送继续跳过 static + parity 并退出 0', () => {
    const { dir, sha } = makeTempRepo();
    try {
      const zero = '0000000000000000000000000000000000000000';
      const res = runPrePush(dir, {
        stdin: `(delete) ${zero} refs/heads/old ${sha}\n`,
      });
      expect(res.status).toBe(0);
      expect(res.stderr).toContain('只删除引用');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('git rev-list origin/master..HEAD 失败时退出码为 2 并打印 parity 环境错误', () => {
    const { dir, sha } = makeTempRepo();
    try {
      // 伪造 node_modules/.bin/tsc 与最小 scripts/run-gates.mjs，让 static 阶段快速通过，
      // 专门触发缺少 origin/master 时的 rev-list 失败分支。
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '.bin', 'tsc'), '');
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'run-gates.mjs'), 'process.exit(0);\n');

      const res = runPrePush(dir, {
        stdin: `refs/heads/feat ${sha} refs/heads/feat 0000000000000000000000000000000000000000\n`,
      });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('parity 环境问题（退出 2）');
      expect(res.stderr).toContain('git fetch origin master');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
