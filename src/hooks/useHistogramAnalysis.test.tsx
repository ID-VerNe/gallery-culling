import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useHistogramAnalysis } from './useHistogramAnalysis';
import * as imageAnalysis from '../utils/imageAnalysis';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { HistogramData } from '../utils/imageAnalysis';

function makeHistogram(highlightClipPct: number, shadowClipPct: number): HistogramData {
  return {
    r: new Uint32Array(256),
    g: new Uint32Array(256),
    b: new Uint32Array(256),
    luma: new Uint32Array(256),
    totalPixels: 100,
    highlightClipPct,
    shadowClipPct,
    maxCount: 10,
  };
}

function makeLoadedImg(src: string): HTMLImageElement {
  const img = new Image();
  img.src = src;
  Object.defineProperty(img, 'complete', { value: true, configurable: true });
  Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: 800, configurable: true });
  return img;
}

describe('useHistogramAnalysis', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('computes immediately on photo load/change and debounces continuous tone slider drags', () => {
    const spy = vi
      .spyOn(imageAnalysis, 'analyzeImageHistogram')
      .mockImplementation((_img, opts) =>
        opts?.toneFilter && opts.toneFilter !== 'none'
          ? makeHistogram(4.2, 0.5)
          : makeHistogram(1.0, 2.0),
      );

    const img = makeLoadedImg('https://example.com/a.jpg');
    const { result, rerender } = renderHook(
      ({ photoId, tone, isHoldOriginal }) =>
        useHistogramAnalysis({
          imgElement: img,
          photoId,
          tone,
          isHoldOriginal,
          enabled: true,
          debounceMs: 60,
        }),
      {
        initialProps: {
          photoId: 'p1',
          tone: DEFAULT_TONE,
          isHoldOriginal: false,
        },
      },
    );

    // Immediate on first mount
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('ready');
    expect(result.current.histogram?.highlightClipPct).toBe(1.0);

    // Continuous slider drags -> debounced
    rerender({ photoId: 'p1', tone: { ...DEFAULT_TONE, exposure: 0.5 }, isHoldOriginal: false });
    rerender({ photoId: 'p1', tone: { ...DEFAULT_TONE, exposure: 1.0 }, isHoldOriginal: false });
    rerender({ photoId: 'p1', tone: { ...DEFAULT_TONE, exposure: 1.5 }, isHoldOriginal: false });

    // Still 1 call before 60ms elapses
    expect(spy).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(60);
    });

    expect(spy).toHaveBeenCalledTimes(2);
    expect(result.current.histogram?.highlightClipPct).toBe(4.2);

    // Holding V (isHoldOriginal=true) -> immediate recompute with toneFilter='none'
    rerender({ photoId: 'p1', tone: { ...DEFAULT_TONE, exposure: 1.5 }, isHoldOriginal: true });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenLastCalledWith(
      img,
      expect.objectContaining({ toneFilter: 'none' }),
    );
    expect(result.current.histogram?.highlightClipPct).toBe(1.0);

    // Switching photo -> immediate recompute
    rerender({ photoId: 'p2', tone: { ...DEFAULT_TONE, exposure: 1.5 }, isHoldOriginal: false });
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it('reports unavailable status instead of zeroed data when sampling fails', () => {
    vi.spyOn(imageAnalysis, 'analyzeImageHistogram').mockReturnValue(null);
    const img = makeLoadedImg('https://example.com/tainted.jpg');

    const { result } = renderHook(() =>
      useHistogramAnalysis({
        imgElement: img,
        photoId: 'p1',
        tone: DEFAULT_TONE,
        enabled: true,
      }),
    );

    expect(result.current.status).toBe('unavailable');
    expect(result.current.histogram).toBeNull();
  });

  it('recomputes immediately with toneFilter="none" when lumenActive flips to true', () => {
    const spy = vi
      .spyOn(imageAnalysis, 'analyzeImageHistogram')
      .mockImplementation((_img, opts) =>
        opts?.toneFilter === 'none' ? makeHistogram(0.2, 0.1) : makeHistogram(5.0, 2.0),
      );

    const img = makeLoadedImg('https://example.com/a.jpg');
    const { result, rerender } = renderHook(
      ({ lumenActive }: { lumenActive: boolean }) =>
        useHistogramAnalysis({
          imgElement: img,
          photoId: 'p1',
          tone: { ...DEFAULT_TONE, exposure: 1.2 },
          lumenActive,
          enabled: true,
          debounceMs: 60,
        }),
      { initialProps: { lumenActive: false } },
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.current.histogram?.highlightClipPct).toBe(5.0);

    // Switch to LUMEN RAW -> must recompute immediately (no 60ms wait) with toneFilter='none'
    rerender({ lumenActive: true });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(
      img,
      expect.objectContaining({ toneFilter: 'none' }),
    );
    expect(result.current.histogram?.highlightClipPct).toBe(0.2);
  });
});
