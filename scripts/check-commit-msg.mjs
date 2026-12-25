/**
 * 提交文案门禁（CI static 分片）：与 `.githooks/commit-msg` 保持同口径校验。
 *
 * 防什么：本地未激活钩子、`git commit --no-verify` 或通过网页端提交时，
 * 不合规的提交首行或 `Co-Authored-By:` 尾注仍可能混进 PR。本门禁在 CI 的
 * `static` 分片复验 `<base>..<head>` 区间内的全部提交。
 *
 *     node scripts/check-commit-msg.mjs --base origin/master
 *     node scripts/check-commit-msg.mjs --base <sha> --head HEAD
 *
 * 规则（与 `.githooks/commit-msg` 一致）：
 *  1. 首行以 `Merge ` / `Revert ` / `fixup! ` / `squash! ` 开头时豁免；
 *  2. 其余提交首行必须匹配 `^(feat|fix|docs|style|refactor|perf|test|chore|build|ci)(\([a-z0-9-]+\))?: .+`；
 *  3. 禁止正文出现 `Co-Authored-By:` 行（大小写不敏感）。
 *
 * 上下文处理：
 *  - CI 由 `.github/workflows/ci.yml` 注入 `PR_BASE_SHA` 与 `GATE_CHANGE_REVIEW_EVENT`；
 *  - `pull_request` 事件缺少 `PR_BASE_SHA` 时 fail-closed（退出 1）；
 *  - 本机直跑（无 `--base` 且无 `PR_BASE_SHA`）或新建分支全零 `before` 时 SKIP 并通过；
 *  - 提供了 `base` 但 `git log` 失败时 fail-closed（退出 1）。
 */
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const EXEMPT_PREFIXES = ['Merge ', 'Revert ', 'fixup! ', 'squash! '];
export const SUBJECT_RE =
  /^(feat|fix|docs|style|refactor|perf|test|chore|build|ci)(\([a-z0-9-]+\))?: .+/;
export const CO_AUTHORED_BY_RE = /^Co-Authored-By:/im;

const ZERO_SHA_RE = /^0+$/;

/**
 * 校验单条 commit message，返回违规原因列表（空数组 = 通过）。
 * 规则与 `.githooks/commit-msg` 保持一致。
 */
export function validateCommitMessage(message) {
  const text = String(message ?? '');
  const first = text.split(/\r?\n/, 1)[0] ?? '';

  if (EXEMPT_PREFIXES.some((prefix) => first.startsWith(prefix))) {
    return [];
  }

  const problems = [];
  if (!SUBJECT_RE.test(first)) {
    problems.push(
      `首行必须是 type(scope): 摘要（type ∈ feat/fix/docs/style/refactor/perf/test/chore/build/ci），当前：${first || '<空>'}`,
    );
  }
  if (CO_AUTHORED_BY_RE.test(text)) {
    problems.push('禁止 Co-Authored-By: 行（AGENTS 红线）');
  }
  return problems;
}

/** 解析 `git log --format=%x1e%H%x00%B` 的原始输出为 `[{ sha, message }]`。 */
export function parseGitLog(raw) {
  if (!raw) return [];
  return raw
    .split('\x1e')
    .filter((record) => record.length > 0)
    .map((record) => {
      const sep = record.indexOf('\x00');
      if (sep === -1) return { sha: record.trim(), message: '' };
      return {
        sha: record.slice(0, sep).trim(),
        message: record.slice(sep + 1).replace(/\r?\n$/, ''),
      };
    })
    .filter((entry) => entry.sha.length > 0);
}

/** 读取 `base..head` 区间的全部提交；git 失败时抛错由调用方 fail-closed。 */
export function readCommits(base, head = 'HEAD', cwd = ROOT) {
  const stdout = execFileSync('git', ['log', '--format=%x1e%H%x00%B', `${base}..${head}`], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseGitLog(stdout);
}

/** 批量校验提交列表，返回 `[{ sha, subject, problems }]`（仅含违规项）。 */
export function validateCommits(commits) {
  const violations = [];
  for (const commit of commits) {
    const problems = validateCommitMessage(commit.message);
    if (problems.length > 0) {
      const subject = String(commit.message ?? '').split(/\r?\n/, 1)[0] ?? '';
      violations.push({ sha: commit.sha, subject, problems });
    }
  }
  return violations;
}

function argValue(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : (args[index + 1] ?? null);
}

export function main(argv, env = process.env, cwd = ROOT) {
  const args = argv.slice(2);
  const base = argValue(args, '--base') ?? env.PR_BASE_SHA ?? '';
  const head = argValue(args, '--head') ?? 'HEAD';
  const event = env.GATE_CHANGE_REVIEW_EVENT ?? '';

  if (!base) {
    if (event === 'pull_request') {
      console.error('FAIL: pull_request 事件缺少 PR_BASE_SHA，无法校验提交信息（fail-closed）。');
      return 1;
    }
    console.log('  SKIP 没有 base ref（非 PR 上下文且未传 --base）：跳过提交信息区间校验');
    console.log('PASS: 非 PR 上下文，跳过提交信息校验。');
    return 0;
  }

  if (ZERO_SHA_RE.test(base)) {
    console.log('  SKIP base ref 为全零（新建分支/无前序提交），跳过提交信息区间校验');
    console.log('PASS: 无有效 base ref，跳过提交信息校验。');
    return 0;
  }

  let commits;
  try {
    commits = readCommits(base, head, cwd);
  } catch (error) {
    console.error(`FAIL: 无法读取 ${base}..${head} 的提交记录：${error.message.split('\n')[0]}`);
    return 1;
  }

  const violations = validateCommits(commits);
  if (violations.length > 0) {
    console.error(`FAIL: ${violations.length} / ${commits.length} 个提交未通过 commit-msg 校验：`);
    for (const item of violations) {
      console.error(`  - ${item.sha.slice(0, 7)} ${item.subject}`);
      for (const problem of item.problems) {
        console.error(`      * ${problem}`);
      }
    }
    return 1;
  }

  console.log(`PASS: 提交信息校验通过（${commits.length} 个提交，区间 ${base.slice(0, 7)}..${head}）`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv));
}
