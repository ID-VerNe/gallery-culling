/**
 * 星级 toggle 契约（issue #65）。
 *
 * 帮助弹窗已经承诺「再按一次同星取消」，但 `rate()` 过去是无条件写回同值；
 * 这里把「单张同值 = 清零」与「批量仍是设为」两条语义钉死，防止实现漂移。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { TaskMutexProvider, useTaskMutex, type TaskMutexApi } from './useTaskMutex';
import { useRatingFlagSync } from './useRatingFlagSync';
import { invokeCalls, mockInvokeCommand, setInvokeHandler } from '../test/setup';
import { jpgFile, makeGroup, rawFile } from '../test/factories';
import type { PhotoGroupInfo } from '../types';

let mutexRef: TaskMutexApi | null = null;
function CaptureMutex() {
  mutexRef = useTaskMutex();
  return null;
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <TaskMutexProvider>
    <CaptureMutex />
    {children}
  </TaskMutexProvider>
);

const group = (overrides: Partial<PhotoGroupInfo> = {}) =>
  makeGroup('A0001', {
    status: 'RAW_ONLY',
    raw: rawFile('A0001', 'ARW', 'D:/shoot'),
    rating: 3,
    jpg: undefined,
    ...overrides,
  });

function setup(g: PhotoGroupInfo, selectedCount = 1) {
  mutexRef = null;
  mockInvokeCommand('update_rating_flag_cmd', true);
  const onGroupPatched = vi.fn();
  const { result } = renderHook(
    () =>
      useRatingFlagSync({
        currentGroup: g,
        onGroupPatched,
        selectedCount,
      }),
    { wrapper },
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

describe('撤销/重做防重入与任务互斥守卫', () => {
  it('并发触发两次 undo()：check_cull_state 与 update_rating_flag 只执行一次，不重复弹栈', async () => {
    let resolveCheck!: (v: unknown[]) => void;
    setInvokeHandler((command) => {
      if (command === 'check_cull_state_cmd') {
        return new Promise<unknown[]>((res) => {
          resolveCheck = res;
        });
      }
      if (command === 'update_rating_flag_cmd') return true;
      return undefined;
    });

    const { result } = setup(group({ rating: 1 }));
    act(() => {
      result.current.pushCommand({
        summary: 'step-1',
        items: [
          {
            id: 'A0001',
            path: 'D:/shoot/A0001.ARW',
            before: { rating: 1, flag: 'none', label: '' },
            after: { rating: 2, flag: 'none', label: '' },
          },
        ],
      });
      result.current.pushCommand({
        summary: 'step-2',
        items: [
          {
            id: 'A0002',
            path: 'D:/shoot/A0002.ARW',
            before: { rating: 2, flag: 'none', label: '' },
            after: { rating: 3, flag: 'none', label: '' },
          },
        ],
      });
    });

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.undo();
      p2 = result.current.undo();
    });

    expect(invokeCalls('check_cull_state_cmd')).toHaveLength(1);
    expect(mutexRef!.active).toContain('batch-write');

    await act(async () => {
      resolveCheck([]);
      await Promise.all([p1, p2]);
    });

    expect(invokeCalls('check_cull_state_cmd')).toHaveLength(1);
    expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(1);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.undoSummary).toBe('step-1');
    expect(mutexRef!.active).not.toContain('batch-write');
  });

  it('存在未处理的 pendingConflict 时忽略新的 undo / redo 请求', async () => {
    mockInvokeCommand('check_cull_state_cmd', [
      { path: 'D:/shoot/A0001.ARW', detail: '外部已改为 5 星' },
    ]);
    const { result } = setup(group({ rating: 3 }));
    act(() => {
      result.current.pushCommand({
        summary: '设为 4 星',
        items: [
          {
            id: 'A0001',
            path: 'D:/shoot/A0001.ARW',
            before: { rating: 3, flag: 'none', label: '' },
            after: { rating: 4, flag: 'none', label: '' },
          },
        ],
      });
    });

    await act(async () => {
      await result.current.undo();
    });
    expect(result.current.pendingConflict).not.toBeNull();
    expect(invokeCalls('check_cull_state_cmd')).toHaveLength(1);

    await act(async () => {
      await result.current.undo();
      await result.current.redo();
    });
    expect(invokeCalls('check_cull_state_cmd')).toHaveLength(1);
    expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(0);
  });

  it('互斥任务（scan / export / refresh / batch-write）进行中时，undo / redo 零 IPC 并受阻', async () => {
    mockInvokeCommand('check_cull_state_cmd', []);
    const { result } = setup(group({ rating: 3 }));
    act(() => {
      result.current.pushCommand({
        summary: '设为 4 星',
        items: [
          {
            id: 'A0001',
            path: 'D:/shoot/A0001.ARW',
            before: { rating: 3, flag: 'none', label: '' },
            after: { rating: 4, flag: 'none', label: '' },
          },
        ],
      });
    });

    for (const blocker of ['scan', 'export', 'refresh', 'batch-write'] as const) {
      let release!: () => void;
      act(() => {
        release = mutexRef!.begin(blocker);
      });
      await act(async () => {
        await result.current.undo();
        await result.current.redo();
      });
      expect(invokeCalls('check_cull_state_cmd')).toHaveLength(0);
      expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(0);
      act(() => release());
    }
  });
});
