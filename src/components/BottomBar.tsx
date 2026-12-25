import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PhotoGroupInfo, ToneAdjustments, type ColorLabel } from '../types';
import {
  Check,
  ExternalLink,
  Eye,
  HardDrive,
  Keyboard,
  MoreHorizontal,
  Pin,
  Redo2,
  Search,
  Sliders,
  Star,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
  Maximize,
} from 'lucide-react';
// 键位表单一归属（issue #51）：速查行按 id 从目录取，不在此另写一份文案。
import { BAR_SHORTCUT_IDS, findShortcut } from '../utils/shortcutCatalog';
import { LABEL_NAMES, isColorLabel } from '../utils/labels';
import { LabelDots } from './LabelDots';
import {
  STATUS_BAR,
  STATUS_BUTTON,
  STATUS_DIVIDER,
  STATUS_GROUP_TEXT,
  STATUS_HINT,
  STATUS_ICON_BUTTON,
  STATUS_PANE,
  STATUS_STAR_BUTTON,
  STATUS_VALUE,
} from './viewportBarStyles';

/**
 * 状态栏里的一个窗格（issue #62）。
 *
 * 单图 / 前后对照只有 1 个；双图有 `L` / `R` 两个，各自绑定自己的 group 与
 * 动作回调，保证「给左图点红标不会误改右图」（SH-01 的窗格分流口径）。
 */
export interface StatusPane {
  /** 双图窗格标识；单图 / 前后对照留空。 */
  slot?: 'L' | 'R';
  group?: PhotoGroupInfo;
  /** 当前生效的调色（只用于曝光补偿读数）。 */
  tone?: ToneAdjustments;
  onRate: (rating: number) => void;
  onFlag: (flag: 'pick' | 'reject' | 'none') => void;
  onLabel?: (label: ColorLabel) => void;
}

/** 单图视口没有自己的缩放条，读数与按钮由状态栏承载（F-25 的可发现性不回退）。 */
export interface StatusZoom {
  label: string;
  atMin: boolean;
  atMax: boolean;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onReset: () => void;
}

/** 帮助 / 元数据 / 动作入口的键帽全部从目录派生（issue #51 / #61），避免多处漂移。 */
const HELP_KEYS = findShortcut('help')?.keys ?? 'F1';
const LENS_META_KEYS = findShortcut('lens-meta')?.keys ?? 'G';
const PICK_KEYS = findShortcut('pick')?.keys ?? 'F';
const REJECT_KEYS = findShortcut('reject')?.keys ?? 'X';
const OPEN_EXTERNAL_KEYS = findShortcut('open-external')?.keys ?? 'W';
const ZOOM_1TO1_KEYS = findShortcut('zoom-1to1')?.keys ?? 'Z';
const BASE_CURRENT_KEYS = findShortcut('base-current')?.keys ?? '空格';
const HOLD_ORIGINAL_KEYS = findShortcut('hold-original')?.keys ?? 'V（按住）';
const UNDO_KEYS = findShortcut('undo')?.keys ?? 'Ctrl/⌘ + Z';
const REDO_KEYS = findShortcut('redo')?.keys ?? 'Ctrl/⌘ + Shift + Z';

interface BottomBarProps {
  /** 一个或多个窗格；空数组 = 未加载照片。 */
  panes?: StatusPane[];
  currentGroup?: PhotoGroupInfo;
  currentIndex: number;
  totalCount: number;
  onOpenExternal: () => void;
  onOpenMetadataModal?: () => void;
  onOpenShortcutHelp?: () => void;
  /**
   * 宫格搜索是否正在收窄宫格列表。搜索只作用于宫格（给宫格做减法），
   * 中心视口与底栏仍锚定工作集；为真时把两个口径都摆出来，避免
   * `501/1200` 被误读成"搜索后的计数"。
   */
  searchActive?: boolean;
  /** 宫格搜索的命中数（用于「宫格筛选 X/Y」口径）。 */
  searchResultCount?: number;
  /** 单图缩放读数与按钮（双图 / 前后对照各自顶部已有控制条，不传）。 */
  zoom?: StatusZoom;
  /**
   * 多步撤销/重做（FR-04）。`1..5/f/x/r` 按下即写 `.xmp`，键盘有
   * `Ctrl/Cmd+Z` 与 `Ctrl/Cmd+Shift+Z`，这里给鼠标用户同样的入口 —— 否则
   * "能回退"只对键盘用户成立。
   */
  onUndo?: () => void;
  /** 是否有可撤销的改动（驱动按钮可用态）。 */
  canUndo?: boolean;
  /** 下一条将被撤销的命令描述，如「淘汰 3 张」；空串表示栈空。 */
  undoSummary?: string;
  onRedo?: () => void;
  canRedo?: boolean;
  /** 下一条将被重做的命令描述。 */
  redoSummary?: string;
  /**
   * 基准鼠标入口（issue #32 / SH-15）。宿主只在单图 / 前后对照传入：
   * 双图里「当前照片」语义歧义，基准由左右窗格各自的按钮负责。
   */
  isPinnedCurrent?: boolean;
  onTogglePinCurrent?: () => void;
  /**
   * 按住看原片的指针入口（issue #32 / SH-06），与左半区 `V` 共用同一对
   * action。只传 `isHoldOriginal` 不够——鼠标用户没有任何触发路径。
   */
  onHoldOriginalStart?: () => void;
  onHoldOriginalEnd?: () => void;
}

/**
 * 窗口底部状态栏（issue #62）：三个视口共用的**唯一**状态栏。
 *
 * 文档流常驻、36px 一行、零遮挡。信息架构固定为
 * 身份 → 参数 → 评级 → 旗标 → 色标，右侧是计数与全局动作。
 * 窄窗按断点降级：参数（仅单图）`lg`、色名 `xl`、体积/镜头型号/旗标文字 `2xl`、
 * 速查单图 `min-[1800px]`（双图不展开）；撤销/重做单图 `xl`、双图 `2xl`。
 * 不横向滚动。
 *
 * 双图不渲染 EXIF 参数组：每个窗格左上的胶囊已经显示同一串参数，而
 * 1280–1535 的横向预算装不下「两组窗格 + 参数 + 全局动作」。
 */
export const BottomBar: React.FC<BottomBarProps> = ({
  panes = [],
  currentGroup,
  currentIndex,
  totalCount,
  onOpenExternal,
  onOpenMetadataModal,
  onOpenShortcutHelp,
  searchActive = false,
  searchResultCount = 0,
  zoom,
  onUndo,
  canUndo = false,
  undoSummary = '',
  onRedo,
  canRedo = false,
  redoSummary = '',
  isPinnedCurrent = false,
  onTogglePinCurrent,
  onHoldOriginalStart,
  onHoldOriginalEnd,
}) => {
  const humanIndex = totalCount > 0 ? currentIndex + 1 : 0;
  const counterText = searchActive
    ? `宫格筛选 ${searchResultCount}/${totalCount} · 当前 ${humanIndex}/${totalCount}`
    : totalCount > 0
    ? `${currentIndex + 1} / ${totalCount}`
    : '0 / 0';
  const counterLabel = searchActive
    ? `宫格筛选 ${searchResultCount}/${totalCount} 张，当前第 ${humanIndex} 张，共 ${totalCount} 张`
    : `当前第 ${humanIndex} 张，共 ${totalCount} 张`;
  const twoPane = panes.length > 1;
  const overflowMenuId = useId();
  const [isOverflowOpen, setIsOverflowOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ bottom: number; right: number }>({
    bottom: 44,
    right: 12,
  });
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const overflowMenuRef = useRef<HTMLDivElement | null>(null);
  const holdingOriginalFromMenuRef = useRef(false);

  const releaseHoldOriginalFromMenu = useCallback(() => {
    if (!holdingOriginalFromMenuRef.current) return;
    holdingOriginalFromMenuRef.current = false;
    onHoldOriginalEnd?.();
  }, [onHoldOriginalEnd]);

  const closeOverflow = useCallback(
    (restoreFocus: boolean) => {
      releaseHoldOriginalFromMenu();
      setIsOverflowOpen(false);
      if (restoreFocus) {
        overflowTriggerRef.current?.focus();
      }
    },
    [releaseHoldOriginalFromMenu],
  );

  const updatePopoverPosition = useCallback(() => {
    const trigger = overflowTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const bottom = rect.top > 0 ? Math.max(8, window.innerHeight - rect.top + 8) : 44;
    const right = rect.right > 0 ? Math.max(8, window.innerWidth - rect.right) : 12;
    setPopoverPos({ bottom, right });
  }, []);

  const toggleOverflow = useCallback(() => {
    setIsOverflowOpen((prev) => {
      if (prev) {
        releaseHoldOriginalFromMenu();
        return false;
      }
      updatePopoverPosition();
      return true;
    });
  }, [releaseHoldOriginalFromMenu, updatePopoverPosition]);

  useEffect(() => {
    if (!isOverflowOpen) return;
    updatePopoverPosition();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeOverflow(true);
    };

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        overflowMenuRef.current?.contains(target) ||
        overflowTriggerRef.current?.contains(target)
      ) {
        return;
      }
      closeOverflow(true);
    };

    const handleResize = () => {
      updatePopoverPosition();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('mousedown', handleOutsideClick, true);
    document.addEventListener('click', handleOutsideClick, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('mousedown', handleOutsideClick, true);
      document.removeEventListener('click', handleOutsideClick, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [isOverflowOpen, closeOverflow, updatePopoverPosition]);

  useEffect(() => {
    return () => {
      releaseHoldOriginalFromMenu();
    };
  }, [releaseHoldOriginalFromMenu]);

  const hasOverflowPrimarySection = Boolean(
    (currentGroup && onOpenMetadataModal) ||
      onTogglePinCurrent ||
      (onHoldOriginalStart && onHoldOriginalEnd),
  );

  return (
    <footer
      aria-label="状态栏：照片参数与选片动作"
      data-status-bar
      className={STATUS_BAR}
    >
      {/* 左：窗格组（身份 → 参数 → 评级 → 旗标 → 色标） */}
      <div className="flex flex-1 items-center gap-2 min-w-0">
        {panes.length > 0 ? (
          panes.map((pane, index) => (
            <React.Fragment key={pane.slot ?? `pane-${index}`}>
              {index > 0 && <span className={STATUS_DIVIDER} aria-hidden="true" />}
              <StatusPaneView pane={pane} twoPane={twoPane} />
            </React.Fragment>
          ))
        ) : (
          <span className="text-white/50">未加载照片</span>
        )}
      </div>

      {/* 中：快捷键速查。36px 一行装不下参数 + 速查：单图要 1800px 以上才展开，
          双图永远不展开（右侧帮助图标始终可进完整帮助）。 */}
      {!twoPane && (
        <div
          className="hidden min-[1800px]:flex items-center gap-2 text-white/70 select-none shrink-0"
          role="group"
          aria-label="常用快捷键提示"
        >
          {/* issue #51：文案来自 `src/utils/shortcutCatalog.ts`，这里只按 id 取。 */}
          {BAR_SHORTCUT_IDS.map((id) => {
            const item = findShortcut(id);
            if (!item) return null;
            return (
              <React.Fragment key={id}>
                <KeyHint keys={item.keys} label={item.barLabel ?? item.label} tone={item.tone} />
                <Separator />
              </React.Fragment>
            );
          })}
          <button
            onClick={onOpenShortcutHelp}
            className={`${STATUS_BUTTON} px-0.5`}
            title={`查看全部快捷键（${HELP_KEYS}）`}
            aria-label="查看全部快捷键"
          >
            <KeyCap>{HELP_KEYS}</KeyCap>
            <span>全部快捷键</span>
          </button>
        </div>
      )}

      {/* 右：缩放（单图）+ 计数 + 全局动作 */}
      <div className="flex items-center gap-2 select-none shrink-0">
        {zoom && (
          <div className="hidden xl:flex items-center gap-1" role="group" aria-label="缩放控制">
            <button
              type="button"
              onClick={zoom.onZoomOut}
              disabled={zoom.atMin}
              className={STATUS_ICON_BUTTON}
              title="缩小"
              aria-label="缩小"
            >
              <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <span
              className={`${STATUS_VALUE} text-[11px] min-w-[3.25rem] text-center`}
              aria-label={`当前缩放 ${zoom.label}${zoom.atMax ? '，已最大' : zoom.atMin ? '，已最小' : ''}`}
            >
              {zoom.label}
              {zoom.atMax ? '·最大' : zoom.atMin ? '·最小' : ''}
            </span>
            <button
              type="button"
              onClick={zoom.onZoomIn}
              disabled={zoom.atMax}
              className={STATUS_ICON_BUTTON}
              title="放大"
              aria-label="放大"
            >
              <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={zoom.onReset}
              className={STATUS_ICON_BUTTON}
              title={`重置缩放与平移（当前 ${zoom.label}，${ZOOM_1TO1_KEYS}）`}
              aria-label="重置缩放"
              aria-keyshortcuts={ZOOM_1TO1_KEYS}
            >
              <Maximize className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {searchActive && (
          <span
            className="hidden sm:flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/10 text-[10px] text-white/80 shrink-0"
            title="宫格搜索只收窄宫格列表；中心视口与底栏仍按工作集计数"
          >
            <Search className="w-3 h-3" aria-hidden="true" />
            <span>宫格筛选中</span>
          </span>
        )}
        <div
          className="flex items-center gap-1 font-mono text-white/80 tabular-nums shrink-0"
          role="status"
          aria-label={counterLabel}
        >
          <HardDrive className="w-3.5 h-3.5 text-white/50" aria-hidden="true" />
          <span>{counterText}</span>
        </div>

        {currentGroup && onOpenMetadataModal && (
          <button
            onClick={onOpenMetadataModal}
            className={`${STATUS_BUTTON} ${twoPane ? 'hidden 2xl:flex' : 'hidden lg:flex'}`}
            title={`编辑镜头元数据（${LENS_META_KEYS}）`}
            aria-label="编辑镜头元数据"
            aria-keyshortcuts={LENS_META_KEYS}
          >
            <Sliders className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="pb-[1px] hidden 2xl:inline">镜头信息</span>
          </button>
        )}

        {/* issue #32 / SH-15：单图没有「设为基准」按钮时，钉基准只能靠空格。 */}
        {onTogglePinCurrent && (
          <button
            onClick={onTogglePinCurrent}
            className={`${STATUS_BUTTON} ${
              isPinnedCurrent ? 'bg-amber-600/25 text-amber-300' : ''
            } ${twoPane ? 'hidden 2xl:flex' : 'hidden lg:flex'}`}
            title={
              isPinnedCurrent
                ? `取消基准（${BASE_CURRENT_KEYS}）`
                : `将当前照片设为对比基准（${BASE_CURRENT_KEYS}）`
            }
            aria-label={
              isPinnedCurrent ? '取消将当前照片设为对比基准' : '将当前照片设为对比基准'
            }
            aria-pressed={isPinnedCurrent}
            aria-keyshortcuts="Space"
          >
            <Pin className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="pb-[1px] hidden 2xl:inline">
              {isPinnedCurrent ? '基准参考' : '设为基准'}
            </span>
          </button>
        )}

        {/* issue #32 / SH-06：按住看原片的鼠标入口，与 `V` 共用同一对 action。 */}
        {onHoldOriginalStart && onHoldOriginalEnd && (
          <button
            type="button"
            onPointerDown={(event) => {
              // 阻止按下后的文本选择/焦点抢走 pointerup。
              event.preventDefault();
              onHoldOriginalStart();
            }}
            onPointerUp={onHoldOriginalEnd}
            onPointerLeave={onHoldOriginalEnd}
            onPointerCancel={onHoldOriginalEnd}
            className={`${STATUS_BUTTON} ${twoPane ? 'hidden 2xl:flex' : 'hidden lg:flex'}`}
            title={`按住查看原片（${HOLD_ORIGINAL_KEYS}）`}
            aria-label="按住查看原片"
            aria-keyshortcuts="V"
          >
            <Eye className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="pb-[1px] hidden 2xl:inline">看原片</span>
          </button>
        )}

        <button
          onClick={onUndo}
          disabled={!canUndo}
          className={`${STATUS_BUTTON} ${twoPane ? 'hidden 2xl:flex' : 'hidden xl:flex'}`}
          title={canUndo ? `撤销：${undoSummary}（${UNDO_KEYS}）` : '没有可撤销的改动'}
          aria-label={canUndo ? `撤销：${undoSummary}` : '撤销（没有可撤销的改动）'}
          aria-keyshortcuts="Control+Z"
        >
          <Undo2 className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="pb-[1px] shrink-0">撤销</span>
          {/* 禁用原因常驻：禁用按钮不可聚焦，title 拿不到。 */}
          {!canUndo && <span className="pb-[1px] text-white/40">：无</span>}
        </button>

        <button
          onClick={onRedo}
          disabled={!canRedo}
          className={`${STATUS_BUTTON} ${twoPane ? 'hidden 2xl:flex' : 'hidden xl:flex'}`}
          title={canRedo ? `重做：${redoSummary}（${REDO_KEYS}）` : '没有可重做的改动'}
          aria-label={canRedo ? `重做：${redoSummary}` : '重做（没有可重做的改动）'}
          aria-keyshortcuts="Control+Shift+Z"
        >
          <Redo2 className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="pb-[1px] shrink-0">重做</span>
          {!canRedo && <span className="pb-[1px] text-white/40">：无</span>}
        </button>

        {currentGroup && (
          <button
            onClick={onOpenExternal}
            className={STATUS_BUTTON}
            title={`外部打开（${OPEN_EXTERNAL_KEYS}）`}
            aria-label="在修图或外部程序中打开当前照片"
            aria-keyshortcuts={OPEN_EXTERNAL_KEYS}
          >
            <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className={`pb-[1px] ${twoPane ? 'hidden 2xl:inline' : 'hidden lg:inline'}`}>
              外部打开
            </span>
          </button>
        )}

        {/* 窄窗溢出菜单触发器：响应式断点隐藏部分全局控件时，提供两步可达的向上弹出菜单 */}
        <button
          ref={overflowTriggerRef}
          type="button"
          onClick={toggleOverflow}
          className={`${STATUS_BUTTON} ${twoPane ? 'flex 2xl:hidden' : 'flex xl:hidden'} ${
            isOverflowOpen ? 'bg-white/15 text-white border border-amber-500/60' : ''
          }`}
          title="更多操作"
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={isOverflowOpen}
          aria-controls={isOverflowOpen ? overflowMenuId : undefined}
        >
          <MoreHorizontal className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="pb-[1px]">更多</span>
        </button>

        <button
          onClick={onOpenShortcutHelp}
          className={STATUS_ICON_BUTTON}
          title={`查看全部快捷键（${HELP_KEYS}）`}
          aria-label="查看全部快捷键"
          aria-keyshortcuts={HELP_KEYS}
        >
          <Keyboard className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      {isOverflowOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={overflowMenuRef}
            id={overflowMenuId}
            role="menu"
            aria-label="更多操作"
            style={{ bottom: `${popoverPos.bottom}px`, right: `${popoverPos.right}px` }}
            className="fixed z-40 w-60 rounded-md bg-background-toast/95 border border-border-default shadow-2xl py-1 text-[11px] text-white/90 backdrop-blur-md select-none"
          >
            {zoom && (
              <>
                <div
                  className="px-3 py-1.5 flex items-center justify-between gap-2"
                  role="group"
                  aria-label="缩放控制"
                >
                  <span className="flex items-center gap-1.5 text-white/80 min-w-0">
                    <span>缩放</span>
                    <span className={`${STATUS_VALUE} text-[11px]`}>
                      {zoom.label}
                      {zoom.atMax ? '·最大' : zoom.atMin ? '·最小' : ''}
                    </span>
                  </span>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={zoom.onZoomOut}
                      disabled={zoom.atMin}
                      className={STATUS_ICON_BUTTON}
                      title="缩小"
                      aria-label="缩小"
                    >
                      <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={zoom.onZoomIn}
                      disabled={zoom.atMax}
                      className={STATUS_ICON_BUTTON}
                      title="放大"
                      aria-label="放大"
                    >
                      <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={zoom.onReset}
                      className={STATUS_ICON_BUTTON}
                      title={`重置缩放与平移（当前 ${zoom.label}，${ZOOM_1TO1_KEYS}）`}
                      aria-label="重置缩放"
                      aria-keyshortcuts={ZOOM_1TO1_KEYS}
                    >
                      <Maximize className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="my-1 border-t border-border-subtle" role="separator" />
              </>
            )}

            {currentGroup && onOpenMetadataModal && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeOverflow(false);
                  onOpenMetadataModal();
                }}
                className="focus-ring w-full px-3 h-7 flex items-center justify-between gap-2 text-white/90 hover:bg-white/10 transition-colors"
                aria-keyshortcuts={LENS_META_KEYS}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Sliders className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                  <span className="truncate">镜头信息</span>
                </span>
                <span className="font-mono text-[10px] text-white/50 shrink-0">
                  {LENS_META_KEYS}
                </span>
              </button>
            )}

            {onTogglePinCurrent && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={isPinnedCurrent}
                onClick={() => {
                  closeOverflow(false);
                  onTogglePinCurrent();
                }}
                className={`focus-ring w-full px-3 h-7 flex items-center justify-between gap-2 hover:bg-white/10 transition-colors ${
                  isPinnedCurrent ? 'text-amber-300 bg-amber-600/15' : 'text-white/90'
                }`}
                aria-keyshortcuts="Space"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Pin
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isPinnedCurrent ? 'text-amber-300' : 'text-white/60'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="truncate">{isPinnedCurrent ? '基准参考' : '设为基准'}</span>
                </span>
                <span className="font-mono text-[10px] text-white/50 shrink-0">
                  {BASE_CURRENT_KEYS}
                </span>
              </button>
            )}

            {onHoldOriginalStart && onHoldOriginalEnd && (
              <button
                type="button"
                role="menuitem"
                onPointerDown={(event) => {
                  event.preventDefault();
                  holdingOriginalFromMenuRef.current = true;
                  onHoldOriginalStart();
                }}
                onPointerUp={releaseHoldOriginalFromMenu}
                onPointerLeave={releaseHoldOriginalFromMenu}
                onPointerCancel={releaseHoldOriginalFromMenu}
                className="focus-ring w-full px-3 h-7 flex items-center justify-between gap-2 text-white/90 hover:bg-white/10 transition-colors"
                aria-keyshortcuts="V"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Eye className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                  <span className="truncate">看原片</span>
                </span>
                <span className="font-mono text-[10px] text-white/50 shrink-0">
                  {HOLD_ORIGINAL_KEYS}
                </span>
              </button>
            )}

            {hasOverflowPrimarySection && (
              <div className="my-1 border-t border-border-subtle" role="separator" />
            )}

            <button
              type="button"
              role="menuitem"
              disabled={!canUndo}
              onClick={() => {
                closeOverflow(false);
                onUndo?.();
              }}
              className="focus-ring w-full px-3 h-7 flex items-center justify-between gap-2 text-white/90 hover:bg-white/10 disabled:text-white/40 disabled:cursor-not-allowed transition-colors"
              aria-keyshortcuts="Control+Z"
            >
              <span className="flex items-center gap-2 min-w-0">
                <Undo2
                  className={`w-3.5 h-3.5 shrink-0 ${canUndo ? 'text-white/60' : 'text-white/35'}`}
                  aria-hidden="true"
                />
                <span className="truncate">
                  {canUndo ? (undoSummary ? `撤销：${undoSummary}` : '撤销') : '撤销：无'}
                </span>
              </span>
              <span className="font-mono text-[10px] text-white/50 shrink-0">{UNDO_KEYS}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={!canRedo}
              onClick={() => {
                closeOverflow(false);
                onRedo?.();
              }}
              className="focus-ring w-full px-3 h-7 flex items-center justify-between gap-2 text-white/90 hover:bg-white/10 disabled:text-white/40 disabled:cursor-not-allowed transition-colors"
              aria-keyshortcuts="Control+Shift+Z"
            >
              <span className="flex items-center gap-2 min-w-0">
                <Redo2
                  className={`w-3.5 h-3.5 shrink-0 ${canRedo ? 'text-white/60' : 'text-white/35'}`}
                  aria-hidden="true"
                />
                <span className="truncate">
                  {canRedo ? (redoSummary ? `重做：${redoSummary}` : '重做') : '重做：无'}
                </span>
              </span>
              <span className="font-mono text-[10px] text-white/50 shrink-0">{REDO_KEYS}</span>
            </button>

            {currentGroup && (
              <>
                <div className="my-1 border-t border-border-subtle" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeOverflow(false);
                    onOpenExternal();
                  }}
                  className="focus-ring w-full px-3 h-7 flex items-center justify-between gap-2 text-white/90 hover:bg-white/10 transition-colors"
                  aria-keyshortcuts={OPEN_EXTERNAL_KEYS}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <ExternalLink
                      className="w-3.5 h-3.5 text-white/60 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="truncate">外部打开</span>
                  </span>
                  <span className="font-mono text-[10px] text-white/50 shrink-0">
                    {OPEN_EXTERNAL_KEYS}
                  </span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </footer>
  );
};

/* -------------------------------------------------------------------------- */

const STATUS_TEXT: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => <span className={`${STATUS_HINT} ${className ?? ''}`}>{children}</span>;

function statusText(status: PhotoGroupInfo['status']): string {
  // 状态栏是三视口唯一的状态出口，不能把枚举原文（JPG_ONLY）直接摆给用户。
  if (status === 'COMPLETE') return 'JPG + RAW';
  if (status === 'JPG_ONLY') return 'JPG';
  return 'RAW';
}

function formatMb(size: number): string {
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 一个窗格的信息组。
 *
 * 断点策略：参数组仅单图 `lg`（双图不渲染，见下）；体积与镜头型号 `2xl`；
 * 双图状态文字 `xl`；旗标文字 `2xl`，以下只留图标但保留 `aria-label`。
 */
const StatusPaneView: React.FC<{ pane: StatusPane; twoPane: boolean }> = ({ pane, twoPane }) => {
  const { group, tone, slot, onRate, onFlag, onLabel } = pane;
  const paneName = slot ? (slot === 'L' ? '左窗格' : '右窗格') : '当前照片';
  const prefix = slot ? `${paneName}：` : '';
  const hasExif = Boolean(group?.exif);
  const exposure = tone?.exposure ?? 0;

  if (!group) {
    return (
      <div data-status-pane={slot ?? 'single'} className={STATUS_PANE}>
        <span className="text-white/50">未选择</span>
      </div>
    );
  }

  const exif = group.exif;
  // `exif.iso` 是裸数字（scanner 直接 display_value），"ISO" 前缀必须在这里补，
  // 与 ExifCapsule / SplitCompareViewport 的口径一致。
  const exifParts = exif
    ? [
        exif.focalLength,
        exif.aperture,
        exif.shutterSpeed,
        exif.iso ? `ISO${exif.iso}` : null,
      ].filter(Boolean)
    : [];

  return (
    <div
      data-status-pane={slot ?? 'single'}
      className={STATUS_PANE}
      role="group"
      aria-label={slot ? `${paneName} ${group.baseName}` : '当前照片'}
    >
      {/* A. 身份 */}
      <div data-status-group="identity" className={`flex ${STATUS_GROUP_TEXT}`}>
        {slot && (
          <span className="shrink-0 rounded bg-white/10 px-1 py-0.5 text-[10px] font-semibold text-white/80">
            {slot}
          </span>
        )}
        <span className={`${STATUS_VALUE} font-semibold truncate max-w-[6rem] xl:max-w-[9rem]`}>
          {group.baseName}
        </span>
        <STATUS_TEXT className={twoPane ? 'hidden xl:inline' : undefined}>
          {statusText(group.status)}
        </STATUS_TEXT>
        <span className="hidden 2xl:flex items-center gap-1.5 shrink-0">
          {group.raw && <STATUS_TEXT>RAW {formatMb(group.raw.size)}</STATUS_TEXT>}
          {group.jpg && <STATUS_TEXT>JPG {formatMb(group.jpg.size)}</STATUS_TEXT>}
        </span>
      </div>

      {/* B. 拍摄参数
          双图不渲染这一组：每个窗格左上的 EXIF 胶囊已经显示同一串参数，
          状态栏在 1280–1535 要塞下「两组窗格 + 全局动作」根本装不住（实测预算
          见 PR #63）。单图 `lg` 起显示，是天生的主视图参数位。 */}
      {!twoPane && hasExif && (
        <>
          <span className={STATUS_DIVIDER} aria-hidden="true" />
          <div
            data-status-group="params"
            className={`hidden lg:flex ${STATUS_GROUP_TEXT} whitespace-nowrap`}
          >
            <STATUS_TEXT>{exifParts.join(' · ')}</STATUS_TEXT>
            {exif?.lensModel && (
              <span className="hidden 2xl:inline text-white/50 max-w-[11rem] truncate">
                {exif.lensModel}
              </span>
            )}
            {exposure !== 0 && (
              <span className={`${STATUS_VALUE} text-[10px]`}>
                EV {exposure > 0 ? '+' : ''}
                {exposure.toFixed(2)}
              </span>
            )}
          </div>
        </>
      )}

      {/* C. 评级 */}
      <span className={STATUS_DIVIDER} aria-hidden="true" />
      <div data-status-group="rating" className="flex items-center shrink-0" role="group" aria-label={`${prefix}照片星级打分`}>
        {[1, 2, 3, 4, 5].map((star) => {
          const active = star <= group.rating;
          return (
            <button
              key={star}
              type="button"
              onClick={() => onRate(star === group.rating ? 0 : star)}
              className={STATUS_STAR_BUTTON}
              aria-label={`${prefix}评 ${star} 星`}
              aria-pressed={star <= group.rating}
              title={`${star} 星（再点当前星级 = 清零）`}
            >
              <Star
                className={`w-3.5 h-3.5 ${active ? 'fill-amber-400 text-amber-400' : 'text-white/45'}`}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>

      {/* D. 旗标 */}
      <span className={STATUS_DIVIDER} aria-hidden="true" />
      <div data-status-group="flag" className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={() => onFlag(group.flag === 'pick' ? 'none' : 'pick')}
          className={`${STATUS_BUTTON} ${group.flag === 'pick' ? 'bg-emerald-600/25 text-emerald-300' : ''}`}
          title={`${prefix}保留（${PICK_KEYS}）`}
          aria-label={`${prefix}标记保留 (Pick)`}
          aria-pressed={group.flag === 'pick'}
          aria-keyshortcuts={PICK_KEYS}
        >
          <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="pb-[1px] hidden 2xl:inline">保留</span>
        </button>
        <button
          type="button"
          onClick={() => onFlag(group.flag === 'reject' ? 'none' : 'reject')}
          className={`${STATUS_BUTTON} ${group.flag === 'reject' ? 'bg-rose-600/25 text-rose-300' : ''}`}
          title={`${prefix}淘汰（${REJECT_KEYS}）`}
          aria-label={`${prefix}标记淘汰 (Reject)`}
          aria-pressed={group.flag === 'reject'}
          aria-keyshortcuts={REJECT_KEYS}
        >
          <X className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="pb-[1px] hidden 2xl:inline">淘汰</span>
        </button>
      </div>

      {/* E. 色标 */}
      <span className={STATUS_DIVIDER} aria-hidden="true" />
      <div data-status-group="label" className="flex items-center gap-1 shrink-0">
        {onLabel && (
          <LabelDots
            label={group.label}
            onSelect={onLabel}
            scopeName={slot ? `${paneName} ${group.baseName}` : undefined}
          />
        )}
        <span className={`${STATUS_HINT} hidden xl:inline w-6 text-[10px]`}>
          {isColorLabel(group.label) ? LABEL_NAMES[group.label] : '—'}
        </span>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */

const Separator: React.FC = () => (
  <span className="text-white/30" aria-hidden="true">
    |
  </span>
);

const KeyCap: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] font-mono text-white/80">
    {children}
  </span>
);

const KeyHint: React.FC<{
  keys: string;
  label: string;
  tone?: 'emerald' | 'rose';
}> = ({ keys, label, tone }) => (
  <span className="flex items-center gap-1" data-shortcut-keys={keys}>
    <KeyCap>{keys}</KeyCap>
    <span
      className={
        tone === 'emerald'
          ? 'text-emerald-300 font-medium'
          : tone === 'rose'
          ? 'text-rose-300 font-medium'
          : undefined
      }
    >
      {label}
    </span>
  </span>
);
