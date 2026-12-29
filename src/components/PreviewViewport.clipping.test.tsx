import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PreviewViewport } from './PreviewViewport';
import * as imageAnalysis from '../utils/imageAnalysis';
import { jpgFile, makeGroup } from '../test/factories';
import { DEFAULT_TONE } from '../utils/autoTone';

const group = makeGroup('g1', { jpg: jpgFile('g1', 'D:/shoot') });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PreviewViewport —— 高光/暗部溢出叠加层', () => {
  it('未开启溢出警告时不渲染溢出画布；开启后渲染并与缩放/平移 transform 同步', async () => {
    const renderSpy = vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);

    const { container, rerender } = render(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE, exposure: 1.0 }}
        showHighlightClipping={false}
        showShadowClipping={false}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('clipping-overlay-canvas')).toBeNull();

    rerender(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE, exposure: 1.0 }}
        showHighlightClipping={true}
        showShadowClipping={true}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    const canvas = screen.getByTestId('clipping-overlay-canvas') as HTMLCanvasElement;
    const img = container.querySelector('img') as HTMLImageElement;
    const wheelHost = container.firstElementChild as HTMLElement;

    expect(canvas).toBeInTheDocument();
    await waitFor(() => expect(renderSpy).toHaveBeenCalled());

    // 滚轮缩放后，canvas 与 img 的 transform 保持逐字一致
    fireEvent.wheel(wheelHost, { clientX: 1200, clientY: 800, deltaY: -100 });
    expect(img.style.transform).toContain('translate(-150px, -100px)');
    expect(img.style.transform).toContain('scale(1.25)');
    expect(canvas.style.transform).toBe(img.style.transform);
  });

  it('按住 V 查看原片时，溢出叠加层旁路 toneFilter（传入 none）', async () => {
    const renderSpy = vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);

    const { rerender } = render(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE, exposure: 1.2 }}
        isHoldOriginal={false}
        showHighlightClipping={true}
        showShadowClipping={false}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(renderSpy).toHaveBeenLastCalledWith(
        expect.any(HTMLCanvasElement),
        expect.any(HTMLImageElement),
        expect.objectContaining({
          showHighlights: true,
          showShadows: false,
          toneFilter: expect.stringContaining('brightness('),
        }),
      ),
    );

    rerender(
      <PreviewViewport
        group={group}
        tone={{ ...DEFAULT_TONE, exposure: 1.2 }}
        isHoldOriginal={true}
        showHighlightClipping={true}
        showShadowClipping={false}
        onPrev={vi.fn()}
        onNext={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(renderSpy).toHaveBeenLastCalledWith(
        expect.any(HTMLCanvasElement),
        expect.any(HTMLImageElement),
        expect.objectContaining({
          toneFilter: 'none',
        }),
      ),
    );
  });
});
