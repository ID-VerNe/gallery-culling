import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeHistogramFromImageData,
  analyzeImageHistogram,
  clearFocusPeakingOverlay,
  computeClippingCanvasSize,
  computeLuminanceBuffer,
  DEFAULT_CLIPPING_MAX_DIM,
  FOCUS_PEAKING_COLORS,
  renderClippingOverlay,
  renderFocusPeakingOverlay,
  resetImageAnalysisCaches,
  writeClippingMaskPixels,
  writeFocusPeakingMaskPixels,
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

  it('paints opposing +45° highlight and -45° shadow diagonal stripes when width is provided, with minimum alpha >= 120', () => {
    const width = 8;
    const height = 8;
    const pixelCount = width * height;

    const allHighlights = new Uint8ClampedArray(pixelCount * 4);
    const allShadows = new Uint8ClampedArray(pixelCount * 4);
    for (let p = 0; p < pixelCount; p++) {
      const off = p * 4;
      allHighlights[off] = 255;
      allHighlights[off + 1] = 255;
      allHighlights[off + 2] = 255;
      allHighlights[off + 3] = 255;

      allShadows[off] = 0;
      allShadows[off + 1] = 0;
      allShadows[off + 2] = 0;
      allShadows[off + 3] = 255;
    }

    const dstHi = new Uint8ClampedArray(pixelCount * 4);
    const dstSh = new Uint8ClampedArray(pixelCount * 4);
    writeClippingMaskPixels(allHighlights, dstHi, {
      showHighlights: true,
      showShadows: false,
      width,
    });
    writeClippingMaskPixels(allShadows, dstSh, {
      showHighlights: false,
      showShadows: true,
      width,
    });

    const alphaAt = (buf: Uint8ClampedArray, x: number, y: number) => buf[(y * width + x) * 4 + 3];

    // Every clipped pixel keeps alpha >= 120 so isolated pixels remain visible
    const hiAlphas = new Set<number>();
    const shAlphas = new Set<number>();
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const ha = alphaAt(dstHi, x, y);
        const sa = alphaAt(dstSh, x, y);
        expect(ha).toBeGreaterThanOrEqual(120);
        expect(sa).toBeGreaterThanOrEqual(120);
        hiAlphas.add(ha);
        shAlphas.add(sa);
      }
    }
    // Two distinct alternating stripe alpha levels
    expect(hiAlphas.size).toBe(2);
    expect(shAlphas.size).toBe(2);

    // Highlight stripes follow (x + y) % 8 < 4 (+45°): (3, 0) is on-stripe, (3, 1) is off-stripe
    expect(alphaAt(dstHi, 3, 0)).toBeGreaterThan(alphaAt(dstHi, 3, 1));
    // Shadow stripes follow ((x - y) % 8 + 8) % 8 < 4 (-45°): (3, 0) is on-stripe, (3, 1) is also on-stripe, (0, 1) is off-stripe
    expect(alphaAt(dstSh, 3, 0)).toBe(alphaAt(dstSh, 3, 1));
    expect(alphaAt(dstSh, 0, 0)).toBeGreaterThan(alphaAt(dstSh, 0, 1));
    // Verify opposing stripe difference at (3, 1) vs (0, 1)
    expect(alphaAt(dstHi, 3, 1)).not.toBe(alphaAt(dstSh, 3, 1));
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

describe('Focus Peaking (Rec. 709 + 3x3 Sobel)', () => {
  function makeStepEdgeRgba(width: number, height: number, leftVal: number, rightVal: number) {
    const data = new Uint8ClampedArray(width * height * 4);
    const mid = Math.floor(width / 2);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        const v = x < mid ? leftVal : rightVal;
        data[off] = v;
        data[off + 1] = v;
        data[off + 2] = v;
        data[off + 3] = 255;
      }
    }
    return data;
  }

  it('computeLuminanceBuffer computes Rec. 709 luminance accurately', () => {
    const rgba = new Uint8ClampedArray([
      100, 150, 200, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ]);
    const luma = computeLuminanceBuffer(rgba, 2, 2);
    expect(luma[0]).toBeCloseTo(0.2126 * 100 + 0.7152 * 150 + 0.0722 * 200, 3);
    expect(luma[1]).toBeCloseTo(0.2126 * 255, 3);
    expect(luma[2]).toBeCloseTo(0.7152 * 255, 3);
    expect(luma[3]).toBeCloseTo(0.0722 * 255, 3);
  });

  it('highlights 0 pixels on a uniform flat image and detects sharp vertical edges', () => {
    const width = 8;
    const height = 8;
    const flat = makeStepEdgeRgba(width, height, 128, 128);
    const dstFlat = new Uint8ClampedArray(flat.length);
    expect(
      writeFocusPeakingMaskPixels(flat, dstFlat, width, height, {
        sensitivity: 'high',
        color: 'emerald',
      }),
    ).toBe(0);

    const sharp = makeStepEdgeRgba(width, height, 10, 240);
    const dstSharp = new Uint8ClampedArray(sharp.length);
    const count = writeFocusPeakingMaskPixels(sharp, dstSharp, width, height, {
      sensitivity: 'medium',
      color: 'emerald',
    });
    expect(count).toBeGreaterThan(0);

    // Check highlighted pixel uses emerald RGB
    const edgeOff = (2 * width + 4) * 4;
    expect(dstSharp[edgeOff]).toBe(FOCUS_PEAKING_COLORS.emerald[0]);
    expect(dstSharp[edgeOff + 1]).toBe(FOCUS_PEAKING_COLORS.emerald[1]);
    expect(dstSharp[edgeOff + 2]).toBe(FOCUS_PEAKING_COLORS.emerald[2]);
    expect(dstSharp[edgeOff + 3]).toBeGreaterThanOrEqual(185);
  });

  it('applies calibrated sensitivity ordering (high >= medium >= low) and supports magenta & yellow colors', () => {
    const width = 10;
    const height = 6;
    // Moderate step edge: delta = 50 -> Sobel Gx = 200 (above high=100 & medium=180, below low=280)
    const modEdge = makeStepEdgeRgba(width, height, 80, 130);
    const dstHigh = new Uint8ClampedArray(modEdge.length);
    const dstMed = new Uint8ClampedArray(modEdge.length);
    const dstLow = new Uint8ClampedArray(modEdge.length);

    const highCount = writeFocusPeakingMaskPixels(modEdge, dstHigh, width, height, {
      sensitivity: 'high',
      color: 'magenta',
    });
    const medCount = writeFocusPeakingMaskPixels(modEdge, dstMed, width, height, {
      sensitivity: 'medium',
      color: 'yellow',
    });
    const lowCount = writeFocusPeakingMaskPixels(modEdge, dstLow, width, height, {
      sensitivity: 'low',
      color: 'emerald',
    });

    expect(highCount).toBeGreaterThan(0);
    expect(medCount).toBeGreaterThan(0);
    expect(highCount).toBeGreaterThanOrEqual(medCount);
    expect(lowCount).toBe(0);

    const edgeOff = (2 * width + 5) * 4;
    expect([dstHigh[edgeOff], dstHigh[edgeOff + 1], dstHigh[edgeOff + 2]]).toEqual([
      ...FOCUS_PEAKING_COLORS.magenta,
    ]);
    expect([dstMed[edgeOff], dstMed[edgeOff + 1], dstMed[edgeOff + 2]]).toEqual([
      ...FOCUS_PEAKING_COLORS.yellow,
    ]);
  });

  it('renderFocusPeakingOverlay caps offscreen size at DEFAULT_CLIPPING_MAX_DIM, shares cache with clipping, and clears on disable/error', () => {
    const clearRect = vi.fn();
    const putImageData = vi.fn();
    const drawImage = vi.fn();
    const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: makeStepEdgeRgba(w, h, 20, 230),
      width: w,
      height: h,
    }));
    const createImageData = vi.fn((w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
      width: w,
      height: h,
    }));
    const mockCtx = {
      filter: 'none',
      clearRect,
      putImageData,
      drawImage,
      getImageData,
      createImageData,
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );

    const img = document.createElement('img');
    Object.defineProperty(img, 'complete', { value: true, configurable: true });
    Object.defineProperty(img, 'naturalWidth', { value: 4000, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 2000, configurable: true });
    Object.defineProperty(img, 'currentSrc', {
      value: 'https://example.com/peaking.jpg',
      configurable: true,
    });

    const peakingCanvas = document.createElement('canvas');
    const clipCanvas = document.createElement('canvas');

    expect(
      renderFocusPeakingOverlay(peakingCanvas, img, {
        enabled: true,
        sensitivity: 'medium',
        color: 'emerald',
        toneFilter: 'none',
        imageLoadToken: 1,
      }),
    ).toBe(true);
    expect(peakingCanvas.width).toBe(DEFAULT_CLIPPING_MAX_DIM);
    expect(peakingCanvas.height).toBe(512);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(1);

    // Clipping overlay on same img/filter reuses cached pixel sample (0 extra getImageData)
    expect(
      renderClippingOverlay(clipCanvas, img, {
        showHighlights: true,
        showShadows: false,
        toneFilter: 'none',
        imageLoadToken: 1,
      }),
    ).toBe(true);
    expect(getImageData).toHaveBeenCalledTimes(1);

    // Disabling clears the focus peaking canvas cleanly
    clearRect.mockClear();
    expect(
      renderFocusPeakingOverlay(peakingCanvas, img, {
        enabled: false,
        sensitivity: 'medium',
        color: 'emerald',
      }),
    ).toBe(true);
    expect(clearRect).toHaveBeenCalledTimes(1);

    // SecurityError clears canvas and returns false
    getImageData.mockImplementationOnce(() => {
      throw new DOMException('Tainted', 'SecurityError');
    });
    clearRect.mockClear();
    expect(
      renderFocusPeakingOverlay(peakingCanvas, img, {
        enabled: true,
        sensitivity: 'medium',
        color: 'emerald',
        toneFilter: 'brightness(1.2)',
        imageLoadToken: 2,
      }),
    ).toBe(false);
    expect(clearRect).toHaveBeenCalledTimes(1);

    // clearFocusPeakingOverlay helper works directly
    clearRect.mockClear();
    clearFocusPeakingOverlay(peakingCanvas);
    expect(clearRect).toHaveBeenCalledTimes(1);
  });
});
