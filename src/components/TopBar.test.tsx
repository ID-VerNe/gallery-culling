/**
 * TopBar：目录识别标记 + 顶部筛选栏切换按钮（含激活计数与一键重置）。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TopBar } from './TopBar';

function renderTopBar(options?: {
  filterBarOpen?: boolean;
  onToggleFilterBar?: () => void;
  activeFilterCount?: number;
  onResetFilters?: () => void;
  folderDetection?: import('../types').FolderProbe | null;
}) {
  return render(
    <TopBar
      jpgFolder="D:/shoot/JPG"
      tonalPanelVisible={false}
      rawFolder=""
      onJpgFolderChange={vi.fn()}
      onRawFolderChange={vi.fn()}
      onBrowseJpg={vi.fn()}
      onBrowseRaw={vi.fn()}
      onBrowseAuto={vi.fn()}
      folderDetection={options?.folderDetection}
      onScan={vi.fn()}
      isLoading={false}
      filterBarOpen={options?.filterBarOpen ?? false}
      onToggleFilterBar={options?.onToggleFilterBar ?? vi.fn()}
      activeFilterCount={options?.activeFilterCount ?? 0}
      onResetFilters={options?.onResetFilters}
      sortOrder="time_filename"
      onSortChange={vi.fn()}
      viewMode="single"
      onViewModeChange={vi.fn()}
      onOpenExportModal={vi.fn()}
      onOpenSettingsModal={vi.fn()}
    />,
  );
}

describe('TopBar —— #66 单目录自动识别标记', () => {
  it('混合目录把 JPG / RAW 两侧计数画在顶栏', () => {
    renderTopBar({
      folderDetection: {
        mode: 'mixed',
        jpgCount: 12,
        rawCount: 4,
        subdirCount: 0,
      },
    });

    expect(screen.getByTestId('topbar-folder-detection')).toHaveTextContent(
      '已识别 JPG + RAW 混合 · JPG 12 / RAW 4',
    );
  });

  it('空目录文案说明「路径未改动」而不是假装识别成功', () => {
    renderTopBar({
      folderDetection: {
        mode: 'empty',
        jpgCount: 0,
        rawCount: 0,
        subdirCount: 3,
      },
    });

    expect(screen.getByTestId('topbar-folder-detection')).toHaveTextContent(
      '已识别 所选文件夹为空（路径未改动）',
    );
  });

  it('没有识别结果时不渲染标记（手动填路径不应挂着自动识别的牌子）', () => {
    renderTopBar({ folderDetection: null });
    expect(screen.queryByTestId('topbar-folder-detection')).toBeNull();
  });
});

describe('TopBar —— 筛选栏切换按钮与激活计数', () => {
  it('无激活筛选时不显示计数徽标和重置按钮', () => {
    const onToggle = vi.fn();
    renderTopBar({ filterBarOpen: false, onToggleFilterBar: onToggle, activeFilterCount: 0 });

    const btn = screen.getByRole('button', { name: '切换筛选栏' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(btn).toHaveAttribute('aria-keyshortcuts', '\\');
    expect(screen.queryByTestId('filter-active-count')).toBeNull();
    expect(screen.queryByTestId('toolbar-filter-reset')).toBeNull();

    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('存在激活筛选时显示维度计数徽标与一键重置按钮', () => {
    const onReset = vi.fn();
    renderTopBar({
      filterBarOpen: true,
      activeFilterCount: 3,
      onResetFilters: onReset,
    });

    const toggle = screen.getByRole('button', { name: '切换筛选栏' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('filter-active-count')).toHaveTextContent('3');

    const resetBtn = screen.getByRole('button', { name: '重置全部筛选' });
    fireEvent.click(resetBtn);
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
