/**
 * 键盘焦点环可见性与裁切契约（WCAG 2.2 SC 2.4.7 / SC 1.4.11）。
 *
 * 防的是三类回归：
 * 1. `<label>` 上误挂 `.focus-ring`（`:focus-visible` 永不命中不可聚焦的 `<label>`，
 *    嵌套 `sr-only` 或原生 radio/checkbox 焦点环不可见或出现双环）。
 * 2. `SourceRow` 的 `FolderInput` 去掉 `<input>` 默认 outline 后缺少高对比度焦点环，
 *    或焦点切到浏览按钮时容器与按钮同时画出双环。
 * 3. `BottomBar` 的 `STATUS_PANE` 设 `overflow-hidden` 却缺少垂直/右侧内边距，
 *    把 24px 控件向外 4px（2px offset + 2px outline）的焦点环裁掉。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, '..');
const css = readFileSync(join(srcRoot, 'index.css'), 'utf8');

function walkTsx(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walkTsx(full));
    else if (entry.endsWith('.tsx')) out.push(full);
  }
  return out;
}

describe('共享焦点环工具类（src/index.css）', () => {
  it('在 @layer components 中定义 .focus-ring-within:has(:focus-visible) 与 .focus-ring-within-input:has(> input:focus-visible)', () => {
    const firstLayer = css.indexOf('@layer components');
    expect(firstLayer).toBeGreaterThan(-1);
    const afterFirstLayer = css.slice(firstLayer);
    const nextBoundary = afterFirstLayer.slice(1).search(/@(?:layer|media)\b/);
    const layerBody =
      nextBoundary === -1 ? afterFirstLayer : afterFirstLayer.slice(0, nextBoundary + 1);

    expect(layerBody).toMatch(
      /\.focus-ring-within:has\(:focus-visible\)[^{]*\{[^}]*outline:\s*2px solid #ffffff[^}]*outline-offset:\s*2px[^}]*border-radius:\s*inherit[^}]*\}/s,
    );
    expect(layerBody).toMatch(
      /\.focus-ring-within-input:has\(>\s*input:focus-visible\)[^{]*\{[^}]*outline:\s*2px solid #ffffff[^}]*outline-offset:\s*2px[^}]*border-radius:\s*inherit[^}]*\}/s,
    );
  });

  it('仅在 .focus-ring-within 内移除嵌套原生 radio/checkbox 的默认 outline', () => {
    expect(css).toMatch(
      /\.focus-ring-within\s+input\[type=["']radio["']\]:focus,\s*\.focus-ring-within\s+input\[type=["']checkbox["']\]:focus\s*\{[^}]*outline:\s*none[^}]*\}/s,
    );
  });

  it('提供 @supports not selector(:has(*)) 降级规则以兼容 safari13 目标', () => {
    expect(css).toMatch(
      /@supports\s+not\s+selector\(:has\(\*\)\)\s*\{[^]*?\.focus-ring-within:focus-within[^]*?outline:\s*2px solid #ffffff[^]*?outline-offset:\s*2px/s,
    );
    expect(css).toMatch(
      /@supports\s+not\s+selector\(:has\(\*\)\)\s*\{[^]*?\.focus-ring-within-input:focus-within[^]*?outline:\s*2px solid #ffffff[^]*?outline-offset:\s*2px/s,
    );
  });

  it('@media (forced-colors: active) 覆盖 .focus-ring-within、.focus-ring-within-input 及其降级规则', () => {
    const forcedIdx = css.indexOf('@media (forced-colors: active)');
    expect(forcedIdx).toBeGreaterThan(-1);
    const forcedSection = css.slice(forcedIdx);

    expect(forcedSection).toMatch(
      /\.focus-ring-within:has\(:focus-visible\)[^}]*outline:\s*2px solid Highlight[^}]*outline-offset:\s*2px/s,
    );
    expect(forcedSection).toMatch(
      /\.focus-ring-within-input:has\(>\s*input:focus-visible\)[^}]*outline:\s*2px solid Highlight[^}]*outline-offset:\s*2px/s,
    );
    expect(forcedSection).toMatch(
      /@supports\s+not\s+selector\(:has\(\*\)\)\s*\{[^]*?\.focus-ring-within:focus-within[^]*?outline:\s*2px solid Highlight[^]*?outline-offset:\s*2px/s,
    );
  });
});

describe('表单 <label> 使用 .focus-ring-within 替代失效的 .focus-ring', () => {
  it('src 下没有任何 <label> 元素残留裸 .focus-ring 类', () => {
    const offenders = [];
    for (const file of walkTsx(srcRoot)) {
      if (/\.test\./.test(file)) continue;
      const content = readFileSync(file, 'utf8');
      const re = /<label\b[^>]*>/gs;
      let match;
      while ((match = re.exec(content))) {
        if (/\bfocus-ring\b(?!-within)/.test(match[0])) {
          const line = content.slice(0, match.index).split('\n').length;
          offenders.push(`${file.replace(/\\/g, '/')}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  const expectedLabelFiles = [
    'components/MetadataEditorModal.tsx',
    'components/BatchExportModal.tsx',
    'components/export/ExportModeSelector.tsx',
    'components/export/OverwriteToggle.tsx',
    'components/export/CopyOptions.tsx',
    'components/export/WatermarkOptions.tsx',
    'components/export/RenderOptions.tsx',
  ];

  for (const rel of expectedLabelFiles) {
    it(`${rel} 的选项 <label> 使用 .focus-ring-within`, () => {
      const content = readFileSync(join(srcRoot, rel), 'utf8');
      expect(content).toMatch(/<label\b[^>]*\bfocus-ring-within\b/s);
    });
  }
});

describe('SourceRow FolderInput 与 BottomBar STATUS_PANE 焦点环契约', () => {
  it('SourceRow FolderInput 容器使用 .focus-ring-within-input，浏览按钮保持独立 .focus-ring', () => {
    const sourceRow = readFileSync(join(srcRoot, 'components/SourceRow.tsx'), 'utf8');
    const folderInputStart = sourceRow.indexOf('const FolderInput');
    const sourceRowExport = sourceRow.indexOf('export const SourceRow');
    expect(folderInputStart).toBeGreaterThan(-1);
    expect(sourceRowExport).toBeGreaterThan(folderInputStart);
    const folderInputBody = sourceRow.slice(folderInputStart, sourceRowExport);

    expect(folderInputBody).toMatch(/<div\s+className="[^"]*\bfocus-ring-within-input\b/);
    expect(folderInputBody).toMatch(/<button[\s\S]*?\bfocus-ring\b(?!-within)/);
  });

  it('STATUS_PANE 保留 min-w-0 与 overflow-hidden，并具备 py-1 与 pr-1 避免裁切焦点环', () => {
    const styles = readFileSync(join(srcRoot, 'components/viewportBarStyles.ts'), 'utf8');
    const match = styles.match(/export const STATUS_PANE\s*=\s*'([^']+)'/);
    expect(match).not.toBeNull();
    const classes = match[1].split(/\s+/);
    expect(classes).toContain('min-w-0');
    expect(classes).toContain('overflow-hidden');
    expect(classes).toContain('py-1');
    expect(classes).toContain('pr-1');
  });

  it('src/index.css 在 @layer components 与 @media (forced-colors: active) 定义 .focus-ring-inset:focus-visible', () => {
    const firstLayer = css.indexOf('@layer components');
    const afterFirstLayer = css.slice(firstLayer);
    const nextBoundary = afterFirstLayer.slice(1).search(/@(?:layer|media)\b/);
    const layerBody =
      nextBoundary === -1 ? afterFirstLayer : afterFirstLayer.slice(0, nextBoundary + 1);

    expect(layerBody).toMatch(
      /\.focus-ring-inset:focus-visible\s*\{[^}]*outline:\s*2px solid #ffffff[^}]*outline-offset:\s*-2px[^}]*border-radius:\s*inherit[^}]*\}/s,
    );

    const forcedIdx = css.indexOf('@media (forced-colors: active)');
    const forcedSection = css.slice(forcedIdx);
    expect(forcedSection).toMatch(
      /\.focus-ring-inset:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight[^}]*outline-offset:\s*-2px[^}]*\}/s,
    );
  });

  it('ToolbarRow 排序控件容器不设 overflow-hidden，避免裁切焦点环', () => {
    const toolbar = readFileSync(join(srcRoot, 'components/ToolbarRow.tsx'), 'utf8');
    const sortStart = toolbar.indexOf('{/* Sort */}');
    const selectIdx = toolbar.indexOf('aria-label="照片排序方式"', sortStart);
    expect(sortStart).toBeGreaterThan(-1);
    expect(selectIdx).toBeGreaterThan(sortStart);
    const sortWrapper = toolbar.slice(sortStart, selectIdx);
    expect(sortWrapper).not.toContain('overflow-hidden');
  });

  it('SourceRow 最近文件夹条目按钮使用 .focus-ring-inset', () => {
    const sourceRow = readFileSync(join(srcRoot, 'components/SourceRow.tsx'), 'utf8');
    const popoverStart = sourceRow.indexOf('data-testid="recent-folders-popover"');
    expect(popoverStart).toBeGreaterThan(-1);
    const popoverSection = sourceRow.slice(popoverStart);
    expect(popoverSection).toContain('focus-ring-inset');
  });
});
