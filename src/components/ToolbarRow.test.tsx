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
  filterBarOpen?: boolean;
  onToggleFilterBar?: () => void;
  activeFilterCount?: number;
  onResetFilters?: () => void;
  exifPanelVisible?: boolean;
  exifToggleDisabled?: boolean;
  onToggleExifInspector?: () => void;
  sortOrder?: SortOrder;
  sortDirection?: SortDirection;
  onSortChange?: (val: SortOrder) => void;
  onToggleSortDirection?: () => void;
  albumName?: string | null;
  albumCount?: number;
  onExitAlbum?: () => void;
}) {
  return render(
    <ToolbarRow
      filterBarOpen={overrides?.filterBarOpen ?? false}
      onToggleFilterBar={overrides?.onToggleFilterBar ?? vi.fn()}
      activeFilterCount={overrides?.activeFilterCount ?? 0}
      onResetFilters={overrides?.onResetFilters}
      sortOrder={overrides?.sortOrder ?? 'time_filename'}
      sortDirection={overrides?.sortDirection ?? 'asc'}
      onSortChange={overrides?.onSortChange ?? vi.fn()}
      onToggleSortDirection={overrides?.onToggleSortDirection ?? vi.fn()}
      viewMode="single"
      onViewModeChange={vi.fn()}
      onOpenExportModal={vi.fn()}
      tonalPanelVisible={false}
      onToggleExifInspector={overrides?.onToggleExifInspector}
      exifPanelVisible={overrides?.exifPanelVisible}
      exifToggleDisabled={overrides?.exifToggleDisabled}
      albumName={overrides?.albumName}
      albumCount={overrides?.albumCount}
      onExitAlbum={overrides?.onExitAlbum}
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
      '拍摄时间',
      '文件名',
      '星级',
      '标记状态',
      '色标',
      '相机型号',
    ]);

    fireEvent.change(select, { target: { value: 'camera_model' } });
    expect(onSortChange).toHaveBeenCalledWith('camera_model');
  });

  it('方向切换按钮按排序键展示准确 aria-label、aria-pressed、title 并响应点击', () => {
    const onToggle = vi.fn();
    const { rerender } = renderToolbar({
      sortOrder: 'time_filename',
      sortDirection: 'asc',
      onToggleSortDirection: onToggle,
    });

    const ascBtn = screen.getByRole('button', { name: '切换排序方向（当前：从早到晚）' });
    expect(ascBtn).toHaveAttribute('aria-pressed', 'false');
    expect(ascBtn).toHaveAttribute('title', '当前：从早到晚，点击切换为从晚到早');

    fireEvent.click(ascBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ToolbarRow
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

    const ratingDescBtn = screen.getByRole('button', { name: '切换排序方向（当前：5 到 0 星）' });
    expect(ratingDescBtn).toHaveAttribute('aria-pressed', 'true');
    expect(ratingDescBtn).toHaveAttribute('title', '当前：5 到 0 星，点击切换为0 到 5 星');

    rerender(
      <ToolbarRow
        sortOrder="flag"
        sortDirection="asc"
        onSortChange={vi.fn()}
        onToggleSortDirection={onToggle}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );
    expect(
      screen.getByRole('button', { name: '切换排序方向（当前：保留到淘汰）' }),
    ).toHaveAttribute('title', '当前：保留到淘汰，点击切换为淘汰到保留');

    rerender(
      <ToolbarRow
        sortOrder="color_label"
        sortDirection="desc"
        onSortChange={vi.fn()}
        onToggleSortDirection={onToggle}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );
    expect(
      screen.getByRole('button', { name: '切换排序方向（当前：紫到红）' }),
    ).toHaveAttribute('title', '当前：紫到红，点击切换为红到紫');
  });

  it('排序分组容器不设 overflow-hidden，且下拉与方向按钮各自保留外侧圆角', () => {
    renderToolbar();

    const select = screen.getByLabelText('照片排序方式');
    const dirBtn = screen.getByRole('button', { name: /切换排序方向/ });
    const wrapper = select.parentElement!;

    expect(wrapper.className).not.toContain('overflow-hidden');
    expect(select.className).toContain('rounded-l-md');
    expect(dirBtn.className).toContain('rounded-r-md');
  });
});

describe('ToolbarRow —— 选片集指示与退出按钮', () => {
  it('处于选片集模式且提供 onExitAlbum 时渲染退出按钮并响应点击', () => {
    const onExitAlbum = vi.fn();
    renderToolbar({ albumName: 'pick.galleryalbum', albumCount: 12, onExitAlbum });

    expect(screen.getByText('选片集 pick.galleryalbum')).toBeInTheDocument();
    const exitBtn = screen.getByRole('button', { name: '退出选片集' });
    fireEvent.click(exitBtn);
    expect(onExitAlbum).toHaveBeenCalledTimes(1);
  });
});

describe('ToolbarRow —— 配对照片 JPG | RAW 图像源切换', () => {
  it('启用状态下点击 RAW / JPG 回调正确并更新 aria-pressed', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ToolbarRow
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

describe('ToolbarRow —— 多图筛选 (N) 与峰值对焦 (K) 控件', () => {
  it('渲染第四个视图模式按钮「多图」(N) 并响应切换', () => {
    const onViewModeChange = vi.fn();
    render(
      <ToolbarRow
        filterBarOpen={false}
        onToggleFilterBar={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="survey"
        onViewModeChange={onViewModeChange}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );

    const surveyBtn = screen.getByRole('button', { name: '多图筛选视图 (快捷键 N)' });
    expect(surveyBtn).toHaveAttribute('aria-pressed', 'true');
    expect(surveyBtn).toHaveAttribute('aria-keyshortcuts', 'N');
    expect(surveyBtn).toHaveTextContent('多图');

    fireEvent.click(surveyBtn);
    expect(onViewModeChange).toHaveBeenCalledWith('survey');
  });

  it('峰值对焦切换按钮 (K) 与设置弹层支持切换灵敏度、颜色及 Esc 关闭', () => {
    const onToggle = vi.fn();
    const onSensitivityChange = vi.fn();
    const onColorChange = vi.fn();

    render(
      <ToolbarRow
        filterBarOpen={false}
        onToggleFilterBar={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        focusPeakingEnabled={true}
        focusPeakingSensitivity="medium"
        focusPeakingColor="emerald"
        onToggleFocusPeaking={onToggle}
        onFocusPeakingSensitivityChange={onSensitivityChange}
        onFocusPeakingColorChange={onColorChange}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
      />,
    );

    const toggleBtn = screen.getByRole('button', { name: '峰值对焦' });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(toggleBtn).toHaveAttribute('aria-keyshortcuts', 'K');
    fireEvent.click(toggleBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    const settingsBtn = screen.getByRole('button', { name: '峰值对焦设置' });
    expect(settingsBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(settingsBtn);

    expect(screen.getByTestId('focus-peaking-popover')).toBeInTheDocument();
    expect(settingsBtn).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByRole('button', { name: '高' }));
    expect(onSensitivityChange).toHaveBeenCalledWith('high');

    fireEvent.click(screen.getByRole('button', { name: '洋红' }));
    expect(onColorChange).toHaveBeenCalledWith('magenta');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('focus-peaking-popover')).toBeNull();
  });
});
