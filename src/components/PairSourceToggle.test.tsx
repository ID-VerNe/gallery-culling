/**
 * 配对照片（RAW+JPG）图像源切换端到端组件契约测试：
 *  - PreviewViewport：默认 JPG、切 RAW 渲染 LUMEN 预览、禁用 CSS 调色滤镜、
 *    设置 data-lumen-active、LUMEN 失败静默回退 JPG、按 Z / 双击触发 1:1 RAW 细节、
 *    切回 JPG 取消在飞 RAW 细节；
 *  - SplitCompareViewport：双窗格支持 pairSourceMode 并上报 sourceBadge / lumenActive；
 *  - BeforeAfterViewport：前后窗格支持 pairSourceMode，不叠加 CSS 滤镜；
 *  - useKeyboardShortcuts：Shift+R 切换源，裸 R 仍清星级/旗标，J 仍切溢出叠加层。
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { PreviewViewport } from './PreviewViewport';
import { SplitCompareViewport } from './SplitCompareViewport';
import { BeforeAfterViewport } from './BeforeAfterViewport';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import * as imageAnalysis from '../utils/imageAnalysis';
import {
  invokeCount,
  mockInvokeCommand,
  mockInvokeError,
  setInvokeHandler,
} from '../test/setup';
import { jpgFile, makeGroup, rawFile } from '../test/factories';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { LumenStatus } from '../types';

const lumenAvailable: LumenStatus = {
  available: true,
  enabled: true,
  pinnedVersion: '1.6.0',
  foundVersion: '1.6.0',
  detail: 'ok',
};

const pairedGroup = (id = 'pair1') =>
  makeGroup(id, {
    status: 'COMPLETE',
    jpg: jpgFile(id, 'D:/shoot'),
    raw: rawFile(id, 'NEF', 'D:/shoot'),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PreviewViewport —— RAW+JPG 图像源切换与 1:1 细节', () => {
  it('默认 JPG 模式零 LUMEN 请求，切到 RAW 渲染 LUMEN 预览、禁用 CSS 滤镜并同步溢出叠加层', async () => {
    const renderSpy = vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'C:/cache/pair1-1600.jpg',
      width: 1600,
      original: false,
      cached: false,
    });

    const onActiveSourceChange = vi.fn();
    const { container, rerender } = render(
      <PreviewViewport
        group={pairedGroup()}
        tone={{ ...DEFAULT_TONE, exposure: 1.2 }}
        lumenStatus={lumenAvailable}
        pairSourceMode="jpg"
        showHighlightClipping={true}
        onActiveSourceChange={onActiveSourceChange}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.src).toContain('D:/shoot/pair1.jpg');
    expect(img.dataset.lumenActive).toBeUndefined();
    expect(img.style.filter).toContain('brightness(');
    expect(screen.getByTestId('viewport-source-badge')).toHaveTextContent('JPG');
    expect(invokeCount('lumen_preview_cmd')).toBe(0);

    // 切换到 RAW 源
    rerender(
      <PreviewViewport
        group={pairedGroup()}
        tone={{ ...DEFAULT_TONE, exposure: 1.2 }}
        lumenStatus={lumenAvailable}
        pairSourceMode="raw"
        showHighlightClipping={true}
        onActiveSourceChange={onActiveSourceChange}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('img')?.src).toContain('C:/cache/pair1-1600.jpg');
      expect(onActiveSourceChange).toHaveBeenLastCalledWith('raw');
      expect(renderSpy).toHaveBeenLastCalledWith(
        expect.any(HTMLCanvasElement),
        expect.any(HTMLImageElement),
        expect.objectContaining({ toneFilter: 'none' }),
      );
    });

    const rawImg = container.querySelector('img') as HTMLImageElement;
    expect(rawImg.dataset.lumenActive).toBe('true');
    expect(rawImg.style.filter).toBe('none');
    expect(screen.getByTestId('viewport-source-badge')).toHaveTextContent('RAW · LUMEN');
  });

  it('RAW 模式下 LUMEN 解码失败时静默回退到配对 JPG，徽标回落为 JPG', async () => {
    mockInvokeError('lumen_preview_cmd', new Error('corrupt raw'));
    const onActiveSourceChange = vi.fn();

    const { container } = render(
      <PreviewViewport
        group={pairedGroup()}
        lumenStatus={lumenAvailable}
        pairSourceMode="raw"
        onActiveSourceChange={onActiveSourceChange}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(invokeCount('lumen_preview_cmd')).toBe(1);
      expect(onActiveSourceChange).toHaveBeenLastCalledWith('jpg');
    });
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.src).toContain('D:/shoot/pair1.jpg');
    expect(img.dataset.lumenActive).toBeUndefined();
    expect(screen.getByTestId('viewport-source-badge')).toHaveTextContent('JPG');
  });

  it('RAW 模式下按 Z 触发全分辨率 1:1 RAW 细节；切回 JPG 取消等待并不被陈旧 RAW 帧覆盖', async () => {
    let releaseDetail: ((v: unknown) => void) | null = null;
    setInvokeHandler((cmd) => {
      if (cmd === 'lumen_preview_cmd') {
        return {
          previewPath: 'C:/cache/pair1-1600.jpg',
          width: 1600,
          original: false,
          cached: true,
        };
      }
      if (cmd === 'lumen_detail_cmd') {
        return new Promise((res) => {
          releaseDetail = res;
        });
      }
      return undefined;
    });

    const oneToOneRef = React.createRef<() => void>() as React.MutableRefObject<() => void>;
    oneToOneRef.current = () => {};

    const { container, rerender } = render(
      <PreviewViewport
        group={pairedGroup()}
        lumenStatus={lumenAvailable}
        pairSourceMode="raw"
        oneToOneRef={oneToOneRef}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector('img')?.src).toContain('C:/cache/pair1-1600.jpg'),
    );

    // 按 Z 触发 1:1 RAW 细节
    act(() => {
      oneToOneRef.current();
    });

    expect(invokeCount('lumen_detail_cmd')).toBe(1);
    expect(screen.getByText(/正在生成 1:1 细节/)).toBeInTheDocument();

    // 在 1:1 RAW 细节渲染中切回 JPG
    rerender(
      <PreviewViewport
        group={pairedGroup()}
        lumenStatus={lumenAvailable}
        pairSourceMode="jpg"
        oneToOneRef={oneToOneRef}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    expect(screen.queryByText(/正在生成 1:1 细节/)).toBeNull();
    expect(container.querySelector('img')?.src).toContain('D:/shoot/pair1.jpg');

    // 放行在飞的 RAW 细节结果：绝不覆盖 JPG
    await act(async () => {
      releaseDetail?.({
        detailPath: 'C:/cache/pair1-detail.jpg',
        cached: false,
        elapsedMs: 6500,
      });
    });

    expect(container.querySelector('img')?.src).toContain('D:/shoot/pair1.jpg');
    expect(screen.getByTestId('viewport-source-badge')).toHaveTextContent('JPG');
  });

  it('RAW 模式下 1:1 细节完成后显示 RAW · LUMEN · 1:1 徽标且不叠加 CSS 滤镜', async () => {
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'C:/cache/pair1-1600.jpg',
      width: 1600,
      original: false,
      cached: true,
    });
    mockInvokeCommand('lumen_detail_cmd', {
      detailPath: 'C:/cache/pair1-detail.jpg',
      cached: false,
      elapsedMs: 1200,
    });

    const oneToOneRef = React.createRef<() => void>() as React.MutableRefObject<() => void>;
    oneToOneRef.current = () => {};

    const { container } = render(
      <PreviewViewport
        group={pairedGroup()}
        tone={{ ...DEFAULT_TONE, exposure: 1.0 }}
        lumenStatus={lumenAvailable}
        pairSourceMode="raw"
        oneToOneRef={oneToOneRef}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector('img')?.src).toContain('C:/cache/pair1-1600.jpg'),
    );

    act(() => {
      oneToOneRef.current();
    });

    await waitFor(() =>
      expect(container.querySelector('img')?.src).toContain('C:/cache/pair1-detail.jpg'),
    );
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.dataset.lumenActive).toBe('true');
    expect(img.style.filter).toBe('none');
    expect(screen.getByTestId('viewport-source-badge')).toHaveTextContent('RAW · LUMEN · 1:1');
  });
});

describe('SplitCompareViewport & BeforeAfterViewport —— RAW+JPG 图像源切换', () => {
  it('SplitCompareViewport 在 RAW 模式下双窗格均渲染 LUMEN 预览并上报 RAW 直方图源', async () => {
    mockInvokeCommand('lumen_preview_cmd', (args) => ({
      previewPath: `C:/cache/${String(args?.filePath).includes('left') ? 'left' : 'right'}-raw.jpg`,
      width: 1600,
      original: false,
      cached: false,
    }));
    const onHistogramSourceChange = vi.fn();

    const { container } = render(
      <SplitCompareViewport
        leftGroup={pairedGroup('left')}
        rightGroup={pairedGroup('right')}
        isLeftPinned={false}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
        lumenStatus={lumenAvailable}
        pairSourceMode="raw"
        getTone={() => ({ ...DEFAULT_TONE, exposure: 1.0 })}
        onHistogramSourceChange={onHistogramSourceChange}
      />,
    );

    await waitFor(() => {
      const imgs = container.querySelectorAll('img');
      expect(imgs).toHaveLength(2);
      expect(imgs[0].src).toContain('left-raw.jpg');
      expect(imgs[1].src).toContain('right-raw.jpg');
      expect(onHistogramSourceChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceBadge: 'raw', lumenActive: true }),
      );
    });

    const imgs = container.querySelectorAll('img');
    expect(imgs[0].dataset.lumenActive).toBe('true');
    expect(imgs[1].dataset.lumenActive).toBe('true');
    expect(imgs[0].style.filter).toBe('none');
    expect(imgs[1].style.filter).toBe('none');
    expect(screen.getByTestId('split-source-badge-left')).toHaveTextContent('RAW');
    expect(screen.getByTestId('split-source-badge-right')).toHaveTextContent('RAW');
  });

  it('BeforeAfterViewport 在 RAW 模式下前后窗格均渲染 LUMEN 预览且禁用 CSS 滤镜', async () => {
    mockInvokeCommand('lumen_preview_cmd', (args) => ({
      previewPath: args?.original ? 'C:/cache/pair1-before-raw.jpg' : 'C:/cache/pair1-after-raw.jpg',
      width: 1600,
      original: Boolean(args?.original),
      cached: false,
    }));
    const onHistogramSourceChange = vi.fn();

    const { container } = render(
      <BeforeAfterViewport
        group={pairedGroup()}
        tone={{ ...DEFAULT_TONE, exposure: 1.5 }}
        lumenStatus={lumenAvailable}
        pairSourceMode="raw"
        onHistogramSourceChange={onHistogramSourceChange}
      />,
    );

    await waitFor(() => {
      const imgs = container.querySelectorAll('img');
      expect(imgs).toHaveLength(2);
      expect(imgs[0].src).toContain('pair1-before-raw.jpg');
      expect(imgs[1].src).toContain('pair1-after-raw.jpg');
      expect(onHistogramSourceChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceBadge: 'raw', lumenActive: true }),
      );
    });

    const imgs = container.querySelectorAll('img');
    expect(imgs[0].dataset.lumenActive).toBe('true');
    expect(imgs[1].dataset.lumenActive).toBe('true');
    expect(imgs[1].style.filter).toBe('none');
    expect(screen.getByTestId('before-source-badge')).toHaveTextContent('RAW');
    expect(screen.getByTestId('after-source-badge')).toHaveTextContent('RAW');
  });
});

describe('useKeyboardShortcuts —— Shift+R / R / J 互不干扰', () => {
  it.each<['left_hand' | 'lightroom_classic']>([['left_hand'], ['lightroom_classic']])(
    '在 %s 预设下 Shift+R 切换源、裸 R 清除星级与旗标、J 切换溢出叠加层',
    (preset) => {
      const onTogglePairSource = vi.fn();
      const onClear = vi.fn();
      const onToggleClipping = vi.fn();

      renderHook(() =>
        useKeyboardShortcuts({
          onPrev: vi.fn(),
          onNext: vi.fn(),
          onRate: vi.fn(),
          onFlag: vi.fn(),
          onClear,
          onOpenExternal: vi.fn(),
          onToggleCompare: vi.fn(),
          onToggleClipping,
          onTogglePairSource,
          shortcutPreset: preset,
        }),
      );

      // Shift+R -> 切换图像源，不触发 onClear
      fireEvent.keyDown(window, { code: 'KeyR', key: 'R', shiftKey: true });
      expect(onTogglePairSource).toHaveBeenCalledTimes(1);
      expect(onClear).not.toHaveBeenCalled();

      // 长按重复 Shift+R -> 忽略
      fireEvent.keyDown(window, { code: 'KeyR', key: 'R', shiftKey: true, repeat: true });
      expect(onTogglePairSource).toHaveBeenCalledTimes(1);

      // 裸 R -> 清除评级与旗标，不触发 onTogglePairSource
      fireEvent.keyDown(window, { code: 'KeyR', key: 'r', shiftKey: false });
      expect(onClear).toHaveBeenCalledTimes(1);
      expect(onTogglePairSource).toHaveBeenCalledTimes(1);

      // J -> 切换溢出叠加层
      fireEvent.keyDown(window, { code: 'KeyJ', key: 'j', shiftKey: false });
      expect(onToggleClipping).toHaveBeenCalledTimes(1);
    },
  );
});
