import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearFocusPeakingOverlay,
  DEFAULT_CLIPPING_MAX_DIM,
  renderFocusPeakingOverlay,
  type FocusPeakingColor,
  type FocusPeakingSensitivity,
} from '../utils/imageAnalysis';
import { HISTOGRAM_DEBOUNCE_MS } from '../hooks/useHistogramAnalysis';

export interface FocusPeakingOverlayCanvasProps {
  /** 指向对应的预览 `<img>` 元素，用于同步尺寸与离屏采样。 */
  imgRef: React.RefObject<HTMLImageElement | null>;
  /** 当前展示的图片 URL；为空时不绘制。 */
  src: string | null;
  /** 照片标识（切图时触发立即重绘）。 */
  photoId?: string;
  /** 图片 onLoad 自增令牌（同节点换图加载完成后立即重绘与同步尺寸）。 */
  imageLoadToken: number;
  /** 生效的 CSS toneFilter（LUMEN / 原片时传 'none'）。 */
  toneFilter: string;
  /** 是否处于按住看原片状态（切换时立即重绘）。 */
  isHoldOriginal?: boolean;
  /** 是否开启峰值对焦叠加层。 */
  enabled: boolean;
  /** 峰值对焦灵敏度预设（low / medium / high）。 */
  sensitivity: FocusPeakingSensitivity;
  /** 峰值对焦高亮配色（emerald / magenta / yellow）。 */
  color: FocusPeakingColor;
  /** 与 `<img>` 保持一致的 CSS transform（缩放/平移对齐）。 */
  transform: string;
  /** 与 `<img>` 保持一致的 CSS transition。 */
  transition: string;
  /** 离屏采样最大长边上限（默认 DEFAULT_CLIPPING_MAX_DIM = 1024）。 */
  maxDimension?: number;
  /** 可选窗格标识（用于双栏测试区分左右画布）。 */
  pane?: string;
  /** 可选测试 ID，默认 `focus-peaking-overlay-canvas`。 */
  testId?: string;
}

/**
 * 独立于溢出画布的实时峰值对焦 `<canvas>` 叠加层。
 *
 * - 通过 `ResizeObserver` 跟踪 `<img>` 布局尺寸，共享 `zoom.transform` / `zoom.transition`；
 * - 切图、加载完成、按住看原片、开关/灵敏度/配色变化时立即重绘（合并进 rAF）；
 * - 拖动调色滑杆（仅 `toneFilter` 变化）时防抖 `HISTOGRAM_DEBOUNCE_MS`（60ms）；
 * - 与 `ClippingOverlayCanvas` 完全解耦，互不清空，且永不触发 `useLumenDetail` 1:1 RAW 解码。
 */
export const FocusPeakingOverlayCanvas: React.FC<FocusPeakingOverlayCanvasProps> = ({
  imgRef,
  src,
  photoId,
  imageLoadToken,
  toneFilter,
  isHoldOriginal = false,
  enabled,
  sensitivity,
  color,
  transform,
  transition,
  maxDimension = DEFAULT_CLIPPING_MAX_DIM,
  pane,
  testId = 'focus-peaking-overlay-canvas',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const immediateKeyRef = useRef<string>('');
  const [overlaySize, setOverlaySize] = useState<{ width: number; height: number } | null>(null);

  const syncOverlaySize = useCallback(() => {
    const img = imgRef.current;
    if (img && img.offsetWidth > 0 && img.offsetHeight > 0) {
      setOverlaySize((prev) =>
        prev && prev.width === img.offsetWidth && prev.height === img.offsetHeight
          ? prev
          : { width: img.offsetWidth, height: img.offsetHeight },
      );
    } else {
      setOverlaySize(null);
    }
  }, [imgRef]);

  useEffect(() => {
    if (!enabled || !src) return;
    syncOverlaySize();
    const img = imgRef.current;
    if (!img || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncOverlaySize());
    ro.observe(img);
    return () => ro.disconnect();
  }, [enabled, src, imageLoadToken, imgRef, syncOverlaySize]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!enabled || !src) {
      if (canvas) clearFocusPeakingOverlay(canvas);
      return;
    }

    let rafId: number | null = null;
    let timerId: number | null = null;

    const renderNow = () => {
      rafId = null;
      const targetCanvas = canvasRef.current;
      const img = imgRef.current;
      if (!targetCanvas || !img) return;
      renderFocusPeakingOverlay(targetCanvas, img, {
        enabled,
        sensitivity,
        color,
        toneFilter,
        maxDimension,
        imageLoadToken,
      });
    };

    const scheduleFrame = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(renderNow);
    };

    const immediateKey = `${photoId ?? ''}|${src}|${imageLoadToken}|${isHoldOriginal ? 'orig' : 'edit'}|${enabled ? '1' : '0'}|${sensitivity}|${color}`;
    const isImmediate = immediateKey !== immediateKeyRef.current;
    immediateKeyRef.current = immediateKey;

    if (isImmediate) {
      scheduleFrame();
    } else {
      timerId = window.setTimeout(() => {
        timerId = null;
        scheduleFrame();
      }, HISTOGRAM_DEBOUNCE_MS);
    }

    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [
    enabled,
    src,
    photoId,
    imageLoadToken,
    isHoldOriginal,
    sensitivity,
    color,
    toneFilter,
    maxDimension,
    imgRef,
  ]);

  if (!src || !enabled) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid={testId}
      data-peaking-pane={pane}
      aria-hidden="true"
      style={{
        transform,
        transition,
        ...(overlaySize
          ? { width: `${overlaySize.width}px`, height: `${overlaySize.height}px` }
          : {}),
      }}
      className="absolute max-h-full max-w-full object-contain pointer-events-none origin-center"
    />
  );
};
