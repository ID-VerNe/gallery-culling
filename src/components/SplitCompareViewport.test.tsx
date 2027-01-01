/**
 * 对比视图的三视口一致性护栏（M-02）：
 *  - RAW-only 分组必须走 LUMEN 真实解码，而不是把 .NEF 直接丢给 <img>（修复前破图）；
 *  - 已调色分组两窗格都要套上 tone CSS 滤镜（LUMEN 未命中时）；
 *  - 有 JPG 的照片零 lumen 请求（防止「顺手把解码成本翻倍」）。
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import viewportSource from './SplitCompareViewport.tsx?raw';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { SplitCompareViewport } from './SplitCompareViewport';
import { ShortcutPresetProvider } from '../contexts/ShortcutPresetContext';
import { invokeCount, mockInvokeCommand } from '../test/setup';
import { makeGroup, rawFile, jpgFile } from '../test/factories';
import * as imageAnalysis from '../utils/imageAnalysis';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { LumenStatus, ToneAdjustments } from '../types';

afterEach(() => {
  vi.restoreAllMocks();
});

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

describe('SplitCompareViewport —— 嵌套子目录徽章展示', () => {
  it('group.relativeDir 存在时在文件名旁显示子目录徽章，缺失时不渲染', () => {
    renderSplit({
      leftGroup: { ...withJpg('IMG_001'), relativeDir: 'Day1/CardA' },
      rightGroup: withJpg('IMG_002'),
    });

    const badge = screen.getByText('Day1/CardA');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute('title', 'Day1/CardA');
  });
});

describe('SplitCompareViewport —— 溢出叠加层、直方图激活窗格与弹性防碰撞行', () => {
  it('双窗格图片带 crossOrigin="anonymous"，开启溢出时渲染同步 transform 的双画布并按聚焦窗格上报直方图源', () => {
    vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);
    const onHistogramSourceChange = vi.fn();
    const leftTone: ToneAdjustments = { ...DEFAULT_TONE, exposure: 0.5 };
    const rightTone: ToneAdjustments = { ...DEFAULT_TONE, exposure: -0.5 };

    const left = withJpg('IMG_L');
    const right = withJpg('IMG_R');
    const { container } = renderSplit({
      leftGroup: left,
      rightGroup: right,
      getTone: (g) => (g.id === 'IMG_L' ? leftTone : rightTone),
      showHighlightClipping: true,
      showShadowClipping: true,
      onHistogramSourceChange,
    });

    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toHaveAttribute('crossorigin', 'anonymous');
    expect(imgs[1]).toHaveAttribute('crossorigin', 'anonymous');

    const canvases = screen.getAllByTestId('clipping-overlay-canvas');
    expect(canvases).toHaveLength(2);
    expect(canvases[0]).toHaveAttribute('data-clipping-pane', 'left');
    expect(canvases[1]).toHaveAttribute('data-clipping-pane', 'right');

    // 默认聚焦左窗格
    expect(onHistogramSourceChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        imgElement: imgs[0],
        photoId: 'IMG_L',
        tone: leftTone,
        paneLabel: '左图 · IMG_L',
      }),
    );

    // 点击右窗格切换直方图采样源
    const rightPane = imgs[1].parentElement as HTMLElement;
    fireEvent.mouseDown(rightPane, { button: 0 });
    expect(onHistogramSourceChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        imgElement: imgs[1],
        photoId: 'IMG_R',
        tone: rightTone,
        paneLabel: '右图 · IMG_R',
      }),
    );

    // 缩放后双窗格溢出画布与各自图片 transform 同步
    fireEvent.wheel(rightPane, { clientX: 1200, clientY: 800, deltaY: -100 });
    expect(canvases[0].style.transform).toBe(imgs[0].style.transform);
    expect(canvases[1].style.transform).toBe(imgs[1].style.transform);
  });

  it('标题/基准区与「含成品」徽章共处同一 inset-x-3 top-3 弹性行且徽章带 shrink-0', () => {
    expect(viewportSource).toContain(
      'absolute inset-x-3 top-3 flex items-start justify-between gap-2 pointer-events-none',
    );
    const editedGroup = makeGroup('IMG_E', {
      jpg: jpgFile('IMG_E', 'D:/shoot'),
      edited: {
        name: 'IMG_E_edited.jpg',
        extension: 'jpg',
        path: 'D:/shoot/IMG_E_edited.jpg',
        size: 1,
        mtime: 0,
      },
    });
    renderSplit({ leftGroup: editedGroup, rightGroup: withJpg('IMG_R') });
    const badge = screen.getByText('含成品').parentElement as HTMLElement;
    expect(badge.className).toContain('shrink-0');
    expect(badge.className).not.toContain('absolute');
  });
});

describe('SplitCompareViewport —— 快捷键预设提示跟随上下文', () => {
  it('默认左手预设与 Lightroom Classic 预设下的上下候选提示与预设一致', () => {
    const { rerender } = render(
      <ShortcutPresetProvider preset="left_hand">
        <SplitCompareViewport
          leftGroup={withJpg('left')}
          rightGroup={withJpg('right')}
          isLeftPinned={false}
          isRightPinned={false}
          onTogglePinLeft={vi.fn()}
          onTogglePinRight={vi.fn()}
          onSwap={vi.fn()}
          onPrev={vi.fn()}
          onNext={vi.fn()}
        />
      </ShortcutPresetProvider>,
    );

    const prevLeftHand = screen.getByRole('button', { name: '上一张照片（快捷键 A）' });
    const nextLeftHand = screen.getByRole('button', { name: '下一张照片（快捷键 D）' });
    expect(prevLeftHand).toHaveAttribute('title', '上一张 (A)');
    expect(nextLeftHand).toHaveAttribute('title', '下一张 (D)');

    rerender(
      <ShortcutPresetProvider preset="lightroom_classic">
        <SplitCompareViewport
          leftGroup={withJpg('left')}
          rightGroup={withJpg('right')}
          isLeftPinned={false}
          isRightPinned={false}
          onTogglePinLeft={vi.fn()}
          onTogglePinRight={vi.fn()}
          onSwap={vi.fn()}
          onPrev={vi.fn()}
          onNext={vi.fn()}
        />
      </ShortcutPresetProvider>,
    );

    const prevLr = screen.getByRole('button', { name: '上一张照片（快捷键 ← / A）' });
    const nextLr = screen.getByRole('button', { name: '下一张照片（快捷键 → / D）' });
    expect(prevLr).toHaveAttribute('title', '上一张 (← / A)');
    expect(nextLr).toHaveAttribute('title', '下一张 (→ / D)');
  });
});

describe('SplitCompareViewport —— 分栏复位与锁定缩放', () => {
  function readTransform(el: HTMLElement): { scale: number; x: number; y: number } {
    const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(([\d.]+)\)/.exec(
      el.style.transform || '',
    );
    if (!m) return { scale: 1, x: 0, y: 0 };
    return { x: parseFloat(m[1]), y: parseFloat(m[2]), scale: parseFloat(m[3]) };
  }

  it('联动开启时推进右侧候选图：右栏继承左基准栏缩放与平移，拖拽与滚轮缩放均保持流畅同步', () => {
    const { container, rerender } = renderSplit({
      leftGroup: withJpg('ref-left'),
      rightGroup: withJpg('cand-1'),
      isLeftPinned: true,
    });
    const imgs = container.querySelectorAll('img');
    const leftPane = imgs[0].parentElement as HTMLElement;

    // 偏心双击左栏 → 两栏同步放大到 2.5x，pos=(-300, 150)
    fireEvent.doubleClick(leftPane, { clientX: 800, clientY: 300 });
    expect(readTransform(imgs[0])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(readTransform(imgs[1])).toMatchObject({ scale: 2.5, x: -300, y: 150 });

    // 推进右栏到 cand-2（左栏 ref-left 未变）
    rerender(
      <SplitCompareViewport
        leftGroup={withJpg('ref-left')}
        rightGroup={withJpg('cand-2')}
        isLeftPinned={true}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
      />,
    );

    const updatedImgs = container.querySelectorAll('img');
    // 联动下两栏保持一致的 2.5x 与平移偏移，ZoomBar 显示真实共享倍率
    expect(readTransform(updatedImgs[0])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(readTransform(updatedImgs[1])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(screen.getByLabelText('当前缩放 250%')).toBeInTheDocument();

    // 拖拽右栏：两栏同步平移，不被冻结在原点
    const rightPane = updatedImgs[1].parentElement as HTMLElement;
    const proto = Element.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture = vi.fn();
    proto.releasePointerCapture = vi.fn();
    proto.hasPointerCapture = vi.fn(() => true);
    fireEvent.pointerDown(rightPane, { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(rightPane, { clientX: 650, clientY: 420, pointerId: 1 });
    fireEvent.pointerUp(rightPane, { clientX: 650, clientY: 420, pointerId: 1 });
    expect(readTransform(updatedImgs[0])).toMatchObject({ scale: 2.5, x: -250, y: 170 });
    expect(readTransform(updatedImgs[1])).toMatchObject({ scale: 2.5, x: -250, y: 170 });

    // 在新推进的右栏上滚轮放大：两栏均从 2.5x 顺滑增至 3.125x，不把左基准栏拉回 1.0x
    fireEvent.wheel(rightPane, { clientX: 600, clientY: 400, deltaY: -100 });
    expect(readTransform(updatedImgs[0]).scale).toBeCloseTo(3.125, 3);
    expect(readTransform(updatedImgs[1]).scale).toBeCloseTo(3.125, 3);
  });

  it('关闭联动且未锁定缩放时，推进右侧候选图只复位右栏，左基准栏保持不变', () => {
    const { container, rerender } = renderSplit({
      leftGroup: withJpg('ref-left'),
      rightGroup: withJpg('cand-1'),
      isLeftPinned: true,
    });
    const imgs = container.querySelectorAll('img');
    const leftPane = imgs[0].parentElement as HTMLElement;

    fireEvent.doubleClick(leftPane, { clientX: 800, clientY: 300 });
    fireEvent.click(screen.getByLabelText('切换双图联动同步缩放'));

    rerender(
      <SplitCompareViewport
        leftGroup={withJpg('ref-left')}
        rightGroup={withJpg('cand-2')}
        isLeftPinned={true}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
      />,
    );

    const updatedImgs = container.querySelectorAll('img');
    expect(readTransform(updatedImgs[0])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(readTransform(updatedImgs[1])).toMatchObject({ scale: 1, x: 0, y: 0 });
  });

  it('无钉选同时推进两栏且未锁定缩放时，两栏同时复位到适应', () => {
    const { container, rerender } = renderSplit({
      leftGroup: withJpg('a-1'),
      rightGroup: withJpg('b-1'),
    });
    const imgs = container.querySelectorAll('img');
    fireEvent.doubleClick(imgs[0].parentElement as HTMLElement, { clientX: 800, clientY: 300 });
    expect(readTransform(imgs[0]).scale).toBe(2.5);

    rerender(
      <SplitCompareViewport
        leftGroup={withJpg('a-2')}
        rightGroup={withJpg('b-2')}
        isLeftPinned={false}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
      />,
    );

    const updatedImgs = container.querySelectorAll('img');
    expect(readTransform(updatedImgs[0])).toMatchObject({ scale: 1, x: 0, y: 0 });
    expect(readTransform(updatedImgs[1])).toMatchObject({ scale: 1, x: 0, y: 0 });
  });

  it('独立缩放后重新开启联动：立即将两栏对齐到当前活跃栏的倍率与夹紧位置', () => {
    const { container } = renderSplit({
      leftGroup: withJpg('ref-left'),
      rightGroup: withJpg('cand-1'),
    });
    const imgs = container.querySelectorAll('img');
    const rightPane = imgs[1].parentElement as HTMLElement;

    // 切到独立模式并放大右栏到 2.5x（右栏成为 activePane）
    fireEvent.click(screen.getByLabelText('切换双图联动同步缩放'));
    fireEvent.doubleClick(rightPane, { clientX: 800, clientY: 300 });
    expect(readTransform(imgs[0])).toMatchObject({ scale: 1, x: 0, y: 0 });
    expect(readTransform(imgs[1])).toMatchObject({ scale: 2.5, x: -300, y: 150 });

    // 重新开启联动：两栏立即对齐到活跃右栏的 2.5x 与平移量
    fireEvent.click(screen.getByLabelText('切换双图联动同步缩放'));
    expect(readTransform(imgs[0])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(readTransform(imgs[1])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
  });

  it('开启锁定缩放后推进候选图保留双栏缩放与平移，并暴露 aria-pressed 与快捷键提示', () => {
    const zoomLockRef = { current: () => {} } as React.MutableRefObject<() => void>;
    const { container, rerender } = renderSplit({
      leftGroup: withJpg('ref-left'),
      rightGroup: withJpg('cand-1'),
      isLeftPinned: true,
      zoomLockRef,
    });

    const lockBtn = screen.getByRole('button', { name: '切换锁定缩放' });
    expect(lockBtn).toHaveAttribute('aria-pressed', 'false');
    expect(lockBtn.getAttribute('title')).toContain('Shift + Z');

    fireEvent.click(lockBtn);
    expect(lockBtn).toHaveAttribute('aria-pressed', 'true');

    const imgs = container.querySelectorAll('img');
    const leftPane = imgs[0].parentElement as HTMLElement;
    fireEvent.doubleClick(leftPane, { clientX: 800, clientY: 300 });
    expect(readTransform(imgs[0])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(readTransform(imgs[1])).toMatchObject({ scale: 2.5, x: -300, y: 150 });

    // 推进右栏到 cand-2：两栏均保留锁定缩放与平移
    rerender(
      <SplitCompareViewport
        leftGroup={withJpg('ref-left')}
        rightGroup={withJpg('cand-2')}
        isLeftPinned={true}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
        zoomLockRef={zoomLockRef}
      />,
    );
    const updatedImgs = container.querySelectorAll('img');
    expect(readTransform(updatedImgs[0])).toMatchObject({ scale: 2.5, x: -300, y: 150 });
    expect(readTransform(updatedImgs[1])).toMatchObject({ scale: 2.5, x: -300, y: 150 });

    // 右栏加载更窄竖图时，onLoad 重夹紧双栏公共边界（maxX = (500*2.5 - 1200)/2 = 25）
    const rightPane = updatedImgs[1].parentElement as HTMLElement;
    Object.defineProperty(leftPane, 'clientWidth', { value: 1200, configurable: true });
    Object.defineProperty(leftPane, 'clientHeight', { value: 800, configurable: true });
    Object.defineProperty(rightPane, 'clientWidth', { value: 1200, configurable: true });
    Object.defineProperty(rightPane, 'clientHeight', { value: 800, configurable: true });
    Object.defineProperty(updatedImgs[1], 'offsetWidth', { value: 500, configurable: true });
    Object.defineProperty(updatedImgs[1], 'offsetHeight', { value: 800, configurable: true });
    fireEvent.load(updatedImgs[1]);

    expect(readTransform(updatedImgs[0])).toMatchObject({ scale: 2.5, x: -25, y: 150 });
    expect(readTransform(updatedImgs[1])).toMatchObject({ scale: 2.5, x: -25, y: 150 });
  });
});

describe('SplitCompareViewport —— 共享集合空状态与单窗格占位', () => {
  it('可见集合为空时整幅渲染共享 ViewportEmptyStateView 并触发主/次恢复动作', () => {
    const onClearSearch = vi.fn();
    const onResetFilter = vi.fn();
    renderSplit({
      leftGroup: undefined,
      rightGroup: undefined,
      emptyState: {
        kind: 'combined_empty',
        title: '当前筛选与搜索下没有照片',
        description: '顶部筛选和宫格搜索条件同时生效且没有匹配的照片。',
        actionLabel: '清空搜索',
        onAction: onClearSearch,
        secondaryActionLabel: '重置筛选',
        onSecondaryAction: onResetFilter,
      },
    });

    expect(screen.getByText('当前筛选与搜索下没有照片')).toBeInTheDocument();
    expect(screen.queryByText('左侧未选择')).toBeNull();
    expect(screen.queryByText('右侧未选择')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(onClearSearch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(onResetFilter).toHaveBeenCalledTimes(1);
  });

  it('有可见照片且仅一侧未选时保留窗格级未选择占位', () => {
    renderSplit({
      leftGroup: withJpg('left-only'),
      rightGroup: undefined,
      emptyState: {
        kind: 'unselected',
        title: '未选择照片',
        description: '从右侧宫格列表中选择一张照片。',
      },
    });

    expect(screen.getByText('left-only')).toBeInTheDocument();
    expect(screen.getByText('右侧未选择')).toBeInTheDocument();
    expect(screen.queryByText('未选择照片')).toBeNull();
  });
});
