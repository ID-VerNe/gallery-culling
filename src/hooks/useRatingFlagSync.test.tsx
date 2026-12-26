/**
 * 星级 toggle 契约（issue #65）。
 *
 * 帮助弹窗已经承诺「再按一次同星取消」，但 `rate()` 过去是无条件写回同值；
 * 这里把「单张同值 = 清零」与「批量仍是设为」两条语义钉死，防止实现漂移。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRatingFlagSync } from './useRatingFlagSync';
import { invokeCalls, mockInvokeCommand } from '../test/setup';
import { jpgFile, makeGroup, rawFile } from '../test/factories';
import type { PhotoGroupInfo } from '../types';

const group = (overrides: Partial<PhotoGroupInfo> = {}) =>
  makeGroup('A0001', {
    status: 'RAW_ONLY',
    raw: rawFile('A0001', 'ARW', 'D:/shoot'),
    rating: 3,
    jpg: undefined,
    ...overrides,
  });

function setup(g: PhotoGroupInfo, selectedCount = 1) {
  mockInvokeCommand('update_rating_flag_cmd', true);
  const onGroupPatched = vi.fn();
  const { result } = renderHook(() =>
    useRatingFlagSync({
      currentGroup: g,
      onGroupPatched,
      selectedCount,
    }),
  );
  return { result, onGroupPatched };
}

const lastArgs = () => {
  const calls = invokeCalls('update_rating_flag_cmd');
  return calls[calls.length - 1]?.args as Record<string, unknown>;
};

describe('星级 toggle（issue #65）', () => {
  it('同键再按 = 清零，且不动旗标与色标', async () => {
    const { result, onGroupPatched } = setup(group({ rating: 3, flag: 'pick', label: 'Red' }));
    await act(async () => {
      await result.current.rate(3);
    });

    expect(onGroupPatched).toHaveBeenCalledWith('A0001', { rating: 0, flag: 'pick' });
    expect(lastArgs()).toMatchObject({ rating: 0, flag: 'pick', label: 'Red' });
  });

  it('不同键 = 改为新分值', async () => {
    const { result, onGroupPatched } = setup(group({ rating: 3 }));
    await act(async () => {
      await result.current.rate(5);
    });

    expect(onGroupPatched).toHaveBeenCalledWith('A0001', { rating: 5, flag: 'none' });
    expect(lastArgs()).toMatchObject({ rating: 5 });
  });

  it('toggle 与 R 的星级结果一致；R 额外清旗标，toggle 不清', async () => {
    const { result } = setup(group({ rating: 4, flag: 'pick' }));
    await act(async () => {
      await result.current.rate(4);
    });
    const afterToggle = lastArgs();

    await act(async () => {
      await result.current.clearRatingFlag();
    });
    const afterClear = lastArgs();

    expect(afterToggle).toMatchObject({ rating: 0, flag: 'pick' });
    expect(afterClear).toMatchObject({ rating: 0, flag: 'none' });
    expect(afterToggle.rating).toBe(afterClear.rating);
  });

  it('多选仍走批量「设为 N 星」，不得逐张 toggle', () => {
    const { result } = setup(group({ rating: 3 }), 3);

    act(() => {
      result.current.applyRating(3);
    });

    expect(result.current.pendingBatch).toEqual({ kind: 'rate', value: 3 });
    expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(0);
  });

  it('打新星级仍解除淘汰（rating > 0 的既有契约不回归）', async () => {
    const { result, onGroupPatched } = setup(group({ rating: 0, flag: 'reject' }));
    await act(async () => {
      await result.current.rate(2);
    });

    expect(onGroupPatched).toHaveBeenCalledWith('A0001', { rating: 2, flag: 'none' });
    expect(lastArgs()).toMatchObject({ rating: 2, flag: 'none' });
  });

  it('单张标记为淘汰时清除已有星级为 0，撤销恢复原星级', async () => {
    mockInvokeCommand('check_cull_state_cmd', []);
    const { result, onGroupPatched } = setup(
      group({
        status: 'COMPLETE',
        raw: rawFile('A0001', 'ARW', 'D:/shoot/RAW'),
        jpg: jpgFile('A0001', 'D:/shoot/JPG'),
        rating: 3,
        flag: 'none',
      }),
    );

    await act(async () => {
      await result.current.setFlag('reject');
    });

    expect(onGroupPatched).toHaveBeenCalledWith('A0001', { rating: 0, flag: 'reject' });
    expect(lastArgs()).toMatchObject({
      filePath: 'D:/shoot/RAW/A0001.ARW',
      rating: 0,
      flag: 'reject',
      jpgPath: 'D:/shoot/JPG/A0001.jpg',
    });

    await act(async () => {
      await result.current.undo();
    });

    expect(onGroupPatched).toHaveBeenLastCalledWith('A0001', {
      rating: 3,
      flag: 'none',
      label: '',
    });
    expect(lastArgs()).toMatchObject({
      filePath: 'D:/shoot/RAW/A0001.ARW',
      rating: 3,
      flag: 'none',
      coalesce: false,
      jpgPath: 'D:/shoot/JPG/A0001.jpg',
    });
  });

  it('批量命令撤销/重做：恢复先前 reject + 0 星，并在撤销与重做写入中都透传 jpgPath', async () => {
    mockInvokeCommand('check_cull_state_cmd', []);
    const { result, onGroupPatched } = setup(group());

    act(() => {
      result.current.pushCommand({
        summary: '设为 4 星（1 张）',
        items: [
          {
            id: 'A0001',
            path: 'D:/shoot/RAW/A0001.ARW',
            jpgPath: 'D:/shoot/JPG/A0001.jpg',
            before: { rating: 0, flag: 'reject', label: 'Red' },
            after: { rating: 4, flag: 'none', label: 'Red' },
          },
        ],
      });
    });

    await act(async () => {
      await result.current.undo();
    });

    expect(onGroupPatched).toHaveBeenLastCalledWith('A0001', {
      rating: 0,
      flag: 'reject',
      label: 'Red',
    });
    expect(lastArgs()).toMatchObject({
      filePath: 'D:/shoot/RAW/A0001.ARW',
      rating: 0,
      flag: 'reject',
      label: 'Red',
      coalesce: false,
      jpgPath: 'D:/shoot/JPG/A0001.jpg',
    });

    await act(async () => {
      await result.current.redo();
    });

    expect(onGroupPatched).toHaveBeenLastCalledWith('A0001', {
      rating: 4,
      flag: 'none',
      label: 'Red',
    });
    expect(lastArgs()).toMatchObject({
      filePath: 'D:/shoot/RAW/A0001.ARW',
      rating: 4,
      flag: 'none',
      label: 'Red',
      coalesce: false,
      jpgPath: 'D:/shoot/JPG/A0001.jpg',
    });
  });
});

describe('自动前进回调（useRatingFlagSync）', () => {
  it('单张 applyRating / applyFlag / applyLabel 在乐观更新后立即触发 onAutoAdvance，不等待 XMP 落盘', () => {
    let resolveWrite: (() => void) | null = null;
    mockInvokeCommand(
      'update_rating_flag_cmd',
      () => new Promise<boolean>((resolve) => {
        resolveWrite = () => resolve(true);
      }),
    );
    const onGroupPatched = vi.fn();
    const onAutoAdvance = vi.fn();
    const { result } = renderHook(() =>
      useRatingFlagSync({
        currentGroup: group({ rating: 0, flag: 'none', label: '' }),
        onGroupPatched,
        selectedCount: 1,
        onAutoAdvance,
      }),
    );

    act(() => {
      result.current.applyRating(4);
    });
    expect(onGroupPatched).toHaveBeenCalledWith('A0001', { rating: 4, flag: 'none' });
    expect(onAutoAdvance).toHaveBeenCalledTimes(1);
    expect(resolveWrite).not.toBeNull();

    act(() => {
      result.current.applyFlag('pick');
      result.current.applyLabel('Red');
    });
    expect(onAutoAdvance).toHaveBeenCalledTimes(3);
  });

  it('多选（selectedCount > 1）与 R 清除（clearRatingFlag）不触发 onAutoAdvance', async () => {
    mockInvokeCommand('update_rating_flag_cmd', true);
    const onAutoAdvance = vi.fn();
    const { result: multi } = renderHook(() =>
      useRatingFlagSync({
        currentGroup: group(),
        onGroupPatched: vi.fn(),
        selectedCount: 2,
        onAutoAdvance,
      }),
    );

    act(() => {
      multi.current.applyRating(5);
      multi.current.applyFlag('pick');
      multi.current.applyLabel('Green');
    });
    expect(onAutoAdvance).not.toHaveBeenCalled();

    const { result: single } = renderHook(() =>
      useRatingFlagSync({
        currentGroup: group(),
        onGroupPatched: vi.fn(),
        selectedCount: 1,
        onAutoAdvance,
      }),
    );
    await act(async () => {
      await single.current.clearRatingFlag();
    });
    expect(onAutoAdvance).not.toHaveBeenCalled();
  });

  it('取消评分、取消色标或清空旗标时不触发 onAutoAdvance；改为其他正星级或色标时正常触发', async () => {
    mockInvokeCommand('update_rating_flag_cmd', true);
    const onAutoAdvance = vi.fn();
    const { result } = renderHook(() =>
      useRatingFlagSync({
        currentGroup: group({ rating: 4, flag: 'pick', label: 'Red' }),
        onGroupPatched: vi.fn(),
        selectedCount: 1,
        onAutoAdvance,
      }),
    );

    // 重复按 4 星取消评分、显式打 0 星、重复按 Red 取消色标、清旗标 none → 均不推进
    await act(async () => {
      result.current.applyRating(4);
      result.current.applyRating(0);
      result.current.applyLabel('Red');
      result.current.applyFlag('none');
    });
    expect(onAutoAdvance).not.toHaveBeenCalled();

    // 改为 5 星、改为 Blue 色标、设为 reject → 均正常推进
    await act(async () => {
      result.current.applyRating(5);
      result.current.applyLabel('Blue');
      result.current.applyFlag('reject');
    });
    expect(onAutoAdvance).toHaveBeenCalledTimes(3);
  });
});
