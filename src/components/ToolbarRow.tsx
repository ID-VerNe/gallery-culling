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
  MoreHorizontal,
  ArrowUpNarrowWide,
  ArrowDownWideNarrow,
} from 'lucide-react';
import type { FilterMode, SortDirection, SortOrder, ViewMode } from '../types';
import { FILTER_OPTIONS } from '../utils/filterMatch';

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
];

/**
 * Row 2 — 看什么 + 对它做什么。
 *
 * 与 `SourceRow` 的边界见该文件的说明：按语义切分，两行不共享局部变量。
 */
export interface ToolbarRowProps {
  filterMode: FilterMode;
  onFilterChange: (val: FilterMode) => void;
  /**
   * 各筛选档的计数（M-14）。缺省时**优雅降级**：只显示档位文案，不显示 `(N)`，
   * 既不显示 0 也不崩溃 —— 让本行在宿主尚未接线时也可独立编译/测试。
   */
  filterCounts?: Record<FilterMode, number>;
  sortOrder: SortOrder;
  sortDirection?: SortDirection;
  onSortChange: (val: SortOrder) => void;
  onToggleSortDirection?: () => void;
  viewMode: ViewMode;
  onViewModeChange: (val: ViewMode) => void;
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
  /**
   * FR-11：打开「导入 Lightroom 目录」弹窗。
   *
   * 与选片集分开一个入口：选片集是「这批照片是哪些」，导入是「把 LR 的判断
   * 搬过来」，两者的目标状态完全不同，合并进一个弹窗会让用户分不清。
   */
  onImportLrcat?: () => void;
}

export const ToolbarRow: React.FC<ToolbarRowProps> = ({
  filterMode,
  onFilterChange,
  filterCounts,
  sortOrder,
  sortDirection = 'asc',
  onSortChange,
  onToggleSortDirection,
  viewMode,
  onViewModeChange,
  onOpenExportModal,
  onToggleTonalAdjuster,
  tonalPanelVisible,
  tonalToggleDisabled,
  onOpenLuminar,
  isLuminarRunning,
  onRefreshXmp,
  isRefreshingXmp,
  onOpenAlbum,
  albumName,
  albumCount,
  onImportLrcat,
}) => {
  // M-10：按下态由宿主传入的派生真值决定（用户意图 && 当前有可调对象）。
  const tonalVisible = tonalPanelVisible;
  const tonalDisabled = !!tonalToggleDisabled;

  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapperRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const initialFocusRef = useRef<'first' | 'last'>('first');

  const hasMoreTools = Boolean(onOpenLuminar || onRefreshXmp || onImportLrcat);
  const hasRunningUtility = Boolean(isLuminarRunning || isRefreshingXmp);

  const getEnabledMenuItems = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );

  useEffect(() => {
    if (!menuOpen) return;

    const items = getEnabledMenuItems();
    if (items.length > 0) {
      const target = initialFocusRef.current === 'last' ? items[items.length - 1] : items[0];
      target.focus();
    } else {
      menuRef.current?.focus();
    }

    const handleOutsideMouseDown = (e: MouseEvent) => {
      if (menuWrapperRef.current && !menuWrapperRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };

    const handleDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handleOutsideMouseDown);
    document.addEventListener('keydown', handleDocKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
      document.removeEventListener('keydown', handleDocKeyDown, true);
    };
  }, [menuOpen]);

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      initialFocusRef.current = 'first';
      setMenuOpen(true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      initialFocusRef.current = 'last';
      setMenuOpen(true);
    }
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      setMenuOpen(false);
      return;
    }

    const items = getEnabledMenuItems();
    if (items.length === 0) return;

    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
      items[next].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1;
      items[prev].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    }
  };

  return (
    <div className="flex items-center gap-2 flex-wrap min-w-0">
      {/* Filter */}
      <div className="flex items-center gap-1.5 bg-background-base border border-border-default rounded-md px-2 py-1 text-white/80">
        <SlidersHorizontal className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
        <select
          value={filterMode}
          onChange={(e) => onFilterChange(e.target.value as FilterMode)}
          aria-label="照片筛选过滤"
          title="按保留 / 淘汰 / 星级 / 色标筛选照片"
          className="focus-ring bg-transparent border-none outline-none text-white cursor-pointer text-xs max-w-[12rem]"
        >
          {FILTER_OPTIONS.map(({ mode, label }) => {
            // 计数缺省时不显示 `(N)`（优雅降级）；有计数时即使是 0 也显示，
            // 因为「这一档有 0 张」本身就是用户决策要的信息。
            const count = filterCounts?.[mode];
            return (
              <option key={mode} value={mode} className="bg-background-base">
                {count === undefined ? label : `${label} (${count})`}
              </option>
            );
          })}
        </select>
      </div>

      {/* Sort */}
      <div className="flex items-center bg-background-base border border-border-default rounded-md text-white/80 overflow-hidden">
        <select
          value={sortOrder}
          onChange={(e) => onSortChange(e.target.value as SortOrder)}
          aria-label="照片排序方式"
          className="focus-ring bg-transparent border-none outline-none text-white cursor-pointer text-xs max-w-[8rem] pl-2 pr-1 py-1"
        >
          <option value="time_filename" className="bg-background-base">
            拍摄时间排序
          </option>
          <option value="filename" className="bg-background-base">
            文件名排序
          </option>
          <option value="rating" className="bg-background-base">
            星级最高优先
          </option>
          <option value="flag" className="bg-background-base">
            标记状态
          </option>
          <option value="color_label" className="bg-background-base">
            色标
          </option>
          <option value="camera_model" className="bg-background-base">
            相机型号
          </option>
        </select>
        <button
          type="button"
          onClick={onToggleSortDirection}
          className="focus-ring flex items-center justify-center px-1.5 py-1 border-l border-border-default text-white/80 hover:text-white hover:bg-white/10 active:scale-[0.96] press"
          aria-label={
            sortDirection === 'asc'
              ? '切换排序方向（当前升序）'
              : '切换排序方向（当前降序）'
          }
          aria-pressed={sortDirection === 'desc'}
          title={
            sortDirection === 'asc'
              ? '当前升序，点击切换降序'
              : '当前降序，点击切换升序'
          }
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
              onClick={() => onViewModeChange(v.mode)}
              className={`focus-ring flex items-center gap-1 px-2 py-0.5 rounded text-[11px] whitespace-nowrap ${
                viewMode === v.mode
                  ? 'bg-white text-black font-medium shadow-sm'
                  : 'text-white/60 hover:text-white hover:bg-white/10'
              } active:scale-[0.96] transition-transform`}
              title={v.hint}
              aria-label={v.hint}
              aria-pressed={viewMode === v.mode}
            >
              {v.icon}
              <span className="pb-[1px]">{v.label}</span>
            </button>
          ))}
        </div>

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

        {/* 低频外部工具收敛到「更多工具」溢出菜单：避免顶栏与高频选片动作平铺折行 */}
        {hasMoreTools && (
          <div className="relative" ref={menuWrapperRef}>
            <button
              ref={triggerRef}
              type="button"
              onClick={() => {
                initialFocusRef.current = 'first';
                setMenuOpen((prev) => !prev);
              }}
              onKeyDown={handleTriggerKeyDown}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? 'toolbar-more-tools-menu' : undefined}
              aria-label="更多工具"
              title={hasRunningUtility ? '更多工具（后台任务运行中）' : '更多工具'}
              data-running={hasRunningUtility ? 'true' : undefined}
              className={`focus-ring flex items-center gap-1.5 px-3 py-1 rounded-md active:scale-[0.96] press font-medium whitespace-nowrap ${
                menuOpen
                  ? 'bg-white/15 text-white'
                  : 'bg-background-surface-hover hover:bg-white/10 text-white'
              }`}
            >
              <span className="pb-[1px]">更多工具</span>
              {hasRunningUtility && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0"
                  data-testid="more-tools-running-indicator"
                  aria-hidden="true"
                />
              )}
              <MoreHorizontal className="w-3.5 h-3.5 text-white/70" aria-hidden="true" />
            </button>

            {menuOpen && (
              <div
                id="toolbar-more-tools-menu"
                ref={menuRef}
                role="menu"
                aria-label="更多工具"
                tabIndex={-1}
                onKeyDown={handleMenuKeyDown}
                className="absolute right-0 top-full mt-1.5 w-60 rounded-lg bg-background-toast border border-border-default shadow-[0_12px_32px_rgba(0,0,0,0.65)] py-1.5 z-50 outline-none"
              >
                {/* Luminar AI Roundtrip */}
                {onOpenLuminar && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenLuminar();
                    }}
                    disabled={isLuminarRunning}
                    className="focus-ring w-full px-3 py-2 flex items-center gap-2.5 text-left hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    title="在 Luminar AI 中精修当前照片"
                    aria-label="Luminar AI 精修"
                  >
                    <Sparkles
                      className={`w-4 h-4 shrink-0 ${
                        isLuminarRunning ? 'animate-spin text-amber-300' : 'text-white/60'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-xs font-medium text-white/90">Luminar AI 精修</span>
                    {isLuminarRunning && (
                      <span className="ml-auto text-[11px] text-amber-300 shrink-0">运行中…</span>
                    )}
                  </button>
                )}

                {/* FR-08：从 XMP 重新读取（切回窗口时会自动读，这里给手动入口） */}
                {onRefreshXmp && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onRefreshXmp();
                    }}
                    disabled={isRefreshingXmp}
                    className="focus-ring w-full px-3 py-2 flex items-start gap-2.5 text-left hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    title="从 XMP 重新读取外部改动（切回窗口时会自动读取）"
                    aria-label="从 XMP 重新读取"
                  >
                    <RefreshCw
                      className={`w-4 h-4 shrink-0 mt-0.5 ${
                        isRefreshingXmp ? 'animate-spin text-amber-300' : 'text-white/60'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="flex flex-col min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-white/90 leading-tight">
                          从 XMP 重新读取
                        </span>
                        {isRefreshingXmp && (
                          <span className="ml-auto text-[11px] text-amber-300 shrink-0">
                            读取中…
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] text-white/50 mt-0.5 leading-tight">
                        切回窗口时自动同步
                      </span>
                    </div>
                  </button>
                )}

                {/* FR-11 导入 Lightroom 目录 */}
                {onImportLrcat && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onImportLrcat();
                    }}
                    className="focus-ring w-full px-3 py-2 flex items-center gap-2.5 text-left hover:bg-white/10 transition-colors"
                    title="导入 Lightroom 目录（.lrcat）：把 LR 里的评级、旗标、色标对齐到当前文件夹"
                    aria-label="导入 Lightroom 目录"
                  >
                    <Database className="w-4 h-4 text-white/60 shrink-0" aria-hidden="true" />
                    <span className="text-xs font-medium text-white/90">导入 Lightroom 目录</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};