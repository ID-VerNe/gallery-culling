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
}

export interface ClippingOverlayOptions {
  toneFilter?: string;
  showHighlights: boolean;
  showShadows: boolean;
  maxDimension?: number;
}

/**
 * 在受限分辨率的离屏 canvas 上采样图像像素，可选应用 CSS toneFilter。
 * 失败（图未加载 / 无 2d 上下文 / 跨源污染抛 SecurityError）返回 `null`。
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

  try {
    const canvas = document.createElement('canvas');
    canvas.width = sampleSize;
    canvas.height = sampleSize;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    if (toneFilter && toneFilter !== 'none') {
      ctx.filter = toneFilter;
    } else {
      ctx.filter = 'none';
    }

    ctx.drawImage(imgElement, 0, 0, sampleSize, sampleSize);
    return ctx.getImageData(0, 0, sampleSize, sampleSize);
  } catch (err) {
    console.warn('Failed to sample image pixels:', err);
    return null;
  }
}

/**
 * 纯函数：从 RGBA ImageData 计算 256-bin R / G / B / Rec. 709 亮度直方图及溢出百分比。
 */
export function analyzeHistogramFromImageData(imageData: Pick<ImageData, 'data' | 'width' | 'height'>): HistogramData {
  const data = imageData.data;
  const rBins = new Uint32Array(256);
  const gBins = new Uint32Array(256);
  const bBins = new Uint32Array(256);
  const lumaBins = new Uint32Array(256);

  const totalPixels = Math.floor(data.length / 4);
  let highlightClipped = 0;
  let shadowClipped = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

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
 */
export function analyzeImageHistogram(
  imgElement: HTMLImageElement,
  options: SampleImageOptions = {},
): HistogramData | null {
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
 * 纯函数：根据源像素写入高光（红）与暗部（蓝）溢出遮罩到目标 RGBA 缓冲。
 * 高光阈值：任一通道 >= 255；暗部阈值：三通道 <= 0。
 */
export function writeClippingMaskPixels(
  srcData: Uint8ClampedArray,
  dstData: Uint8ClampedArray,
  options: { showHighlights: boolean; showShadows: boolean },
): void {
  const { showHighlights, showShadows } = options;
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

    if (
      showHighlights &&
      (r >= HIGHLIGHT_CLIP_THRESHOLD || g >= HIGHLIGHT_CLIP_THRESHOLD || b >= HIGHLIGHT_CLIP_THRESHOLD)
    ) {
      // Vivid red highlight clipping mask (#ef4444 @ ~86% opacity)
      dstData[i] = 239;
      dstData[i + 1] = 68;
      dstData[i + 2] = 68;
      dstData[i + 3] = 220;
    } else if (
      showShadows &&
      r <= SHADOW_CLIP_THRESHOLD &&
      g <= SHADOW_CLIP_THRESHOLD &&
      b <= SHADOW_CLIP_THRESHOLD
    ) {
      // Cobalt blue shadow clipping mask (#2563eb @ ~86% opacity)
      dstData[i] = 37;
      dstData[i + 1] = 99;
      dstData[i + 2] = 235;
      dstData[i + 3] = 220;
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
    const scratch = document.createElement('canvas');
    scratch.width = width;
    scratch.height = height;
    const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
    if (!scratchCtx) {
      clearClippingOverlay(canvas);
      return false;
    }

    scratchCtx.filter = toneFilter && toneFilter !== 'none' ? toneFilter : 'none';
    scratchCtx.drawImage(imgElement, 0, 0, width, height);
    const srcImageData = scratchCtx.getImageData(0, 0, width, height);

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    const outCtx = canvas.getContext('2d');
    if (!outCtx) return false;

    const outImageData = outCtx.createImageData(width, height);
    writeClippingMaskPixels(srcImageData.data, outImageData.data, {
      showHighlights,
      showShadows,
    });
    outCtx.putImageData(outImageData, 0, 0);
    return true;
  } catch (err) {
    console.warn('Failed to render clipping overlay:', err);
    clearClippingOverlay(canvas);
    return false;
  }
}
