import React, { useEffect, useId, useMemo, useRef } from 'react';
import type { PairSourceMode } from '../types';
import type { HistogramData } from '../utils/imageAnalysis';
import type { HistogramStatus } from '../hooks/useHistogramAnalysis';

export interface HistogramPanelProps {
  histogram: HistogramData | null;
  status?: HistogramStatus;
  showHighlightClipping?: boolean;
  showShadowClipping?: boolean;
  onToggleHighlightClipping?: () => void;
  onToggleShadowClipping?: () => void;
  /** 对比视图中当前被采样的窗格标签（如「左图 · IMG_0001」「原片」）。 */
  measuredPaneLabel?: string;
  /** 当前直方图与溢出叠加层采样的图像源（JPG / RAW）。 */
  sourceBadge?: PairSourceMode | null;
}

const CANVAS_WIDTH = 320;
const CANVAS_HEIGHT = 112;

function formatClipPct(pct: number): string {
  if (pct <= 0) return '0.0%';
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

/**
 * 根据亮度直方图与溢出比例生成可供读屏器消费的动态纯文本影调摘要（WCAG 2.2 SC 1.1.1）。
 * 显式防御 `totalPixels === 0` 避免除零产出 NaN。
 */
export function buildHistogramSummary(data: HistogramData): string {
  if (data.totalPixels <= 0) {
    return '直方图暂无有效像素数据。';
  }

  let shadowPixels = 0;
  let midtonePixels = 0;
  let highlightPixels = 0;
  let weightedSum = 0;
  let lumaCount = 0;

  for (let i = 0; i < 256; i++) {
    const count = data.luma[i] ?? 0;
    if (count === 0) continue;
    lumaCount += count;
    weightedSum += i * count;
    if (i < 85) shadowPixels += count;
    else if (i <= 170) midtonePixels += count;
    else highlightPixels += count;
  }

  const denom = lumaCount > 0 ? lumaCount : data.totalPixels;
  const meanLuma = weightedSum / denom;
  const toneBalance =
    meanLuma < 85 ? '整体偏暗' : meanLuma > 170 ? '整体偏亮' : '影调均衡';
  const shadowPct = Math.round((shadowPixels / denom) * 100);
  const midPct = Math.round((midtonePixels / denom) * 100);
  const highlightPct = Math.round((highlightPixels / denom) * 100);

  return (
    `亮度分布：${toneBalance}（暗部 ${shadowPct}%、中间调 ${midPct}%、亮部 ${highlightPct}%）；` +
    `暗部溢出 ${formatClipPct(data.shadowClipPct)}，高光溢出 ${formatClipPct(data.highlightClipPct)}。`
  );
}

/**
 * 计算归一化峰值：优先使用中间档（1..254）的峰值，避免纯黑/纯白边缘单峰把中间调曲线压扁；
 * 若中间档全为 0（纯黑/纯白图），退回全范围峰值。
 */
function computeNormalizationPeak(data: HistogramData): number {
  let interiorMax = 0;
  for (let i = 1; i < 255; i++) {
    if (data.r[i] > interiorMax) interiorMax = data.r[i];
    if (data.g[i] > interiorMax) interiorMax = data.g[i];
    if (data.b[i] > interiorMax) interiorMax = data.b[i];
    if (data.luma[i] > interiorMax) interiorMax = data.luma[i];
  }
  return interiorMax > 0 ? interiorMax : Math.max(1, data.maxCount);
}

function drawChannelCurve(
  ctx: CanvasRenderingContext2D,
  bins: Uint32Array,
  peak: number,
  width: number,
  height: number,
  fillStyle: string,
  strokeStyle: string,
  lineWidth = 1,
) {
  const usableHeight = height - 4;
  ctx.beginPath();
  ctx.moveTo(0, height);

  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * width;
    const normalized = Math.min(1, bins[i] / peak);
    const y = height - normalized * usableHeight;
    ctx.lineTo(x, y);
  }

  ctx.lineTo(width, height);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();

  ctx.beginPath();
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * width;
    const normalized = Math.min(1, bins[i] / peak);
    const y = height - normalized * usableHeight;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

/**
 * 右侧调色面板顶部的实时 RGB 与亮度直方图卡片。
 *
 * - 左上角：暗部溢出警告开关（蓝色三角 + 百分比），点击独立切换暗部溢出叠加层；
 * - 右上角：高光溢出警告开关（红色三角 + 百分比 + `J` 快捷键徽标），点击独立切换高光溢出叠加层；
 * - 主图区：四等分竖向参考线 + 半透明叠绘 R / G / B / 亮度（白）曲线；
 * - 不可用态：跨源污染或未加载时显示克制的「直方图暂不可用」提示，不伪造全 0 数据。
 */
export const HistogramPanel: React.FC<HistogramPanelProps> = ({
  histogram,
  status = 'idle',
  showHighlightClipping = false,
  showShadowClipping = false,
  onToggleHighlightClipping,
  onToggleShadowClipping,
  measuredPaneLabel,
  sourceBadge,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const summaryId = useId();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!histogram || status !== 'ready') return;

    const peak = computeNormalizationPeak(histogram);

    // 叠绘半透明 R / G / B 与白色 Rec. 709 亮度曲线
    drawChannelCurve(
      ctx,
      histogram.r,
      peak,
      canvas.width,
      canvas.height,
      'rgba(239, 68, 68, 0.28)',
      'rgba(239, 68, 68, 0.75)',
      1,
    );
    drawChannelCurve(
      ctx,
      histogram.g,
      peak,
      canvas.width,
      canvas.height,
      'rgba(34, 197, 94, 0.24)',
      'rgba(34, 197, 94, 0.7)',
      1,
    );
    drawChannelCurve(
      ctx,
      histogram.b,
      peak,
      canvas.width,
      canvas.height,
      'rgba(59, 130, 246, 0.28)',
      'rgba(59, 130, 246, 0.75)',
      1,
    );
    drawChannelCurve(
      ctx,
      histogram.luma,
      peak,
      canvas.width,
      canvas.height,
      'rgba(255, 255, 255, 0.16)',
      'rgba(255, 255, 255, 0.85)',
      1.2,
    );
  }, [histogram, status]);

  const isUnavailable = status === 'unavailable';
  const hasData = status === 'ready' && histogram !== null;
  const shadowClipped = hasData && histogram.shadowClipPct > 0;
  const highlightClipped = hasData && histogram.highlightClipPct > 0;
  const shadowPressed = !isUnavailable && showShadowClipping;
  const highlightPressed = !isUnavailable && showHighlightClipping;
  const histogramSummary = useMemo(
    () => (hasData ? buildHistogramSummary(histogram) : null),
    [hasData, histogram],
  );

  return (
    <div
      data-testid="histogram-panel"
      className="bg-background-base border border-border-default rounded-xl p-3 flex flex-col gap-2"
    >
      {(measuredPaneLabel || sourceBadge) && (
        <div className="flex items-center justify-between gap-2 text-[10px] text-white/60">
          {measuredPaneLabel ? (
            <div
              data-testid="histogram-pane-label"
              className="flex items-center gap-1.5 min-w-0"
            >
              <span className="shrink-0">当前采样窗格</span>
              <span
                className="font-mono text-white/80 truncate"
                title={measuredPaneLabel}
              >
                {measuredPaneLabel}
              </span>
            </div>
          ) : (
            <span className="uppercase tracking-wider font-medium text-white/55">
              直方图
            </span>
          )}
          {sourceBadge && (
            <span
              data-testid="histogram-source-badge"
              data-source={sourceBadge}
              title={
                sourceBadge === 'raw'
                  ? '当前直方图与溢出叠加层采样自 LUMEN RAW 渲染'
                  : '当前直方图与溢出叠加层采样自 JPG 预览'
              }
              className={`shrink-0 px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold leading-none border ${
                sourceBadge === 'raw'
                  ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                  : 'bg-white/10 border-white/15 text-white/75'
              }`}
            >
              {sourceBadge === 'raw' ? 'RAW' : 'JPG'}
            </span>
          )}
        </div>
      )}

      {/* Clipping Warning Toggle Row */}
      <div className="flex items-center justify-between gap-2">
        {/* Top-Left: Shadow Clipping Toggle (Blue, downward triangle) */}
        <button
          type="button"
          disabled={isUnavailable}
          onClick={onToggleShadowClipping}
          aria-pressed={shadowPressed}
          aria-label="切换暗部溢出警告叠加层"
          title="切换暗部溢出警告（蓝色 -45° 反向斜纹遮罩，快捷键 J 同时切换高光与暗部）"
          className={`focus-ring press flex items-center gap-1.5 px-2 py-0.5 rounded border font-mono text-[11px] tabular-nums transition-colors ${
            isUnavailable
              ? 'bg-white/5 border-white/10 text-white/40 opacity-45 cursor-not-allowed'
              : shadowPressed
                ? 'bg-blue-500/20 border-blue-400/60 text-blue-300'
                : shadowClipped
                  ? 'bg-white/5 border-white/15 text-white/80 hover:text-white hover:bg-white/10'
                  : 'bg-white/5 border-white/10 text-white/55 hover:text-white/80 hover:bg-white/10'
          }`}
        >
          <span
            aria-hidden="true"
            data-testid="shadow-clip-triangle"
            className={`inline-block w-0 h-0 border-l-[4px] border-l-transparent border-r-[4px] border-r-transparent border-t-[7px] ${
              isUnavailable
                ? 'border-t-white/25'
                : shadowPressed || shadowClipped
                  ? 'border-t-blue-400'
                  : 'border-t-white/35'
            }`}
          />
          <span>
            暗部溢出{hasData ? ` ${formatClipPct(histogram.shadowClipPct)}` : ''}
          </span>
        </button>

        {/* Top-Right: Highlight Clipping Toggle (Red, upward triangle) + J shortcut badge */}
        <button
          type="button"
          disabled={isUnavailable}
          onClick={onToggleHighlightClipping}
          aria-pressed={highlightPressed}
          aria-label="切换高光溢出警告叠加层（快捷键 J）"
          title="切换高光溢出警告（红色 +45° 正向斜纹遮罩，快捷键 J 同时切换高光与暗部）"
          className={`focus-ring press flex items-center gap-1.5 px-2 py-0.5 rounded border font-mono text-[11px] tabular-nums transition-colors ${
            isUnavailable
              ? 'bg-white/5 border-white/10 text-white/40 opacity-45 cursor-not-allowed'
              : highlightPressed
                ? 'bg-red-500/20 border-red-400/60 text-red-300'
                : highlightClipped
                  ? 'bg-white/5 border-white/15 text-white/80 hover:text-white hover:bg-white/10'
                  : 'bg-white/5 border-white/10 text-white/55 hover:text-white/80 hover:bg-white/10'
          }`}
        >
          <span
            aria-hidden="true"
            data-testid="highlight-clip-triangle"
            className={`inline-block w-0 h-0 border-l-[4px] border-l-transparent border-r-[4px] border-r-transparent border-b-[7px] ${
              isUnavailable
                ? 'border-b-white/25'
                : highlightPressed || highlightClipped
                  ? 'border-b-red-400'
                  : 'border-b-white/35'
            }`}
          />
          <span>
            高光溢出{hasData ? ` ${formatClipPct(histogram.highlightClipPct)}` : ''}
          </span>
          <span className="ml-0.5 px-1 rounded bg-white/10 text-white/65 font-mono text-[10px]">
            J
          </span>
        </button>
      </div>

      {/* Histogram Canvas with Quarter-Zone Vertical Grid Lines */}
      <div className="relative h-28 w-full bg-[#0a0a0c] rounded overflow-hidden">
        <div
          aria-hidden="true"
          className="absolute inset-0 grid grid-cols-4 pointer-events-none"
        >
          <div className="border-r border-white/10 h-full" />
          <div className="border-r border-white/10 h-full" />
          <div className="border-r border-white/10 h-full" />
          <div className="h-full" />
        </div>

        <canvas
          ref={canvasRef}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          role={hasData ? 'img' : undefined}
          aria-label={hasData ? 'RGB 与亮度直方图' : undefined}
          aria-describedby={hasData ? summaryId : undefined}
          aria-hidden={hasData ? undefined : 'true'}
          className="w-full h-full block"
        />

        {hasData && histogramSummary && (
          <p id={summaryId} className="sr-only">
            {histogramSummary}
          </p>
        )}

        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="histogram-status-region"
          className={
            isUnavailable
              ? 'absolute inset-0 flex items-center justify-center bg-[#0a0a0c]/80 text-[11px] text-white/45 pointer-events-none'
              : 'sr-only'
          }
        >
          {isUnavailable ? (
            <span data-testid="histogram-unavailable">直方图暂不可用</span>
          ) : null}
        </div>
      </div>
    </div>
  );
};
