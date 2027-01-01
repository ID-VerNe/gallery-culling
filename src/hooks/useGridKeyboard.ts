import { useCallback, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { PhotoGroupInfo } from '../types';
import { isContextMenuKey } from '../utils/menuKeyboard';

/**
 * 宫格的键盘导航与多选。
 *
 * 三处原实现互相耦合，必须**放在同一个 hook** 里，否则会出现跨 hook 状态同步：
 * - `handleCellClick`（点击/Ctrl/Shift 选区）
 * - `handleListKeyDown`（上下键跨行导航）
 * - `handleSearchKeyDown`（搜索框 Esc）
 * 它们共享 `anchorIndexRef`（Shift 范围选择的起点）与 `activeIds`（当前选区）。
 *
 * 导航语义：上下键按**行**跨（±columns），与视觉行列一致。这是 WAI-ARIA
 * listbox 在焦点内必须提供的标准导航，因此保留（issue #61 也不删）。
 * 左右键不在这里处理：`←`/`→` 的全局绑定已随 issue #61 删除（它们在键盘
 * 右半区），逐张移动统一走全局左手 `A`/`D`。Home/End/PageUp/PageDown 也已
 * 删除——四个键都在右手区且无免费左手键可替代，代价是失去「跳首尾 / 翻三行」，
 * 改用点击或连续 `A`/`D`（见 issue #61 裁决表）。
 */
export function useGridKeyboard(opts: {
  groups: PhotoGroupInfo[];
  columns: number;
  selectedIndex: number;
  onSelect: (index: number) => void;
  onSelectionChange?: (ids: Set<string>) => void;
  /** 是否启用多选（宿主是否传了 onSelectionChange）。 */
  multiSelectEnabled: boolean;
  /** 当前选区 id 集合。 */
  selectedIds: ReadonlySet<string>;
  onSearchQueryChange?: (q: string) => void;
  onSearchOpenChange?: (open: boolean) => void;
  /** 键盘触发上下文菜单（Shift+F10 / ContextMenu），传入当前焦点索引。 */
  onContextMenuRequest?: (index: number) => void;
}) {
  const {
    groups,
    columns,
    selectedIndex,
    onSelect,
    onSelectionChange,
    multiSelectEnabled,
    selectedIds,
    onSearchQueryChange,
    onSearchOpenChange,
    onContextMenuRequest,
  } = opts;

  /** Shift 范围选择的锚点。ref 而非 state：点击链路不需要重渲染。 */
  const anchorIndexRef = useRef(-1);

  /**
   * 独立的键盘焦点游标：单选导航/普通点击时跟随 `selectedIndex`，
   * 在 `Ctrl/Cmd+方向键` 非连续浏览或 `空格` 切换选中时与 `selectedIndex` 解耦。
   */
  const [focusedIndexState, setFocusedIndexState] = useState(selectedIndex);
  const [focusDecoupled, setFocusDecoupled] = useState(false);
  const [prevSelectedIndex, setPrevSelectedIndex] = useState(selectedIndex);
  if (prevSelectedIndex !== selectedIndex) {
    setPrevSelectedIndex(selectedIndex);
    setFocusedIndexState(selectedIndex);
    setFocusDecoupled(false);
  }

  const focusedIndex =
    groups.length === 0
      ? -1
      : Math.max(0, Math.min(focusedIndexState < 0 ? selectedIndex : focusedIndexState, groups.length - 1));

  const validIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);

  const activeIds = useMemo(() => {
    if (!multiSelectEnabled || selectedIds.size === 0 || validIds.size === 0) {
      return new Set<string>();
    }
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (validIds.has(id)) next.add(id);
    }
    return next;
  }, [multiSelectEnabled, selectedIds, validIds]);

  const handleSearchKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onSearchQueryChange?.('');
        onSearchOpenChange?.(false);
      }
    },
    [onSearchQueryChange, onSearchOpenChange],
  );

  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const activeIdsRef = useRef(activeIds);
  activeIdsRef.current = activeIds;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  /**
   * B1：多选点击模型（仅当宿主启用多选时）。
   * - 普通点击：单选，并把"当前照片"移过去（中心视口跟随）。
   * - Ctrl/Cmd 点击：切换该格，不移动当前照片（便于原地组选区）。
   * - Shift 点击：从锚点做范围选择。
   */
  const handleCellClick = useCallback(
    (e: React.MouseEvent, index: number) => {
      const handleSelectionChange = onSelectionChangeRef.current;
      if (!multiSelectEnabled || !handleSelectionChange) {
        onSelectRef.current(index);
        return;
      }
      const currentGroups = groupsRef.current;
      const clicked = currentGroups[index];
      if (!clicked) return;

      if (e.shiftKey && anchorIndexRef.current >= 0) {
        const a = Math.min(anchorIndexRef.current, index);
        const b = Math.max(anchorIndexRef.current, index);
        const next = new Set<string>();
        for (let i = a; i <= b; i++) next.add(currentGroups[i].id);
        setFocusedIndexState(index);
        setFocusDecoupled(false);
        handleSelectionChange(next);
        onSelectRef.current(index);
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        const next = new Set(activeIdsRef.current);
        if (next.has(clicked.id)) next.delete(clicked.id);
        else next.add(clicked.id);
        if (next.size === 0) next.add(clicked.id);
        anchorIndexRef.current = index;
        setFocusedIndexState(index);
        setFocusDecoupled(true);
        handleSelectionChange(next);
        return;
      }

      anchorIndexRef.current = index;
      setFocusedIndexState(index);
      setFocusDecoupled(false);
      handleSelectionChange(new Set([clicked.id]));
      onSelectRef.current(index);
    },
    [multiSelectEnabled],
  );

  const handleListKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      if (groups.length === 0) return;

      if (isContextMenuKey(e) && onContextMenuRequest) {
        e.preventDefault();
        e.stopPropagation();
        const targetIndex = focusedIndex >= 0 ? focusedIndex : Math.max(0, selectedIndex);
        onContextMenuRequest(targetIndex);
        return;
      }

      // B1：Ctrl/Cmd+A 全选（仅多选启用时）。
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === 'a' || e.key === 'A') &&
        onSelectionChange
      ) {
        e.preventDefault();
        // 全选后把锚点落到当前照片：下一次 Shift 扩展从当前照片起算，
        // 不会从早前的点击锚点跨过整屏拉出一段意料之外的范围。
        anchorIndexRef.current = selectedIndex >= 0 ? selectedIndex : 0;
        onSelectionChange(new Set(groups.map((g) => g.id)));
        return;
      }

      const last = groups.length - 1;

      // 非连续多选焦点移动：Ctrl/Cmd + ↑/↓/←/→ 仅移动焦点游标，不清空或改动当前选区。
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && multiSelectEnabled) {
        let step = 0;
        if (e.key === 'ArrowDown') step = columns;
        else if (e.key === 'ArrowUp') step = -columns;
        else if (e.key === 'ArrowRight') step = 1;
        else if (e.key === 'ArrowLeft') step = -1;

        if (step !== 0) {
          e.preventDefault();
          e.stopPropagation();
          const base = Math.max(0, Math.min(focusedIndex >= 0 ? focusedIndex : selectedIndex, last));
          const target = Math.max(0, Math.min(base + step, last));
          setFocusedIndexState(target);
          setFocusDecoupled(true);
          return;
        }
      }

      // 宫格内空格：切换当前焦点格的选中态（至少保留 1 项，与 Ctrl/Cmd+Click 一致）。
      if (
        e.key === ' ' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        multiSelectEnabled &&
        onSelectionChange
      ) {
        e.preventDefault();
        e.stopPropagation();
        const target = Math.max(0, Math.min(focusedIndex >= 0 ? focusedIndex : selectedIndex, last));
        const targetGroup = groups[target];
        if (!targetGroup) return;
        const next = new Set(activeIds);
        if (next.size === 0 && selectedIndex >= 0 && groups[selectedIndex]) {
          next.add(groups[selectedIndex].id);
        }
        if (next.has(targetGroup.id)) next.delete(targetGroup.id);
        else next.add(targetGroup.id);
        if (next.size === 0) next.add(targetGroup.id);
        anchorIndexRef.current = target;
        setFocusedIndexState(target);
        setFocusDecoupled(true);
        onSelectionChange(next);
        return;
      }

      // issue #79：一只手也能连选。
      //
      // - `Shift + ↑/↓`：按行扩展（±columns），与视觉行列一致；
      // - `Shift + A/D` 与 `Shift + ←/→`：逐张扩展，补齐左手与方向键路径。
      //
      // 两者都从 `anchorIndexRef` 起算，并**整段替换**选区 —— 与既有的
      // `Shift + 点击`（handleCellClick）保持同一套语义，不另造选区模型。
      // 必须 `stopPropagation`：`A/D` 与 Lightroom 方案下的 `←/→` 同时绑着全局上一张/下一张，
      // 宫格内按下 `Shift+A/D/←/→` 时不能被全局 handler 再走一遍导航。
      //
      // 无 Shift 的 `↑/↓` 不走这里，仍是下面的单张 roving —— listbox 的
      // WAI-ARIA 契约不因连选而改变。
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && onSelectionChange) {
        let step = 0;
        if (e.key === 'ArrowDown') step = columns;
        else if (e.key === 'ArrowUp') step = -columns;
        else if (e.key === 'd' || e.key === 'D' || e.key === 'ArrowRight') step = 1;
        else if (e.key === 'a' || e.key === 'A' || e.key === 'ArrowLeft') step = -1;

        if (step !== 0) {
          e.preventDefault();
          e.stopPropagation();
          const base = Math.max(0, Math.min(selectedIndex, last));
          const target = Math.max(0, Math.min(base + step, last));
          // 锚点可能因筛选收窄而越界：钳到当前集合内，避免读到 undefined。
          const anchor =
            anchorIndexRef.current >= 0
              ? Math.min(anchorIndexRef.current, last)
              : base;
          const a = Math.min(anchor, target);
          const b = Math.max(anchor, target);
          const next = new Set<string>();
          for (let i = a; i <= b; i++) next.add(groups[i].id);
          setFocusedIndexState(target);
          setFocusDecoupled(false);
          onSelectionChange(next);
          onSelect(target);
          return;
        }
      }

      const currentIndex = focusedIndex >= 0 ? focusedIndex : selectedIndex;
      let next = currentIndex;

      switch (e.key) {
        // B3：宫格是"按行"排列的，上下键应跨行（±columns），与视觉行列一致。
        // issue #61：左右键与 Home/End/PageUp/PageDown 已删除（右手区）。
        case 'ArrowDown':
          next = Math.min(currentIndex + columns, last);
          break;
        case 'ArrowUp':
          next = Math.max(currentIndex - columns, 0);
          break;
        default:
          return;
      }

      e.preventDefault();
      // 键盘移动把选区收拢为单张（roving），保持"当前照片"与高亮一致。
      anchorIndexRef.current = next;
      setFocusedIndexState(next);
      setFocusDecoupled(false);
      onSelectionChange?.(new Set([groups[next].id]));
      onSelect(next);
    },
    [groups, columns, selectedIndex, focusedIndex, activeIds, multiSelectEnabled, onSelect, onSelectionChange, onContextMenuRequest],
  );

  /** 当前高亮的格子；`selectedIndex` 越界时为 undefined。 */
  const activeGroup =
    selectedIndex >= 0 && selectedIndex < groups.length ? groups[selectedIndex] : undefined;

  /** 当前键盘焦点所在的格子；`focusedIndex` 越界时为 undefined。 */
  const focusedGroup =
    focusedIndex >= 0 && focusedIndex < groups.length ? groups[focusedIndex] : undefined;

  return {
    anchorIndexRef,
    activeIds,
    activeGroup,
    focusedIndex,
    focusedGroup,
    focusDecoupled,
    handleCellClick,
    handleListKeyDown,
    handleSearchKeyDown,
  };
}