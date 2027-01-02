import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Columns2,
  Link,
  Unlink,
  Sparkles,
  Sliders,
} from 'lucide-react';
import { PhotoGroupInfo, ToneAdjustments, LumenStatus, PairSourceMode, LoupeOverlayMode } from '../types';
import { api } from '../services/api';
import { DEFAULT_TONE, getToneFilterString, toneEquals } from '../utils/autoTone';
import {
  applyOrientationToTransform,
  computeRotatedFitScale,
  effectiveOrientation,
  relativeOrientationTransform,
} from '../utils/orientation';
import { useViewportImage } from '../hooks/useViewportImage';
import { useDualZoomPan } from '../hooks/useDualZoomPan';
import { LUMEN_UNAVAILABLE } from '../hooks/useLumenStatus';
import type { ActiveHistogramSource } from '../hooks/useHistogramAnalysis';
import type { ViewportEmptyState } from './PreviewViewport';
import { ViewportEmptyStateView } from './ViewportEmptyState';
import { ViewportZoomBar } from './ViewportZoomBar';
import { ExifCapsule } from './ExifCapsule';
import { RawRenderingBanner } from './RawRenderingBanner';
import { ClippingOverlayCanvas } from './ClippingOverlayCanvas';
import { rawOnlyEmptyState } from '../utils/viewportRawCopy';
import {
  getElementAnchorPoint,
  isContextMenuKey,
  type ContextMenuPoint,
} from '../utils/menuKeyboard';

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
  /** 是否显示高光溢出警告（红色遮罩）。 */
  showHighlightClipping?: boolean;
  /** 是否显示暗部溢出警告（蓝色遮罩）。 */
  showShadowClipping?: boolean;
  /** 上报当前聚焦窗格的直方图采样源（默认调色后窗格，点击左侧切换至原片）。 */
  onHistogramSourceChange?: (source: ActiveHistogramSource | null) => void;
  /** 配对照片（RAW+JPG）的图像源模式（默认 jpg）。 */
  pairSourceMode?: PairSourceMode;
  /** 视口右键 / 键盘上下文菜单回调。 */
  onPhotoContextMenu?: (point: ContextMenuPoint, group: PhotoGroupInfo) => void;
  /** 信息浮层档位（off / compact / detailed），由宿主 `I` 键循环控制。 */
  loupeOverlayMode?: LoupeOverlayMode;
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
  showHighlightClipping = false,
  showShadowClipping = false,
  onHistogramSourceChange,
  pairSourceMode = 'jpg',
  onPhotoContextMenu,
  loupeOverlayMode = 'compact',
  emptyState = {
    title: '未加载照片',
    description: '请选择存放 JPG 的文件夹用于浏览与选片；RAW 文件夹可选。',
  },
}) => {
  // 缩放/平移机器（联动锁焦 L-01、绝对系拖拽、命中光标缩放、夹紧、换图复位）。
  // 调色结果在右侧，独立模式的默认作用栏是 after。
  const zoom = useDualZoomPan(PANES, group?.id, PANES[1]);

  const zoomImgRefRef = useRef(zoom.imgRef);
  zoomImgRefRef.current = zoom.imgRef;
  const beforeImgElRef = useRef<HTMLImageElement | null>(null);
  const afterImgElRef = useRef<HTMLImageElement | null>(null);
  const [beforeImgEl, setBeforeImgEl] = useState<HTMLImageElement | null>(null);
  const [afterImgEl, setAfterImgEl] = useState<HTMLImageElement | null>(null);
  const [beforeLoadToken, setBeforeLoadToken] = useState(0);
  const [afterLoadToken, setAfterLoadToken] = useState(0);

  const setBeforeCombinedRef = useCallback((el: HTMLImageElement | null) => {
    zoomImgRefRef.current('before')(el);
    beforeImgElRef.current = el;
    setBeforeImgEl((prev) => (prev === el ? prev : el));
  }, []);

  const setAfterCombinedRef = useCallback((el: HTMLImageElement | null) => {
    zoomImgRefRef.current('after')(el);
    afterImgElRef.current = el;
    setAfterImgEl((prev) => (prev === el ? prev : el));
  }, []);

  // 图片源解析：左栏请求未调色原片（original: true），右栏在无 Luminar 成片时请求调色后版本（original: false）。
  const hasLuminarEdit = !!group?.edited?.path;
  const effectiveLumenStatus = lumenStatus ?? LUMEN_UNAVAILABLE;
  const preferRaw = pairSourceMode === 'raw';
  const beforeImage = useViewportImage(group, effectiveLumenStatus, LUMEN_PANE_WIDTH, true, preferRaw);
  const afterImage = useViewportImage(
    hasLuminarEdit ? undefined : group,
    effectiveLumenStatus,
    LUMEN_PANE_WIDTH,
    false,
    preferRaw,
  );

  // 右侧 After 窗格独立破图恢复（覆盖 Luminar 精修图缺失或读取失败，不影响左侧 Before）。
  const [afterBroken, setAfterBroken] = useState(false);
  const [afterRetryToken, setAfterRetryToken] = useState(0);

  useEffect(() => {
    setAfterBroken(false);
    setAfterRetryToken(0);
  }, [group?.id, group?.edited?.path]);

  // After image source: If Luminar AI edited version exists, use it;
  // when holding original on a LUMEN RAW photo, show the left original preview on the right pane.
  const showHoldOriginalLumen = !hasLuminarEdit && isHoldOriginal && afterImage.lumenActive;
  const baseAfterSrc = hasLuminarEdit
    ? api.toAssetUrl(group!.edited!.path)
    : showHoldOriginalLumen
      ? beforeImage.src
      : afterImage.src;
  const afterSrc =
    afterBroken || !baseAfterSrc
      ? null
      : hasLuminarEdit && afterRetryToken > 0
      ? `${baseAfterSrc}${baseAfterSrc.includes('?') ? '&' : '?'}retry=${afterRetryToken}`
      : baseAfterSrc;
  const afterLumenActive =
    !hasLuminarEdit && (showHoldOriginalLumen ? beforeImage.lumenActive : afterImage.lumenActive);

  // LUMEN 命中时不再叠加 CSS 滤镜（否则 develop 两次）；edited 成品与按住原片同样不套。
  const toneFilter =
    !hasLuminarEdit && !isHoldOriginal && !afterLumenActive
      ? getToneFilterString(tone)
      : 'none';
  // 直接从 tone 判定是否已调色，与 CSS 滤镜输出解耦（避免 LUMEN RAW 或按住 V 时误判为未调色）。
  const hasTone = Boolean(tone && !toneEquals(tone, DEFAULT_TONE));

  // 上报当前聚焦窗格给宿主直方图采样 Hook（默认右侧调色后，点击左侧切换至原片）。
  useEffect(() => {
    if (!onHistogramSourceChange) return;
    if (!group) {
      onHistogramSourceChange(null);
      return;
    }
    if (zoom.activePane === 'before') {
      onHistogramSourceChange({
        imgElement: beforeImgEl,
        photoId: group.id,
        imageLoadToken: beforeLoadToken,
        tone: undefined,
        paneLabel: '原片 (Before)',
        sourceBadge: beforeImage.src ? (beforeImage.lumenActive ? 'raw' : 'jpg') : null,
        lumenActive: beforeImage.lumenActive,
      });
    } else {
      onHistogramSourceChange({
        imgElement: afterBroken ? null : afterImgEl,
        photoId: group.id,
        imageLoadToken: afterLoadToken,
        tone: hasLuminarEdit ? undefined : tone,
        paneLabel: hasLuminarEdit ? '精修 (After)' : '调色后 (After)',
        sourceBadge: !afterBroken && afterSrc ? (afterLumenActive ? 'raw' : 'jpg') : null,
        lumenActive: hasLuminarEdit || afterLumenActive,
      });
    }
  }, [
    onHistogramSourceChange,
    group,
    zoom.activePane,
    beforeImgEl,
    afterImgEl,
    afterBroken,
    beforeLoadToken,
    afterLoadToken,
    hasLuminarEdit,
    tone,
    beforeImage.lumenActive,
    beforeImage.src,
    afterLumenActive,
    afterSrc,
  ]);

  useEffect(
    () => () => {
      onHistogramSourceChange?.(null);
    },
    [onHistogramSourceChange],
  );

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

  const orientationTransform = relativeOrientationTransform(
    group.exif?.orientation,
    effectiveOrientation(group),
  );
  const beforeFitScale =
    orientationTransform.isQuarterTurn && beforeImgElRef.current?.parentElement
      ? computeRotatedFitScale(
          beforeImgElRef.current.naturalWidth || beforeImgElRef.current.offsetWidth,
          beforeImgElRef.current.naturalHeight || beforeImgElRef.current.offsetHeight,
          beforeImgElRef.current.parentElement.clientWidth,
          beforeImgElRef.current.parentElement.clientHeight,
          true,
        )
      : 1;
  const afterFitScale =
    orientationTransform.isQuarterTurn && afterImgElRef.current?.parentElement
      ? computeRotatedFitScale(
          afterImgElRef.current.naturalWidth || afterImgElRef.current.offsetWidth,
          afterImgElRef.current.naturalHeight || afterImgElRef.current.offsetHeight,
          afterImgElRef.current.parentElement.clientWidth,
          afterImgElRef.current.parentElement.clientHeight,
          true,
        )
      : 1;
  const beforeTransform = applyOrientationToTransform(
    zoom.transformOf('before'),
    orientationTransform,
    beforeFitScale,
  );
  const afterTransform = applyOrientationToTransform(
    zoom.transformOf('after'),
    orientationTransform,
    afterFitScale,
  );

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
          tabIndex={0}
          onWheel={beforeBind.onWheel}
          onMouseDown={() => zoom.focusPane('before')}
          onFocus={() => zoom.focusPane('before')}
          onPointerDown={beforeBind.onPointerDown}
          onPointerMove={beforeBind.onPointerMove}
          onPointerUp={beforeBind.onPointerUp}
          onPointerCancel={beforeBind.onPointerUp}
          onDoubleClick={beforeBind.onDoubleClick}
          onContextMenu={
            onPhotoContextMenu && group
              ? (e) => {
                  e.preventDefault();
                  onPhotoContextMenu({ x: e.clientX, y: e.clientY }, group);
                }
              : undefined
          }
          onKeyDown={
            onPhotoContextMenu && group
              ? (e) => {
                  if (isContextMenuKey(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    onPhotoContextMenu(getElementAnchorPoint(e.currentTarget), group);
                  }
                }
              : undefined
          }
          className={`focus-ring-inset relative flex-1 bg-background-base overflow-hidden flex items-center justify-center border-r border-border-subtle ${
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
              ref={setBeforeCombinedRef}
              src={beforeImage.src}
              alt={`${group.baseName} 调色前原片`}
              draggable={false}
              crossOrigin="anonymous"
              data-lumen-active={beforeImage.lumenActive ? 'true' : undefined}
              data-quarter-turn={orientationTransform.isQuarterTurn ? 'true' : undefined}
              data-rotated-fit-scale={orientationTransform.isQuarterTurn ? String(beforeFitScale) : undefined}
              onLoad={() => setBeforeLoadToken((t) => t + 1)}
              onError={beforeImage.markBroken}
              style={{
                transform: beforeTransform,
                transition: zoom.transition,
                imageOrientation: 'from-image',
              }}
              className="max-h-full max-w-full object-contain pointer-events-none origin-center"
            />
          )}

          <ClippingOverlayCanvas
            imgRef={beforeImgElRef}
            src={beforeImage.src}
            photoId={group.id}
            imageLoadToken={beforeLoadToken}
            toneFilter="none"
            isHoldOriginal={false}
            showHighlights={showHighlightClipping}
            showShadows={showShadowClipping}
            transform={beforeTransform}
            transition={zoom.transition}
            pane="before"
          />

          {beforeImage.loading && <RawRenderingBanner />}

          {/* 左侧顶栏弹性防碰撞行：Before 徽章与 EXIF 胶囊共享同一行，窄屏自动截断不重叠。 */}
          <div className="absolute inset-x-3 top-3 flex items-start justify-between gap-2 pointer-events-none">
            {/* Before Badge */}
            <div className="bg-background-base/85 backdrop-blur-xl px-3 py-1.5 rounded-md text-xs text-white/80 flex items-center gap-2 border border-white/15 select-text pointer-events-auto min-w-0 shrink">
              <span className="font-semibold text-white shrink-0">原片 (Before)</span>
              {beforeImage.src && (
                <span
                  data-testid="before-source-badge"
                  data-source={beforeImage.lumenActive ? 'raw' : 'jpg'}
                  className={`shrink-0 px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold leading-none border ${
                    beforeImage.lumenActive
                      ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                      : 'bg-white/10 border-white/15 text-white/75'
                  }`}
                >
                  {beforeImage.lumenActive ? 'RAW' : 'JPG'}
                </span>
              )}
              <span className="text-white/40 shrink-0">|</span>
              <span className="font-mono text-[11px] text-white/70 truncate">
                {group.baseName}
              </span>
            </div>

            {/* V-07：与 Preview 视口对齐的 EXIF 胶囊（行内模式参与弹性排版）。 */}
            <ExifCapsule
              exif={group.exif}
              relativeDir={group.relativeDir}
              mode={loupeOverlayMode}
              inline
            />
          </div>
        </div>

        {/* Right: After (Adjusted or Luminar Edit) */}
        <div
          ref={afterBind.ref}
          data-viewport-photo
          tabIndex={0}
          onWheel={afterBind.onWheel}
          onMouseDown={() => zoom.focusPane('after')}
          onFocus={() => zoom.focusPane('after')}
          onPointerDown={afterBind.onPointerDown}
          onPointerMove={afterBind.onPointerMove}
          onPointerUp={afterBind.onPointerUp}
          onPointerCancel={afterBind.onPointerUp}
          onDoubleClick={afterBind.onDoubleClick}
          onContextMenu={
            onPhotoContextMenu && group
              ? (e) => {
                  e.preventDefault();
                  onPhotoContextMenu({ x: e.clientX, y: e.clientY }, group);
                }
              : undefined
          }
          onKeyDown={
            onPhotoContextMenu && group
              ? (e) => {
                  if (isContextMenuKey(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    onPhotoContextMenu(getElementAnchorPoint(e.currentTarget), group);
                  }
                }
              : undefined
          }
          className={`focus-ring-inset relative flex-1 bg-background-base overflow-hidden flex items-center justify-center ${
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
                  if (!hasLuminarEdit) {
                    afterImage.retry();
                    if (showHoldOriginalLumen) beforeImage.retry();
                  }
                },
              }}
            />
          ) : (
            afterSrc && (
              <>
                <img
                  ref={setAfterCombinedRef}
                  src={afterSrc}
                  alt={`${group.baseName} 调色后效果`}
                  draggable={false}
                  crossOrigin="anonymous"
                  data-lumen-active={hasLuminarEdit || afterLumenActive ? 'true' : undefined}
                  data-quarter-turn={orientationTransform.isQuarterTurn ? 'true' : undefined}
                  data-rotated-fit-scale={orientationTransform.isQuarterTurn ? String(afterFitScale) : undefined}
                  onLoad={() => setAfterLoadToken((t) => t + 1)}
                  onError={() => setAfterBroken(true)}
                  style={{
                    transform: afterTransform,
                    transition: zoom.transition,
                    filter: toneFilter,
                    imageOrientation: 'from-image',
                  }}
                  className="max-h-full max-w-full object-contain pointer-events-none origin-center"
                />
                <ClippingOverlayCanvas
                  imgRef={afterImgElRef}
                  src={afterSrc}
                  photoId={group.id}
                  imageLoadToken={afterLoadToken}
                  toneFilter={toneFilter}
                  isHoldOriginal={isHoldOriginal}
                  showHighlights={showHighlightClipping}
                  showShadows={showShadowClipping}
                  transform={afterTransform}
                  transition={zoom.transition}
                  pane="after"
                />
              </>
            )
          )}

          {!hasLuminarEdit && afterImage.loading && <RawRenderingBanner />}

          {/* Hold Original Indicator — static, no pulsing animation (F-20) */}
          {isHoldOriginal && (
            <div
              role="status"
              className="absolute top-14 left-1/2 -translate-x-1/2 z-10 bg-background-base/90 backdrop-blur-md px-3.5 py-1.5 rounded-md text-xs font-semibold text-amber-300 border border-amber-500/40 pointer-events-none whitespace-nowrap"
            >
              正在查看原片（松开 V 键恢复）
            </div>
          )}

          {/* 未调色提示（C5）：右侧与左侧逐像素相同时，别让人以为功能坏了；按住看原片时不误闪。 */}
          {!afterBroken && !hasLuminarEdit && !hasTone && !isHoldOriginal && (
            <div
              role="status"
              className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-10 bg-background-base/85 backdrop-blur-md px-3.5 py-1.5 rounded-md text-xs font-medium text-white/80 border border-border-default pointer-events-none"
            >
              尚未调色，拖动滑杆查看效果
            </div>
          )}

          {/* After Badge */}
          <div className="absolute top-3 right-3 bg-background-base/85 backdrop-blur-xl px-3 py-1.5 rounded-md text-xs text-white/80 flex items-center gap-2 border border-white/15 select-text">
            {!hasLuminarEdit && !afterBroken && afterSrc && (
              <span
                data-testid="after-source-badge"
                data-source={afterLumenActive ? 'raw' : 'jpg'}
                className={`shrink-0 px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold leading-none border ${
                  afterLumenActive
                    ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                    : 'bg-white/10 border-white/15 text-white/75'
                }`}
              >
                {afterLumenActive ? 'RAW' : 'JPG'}
              </span>
            )}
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
            ) : isHoldOriginal ? (
              <span className="font-semibold flex items-center gap-1 text-amber-300">
                <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
                原片预览 (V)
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
