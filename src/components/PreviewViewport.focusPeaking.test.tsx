import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PreviewViewport } from './PreviewViewport';
import * as imageAnalysis from '../utils/imageAnalysis';
import { jpgFile, makeGroup, rawFile } from '../test/factories';
import { DEFAULT_TONE } from '../utils/autoTone';
import { api } from '../services/api';

const group = makeGroup('g1', { jpg: jpgFile('g1', 'D:/shoot') });
const rawOnlyGroup = makeGroup('g-raw', {
  raw: rawFile('g-raw', 'D:/shoot'),
  status: 'RAW_ONLY',
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PreviewViewport —— 实时峰值对焦叠加层 (K)', () => {
  it('开启峰值对焦后渲染独立画布与左上角状态胶囊，并与缩放/平移 transform 同步', async () => {
    const peakingSpy = vi.spyOn(imageAnalysis, 'renderFocusPeakingOverlay').mockReturnValue(true);

    const { container, rerender } = render(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE }}
        focusPeakingEnabled={false}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('focus-peaking-overlay-canvas')).toBeNull();
    expect(screen.queryByTestId('focus-peaking-badge')).toBeNull();

    rerender(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE }}
        focusPeakingEnabled={true}
        focusPeakingSensitivity="high"
        focusPeakingColor="magenta"
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    const canvas = screen.getByTestId('focus-peaking-overlay-canvas') as HTMLCanvasElement;
    const badge = screen.getByTestId('focus-peaking-badge');
    const img = container.querySelector('img') as HTMLImageElement;
    const wheelHost = container.firstElementChild as HTMLElement;

    expect(canvas).toBeInTheDocument();
    expect(badge).toHaveTextContent('峰值对焦 · 高');
    await waitFor(() =>
      expect(peakingSpy).toHaveBeenCalledWith(
        expect.any(HTMLCanvasElement),
        expect.any(HTMLImageElement),
        expect.objectContaining({
          enabled: true,
          sensitivity: 'high',
          color: 'magenta',
        }),
      ),
    );

    fireEvent.wheel(wheelHost, { clientX: 1200, clientY: 800, deltaY: -100 });
    expect(canvas.style.transform).toBe(img.style.transform);

    // 关闭后立即移除画布与状态胶囊
    rerender(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE }}
        focusPeakingEnabled={false}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('focus-peaking-overlay-canvas')).toBeNull();
    expect(screen.queryByTestId('focus-peaking-badge')).toBeNull();
  });

  it('峰值对焦 (K) 可与高光/暗部溢出警告 (J) 同时独立工作且互不清空', async () => {
    const clipSpy = vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);
    const peakingSpy = vi.spyOn(imageAnalysis, 'renderFocusPeakingOverlay').mockReturnValue(true);

    render(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE }}
        showHighlightClipping={true}
        showShadowClipping={true}
        focusPeakingEnabled={true}
        focusPeakingSensitivity="medium"
        focusPeakingColor="emerald"
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    const clipCanvas = screen.getByTestId('clipping-overlay-canvas');
    const peakingCanvas = screen.getByTestId('focus-peaking-overlay-canvas');
    expect(clipCanvas).not.toBe(peakingCanvas);

    await waitFor(() => {
      expect(clipSpy).toHaveBeenCalled();
      expect(peakingSpy).toHaveBeenCalled();
    });
  });

  it('开启峰值对焦永不触发 1:1 LUMEN RAW 细节解码 (getLumenDetail)', async () => {
    const detailSpy = vi.spyOn(api, 'getLumenDetail');
    vi.spyOn(imageAnalysis, 'renderFocusPeakingOverlay').mockReturnValue(true);

    render(
      <PreviewViewport
        group={rawOnlyGroup}
        lumenStatus={{
          available: true,
          enabled: true,
          pinnedVersion: '1.6.0',
          foundVersion: '1.6.0',
          detail: 'ok',
        }}
        focusPeakingEnabled={true}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    expect(detailSpy).not.toHaveBeenCalled();
  });
});
