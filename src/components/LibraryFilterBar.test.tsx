import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LibraryFilterBar } from './LibraryFilterBar';
import { makeGroup } from '../test/factories';
import { parseQuery } from '../utils/queryMatch';
import {
  EMPTY_LIBRARY_FILTER,
  evaluateLibraryFilter,
  type LibraryFilterState,
  type LibraryFilterTab,
} from '../utils/libraryFilter';

const GROUPS = [
  makeGroup('a', {
    baseName: 'DSC_0001',
    rating: 5,
    flag: 'pick',
    label: 'Red',
    retouched: true,
    exif: {
      dateTime: '2024:06:15 09:00:00',
      cameraMake: 'SONY',
      cameraModel: 'ILCE-7M4',
      lensModel: 'FE 35mm F1.4 GM',
      focalLength: '35mm',
      iso: '100',
    },
  }),
  makeGroup('b', {
    baseName: 'DSC_0002',
    rating: 0,
    flag: 'none',
    exif: undefined,
  }),
];

function renderBar(overrides?: {
  isOpen?: boolean;
  activeTab?: LibraryFilterTab;
  filter?: LibraryFilterState;
  onFilterChange?: (next: LibraryFilterState) => void;
  onTabChange?: (tab: LibraryFilterTab) => void;
  onResetAll?: () => void;
  onClose?: () => void;
  gridSearch?: string;
  onGridSearchChange?: (val: string) => void;
}) {
  const filter = overrides?.filter ?? EMPTY_LIBRARY_FILTER;
  const gridSearch = overrides?.gridSearch ?? '';
  const queryParse = parseQuery(gridSearch);
  const evaluation = evaluateLibraryFilter(GROUPS, filter, queryParse);

  return render(
    <LibraryFilterBar
      isOpen={overrides?.isOpen ?? true}
      onClose={overrides?.onClose ?? vi.fn()}
      activeTab={overrides?.activeTab ?? 'both'}
      onTabChange={overrides?.onTabChange ?? vi.fn()}
      filter={filter}
      onFilterChange={overrides?.onFilterChange ?? vi.fn()}
      onResetAll={overrides?.onResetAll ?? vi.fn()}
      evaluation={evaluation}
      totalCount={GROUPS.length}
      visibleCount={evaluation.visibleGroups.length}
      gridSearch={gridSearch}
      onGridSearchChange={overrides?.onGridSearchChange ?? vi.fn()}
      queryParse={queryParse}
    />,
  );
}

describe('LibraryFilterBar', () => {
  it('收起态 (isOpen=false) 不渲染任何 DOM', () => {
    renderBar({ isOpen: false });
    expect(screen.queryByTestId('library-filter-bar')).toBeNull();
  });

  it('支持四个模式标签切换与关闭按钮', () => {
    const onTabChange = vi.fn();
    const onClose = vi.fn();
    renderBar({ onTabChange, onClose });

    expect(screen.getByRole('tab', { name: '属性 + 元数据' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    fireEvent.click(screen.getByRole('tab', { name: '元数据' }));
    expect(onTabChange).toHaveBeenCalledWith('metadata');

    fireEvent.click(screen.getByRole('button', { name: '收起图库筛选栏' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点击属性胶囊（旗标 / 星级 / 未评 / 色标 / 精修）触发筛选状态更新', () => {
    const onFilterChange = vi.fn();
    renderBar({ onFilterChange });

    fireEvent.click(screen.getByRole('button', { name: /保留 \(Pick\)/ }));
    expect(onFilterChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ flags: ['pick'] }),
    );

    fireEvent.click(screen.getByRole('button', { name: /未评 \(0★\)/ }));
    expect(onFilterChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ unrated: true }),
    );

    fireEvent.click(screen.getByRole('button', { name: '色标 红 (1)' }));
    expect(onFilterChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ labels: ['Red'] }),
    );
  });

  it('四列 EXIF 分面展示拍摄日期/相机/镜头/焦距，启用 EXIF 列筛选时提示缺 EXIF 张数', () => {
    const onFilterChange = vi.fn();
    const activeFilter: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      dates: ['2024-06-15'],
    };
    renderBar({ filter: activeFilter, onFilterChange });

    expect(screen.getByText('拍摄日期')).toBeInTheDocument();
    expect(screen.getByText('相机')).toBeInTheDocument();
    expect(screen.getByText('镜头')).toBeInTheDocument();
    expect(screen.getByText('2024-06-15')).toBeInTheDocument();
    expect(screen.getByText('ILCE-7M4')).toBeInTheDocument();
    expect(screen.getByText('FE 35mm F1.4 GM')).toBeInTheDocument();

    // 缺少 EXIF 的照片张数在激活 EXIF 列筛选时明确提示
    expect(screen.getByTestId('filter-missing-exif-notice')).toHaveTextContent(
      '1 张照片缺少 EXIF 数据',
    );

    fireEvent.click(screen.getByRole('button', { name: /ILCE-7M4/ }));
    expect(onFilterChange).toHaveBeenCalledWith(
      expect.objectContaining({ cameras: ['ILCE-7M4'] }),
    );
  });

  it('文本标签页绑定查询输入与一键重置', () => {
    const onGridSearchChange = vi.fn();
    const onResetAll = vi.fn();
    renderBar({
      activeTab: 'text',
      gridSearch: 'rating>=3',
      onGridSearchChange,
      onResetAll,
    });

    const input = screen.getByLabelText('筛选栏文本查询');
    fireEvent.change(input, { target: { value: 'date:2024-06-15' } });
    expect(onGridSearchChange).toHaveBeenCalledWith('date:2024-06-15');

    fireEvent.click(screen.getByRole('button', { name: '清除全部筛选条件' }));
    expect(onResetAll).toHaveBeenCalledTimes(1);
  });
});
