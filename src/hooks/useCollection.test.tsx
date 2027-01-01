import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useCollection } from './useCollection';
import { useGridKeyboard } from './useGridKeyboard';
import { makeGroup } from '../test/factories';

describe('useCollection —— 可见选区裁剪', () => {
  it('gridSearch 收窄可见集合时立即裁剪 visibleSelectedIds 并同步清理 selectedIds', () => {
    const groups = [
      makeGroup('g1', { baseName: 'IMG_0001' }),
      makeGroup('g2', { baseName: 'IMG_0002' }),
      makeGroup('g3', { baseName: 'IMG_0003' }),
    ];
    const { result } = renderHook(() => useCollection());

    act(() => {
      result.current.setGroups(groups);
      result.current.setSelectedIds(new Set(['g1', 'g2', 'g3']));
    });
    expect([...result.current.visibleSelectedIds]).toEqual(['g1', 'g2', 'g3']);

    act(() => {
      result.current.setGridSearch('IMG_0002');
    });
    expect(result.current.visibleGroups.map((g) => g.id)).toEqual(['g2']);
    expect([...result.current.visibleSelectedIds]).toEqual(['g2']);
    expect([...result.current.selectedIds]).toEqual(['g2']);
  });

  it('gridSearch 零匹配时 currentGroup 为 undefined，清空搜索后恢复原选中与对比索引', () => {
    const groups = [
      makeGroup('g1', { baseName: 'IMG_0001' }),
      makeGroup('g2', { baseName: 'IMG_0002' }),
      makeGroup('g3', { baseName: 'IMG_0003' }),
    ];
    const { result } = renderHook(() => useCollection());

    act(() => {
      result.current.setGroups(groups);
      result.current.setSelectedIndex(1);
      result.current.setCompareIndex(2);
    });
    expect(result.current.currentGroup?.id).toBe('g2');

    act(() => {
      result.current.setGridSearch('NO_SUCH_PHOTO');
    });
    expect(result.current.visibleGroups).toHaveLength(0);
    expect(result.current.currentGroup).toBeUndefined();

    act(() => {
      result.current.setGridSearch('');
    });
    expect(result.current.selectedIndex).toBe(1);
    expect(result.current.compareIndex).toBe(2);
    expect(result.current.currentGroup?.id).toBe('g2');
  });
});

describe('useGridKeyboard —— activeIds 与可见集合取交集', () => {
  it('即使传入包含隐藏照片 id 的 selectedIds，activeIds 也只保留可见 groups 中的项', () => {
    const visible = [makeGroup('g2', { baseName: 'IMG_0002' })];
    const { result } = renderHook(() =>
      useGridKeyboard({
        groups: visible,
        columns: 3,
        selectedIndex: 0,
        onSelect: vi.fn(),
        onSelectionChange: vi.fn(),
        multiSelectEnabled: true,
        selectedIds: new Set(['g1', 'g2', 'g3']),
      }),
    );

    expect([...result.current.activeIds]).toEqual(['g2']);
  });

  it('仅 selectedIds 变化时不重复遍历 groups 重建可见 ID 集合', () => {
    const visible = [
      makeGroup('g1', { baseName: 'IMG_0001' }),
      makeGroup('g2', { baseName: 'IMG_0002' }),
      makeGroup('g3', { baseName: 'IMG_0003' }),
    ];
    const mapSpy = vi.spyOn(visible, 'map');

    const { result, rerender } = renderHook(
      ({ selectedIds }: { selectedIds: Set<string> }) =>
        useGridKeyboard({
          groups: visible,
          columns: 3,
          selectedIndex: 0,
          onSelect: vi.fn(),
          onSelectionChange: vi.fn(),
          multiSelectEnabled: true,
          selectedIds,
        }),
      { initialProps: { selectedIds: new Set(['g1', 'hidden']) } },
    );

    expect([...result.current.activeIds]).toEqual(['g1']);
    expect(mapSpy).toHaveBeenCalledTimes(1);

    rerender({ selectedIds: new Set(['g2', 'hidden']) });
    expect([...result.current.activeIds]).toEqual(['g2']);
    expect(mapSpy).toHaveBeenCalledTimes(1);

    rerender({ selectedIds: new Set(['g3']) });
    expect([...result.current.activeIds]).toEqual(['g3']);
    expect(mapSpy).toHaveBeenCalledTimes(1);
  });
});
