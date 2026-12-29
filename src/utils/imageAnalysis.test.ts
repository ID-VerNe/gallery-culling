import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeHistogramFromImageData,
  analyzeImageHistogram,
  computeClippingCanvasSize,
  renderClippingOverlay,
  resetImageAnalysisCaches,
  writeClippingMaskPixels,
} from './imageAnalysis';

afterEach(() => {
  resetImageAnalysisCaches();
  vi.restoreAllMocks();
});

describe('analyzeHistogramFromImageData', () => {
  it('computes 256-bin R, G, B, Rec. 709 luma arrays and clipping percentages', () => {
    // 4 pixels:
    // 1. pure black (0, 0, 0) -> shadow clipped
    // 2. red highlight (255, 10, 20) -> highlight clipped (any channel >= 255)
    // 3. pure white (255, 255, 255) -> highlight clipped
    // 4. mid gray (100, 150, 200) -> not clipped
    const data = new Uint8ClampedArray([
      0, 0, 0, 255,
      255, 10, 20, 255,
      255, 255, 255, 255,
      100, 150, 200, 255,
    ]);

    const hist = analyzeHistogramFromImageData({ data, width: 2, height: 2 });

    expect(hist.r.length).toBe(256);
    expect(hist.g.length).toBe(256);
    expect(hist.b.length).toBe(256);
    expect(hist.luma.length).toBe(256);
    expect(hist.totalPixels).toBe(4);

    expect(hist.r[0]).toBe(1);
    expect(hist.r[255]).toBe(2);
    expect(hist.r[100]).toBe(1);

    expect(hist.g[0]).toBe(1);
    expect(hist.g[10]).toBe(1);
    expect(hist.g[255]).toBe(1);
    expect(hist.g[150]).toBe(1);

    expect(hist.b[0]).toBe(1);
    expect(hist.b[20]).toBe(1);
    expect(hist.b[255]).toBe(1);
    expect(hist.b[200]).toBe(1);

    // Rec. 709 luma for (100, 150, 200) = round(21.26 + 107.28 + 14.44) = 143
    expect(hist.luma[143]).toBe(1);
    expect(hist.luma[0]).toBe(1);
    expect(hist.luma[255]).toBe(1);

    // 2 of 4 pixels have at least one channel >= 255 -> 50%
    expect(hist.highlightClipPct).toBeCloseTo(50, 5);
    // 1 of 4 pixels has all channels <= 0 -> 25%
    expect(hist.shadowClipPct).toBeCloseTo(25, 5);
  });

  it('does not count single-channel zero as shadow clipped unless all 3 channels are 0', () => {
    const data = new Uint8ClampedArray([
      0, 1, 0, 255,
      0, 0, 5, 255,
    ]);
    const hist = analyzeHistogramFromImageData({ data, width: 2, height: 1 });
    expect(hist.shadowClipPct).toBe(0);
    expect(hist.highlightClipPct).toBe(0);
  });
});

describe('writeClippingMaskPixels', () => {
  it('writes red for highlight-clipped pixels, blue for shadow-clipped pixels, and transparent otherwise', () => {
    const src = new Uint8ClampedArray([
      255, 0, 0, 255,     // highlight (R=255)
      0, 0, 0, 255,       // shadow (all 0)
      128, 128, 128, 255, // normal
    ]);
    const dst = new Uint8ClampedArray(src.length);

    writeClippingMaskPixels(src, dst, { showHighlights: true, showShadows: true });

    // Pixel 0: red mask
    expect(dst[0]).toBeGreaterThan(200);
    expect(dst[1]).toBeLessThan(100);
    expect(dst[3]).toBeGreaterThan(0);

    // Pixel 1: blue mask
    expect(dst[4]).toBeLessThan(100);
    expect(dst[6]).toBeGreaterThan(200);
    expect(dst[7]).toBeGreaterThan(0);

    // Pixel 2: transparent
    expect(dst[11]).toBe(0);
  });

  it('respects independent highlight and shadow toggles', () => {
    const src = new Uint8ClampedArray([
      255, 255, 255, 255,
      0, 0, 0, 255,
    ]);
    const dstOnlyHighlights = new Uint8ClampedArray(src.length);
    writeClippingMaskPixels(src, dstOnlyHighlights, { showHighlights: true, showShadows: false });
    expect(dstOnlyHighlights[3]).toBeGreaterThan(0);
    expect(dstOnlyHighlights[7]).toBe(0);

    const dstOnlyShadows = new Uint8ClampedArray(src.length);
    writeClippingMaskPixels(src, dstOnlyShadows, { showHighlights: false, showShadows: true });
    expect(dstOnlyShadows[3]).toBe(0);
    expect(dstOnlyShadows[7]).toBeGreaterThan(0);
  });
});

describe('computeClippingCanvasSize', () => {
  it('preserves aspect ratio and caps longest side to maxDimension', () => {
    expect(computeClippingCanvasSize(6000, 4000, 1024)).toEqual({ width: 1024, height: 683 });
    expect(computeClippingCanvasSize(4000, 6000, 1024)).toEqual({ width: 683, height: 1024 });
    expect(computeClippingCanvasSize(800, 600, 1024)).toEqual({ width: 800, height: 600 });
    expect(computeClippingCanvasSize(0, 600, 1024)).toEqual({ width: 0, height: 0 });
  });
});

describe('analyzeImageHistogram & renderClippingOverlay error handling', () => {
  it('applies toneFilter on offscreen canvas and returns null on SecurityError', () => {
    let appliedFilter = '';
    const ctx = {
      set filter(v: string) {
        appliedFilter = v;
      },
      get filter() {
        return appliedFilter;
      },
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({
        data: new Uint8ClampedArray([255, 255, 255, 255]),
        width: 1,
        height: 1,
      })),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const hist = analyzeImageHistogram(new Image(), {
      toneFilter: 'brightness(1.500) contrast(1.100)',
      sampleSize: 1,
    });
    expect(appliedFilter).toBe('brightness(1.500) contrast(1.100)');
    expect(hist).not.toBeNull();
    expect(hist!.highlightClipPct).toBe(100);

    // Tainted canvas -> null
    ctx.getImageData.mockImplementationOnce(() => {
      throw new DOMException('Tainted', 'SecurityError');
    });
    expect(analyzeImageHistogram(new Image())).toBeNull();
  });

  it('clears overlay canvas and returns false when getImageData throws SecurityError', () => {
    const clearRect = vi.fn();
    const ctx = {
      filter: 'none',
      drawImage: vi.fn(),
      getImageData: vi.fn(() => {
        throw new DOMException('Tainted', 'SecurityError');
      }),
      clearRect,
      createImageData: vi.fn(),
      putImageData: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const img = new Image();
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 100 });
    Object.defineProperty(img, 'naturalHeight', { value: 100 });

    const ok = renderClippingOverlay(canvas, img, {
      showHighlights: true,
      showShadows: true,
    });
    expect(ok).toBe(false);
    expect(clearRect).toHaveBeenCalledWith(0, 0, 100, 100);
  });
});

describe('imageAnalysis scratch buffer reuse and shared filtered pixel cache', () => {
  function makeMockCanvasContext() {
    let appliedFilter = 'none';
    const ctx = {
      set filter(v: string) {
        appliedFilter = v;
      },
      get filter() {
        return appliedFilter;
      },
      drawImage: vi.fn(),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4).fill(255),
        width: w,
        height: h,
      })),
      createImageData: vi.fn((w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      })),
      putImageData: vi.fn(),
      clearRect: vi.fn(),
    };
    return ctx;
  }

  function makeLoadedImage(src: string, width = 400, height = 300): HTMLImageElement {
    const img = new Image();
    img.src = src;
    Object.defineProperty(img, 'complete', { value: true, configurable: true });
    Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true });
    return img;
  }

  it('reuses scratch canvas and pooled output ImageData across repeated renderClippingOverlay calls', () => {
    const ctx = makeMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const outCanvasA = document.createElement('canvas');
    const outCanvasB = document.createElement('canvas');
    const origCreateElement = document.createElement.bind(document);
    const createCanvasSpy = vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      return origCreateElement(tagName);
    });

    const imgLandscape = makeLoadedImage('https://example.com/land.jpg', 400, 300);
    const imgPortrait = makeLoadedImage('https://example.com/port.jpg', 300, 400);

    // 4 calls across two distinct aspect ratios (simulating dual panes)
    expect(
      renderClippingOverlay(outCanvasA, imgLandscape, {
        showHighlights: true,
        showShadows: true,
        toneFilter: 'brightness(1.1)',
      }),
    ).toBe(true);
    expect(
      renderClippingOverlay(outCanvasB, imgPortrait, {
        showHighlights: true,
        showShadows: true,
        toneFilter: 'brightness(1.1)',
      }),
    ).toBe(true);
    expect(
      renderClippingOverlay(outCanvasA, imgLandscape, {
        showHighlights: true,
        showShadows: false,
        toneFilter: 'brightness(1.2)',
      }),
    ).toBe(true);
    expect(
      renderClippingOverlay(outCanvasB, imgPortrait, {
        showHighlights: false,
        showShadows: true,
        toneFilter: 'brightness(1.2)',
      }),
    ).toBe(true);

    const createdCanvases = createCanvasSpy.mock.calls.filter(([tag]) => tag === 'canvas').length;
    // Only 1 module-level clipping scratch canvas created across all 4 redraws
    expect(createdCanvases).toBe(1);
    // Only 2 output ImageData buffers allocated (one per distinct dimension), then reused from pool
    expect(ctx.createImageData).toHaveBeenCalledTimes(2);
  });

  it('shares cached filtered pixel samples between ClippingOverlayCanvas, BeforeAfter dual panes, and analyzeImageHistogram', () => {
    const ctx = makeMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const canvasBefore = document.createElement('canvas');
    const canvasAfter = document.createElement('canvas');
    const imgBefore = makeLoadedImage('https://example.com/shared.jpg', 400, 300);
    const imgAfter = makeLoadedImage('https://example.com/shared.jpg', 400, 300);

    // Pane 1 clipping overlay reads pixels once
    expect(
      renderClippingOverlay(canvasBefore, imgBefore, {
        showHighlights: true,
        showShadows: true,
        toneFilter: 'none',
        imageLoadToken: 1,
      }),
    ).toBe(true);
    expect(ctx.getImageData).toHaveBeenCalledTimes(1);

    // Pane 2 clipping overlay with identical src + toneFilter='none' hits cache (0 extra getImageData)
    expect(
      renderClippingOverlay(canvasAfter, imgAfter, {
        showHighlights: true,
        showShadows: true,
        toneFilter: 'none',
        imageLoadToken: 1,
      }),
    ).toBe(true);
    expect(ctx.getImageData).toHaveBeenCalledTimes(1);

    // Live histogram on same src + toneFilter='none' reuses cached clipping pixels via strided sampling
    const hist = analyzeImageHistogram(imgAfter, {
      toneFilter: 'none',
      sampleSize: 64,
      imageLoadToken: 1,
    });
    expect(hist).not.toBeNull();
    expect(hist!.highlightClipPct).toBe(100);
    expect(ctx.getImageData).toHaveBeenCalledTimes(1);

    // Changing toneFilter misses cache and performs a fresh readback
    expect(
      renderClippingOverlay(canvasAfter, imgAfter, {
        showHighlights: true,
        showShadows: true,
        toneFilter: 'brightness(1.3)',
        imageLoadToken: 1,
      }),
    ).toBe(true);
    expect(ctx.getImageData).toHaveBeenCalledTimes(2);

    // Changing imageLoadToken on same imgElement invalidates old cached pixels
    expect(
      renderClippingOverlay(canvasAfter, imgAfter, {
        showHighlights: true,
        showShadows: true,
        toneFilter: 'brightness(1.3)',
        imageLoadToken: 2,
      }),
    ).toBe(true);
    expect(ctx.getImageData).toHaveBeenCalledTimes(3);
  });
});
