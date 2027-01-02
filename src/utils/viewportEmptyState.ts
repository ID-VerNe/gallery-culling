/**
 * 视口空状态纯 selector（issue #112，源自 AppShell 的 `viewportEmptyState`
 * 内联派生；统一驱动单图 / 前后 / 双图对比视口与右侧宫格空态）。
 *
 * 「未加载照片」「筛选为空」「搜索为空」「筛选+搜索叠加为空」「未选择」是五个不同问题，
 * 不得共用误导文案或死胡同按钮。
 */
import type { ViewportEmptyState } from '../components/PreviewViewport';
import type { FilterMode, RecentFolderEntry } from '../types';

export interface SelectViewportEmptyStateInput {
  totalCount: number;
  filteredCount: number;
  visibleCount?: number;
  filterMode?: FilterMode;
  /** 顶部 Library Filter Bar 是否有激活的视觉筛选条件。 */
  hasActiveFilter?: boolean;
  gridSearch?: string;
  onBrowseAuto: () => void;
  onShowAll: () => void;
  onClearSearch?: () => void;
  recentFolders?: RecentFolderEntry[];
  onSelectRecentFolder?: (entry: RecentFolderEntry) => void;
}

export function selectViewportEmptyState(
  input: SelectViewportEmptyStateInput,
): ViewportEmptyState {
  if (input.totalCount === 0) {
    return {
      kind: 'no_folder',
      title: '未加载照片',
      // A5/A7 + #66：默认路径是「选一个文件夹」或直接拖放到窗口，JPG / RAW / 混合都支持；
      // 只有确实想分目录存放时才需要动第二个输入框。
      description:
        '将照片文件夹拖放到窗口任意位置，或选择一个文件夹开始选片（只有 JPG、只有 RAW、或两者混合都支持）。',
      actionLabel: '打开照片文件夹',
      onAction: input.onBrowseAuto,
      dropHint: true,
      recentFolders: (input.recentFolders ?? []).slice(0, 5),
      onSelectRecentFolder: input.onSelectRecentFolder,
    };
  }

  const visibleCount = input.visibleCount ?? input.filteredCount;
  const hasFilter =
    input.hasActiveFilter !== undefined
      ? input.hasActiveFilter
      : input.filterMode !== undefined
        ? input.filterMode !== 'all'
        : input.filteredCount === 0;
  const hasSearch = (input.gridSearch ?? '').trim().length > 0;

  if (visibleCount === 0) {
    if (hasFilter && hasSearch) {
      return {
        kind: 'combined_empty',
        title: '当前筛选与搜索下没有照片',
        description:
          '顶部筛选和宫格搜索条件同时生效且没有匹配的照片。可以清空搜索条件，或重置为「全部照片」。',
        actionLabel: input.onClearSearch ? '清空搜索' : '显示全部照片',
        onAction: input.onClearSearch ?? input.onShowAll,
        secondaryActionLabel: input.onClearSearch ? '重置筛选' : undefined,
        onSecondaryAction: input.onClearSearch ? input.onShowAll : undefined,
      };
    }

    if (hasSearch) {
      return {
        kind: 'search_empty',
        title: '没有匹配的照片',
        description:
          '当前搜索条件没有匹配到照片。请调整查询条件或文件名关键词，或清空搜索。',
        actionLabel: input.onClearSearch ? '清空搜索' : undefined,
        onAction: input.onClearSearch,
      };
    }

    return {
      kind: 'filter_empty',
      title: '当前筛选下没有照片',
      description:
        '还没有照片匹配这个筛选条件。先给照片打星或标记保留，或者切换到「全部照片」。',
      actionLabel: '显示全部照片',
      onAction: input.onShowAll,
    };
  }

  return {
    kind: 'unselected',
    title: '未选择照片',
    description: '从右侧宫格列表中选择一张照片。',
  };
}
