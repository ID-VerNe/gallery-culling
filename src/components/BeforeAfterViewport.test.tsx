/**
 * 前后对照视口的缩放与空态护栏（§6 第 11 行「三个视口缩放与翻页」的 Before/After 部分）。
 *
 * 该组件在批次 B 被改造过：`syncLock`（联动锁焦）默认 **true**，关闭后两侧各自持
 * `scale`/位置，并有 `activePane: 'before' | 'after'`（± 与手势只作用于它）。
 * 本文件把「联动 = 两侧同值 / 独立 = 只动当前窗格 / 独立读数分列两侧」钉住，
 * 与 `SplitCompareViewport.test.tsx` 的独立缩放口径对称。
 *
 * 观察到的偏差（已在批次 D 修复，记录备查）：本组件的 props 曾声明
 * `onPrev?`/`onNext?`，App 也确实传了 `handlePrev`/`handleNext`，但组件**从未消费**
 * 它们（无「上一张/下一张」按钮，也不像 `PreviewViewport` 那样有 ChevronLeft/Right
 * 覆盖层）—— 属半成品接线 / 死 API 面。`SplitCompareViewport` 从一开始就没有这对
 * props。处理方式：**删除**这两个未被消费的 props 与 App 侧的传参（而非新增翻页 UI，
 * 那是需要产品确认的功能变更）。因此「点击翻页按钮触发 onPrev/onNext」在本组件上
 * 依旧不成立 —— 翻页由 App 的全局快捷键与单图视口承担。这里不写「永远查不到按钮」
 * 的假用例，只如实说明。
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import viewportSource from './BeforeAfterViewport.tsx?raw';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { BeforeAfterViewport } from './BeforeAfterViewport';
import { jpgFile, makeGroup, rawFile } from '../test/factories';
import { invokeCalls, mockInvokeCommand } from '../test/setup';
import * as imageAnalysis from '../utils/imageAnalysis';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { LumenStatus } from '../types';

const AVAILABLE: LumenStatus = {
  available: true,
  enabled: true,
  pinnedVersion: '1.0.0',
  foundVersion: '1.0.0',
  detail: 'ok',
};

afterEach(() => {
  vi.restoreAllMocks();
});

const withJpg = (id: string) => makeGroup(id, { jpg: jpgFile(id, 'D:/shoot') });

function renderBA(props: Partial<ComponentProps<typeof BeforeAfterViewport>> = {}) {
  const { container, rerender } = render(
    <BeforeAfterViewport
      group={withJpg('IMG_0001')}
      {...props}
    />,
  );
  // DOM 顺序即 [before, after]：两个窗格各一张 <img>。
  return { imgs: container.querySelectorAll('img'), container, rerender };
}

/** 关闭联动锁焦，进入「独立对照」。 */
const unlock = () => fireEvent.click(screen.getByLabelText('切换前后两图联动缩放'));

describe('BeforeAfterViewport —— 联动/独立缩放', () => {
  it('联动开启（默认）时，放大按钮让两侧同步缩放', () => {
    const { imgs } = renderBA();
    expect(imgs).toHaveLength(2);
    expect(imgs[0].style.transform).toContain('scale(1)');
    expect(imgs[1].style.transform).toContain('scale(1)');

    fireEvent.click(screen.getByLabelText('放大'));

    expect(imgs[0].style.transform).toContain('scale(1.25)');
    expect(imgs[1].style.transform).toContain('scale(1.25)');
    // 联动时只有合并读数（单值）。
    expect(screen.getByLabelText('当前缩放 125%')).toBeInTheDocument();
  });

  it('关闭联动后，放大只作用于当前窗格（默认 after），另一侧纹丝不动', () => {
    const { imgs } = renderBA();
    unlock();

    fireEvent.click(screen.getByLabelText('放大'));

    expect(imgs[1].style.transform).toContain('scale(1.25)'); // after 变
    expect(imgs[0].style.transform).toContain('scale(1)'); // before 不变
  });

  it('独立模式把焦点切到 before 窗格后，放大只作用于 before', () => {
    const { imgs } = renderBA();
    unlock();

    // 在 before 窗格按下鼠标即把 activePane 切到 before（与拖拽/滚轮同一入口）。
    fireEvent.mouseDown(imgs[0].parentElement as HTMLElement, { button: 0 });
    fireEvent.click(screen.getByLabelText('放大'));

    expect(imgs[0].style.transform).toContain('scale(1.25)'); // before 变
    expect(imgs[1].style.transform).toContain('scale(1)'); // after 不变
  });

  it('独立模式的读数分别显示前/后两侧缩放值，并标出聚焦窗格', () => {
    renderBA();
    unlock();

    // 初始两侧都处于「适应」（scale=1），焦点默认在 after。
    // V-01：fit 态读数走 scaleLabel，显示「适应」而非「100%」——原先这里
    // 硬编码 Math.round(scale*100)+'%'，与 Preview/Split 的「适应」措辞不一致，
    // 且同一组件内重置 tooltip 用的却是 scaleLabel，自相矛盾。
    expect(
      screen.getByLabelText('当前缩放：前 适应，后 适应（聚焦后图）'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('放大'));
    // 只有 after 变，before 保持 —— 这正是「独立读数分列两侧」的证据。
    expect(
      screen.getByLabelText('当前缩放：前 适应，后 125%（聚焦后图）'),
    ).toBeInTheDocument();
  });
});

describe('BeforeAfterViewport —— 空态', () => {
  it('没有 group 时渲染统一的空态文案，而不是崩溃', () => {
    render(
      <BeforeAfterViewport
        emptyState={{ title: '未加载照片', description: '选择 JPG 或 RAW 文件夹。' }}
      />,
    );

    expect(screen.getByText('未加载照片')).toBeInTheDocument();
    expect(screen.getByText('选择 JPG 或 RAW 文件夹。')).toBeInTheDocument();
    // 空态下不应残留任何图片或缩放控件。
    expect(screen.queryAllByRole('img')).toHaveLength(0);
    expect(screen.queryByLabelText('放大')).toBeNull();
  });
});

/**
 * 常驻状态栏替代悬浮底栏（issue #62）。
 *
 * 前后对照视口原先复制了单图视口那套底板 + 手柄；现在评分 / 旗标 / 色标
 * 统一由窗口底部的 `BottomBar` 承载（同一组件、同一分组），视口内不得残留
 * 任何底栏，也不得留下永久遮挡照片的胶囊。
 */
describe('BeforeAfterViewport —— 不再有悬浮底栏（issue #62）', () => {
  it('视口内没有底板、手柄与旧分组，照片区有坐标锚点', () => {
    const { container } = renderBA();

    expect(container.querySelector('[data-bar-plate]')).toBeNull();
    expect(container.querySelector('[data-bar-handle]')).toBeNull();
    expect(container.querySelector('[aria-label="照片星级打分"]')).toBeNull();
    expect(container.querySelector('[aria-label="照片色标"]')).toBeNull();
    expect(container.querySelector('[data-viewport-photo]')).not.toBeNull();
  });

  it('不留下 hover / 位移 / 命中层那套旧机制', () => {
    const { container } = renderBA();

    expect(container.querySelectorAll('[class*="group-hover"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-bar-hit-area]')).toHaveLength(0);
  });

  it('顶部控制条与两个窗格不受影响（只搬底栏，不动几何）', () => {
    const { container } = renderBA();

    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(screen.getByLabelText('放大')).toBeInTheDocument();
  });
});

/**
 * 浮层胶囊圆角定档（issue #40 · PA-7）。
 *
 * 同屏 `top-3` 区域里，两个左右徽章胶囊曾是 `rounded-lg`（8px），而同一组件的
 * loading / 未调色提示已是 `rounded-md`（6px）——一条视口里两种圆角并存。
 * 定档结论：浮层胶囊统一 `rounded-md`，面板（`Modal.tsx` 的 `rounded-xl` / 12px）
 * 保持另一层级，两者刻意不拍平。
 *
 * jsdom 目视不了 8px 与 6px，这里钉**档位**：取值瞄的是源文件里徽章胶囊
 * className 的圆角子串，有人写回 `rounded-lg` 即红（本 issue 的墓碑）。
 */
describe('BeforeAfterViewport —— 浮层胶囊圆角定档（issue #40）', () => {
  it('「原片 (Before)」徽章胶囊圆角是 rounded-md，不是 rounded-lg，且位于弹性防碰撞行内', () => {
    // Before 徽章已迁入 inset-x-3 top-3 弹性防碰撞行，以「底色 + 虚化 + 内边距」锁定该徽章并检查圆角。
    expect(viewportSource).toContain(
      'absolute inset-x-3 top-3 flex items-start justify-between gap-2 pointer-events-none',
    );
    const badge = viewportSource.match(
      /bg-background-base\/85 backdrop-blur-xl px-3 py-1\.5 (rounded-\S+) text-xs text-white\/80 flex items-center gap-2 border border-white\/15 select-text pointer-events-auto min-w-0/,
    );
    expect(badge).not.toBeNull();
    expect(badge?.[1]).toBe('rounded-md');
  });

  it('「精修 / 调色 (After)」徽章胶囊圆角是 rounded-md，不是 rounded-lg', () => {
    const badge = viewportSource.match(
      /absolute top-3 right-3 bg-background-base\/85 backdrop-blur-xl px-3 py-1\.5 (rounded-\S+)/,
    );
    expect(badge).not.toBeNull();
    expect(badge?.[1]).toBe('rounded-md');
  });
});

describe('BeforeAfterViewport —— After 窗格破图恢复', () => {
  it('After 窗格触发 onError 后仅替换该窗格为重试占位，点击重试或切换照片后恢复', () => {
    const g1 = makeGroup('IMG_0001', {
      jpg: jpgFile('IMG_0001', 'D:/shoot'),
      edited: {
        name: 'IMG_0001_edited.jpg',
        extension: 'jpg',
        path: 'D:/shoot/IMG_0001_edited.jpg',
        size: 1,
        mtime: 0,
      },
    });
    const { container, rerender } = render(<BeforeAfterViewport group={g1} />);
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(2);

    // 触发 After <img> 破图
    fireEvent.error(imgs[1]);

    // Before 窗格图片保持完好，After 窗格展示带「重试加载」按钮的占位
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(screen.getByText('精修图加载失败')).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: '重试加载' });

    fireEvent.click(retryBtn);
    const retriedImgs = container.querySelectorAll('img');
    expect(retriedImgs).toHaveLength(2);
    expect(retriedImgs[1].getAttribute('src')).toBe(
      'asset://localhost/D:/shoot/IMG_0001_edited.jpg?retry=1',
    );

    // 再次破图后切换 edited 路径，应自动复位 afterBroken
    fireEvent.error(retriedImgs[1]);
    expect(screen.getByText('精修图加载失败')).toBeInTheDocument();

    const g1Updated = {
      ...g1,
      edited: {
        name: 'IMG_0001_edited_v2.jpg',
        extension: 'jpg',
        path: 'D:/shoot/IMG_0001_edited_v2.jpg',
        size: 1,
        mtime: 0,
      },
    };
    rerender(<BeforeAfterViewport group={g1Updated} />);
    expect(screen.queryByText('精修图加载失败')).toBeNull();
    expect(container.querySelectorAll('img')).toHaveLength(2);
  });
});

describe('BeforeAfterViewport —— LUMEN 原片变体、hasTone 与按住 V 守卫', () => {
  it('RAW-only 启用 LUMEN 时左栏请求 original:true、右栏请求 original:false，已调色时不显示未调色横幅', async () => {
    mockInvokeCommand('lumen_preview_cmd', (args) => ({
      previewPath: args?.original ? 'D:/cache/r1-original.jpg' : 'D:/cache/r1-edited.jpg',
      width: 1600,
      original: Boolean(args?.original),
      cached: false,
    }));

    const rawGroup = makeGroup('R1', {
      status: 'RAW_ONLY',
      raw: rawFile('R1', 'NEF', 'D:/shoot'),
      jpg: undefined,
    });
    const toned = { ...DEFAULT_TONE, exposure: 0.75 };

    const { container, rerender } = render(
      <BeforeAfterViewport group={rawGroup} tone={toned} lumenStatus={AVAILABLE} />,
    );

    await waitFor(() => {
      const imgs = container.querySelectorAll('img');
      expect(imgs).toHaveLength(2);
      expect(imgs[0].getAttribute('src')).toBe('asset://localhost/D:/cache/r1-original.jpg');
      expect(imgs[1].getAttribute('src')).toBe('asset://localhost/D:/cache/r1-edited.jpg');
    });

    const imgs = container.querySelectorAll('img');
    expect(imgs[0]).toHaveAttribute('crossorigin', 'anonymous');
    expect(imgs[1]).toHaveAttribute('crossorigin', 'anonymous');
    expect(imgs[0]).toHaveAttribute('data-lumen-active', 'true');
    expect(imgs[1]).toHaveAttribute('data-lumen-active', 'true');
    // LUMEN 渲染不叠加 CSS 滤镜，但 hasTone 仍为 true
    expect(imgs[1].style.filter).toBe('none');
    expect(screen.queryByText('尚未调色，拖动滑杆查看效果')).toBeNull();
    expect(screen.getByText(/调色预检 \(After\)/)).toBeInTheDocument();

    // 按住 V（isHoldOriginal=true）时，右栏展示左侧原片 URL 且不误闪未调色提示
    rerender(
      <BeforeAfterViewport
        group={rawGroup}
        tone={toned}
        lumenStatus={AVAILABLE}
        isHoldOriginal={true}
      />,
    );

    const holdImgs = container.querySelectorAll('img');
    expect(holdImgs[1].getAttribute('src')).toBe('asset://localhost/D:/cache/r1-original.jpg');
    expect(screen.queryByText('尚未调色，拖动滑杆查看效果')).toBeNull();
    expect(screen.queryByText(/未调色 \(After\)/)).toBeNull();
    expect(screen.getByText('正在查看原片（松开 V 键恢复）')).toBeInTheDocument();
  });

  it('JPG 已调色照片按住 V 时清除 CSS 滤镜，但不闪现未调色横幅或未调色徽章', () => {
    const toned = { ...DEFAULT_TONE, exposure: 1.0 };
    const { container, rerender } = renderBA({ tone: toned, isHoldOriginal: false });

    expect(container.querySelectorAll('img')[1].style.filter).toContain('brightness(');
    expect(screen.getByText(/调色预检 \(After\)/)).toBeInTheDocument();

    rerender(
      <BeforeAfterViewport
        group={withJpg('IMG_0001')}
        tone={toned}
        isHoldOriginal={true}
      />,
    );

    expect(container.querySelectorAll('img')[1].style.filter).toBe('none');
    expect(screen.queryByText('尚未调色，拖动滑杆查看效果')).toBeNull();
    expect(screen.queryByText(/未调色 \(After\)/)).toBeNull();
    expect(screen.getByText('正在查看原片（松开 V 键恢复）')).toBeInTheDocument();
  });
});

describe('BeforeAfterViewport —— 溢出叠加层与直方图激活窗格上报', () => {
  it('开启溢出警告时双窗格均渲染对齐的溢出画布，且默认上报右侧窗格、点击左侧切至原片', () => {
    vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);
    const onHistogramSourceChange = vi.fn();
    const toned = { ...DEFAULT_TONE, exposure: 0.8 };

    const { container } = renderBA({
      tone: toned,
      showHighlightClipping: true,
      showShadowClipping: true,
      onHistogramSourceChange,
    });

    const canvases = screen.getAllByTestId('clipping-overlay-canvas');
    expect(canvases).toHaveLength(2);
    expect(canvases[0]).toHaveAttribute('data-clipping-pane', 'before');
    expect(canvases[1]).toHaveAttribute('data-clipping-pane', 'after');

    // 默认上报右侧调色后窗格
    const imgs = container.querySelectorAll('img');
    expect(onHistogramSourceChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        imgElement: imgs[1],
        photoId: 'IMG_0001',
        tone: toned,
        paneLabel: '调色后 (After)',
      }),
    );

    // 点击左侧窗格后切换直方图采样源到原片（tone 为 undefined）
    fireEvent.mouseDown(imgs[0].parentElement as HTMLElement, { button: 0 });
    expect(onHistogramSourceChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        imgElement: imgs[0],
        photoId: 'IMG_0001',
        tone: undefined,
        paneLabel: '原片 (Before)',
      }),
    );
  });
});

describe('BeforeAfterViewport —— Luminar 精修图跳过多余 After 预览请求', () => {
  it('RAW-only 照片存在 group.edited.path 时仅触发一次 original=true 的 lumen_preview_cmd', async () => {
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'C:/cache/orig.jpg',
      width: 1200,
      original: true,
      cached: false,
    });
    const rawWithLuminar = makeGroup('IMG_RAW_01', {
      jpg: undefined,
      raw: rawFile('IMG_RAW_01', 'NEF', 'D:/shoot/RAW'),
      edited: {
        path: 'D:/shoot/Edited/IMG_RAW_01_Luminar.jpg',
        name: 'IMG_RAW_01_Luminar.jpg',
        extension: 'jpg',
        size: 123456,
        mtime: 1700000000,
      },
    });

    renderBA({ group: rawWithLuminar, lumenStatus: AVAILABLE });

    await waitFor(() => expect(invokeCalls('lumen_preview_cmd')).toHaveLength(1));
    expect(invokeCalls('lumen_preview_cmd')[0].args).toMatchObject({
      filePath: 'D:/shoot/RAW/IMG_RAW_01.NEF',
      original: true,
    });
  });
});
