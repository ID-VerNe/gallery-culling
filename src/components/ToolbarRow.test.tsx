/**
 * issue #32 / SH-13：导出键位必须有持久提示。
 *
 * 此前 `Ctrl+E` 只写在帮助弹窗里，工具栏导出按钮的 `title` 是纯文案，
 * 鼠标用户无从得知；`aria-keyshortcuts` 让读屏在聚焦时直接播报。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ToolbarRow } from './ToolbarRow';
import type { SortDirection, SortOrder } from '../types';

function renderToolbar(overrides?: {
  sortOrder?: SortOrder;
  sortDirection?: SortDirection;
  onSortChange?: (val: SortOrder) => void;
  onToggleSortDirection?: () => void;
}) {
  return render(
    <ToolbarRow
      filterMode="all"
      onFilterChange={vi.fn()}
      sortOrder={overrides?.sortOrder ?? 'time_filename'}
      sortDirection={overrides?.sortDirection ?? 'asc'}
      onSortChange={overrides?.onSortChange ?? vi.fn()}
      onToggleSortDirection={overrides?.onToggleSortDirection ?? vi.fn()}
      viewMode="single"
      onViewModeChange={vi.fn()}
      onOpenExportModal={vi.fn()}
      tonalPanelVisible={false}
    />,
  );
}

describe('issue #32 / SH-13 —— 导出按钮的键位可达性', () => {
  it('导出按钮同时给出 aria-keyshortcuts 与 title 键位', () => {
    renderToolbar();

    const button = screen.getByRole('button', { name: '批量挑选导出照片' });
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Control+E');
    expect(button.getAttribute('title')).toContain('Ctrl+E');
  });
});

describe('ToolbarRow —— 排序键与升降序切换按钮', () => {
  it('渲染全部 6 个排序选项并支持切换', () => {
    const onSortChange = vi.fn();
    renderToolbar({ onSortChange });

    const select = screen.getByLabelText('照片排序方式') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      'time_filename',
      'filename',
      'rating',
      'flag',
      'color_label',
      'camera_model',
    ]);
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      '拍摄时间排序',
      '文件名排序',
      '星级最高优先',
      '标记状态',
      '色标',
      '相机型号',
    ]);

    fireEvent.change(select, { target: { value: 'camera_model' } });
    expect(onSortChange).toHaveBeenCalledWith('camera_model');
  });

  it('方向切换按钮具备正确的 aria-label、aria-pressed、title 并响应点击', () => {
    const onToggle = vi.fn();
    const { rerender } = renderToolbar({
      sortDirection: 'asc',
      onToggleSortDirection: onToggle,
    });

    const ascBtn = screen.getByRole('button', { name: '切换排序方向（当前升序）' });
    expect(ascBtn).toHaveAttribute('aria-pressed', 'false');
    expect(ascBtn).toHaveAttribute('title', '当前升序，点击切换降序');

    fireEvent.click(ascBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="rating"
        sortDirection="desc"
        onSortChange={vi.fn()}
        onToggleSortDirection={onToggle}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );

    const descBtn = screen.getByRole('button', { name: '切换排序方向（当前降序）' });
    expect(descBtn).toHaveAttribute('aria-pressed', 'true');
    expect(descBtn).toHaveAttribute('title', '当前降序，点击切换升序');
  });

  it('排序分组容器不设 overflow-hidden，且下拉与方向按钮各自保留外侧圆角', () => {
    renderToolbar();

    const select = screen.getByLabelText('照片排序方式');
    const dirBtn = screen.getByRole('button', { name: '切换排序方向（当前升序）' });
    const wrapper = select.parentElement!;

    expect(wrapper.className).not.toContain('overflow-hidden');
    expect(select.className).toContain('rounded-l-md');
    expect(dirBtn.className).toContain('rounded-r-md');
  });
});

describe('ToolbarRow —— 配对照片 JPG | RAW 图像源切换', () => {
  it('启用状态下点击 RAW / JPG 回调正确并更新 aria-pressed', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        pairSourceMode="jpg"
        onPairSourceModeChange={onChange}
        pairSourceDisabled={false}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );

    const jpgBtn = screen.getByRole('button', { name: '切换图像源为 JPG' });
    const rawBtn = screen.getByRole('button', { name: '切换图像源为 RAW' });
    expect(jpgBtn).toHaveAttribute('aria-pressed', 'true');
    expect(rawBtn).toHaveAttribute('aria-pressed', 'false');
    expect(rawBtn).toHaveAttribute('aria-keyshortcuts', 'Shift+R');

    fireEvent.click(rawBtn);
    expect(onChange).toHaveBeenCalledWith('raw');

    rerender(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        pairSourceMode="raw"
        onPairSourceModeChange={onChange}
        pairSourceDisabled={false}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );

    expect(screen.getByRole('button', { name: '切换图像源为 RAW' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: '切换图像源为 JPG' }));
    expect(onChange).toHaveBeenCalledWith('jpg');
  });

  it('非配对照片或 LUMEN 不可用时禁用切换并显示解释性 title', () => {
    const onChange = vi.fn();
    const reason = 'LUMEN RAW 引擎未启用或不可用，无法切换到 RAW 预览';
    render(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        pairSourceMode="jpg"
        onPairSourceModeChange={onChange}
        pairSourceDisabled={true}
        pairSourceDisabledReason={reason}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );

    const group = screen.getByTestId('pair-source-toggle');
    const jpgBtn = screen.getByRole('button', { name: '切换图像源为 JPG' });
    const rawBtn = screen.getByRole('button', { name: '切换图像源为 RAW' });
    expect(group).toHaveAttribute('title', reason);
    expect(jpgBtn).toBeDisabled();
    expect(rawBtn).toBeDisabled();
    expect(rawBtn).toHaveAttribute('title', reason);

    fireEvent.click(rawBtn);
    expect(onChange).not.toHaveBeenCalled();
  });
});
