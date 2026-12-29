import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearClippingOverlay,
  DEFAULT_CLIPPING_MAX_DIM,
  renderClippingOverlay,
} from '../utils/imageAnalysis';
import { HISTOGRAM_DEBOUNCE_MS } from '../hooks/useHistogramAnalysis';

export interface ClippingOverlayCanvasProps {
  /** 指向对应的预览 `<img>` 元素，用于同步尺寸与离屏采样。 */
  imgRef: React.RefObject<HTMLImageElement | null>;
  /** 当前展示的图片 URL；为空时不绘制。 */
  src: string | null;
  /** 照片标识（切图时触发立即重绘）。 */
  photoId?: string;
  /** 图片 onLoad 自增令牌（同节点换图加载完成后立即重绘与同步尺寸）。 */
  imageLoadToken: number;
  /** 生效的 CSS toneFilter（LUMEN / Luminar 成品 / 原片时传 'none'）。 */
  toneFilter: string;
  /** 是否处于按住看原片状态（切换时立即重绘）。 */
  isHoldOriginal?: boolean;
  /** 是否显示高光溢出（红色遮罩）。 */
  showHighlights: boolean;
  /** 是否显示暗部溢出（蓝色遮罩）。 */
  showShadows: boolean;
  /** 与 `<img>` 保持一致的 CSS transform（缩放/平移对齐）。 */
  transform: string;
  /** 与 `<img>` 保持一致的 CSS transition。 */
  transition: string;
  /** 离屏采样最大长边上限（默认 DEFAULT_CLIPPING_MAX_DIM）。 */
  maxDimension?: number;
  /** 可选窗格标识（用于双栏测试区分左右/前后画布）。 */
  pane?: string;
  /** 可选测试 ID，默认 `clipping-overlay-canvas`。 */
  testId?: string;
}

/**
 * 三视口共用的高光/暗部溢出警告叠加层画布。
 *
 * - 通过 `ResizeObserver` 监听目标 `<img>` 布局尺寸变化，保证画布 CSS 宽高与图片精确贴合；
 * - 切图、图片加载完成、按住看原片或开关切换时立即重绘；
 * - 连续拖动调色滑杆（仅 `toneFilter` 变化）时防抖 60ms（`HISTOGRAM_DEBOUNCE_MS`），
 *   并将离屏采样限制在 `DEFAULT_CLIPPING_MAX_DIM` 内，避免双栏场景主线程卡顿。
 */
export const ClippingOverlayCanvas: React.FC<ClippingOverlayCanvasProps> = ({
  imgRef,
  src,
  photoId,
  imageLoadToken,
  toneFilter,
  isHoldOriginal = false,
  showHighlights,
  showShadows,
  transform,
  transition,
  maxDimension = DEFAULT_CLIPPING_MAX_DIM,
  pane,
  testId = 'clipping-overlay-canvas',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const immediateKeyRef = useRef<string>('');
  const [overlaySize, setOverlaySize] = useState<{ width: number; height: number } | null>(null);

  const clippingActive = showHighlights || showShadows;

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

  // 监听图片布局尺寸变化，保证溢出画布的 CSS 宽高始终与 <img> 精确贴合。
  useEffect(() => {
    if (!clippingActive || !src) return;
    syncOverlaySize();
    const img = imgRef.current;
    if (!img || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncOverlaySize());
    ro.observe(img);
    return () => ro.disconnect();
  }, [clippingActive, src, imageLoadToken, imgRef, syncOverlaySize]);

  // 渲染高光/暗部溢出画布：切图、加载完成、按住 V 或开关切换时合并到下一动画帧重绘；
  // 连续拖动调色滑杆（仅 toneFilter 变化）时防抖 60ms 并同样合并进 rAF，保持拖动顺滑。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!clippingActive || !src) {
      if (canvas) clearClippingOverlay(canvas);
      return;
    }

    let rafId: number | null = null;
    let timerId: number | null = null;

    const renderNow = () => {
      rafId = null;
      const targetCanvas = canvasRef.current;
      const img = imgRef.current;
      if (!targetCanvas || !img) return;
      renderClippingOverlay(targetCanvas, img, {
        toneFilter,
        showHighlights,
        showShadows,
        maxDimension,
        imageLoadToken,
      });
    };

    const scheduleFrame = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(renderNow);
    };

    const immediateKey = `${photoId ?? ''}|${src}|${imageLoadToken}|${isHoldOriginal ? 'orig' : 'edit'}|${showHighlights ? 'h1' : 'h0'}|${showShadows ? 's1' : 's0'}`;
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
    clippingActive,
    src,
    photoId,
    imageLoadToken,
    isHoldOriginal,
    showHighlights,
    showShadows,
    toneFilter,
    maxDimension,
    imgRef,
  ]);

  if (!src || !clippingActive) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid={testId}
      data-clipping-pane={pane}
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
