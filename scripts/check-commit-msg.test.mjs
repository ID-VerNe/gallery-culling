/**
 * `scripts/check-commit-msg.mjs` 的单测与真实 git 仓库集成测试。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  main,
  parseGitLog,
  validateCommitMessage,
  validateCommits,
} from './check-commit-msg.mjs';

describe('validateCommitMessage —— 与 .githooks/commit-msg 同口径', () => {
  it('合法的 type(scope): 摘要与无 scope 形式通过', () => {
    expect(validateCommitMessage('feat(hooks): 自动激活本地钩子\n\n- 补充说明')).toEqual([]);
    expect(validateCommitMessage('fix: 修复边界问题')).toEqual([]);
    expect(validateCommitMessage('ci(gates): 接入提交文案门禁')).toEqual([]);
  });

  it('Merge / Revert / fixup! / squash! 首行豁免', () => {
    expect(validateCommitMessage("Merge pull request #123 from org/branch")).toEqual([]);
    expect(validateCommitMessage('Revert "feat(hooks): 自动激活"')).toEqual([]);
    expect(validateCommitMessage('fixup! feat(hooks): 自动激活')).toEqual([]);
    expect(validateCommitMessage('squash! feat(hooks): 自动激活')).toEqual([]);
  });

  it('非法首行判红', () => {
    expect(validateCommitMessage('update hooks')).toHaveLength(1);
    expect(validateCommitMessage('wip')).toHaveLength(1);
    expect(validateCommitMessage('FEAT(hooks): 大写 type 不允许')).toHaveLength(1);
    expect(validateCommitMessage('feat(BadScope): scope 含大写不允许')).toHaveLength(1);
    expect(validateCommitMessage('feat(hooks):')).toHaveLength(1);
  });

  it('包含 Co-Authored-By: 行判红（大小写不敏感）', () => {
    const withTrailer = validateCommitMessage(
      'feat(hooks): 自动激活\n\nCo-Authored-By: Bot <bot@example.com>',
    );
    expect(withTrailer).toHaveLength(1);
    expect(withTrailer[0]).toContain('Co-Authored-By:');

    const lowercase = validateCommitMessage(
      'fix(hooks): 修正退出码\n\nco-authored-by: someone <a@b.c>',
    );
    expect(lowercase).toHaveLength(1);
    expect(lowercase[0]).toContain('Co-Authored-By:');
  });

  it('同时违反首行与 Co-Authored-By: 时两条都报出', () => {
    const problems = validateCommitMessage('bad subject\n\nCo-Authored-By: A <a@b.c>');
    expect(problems).toHaveLength(2);
  });
});

describe('parseGitLog / validateCommits', () => {
  it('解析多条含多行正文的记录', () => {
    const raw =
      '\x1eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x00feat(a): 第一条\n\n正文\n' +
      '\x1ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x00bad commit\n';
    const commits = parseGitLog(raw);
    expect(commits).toHaveLength(2);
    expect(commits[0].sha).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(commits[1].sha).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    const violations = validateCommits(commits);
    expect(violations).toHaveLength(1);
    expect(violations[0].sha).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  });
});

describe('main —— 真实 git 仓库与上下文分支', () => {
  const runQuiet = (argv, env = {}, cwd = undefined) => {
    const out = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (line) => out.push(String(line));
    console.error = (line) => out.push(String(line));
    try {
      const rc = main(['node', 'scripts/check-commit-msg.mjs', ...argv], env, cwd);
      return { rc, output: out.join('\n') };
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  };

  const makeRepo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-commit-msg-'));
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
    writeFileSync(join(dir, 'a.txt'), 'base\n');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'chore(init): 初始提交']);
    const baseSha = git(['rev-parse', 'HEAD']);
    return { dir, git, baseSha };
  };

  it('无 base 且非 pull_request 事件 → SKIP 通过', () => {
    const { rc, output } = runQuiet([], {});
    expect(rc).toBe(0);
    expect(output).toContain('SKIP');
  });

  it('pull_request 事件却缺 PR_BASE_SHA → fail-closed', () => {
    const { rc, output } = runQuiet([], { GATE_CHANGE_REVIEW_EVENT: 'pull_request' });
    expect(rc).toBe(1);
    expect(output).toContain('fail-closed');
  });

  it('全零 base（新建分支 push）→ SKIP 通过', () => {
    const { rc, output } = runQuiet([], {
      PR_BASE_SHA: '0000000000000000000000000000000000000000',
    });
    expect(rc).toBe(0);
    expect(output).toContain('SKIP');
  });

  it('非法 base ref → fail-closed', () => {
    const { dir } = makeRepo();
    try {
      const { rc, output } = runQuiet(['--base', 'nonexistent-ref-xyz'], {}, dir);
      expect(rc).toBe(1);
      expect(output).toContain('无法读取');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PR 区间内全部提交合法（含 Merge 豁免）→ 通过', () => {
    const { dir, git, baseSha } = makeRepo();
    try {
      writeFileSync(join(dir, 'a.txt'), 'v2\n');
      git(['add', 'a.txt']);
      git(['commit', '-m', 'feat(hooks): 自动激活钩子']);

      writeFileSync(join(dir, 'a.txt'), 'v3\n');
      git(['add', 'a.txt']);
      git(['commit', '-m', 'Merge branch master into feature']);

      const { rc, output } = runQuiet([], { PR_BASE_SHA: baseSha }, dir);
      expect(rc).toBe(0);
      expect(output).toContain('PASS');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PR 区间内存在非法首行提交 → 失败', () => {
    const { dir, git, baseSha } = makeRepo();
    try {
      writeFileSync(join(dir, 'a.txt'), 'v2\n');
      git(['add', 'a.txt']);
      git(['commit', '-m', 'feat(hooks): 合法提交']);

      writeFileSync(join(dir, 'a.txt'), 'v3\n');
      git(['add', 'a.txt']);
      git(['commit', '-m', 'invalid commit subject']);

      const { rc, output } = runQuiet([], { PR_BASE_SHA: baseSha }, dir);
      expect(rc).toBe(1);
      expect(output).toContain('invalid commit subject');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PR 区间内存在 Co-Authored-By: 尾注 → 失败', () => {
    const { dir, git, baseSha } = makeRepo();
    try {
      writeFileSync(join(dir, 'a.txt'), 'v2\n');
      git(['add', 'a.txt']);
      git(['commit', '-m', 'fix(hooks): 合法首行\n\nCo-Authored-By: Helper <h@example.com>']);

      const { rc, output } = runQuiet([], { PR_BASE_SHA: baseSha }, dir);
      expect(rc).toBe(1);
      expect(output).toContain('Co-Authored-By:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
