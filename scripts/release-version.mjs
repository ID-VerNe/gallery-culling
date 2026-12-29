/**
 * 时间戳版本号（issue #328，学 abdm-rs 的自动发版版本规则）。
 *
 * abdm-rs 用 UTC+8 的 `yyyy.MMdd.HHmmss`，但本仓受两处 Tauri 约束：
 * 1. Tauri 用 `semver::Version` 解析 tauri.conf.json 与 updater.json 版本，semver 禁止数字段前导零；
 * 2. Windows PE 版本资源把 major/minor/patch 各塞进 16 位字段，`patch > 65535` 会溢出污染 minor。
 * 所以这里用 UTC+8 的 `yyyy.MMdd.HHmm`、三段都去前导零（如 `2026.1229.1205` / `2026.105.905`）：
 * 严格 semver、三段 ≤ 65535、整数比较随时间单调；同分钟 tag 已存在时按分钟递增。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateVersion } from './release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT = path.join(__dirname, '..');
export const CST_OFFSET_HOURS = 8;
export const MAX_VERSION_COMPONENT = 65535;
const TIMESTAMP_RE = /^(\d{4})\.(\d{1,4})\.(\d{1,4})$/;

/** 把 Date 转成 UTC+8 的 `yyyy.MMdd.HHmm`（去前导零），返回严格 semver 字符串。 */
export function formatTimestampVersion(now = new Date(), { offsetHours = CST_OFFSET_HOURS } = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('❌ 无效时间：必须传入合法的 Date 对象。');
  }
  if (!Number.isFinite(offsetHours)) {
    throw new Error('❌ 无效时区偏移：offsetHours 必须是有限数字。');
  }
  const shifted = new Date(now.getTime() + offsetHours * 3600 * 1000);
  const year = shifted.getUTCFullYear();
  const minor = (shifted.getUTCMonth() + 1) * 100 + shifted.getUTCDate();
  const patch = shifted.getUTCHours() * 100 + shifted.getUTCMinutes();
  const version = `${year}.${minor}.${patch}`;
  if (
    year < 1000 ||
    year > MAX_VERSION_COMPONENT ||
    minor > MAX_VERSION_COMPONENT ||
    patch > MAX_VERSION_COMPONENT
  ) {
    throw new Error(`❌ 生成的时间戳版本 ${version} 超出 semver / Windows 16 位版本字段范围（≤${MAX_VERSION_COMPONENT}）。`);
  }
  return validateVersion(version);
}

/** 校验版本号是否为可往返解析的 `yyyy.MMdd.HHmm` 时间戳版本（且不违反 semver / 16 位限制）。 */
export function isValidTimestampVersion(version) {
  if (typeof version !== 'string') return false;
  const matched = TIMESTAMP_RE.exec(version);
  if (!matched) return false;
  try {
    validateVersion(version);
  } catch {
    return false;
  }
  const year = Number(matched[1]);
  const minor = Number(matched[2]);
  const patch = Number(matched[3]);
  if (year < 1000 || year > MAX_VERSION_COMPONENT) return false;
  if (minor < 101 || minor > 1231 || patch < 0 || patch > 2359) return false;
  const month = Math.floor(minor / 100);
  const day = minor % 100;
  const hour = Math.floor(patch / 100);
  const minute = patch % 100;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** 从当前时刻计算发布版本；已有 `v<version>`（或裸版本）tag 时按分钟 +1 直到空闲。 */
export function selectNextTimestampVersion({
  now = new Date(),
  existingTags = [],
  offsetHours = CST_OFFSET_HOURS,
} = {}) {
  if (!Array.isArray(existingTags)) {
    throw new Error('❌ existingTags 必须是数组。');
  }
  const taken = new Set(existingTags.map((item) => String(item).trim()).filter(Boolean));
  let minutes = 0;
  let candidate = formatTimestampVersion(now, { offsetHours });
  while (taken.has(candidate) || taken.has(`v${candidate}`)) {
    minutes += 1;
    candidate = formatTimestampVersion(new Date(now.getTime() + minutes * 60 * 1000), { offsetHours });
  }
  return candidate;
}

/** 读取 git tag 并算出下一个时间戳版本；把 git 调用抽成参数便于单测。 */
export function resolveNextReleaseVersion({
  rootDir = ROOT,
  now = new Date(),
  offsetHours = CST_OFFSET_HOURS,
  exec = execFileSync,
} = {}) {
  const output = exec('git', ['tag', '--list', 'v*'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const existingTags = String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return selectNextTimestampVersion({ now, existingTags, offsetHours });
}

function serializeLike(original, data) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const body = JSON.stringify(data, null, 2).replace(/\n/g, eol);
  return /\r?\n$/.test(original) ? body + eol : body;
}

/**
 * 同步包版本四处：package.json、package-lock.json（根 version 与 packages[""].version）、
 * src-tauri/tauri.conf.json。先全部读入并在内存里改好再写盘，避免半写状态。
 */
export function rewriteVersionFiles({
  rootDir = ROOT,
  version,
  read = (filePath) => fs.readFileSync(filePath, 'utf8'),
  write = (filePath, text) => fs.writeFileSync(filePath, text, 'utf8'),
} = {}) {
  if (!isValidTimestampVersion(version)) {
    throw new Error(`❌ 非法时间戳版本号 ${JSON.stringify(version)}：必须为 UTC+8 的 yyyy.MMdd.HHmm（如 2026.1229.1205）。`);
  }
  const files = {
    pkg: path.join(rootDir, 'package.json'),
    lock: path.join(rootDir, 'package-lock.json'),
    tauri: path.join(rootDir, 'src-tauri', 'tauri.conf.json'),
  };
  const originals = {};
  const parsed = {};
  for (const [key, filePath] of Object.entries(files)) {
    let text;
    let data;
    try {
      text = read(filePath);
      data = JSON.parse(text);
    } catch (error) {
      throw new Error(`❌ 读取或解析 ${filePath} 失败：${error.message}`);
    }
    originals[key] = text;
    parsed[key] = data;
  }
  if (!parsed.pkg || typeof parsed.pkg.version !== 'string') {
    throw new Error('❌ package.json 缺少字符串型 version 字段。');
  }
  if (!parsed.lock || typeof parsed.lock.version !== 'string') {
    throw new Error('❌ package-lock.json 缺少字符串型根 version 字段。');
  }
  if (!parsed.lock.packages || !parsed.lock.packages[''] || typeof parsed.lock.packages[''].version !== 'string') {
    throw new Error('❌ package-lock.json 缺少字符串型 packages[""].version 字段。');
  }
  if (!parsed.tauri || typeof parsed.tauri.version !== 'string') {
    throw new Error('❌ src-tauri/tauri.conf.json 缺少字符串型 version 字段。');
  }
  parsed.pkg.version = version;
  parsed.lock.version = version;
  parsed.lock.packages[''].version = version;
  parsed.tauri.version = version;

  const outputs = {};
  for (const key of Object.keys(files)) {
    outputs[key] = serializeLike(originals[key], parsed[key]);
  }
  for (const key of Object.keys(files)) {
    write(files[key], outputs[key]);
  }

  // 写后复核四处一致，防止只写了一半或外部读回不一致。
  const readBack = {
    pkg: JSON.parse(read(files.pkg)).version,
    lockRoot: JSON.parse(read(files.lock)).version,
    lockPackage: JSON.parse(read(files.lock)).packages?.['']?.version,
    tauri: JSON.parse(read(files.tauri)).version,
  };
  const mismatched = Object.entries(readBack).filter(([, value]) => value !== version);
  if (mismatched.length > 0) {
    throw new Error(`❌ 版本号写入后校验失败：${mismatched.map(([key]) => key).join('、')} 不是 ${version}。`);
  }
  return { version, files: Object.values(files) };
}

/** 解析 CLI 参数；未知参数直接抛错，避免拼写错误静默跳过写入。 */
export function parseReleaseVersionArgs(argv = []) {
  const options = {
    apply: false,
    version: null,
    githubOutput: null,
    rootDir: null,
  };
  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--version') {
      const value = argv[idx + 1];
      if (!value || value.startsWith('--')) throw new Error('❌ --version 缺少参数值。');
      options.version = value;
      idx += 1;
    } else if (arg === '--github-output') {
      const value = argv[idx + 1];
      if (!value || value.startsWith('--')) throw new Error('❌ --github-output 缺少文件路径。');
      options.githubOutput = value;
      idx += 1;
    } else if (arg === '--root') {
      const value = argv[idx + 1];
      if (!value || value.startsWith('--')) throw new Error('❌ --root 缺少目录路径。');
      options.rootDir = path.resolve(value);
      idx += 1;
    } else {
      throw new Error(`❌ 未知参数 ${JSON.stringify(arg)}。`);
    }
  }
  return options;
}

export function runCli({
  argv = process.argv.slice(2),
  rootDir = ROOT,
  now = new Date(),
  exec = execFileSync,
  appendFile = (filePath, text) => fs.appendFileSync(filePath, text, 'utf8'),
} = {}) {
  const options = parseReleaseVersionArgs(argv);
  const effectiveRoot = options.rootDir || rootDir;
  let version;
  if (options.version) {
    if (!isValidTimestampVersion(options.version)) {
      throw new Error(`❌ 非法时间戳版本号 ${JSON.stringify(options.version)}：必须为 UTC+8 的 yyyy.MMdd.HHmm（如 2026.1229.1205）。`);
    }
    version = options.version;
  } else {
    version = resolveNextReleaseVersion({ rootDir: effectiveRoot, now, exec });
  }
  if (options.apply) {
    rewriteVersionFiles({ rootDir: effectiveRoot, version });
  }
  const tag = `v${version}`;
  console.log(`Next release: ${tag} (UTC+8 timestamp)`);
  if (options.apply) {
    console.log(`✅ 已写入 package.json / package-lock.json / src-tauri/tauri.conf.json：${version}`);
  }
  if (options.githubOutput) {
    appendFile(options.githubOutput, `version=${version}\ntag=${tag}\n`);
  }
  return { version, tag };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  try {
    runCli();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}