import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import {
  PhotoGroupInfo,
  ToneAdjustments,
  type ColorLabel,
  type ExternalEditorProfile,
  type ShortcutPreset,
  type ViewMode,
} from '../types';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  HardDrive,
  Keyboard,
  Lock,
  Pin,
  Redo2,
  RotateCcw,
  RotateCw,
  Search,
  Sliders,
  Star,
  Undo2,
  Unlock,
  X,
  ZoomIn,
  ZoomOut,
  Maximize,
} from 'lucide-react';
import {
  getConfiguredExternalEditors,
  getDefaultExternalEditor,
} from '../utils/externalEditors';
// 键位表单一归属（issue #51）：速查行按 id 从目录取，不在此另写一份文案。
import {
  BAR_SHORTCUT_IDS,
  DEFAULT_SHORTCUT_PRESET,
  SHORTCUT_PRESET_LABELS,
  SHORTCUT_PRESET_SHORT_LABELS,
  findShortcut,
  formatShortcutKeys,
} from '../utils/shortcutCatalog';
import { LABEL_NAMES, isColorLabel } from '../utils/labels';
import type { PreviewZoomStore } from '../utils/previewZoomStore';
import { selectStatusZoom } from '../utils/statusViewModel';
import { LabelDots } from './LabelDots';
import { getMenuItems, handleMenuNavigationKey } from '../utils/menuKeyboard';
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
  zoomLocked?: boolean;
  onToggleZoomLock?: () => void;
}

interface BottomBarProps {
  /** 一个或多个窗格；空数组 = 未加载照片。 */
  panes?: StatusPane[];
  currentGroup?: PhotoGroupInfo;
  currentIndex: number;
  totalCount: number;
  onOpenExternal: () => void;
  /** 在指定外部编辑器中打开（底栏拆分按钮下拉菜单）。 */
  onOpenWithEditor?: (editor: ExternalEditorProfile) => void;
  /** 在系统文件管理器中显示当前照片。 */
  onRevealInFileManager?: () => void;
  /** 复制当前或批量选中的文件路径。 */
  onCopyFilePath?: () => void;
  /** 已配置的外部编辑器列表（用于拆分按钮下拉菜单与默认编辑器名称）。 */
  externalEditors?: ExternalEditorProfile[];
  /** 当前宫格多选张数；> 1 时主按钮标注批量张数。 */
  selectedCount?: number;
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
  /** 单图缩放外部订阅 store：仅由 BottomBarZoomControls 叶子订阅，避免缩放牵连 AppShell 重渲染。 */
  zoomStore?: PreviewZoomStore;
  /** 当前视口模式，供 BottomBarZoomControls 经 selectStatusZoom 判断是否展示缩放组。 */
  viewMode?: ViewMode;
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
  /** 当前生效的快捷键方案预设（缺省左手单手方案）。 */
  shortcutPreset?: ShortcutPreset;
  /** 是否开启高光溢出警告叠加层（J 快捷键持久化状态指示，不依赖调色面板打开）。 */
  showHighlightClipping?: boolean;
  /** 是否开启暗部溢出警告叠加层（J 快捷键持久化状态指示，不依赖调色面板打开）。 */
  showShadowClipping?: boolean;
  /** 逆时针旋转 90°（支持单张与多选）。 */
  onRotateCcw?: () => void;
  /** 顺时针旋转 90°（支持单张与多选）。 */
  onRotateCw?: () => void;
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
  onOpenWithEditor,
  onRevealInFileManager,
  onCopyFilePath,
  externalEditors,
  selectedCount = 0,
  onOpenMetadataModal,
  onOpenShortcutHelp,
  searchActive = false,
  searchResultCount = 0,
  zoom,
  zoomStore,
  viewMode,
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
  shortcutPreset = DEFAULT_SHORTCUT_PRESET,
  showHighlightClipping = false,
  showShadowClipping = false,
  onRotateCcw,
  onRotateCw,
}) => {
  const helpKeys = findShortcut('help', shortcutPreset)?.keys ?? 'F1';
  const lensMetaKeys = findShortcut('lens-meta', shortcutPreset)?.keys ?? 'G';
  const holdOriginalTitle =
    shortcutPreset === 'lightroom_classic'
      ? '按住查看原片（也可按住 \\ 或 V）'
      : '按住查看原片（也可按住 V）';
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
  const clippingActive = showHighlightClipping || showShadowClipping;
  const clippingBadgeText =
    showHighlightClipping && showShadowClipping
      ? '溢出'
      : showHighlightClipping
        ? '高光'
        : '暗部';
  const clippingBadgeTitle =
    showHighlightClipping && showShadowClipping
      ? '高光与暗部溢出警告已开启（按 J 切换）'
      : showHighlightClipping
        ? '高光溢出警告已开启（按 J 切换）'
        : '暗部溢出警告已开启（按 J 切换）';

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
          <span
            data-shortcut-preset={shortcutPreset}
            className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] text-white/75 shrink-0"
            title={`当前快捷键方案：${SHORTCUT_PRESET_LABELS[shortcutPreset]}`}
          >
            {SHORTCUT_PRESET_SHORT_LABELS[shortcutPreset]}
          </span>
          <Separator />
          {BAR_SHORTCUT_IDS.map((id) => {
            const item = findShortcut(id, shortcutPreset);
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
            title={`查看全部快捷键（${helpKeys}）`}
            aria-label="查看全部快捷键"
          >
            <KeyCap>{helpKeys}</KeyCap>
            <span>全部快捷键</span>
          </button>
        </div>
      )}

      {/* 右：缩放（单图）+ 溢出状态徽标 + 计数 + 全局动作 */}
      <div className="flex items-center gap-2 select-none shrink-0">
        <BottomBarZoomControls
          zoom={zoom}
          zoomStore={zoomStore}
          viewMode={viewMode}
          currentGroup={currentGroup}
          shortcutPreset={shortcutPreset}
        />

        {clippingActive && (
          <span
            data-testid="bottombar-clipping-badge"
            className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/10 border border-white/15 text-[10px] font-medium text-white/85 shrink-0 whitespace-nowrap"
            title={clippingBadgeTitle}
            aria-label={clippingBadgeTitle}
          >
            {showShadowClipping && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-blue-400 shrink-0"
              />
            )}
            {showHighlightClipping && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0"
              />
            )}
            <span>{clippingBadgeText}</span>
            <span className="font-mono text-[9px] text-white/55">J</span>
          </span>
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

        {currentGroup && (onRotateCcw || onRotateCw) && (
          <div className="flex items-center gap-0.5 shrink-0" role="group" aria-label="旋转照片">
            {onRotateCcw && (
              <button
                type="button"
                onClick={onRotateCcw}
                className={STATUS_ICON_BUTTON}
                title={
                  selectedCount > 1
                    ? `逆时针旋转 90°（当前多选 ${selectedCount} 张，Ctrl/⌘ + [）`
                    : '逆时针旋转 90°（Ctrl/⌘ + [）'
                }
                aria-label={
                  selectedCount > 1
                    ? `逆时针旋转 90°（${selectedCount} 张）`
                    : '逆时针旋转 90°'
                }
                aria-keyshortcuts="Control+BracketLeft"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            {onRotateCw && (
              <button
                type="button"
                onClick={onRotateCw}
                className={STATUS_ICON_BUTTON}
                title={
                  selectedCount > 1
                    ? `顺时针旋转 90°（当前多选 ${selectedCount} 张，Ctrl/⌘ + ]）`
                    : '顺时针旋转 90°（Ctrl/⌘ + ]）'
                }
                aria-label={
                  selectedCount > 1
                    ? `顺时针旋转 90°（${selectedCount} 张）`
                    : '顺时针旋转 90°'
                }
                aria-keyshortcuts="Control+BracketRight"
              >
                <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {currentGroup && onOpenMetadataModal && (
          <button
            onClick={onOpenMetadataModal}
            className={`${STATUS_BUTTON} ${twoPane ? 'hidden 2xl:flex' : 'hidden lg:flex'}`}
            title={`编辑镜头元数据（${lensMetaKeys}）`}
            aria-label="编辑镜头元数据"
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
            title={isPinnedCurrent ? '取消基准（空格）' : '将当前照片设为对比基准（空格）'}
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
            title={holdOriginalTitle}
            aria-label="按住查看原片"
          >
            <Eye className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="pb-[1px] hidden 2xl:inline">看原片</span>
          </button>
        )}

        <button
          onClick={onUndo}
          disabled={!canUndo}
          className={`${STATUS_BUTTON} ${twoPane ? 'hidden 2xl:flex' : 'hidden xl:flex'}`}
          title={canUndo ? `撤销：${undoSummary} (Ctrl+Z)` : '没有可撤销的改动'}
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
          title={canRedo ? `重做：${redoSummary} (Ctrl+Shift+Z)` : '没有可重做的改动'}
          aria-label={canRedo ? `重做：${redoSummary}` : '重做（没有可重做的改动）'}
          aria-keyshortcuts="Control+Shift+Z"
        >
          <Redo2 className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="pb-[1px] shrink-0">重做</span>
          {!canRedo && <span className="pb-[1px] text-white/40">：无</span>}
        </button>

        {currentGroup && (
          <ExternalOpenSplitButton
            twoPane={twoPane}
            selectedCount={selectedCount}
            externalEditors={externalEditors}
            shortcutPreset={shortcutPreset}
            onOpenExternal={onOpenExternal}
            onOpenWithEditor={onOpenWithEditor}
            onRevealInFileManager={onRevealInFileManager}
            onCopyFilePath={onCopyFilePath}
          />
        )}

        <button
          onClick={onOpenShortcutHelp}
          className={STATUS_ICON_BUTTON}
          title={`查看全部快捷键（${helpKeys}）`}
          aria-label="查看全部快捷键"
        >
          <Keyboard className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>
    </footer>
  );
};

/* -------------------------------------------------------------------------- */

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = () => null;

const ExternalOpenSplitButton: React.FC<{
  twoPane: boolean;
  selectedCount: number;
  externalEditors?: ExternalEditorProfile[];
  shortcutPreset: ShortcutPreset;
  onOpenExternal: () => void;
  onOpenWithEditor?: (editor: ExternalEditorProfile) => void;
  onRevealInFileManager?: () => void;
  onCopyFilePath?: () => void;
}> = ({
  twoPane,
  selectedCount,
  externalEditors,
  shortcutPreset,
  onOpenExternal,
  onOpenWithEditor,
  onRevealInFileManager,
  onCopyFilePath,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<'first' | 'last' | null>(null);
  const menuId = useId();
  const configuredEditors = getConfiguredExternalEditors(externalEditors);
  const defaultEditor = getDefaultExternalEditor(externalEditors);
  const openKeys = findShortcut('open-external', shortcutPreset)?.keys ?? 'W';
  const revealKeys = findShortcut('reveal-in-finder', shortcutPreset)?.keys ?? 'Ctrl/⌘ + R';
  const isBatch = selectedCount > 1;
  const primaryTitle = defaultEditor
    ? `在 ${defaultEditor.name} 中打开${isBatch ? `已选 ${selectedCount} 张照片` : '当前照片'}（${openKeys}）`
    : `在外部程序中打开${isBatch ? `已选 ${selectedCount} 张照片` : '当前照片'}（${openKeys}）`;
  const primaryAriaLabel = isBatch
    ? `在修图或外部程序中批量打开已选 ${selectedCount} 张照片`
    : '在修图或外部程序中打开当前照片';

  // Move focus into the first or last enabled menuitem whenever the menu opens.
  useEffect(() => {
    if (!menuOpen) return;
    const items = getMenuItems(menuRef.current);
    if (items.length > 0) {
      const target = pendingFocusRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus({ preventScroll: true });
    }
    pendingFocusRef.current = null;
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuOpen]);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      pendingFocusRef.current = 'first';
      setMenuOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      pendingFocusRef.current = 'last';
      setMenuOpen(true);
    }
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      setMenuOpen(false);
      return;
    }
    handleMenuNavigationKey(event, menuRef.current);
  };

  const activateMenuItem = (
    event: React.MouseEvent<HTMLButtonElement>,
    action: () => void,
  ) => {
    const isKeyboardActivation = event.detail === 0;
    setMenuOpen(false);
    action();
    if (isKeyboardActivation) {
      triggerRef.current?.focus();
    }
  };

  return (
    <div ref={containerRef} className="relative flex items-center shrink-0">
      <div className="flex items-center rounded">
        <button
          type="button"
          onClick={onOpenExternal}
          className={`${STATUS_BUTTON} rounded-r-none`}
          title={primaryTitle}
          aria-label={primaryAriaLabel}
        >
          <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className={`pb-[1px] ${twoPane ? 'hidden 2xl:inline' : 'hidden lg:inline'}`}>
            {isBatch ? `外部打开 (${selectedCount})` : '外部打开'}
          </span>
          {isBatch && (
            <span className={`pb-[1px] font-mono text-[10px] ${twoPane ? '2xl:hidden' : 'lg:hidden'}`}>
              {selectedCount}
            </span>
          )}
        </button>
        <button
          ref={triggerRef}
          type="button"
          onClick={() =>
            setMenuOpen((prev) => {
              if (!prev) pendingFocusRef.current = 'first';
              return !prev;
            })
          }
          onKeyDown={handleTriggerKeyDown}
          className="focus-ring tap-target flex items-center justify-center h-6 px-1 rounded-r text-white/70 hover:text-white hover:bg-white/10 transition-colors border-l border-white/10"
          title="更多外部打开与文件操作"
          aria-label="更多外部打开选项"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuId}
        >
          <ChevronDown className="w-3 h-3 shrink-0" aria-hidden="true" />
        </button>
      </div>

      {menuOpen && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="外部打开与文件定位"
          onKeyDown={handleMenuKeyDown}
          className="absolute bottom-full right-0 mb-1.5 z-50 min-w-[220px] rounded-lg border border-border-default bg-background-panel py-1 shadow-2xl text-xs text-white/90"
        >
          {configuredEditors.length > 0 ? (
            configuredEditors.map((editor) => (
              <button
                key={editor.id}
                type="button"
                role="menuitem"
                onClick={(event) =>
                  activateMenuItem(event, () => {
                    if (onOpenWithEditor) onOpenWithEditor(editor);
                    else onOpenExternal();
                  })
                }
                className="focus-ring-inset w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-white/10 transition-colors"
              >
                <span className="flex items-center gap-2 min-w-0 truncate">
                  <ExternalLink className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                  <span className="truncate">{editor.name}</span>
                  {editor.isDefault && (
                    <span className="px-1 py-0.5 rounded bg-white/10 text-[9px] text-white/70 shrink-0">
                      默认
                    </span>
                  )}
                </span>
                {editor.isDefault && (
                  <span className="font-mono text-[10px] text-white/45 shrink-0">{openKeys}</span>
                )}
              </button>
            ))
          ) : (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => activateMenuItem(event, onOpenExternal)}
              className="focus-ring-inset w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <ExternalLink className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>使用默认程序打开</span>
              </span>
              <span className="font-mono text-[10px] text-white/45 shrink-0">{openKeys}</span>
            </button>
          )}

          {(onRevealInFileManager || onCopyFilePath) && (
            <div role="separator" className="my-1 border-t border-border-subtle" />
          )}

          {onRevealInFileManager && (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => activateMenuItem(event, onRevealInFileManager)}
              className="focus-ring-inset w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <FolderOpen className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>在文件管理器中显示</span>
              </span>
              <span className="font-mono text-[10px] text-white/45 shrink-0">{revealKeys}</span>
            </button>
          )}

          {onCopyFilePath && (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => activateMenuItem(event, onCopyFilePath)}
              className="focus-ring-inset w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Copy className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>{isBatch ? `复制 ${selectedCount} 个文件路径` : '复制文件路径'}</span>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export interface BottomBarZoomControlsProps {
  zoom?: StatusZoom;
  zoomStore?: PreviewZoomStore;
  viewMode?: ViewMode;
  currentGroup?: PhotoGroupInfo;
  shortcutPreset?: ShortcutPreset;
}

export const BottomBarZoomControls: React.FC<BottomBarZoomControlsProps> = ({
  zoom,
  zoomStore,
  viewMode,
  currentGroup,
  shortcutPreset = DEFAULT_SHORTCUT_PRESET,
}) => {
  const previewZoom = useSyncExternalStore(
    zoomStore ? zoomStore.subscribe : NOOP_SUBSCRIBE,
    zoomStore ? zoomStore.getSnapshot : NULL_SNAPSHOT,
    NULL_SNAPSHOT,
  );

  const resolvedZoom =
    zoom ??
    (zoomStore
      ? selectStatusZoom({
          viewMode: viewMode ?? 'single',
          currentGroup,
          previewZoom,
        })
      : undefined);

  if (!resolvedZoom) return null;

  const zoomLockKeys = formatShortcutKeys('zoom-lock', shortcutPreset);
  const zoomLocked = Boolean(resolvedZoom.zoomLocked);

  return (
    <div className="hidden xl:flex items-center gap-1" role="group" aria-label="缩放控制">
      <button
        type="button"
        onClick={resolvedZoom.onZoomOut}
        disabled={resolvedZoom.atMin}
        className={STATUS_ICON_BUTTON}
        aria-label="缩小"
      >
        <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      <span
        className={`${STATUS_VALUE} text-[11px] min-w-[3.25rem] text-center`}
        aria-label={`当前缩放 ${resolvedZoom.label}${resolvedZoom.atMax ? '，已最大' : resolvedZoom.atMin ? '，已最小' : ''}`}
      >
        {resolvedZoom.label}
        {resolvedZoom.atMax ? '·最大' : resolvedZoom.atMin ? '·最小' : ''}
      </span>
      <button
        type="button"
        onClick={resolvedZoom.onZoomIn}
        disabled={resolvedZoom.atMax}
        className={STATUS_ICON_BUTTON}
        aria-label="放大"
      >
        <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={resolvedZoom.onReset}
        className={STATUS_ICON_BUTTON}
        aria-label="重置缩放"
      >
        <Maximize className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      {resolvedZoom.onToggleZoomLock && (
        <button
          type="button"
          onClick={resolvedZoom.onToggleZoomLock}
          className={`focus-ring flex items-center gap-1 h-6 px-1.5 rounded text-[11px] font-medium transition-colors ${
            zoomLocked
              ? 'bg-amber-500 text-black font-semibold'
              : 'text-white/70 hover:text-white hover:bg-white/10'
          }`}
          title={
            zoomLocked
              ? `已锁定缩放：切换照片时保持当前缩放与平移（快捷键 ${zoomLockKeys}）`
              : `锁定缩放：切换照片时保持当前缩放与平移（快捷键 ${zoomLockKeys}）`
          }
          aria-label="锁定缩放"
          aria-pressed={zoomLocked}
        >
          {zoomLocked ? (
            <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
          ) : (
            <Unlock className="w-3 h-3 shrink-0" aria-hidden="true" />
          )}
          <span className="pb-[1px] hidden 2xl:inline whitespace-nowrap">锁定缩放</span>
        </button>
      )}
    </div>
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
        <span
          className={`${STATUS_VALUE} font-semibold shrink-0 truncate max-w-[6rem] xl:max-w-[9rem]`}
          title={
            group.relativeDir
              ? `${group.relativeDir}/${group.baseName}`
              : group.baseName
          }
        >
          {group.baseName}
        </span>
        {group.relativeDir && (
          <span
            data-testid="status-relative-dir"
            className="hidden 2xl:inline-block px-1.5 py-0.5 rounded bg-white/10 border border-border-default font-mono text-[10px] leading-tight text-white/70 truncate max-w-[8rem] shrink-0"
            title={group.relativeDir}
          >
            {group.relativeDir}
          </span>
        )}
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
          aria-label={`${prefix}标记保留 (Pick)`}
          aria-pressed={group.flag === 'pick'}
        >
          <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="pb-[1px] hidden 2xl:inline">保留</span>
        </button>
        <button
          type="button"
          onClick={() => onFlag(group.flag === 'reject' ? 'none' : 'reject')}
          className={`${STATUS_BUTTON} ${group.flag === 'reject' ? 'bg-rose-600/25 text-rose-300' : ''}`}
          aria-label={`${prefix}标记淘汰 (Reject)`}
          aria-pressed={group.flag === 'reject'}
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
