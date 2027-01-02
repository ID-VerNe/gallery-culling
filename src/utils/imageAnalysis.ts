/**
 * 共享图像像素采样与分析模块（直方图 + 溢出警告叠加层 + 自动调色共用）。
 *
 * 复用同一个离屏 canvas 采样管线：
 * - 返回 256-bin R / G / B 与 Rec. 709 亮度直方图，以及高光/暗部溢出百分比；
 * - 支持在采样前应用 CSS toneFilter（`getToneFilterString`），并在按住 V 看原片时旁路；
 * - 生成高光（任一通道 >= 255，红色）与暗部（三通道 <= 0，蓝色）溢出叠加层；
 * - 遇到未加载完成、无 canvas 上下文或跨源污染（SecurityError）时干净返回 `null` / `false`。
 */

export const HIGHLIGHT_CLIP_THRESHOLD = 255;
export const SHADOW_CLIP_THRESHOLD = 0;
export const DEFAULT_HISTOGRAM_SAMPLE_SIZE = 128;
export const DEFAULT_CLIPPING_MAX_DIM = 1024;

export interface HistogramData {
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  totalPixels: number;
  /** 百分比 0..100：任一 RGB 通道 >= HIGHLIGHT_CLIP_THRESHOLD (255) 的像素占比 */
  highlightClipPct: number;
  /** 百分比 0..100：全部 RGB 通道 <= SHADOW_CLIP_THRESHOLD (0) 的像素占比 */
  shadowClipPct: number;
  /** 256 档内 R/G/B/luma 的峰值计数，用于绘制归一化 */
  maxCount: number;
}

export interface SampleImageOptions {
  sampleSize?: number;
  toneFilter?: string;
  imageLoadToken?: number;
}

export interface ClippingOverlayOptions {
  toneFilter?: string;
  showHighlights: boolean;
  showShadows: boolean;
  maxDimension?: number;
  imageLoadToken?: number;
}

interface FilteredPixelCacheEntry {
  imageData: ImageData;
  width: number;
  height: number;
  kind: 'clipping' | 'histogram';
}

const MAX_OUTPUT_IMAGE_DATA_POOL = 4;
const MAX_FILTERED_PIXEL_CACHE = 6;

let histogramScratchCanvas: HTMLCanvasElement | null = null;
let clippingScratchCanvas: HTMLCanvasElement | null = null;
const outputImageDataPool = new Map<string, ImageData>();
const filteredPixelCache = new Map<string, FilteredPixelCacheEntry>();
let imgLastLoadToken = new WeakMap<HTMLImageElement, number>();

/**
 * 重置模块级离屏画布、输出 ImageData 池与过滤后像素缓存（供单元测试隔离用例）。
 */
export function resetImageAnalysisCaches(): void {
  histogramScratchCanvas = null;
  clippingScratchCanvas = null;
  outputImageDataPool.clear();
  filteredPixelCache.clear();
  imgLastLoadToken = new WeakMap<HTMLImageElement, number>();
}

function normalizeToneFilter(toneFilter: string | undefined): string {
  return toneFilter && toneFilter !== 'none' ? toneFilter : 'none';
}

function getHistogramScratchCanvas(size: number): HTMLCanvasElement {
  if (!histogramScratchCanvas) {
    histogramScratchCanvas = document.createElement('canvas');
  }
  if (histogramScratchCanvas.width !== size) histogramScratchCanvas.width = size;
  if (histogramScratchCanvas.height !== size) histogramScratchCanvas.height = size;
  return histogramScratchCanvas;
}

function getClippingScratchCanvas(width: number, height: number): HTMLCanvasElement {
  if (!clippingScratchCanvas) {
    clippingScratchCanvas = document.createElement('canvas');
  }
  if (clippingScratchCanvas.width !== width) clippingScratchCanvas.width = width;
  if (clippingScratchCanvas.height !== height) clippingScratchCanvas.height = height;
  return clippingScratchCanvas;
}

function getPooledOutputImageData(
  outCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
): ImageData {
  const key = `${width}x${height}`;
  const existing = outputImageDataPool.get(key);
  if (existing) {
    outputImageDataPool.delete(key);
    outputImageDataPool.set(key, existing);
    return existing;
  }
  const created = outCtx.createImageData(width, height);
  if (created) {
    if (outputImageDataPool.size >= MAX_OUTPUT_IMAGE_DATA_POOL) {
      const oldestKey = outputImageDataPool.keys().next().value;
      if (oldestKey !== undefined) outputImageDataPool.delete(oldestKey);
    }
    outputImageDataPool.set(key, created);
  }
  return created;
}

function getFilteredCacheKey(
  imgElement: HTMLImageElement,
  toneFilter: string | undefined,
  imageLoadToken: number | undefined,
): string | null {
  const src = imgElement.currentSrc || imgElement.src || '';
  const nw = imgElement.naturalWidth;
  const nh = imgElement.naturalHeight;
  if (!src || nw <= 0 || nh <= 0) {
    return null;
  }
  const effectiveFilter = normalizeToneFilter(toneFilter);
  const key = `${src}|${nw}x${nh}|${effectiveFilter}`;

  if (imageLoadToken !== undefined) {
    const prevToken = imgLastLoadToken.get(imgElement);
    if (prevToken !== undefined && prevToken !== imageLoadToken) {
      // 同一 <img> 重载完成：清除该源对应的所有旧像素缓存，避免读到陈旧帧。
      const sourcePrefix = `${src}|`;
      for (const existingKey of Array.from(filteredPixelCache.keys())) {
        if (existingKey.startsWith(sourcePrefix)) {
          filteredPixelCache.delete(existingKey);
        }
      }
    }
    imgLastLoadToken.set(imgElement, imageLoadToken);
  }

  return key;
}

function readFilteredPixelCache(key: string): FilteredPixelCacheEntry | undefined {
  const entry = filteredPixelCache.get(key);
  if (!entry) return undefined;
  filteredPixelCache.delete(key);
  filteredPixelCache.set(key, entry);
  return entry;
}

function writeFilteredPixelCache(key: string, entry: FilteredPixelCacheEntry): void {
  if (filteredPixelCache.has(key)) {
    filteredPixelCache.delete(key);
  } else if (filteredPixelCache.size >= MAX_FILTERED_PIXEL_CACHE) {
    const oldestKey = filteredPixelCache.keys().next().value;
    if (oldestKey !== undefined) filteredPixelCache.delete(oldestKey);
  }
  filteredPixelCache.set(key, entry);
}

/**
 * 在受限分辨率的离屏 canvas 上采样图像像素，可选应用 CSS toneFilter。
 * 复用模块级离屏画布；失败（图未加载 / 无 2d 上下文 / 跨源污染抛 SecurityError）返回 `null`。
 */
export function sampleImagePixels(
  imgElement: HTMLImageElement,
  options: SampleImageOptions = {},
): ImageData | null {
  const sampleSize = Math.max(1, Math.round(options.sampleSize ?? DEFAULT_HISTOGRAM_SAMPLE_SIZE));
  const toneFilter = options.toneFilter;

  if (!imgElement) {
    return null;
  }

  const cacheKey = getFilteredCacheKey(imgElement, toneFilter, options.imageLoadToken);
  if (cacheKey) {
    const cached = readFilteredPixelCache(cacheKey);
    if (cached && cached.width === sampleSize && cached.height === sampleSize) {
      return cached.imageData;
    }
  }

  try {
    const canvas = getHistogramScratchCanvas(sampleSize);

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.filter = normalizeToneFilter(toneFilter);
    ctx.drawImage(imgElement, 0, 0, sampleSize, sampleSize);
    const imageData = ctx.getImageData(0, 0, sampleSize, sampleSize);

    if (cacheKey && imageData) {
      const existing = filteredPixelCache.get(cacheKey);
      if (!existing || existing.kind !== 'clipping') {
        writeFilteredPixelCache(cacheKey, {
          imageData,
          width: sampleSize,
          height: sampleSize,
          kind: 'histogram',
        });
      }
    }

    return imageData;
  } catch (err) {
    console.warn('Failed to sample image pixels:', err);
    return null;
  }
}

/**
 * 纯函数：从 RGBA ImageData 计算 256-bin R / G / B / Rec. 709 亮度直方图及溢出百分比。
 * 可选 `pixelStride`（默认 1）支持对高分辨率共享溢出缓存进行等步长抽样。
 */
export function analyzeHistogramFromImageData(
  imageData: Pick<ImageData, 'data' | 'width' | 'height'>,
  pixelStride = 1,
): HistogramData {
  const data = imageData.data;
  const rBins = new Uint32Array(256);
  const gBins = new Uint32Array(256);
  const bBins = new Uint32Array(256);
  const lumaBins = new Uint32Array(256);

  const stride = Math.max(1, Math.floor(pixelStride));
  const byteStep = stride * 4;
  let totalPixels = 0;
  let highlightClipped = 0;
  let shadowClipped = 0;

  for (let i = 0; i + 3 < data.length; i += byteStep) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    totalPixels++;

    rBins[r]++;
    gBins[g]++;
    bBins[b]++;

    // Rec. 709 perceptual luminance
    const lum = Math.min(255, Math.max(0, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)));
    lumaBins[lum]++;

    if (r >= HIGHLIGHT_CLIP_THRESHOLD || g >= HIGHLIGHT_CLIP_THRESHOLD || b >= HIGHLIGHT_CLIP_THRESHOLD) {
      highlightClipped++;
    }
    if (r <= SHADOW_CLIP_THRESHOLD && g <= SHADOW_CLIP_THRESHOLD && b <= SHADOW_CLIP_THRESHOLD) {
      shadowClipped++;
    }
  }

  let maxCount = 0;
  for (let i = 0; i < 256; i++) {
    if (rBins[i] > maxCount) maxCount = rBins[i];
    if (gBins[i] > maxCount) maxCount = gBins[i];
    if (bBins[i] > maxCount) maxCount = bBins[i];
    if (lumaBins[i] > maxCount) maxCount = lumaBins[i];
  }

  const highlightClipPct = totalPixels > 0 ? (highlightClipped / totalPixels) * 100 : 0;
  const shadowClipPct = totalPixels > 0 ? (shadowClipped / totalPixels) * 100 : 0;

  return {
    r: rBins,
    g: gBins,
    b: bBins,
    luma: lumaBins,
    totalPixels,
    highlightClipPct,
    shadowClipPct,
    maxCount,
  };
}

/**
 * 对预览 `<img>` 进行离屏采样并计算 RGB + 亮度直方图。
 * 当溢出叠加层已为同一图像源与 `toneFilter` 采样过像素时，直接复用缓存并按步长抽样，
 * 避免重复 GPU `getImageData` 回读。
 */
export function analyzeImageHistogram(
  imgElement: HTMLImageElement,
  options: SampleImageOptions = {},
): HistogramData | null {
  if (!imgElement) return null;

  const sampleSize = Math.max(1, Math.round(options.sampleSize ?? DEFAULT_HISTOGRAM_SAMPLE_SIZE));
  const cacheKey = getFilteredCacheKey(imgElement, options.toneFilter, options.imageLoadToken);
  if (cacheKey) {
    const cached = readFilteredPixelCache(cacheKey);
    if (cached) {
      const targetPixels = sampleSize * sampleSize;
      const cachedPixels = Math.floor(cached.imageData.data.length / 4);
      const stride = cachedPixels > targetPixels ? Math.max(1, Math.floor(cachedPixels / targetPixels)) : 1;
      return analyzeHistogramFromImageData(cached.imageData, stride);
    }
  }

  const imageData = sampleImagePixels(imgElement, options);
  if (!imageData) return null;
  return analyzeHistogramFromImageData(imageData);
}

/**
 * 计算保持原图宽高比且长边不超过 `maxDimension` 的溢出叠加层画布尺寸。
 */
export function computeClippingCanvasSize(
  naturalWidth: number,
  naturalHeight: number,
  maxDimension: number = DEFAULT_CLIPPING_MAX_DIM,
): { width: number; height: number } {
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    return { width: 0, height: 0 };
  }
  const longest = Math.max(naturalWidth, naturalHeight);
  if (longest <= maxDimension) {
    return { width: Math.round(naturalWidth), height: Math.round(naturalHeight) };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  };
}

/**
 * 纯函数：根据源像素写入高光（红 +45° 正向斜纹）与暗部（蓝 -45° 反向斜纹）溢出遮罩到目标 RGBA 缓冲。
 * 高光阈值：任一通道 >= 255；暗部阈值：三通道 <= 0。
 *
 * 条纹采用双档高对比度透明度（235 / 135，始终 >= 120 > 0），既在色盲/灰度下可凭斜纹方向区分
 * 高光与暗部溢出（WCAG 2.2 SC 1.4.1），又确保孤立单像素溢出在预览画布上仍然可见。
 * 未传 `width` 时退回线性像素索引，保持向后兼容。
 */
export function writeClippingMaskPixels(
  srcData: Uint8ClampedArray,
  dstData: Uint8ClampedArray,
  options: { showHighlights: boolean; showShadows: boolean; width?: number },
): void {
  const { showHighlights, showShadows } = options;
  const rowWidth = options.width && options.width > 0 ? Math.floor(options.width) : 0;
  const len = Math.min(srcData.length, dstData.length);

  for (let i = 0; i < len; i += 4) {
    const a = srcData[i + 3];
    if (a === 0) {
      dstData[i] = 0;
      dstData[i + 1] = 0;
      dstData[i + 2] = 0;
      dstData[i + 3] = 0;
      continue;
    }

    const r = srcData[i];
    const g = srcData[i + 1];
    const b = srcData[i + 2];
    const pixelIndex = i >> 2;
    const x = rowWidth > 0 ? pixelIndex % rowWidth : pixelIndex;
    const y = rowWidth > 0 ? (pixelIndex - x) / rowWidth : 0;

    if (
      showHighlights &&
      (r >= HIGHLIGHT_CLIP_THRESHOLD || g >= HIGHLIGHT_CLIP_THRESHOLD || b >= HIGHLIGHT_CLIP_THRESHOLD)
    ) {
      // Vivid red highlight clipping mask (#ef4444) with +45° diagonal stripes
      const onStripe = (x + y) % 8 < 4;
      dstData[i] = 239;
      dstData[i + 1] = 68;
      dstData[i + 2] = 68;
      dstData[i + 3] = onStripe ? 235 : 135;
    } else if (
      showShadows &&
      r <= SHADOW_CLIP_THRESHOLD &&
      g <= SHADOW_CLIP_THRESHOLD &&
      b <= SHADOW_CLIP_THRESHOLD
    ) {
      // Cobalt blue shadow clipping mask (#2563eb) with -45° diagonal stripes
      const onStripe = (((x - y) % 8) + 8) % 8 < 4;
      dstData[i] = 37;
      dstData[i + 1] = 99;
      dstData[i + 2] = 235;
      dstData[i + 3] = onStripe ? 235 : 135;
    } else {
      dstData[i] = 0;
      dstData[i + 1] = 0;
      dstData[i + 2] = 0;
      dstData[i + 3] = 0;
    }
  }
}

/**
 * 清空溢出叠加层画布（关闭或采样失败时避免残留旧图遮罩）。
 */
export function clearClippingOverlay(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (ctx && canvas.width > 0 && canvas.height > 0) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/**
 * 将高光/暗部溢出叠加层绘制到目标 `<canvas>` 上，保持原图宽高比且长边受限。
 * 成功返回 `true`；采样失败（跨源污染 / 未加载 / 无上下文）时清空画布并返回 `false`。
 */
export function renderClippingOverlay(
  canvas: HTMLCanvasElement,
  imgElement: HTMLImageElement,
  options: ClippingOverlayOptions,
): boolean {
  const { toneFilter, showHighlights, showShadows, maxDimension = DEFAULT_CLIPPING_MAX_DIM } = options;

  if (!showHighlights && !showShadows) {
    clearClippingOverlay(canvas);
    return true;
  }

  if (!imgElement || !imgElement.complete || imgElement.naturalWidth <= 0 || imgElement.naturalHeight <= 0) {
    clearClippingOverlay(canvas);
    return false;
  }

  const { width, height } = computeClippingCanvasSize(
    imgElement.naturalWidth,
    imgElement.naturalHeight,
    maxDimension,
  );
  if (width <= 0 || height <= 0) {
    clearClippingOverlay(canvas);
    return false;
  }

  try {
    const cacheKey = getFilteredCacheKey(imgElement, toneFilter, options.imageLoadToken);
    let srcImageData: ImageData | null = null;
    if (cacheKey) {
      const cached = readFilteredPixelCache(cacheKey);
      if (cached && cached.width === width && cached.height === height) {
        srcImageData = cached.imageData;
      }
    }

    if (!srcImageData) {
      const scratch = getClippingScratchCanvas(width, height);
      const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
      if (!scratchCtx) {
        clearClippingOverlay(canvas);
        return false;
      }

      scratchCtx.filter = normalizeToneFilter(toneFilter);
      scratchCtx.drawImage(imgElement, 0, 0, width, height);
      srcImageData = scratchCtx.getImageData(0, 0, width, height);

      if (cacheKey && srcImageData) {
        writeFilteredPixelCache(cacheKey, {
          imageData: srcImageData,
          width,
          height,
          kind: 'clipping',
        });
      }
    }

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    const outCtx = canvas.getContext('2d');
    if (!outCtx) return false;

    const outImageData = getPooledOutputImageData(outCtx, width, height);
    writeClippingMaskPixels(srcImageData.data, outImageData.data, {
      showHighlights,
      showShadows,
      width,
    });
    outCtx.putImageData(outImageData, 0, 0);
    return true;
  } catch (err) {
    console.warn('Failed to render clipping overlay:', err);
    clearClippingOverlay(canvas);
    return false;
  }
}
