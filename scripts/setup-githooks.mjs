/**
 * 自动激活仓库 `.githooks`（由 package.json 的 `prepare` 生命周期触发）。
 *
 * 目标：开发者在本地克隆或新建 worktree 后执行 `npm install` / `npm ci`，
 * 自动将 `core.hooksPath` 设为 `.githooks`，不再依赖人工记忆。
 *
 * 保护：
 *  - CI 环境（`CI` 为真值或 `GITHUB_ACTIONS=true`）下静默跳过，不修改 runner 配置；
 *  - 非 git 工作区或缺少 `.githooks` 目录时安全跳过，不让自动化安装失败；
 *  - 纯 Node 实现，不依赖 bash/cmd 语法，兼容 Windows 与类 Unix 环境。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOKS_PATH = '.githooks';

/** 判断是否处于 CI 环境。`CI=false` / `CI=0` / 空串视为非 CI。 */
export function isCI(env = process.env) {
  const ci = String(env.CI ?? '').trim().toLowerCase();
  if (ci && ci !== 'false' && ci !== '0') return true;
  if (String(env.GITHUB_ACTIONS ?? '').trim().toLowerCase() === 'true') return true;
  return false;
}

function defaultRunGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * 配置 `core.hooksPath = .githooks`。
 * 返回 `{ status: 'skipped' | 'unchanged' | 'configured', reason?: string }`。
 */
export function setupGitHooks({
  cwd = ROOT,
  env = process.env,
  exists = existsSync,
  runGit = defaultRunGit,
} = {}) {
  if (isCI(env)) {
    return { status: 'skipped', reason: 'CI 环境，跳过本地 git hooks 配置' };
  }

  if (!exists(join(cwd, HOOKS_PATH))) {
    return { status: 'skipped', reason: `未找到 ${HOOKS_PATH} 目录，跳过配置` };
  }

  let insideWorkTree = '';
  try {
    insideWorkTree = runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  } catch {
    return { status: 'skipped', reason: '不在 git 工作区内（或 git 不可用），跳过配置' };
  }

  if (insideWorkTree !== 'true') {
    return { status: 'skipped', reason: '不在 git 工作区内，跳过配置' };
  }

  let current = '';
  try {
    current = runGit(['config', '--get', 'core.hooksPath'], cwd);
  } catch {
    current = '';
  }

  if (current === HOOKS_PATH) {
    return { status: 'unchanged', reason: `core.hooksPath 已为 ${HOOKS_PATH}` };
  }

  runGit(['config', 'core.hooksPath', HOOKS_PATH], cwd);
  return { status: 'configured', reason: `已设置 core.hooksPath=${HOOKS_PATH}` };
}

export function main(env = process.env) {
  try {
    const result = setupGitHooks({ env });
    if (result.status === 'configured') {
      console.log(`setup-githooks: ${result.reason}`);
    }
    return 0;
  } catch (error) {
    console.error(`setup-githooks: 配置失败：${error.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
