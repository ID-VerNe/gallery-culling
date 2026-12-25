/**
 * 材质三档令牌的结构契约（issue #18 · PC-1 + PC-3）。
 *
 * jsdom 钉不了「2% 与 10% 肉眼可辨」「透明静息与白底静息的视觉差」——这些
 * 进 needs-live-verify。这里钉的是**语义结构**：令牌落盘、硬编码色消失、
 * 审计点名的违规位迁移到对应的档位。
 *
 * 三档（审计 PC-1 建议）：
 *  - 结构容器 → bg-background-surface（2% 令牌，与交互层的白底解耦）
 *  - 可交互静息 → bg-transparent + hover:bg-white/NN（跨视口同动词同材质）
 *  - 选中 → 既有语义色（Pick=emerald / Reject=rose）或中性 white/15（徽章），
 *    本批不回填既有 toggle 的选中态（视觉改动留 B8 真机回签）
 *
 * Toast 的 #1c1c1c 是全仓唯一硬编码色值（PC-3 证据），绕过令牌与
 * prefers-contrast: more 的 :root 覆盖——这里钉它改走 bg-background-toast 令牌。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function readSrc(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

describe('材质三档令牌（issue #18 · PC-1 + PC-3）', () => {
  it('Toast info 变体的 wrap 用 bg-background-toast 令牌，不再硬编码 hex', () => {
    const toast = readSrc('src/components/Toast.tsx');
    // 取 info 变体的 wrap 行（注释会合法地引用旧值作历史背景，所以只断 wrap 赋值）。
    const infoWrap = toast.match(/info:\s*\{[\s\S]*?wrap:\s*'([^']*)'/);
    expect(infoWrap).not.toBeNull();
    expect(infoWrap[1]).toContain('bg-background-toast/95');
    expect(infoWrap[1]).not.toMatch(/bg-\[#[0-9a-fA-F]+\]/);
  });

  it('design-tokens.css 提供 --color-bg-toast-rgb 通道三元组（/95 需要能解析通道）', () => {
    const tokens = readSrc('src/styles/design-tokens.css');
    expect(tokens).toContain('--color-bg-toast-rgb:');
  });

  it('tailwind.config.js 把 background.toast 映射成通道三元组 + <alpha-value>', () => {
    const cfg = readSrc('tailwind.config.js');
    expect(cfg).toMatch(/toast:\s*['"]rgb\(var\(--color-bg-toast-rgb\)\s*\/\s*<alpha-value>\)['"]/);
  });

  it('prefers-contrast: more 覆盖 --color-bg-toast-rgb（高对比下 Toast 底色受控）', () => {
    // 基线令牌在 design-tokens.css；这条断言钉 index.css 的 prefers-contrast
    // 段里出现同名变量，证明硬编码色改令牌后恢复了 :root 覆盖链（PC-3 关切点）。
    const css = readSrc('src/index.css');
    expect(css).toContain('--color-bg-toast-rgb:');
  });

  it('缩放控件组外壳走结构档 bg-background-surface，不再 bg-white/10（ViewportZoomBar 共用）', () => {
    const bar = readSrc('src/components/ViewportZoomBar.tsx');
    const ba = readSrc('src/components/BeforeAfterViewport.tsx');
    const sc = readSrc('src/components/SplitCompareViewport.tsx');
    // 两视口的缩放按钮组外壳原先都是 `bg-white/10 rounded`（与交互层白底同档），
    // 结构层应走 2% surface 令牌与交互层解耦；issue #120 后只在共用
    // ViewportZoomBar 落盘，两调用方不再自备副本。
    expect(bar).toContain('gap-0.5 bg-background-surface rounded text-[11px]');
    expect(ba).toContain('ViewportZoomBar');
    expect(sc).toContain('ViewportZoomBar');
    expect(ba).not.toContain('gap-0.5 bg-background-surface rounded text-[11px]');
    expect(sc).not.toContain('gap-0.5 bg-background-surface rounded text-[11px]');
  });

  it('状态栏的 Pick/Reject 静息无底色、选中才叠语义色（三视口同动词同材质）', () => {
    // 审计 PC-1：同一动词在不同视口用了两种材质。issue #62 把三个视口的选片
    // 动作统一收到窗口底栏后，静息只保留 `STATUS_BUTTON` 基底（无 bg → 透明），
    // 选中态才叠 emerald / rose，不再出现 bg-white/10 的静息底色。
    const bb = readSrc('src/components/BottomBar.tsx');
    expect(bb).toMatch(
      /`\$\{STATUS_BUTTON\} \$\{group\.flag === 'pick' \? 'bg-emerald-600\/25 text-emerald-300' : ''\}`/,
    );
    expect(bb).toMatch(
      /`\$\{STATUS_BUTTON\} \$\{group\.flag === 'reject' \? 'bg-rose-600\/25 text-rose-300' : ''\}`/,
    );
  });
});

function parseRgbTriplet(css, tokenName) {
  const match = css.match(new RegExp(`${tokenName}\\s*:\\s*(\\d{1,3})\\s+(\\d{1,3})\\s+(\\d{1,3})\\s*;`));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

describe('不透明模态面板令牌与对比视口画布统一', () => {
  it('design-tokens.css 定义不透明 --color-bg-panel-rgb 通道三元组且暗于 Toast 底色', () => {
    const tokens = readSrc('src/styles/design-tokens.css');
    const panelRgb = parseRgbTriplet(tokens, '--color-bg-panel-rgb');
    const toastRgb = parseRgbTriplet(tokens, '--color-bg-toast-rgb');
    const baseRgb = parseRgbTriplet(tokens, '--color-bg-base-rgb');

    expect(panelRgb).not.toBeNull();
    expect(toastRgb).not.toBeNull();
    expect(baseRgb).not.toBeNull();
    // 模态层级应介于画布底色与 Toast 浮层之间（避免半透明透图，同时不压过 Toast）。
    expect(panelRgb[0]).toBeGreaterThan(baseRgb[0]);
    expect(panelRgb[0]).toBeLessThan(toastRgb[0]);
    expect(tokens).not.toMatch(/--color-bg-panel\s*:/);
  });

  it('tailwind.config.js 把 background.panel 映射成 --color-bg-panel-rgb + <alpha-value>', () => {
    const cfg = readSrc('tailwind.config.js');
    expect(cfg).toMatch(/panel:\s*['"]rgb\(var\(--color-bg-panel-rgb\)\s*\/\s*<alpha-value>\)['"]/);
  });

  it('prefers-contrast: more 抬升 --color-bg-panel-rgb 且保持低于高对比 Toast 底色', () => {
    const tokens = readSrc('src/styles/design-tokens.css');
    const css = readSrc('src/index.css');
    const contrastBlock = css.match(/@media\s*\(prefers-contrast:\s*more\)\s*\{[\s\S]*?\n\}/);
    expect(contrastBlock).not.toBeNull();

    const defaultPanel = parseRgbTriplet(tokens, '--color-bg-panel-rgb');
    const hcPanel = parseRgbTriplet(contrastBlock[0], '--color-bg-panel-rgb');
    const hcToast = parseRgbTriplet(contrastBlock[0], '--color-bg-toast-rgb');

    expect(defaultPanel).not.toBeNull();
    expect(hcPanel).not.toBeNull();
    expect(hcToast).not.toBeNull();
    expect(hcPanel[0]).toBeGreaterThan(defaultPanel[0]);
    expect(hcPanel[0]).toBeLessThan(hcToast[0]);
  });

  it('Modal 面板使用 bg-background-panel', () => {
    const modal = readSrc('src/components/Modal.tsx');
    expect(modal).toContain('bg-background-panel');
  });

  it('SplitCompareViewport 与 BeforeAfterViewport 外壳及照片窗格统一走 bg-background-base', () => {
    const sc = readSrc('src/components/SplitCompareViewport.tsx');
    const ba = readSrc('src/components/BeforeAfterViewport.tsx');

    // 不得残留裸 bg-background-surface（允许 bg-background-surface-hover 交互态）。
    expect(sc).not.toMatch(/\bbg-background-surface(?![-\w])/);
    expect(ba).not.toMatch(/\bbg-background-surface(?![-\w])/);

    // 外壳与所有 data-viewport-photo 窗格均使用 bg-background-base。
    expect(sc).toContain('className="flex-1 flex flex-col h-full w-full bg-background-base relative"');
    expect(sc).toMatch(/data-viewport-photo[\s\S]*?bg-background-base/);

    expect(ba).toContain('className="flex-1 flex flex-col h-full w-full bg-background-base relative select-none"');
    const baPhotoPanes = [...ba.matchAll(/data-viewport-photo[\s\S]*?className=\{`([^`]+)`\}/g)];
    expect(baPhotoPanes).toHaveLength(2);
    for (const [, cls] of baPhotoPanes) {
      expect(cls).toContain('bg-background-base');
    }
  });
});
