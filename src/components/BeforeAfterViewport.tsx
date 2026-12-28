import React, { useEffect, useState } from 'react';
import {
  Columns2,
  Link,
  Unlink,
  Sparkles,
  Sliders,
} from 'lucide-react';
import { PhotoGroupInfo, ToneAdjustments, LumenStatus } from '../types';
import { api } from '../services/api';
import { getToneFilterString } from '../utils/autoTone';
import { useViewportImage } from '../hooks/useViewportImage';
import { useDualZoomPan } from '../hooks/useDualZoomPan';
import { LUMEN_UNAVAILABLE } from '../hooks/useLumenStatus';
import type { ViewportEmptyState } from './PreviewViewport';
import { ViewportEmptyStateView } from './ViewportEmptyState';
import { ViewportZoomBar } from './ViewportZoomBar';
import { ExifCapsule } from './ExifCapsule';
import { RawRenderingBanner } from './RawRenderingBanner';
import { rawOnlyEmptyState } from '../utils/viewportRawCopy';

interface BeforeAfterViewportProps {
  group?: PhotoGroupInfo;
  tone?: ToneAdjustments;
  isHoldOriginal?: boolean;
  onOpenLuminar?: () => void;
  onToggleTonalAdjuster?: () => void;
  isLuminarRunning?: boolean;
  isTonalPanelOpen?: boolean;
  /** LUMEN RAW 引擎握手状态；可用时 RAW-only 分组走真实解码（M-02）。 */
  lumenStatus?: LumenStatus;
  /** Copy and action for the "nothing to show" state, decided by the shell. */
  emptyState?: ViewportEmptyState;
}

const LUMEN_PANE_WIDTH = 1600;

/** 双栏 hook 的栏序：第一栏是联动基准。模块级常量（hook 要求稳定引用）。 */
const PANES = ['before', 'after'] as const;

export const BeforeAfterViewport: React.FC<BeforeAfterViewportProps> = ({
  group,
  tone,
  isHoldOriginal = false,
  onOpenLuminar,
  onToggleTonalAdjuster,
  isLuminarRunning = false,
  isTonalPanelOpen = false,
  lumenStatus,
  emptyState = {
    title: '未加载照片',
    description: '请选择存放 JPG 的文件夹用于浏览与选片；RAW 文件夹可选。',
  },
}) => {
  // 缩放/平移机器（联动锁焦 L-01、绝对系拖拽、命中光标缩放、夹紧、换图复位）。
  // 调色结果在右侧，独立模式的默认作用栏是 after。
  const zoom = useDualZoomPan(PANES, group?.id, PANES[1]);

  // 图片源解析（LUMEN 预览 + 失败 latch + C2 口径，三视口共用）。
  const beforeImage = useViewportImage(group, lumenStatus ?? LUMEN_UNAVAILABLE, LUMEN_PANE_WIDTH);

  // 右侧 After 窗格独立破图恢复（覆盖 Luminar 精修图缺失或读取失败，不影响左侧 Before）。
  const [afterBroken, setAfterBroken] = useState(false);
  const [afterRetryToken, setAfterRetryToken] = useState(0);

  useEffect(() => {
    setAfterBroken(false);
    setAfterRetryToken(0);
  }, [group?.id, group?.edited?.path]);

  // After image source: If Luminar AI edited version exists, use it; otherwise use base image with tone filter
  const hasLuminarEdit = !!group?.edited?.path;
  const baseAfterSrc = group?.edited?.path
    ? api.toAssetUrl(group.edited.path)
    : beforeImage.src;
  const afterSrc =
    afterBroken || !baseAfterSrc
      ? null
      : hasLuminarEdit && afterRetryToken > 0
      ? `${baseAfterSrc}${baseAfterSrc.includes('?') ? '&' : '?'}retry=${afterRetryToken}`
      : baseAfterSrc;

  // LUMEN 命中时不再叠加 CSS 滤镜（否则 develop 两次）；edited 成品与按住原片同样不套。
  const toneFilter =
    !hasLuminarEdit && !isHoldOriginal && !beforeImage.lumenActive
      ? getToneFilterString(tone)
      : 'none';
  // C5：未做任何调色时左右逐像素相同，需给出提示而非误标 Before/After。
  const hasTone = toneFilter !== 'none';

  if (!group) {
    // Same shared empty state as the single view (M-03).
    return <ViewportEmptyStateView emptyState={emptyState} />;
  }

  // RAW-only：解码中 → 渲染主视图并显示横幅；失败/未启用或原片加载失败 → 明确占位与重试（C2）。
  if (!beforeImage.src && !(beforeImage.rawOnly && beforeImage.loading)) {
    const engineAvailable = lumenStatus?.available === true;
    const recoveryEmptyState: ViewportEmptyState = beforeImage.rawOnly
      ? engineAvailable
        ? {
            ...rawOnlyEmptyState({ engineAvailable }),
            actionLabel: '重试加载',
            onAction: beforeImage.retry,
          }
        : rawOnlyEmptyState({ engineAvailable })
      : beforeImage.broken
      ? {
          title: '照片加载失败',
          description: '无法读取该照片文件，请检查磁盘连接或文件权限后重试。',
          actionLabel: '重试加载',
          onAction: beforeImage.retry,
        }
      : emptyState;
    return <ViewportEmptyStateView emptyState={recoveryEmptyState} />;
  }

  const beforeFocused = !zoom.sync && zoom.activePane === 'before';
  const afterFocused = !zoom.sync && zoom.activePane === 'after';

  const beforeBind = zoom.bindPane('before');
  const afterBind = zoom.bindPane('after');

  return (
    <div className="flex-1 flex flex-col h-full w-full bg-background-base relative select-none">
      {/* Top Header Control Bar */}
      <div className="h-9 bg-background-base border-b border-border-default flex items-center justify-between gap-2 px-3 text-xs text-white/80">
        <div className="flex items-center gap-2 font-medium min-w-0">
          <Columns2 className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
          <span className="whitespace-nowrap">本张照片前后对照 (Before / After)</span>
          <span className="text-[11px] text-white/60 truncate hidden lg:inline">
            {hasLuminarEdit
              ? '右侧呈现 Luminar AI 精修成品'
              : hasTone
              ? '右侧呈现调色预检效果'
              : '尚未调色，拖动滑杆查看效果'}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <ViewportZoomBar
            zoom={zoom}
            panes={{
              first: 'before',
              second: 'after',
              firstShort: '前',
              secondShort: '后',
              firstName: '前',
              secondName: '后',
              dimClass: 'text-white/45',
            }}
            zoomOutLabel="缩小"
            zoomInLabel="放大"
          />

          {/* Quick open Luminar AI */}
          <button
            onClick={onOpenLuminar}
            disabled={isLuminarRunning}
            className="focus-ring flex items-center gap-1.5 px-2.5 py-1 bg-white/10 hover:bg-white/20 text-white border border-border-default rounded text-[11px] font-semibold press active:scale-[0.96] disabled:opacity-40 disabled:cursor-not-allowed"
            title="Luminar AI 修图"
            aria-label="在 Luminar AI 中修图当前照片"
          >
            <Sparkles
              className={`w-3.5 h-3.5 ${isLuminarRunning ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{isLuminarRunning ? '运行中…' : 'Luminar AI 修图'}</span>
          </button>

          {/* Toggle Tonal Adjuster */}
          <button
            onClick={onToggleTonalAdjuster}
            className="focus-ring flex items-center gap-1.5 px-2.5 py-1 bg-white/10 hover:bg-white/20 text-white/80 hover:text-white rounded text-[11px] font-medium press active:scale-[0.96]"
            title="调色面板 (快捷键 E)"
            aria-label="调色面板"
            aria-pressed={isTonalPanelOpen}
            aria-expanded={isTonalPanelOpen}
            aria-controls="tonal-adjuster-panel"
          >
            <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
            <span>调色面板</span>
          </button>

          {/* Sync-zoom lock toggle (L-01): a real, keyboard-operable switch. */}
          <button
            onClick={zoom.toggleSync}
            className={`focus-ring flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium active:scale-[0.96] press border ${
              zoom.sync
                ? 'bg-white/10 text-white border-white/25'
                : 'bg-background-surface-hover text-white/60 border-border-default hover:text-white hover:bg-white/10'
            }`}
            title={
              zoom.sync
                ? '两图同步缩放与平移（点击解锁独立对照）'
                : '两图独立缩放与平移（点击恢复联动）'
            }
            aria-label="切换前后两图联动缩放"
            aria-pressed={zoom.sync}
          >
            {zoom.sync ? (
              <Link className="w-3 h-3" aria-hidden="true" />
            ) : (
              <Unlink className="w-3 h-3" aria-hidden="true" />
            )}
            <span className="pb-[1px]">{zoom.sync ? '联动锁焦' : '独立对照'}</span>
          </button>
        </div>
      </div>

      {/* Dual Split Panes */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left: Before (Original) */}
        <div
          ref={beforeBind.ref}
          data-viewport-photo
          onWheel={beforeBind.onWheel}
          onMouseDown={() => zoom.focusPane('before')}
          onPointerDown={beforeBind.onPointerDown}
          onPointerMove={beforeBind.onPointerMove}
          onPointerUp={beforeBind.onPointerUp}
          onPointerCancel={beforeBind.onPointerUp}
          onDoubleClick={beforeBind.onDoubleClick}
          className={`relative flex-1 bg-background-base overflow-hidden flex items-center justify-center border-r border-border-subtle ${
            zoom.isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          {beforeFocused && (
            <div
              className="absolute inset-0 border-2 border-sky-400/60 pointer-events-none z-10"
              aria-hidden="true"
            />
          )}

          {beforeImage.src && (
            <img
              ref={zoom.imgRef('before')}
              src={beforeImage.src}
              alt={`${group.baseName} 调色前原片`}
              draggable={false}
              onError={beforeImage.markBroken}
              style={{
                transform: zoom.transformOf('before'),
                transition: zoom.transition,
                imageOrientation: 'from-image',
              }}
              className="max-h-full max-w-full object-contain pointer-events-none origin-center"
            />
          )}

          {beforeImage.loading && <RawRenderingBanner />}

          {/* V-07：与 Preview 视口对齐的 EXIF 胶囊（原先只有 Preview 有）。 */}
          <ExifCapsule exif={group.exif} relativeDir={group.relativeDir} />

          {/* Before Badge */}
          <div className="absolute top-3 left-3 bg-background-base/85 backdrop-blur-xl px-3 py-1.5 rounded-md text-xs text-white/80 flex items-center gap-2 border border-white/15 select-text">
            <span className="font-semibold text-white">原片 (Before)</span>
            <span className="text-white/40">|</span>
            <span className="font-mono text-[11px] text-white/70">
              {group.baseName}
            </span>
          </div>
        </div>

        {/* Right: After (Adjusted or Luminar Edit) */}
        <div
          ref={afterBind.ref}
          data-viewport-photo
          onWheel={afterBind.onWheel}
          onMouseDown={() => zoom.focusPane('after')}
          onPointerDown={afterBind.onPointerDown}
          onPointerMove={afterBind.onPointerMove}
          onPointerUp={afterBind.onPointerUp}
          onPointerCancel={afterBind.onPointerUp}
          onDoubleClick={afterBind.onDoubleClick}
          className={`relative flex-1 bg-background-base overflow-hidden flex items-center justify-center ${
            zoom.isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          {afterFocused && (
            <div
              className="absolute inset-0 border-2 border-sky-400/60 pointer-events-none z-10"
              aria-hidden="true"
            />
          )}

          {afterBroken ? (
            <ViewportEmptyStateView
              variant="pane"
              emptyState={{
                title: hasLuminarEdit ? '精修图加载失败' : '效果预览加载失败',
                description: hasLuminarEdit
                  ? '无法读取 Luminar 精修输出文件，请检查文件状态后重试。'
                  : '无法读取该照片文件，请检查磁盘连接或文件权限后重试。',
                actionLabel: '重试加载',
                onAction: () => {
                  setAfterBroken(false);
                  setAfterRetryToken((n) => n + 1);
                  if (!hasLuminarEdit) beforeImage.retry();
                },
              }}
            />
          ) : (
            afterSrc && (
              <img
                ref={zoom.imgRef('after')}
                src={afterSrc}
                alt={`${group.baseName} 调色后效果`}
                draggable={false}
                onError={() => setAfterBroken(true)}
                style={{
                  transform: zoom.transformOf('after'),
                  transition: zoom.transition,
                  filter: toneFilter,
                  imageOrientation: 'from-image',
                }}
                className="max-h-full max-w-full object-contain pointer-events-none origin-center"
              />
            )
          )}

          {/* 未调色提示（C5）：右侧与左侧逐像素相同时，别让人以为功能坏了。 */}
          {!afterBroken && !hasLuminarEdit && !hasTone && (
            <div
              role="status"
              className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-10 bg-background-base/85 backdrop-blur-md px-3.5 py-1.5 rounded-md text-xs font-medium text-white/80 border border-border-default pointer-events-none"
            >
              尚未调色，拖动滑杆查看效果
            </div>
          )}

          {/* After Badge */}
          <div className="absolute top-3 right-3 bg-background-base/85 backdrop-blur-xl px-3 py-1.5 rounded-md text-xs text-white/80 flex items-center gap-2 border border-white/15 select-text">
            {hasLuminarEdit ? (
              <span className="font-semibold flex items-center gap-1 text-white">
                <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                精修 (After)
              </span>
            ) : hasTone ? (
              <span className="font-semibold flex items-center gap-1 text-white">
                <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
                调色预检 (After)
                {tone && tone.exposure !== 0 && (
                  <span className="font-mono text-[11px] text-white/70 ml-1">
                    (
                    {tone.exposure > 0
                      ? `+${tone.exposure.toFixed(2)}`
                      : tone.exposure.toFixed(2)}
                    EV)
                  </span>
                )}
              </span>
            ) : (
              <span className="font-semibold flex items-center gap-1 text-white">
                <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
                未调色 (After)
              </span>
            )}
          </div>
        </div>
      </div>

      {/* 评级 / 旗标 / 色标已迁到窗口底部常驻状态栏（issue #62）：
          这里不再有悬浮胶囊与 4px 手柄。 */}

    </div>
  );
};
