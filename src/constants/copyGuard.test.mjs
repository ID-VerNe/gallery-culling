/**
 * 用户可见文案回归守卫：防止内部术语、误译与错误方位回流到 UI 源码。
 *
 * 扫描范围：
 * - `src/components/`、`src/hooks/`、`src/services/`、`src/constants/` 下的非测试 `.ts`/`.tsx` 文件
 * - `src/App.tsx`
 *
 * 只检查去除注释后的源码（覆盖字符串字面量、模板字符串与 JSX 文本），
 * 允许代码注释记录内部实现细节，同时避免引入额外 lint 依赖。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SCAN_DIRS = [
  'src/components',
  'src/hooks',
  'src/services',
  'src/constants',
];

const SCAN_FILES = ['src/App.tsx'];

const BANNED_TOKENS = [
  'XMP 侧边栏',
  'gallery_culling.db',
  'aux:Lens',
  'exif:FocalLength',
  'onnxruntime',
  'lumen-cli.exe',
  '左侧筛选',
];

const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|mjs|js)$/;
const SOURCE_FILE_RE = /\.(ts|tsx)$/;

/**
 * 去除 JS/TS/JSX 注释并保留换行符，使后续按行定位保持准确。
 * 字符串字面量（' / " / `）内部内容原样保留；JSX 文本原样保留。
 */
function stripCommentsPreserveLines(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote = null;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    // 块注释 /* ... */（包含 JSX 注释 {/* ... */} 的内部部分）
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < len) {
        out += '  ';
        i += 2;
      }
      continue;
    }

    // 行注释 // ...（避开 URL 里的 ://）
    if (ch === '/' && next === '/' && source[i - 1] !== ':') {
      while (i < len && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function collectSourceFiles() {
  const files = [];

  const walk = (absDir) => {
    for (const entry of readdirSync(absDir)) {
      const full = join(absDir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (SOURCE_FILE_RE.test(entry) && !TEST_FILE_RE.test(entry)) {
        files.push(full);
      }
    }
  };

  for (const relDir of SCAN_DIRS) {
    walk(join(ROOT, relDir));
  }
  for (const relFile of SCAN_FILES) {
    files.push(join(ROOT, relFile));
  }

  return files.sort();
}

function findBannedTokenViolations(source, relPath) {
  const cleaned = stripCommentsPreserveLines(source);
  const lines = cleaned.split('\n');
  const violations = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    for (const token of BANNED_TOKENS) {
      if (line.includes(token)) {
        violations.push(`${relPath}:${idx + 1}: 命中禁用词「${token}」`);
      }
    }
  }

  return violations;
}

describe('UI 文案术语守卫（copyGuard）', () => {
  it('非测试 UI 源码的字符串字面量与 JSX 文本中不得包含禁用内部术语或误译', () => {
    const files = collectSourceFiles();
    expect(files.length).toBeGreaterThan(0);

    const violations = [];
    for (const absPath of files) {
      const relPath = relative(ROOT, absPath).replace(/\\/g, '/');
      const content = readFileSync(absPath, 'utf8');
      violations.push(...findBannedTokenViolations(content, relPath));
    }

    expect(
      violations,
      `发现禁用文案，请改用 src/constants/copy.ts 中的规范术语：\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('守卫自测：能拦截字符串、模板串与 JSX 文本中的禁用词，且放行注释', () => {
    const sample = [
      '// 注释允许记录内部实现：lumen-cli.exe / gallery_culling.db / XMP 侧边栏',
      '/* 块注释允许记录 aux:Lens、exif:FocalLength、onnxruntime、左侧筛选 */',
      "const a = '写入 XMP 侧边栏';",
      'const b = `数据库 ${"gallery_culling.db"}`;',
      'const c = <div>请指定 lumen-cli.exe 路径（不受左侧筛选影响）</div>;',
    ].join('\n');

    const hits = findBannedTokenViolations(sample, 'sample.tsx');
    expect(hits).toEqual([
      'sample.tsx:3: 命中禁用词「XMP 侧边栏」',
      'sample.tsx:4: 命中禁用词「gallery_culling.db」',
      'sample.tsx:5: 命中禁用词「lumen-cli.exe」',
      'sample.tsx:5: 命中禁用词「左侧筛选」',
    ]);
  });
});
