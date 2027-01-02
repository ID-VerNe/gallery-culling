import React, { useEffect, useRef, useState } from 'react';
import {
  SlidersHorizontal,
  Download,
  Columns2,
  Maximize2,
  Split,
  Sparkles,
  RefreshCw,
  Library,
  BookMarked,
  Database,
  ArrowUpNarrowWide,
  ArrowDownWideNarrow,
  Trash2,
  X,
  Filter,
  Info,
  RotateCcw,
  LayoutGrid,
  Focus,
  ChevronDown,
} from 'lucide-react';
import type { PairSourceMode, SortDirection, SortOrder, ViewMode } from '../types';
import type { FocusPeakingColor, FocusPeakingSensitivity } from '../utils/imageAnalysis';
import { SORT_ORDER_OPTIONS, sortDirectionLabel } from '../utils/sortPhotoGroups';

interface ViewModeOption {
  mode: ViewMode;
  label: string;
  hint: string;
  icon: React.ReactNode;
}

/** 提到模块顶层：原先在组件体内每次渲染都重建一遍同样的 React 元素数组。 */
const VIEW_MODES: ViewModeOption[] = [
  {
    mode: 'single',
    label: '单图',
    hint: '单图大图检视',
    icon: <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />,
  },
  {
    mode: 'split',
    label: '对比',
    hint: '双图对比 (快捷键 C)',
    icon: <Columns2 className="w-3.5 h-3.5" aria-hidden="true" />,
  },
  {
    mode: 'before_after',
    label: '前后',
    hint: '本张照片前后对照 (快捷键 T)',
    icon: <Split className="w-3.5 h-3.5" aria-hidden="true" />,
  },
  {
    mode: 'survey',
    label: '多图',
    hint: '多图筛选视图 (快捷键 N)',
    icon: <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />,
  },
];

const PEAKING_SENSITIVITY_OPTIONS: readonly { value: FocusPeakingSensitivity; label: string }[] = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
];

const PEAKING_COLOR_OPTIONS: readonly {
  value: FocusPeakingColor;
  label: string;
  dotClass: string;
}[] = [
  { value: 'emerald', label: '翡翠绿', dotClass: 'bg-emerald-400' },
  { value: 'magenta', label: '洋红', dotClass: 'bg-fuchsia-400' },
  { value: 'yellow', label: '明黄', dotClass: 'bg-yellow-400' },
];

/**
 * Row 2 — 看什么 + 对它做什么。
 *
 * 与 `SourceRow` 的边界见该文件的说明：按语义切分，两行不共享局部变量。
 */
export interface ToolbarRowProps {
  /** 顶部 Library Filter Bar 展开态（快捷键 `\`）。 */
  filterBarOpen?: boolean;
  onToggleFilterBar?: () => void;
  /** 当前生效的筛选维度数（属性胶囊 + EXIF 列 + 文本查询）。 */
  activeFilterCount?: number;
  /** 一键重置全部筛选条件。 */
  onResetFilters?: () => void;
  sortOrder: SortOrder;
  sortDirection?: SortDirection;
  onSortChange: (val: SortOrder) => void;
  onToggleSortDirection?: () => void;
  viewMode: ViewMode;
  onViewModeChange: (val: ViewMode) => void;
  /** 是否开启实时峰值对焦叠加层（快捷键 K）。 */
  focusPeakingEnabled?: boolean;
  /** 峰值对焦灵敏度预设（低 / 中 / 高）。 */
  focusPeakingSensitivity?: FocusPeakingSensitivity;
  /** 峰值对焦高亮配色（翡翠绿 / 洋红 / 明黄）。 */
  focusPeakingColor?: FocusPeakingColor;
  onToggleFocusPeaking?: () => void;
  onFocusPeakingSensitivityChange?: (val: FocusPeakingSensitivity) => void;
  onFocusPeakingColorChange?: (val: FocusPeakingColor) => void;
  /** 配对照片（RAW+JPG）的图像源模式（默认 jpg）。 */
  pairSourceMode?: PairSourceMode;
  onPairSourceModeChange?: (mode: PairSourceMode) => void;
  /** 非配对照片（JPG_ONLY / RAW_ONLY）或 LUMEN 不可用时禁用切换。 */
  pairSourceDisabled?: boolean;
  /** 禁用时的解释性 tooltip。 */
  pairSourceDisabledReason?: string;
  onOpenExportModal: () => void;
  onToggleTonalAdjuster?: () => void;
  /**
   * 调色面板的**派生真值**（= 用户意图 && 当前有可调对象）。
   *
   * 此前本行同时接受 `showTonalPanel`（裸意图）与 `tonalPanelVisible`
   * （派生真值），缺省时 `tonalPanelVisible ?? !!showTonalPanel` —— 一条
   * 自承为「向后兼容」的双轨。违反 CLAUDE.md「不保留向后兼容，移除过时路径」。
   * 现只保留派生真值一个来源，双轨已删。
   */
  tonalPanelVisible: boolean;
  /** 当前筛选没有照片：按钮置灰并说明这是 no-op，而不是"按了没反应"。 */
  tonalToggleDisabled?: boolean;
  /** 右侧栏 EXIF 信息检查面板开关（快捷键 Shift+I）。 */
  onToggleExifInspector?: () => void;
  /** EXIF 信息面板的派生真值（用户意图 && 当前有照片）。 */
  exifPanelVisible?: boolean;
  /** 当前无照片时置灰 EXIF 信息按钮。 */
  exifToggleDisabled?: boolean;
  onOpenLuminar?: () => void;
  isLuminarRunning?: boolean;
  /**
   * FR-08 手动入口：从 XMP 重新读取外部改动。
   *
   * 刻意**不**因互斥而置灰：被扫描/导出挡住时点击会当场弹一句原因。disabled
   * 按钮不可聚焦，原因只能画在屏幕上（FR-09 的规矩），而这一行没有位置常驻
   * 一整句「正在扫描照片，暂时不能读取 XMP」。留一个可点的按钮 + 即时解释，
   * 比留一个灰按钮 + 无处安放的原因更诚实。
   */
  onRefreshXmp?: () => void;
  /** 正在读盘：只防重复点击（互斥另有说明）。 */
  isRefreshingXmp?: boolean;
  /**
   * FR-10 选片集入口。点击打开弹窗（存为 / 打开 / 缺失报告都在里面）。
   *
   * 为什么不是两个顶栏按钮：打开结果的缺失清单需要一块能停住的地方，
   * toast 会自己消失；而两个按钮换两次点击却没多一点信息。
   */
  onOpenAlbum?: () => void;
  /**
   * 当前照片列表来自哪个选片集（`null` = 不是从选片集打开的）。
   *
   * 必须常驻显示：选片集是跨目录的，顶栏那两个目录框在选片集视图里
   * **不再描述这批照片**，不标出来用户会以为照片还是那个目录里的。
   */
  albumName?: string | null;
  /** 选片集里实际载入的张数（缺失的没算进来）。 */
  albumCount?: number;
  /** 退出当前选片集视图（返回文件夹视图或空态）。 */
  onExitAlbum?: () => void;
  /**
   * FR-11：打开「导入 Lightroom 目录」弹窗。
   *
   * 与选片集分开一个入口：选片集是「这批照片是哪些」，导入是「把 LR 的判断
   * 搬过来」，两者的目标状态完全不同，合并进一个弹窗会让用户分不清。
   */
  onImportLrcat?: () => void;
  /** 已标记为淘汰（reject）的照片组数；为 0 时禁用「清理废片」按钮。 */
  rejectedCount?: number;
  /** 打开废片回收站清理弹窗。 */
  onOpenTrashModal?: () => void;
}

export const ToolbarRow: React.FC<ToolbarRowProps> = ({
  filterBarOpen = false,
  onToggleFilterBar,
  activeFilterCount = 0,
  onResetFilters,
  sortOrder,
  sortDirection = 'asc',
  onSortChange,
  onToggleSortDirection,
  viewMode,
  onViewModeChange,
  focusPeakingEnabled = false,
  focusPeakingSensitivity = 'medium',
  focusPeakingColor = 'emerald',
  onToggleFocusPeaking,
  onFocusPeakingSensitivityChange,
  onFocusPeakingColorChange,
  pairSourceMode = 'jpg',
  onPairSourceModeChange,
  pairSourceDisabled = false,
  pairSourceDisabledReason,
  onOpenExportModal,
  onToggleTonalAdjuster,
  tonalPanelVisible,
  tonalToggleDisabled,
  onToggleExifInspector,
  exifPanelVisible = false,
  exifToggleDisabled,
  onOpenLuminar,
  isLuminarRunning,
  onRefreshXmp,
  isRefreshingXmp,
  onOpenAlbum,
  albumName,
  albumCount,
  onExitAlbum,
  onImportLrcat,
  rejectedCount = 0,
  onOpenTrashModal,
}) => {
  // M-10：按下态由宿主传入的派生真值决定（用户意图 && 当前有可调对象）。
  const tonalVisible = tonalPanelVisible;
  const tonalDisabled = !!tonalToggleDisabled;
  const exifVisible = !!exifPanelVisible;
  const exifDisabled = !!exifToggleDisabled;
  const hasActiveFilters = activeFilterCount > 0;
  const currentSortDirLabel = sortDirectionLabel(sortOrder, sortDirection);
  const nextSortDirLabel = sortDirectionLabel(
    sortOrder,
    sortDirection === 'asc' ? 'desc' : 'asc',
  );

  const [peakingPopoverOpen, setPeakingPopoverOpen] = useState(false);
  const peakingContainerRef = useRef<HTMLDivElement | null>(null);
  const peakingTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!peakingPopoverOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        peakingContainerRef.current &&
        !peakingContainerRef.current.contains(e.target as Node)
      ) {
        setPeakingPopoverOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPeakingPopoverOpen(false);
        peakingTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [peakingPopoverOpen]);

  return (
    <div className="flex items-center gap-2 flex-wrap min-w-0">
      {/* Library Filter Bar Toggle + One-click Reset (`\`) */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid="filter-bar-toggle"
          onClick={onToggleFilterBar}
          aria-label="切换筛选栏"
          aria-pressed={filterBarOpen}
          aria-expanded={filterBarOpen}
          aria-controls="library-filter-bar"
          aria-keyshortcuts={'\\'}
          title="展开 / 收起图库筛选栏 (快捷键 \)"
          className={`focus-ring flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium whitespace-nowrap active:scale-[0.96] press ${
            filterBarOpen
              ? 'bg-white text-black border-white shadow-sm'
              : hasActiveFilters
                ? 'bg-sky-500/15 border-sky-400/40 text-sky-100 hover:bg-sky-500/25'
                : 'bg-background-base border-border-default text-white/85 hover:text-white hover:bg-white/10'
          }`}
        >
          <Filter className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="pb-[1px]">筛选</span>
          {hasActiveFilters && (
            <span
              data-testid="filter-active-count"
              className={`inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-mono font-semibold ${
                filterBarOpen
                  ? 'bg-black/15 text-black'
                  : 'bg-sky-400/25 text-sky-100'
              }`}
            >
              {activeFilterCount}
            </span>
          )}
        </button>

        {hasActiveFilters && onResetFilters && (
          <button
            type="button"
            data-testid="toolbar-filter-reset"
            onClick={onResetFilters}
            aria-label="重置全部筛选"
            title="一键清空所有筛选条件"
            className="focus-ring flex items-center gap-1 px-2 py-1 rounded-md bg-background-base border border-border-default text-white/75 hover:text-white hover:bg-white/10 text-xs whitespace-nowrap active:scale-[0.96] press"
          >
            <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>重置</span>
          </button>
        )}
      </div>

      {/* Sort */}
      <div className="flex items-center bg-background-base border border-border-default rounded-md text-white/80">
        <select
          value={sortOrder}
          onChange={(e) => onSortChange(e.target.value as SortOrder)}
          aria-label="照片排序方式"
          className="focus-ring rounded-l-md bg-transparent border-none outline-none text-white cursor-pointer text-xs max-w-[8rem] pl-2 pr-1 py-1"
        >
          {SORT_ORDER_OPTIONS.map(({ value, label }) => (
            <option key={value} value={value} className="bg-background-base">
              {label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={onToggleSortDirection}
          className="focus-ring rounded-r-md flex items-center justify-center px-1.5 py-1 border-l border-border-default text-white/80 hover:text-white hover:bg-white/10 active:scale-[0.96] press"
          aria-label={`切换排序方向（当前：${currentSortDirLabel}）`}
          aria-pressed={sortDirection === 'desc'}
          title={`当前：${currentSortDirLabel}，点击切换为${nextSortDirLabel}`}
        >
          {sortDirection === 'asc' ? (
            <ArrowUpNarrowWide className="w-3.5 h-3.5" aria-hidden="true" />
          ) : (
            <ArrowDownWideNarrow className="w-3.5 h-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {/* FR-10：当前列表来自选片集时常驻标出来 —— 它跨目录，上面两个目录框
          已经不能描述这批照片了。不标出来用户会以为照片还是那个目录里的。 */}
      {albumName && (
        <div
          className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-amber-400/10 border border-amber-400/30 text-[11px] text-amber-100 min-w-0"
          title={`当前照片列表来自选片集：${albumName}`}
        >
          <BookMarked className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span className="truncate max-w-[12rem]">选片集 {albumName}</span>
          {typeof albumCount === 'number' && (
            <span className="text-amber-200/70 shrink-0">{albumCount} 张</span>
          )}
          {onExitAlbum && (
            <button
              type="button"
              onClick={onExitAlbum}
              className="focus-ring ml-0.5 p-0.5 rounded text-amber-200/80 hover:text-white hover:bg-amber-400/20 transition-colors shrink-0"
              title="退出选片集，返回文件夹视图"
              aria-label="退出选片集"
            >
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* A3：搜索只作用于宫格，入口唯一收敛到宫格表头（+ `/` 快捷键），
          不再在全局顶栏再放一个同名按钮导致"两处同名、作用域错位"。 */}

      <div className="ml-auto flex items-center gap-2 flex-wrap justify-end">
        {/* View mode segmented control — text labels, not mystery meat */}
        <div
          className="flex items-center bg-background-surface-hover rounded-md p-0.5"
          role="group"
          aria-label="视图检视模式"
        >
          {VIEW_MODES.map((v) => (
            <button
              key={v.mode}
              type="button"
              onClick={() => onViewModeChange(v.mode)}
              className={`focus-ring press tap-target flex items-center gap-1 px-2 py-0.5 rounded text-[11px] whitespace-nowrap ${
                viewMode === v.mode
                  ? 'bg-white text-black font-medium shadow-sm'
                  : 'text-white/60 hover:text-white hover:bg-white/10'
              } active:scale-[0.96]`}
              title={v.hint}
              aria-label={v.hint}
              aria-pressed={viewMode === v.mode}
              aria-keyshortcuts={
                v.mode === 'split'
                  ? 'C'
                  : v.mode === 'before_after'
                    ? 'T'
                    : v.mode === 'survey'
                      ? 'N'
                      : undefined
              }
            >
              {v.icon}
              <span className="pb-[1px]">{v.label}</span>
            </button>
          ))}
        </div>

        {/* Focus Peaking Toggle (K) + Compact Settings Popover */}
        {onToggleFocusPeaking && (
          <div ref={peakingContainerRef} className="relative flex items-center">
            <div className="flex items-center bg-background-surface-hover rounded-md border border-border-default">
              <button
                type="button"
                onClick={onToggleFocusPeaking}
                className={`focus-ring press tap-target flex items-center gap-1.5 px-2.5 py-0.5 rounded-l-md text-[11px] font-medium whitespace-nowrap active:scale-[0.96] ${
                  focusPeakingEnabled
                    ? focusPeakingColor === 'magenta'
                      ? 'bg-fuchsia-500/20 text-fuchsia-200'
                      : focusPeakingColor === 'yellow'
                        ? 'bg-yellow-500/20 text-yellow-200'
                        : 'bg-emerald-500/20 text-emerald-200'
                    : 'text-white/80 hover:text-white hover:bg-white/10'
                }`}
                title="切换实时峰值对焦叠加层 (快捷键 K)"
                aria-label="峰值对焦"
                aria-pressed={focusPeakingEnabled}
                aria-keyshortcuts="K"
              >
                <Focus className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="pb-[1px]">峰值对焦</span>
              </button>
              <button
                ref={peakingTriggerRef}
                type="button"
                onClick={() => setPeakingPopoverOpen((prev) => !prev)}
                className="focus-ring press tap-target flex items-center justify-center px-1.5 py-0.5 rounded-r-md border-l border-border-default text-white/70 hover:text-white hover:bg-white/10 active:scale-[0.96]"
                title="峰值对焦灵敏度与颜色设置"
                aria-label="峰值对焦设置"
                aria-haspopup="true"
                aria-expanded={peakingPopoverOpen}
              >
                <ChevronDown className="w-3 h-3" aria-hidden="true" />
              </button>
            </div>

            {peakingPopoverOpen && (
              <div
                role="region"
                aria-label="峰值对焦设置面板"
                data-testid="focus-peaking-popover"
                className="absolute right-0 top-full mt-1.5 z-50 w-56 rounded-md bg-background-panel border border-border-default shadow-xl p-2.5 flex flex-col gap-2.5 text-xs"
              >
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-white/60 font-medium">灵敏度</span>
                  <div className="grid grid-cols-3 gap-1" role="group" aria-label="峰值对焦灵敏度">
                    {PEAKING_SENSITIVITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => onFocusPeakingSensitivityChange?.(opt.value)}
                        aria-pressed={focusPeakingSensitivity === opt.value}
                        className={`focus-ring press tap-target px-2 py-1 rounded text-[11px] font-medium active:scale-[0.96] ${
                          focusPeakingSensitivity === opt.value
                            ? 'bg-white text-black shadow-sm'
                            : 'bg-background-surface-hover text-white/80 hover:text-white hover:bg-white/10'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-white/60 font-medium">高亮颜色</span>
                  <div className="grid grid-cols-3 gap-1" role="group" aria-label="峰值对焦颜色">
                    {PEAKING_COLOR_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => onFocusPeakingColorChange?.(opt.value)}
                        aria-pressed={focusPeakingColor === opt.value}
                        className={`focus-ring press tap-target flex items-center justify-center gap-1 px-1.5 py-1 rounded text-[11px] font-medium active:scale-[0.96] ${
                          focusPeakingColor === opt.value
                            ? 'bg-white text-black shadow-sm'
                            : 'bg-background-surface-hover text-white/80 hover:text-white hover:bg-white/10'
                        }`}
                      >
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${opt.dotClass}`}
                          aria-hidden="true"
                        />
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Pair source segmented control (JPG | RAW, Shift+R) */}
        {(() => {
          const disabled = pairSourceDisabled || !onPairSourceModeChange;
          const disabledTip =
            pairSourceDisabledReason || '仅 RAW+JPG 配对照片且 LUMEN RAW 可用时可切换图像源';
          return (
            <div
              data-testid="pair-source-toggle"
              className={`flex items-center bg-background-surface-hover rounded-md p-0.5 border border-border-default ${
                disabled ? 'opacity-45' : ''
              }`}
              role="group"
              aria-label="配对照片图像源"
              title={disabled ? disabledTip : '切换配对照片图像源：JPG / RAW (快捷键 Shift+R)'}
            >
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPairSourceModeChange?.('jpg')}
                className={`focus-ring px-2 py-0.5 rounded text-[11px] font-mono whitespace-nowrap transition-colors ${
                  disabled
                    ? 'text-white/50 cursor-not-allowed'
                    : pairSourceMode === 'jpg'
                      ? 'bg-white text-black font-semibold shadow-sm'
                      : 'text-white/60 hover:text-white hover:bg-white/10'
                }`}
                title={disabled ? disabledTip : '使用配对 JPG 预览（默认，快捷键 Shift+R）'}
                aria-label="切换图像源为 JPG"
                aria-pressed={!disabled && pairSourceMode === 'jpg'}
                aria-keyshortcuts="Shift+R"
              >
                JPG
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPairSourceModeChange?.('raw')}
                className={`focus-ring flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-mono whitespace-nowrap transition-colors ${
                  disabled
                    ? 'text-white/50 cursor-not-allowed'
                    : pairSourceMode === 'raw'
                      ? 'bg-amber-500 text-black font-semibold shadow-sm'
                      : 'text-white/60 hover:text-white hover:bg-white/10'
                }`}
                title={disabled ? disabledTip : '使用 LUMEN RAW 真实解码预览（快捷键 Shift+R）'}
                aria-label="切换图像源为 RAW"
                aria-pressed={!disabled && pairSourceMode === 'raw'}
                aria-keyshortcuts="Shift+R"
              >
                <span>RAW</span>
                <span className="text-[9px] opacity-75">Shift+R</span>
              </button>
            </div>
          );
        })()}

        {/* EXIF Inspector Toggle (Shift+I) */}
        {onToggleExifInspector && (
          <button
            type="button"
            data-testid="exif-inspector-toggle"
            onClick={onToggleExifInspector}
            disabled={exifDisabled}
            className={`focus-ring flex items-center gap-1.5 px-3 py-1 rounded-md active:scale-[0.96] press font-medium whitespace-nowrap ${
              exifDisabled
                ? 'bg-background-surface-hover text-white/40 cursor-not-allowed'
                : exifVisible
                  ? 'bg-white text-black shadow-sm'
                  : 'bg-background-surface-hover hover:bg-white/10 text-white'
            }`}
            title={exifDisabled ? '当前筛选没有照片' : 'EXIF 信息面板 (快捷键 Shift+I)'}
            aria-label="EXIF 信息面板"
            aria-pressed={exifVisible}
            aria-expanded={exifVisible}
            aria-controls="exif-inspector-panel"
            aria-keyshortcuts="Shift+I"
          >
            <Info className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="pb-[1px]">信息</span>
          </button>
        )}

        {/* Tonal Adjuster Toggle */}
        {onToggleTonalAdjuster && (
          <button
            onClick={onToggleTonalAdjuster}
            disabled={tonalDisabled}
            className={`focus-ring flex items-center gap-1.5 px-3 py-1 rounded-md active:scale-[0.96] press font-medium whitespace-nowrap ${
              tonalDisabled
                ? 'bg-background-surface-hover text-white/40 cursor-not-allowed'
                : tonalVisible
                  ? 'bg-white text-black shadow-sm'
                  : 'bg-background-surface-hover hover:bg-white/10 text-white'
            }`}
            title={tonalDisabled ? '当前筛选没有照片' : '调色 (快捷键 E)'}
            aria-label="调色面板"
            aria-pressed={tonalVisible}
            aria-expanded={tonalVisible}
            aria-controls="tonal-adjuster-panel"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="pb-[1px]">调色</span>
          </button>
        )}

        {/* Luminar AI Roundtrip */}
        {onOpenLuminar && (
          <button
            onClick={onOpenLuminar}
            disabled={isLuminarRunning}
            className="focus-ring flex items-center gap-1.5 px-3 py-1 bg-background-surface-hover hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-md active:scale-[0.96] press font-medium whitespace-nowrap"
            title="在 Luminar AI 中精修当前照片"
            aria-label="Luminar AI 精修"
          >
            <Sparkles
              className={`w-3.5 h-3.5 ${isLuminarRunning ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span className="pb-[1px]">{isLuminarRunning ? '运行中…' : 'Luminar AI'}</span>
          </button>
        )}

        {/* A6：镜头元数据入口唯一收敛到底栏，撤掉顶栏这处第三入口。 */}

        {/* FR-08：从 XMP 重新读取（切回窗口时会自动读，这里给手动入口） */}
        {onRefreshXmp && (
          <button
            onClick={onRefreshXmp}
            disabled={isRefreshingXmp}
            className="focus-ring flex items-center gap-1.5 px-3 py-1 bg-background-surface-hover hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-md active:scale-[0.96] press font-medium whitespace-nowrap"
            title="从 XMP 重新读取外部改动（切回窗口时会自动读取）"
            aria-label="从 XMP 重新读取"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isRefreshingXmp ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span className="pb-[1px]">{isRefreshingXmp ? '读取中…' : '读 XMP'}</span>
          </button>
        )}

        {/* FR-10：选片集（存为 / 打开 / 缺失报告） */}
        {onOpenAlbum && (
          <button
            onClick={onOpenAlbum}
            className="focus-ring flex items-center gap-1.5 px-3 py-1 bg-background-surface-hover hover:bg-white/10 text-white rounded-md active:scale-[0.96] press font-medium whitespace-nowrap"
            title="选片集：把这批照片存成清单，或打开已有的清单"
            aria-label="选片集"
          >
            <Library className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="pb-[1px]">选片集</span>
          </button>
        )}

        {/* FR-11 导入 Lightroom 目录 */}
        {onImportLrcat && (
          <button
            onClick={onImportLrcat}
            className="focus-ring flex items-center gap-1.5 px-3 py-1 bg-background-surface-hover hover:bg-white/10 text-white rounded-md active:scale-[0.96] press font-medium whitespace-nowrap"
            title="导入 Lightroom 目录（.lrcat）：把 LR 里的评级、旗标、色标对齐到当前文件夹"
            aria-label="导入 Lightroom 目录"
          >
            <Database className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="pb-[1px]">导入 LR</span>
          </button>
        )}

        {/* Trash Rejected Photos */}
        {onOpenTrashModal && (
          <button
            type="button"
            onClick={onOpenTrashModal}
            disabled={rejectedCount <= 0}
            className={`focus-ring flex items-center gap-1.5 px-3 py-1 rounded-md active:scale-[0.96] press font-medium whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
              rejectedCount > 0
                ? 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border border-rose-500/30'
                : 'bg-background-surface-hover text-white/60'
            }`}
            title={
              rejectedCount > 0
                ? `将 ${rejectedCount} 张已淘汰废片移入系统回收站`
                : '当前没有已标记为淘汰的废片'
            }
            aria-label={
              rejectedCount > 0
                ? `清理废片（${rejectedCount} 张）`
                : '清理废片（当前无淘汰照片）'
            }
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="pb-[1px]">清理废片</span>
            {rejectedCount > 0 && (
              <span className="px-1 py-0.25 rounded bg-rose-500/30 text-[10px] tabular-nums text-rose-100">
                {rejectedCount}
              </span>
            )}
          </button>
        )}

        {/* Batch Export */}
        <button
          onClick={onOpenExportModal}
          className="focus-ring flex items-center gap-1.5 px-3 py-1 bg-background-surface-hover hover:bg-white/10 text-white rounded-md active:scale-[0.96] press font-medium whitespace-nowrap"
          title="批量挑选导出（Ctrl+E）"
          aria-label="批量挑选导出照片"
          aria-keyshortcuts="Control+E"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="pb-[1px]">导出</span>
        </button>
      </div>
    </div>
  );
};