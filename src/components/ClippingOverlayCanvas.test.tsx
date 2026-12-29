import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ClippingOverlayCanvas } from './ClippingOverlayCanvas';
import * as imageAnalysis from '../utils/imageAnalysis';
import { HISTOGRAM_DEBOUNCE_MS } from '../hooks/useHistogramAnalysis';

function makeImgRef(src: string): React.RefObject<HTMLImageElement | null> {
  const img = new Image();
  img.src = src;
  Object.defineProperty(img, 'complete', { value: true, configurable: true });
  Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
  return { current: img };
}

describe('ClippingOverlayCanvas rAF coalescing and cleanup', () => {
  let nextFrameId = 1;
  let rafQueue: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    vi.useFakeTimers();
    nextFrameId = 1;
    rafQueue = new Map();

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextFrameId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue.delete(id);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const flushRaf = () => {
    const callbacks = Array.from(rafQueue.values());
    rafQueue.clear();
    for (const cb of callbacks) cb(performance.now());
  };

  it('cancels superseded rAF callbacks on rapid photo switches and draws at most once per frame', () => {
    const renderSpy = vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);
    const imgRef = makeImgRef('https://example.com/p1.jpg');

    const { rerender } = render(
      <ClippingOverlayCanvas
        imgRef={imgRef}
        src="https://example.com/p1.jpg"
        photoId="p1"
        imageLoadToken={1}
        toneFilter="none"
        showHighlights={true}
        showShadows={false}
        transform=""
        transition=""
      />,
    );

    // Rapidly step to p2 and p3 before the first animation frame fires
    rerender(
      <ClippingOverlayCanvas
        imgRef={imgRef}
        src="https://example.com/p2.jpg"
        photoId="p2"
        imageLoadToken={2}
        toneFilter="none"
        showHighlights={true}
        showShadows={false}
        transform=""
        transition=""
      />,
    );
    rerender(
      <ClippingOverlayCanvas
        imgRef={imgRef}
        src="https://example.com/p3.jpg"
        photoId="p3"
        imageLoadToken={3}
        toneFilter="none"
        showHighlights={true}
        showShadows={false}
        transform=""
        transition=""
      />,
    );

    expect(renderSpy).not.toHaveBeenCalled();
    expect(window.cancelAnimationFrame).toHaveBeenCalledTimes(2);

    flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenLastCalledWith(
      expect.any(HTMLCanvasElement),
      imgRef.current,
      expect.objectContaining({ imageLoadToken: 3 }),
    );
  });

  it('coalesces the 60ms slider debounce timer into requestAnimationFrame and cancels on unmount', () => {
    const renderSpy = vi.spyOn(imageAnalysis, 'renderClippingOverlay').mockReturnValue(true);
    const imgRef = makeImgRef('https://example.com/p1.jpg');

    const { rerender, unmount } = render(
      <ClippingOverlayCanvas
        imgRef={imgRef}
        src="https://example.com/p1.jpg"
        photoId="p1"
        imageLoadToken={1}
        toneFilter="none"
        showHighlights={true}
        showShadows={false}
        transform=""
        transition=""
      />,
    );

    flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(1);

    // Slider drag only changes toneFilter -> debounced 60ms then scheduled on rAF
    rerender(
      <ClippingOverlayCanvas
        imgRef={imgRef}
        src="https://example.com/p1.jpg"
        photoId="p1"
        imageLoadToken={1}
        toneFilter="brightness(1.200)"
        showHighlights={true}
        showShadows={false}
        transform=""
        transition=""
      />,
    );

    vi.advanceTimersByTime(HISTOGRAM_DEBOUNCE_MS);
    // Timer fired and scheduled rAF, but draw has not executed before rAF flushes
    expect(renderSpy).toHaveBeenCalledTimes(1);

    flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(renderSpy).toHaveBeenLastCalledWith(
      expect.any(HTMLCanvasElement),
      imgRef.current,
      expect.objectContaining({ toneFilter: 'brightness(1.200)' }),
    );

    // Another slider change then unmount before rAF -> no draw
    rerender(
      <ClippingOverlayCanvas
        imgRef={imgRef}
        src="https://example.com/p1.jpg"
        photoId="p1"
        imageLoadToken={1}
        toneFilter="brightness(1.500)"
        showHighlights={true}
        showShadows={false}
        transform=""
        transition=""
      />,
    );
    vi.advanceTimersByTime(HISTOGRAM_DEBOUNCE_MS);
    unmount();
    flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(2);
  });
});
