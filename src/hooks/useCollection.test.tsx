import React from 'react';
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { ToastProvider } from '../components/Toast';
import { useCollection } from './useCollection';
import { makeGroup } from '../test/factories';

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <ToastProvider>{children}</ToastProvider>
);

function makeFiveGroups() {
  return [
    makeGroup('g0', { baseName: 'DSC_1001', rating: 5 }),
    makeGroup('g1', { baseName: 'DSC_2001', rating: 1 }),
    makeGroup('g2', { baseName: 'DSC_1002', rating: 4 }),
    makeGroup('g3', { baseName: 'DSC_2002', rating: 2 }),
    makeGroup('g4', { baseName: 'DSC_3001', rating: 5 }),
  ];
}

describe('useCollection —— 过滤集内步进导航', () => {
  it('handleNext / handlePrev 严格在 filteredIndices 内步进并在边界停止', () => {
    const { result } = renderHook(() => useCollection(), { wrapper });
    const groups = makeFiveGroups();

    act(() => {
      result.current.setGroups(groups);
    });
    // `DSC_1` 只匹配索引 0 和 2（非连续）
    act(() => {
      result.current.setGridSearch('DSC_1');
    });

    expect(result.current.filteredIndices).toEqual([0, 2]);
    expect(result.current.selectedIndex).toBe(0);
    expect(result.current.selectedVisibleIndex).toBe(0);

    // D：0 -> 2（跳过隐藏的索引 1）
    act(() => {
      result.current.handleNext(false, groups.length);
    });
    expect(result.current.selectedIndex).toBe(2);
    expect(result.current.selectedVisibleIndex).toBe(1);

    // 边界再按 D：停在 2，不跳到隐藏的索引 3
    act(() => {
      result.current.handleNext(false, groups.length);
    });
    expect(result.current.selectedIndex).toBe(2);
    expect(result.current.selectedVisibleIndex).toBe(1);

    // A：2 -> 0
    act(() => {
      result.current.handlePrev(false);
    });
    expect(result.current.selectedIndex).toBe(0);
    expect(result.current.selectedVisibleIndex).toBe(0);

    // 首项再按 A：停在 0
    act(() => {
      result.current.handlePrev(false);
    });
    expect(result.current.selectedIndex).toBe(0);
    expect(result.current.selectedVisibleIndex).toBe(0);
  });

  it('filteredIndices 为空时 handlePrev / handleNext 为 no-op', () => {
    const { result } = renderHook(() => useCollection(), { wrapper });
    const groups = makeFiveGroups();

    act(() => {
      result.current.setGroups(groups);
      result.current.setSelectedIndex(2);
      result.current.setCompareIndex(3);
    });
    act(() => {
      result.current.setGridSearch('NO_SUCH_PHOTO');
    });

    expect(result.current.filteredIndices).toEqual([]);

    act(() => {
      result.current.handleNext(false, groups.length);
      result.current.handlePrev(false);
      result.current.handleNext(true, groups.length);
      result.current.handlePrev(true);
    });

    expect(result.current.selectedIndex).toBe(2);
    expect(result.current.compareIndex).toBe(3);
  });

  it('当前索引落在 filteredIndices 之外时，按方向吸附到首项或末项', () => {
    const { result } = renderHook(() => useCollection(), { wrapper });
    const groups = makeFiveGroups();

    act(() => {
      result.current.setGroups(groups);
    });
    // 匹配索引 [0, 2, 4]
    act(() => {
      result.current.setGridSearch('rating>=4');
    });
    expect(result.current.filteredIndices).toEqual([0, 2, 4]);

    // 模拟当前索引在过滤集之外（索引 1）
    act(() => {
      result.current.setSelectedIndex(1);
    });
    expect(result.current.selectedVisibleIndex).toBe(-1);

    // Next 吸附到首项 0
    act(() => {
      result.current.handleNext(false, groups.length);
    });
    expect(result.current.selectedIndex).toBe(0);
    expect(result.current.selectedVisibleIndex).toBe(0);

    // 再次置到过滤集之外（索引 3），Prev 吸附到末项 4
    act(() => {
      result.current.setSelectedIndex(3);
    });
    act(() => {
      result.current.handlePrev(false);
    });
    expect(result.current.selectedIndex).toBe(4);
    expect(result.current.selectedVisibleIndex).toBe(2);
  });

  it('未钉基准的对比模式下，handleSelectPhoto 将右候选设为 filteredIndices 的下一项', () => {
    const { result } = renderHook(() => useCollection(), { wrapper });
    const groups = makeFiveGroups();

    act(() => {
      result.current.setGroups(groups);
    });
    // 匹配索引 [0, 2, 4]
    act(() => {
      result.current.setGridSearch('rating>=4');
    });
    expect(result.current.filteredIndices).toEqual([0, 2, 4]);

    // 点第 1 个可见项（工作集索引 0）→ 右候选应为第 2 个可见项（工作集索引 2，而非 1）
    act(() => {
      result.current.handleSelectPhoto(0, {
        isCompareNav: false,
        hasPinned: false,
        total: groups.length,
      });
    });
    expect(result.current.selectedIndex).toBe(0);
    expect(result.current.compareIndex).toBe(2);

    // 点最后一个可见项（visibleIndex=2，工作集索引 4）→ 钳制在 4
    act(() => {
      result.current.handleSelectPhoto(2, {
        isCompareNav: false,
        hasPinned: false,
        total: groups.length,
      });
    });
    expect(result.current.selectedIndex).toBe(4);
    expect(result.current.compareIndex).toBe(4);
  });

  it('钉左基准对比模式下，isCompareNav=true 的 A/D 也在 filteredIndices 内步进', () => {
    const { result } = renderHook(() => useCollection(), { wrapper });
    const groups = makeFiveGroups();

    act(() => {
      result.current.setGroups(groups);
    });
    act(() => {
      result.current.setGridSearch('DSC_1');
    });
    expect(result.current.filteredIndices).toEqual([0, 2]);
    expect(result.current.compareIndex).toBe(0);

    act(() => {
      result.current.handleNext(true, groups.length);
    });
    expect(result.current.compareIndex).toBe(2);

    act(() => {
      result.current.handleNext(true, groups.length);
    });
    expect(result.current.compareIndex).toBe(2);

    act(() => {
      result.current.handlePrev(true);
    });
    expect(result.current.compareIndex).toBe(0);
  });
});
