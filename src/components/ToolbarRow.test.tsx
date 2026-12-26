/**
 * issue #32 / SH-13：导出键位必须有持久提示。
 *
 * 此前 `Ctrl+E` 只写在帮助弹窗里，工具栏导出按钮的 `title` 是纯文案，
 * 鼠标用户无从得知；`aria-keyshortcuts` 让读屏在聚焦时直接播报。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { ToolbarRow } from './ToolbarRow';

function renderToolbar(overrides: Partial<ComponentProps<typeof ToolbarRow>> = {}) {
  const props: ComponentProps<typeof ToolbarRow> = {
    filterMode: 'all',
    onFilterChange: vi.fn(),
    sortOrder: 'time_filename',
    sortDirection: 'asc',
    onSortChange: vi.fn(),
    onToggleSortDirection: vi.fn(),
    viewMode: 'single',
    onViewModeChange: vi.fn(),
    onOpenExportModal: vi.fn(),
    tonalPanelVisible: false,
    ...overrides,
  };
  return { ...render(<ToolbarRow {...props} />), props };
}

describe('issue #32 / SH-13 —— 导出按钮的键位可达性', () => {
  it('导出按钮同时给出 aria-keyshortcuts 与 title 键位', () => {
    renderToolbar();

    const button = screen.getByRole('button', { name: '批量挑选导出照片' });
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Control+E');
    expect(button.getAttribute('title')).toContain('Ctrl+E');
  });
});

describe('ToolbarRow —— 更多工具溢出菜单', () => {
  it('核心控件常驻顶栏，低频工具默认收敛在「更多工具」内不平铺', () => {
    renderToolbar({
      onToggleTonalAdjuster: vi.fn(),
      onOpenAlbum: vi.fn(),
      albumName: '婚礼精选.album.json',
      albumCount: 42,
      onOpenLuminar: vi.fn(),
      onRefreshXmp: vi.fn(),
      onImportLrcat: vi.fn(),
    });

    expect(screen.getByLabelText('照片筛选过滤')).toBeInTheDocument();
    expect(screen.getByLabelText('照片排序方式')).toBeInTheDocument();
    expect(screen.getByText('选片集 婚礼精选.album.json')).toBeInTheDocument();
    expect(screen.getByText('42 张')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '调色面板' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选片集' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '批量挑选导出照片' })).toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: '更多工具' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // 低频工具未展开时不在顶栏平铺
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Luminar AI 精修' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '从 XMP 重新读取' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '导入 Lightroom 目录' })).not.toBeInTheDocument();
  });

  it('三个低频回调都未提供时不渲染「更多工具」按钮', () => {
    renderToolbar();
    expect(screen.queryByRole('button', { name: '更多工具' })).not.toBeInTheDocument();
  });

  it('点击「更多工具」展开三项入口并显示 XMP 自动同步提示，点击菜单项触发回调并收起', () => {
    const onOpenLuminar = vi.fn();
    const onRefreshXmp = vi.fn();
    const onImportLrcat = vi.fn();
    renderToolbar({ onOpenLuminar, onRefreshXmp, onImportLrcat });

    const trigger = screen.getByRole('button', { name: '更多工具' });

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu', { name: '更多工具' })).toBeInTheDocument();
    expect(screen.getByText('切回窗口时自动同步')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Luminar AI 精修' }));
    expect(onOpenLuminar).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '从 XMP 重新读取' }));
    expect(onRefreshXmp).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '导入 Lightroom 目录' }));
    expect(onImportLrcat).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('按 Escape 关闭菜单并将焦点归还「更多工具」按钮，点击外部也会关闭菜单', () => {
    renderToolbar({
      onOpenLuminar: vi.fn(),
      onRefreshXmp: vi.fn(),
      onImportLrcat: vi.fn(),
    });

    const trigger = screen.getByRole('button', { name: '更多工具' });
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    // 再次打开并点击菜单外部区域
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('支持方向键在菜单项之间循环移动焦点', () => {
    renderToolbar({
      onOpenLuminar: vi.fn(),
      onRefreshXmp: vi.fn(),
      onImportLrcat: vi.fn(),
    });

    const trigger = screen.getByRole('button', { name: '更多工具' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    const menu = screen.getByRole('menu');
    const luminar = screen.getByRole('menuitem', { name: 'Luminar AI 精修' });
    const xmp = screen.getByRole('menuitem', { name: '从 XMP 重新读取' });
    const lrcat = screen.getByRole('menuitem', { name: '导入 Lightroom 目录' });

    expect(document.activeElement).toBe(luminar);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(xmp);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(lrcat);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(luminar);

    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(lrcat);
  });

  it('Luminar AI 或 XMP 刷新运行中时，在触发按钮显示运行指示器并在菜单项显示运行态', () => {
    const { rerender } = render(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
        onOpenLuminar={vi.fn()}
        isLuminarRunning={true}
        onRefreshXmp={vi.fn()}
        isRefreshingXmp={false}
        onImportLrcat={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', { name: '更多工具' });
    expect(trigger).toHaveAttribute('data-running', 'true');
    expect(screen.getByTestId('more-tools-running-indicator')).toBeInTheDocument();

    fireEvent.click(trigger);
    const luminarItem = screen.getByRole('menuitem', { name: 'Luminar AI 精修' });
    expect(luminarItem).toBeDisabled();
    expect(luminarItem).toHaveTextContent('运行中…');
    // 未刷盘时 XMP 入口仍可点击（保留互斥解释 toast 路径）
    expect(screen.getByRole('menuitem', { name: '从 XMP 重新读取' })).toBeEnabled();

    rerender(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
        onOpenLuminar={vi.fn()}
        isLuminarRunning={false}
        onRefreshXmp={vi.fn()}
        isRefreshingXmp={true}
        onImportLrcat={vi.fn()}
      />,
    );

    expect(screen.getByTestId('more-tools-running-indicator')).toBeInTheDocument();
    const xmpItem = screen.getByRole('menuitem', { name: '从 XMP 重新读取' });
    expect(xmpItem).toBeDisabled();
    expect(xmpItem).toHaveTextContent('读取中…');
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
});
