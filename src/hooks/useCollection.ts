import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '../components/Toast';
import { countByFilter, matchesFilter } from '../utils/filterMatch';
import { parseQuery } from '../utils/queryMatch';
import {
  countActiveFilters,
  EMPTY_LIBRARY_FILTER,
  evaluateLibraryFilter,
  isLibraryFilterActive,
  type LibraryFilterState,
} from '../utils/libraryFilter';
import type { FilterMode, PhotoGroupInfo } from '../types';

/**
 * 照片集合：扫描结果、筛选、宫格搜索、当前选择、多选。
 *
 * 这里刻意**包含** `selectedIds`（宫格多选）而不把它留给批量操作 hook：
 * 多选本质是「选区」的一部分，切筛选时必须清空（否则批量写盘会作用在
 * 用户看不见的照片上）。让批量 hook 反过来从集合取选区，比让集合反过来
 * 依赖批量更符合数据流向。
 *
 * 坐标系说明：`filteredIndices` 把「可见列表里的位置」映射回
 * `filteredGroups` 的下标，所以选择、计数、导航都指向**稳定的工作集**，
 * 而不是「当前搜索恰好匹配到的东西」。
 */
export function useCollection() {
  const toast = useToast();

  const [groups, setGroups] = useState<PhotoGroupInfo[]>([]);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [compareIndex, setCompareIndex] = useState<number>(1);
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilterState>(EMPTY_LIBRARY_FILTER);
  const [filterBarOpen, setFilterBarOpen] = useState<boolean>(false);

  /**
   * B1：宫格多选集合（受控）。空集 = 沿用单选取值。
   * 有 ≥2 张时按 `1..5 / F / X` 走批量写盘（带确认与进度）。
   */
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Grid search (progressive disclosure; owned here so the TopBar toggle and
  // the grid can share it across the tonal-panel swap).
  const [gridSearchOpen, setGridSearchOpen] = useState(false);
  const [gridSearch, setGridSearch] = useState('');
  const [gridSearchFocusToken, setGridSearchFocusToken] = useState(0);

  // Legacy filterMode working set (defaults to 'all' when using Library Filter Bar).
  const filteredGroups = useMemo(
    () => (filterMode === 'all' ? groups : groups.filter((g) => matchesFilter(g, filterMode))),
    [groups, filterMode],
  );

  // M-14：每档计数（保持向后兼容）。
  const filterCounts = useMemo(() => countByFilter(groups), [groups]);

  /**
   * FR-06：搜索框查询语法（`rating>=3 label:red|yellow date:2024-06 -flag:reject`）。
   */
  const queryParse = useMemo(() => parseQuery(gridSearch), [gridSearch]);

  // 延迟宫格筛选计算，保持输入框字符回显与语法提示同步、不卡顿。
  const deferredGridSearch = useDeferredValue(gridSearch);
  const deferredQueryParse = useMemo(
    () => (deferredGridSearch === gridSearch ? queryParse : parseQuery(deferredGridSearch)),
    [deferredGridSearch, gridSearch, queryParse],
  );

  // 单遍 O(n) 统一求值：视觉筛选（属性胶囊 + 四列级联 EXIF）+ 文本查询在同一次遍历内完成，
  // 同时产出过滤下标、属性计数、四列级联分面计数与缺 EXIF 统计。
  const filterEvaluation = useMemo(
    () => evaluateLibraryFilter(filteredGroups, libraryFilter, deferredQueryParse),
    [filteredGroups, libraryFilter, deferredQueryParse],
  );

  const filteredIndices = filterEvaluation.filteredIndices;
  const visibleGroups = filterEvaluation.visibleGroups;
  const hasVisualFilter = useMemo(() => isLibraryFilterActive(libraryFilter), [libraryFilter]);
  const activeFilterCount = useMemo(
    () =>
      countActiveFilters(libraryFilter, gridSearch) + (filterMode !== 'all' ? 1 : 0),
    [libraryFilter, gridSearch, filterMode],
  );

  const visibleIdSet = useMemo(
    () => new Set(visibleGroups.map((g) => g.id)),
    [visibleGroups],
  );

  /**
   * 仅保留当前可见宫格内的选中项：搜索或筛选收窄后，下游批量动作与计数
   * 在同一渲染帧内即拿不到已隐藏的旧 id，避免误改屏幕外的照片。
   */
  const visibleSelectedIds = useMemo(() => {
    if (selectedIds.size === 0) return selectedIds;
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (visibleIdSet.has(id)) next.add(id);
    }
    return next.size === selectedIds.size ? selectedIds : next;
  }, [selectedIds, visibleIdSet]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleIdSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [visibleIdSet]);

  const selectedVisibleIndex = useMemo(
    () => filteredIndices.indexOf(selectedIndex),
    [filteredIndices, selectedIndex],
  );

  // Keep the selection inside the working set. Switching from "全部照片" at
  // photo 500 to "仅已保留" with 3 matches used to leave selectedIndex at 500
  // and render a misleading "未加载照片" empty state.
  //
  // B4：光按**下标**裁剪会让"当前照片"无声消失（下标的含义在切换前后不同）。
  // 切档时先记下当前照片的 id，切完优先按 id 找回同一张；确实不在结果里时
  // 才退化到下标裁剪，并明确提示。
  const preferredSelectIdRef = useRef<string | null>(null);

  useEffect(() => {
    const max = filteredGroups.length;
    if (max === 0) {
      setSelectedIndex(0);
      setCompareIndex(0);
      preferredSelectIdRef.current = null;
      return;
    }
    const wanted = preferredSelectIdRef.current;
    preferredSelectIdRef.current = null;
    if (wanted) {
      const idx = filteredGroups.findIndex((g) => g.id === wanted);
      if (idx >= 0) {
        setSelectedIndex(idx);
        setCompareIndex((prev) => Math.min(prev, max - 1));
        return;
      }
      // 当前照片不在新筛选结果里 —— 明确告知，而不是静默跳走。
      toast.info('当前照片不在该筛选结果中，已切换到首张匹配。');
    }
    setSelectedIndex((prev) => Math.min(prev, max - 1));
    setCompareIndex((prev) => Math.min(prev, max - 1));
    // 仅在筛选结果集合变化时重算；`filteredGroups` 是 useMemo 派生，引用稳定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredGroups]);

  // Drop a selection that a new search or visual filter no longer contains onto
  // the first visible item, so the counter and the highlight never disagree.
  useEffect(() => {
    if ((deferredGridSearch.trim() || hasVisualFilter) && filteredIndices.length > 0) {
      setSelectedIndex((prev) =>
        filteredIndices.includes(prev) ? prev : filteredIndices[0],
      );
      // N-04: the compare candidate has to be pulled into the visible set too,
      // otherwise the split view keeps rendering a photo the search excluded
      // and stops matching the grid it sits next to.
      setCompareIndex((prev) =>
        filteredIndices.includes(prev) ? prev : filteredIndices[0],
      );
    }
  }, [filteredIndices, deferredGridSearch, hasVisualFilter]);

  const currentGroup =
    visibleGroups.length === 0 ? undefined : filteredGroups[selectedIndex] || undefined;

  /**
   * B4：切筛选档位前记下"当前照片"的 id，切完由 effect 优先按 id 找回同一张。
   * 下标在切换前后含义不同，直接沿用会让当前照片无声消失。
   */
  const handleFilterChange = useCallback(
    (m: FilterMode) => {
      preferredSelectIdRef.current = filteredGroups[selectedIndex]?.id ?? null;
      // 切档后旧的选区多半已不在结果里，清空避免"看不见的选区"被批量写盘。
      setSelectedIds(new Set());
      setFilterMode(m);
    },
    [filteredGroups, selectedIndex],
  );

  /** 更新视觉筛选栏状态（保留当前照片 id 以便恢复选区）。 */
  const handleLibraryFilterChange = useCallback(
    (next: LibraryFilterState | ((prev: LibraryFilterState) => LibraryFilterState)) => {
      preferredSelectIdRef.current = filteredGroups[selectedIndex]?.id ?? null;
      setSelectedIds(new Set());
      setLibraryFilter(next);
    },
    [filteredGroups, selectedIndex],
  );

  /** 一键重置全部筛选（视觉筛选 + 文本查询 + 旧 filterMode），尽量保留当前照片选中。 */
  const resetAllFilters = useCallback(() => {
    preferredSelectIdRef.current = filteredGroups[selectedIndex]?.id ?? null;
    setSelectedIds(new Set());
    setLibraryFilter(EMPTY_LIBRARY_FILTER);
    setFilterMode('all');
    setGridSearch('');
  }, [filteredGroups, selectedIndex]);

  /**
   * 内存重排（切换排序键或升降序）：记下当前选中照片的 id，重排后由
   * `useEffect([filteredGroups])` 按 id 找回同一张，避免按数字下标跳走。
   */
  const reorderGroups = useCallback(
    (updater: (prev: PhotoGroupInfo[]) => PhotoGroupInfo[]) => {
      preferredSelectIdRef.current = filteredGroups[selectedIndex]?.id ?? null;
      setGroups(updater);
    },
    [filteredGroups, selectedIndex],
  );

  // Selection navigation (aware of pinned compare mode)
  //
  // 「有基准且基准在左」的对比模式下，± 作用在**对比候选**上而不是当前照片 ——
  // 用户此时盯着的是右窗格。这三个 handler 因此需要 viewMode/pinnedId/
  // isPinnedOnLeft，故由调用方注入而非在本 hook 内判定。
  const handlePrev = useCallback(
    (isCompareNav: boolean) => {
      if (isCompareNav) {
        setCompareIndex((prev) => (prev > 0 ? prev - 1 : prev));
      } else {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : prev));
      }
    },
    [],
  );

  const handleNext = useCallback(
    (isCompareNav: boolean, total: number) => {
      if (isCompareNav) {
        setCompareIndex((prev) => (prev < total - 1 ? prev + 1 : prev));
      } else {
        setSelectedIndex((prev) => (prev < total - 1 ? prev + 1 : prev));
      }
    },
    [],
  );

  // Select photo from thumbnail list. `visibleIndex` is a position in the
  // currently rendered (searched) list; translate it back to the working set.
  const handleSelectPhoto = useCallback(
    (
      visibleIndex: number,
      opts: { isCompareNav: boolean; hasPinned: boolean; total: number },
    ) => {
      const idx = filteredIndices[visibleIndex] ?? visibleIndex;

      if (opts.isCompareNav) {
        setCompareIndex(idx);
      } else {
        setSelectedIndex(idx);
        if (opts.hasPinned === false) {
          setCompareIndex(Math.min(idx + 1, opts.total - 1));
        }
      }
    },
    [filteredIndices],
  );

  return {
    groups,
    filteredGroups,
    filterCounts,
    filteredIndices,
    visibleGroups,
    selectedVisibleIndex,
    selectedIndex,
    compareIndex,
    currentGroup,
    filterMode,
    libraryFilter,
    filterBarOpen,
    filterEvaluation,
    hasVisualFilter,
    activeFilterCount,
    /** FR-06：查询解析结果，供宫格显示「N 个条件 / 错误提示」。 */
    queryParse,
    selectedIds,
    visibleSelectedIds,
    gridSearch,
    gridSearchOpen,
    gridSearchFocusToken,
    handleFilterChange,
    handleLibraryFilterChange,
    resetAllFilters,
    reorderGroups,
    handlePrev,
    handleNext,
    handleSelectPhoto,
    setGroups,
    setSelectedIndex,
    setCompareIndex,
    setSelectedIds,
    setFilterMode,
    setLibraryFilter,
    setFilterBarOpen,
    setGridSearch,
    setGridSearchOpen,
    setGridSearchFocusToken,
    clearSelection: useCallback(() => setSelectedIds(new Set()), []),
  };
}