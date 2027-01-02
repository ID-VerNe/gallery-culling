import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Columns2,
  Link,
  Unlink,
  Lock,
  Unlock,
  Pin,
  ArrowLeftRight,
  Sparkles,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { PhotoGroupInfo, ToneAdjustments, LumenStatus, PairSourceMode, LoupeOverlayMode } from '../types';
import { getToneFilterString } from '../utils/autoTone';
import {
  applyOrientationToTransform,
  computeRotatedFitScale,
  effectiveOrientation,
  relativeOrientationTransform,
} from '../utils/orientation';
import { useViewportImage, type ViewportImage } from '../hooks/useViewportImage';
import { useDualZoomPan } from '../hooks/useDualZoomPan';
import { LUMEN_UNAVAILABLE } from '../hooks/useLumenStatus';
import type { ActiveHistogramSource } from '../hooks/useHistogramAnalysis';
import type { ViewportEmptyState } from './PreviewViewport';
import { ViewportEmptyStateView } from './ViewportEmptyState';
import { ViewportZoomBar } from './ViewportZoomBar';
import { RawRenderingBanner } from './RawRenderingBanner';
import { ClippingOverlayCanvas } from './ClippingOverlayCanvas';
import { FocusPeakingOverlayCanvas } from './FocusPeakingOverlayCanvas';
import type { FocusPeakingColor, FocusPeakingSensitivity } from '../utils/imageAnalysis';
import { rawOnlyEmptyState } from '../utils/viewportRawCopy';
import { useShortcutPreset } from '../contexts/ShortcutPresetContext';
import { formatShortcutKeys } from '../utils/shortcutCatalog';
import {
  getElementAnchorPoint,
  isContextMenuKey,
  type ContextMenuPoint,
} from '../utils/menuKeyboard';

interface SplitCompareViewportProps {
  leftGroup?: PhotoGroupInfo;
  rightGroup?: PhotoGroupInfo;
  isLeftPinned: boolean;
  isRightPinned: boolean;
  onTogglePinLeft: () => void;
  onTogglePinRight: () => void;
  onSwap: () => void;
  /** LUMEN RAW 引擎握手状态；可用时 RAW-only 分组走真实解码，与单图视图同口径（M-02）。 */
  lumenStatus?: LumenStatus;
  /** 按分组取当前生效的调色（宿主传 `toneMap[id] ?? group.tone`）；缺失 → 不套 CSS 滤镜。 */
  getTone?: (group: PhotoGroupInfo) => ToneAdjustments | undefined;
  /** 翻页回调（C7）：仅当传入时渲染左右翻页覆盖层按钮；由宿主接线。 */
  onPrev?: () => void;
  onNext?: () => void;
  /** 是否显示高光溢出警告（红色遮罩）。 */
  showHighlightClipping?: boolean;
  /** 是否显示暗部溢出警告（蓝色遮罩）。 */
  showShadowClipping?: boolean;
  /** 是否开启实时峰值对焦叠加层（快捷键 K）。 */
  focusPeakingEnabled?: boolean;
  /** 峰值对焦灵敏度预设（默认 medium）。 */
  focusPeakingSensitivity?: FocusPeakingSensitivity;
  /** 峰值对焦高亮配色（默认 emerald）。 */
  focusPeakingColor?: FocusPeakingColor;
  /** 上报当前激活窗格的直方图采样源（跟随左/右窗格聚焦与基准切换）。 */
  onHistogramSourceChange?: (source: ActiveHistogramSource | null) => void;
  /** 锁定缩放的触发通道：视口把 toggleZoomLock 注册进此 ref，供全局快捷键转发。 */
  zoomLockRef?: React.MutableRefObject<() => void>;
  /** 配对照片（RAW+JPG）的图像源模式（默认 jpg）。 */
  pairSourceMode?: PairSourceMode;
  /** 左/右窗格右键 / 键盘上下文菜单回调（空窗格不触发）。 */
  onPhotoContextMenu?: (
    point: ContextMenuPoint,
    group: PhotoGroupInfo,
    pane: 'left' | 'right',
  ) => void;
  /** 集合级空状态（未加载/筛空/搜空/组合为空时整幅呈现，保留有图时的窗格占位）。 */
  emptyState?: ViewportEmptyState;
  /** 信息浮层档位（off / compact / detailed），双窗格同步响应 `I` 键循环。 */
  loupeOverlayMode?: LoupeOverlayMode;
}

/** 窗格级 LUMEN 渲染宽边（与单图视图一致）。 */
const LUMEN_PANE_WIDTH = 1600;

/** 双栏 hook 的栏序：第一栏是联动基准。模块级常量（hook 要求稳定引用）。 */
const PANES = ['left', 'right'] as const;

export const SplitCompareViewport: React.FC<SplitCompareViewportProps> = ({
  leftGroup,
  rightGroup,
  isLeftPinned,
  isRightPinned,
  onTogglePinLeft,
  onTogglePinRight,
  onSwap,
  lumenStatus,
  getTone,
  onPrev,
  onNext,
  showHighlightClipping = false,
  showShadowClipping = false,
  focusPeakingEnabled = false,
  focusPeakingSensitivity = 'medium',
  focusPeakingColor = 'emerald',
  onHistogramSourceChange,
  zoomLockRef,
  pairSourceMode = 'jpg',
  onPhotoContextMenu,
  emptyState,
  loupeOverlayMode = 'compact',
}) => {
  // 缩放/平移机器（联动/独立、绝对系拖拽、命中光标缩放、夹紧、分栏换图复位/锁定缩放）。
  // 分栏传入 [leftId, rightId]：推进未钉住候选图时绝不冲掉已钉住基准栏的缩放与平移。
  const shortcutPreset = useShortcutPreset();
  const prevKeys = formatShortcutKeys('prev', shortcutPreset);
  const nextKeys = formatShortcutKeys('next', shortcutPreset);
  const zoomLockKeys = formatShortcutKeys('zoom-lock', shortcutPreset);
  const zoom = useDualZoomPan(PANES, [leftGroup?.id, rightGroup?.id]);
  const zoomToggleLock = zoom.toggleZoomLock;

  useEffect(() => {
    if (!zoomLockRef) return;
    zoomLockRef.current = zoomToggleLock;
    return () => {
      zoomLockRef.current = () => {};
    };
  }, [zoomLockRef, zoomToggleLock]);

  const zoomImgRefRef = useRef(zoom.imgRef);
  zoomImgRefRef.current = zoom.imgRef;
  const leftImgElRef = useRef<HTMLImageElement | null>(null);
  const rightImgElRef = useRef<HTMLImageElement | null>(null);
  const [leftImgEl, setLeftImgEl] = useState<HTMLImageElement | null>(null);
  const [rightImgEl, setRightImgEl] = useState<HTMLImageElement | null>(null);
  const [leftLoadToken, setLeftLoadToken] = useState(0);
  const [rightLoadToken, setRightLoadToken] = useState(0);

  const setLeftCombinedRef = useCallback((el: HTMLImageElement | null) => {
    zoomImgRefRef.current('left')(el);
    leftImgElRef.current = el;
    setLeftImgEl((prev) => (prev === el ? prev : el));
  }, []);

  const setRightCombinedRef = useCallback((el: HTMLImageElement | null) => {
    zoomImgRefRef.current('right')(el);
    rightImgElRef.current = el;
    setRightImgEl((prev) => (prev === el ? prev : el));
  }, []);

  // 两个窗格各自的图片源（LUMEN 预览 + 失败 latch + C2 口径，三视口共用；
  // 有 JPG 且处于 JPG 模式时 hook 内短路 → 零请求、零额外成本）。
  // 在组件体调两次再传进 renderPane —— 守 hook 规则（不在循环/条件里调 hook）。
  const preferRaw = pairSourceMode === 'raw';
  const leftImage = useViewportImage(
    leftGroup,
    lumenStatus ?? LUMEN_UNAVAILABLE,
    LUMEN_PANE_WIDTH,
    false,
    preferRaw,
  );
  const rightImage = useViewportImage(
    rightGroup,
    lumenStatus ?? LUMEN_UNAVAILABLE,
    LUMEN_PANE_WIDTH,
    false,
    preferRaw,
  );

  // 翻页/钉基准后，把焦点指向「当前会变的那一侧」，
  // 避免独立模式下 ± 去动一张静止的基准图（M-01 风险项）。
  useEffect(() => {
    if (isLeftPinned && !isRightPinned) zoom.focusPane('right');
    else if (isRightPinned && !isLeftPinned) zoom.focusPane('left');
  }, [isLeftPinned, isRightPinned, zoom]);

  const leftTone = leftGroup ? getTone?.(leftGroup) : undefined;
  const rightTone = rightGroup ? getTone?.(rightGroup) : undefined;

  // 上报当前聚焦窗格给宿主直方图采样 Hook，并在 HistogramPanel 标注采样侧。
  useEffect(() => {
    if (!onHistogramSourceChange) return;
    const isLeftActive = zoom.activePane === 'left';
    const activeGroup = isLeftActive ? leftGroup : rightGroup;
    const activeImgEl = isLeftActive ? leftImgEl : rightImgEl;
    const activeLoadToken = isLeftActive ? leftLoadToken : rightLoadToken;
    const activeTone = isLeftActive ? leftTone : rightTone;
    const activeImage = isLeftActive ? leftImage : rightImage;
    const sideLabel = isLeftActive ? '左图' : '右图';
    const activeSource: PairSourceMode | null =
      activeGroup && activeImage.src ? (activeImage.lumenActive ? 'raw' : 'jpg') : null;

    onHistogramSourceChange({
      imgElement: activeGroup ? activeImgEl : null,
      photoId: activeGroup?.id,
      imageLoadToken: activeLoadToken,
      tone: activeTone,
      paneLabel: activeGroup ? `${sideLabel} · ${activeGroup.baseName}` : sideLabel,
      sourceBadge: activeSource,
      lumenActive: activeImage.lumenActive,
    });
  }, [
    onHistogramSourceChange,
    zoom.activePane,
    leftGroup,
    rightGroup,
    leftImgEl,
    rightImgEl,
    leftLoadToken,
    rightLoadToken,
    leftTone,
    rightTone,
    leftImage.lumenActive,
    rightImage.lumenActive,
    leftImage.src,
    rightImage.src,
  ]);

  useEffect(
    () => () => {
      onHistogramSourceChange?.(null);
    },
    [onHistogramSourceChange],
  );

  const renderPane = (
    group: PhotoGroupInfo | undefined,
    isLeft: boolean,
    transform: string,
    image: ViewportImage,
  ) => {
    if (!group) {
      return (
        <ViewportEmptyStateView
          variant="pane"
          emptyState={{
            title: isLeft ? '左侧未选择' : '右侧未选择',
            description: isLeft ? '从右侧宫格选一张作为基准' : '从右侧宫格选一张进行对比',
          }}
        />
      );
    }

    // RAW-only：解码中 → 渲染窗格并显示横幅；失败/未启用 → 明确占位而非破图（C2）。
    if (!image.src && !(image.rawOnly && image.loading)) {
      const engineAvailable = lumenStatus?.available === true;
      return (
        <ViewportEmptyStateView
          variant="pane"
          emptyState={
            image.rawOnly
              ? rawOnlyEmptyState({ engineAvailable })
              : {
                  title: isLeft ? '左侧未选择' : '右侧未选择',
                  description: isLeft
                    ? '从右侧宫格选一张作为基准'
                    : '从右侧宫格选一张进行对比',
                }
          }
        />
      );
    }

    // LUMEN 命中时不再叠加 CSS 滤镜（否则会把图像 develop 两次）——与单图视图同规则。
    const toneFilter = image.lumenActive ? 'none' : getToneFilterString(getTone?.(group));

    const isPinned = isLeft ? isLeftPinned : isRightPinned;
    const onTogglePin = isLeft ? onTogglePinLeft : onTogglePinRight;
    // issue #89：`Q` = 钉左 / 再按取消；`B` 是「切换基准」（有基准则取消，否则钉左），
    // 语义不同，不能并成「Q 或 B」。右栏的钉右键仍是 `Shift + Q`。
    const shortcutHint = isLeft ? 'Q' : 'Shift + Q';
    const pane = isLeft ? 'left' : 'right';
    const bind = zoom.bindPane(pane);
    const isFocused = !zoom.sync && zoom.activePane === pane;
    const paneImgElRef = isLeft ? leftImgElRef : rightImgElRef;
    const setPaneImgRef = isLeft ? setLeftCombinedRef : setRightCombinedRef;
    const paneLoadToken = isLeft ? leftLoadToken : rightLoadToken;
    const paneOrient = relativeOrientationTransform(
      group.exif?.orientation,
      effectiveOrientation(group),
    );
    const paneImg = paneImgElRef.current;
    const paneFitScale =
      paneOrient.isQuarterTurn && paneImg && paneImg.parentElement
        ? computeRotatedFitScale(
            paneImg.naturalWidth || paneImg.offsetWidth,
            paneImg.naturalHeight || paneImg.offsetHeight,
            paneImg.parentElement.clientWidth,
            paneImg.parentElement.clientHeight,
            true,
          )
        : 1;
    const paneTransform = applyOrientationToTransform(transform, paneOrient, paneFitScale);
    const handlePaneImgLoad = isLeft
      ? () => {
          setLeftLoadToken((t) => t + 1);
          zoom.reclampPane('left');
        }
      : () => {
          setRightLoadToken((t) => t + 1);
          zoom.reclampPane('right');
        };

    return (
      <div
        ref={bind.ref}
        data-viewport-photo
        tabIndex={0}
        onWheel={bind.onWheel}
        onMouseDown={() => zoom.focusPane(pane)}
        onFocus={() => zoom.focusPane(pane)}
        onPointerDown={bind.onPointerDown}
        onPointerMove={bind.onPointerMove}
        onPointerUp={bind.onPointerUp}
        onPointerCancel={bind.onPointerUp}
        onDoubleClick={bind.onDoubleClick}
        onContextMenu={
          onPhotoContextMenu
            ? (e) => {
                e.preventDefault();
                onPhotoContextMenu({ x: e.clientX, y: e.clientY }, group, pane);
              }
            : undefined
        }
        onKeyDown={
          onPhotoContextMenu
            ? (e) => {
                if (isContextMenuKey(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  onPhotoContextMenu(getElementAnchorPoint(e.currentTarget), group, pane);
                }
              }
            : undefined
        }
        className={`focus-ring-inset relative flex-1 bg-background-base overflow-hidden flex items-center justify-center border-r border-border-subtle last:border-r-0 select-none ${
          zoom.isDragging ? 'cursor-grabbing' : 'cursor-grab'
        } ${isPinned ? 'ring-2 ring-inset ring-amber-500/50' : ''}`}
      >
        {/* 当前聚焦窗格的可见提示（独立模式下 ± / 滚轮作用于它）。
            用叠加描边而非 hover，窄屏/触控下依然可靠。 */}
        {isFocused && (
          <div
            className="absolute inset-0 border-2 border-sky-400/60 pointer-events-none z-10"
            aria-hidden="true"
          />
        )}

        {image.src && (
          <img
            ref={setPaneImgRef}
            src={image.src}
            alt={group.baseName}
            draggable={false}
            crossOrigin="anonymous"
            data-lumen-active={image.lumenActive ? 'true' : undefined}
            data-quarter-turn={paneOrient.isQuarterTurn ? 'true' : undefined}
            data-rotated-fit-scale={paneOrient.isQuarterTurn ? String(paneFitScale) : undefined}
            onLoad={handlePaneImgLoad}
            onError={image.markBroken}
            style={{
              transform: paneTransform,
              transition: zoom.transition,
              imageOrientation: 'from-image',
              filter: toneFilter,
            }}
            className="max-h-full max-w-full object-contain pointer-events-none origin-center"
          />
        )}

        <ClippingOverlayCanvas
          imgRef={paneImgElRef}
          src={image.src}
          photoId={group.id}
          imageLoadToken={paneLoadToken}
          toneFilter={toneFilter}
          isHoldOriginal={false}
          showHighlights={showHighlightClipping}
          showShadows={showShadowClipping}
          transform={paneTransform}
          transition={zoom.transition}
          pane={pane}
        />

        <FocusPeakingOverlayCanvas
          imgRef={paneImgElRef}
          src={image.src}
          photoId={group.id}
          imageLoadToken={paneLoadToken}
          toneFilter={toneFilter}
          isHoldOriginal={false}
          enabled={focusPeakingEnabled}
          sensitivity={focusPeakingSensitivity}
          color={focusPeakingColor}
          transform={paneTransform}
          transition={zoom.transition}
          pane={pane}
        />

        {/* RAW-only 首次进入时的轻提示（与单图视图一致，不弹窗） */}
        {image.loading && <RawRenderingBanner />}

        {/* 顶边弹性防碰撞行：标题/EXIF/基准按钮与「含成品」徽章共享同一行，窄屏不重叠。 */}
        <div className="absolute inset-x-3 top-3 flex items-start justify-between gap-2 pointer-events-none">
          {/* Top title, Reference status & Pin button */}
          <div className="flex items-center gap-2 select-none flex-wrap min-w-0">
            <div className="bg-background-base/85 backdrop-blur px-3 py-1.5 rounded-md text-xs text-white flex items-center gap-2 border border-border-default select-text pointer-events-auto min-w-0 max-w-full">
              <span className="font-mono font-medium truncate">{group.baseName}</span>
              {image.src && (
                <span
                  data-testid={`split-source-badge-${pane}`}
                  data-source={image.lumenActive ? 'raw' : 'jpg'}
                  className={`shrink-0 px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold leading-none border ${
                    image.lumenActive
                      ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                      : 'bg-white/10 border-white/15 text-white/75'
                  }`}
                >
                  {image.lumenActive ? 'RAW' : 'JPG'}
                </span>
              )}
              {group.relativeDir && (
                <span
                  className="px-1.5 py-0.5 rounded bg-white/10 border border-border-default font-mono text-[10px] leading-tight text-white/70 truncate max-w-[160px]"
                  title={group.relativeDir}
                >
                  {group.relativeDir}
                </span>
              )}
              {loupeOverlayMode !== 'off' && group.exif && (
                <span
                  data-testid={`split-exif-${pane}`}
                  data-overlay-mode={loupeOverlayMode}
                  className="text-[11px] text-white/70 font-mono tabular-nums shrink-0"
                >
                  {[
                    loupeOverlayMode === 'detailed'
                      ? group.exif.cameraModel || group.exif.cameraMake
                      : null,
                    loupeOverlayMode === 'detailed' ? group.exif.lensModel : null,
                    group.exif.focalLength,
                    group.exif.aperture,
                    group.exif.shutterSpeed,
                    group.exif.iso ? `ISO${group.exif.iso}` : null,
                    loupeOverlayMode === 'detailed' ? group.exif.exposureBias : null,
                    loupeOverlayMode === 'detailed' ? group.exif.dateTime : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              )}
            </div>

            {/* Reference / Candidate badge & Pin trigger */}
            <button
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin();
              }}
              className={`focus-ring pointer-events-auto flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                isPinned
                  ? 'bg-amber-500 text-black font-semibold ring-1 ring-amber-400'
                  : 'bg-background-base/85 hover:bg-white/15 text-white/80 hover:text-white border border-white/15'
              }`}
              title={
                isPinned
                  ? `已锁定为基准（按 B 或对应键取消）`
                  : `锁定对比基准（${shortcutHint}）`
              }
              aria-label={
                isPinned
                  ? `取消将 ${group.baseName} 锁定为对比基准`
                  : `将 ${group.baseName} 锁定为对比基准（${shortcutHint}）`
              }
              aria-pressed={isPinned}
            >
              <Pin
                className={`w-3.5 h-3.5 ${isPinned ? 'fill-black' : ''}`}
                aria-hidden="true"
              />
              <span className="pb-[1px] whitespace-nowrap">
                {isPinned ? '基准参考' : `设为基准 (${shortcutHint})`}
              </span>
            </button>
          </div>

          {/* 含成品提示：该分组存在 edited（Luminar 成果）。
              仅作提示，主图口径仍是工作版（jpg/raw + LUMEN 调色）。 */}
          {group.edited && (
            <div
              className="shrink-0 bg-purple-500/15 border border-purple-500/30 text-purple-300 backdrop-blur px-2 py-1 rounded-md text-[10px] font-medium flex items-center gap-1 pointer-events-none"
              title="包含精修成果 (Luminar AI)"
            >
              <Sparkles className="w-3 h-3" aria-hidden="true" />
              <span>含成品</span>
            </div>
          )}
        </div>

        {/* 评级 / 旗标 / 色标已迁到窗口底部常驻状态栏（issue #62）：
            双图时状态栏按 L / R 分两组，各自绑定本窗格的 group。 */}
      </div>
    );
  };

  return (
    <div className="flex-1 flex flex-col h-full w-full bg-background-base relative">
      {/* Top Sync & Compare Control Bar */}
      <div className="h-9 bg-background-base border-b border-border-default flex items-center justify-between gap-2 px-3 text-xs text-white/80 select-none">
        <div className="flex items-center gap-2 font-medium min-w-0">
          <Columns2 className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
          <span className="whitespace-nowrap">双图对比视图</span>
          <span className="text-[11px] text-white/60 truncate hidden lg:inline">
            {isLeftPinned
              ? '左图为基准，流动切换右图'
              : isRightPinned
              ? '右图为基准，流动切换左图'
              : '点击“设为基准”固定任意一张对比'}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Swap A/B button */}
          <button
            onClick={onSwap}
            className="focus-ring flex items-center gap-1.5 px-2.5 py-1 bg-white/10 hover:bg-white/20 text-white/80 hover:text-white rounded text-[11px] font-medium transition-colors"
            title="对调左右两张照片 (快捷键 S)"
            aria-label="对调左右两张照片（快捷键 S）"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="pb-[1px]">左右互换 (S)</span>
          </button>

          <ViewportZoomBar
            zoom={zoom}
            panes={{
              first: 'left',
              second: 'right',
              firstShort: 'L',
              secondShort: 'R',
              firstName: '左',
              secondName: '右',
              dimClass: 'text-white/60',
            }}
            zoomOutLabel="缩小双图"
            zoomInLabel="放大双图"
          />

          {/* Zoom Lock toggle (warm amber when active, beside Sync Zoom toggle) */}
          <button
            type="button"
            onClick={zoom.toggleZoomLock}
            className={`focus-ring flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium active:scale-[0.96] press ${
              zoom.zoomLocked
                ? 'bg-amber-500 text-black font-semibold shadow-sm'
                : 'bg-background-surface-hover text-white/70 hover:text-white hover:bg-white/10'
            }`}
            title={
              zoom.zoomLocked
                ? `已锁定缩放：切换照片时保持当前缩放与平移（快捷键 ${zoomLockKeys}）`
                : `锁定缩放：切换照片时保持当前缩放与平移（快捷键 ${zoomLockKeys}）`
            }
            aria-label="切换锁定缩放"
            aria-pressed={zoom.zoomLocked}
          >
            {zoom.zoomLocked ? (
              <Lock className="w-3 h-3" aria-hidden="true" />
            ) : (
              <Unlock className="w-3 h-3" aria-hidden="true" />
            )}
            <span className="pb-[1px] whitespace-nowrap">锁定缩放</span>
          </button>

          {/* Sync Zoom toggle */}
          <button
            onClick={zoom.toggleSync}
            className={`focus-ring flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium active:scale-[0.96] press ${
              zoom.sync
                ? 'bg-white text-black shadow-sm'
                : 'bg-background-surface-hover text-white/70 hover:text-white hover:bg-white/10'
            }`}
            title="开启后双图同步缩放和平移；关闭后滚轮/拖拽/± 只作用于聚焦窗格"
            aria-label="切换双图联动同步缩放"
            aria-pressed={zoom.sync}
          >
            {zoom.sync ? (
              <Link className="w-3 h-3" aria-hidden="true" />
            ) : (
              <Unlink className="w-3 h-3" aria-hidden="true" />
            )}
            <span className="pb-[1px] whitespace-nowrap">
              {zoom.sync ? '联动同步开启' : '独立缩放'}
            </span>
          </button>
        </div>
      </div>

      {/* Side-by-side Panes (or shared full-width empty state when collection is empty) */}
      <div className="flex-1 flex overflow-hidden select-none">
        {!leftGroup && !rightGroup && emptyState && emptyState.kind !== 'unselected' ? (
          <ViewportEmptyStateView variant="full" emptyState={emptyState} />
        ) : (
          <>
            {renderPane(leftGroup, true, zoom.transformOf('left'), leftImage)}
            {renderPane(rightGroup, false, zoom.transformOf('right'), rightImage)}
          </>
        )}
      </div>

      {/* 翻页覆盖层（C7）：仅当宿主传入回调时渲染，复用单图视图的样式与图标。 */}
      {onPrev && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onPrev();
          }}
          className="focus-ring absolute left-3 top-1/2 -translate-y-1/2 p-3 z-20 bg-background-base/70 hover:ring-1 hover:ring-white/25 active:scale-[0.96] text-white rounded-full press backdrop-blur-sm pointer-events-auto"
          title={`上一张 (${prevKeys})`}
          aria-label={`上一张照片（快捷键 ${prevKeys}）`}
        >
          <ChevronLeft className="w-6 h-6" aria-hidden="true" />
        </button>
      )}
      {onNext && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onNext();
          }}
          className="focus-ring absolute right-3 top-1/2 -translate-y-1/2 p-3 z-20 bg-background-base/70 hover:ring-1 hover:ring-white/25 active:scale-[0.96] text-white rounded-full press backdrop-blur-sm pointer-events-auto"
          title={`下一张 (${nextKeys})`}
          aria-label={`下一张照片（快捷键 ${nextKeys}）`}
        >
          <ChevronRight className="w-6 h-6" aria-hidden="true" />
        </button>
      )}
    </div>
  );
};
