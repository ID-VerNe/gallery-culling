/**
 * 视口空状态纯 selector（issue #112，源自 AppShell 的 `viewportEmptyState`
 * 内联派生；文案与动作语义不变）。
 *
 * 「未加载照片」与「筛选匹配为空」是两个不同问题，不得共用一条文案。
 */
import type { ViewportEmptyState } from '../components/PreviewViewport';
import type { RecentFolderEntry } from '../types';

export interface SelectViewportEmptyStateInput {
  totalCount: number;
  filteredCount: number;
  onBrowseAuto: () => void;
  onShowAll: () => void;
  recentFolders?: RecentFolderEntry[];
  onSelectRecentFolder?: (entry: RecentFolderEntry) => void;
}

export function selectViewportEmptyState(
  input: SelectViewportEmptyStateInput,
): ViewportEmptyState {
  if (input.totalCount === 0) {
    return {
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
  if (input.filteredCount === 0) {
    return {
      title: '当前筛选下没有照片',
      description:
        '还没有照片匹配这个筛选条件。先给照片打星或标记保留，或者切换到「全部照片」。',
      actionLabel: '显示全部照片',
      onAction: input.onShowAll,
    };
  }
  return {
    title: '未选择照片',
    description: '从右侧宫格列表中选择一张照片。',
  };
}
