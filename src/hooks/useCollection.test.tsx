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
});
