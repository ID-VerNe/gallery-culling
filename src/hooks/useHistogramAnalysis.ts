import { useEffect, useRef, useState } from 'react';
import type { PairSourceMode, ToneAdjustments } from '../types';
import { getToneFilterString } from '../utils/autoTone';
import {
  analyzeImageHistogram,
  DEFAULT_HISTOGRAM_SAMPLE_SIZE,
  type HistogramData,
} from '../utils/imageAnalysis';

export type HistogramStatus = 'idle' | 'ready' | 'unavailable';

export const HISTOGRAM_DEBOUNCE_MS = 60;

export interface UseHistogramAnalysisOptions {
  imgElement: HTMLImageElement | null;
  photoId?: string;
  /** 预览图 onLoad 时自增，确保同 <img> 节点切换 src 完成后立即重算 */
  imageLoadToken?: number;
  tone?: ToneAdjustments;
  isHoldOriginal?: boolean;
  /** 显式传入 LUMEN 激活态（缺省时回退读 imgElement.dataset.lumenActive）。 */
  lumenActive?: boolean;
  /** 面板可见时才采样，关闭时避免不必要的离屏 canvas 开销 */
  enabled?: boolean;
  debounceMs?: number;
  sampleSize?: number;
}

export interface ActiveHistogramSource {
  imgElement: HTMLImageElement | null;
  photoId?: string;
  imageLoadToken: number;
  tone?: ToneAdjustments;
  /** 对比视图中当前被采样的窗格标签（如「左图 · IMG_0001」「原片」）。 */
  paneLabel?: string;
  /** 当前直方图采样对应的实际图像源（JPG / RAW）。 */
  sourceBadge?: PairSourceMode | null;
  /** 当前采样图像是否为 LUMEN 渲染（为 true 时禁用 CSS toneFilter，避免双重调色）。 */
  lumenActive?: boolean;
}

export interface UseHistogramAnalysisResult {
  histogram: HistogramData | null;
  status: HistogramStatus;
}

/**
 * 实时 RGB 与亮度直方图采样 Hook。
 *
 * - 切图 / 图片加载完成 / 按住或松开 V（isHoldOriginal）/ 面板刚打开时：**立即**重算；
 * - 连续拖动调色滑杆（仅 tone 变化）时：防抖（默认 60ms）重算，保持滑杆顺滑；
 * - 跨源污染或无 canvas 上下文时返回 `status: 'unavailable'` 与 `histogram: null`，
 *   绝不伪造全 0 曲线。
 */
export function useHistogramAnalysis({
  imgElement,
  photoId,
  imageLoadToken = 0,
  tone,
  isHoldOriginal = false,
  lumenActive,
  enabled = true,
  debounceMs = HISTOGRAM_DEBOUNCE_MS,
  sampleSize = DEFAULT_HISTOGRAM_SAMPLE_SIZE,
}: UseHistogramAnalysisOptions): UseHistogramAnalysisResult {
  const [state, setState] = useState<UseHistogramAnalysisResult>({
    histogram: null,
    status: 'idle',
  });

  // 记录上一次触发「立即重算」的关键依赖，以区分「切图/切换源/看原片」与「仅拖动滑杆」
  const immediateKeyRef = useRef<string>('');
  const effectiveLumenActive = lumenActive ?? imgElement?.dataset?.lumenActive === 'true';
  const toneFilter =
    effectiveLumenActive || isHoldOriginal ? 'none' : getToneFilterString(tone);

  useEffect(() => {
    if (!enabled) return;

    if (!imgElement) {
      setState({ histogram: null, status: 'unavailable' });
      return;
    }

    const computeNow = () => {
      if (!imgElement.complete || imgElement.naturalWidth <= 0 || imgElement.naturalHeight <= 0) {
        return;
      }
      const next = analyzeImageHistogram(imgElement, {
        toneFilter,
        sampleSize,
        imageLoadToken,
      });
      if (!next) {
        setState({ histogram: null, status: 'unavailable' });
      } else {
        setState({ histogram: next, status: 'ready' });
      }
    };

    // 如果图片尚未完成加载，等待 load/error 事件后立即采样
    if (!imgElement.complete || imgElement.naturalWidth <= 0) {
      const handleLoad = () => computeNow();
      const handleError = () => setState({ histogram: null, status: 'unavailable' });
      imgElement.addEventListener('load', handleLoad);
      imgElement.addEventListener('error', handleError);
      return () => {
        imgElement.removeEventListener('load', handleLoad);
        imgElement.removeEventListener('error', handleError);
      };
    }

    const immediateKey = `${photoId ?? ''}|${imgElement.src}|${imageLoadToken}|${effectiveLumenActive ? 'lumen' : 'legacy'}|${isHoldOriginal ? 'orig' : 'edit'}|${enabled ? 'on' : 'off'}`;
    const isImmediate = immediateKey !== immediateKeyRef.current;
    immediateKeyRef.current = immediateKey;

    if (isImmediate || debounceMs <= 0) {
      computeNow();
      return;
    }

    const timer = window.setTimeout(computeNow, debounceMs);
    return () => window.clearTimeout(timer);
  }, [imgElement, photoId, imageLoadToken, effectiveLumenActive, toneFilter, isHoldOriginal, enabled, debounceMs, sampleSize]);

  return state;
}
