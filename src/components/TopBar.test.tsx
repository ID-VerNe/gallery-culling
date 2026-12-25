/**
 * 顶部筛选下拉的「每档数量」（M-14）。
 *
 * 两条契约：传了 `filterCounts` 时计数必须挂在对应档位上；**没传时优雅降级**
 * （只显示文案、不显示 `(0)`、不崩溃）—— 这让 TopBar 能在宿主尚未接线时
 * 独立编译与测试。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TopBar } from './TopBar';
import { countByFilter } from '../utils/filterMatch';
import { makeGroup } from '../test/factories';
import type { FilterMode } from '../types';

const GROUPS = [
  makeGroup('a', { rating: 3, flag: 'pick', jpg: undefined }),
  makeGroup('b', { flag: 'reject', jpg: undefined }),
  makeGroup('c', { jpg: undefined }),
  makeGroup('d', { rating: 5, jpg: undefined }),
];

function renderTopBar(
  filterCounts?: Record<FilterMode, number>,
  folderDetection?: import('../types').FolderProbe | null,
) {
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
      folderDetection={folderDetection}
      onScan={vi.fn()}
      isLoading={false}
      filterMode="all"
      onFilterChange={vi.fn()}
      filterCounts={filterCounts}
      sortOrder="time_filename"
      onSortChange={vi.fn()}
      viewMode="single"
      onViewModeChange={vi.fn()}
      onOpenExportModal={vi.fn()}
      onOpenSettingsModal={vi.fn()}
    />,
  );
}

const filterOptionTexts = () => {
  const select = screen.getByLabelText('照片筛选过滤') as HTMLSelectElement;
  return Array.from(select.options).map((o) => o.textContent ?? '');
};

describe('TopBar —— #66 单目录自动识别标记', () => {
  it('混合目录把 JPG / RAW 两侧计数画在顶栏', () => {
    renderTopBar(undefined, {
      mode: 'mixed',
      jpgCount: 12,
      rawCount: 4,
      subdirCount: 0,
    });

    expect(screen.getByTestId('topbar-folder-detection')).toHaveTextContent(
      '已识别 JPG + RAW 混合 · JPG 12 / RAW 4',
    );
  });

  it('空目录文案说明「路径未改动」而不是假装识别成功', () => {
    renderTopBar(undefined, {
      mode: 'empty',
      jpgCount: 0,
      rawCount: 0,
      subdirCount: 3,
    });

    expect(screen.getByTestId('topbar-folder-detection')).toHaveTextContent(
      '已识别 所选文件夹为空（路径未改动）',
    );
  });

  it('没有识别结果时不渲染标记（手动填路径不应挂着自动识别的牌子）', () => {
    renderTopBar(undefined, null);
    expect(screen.queryByTestId('topbar-folder-detection')).toBeNull();
  });
});

describe('TopBar —— 筛选每档数量', () => {
  it('传入 filterCounts 时每档都带 (N)，且与 countByFilter 一致', () => {
    renderTopBar(countByFilter(GROUPS));

    const texts = filterOptionTexts();
    expect(texts).toContain('全部照片 (4)');
    expect(texts).toContain('仅已保留 (Pick) (1)');
    expect(texts).toContain('已淘汰 (Reject) (1)');
    expect(texts).toContain('未标记 (1)');
    expect(texts).toContain('★3 星以上 (2)');
    expect(texts).toContain('★5 星精选 (1)');
  });

  it('计数为 0 也如实显示（空档提示用户别白跑一趟）', () => {
    // 没有任何「未标记」照片
    const groups = GROUPS.filter((g) => !(g.flag === 'none' && g.rating === 0));
    renderTopBar(countByFilter(groups));
    expect(filterOptionTexts()).toContain('未标记 (0)');
  });

  it('未传 filterCounts 时优雅降级：只显示档位文案，无 (N)', () => {
    renderTopBar(undefined);
    const texts = filterOptionTexts();
    expect(texts).toContain('全部照片');
    expect(texts).toContain('★5 星精选');
    // 关键：不能出现 `(0)` 这种「假信息」占位
    expect(texts.some((t) => /\(\d+\)/.test(t))).toBe(false);
  });

  it('筛选下拉始终可访问（有可读的 aria-label）', () => {
    renderTopBar(undefined);
    expect(screen.getByLabelText('照片筛选过滤')).toBeInTheDocument();
  });
});

describe('TopBar —— 可折叠目录药丸与锚定弹层', () => {
  it('默认态只展示紧凑目录药丸，不常驻渲染原始路径输入框', () => {
    renderTopBar(undefined, {
      mode: 'mixed',
      jpgCount: 128,
      rawCount: 128,
      subdirCount: 0,
    });

    const pill = screen.getByTestId('topbar-source-pill');
    expect(pill).toHaveAttribute('aria-expanded', 'false');
    expect(pill).toHaveTextContent('JPG');
    expect(screen.queryByTestId('topbar-source-popover')).toBeNull();
    expect(document.getElementById('topbar-jpg-input')).toBeNull();
    expect(document.getElementById('topbar-raw-input')).toBeNull();
  });

  it('点击目录药丸展开弹层，包含 JPG/RAW 输入框、手动浏览按钮与重新扫描按钮', () => {
    const onJpgFolderChange = vi.fn();
    const onRawFolderChange = vi.fn();
    const onBrowseJpg = vi.fn();
    const onBrowseRaw = vi.fn();
    const onScan = vi.fn();

    render(
      <TopBar
        jpgFolder="/Photos/2026-05-Kyoto"
        rawFolder="/Photos/2026-05-Kyoto"
        tonalPanelVisible={false}
        onJpgFolderChange={onJpgFolderChange}
        onRawFolderChange={onRawFolderChange}
        onBrowseJpg={onBrowseJpg}
        onBrowseRaw={onBrowseRaw}
        onBrowseAuto={vi.fn()}
        folderDetection={{ mode: 'mixed', jpgCount: 128, rawCount: 128, subdirCount: 0 }}
        onScan={onScan}
        isLoading={false}
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        onOpenSettingsModal={vi.fn()}
      />,
    );

    const pill = screen.getByTestId('topbar-source-pill');
    fireEvent.click(pill);

    expect(pill).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('topbar-source-popover')).toBeInTheDocument();

    const jpgInput = document.getElementById('topbar-jpg-input') as HTMLInputElement;
    const rawInput = document.getElementById('topbar-raw-input') as HTMLInputElement;
    expect(jpgInput).toBeInTheDocument();
    expect(rawInput).toBeInTheDocument();
    expect(jpgInput.value).toBe('/Photos/2026-05-Kyoto');

    fireEvent.change(jpgInput, { target: { value: '/Photos/custom-jpg' } });
    expect(onJpgFolderChange).toHaveBeenCalledWith('/Photos/custom-jpg');

    fireEvent.change(rawInput, { target: { value: '/Photos/custom-raw' } });
    expect(onRawFolderChange).toHaveBeenCalledWith('/Photos/custom-raw');

    fireEvent.click(screen.getByRole('button', { name: '浏览选择 JPG 文件夹' }));
    expect(onBrowseJpg).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '浏览选择 RAW 文件夹' }));
    expect(onBrowseRaw).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '按当前路径重新扫描' }));
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('topbar-source-popover')).toBeNull();
    expect(document.activeElement).toBe(pill);
  });

  it('按 Escape 或点击外部关闭弹层，并将键盘焦点归还给目录药丸按钮', () => {
    renderTopBar(undefined, null);
    const pill = screen.getByTestId('topbar-source-pill');

    // Escape 关闭并归还焦点
    fireEvent.click(pill);
    const jpgInput = document.getElementById('topbar-jpg-input') as HTMLInputElement;
    jpgInput.focus();
    expect(document.activeElement).toBe(jpgInput);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('topbar-source-popover')).toBeNull();
    expect(document.activeElement).toBe(pill);

    // 外部点击关闭并归还焦点
    fireEvent.click(pill);
    expect(screen.getByTestId('topbar-source-popover')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('topbar-source-popover')).toBeNull();
    expect(document.activeElement).toBe(pill);
  });

  it('扫描启动（isLoading 变为 true）自动关闭弹层并归还焦点', () => {
    const baseProps = {
      jpgFolder: '/Photos/2026-05-Kyoto',
      rawFolder: '',
      tonalPanelVisible: false,
      onJpgFolderChange: vi.fn(),
      onRawFolderChange: vi.fn(),
      onBrowseJpg: vi.fn(),
      onBrowseRaw: vi.fn(),
      onBrowseAuto: vi.fn(),
      onScan: vi.fn(),
      filterMode: 'all' as const,
      onFilterChange: vi.fn(),
      sortOrder: 'time_filename' as const,
      onSortChange: vi.fn(),
      viewMode: 'single' as const,
      onViewModeChange: vi.fn(),
      onOpenExportModal: vi.fn(),
      onOpenSettingsModal: vi.fn(),
    };

    const { rerender } = render(<TopBar {...baseProps} isLoading={false} />);
    const pill = screen.getByTestId('topbar-source-pill');
    fireEvent.click(pill);
    expect(screen.getByTestId('topbar-source-popover')).toBeInTheDocument();

    rerender(<TopBar {...baseProps} isLoading={true} />);
    expect(screen.queryByTestId('topbar-source-popover')).toBeNull();
    expect(document.activeElement).toBe(pill);
  });
});
