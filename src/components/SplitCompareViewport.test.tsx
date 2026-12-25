/**
 * 对比视图的三视口一致性护栏（M-02）：
 *  - RAW-only 分组必须走 LUMEN 真实解码，而不是把 .NEF 直接丢给 <img>（修复前破图）；
 *  - 已调色分组两窗格都要套上 tone CSS 滤镜（LUMEN 未命中时）；
 *  - 有 JPG 的照片零 lumen 请求（防止「顺手把解码成本翻倍」）。
 */
import { describe, it, expect, vi } from 'vitest';
import viewportSource from './SplitCompareViewport.tsx?raw';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { SplitCompareViewport } from './SplitCompareViewport';
import { invokeCount, mockInvokeCommand } from '../test/setup';
import { makeGroup, rawFile, jpgFile } from '../test/factories';
import type { LumenStatus, ToneAdjustments } from '../types';

const AVAILABLE: LumenStatus = {
  available: true,
  enabled: true,
  pinnedVersion: '1.0.0',
  foundVersion: '1.0.0',
  detail: 'ok',
};

const rawOnly = (id: string) =>
  makeGroup(id, { status: 'RAW_ONLY', raw: rawFile(id, 'NEF', 'D:/shoot'), jpg: undefined });

const withJpg = (id: string) => makeGroup(id, { jpg: jpgFile(id, 'D:/shoot') });

function renderSplit(props: Partial<ComponentProps<typeof SplitCompareViewport>> = {}) {
  return render(
    <SplitCompareViewport
      isLeftPinned={false}
      isRightPinned={false}
      onTogglePinLeft={vi.fn()}
      onTogglePinRight={vi.fn()}
      onSwap={vi.fn()}
      {...props}
    />,
  );
}

describe('SplitCompareViewport —— LUMEN 与调色口径（M-02）', () => {
  it('RAW-only 分组在对比窗格走 lumen 预览 URL', async () => {
    mockInvokeCommand('lumen_preview_cmd', (args) => ({
      previewPath: `${String(args?.filePath)}.preview`,
      width: 1600,
      original: false,
      cached: false,
    }));

    const { container } = renderSplit({
      leftGroup: rawOnly('a'),
      lumenStatus: AVAILABLE,
    });

    await waitFor(() => {
      const img = container.querySelector('img');
      expect(img).not.toBeNull();
      // 修复前这里是 asset://localhost/D:/shoot/a.NEF（破图）
      expect(img?.getAttribute('src')).toBe('asset://localhost/D:/shoot/a.NEF.preview');
    });
  });

  it('对已调色分组两窗格都套用 tone filter', async () => {
    const tone: ToneAdjustments = {
      exposure: 1,
      highlights: 0,
      shadows: 0,
      temperature: 0,
      tint: 0,
      contrast: 0,
    };

    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
      lumenStatus: AVAILABLE,
      getTone: () => tone,
    });

    await waitFor(() => {
      const imgs = container.querySelectorAll('img');
      expect(imgs).toHaveLength(2);
      imgs.forEach((img) => {
        expect(img.style.filter).not.toBe('');
        expect(img.style.filter).not.toBe('none');
      });
    });
  });

  it('有 JPG 时不触发 lumen 请求', async () => {
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'should-not-be-used.jpg',
      width: 1600,
      original: false,
      cached: false,
    });

    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
      lumenStatus: AVAILABLE,
    });

    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(invokeCount('lumen_preview_cmd')).toBe(0);
  });
});

/**
 * M-08：滚轮必须「以指针为中心缩放」。jsdom 的 getBoundingClientRect 桩把每栏
 * 都报成 0,0,1200,800（中心 O=(600,400)），故光标放 (1200,800) 时
 * d=(600,400)、k=1.25 ⇒ pos′=(−150,−100)。修复前 translate 恒为 0，本组用例失败。
 */
describe('SplitCompareViewport —— 命中光标缩放（M-08）', () => {
  it('联动模式下滚轮以悬停栏为锚点，两栏同步且带命中平移量', () => {
    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
    });
    const imgs = container.querySelectorAll('img');
    const rightPane = imgs[1].parentElement as HTMLElement;

    fireEvent.wheel(rightPane, { clientX: 1200, clientY: 800, deltaY: -100 });

    for (const img of imgs) {
      expect(img.style.transform).toContain('translate(-150px, -100px)');
      expect(img.style.transform).toContain('scale(1.25)');
    }
  });

  it('独立缩放时只作用于被悬停的那一栏', () => {
    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
    });
    const imgs = container.querySelectorAll('img');
    const rightPane = imgs[1].parentElement as HTMLElement;

    // 关闭联动（真开关）
    fireEvent.click(screen.getByLabelText('切换双图联动同步缩放'));

    fireEvent.wheel(rightPane, { clientX: 1200, clientY: 800, deltaY: -100 });

    expect(imgs[1].style.transform).toContain('translate(-150px, -100px)');
    expect(imgs[1].style.transform).toContain('scale(1.25)');
    // 左栏纹丝不动
    expect(imgs[0].style.transform).toContain('translate(0px, 0px)');
    expect(imgs[0].style.transform).toContain('scale(1)');
  });
});

/**
 * 常驻状态栏替代窗格胶囊（issue #62）。
 *
 * 双图原先每个窗格 `absolute bottom-3` 一份评分/旗标/色标胶囊，永久压在
 * 图像下沿；现在统一到窗口底部状态栏，用 `L` / `R` 分组区分左右（见
 * `BottomBar.test.tsx` 的双窗格分流转发用例），窗格内不得再留常驻胶囊。
 */
describe('SplitCompareViewport —— 底栏迁到窗口底部（issue #62）', () => {
  it('两个窗格内都没有评分 / 旗标 / 色标胶囊', () => {
    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
    });

    expect(container.querySelectorAll('[aria-label="照片星级打分"]')).toHaveLength(0);
    expect(container.querySelector('[data-bar-plate]')).toBeNull();
    expect(container.querySelector('[data-bar-handle]')).toBeNull();
    expect(container.querySelectorAll('[class*="bottom-3"]')).toHaveLength(0);
  });

  it('照片区仍有两个可量边界的窗格锚点', () => {
    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
    });

    expect(container.querySelectorAll('[data-viewport-photo]')).toHaveLength(2);
  });
});

/**
 * 浮层胶囊圆角定档（issue #40 · PA-7）。
 *
 * 左上 `top-3` 那一行里，标题（文件名 + 焦距/快门/ISO）胶囊与基准徽章按钮相邻
 * 排列，两者曾是 `rounded-lg`（8px），而同视口的 loading（`:174`）与含成品徽章
 * （`:185`）已是 `rounded-md`（6px）——同一行 / 同一视口两种圆角并存。
 * 定档结论：浮层胶囊统一 `rounded-md`；面板（`Modal.tsx` 的 `rounded-xl` / 12px）
 * 保持另一层级，两者刻意不拍平。
 *
 * jsdom 目视不了 8px 与 6px，这里钉**档位**：取值瞄的是源文件里胶囊 className
 * 的圆角子串，有人写回 `rounded-lg` 即红（本 issue 的墓碑）。
 */
describe('SplitCompareViewport —— 浮层胶囊圆角定档（issue #40）', () => {
  it('左上标题胶囊圆角是 rounded-md，不是 rounded-lg', () => {
    // 以「底色 + 虚化 + 内边距」锁定标题胶囊，再取其圆角类。
    const capsule = viewportSource.match(
      /bg-background-base\/85 backdrop-blur px-3 py-1\.5 (rounded-\S+)/,
    );
    expect(capsule).not.toBeNull();
    expect(capsule?.[1]).toBe('rounded-md');
  });

  it('基准 / 候选徽章按钮圆角是 rounded-md，与同排标题胶囊同档', () => {
    // 该按钮的圆角在模板串头部：「内边距 + 圆角 + 字号 + 字重 + 过渡」。
    const badge = viewportSource.match(
      /px-2\.5 py-1\.5 (rounded-\S+) text-xs font-medium transition-colors/,
    );
    expect(badge).not.toBeNull();
    expect(badge?.[1]).toBe('rounded-md');
  });
});

/**
 * 基准键位提示必须与真实绑定一致（issue #89）。
 *
 * 左栏 `Q` = 钉左 / 再按取消（`useComparePin.ts:46-53`）；`B` 是「切换基准」
 * （有基准则取消，否则钉左，`:98-106`），两者在「右侧已钉时」行为不同，
 * 不能并成「Q 或 B」。右栏保持 `Shift + Q`（钉右）。
 * 帮助弹窗的条目拆分归 `shortcutCatalog.ts` 的负责人；本用例钉住视口里
 * 两份硬编码拷贝不再回潮。
 */
describe('SplitCompareViewport —— 基准键位提示（issue #89）', () => {
  it('左栏只写 Q，右栏写 Shift + Q，不再把 B 并入左栏提示', () => {
    renderSplit({ leftGroup: withJpg('left'), rightGroup: withJpg('right') });

    expect(
      screen.getByRole('button', { name: '将 left 锁定为对比基准（Q）' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '将 right 锁定为对比基准（Shift + Q）' }),
    ).toBeInTheDocument();
    // 合并文案一旦回潮，上面两条精确断言即红；这条兜住「换别处再写 B」。
    expect(screen.queryByRole('button', { name: /（Q 或 B）/ })).toBeNull();
  });
});

describe('SplitCompareViewport —— 键盘目标窗格与自动前进开关', () => {
  it('activeComparePane=right 时右窗格显示键盘目标边框与徽章，左窗格不显示', () => {
    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
      isLeftPinned: true,
      activeComparePane: 'right',
    });

    const leftPane = container.querySelector('[data-compare-pane="left"]') as HTMLElement;
    const rightPane = container.querySelector('[data-compare-pane="right"]') as HTMLElement;

    expect(leftPane.getAttribute('data-compare-active')).toBe('false');
    expect(rightPane.getAttribute('data-compare-active')).toBe('true');
    expect(leftPane.querySelector('[data-compare-target-badge]')).toBeNull();
    expect(rightPane.querySelector('[data-compare-target-badge]')?.textContent).toContain(
      '键盘目标 · Tab',
    );
  });

  it('点击左/右窗格时触发 onActiveComparePaneChange', () => {
    const onActiveComparePaneChange = vi.fn();
    const { container } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
      activeComparePane: 'right',
      onActiveComparePaneChange,
    });

    const leftPane = container.querySelector('[data-compare-pane="left"]') as HTMLElement;
    fireEvent.click(leftPane);
    expect(onActiveComparePaneChange).toHaveBeenCalledWith('left');
  });

  it('顶部栏渲染自动前进开关并反映开启/关闭状态', () => {
    const onToggleAutoAdvance = vi.fn();
    const { rerender } = renderSplit({
      leftGroup: withJpg('left'),
      rightGroup: withJpg('right'),
      autoAdvance: false,
      onToggleAutoAdvance,
    });

    const btn = screen.getByRole('button', { name: '切换自动前进' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(btn).toHaveTextContent('自动前进：关');

    fireEvent.click(btn);
    expect(onToggleAutoAdvance).toHaveBeenCalledTimes(1);

    rerender(
      <SplitCompareViewport
        leftGroup={withJpg('left')}
        rightGroup={withJpg('right')}
        isLeftPinned={false}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
        autoAdvance={true}
        onToggleAutoAdvance={onToggleAutoAdvance}
      />,
    );
    expect(screen.getByRole('button', { name: '切换自动前进' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: '切换自动前进' })).toHaveTextContent('自动前进：开');
  });
});
