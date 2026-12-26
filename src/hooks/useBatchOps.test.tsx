/**
 * FR-03 回归：批量写盘必须**关掉合并**（`coalesce: false`）。
 *
 * 批量是「每张只改一次」，没有后续按键要等。若走 400ms 防抖，200 张就要多等
 * 80 秒，而且进度条会一直卡在最后一张。这条测试锁住那个参数。
 */
import { describe, it, expect, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useBatchOps } from './useBatchOps';
import { invokeCalls, mockInvokeCommand, setInvokeHandler } from '../test/setup';
import type { CullCommand } from '../utils/cullCommand';
import type { BatchCullItem, BatchCullReport, PhotoGroupInfo } from '../types';
import { jpgFile, makeGroup, rawFile } from '../test/factories';

const group = (id: string) =>
  makeGroup(id, { status: 'RAW_ONLY', raw: rawFile(id, 'ARW', 'D:/shoot'), jpg: undefined });

const okReport = (args: unknown): BatchCullReport => {
  const items = ((args as { items?: BatchCullItem[] } | undefined)?.items) ?? [];
  return {
    succeeded: items.map((_, idx) => idx),
    failed: [],
    processed: items.length,
    cancelled: false,
  };
};

const setup = (
  ids: string[],
  pushCommand: (c: CullCommand) => void = () => {},
  callbacks?: {
    markSynced?: (id: string) => void;
    markUnsynced?: (id: string) => void;
  },
) => {
  mockInvokeCommand('batch_update_rating_flag_cmd', okReport);
  mockInvokeCommand('cancel_batch_cull_cmd', undefined);
  const groups = ids.map(group);
  return renderHook(() =>
    useBatchOps({
      filteredGroups: groups,
      selectedIds: new Set(ids),
      onGroupPatched: () => {},
      markSynced: callbacks?.markSynced ?? (() => {}),
      markUnsynced: callbacks?.markUnsynced ?? (() => {}),
      pushCommand,
      pendingBatch: null,
    }),
  );
};

describe('useBatchOps —— 批量 IPC 提交', () => {
  it('批量评分：整批只发一次 batch_update_rating_flag_cmd，不再逐张调用 update_rating_flag_cmd', async () => {
    const { result } = setup(['A', 'B']);

    await act(async () => {
      await result.current.runBatch({ kind: 'rate', value: 4 });
    });

    expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(0);
    const calls = invokeCalls('batch_update_rating_flag_cmd');
    expect(calls).toHaveLength(1);
    const items = (calls[0].args as { items: BatchCullItem[] }).items;
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toMatchObject({ rating: 4, syncXmp: true });
    }
  });

  it('批量清除：一次批量 IPC 写入全部 0 星 + none', async () => {
    const { result } = setup(['A', 'B', 'C']);

    await act(async () => {
      await result.current.runBatch({ kind: 'clear' });
    });

    expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(0);
    const calls = invokeCalls('batch_update_rating_flag_cmd');
    expect(calls).toHaveLength(1);
    const items = (calls[0].args as { items: BatchCullItem[] }).items;
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item).toMatchObject({ rating: 0, flag: 'none', syncXmp: true });
    }
  });

  it('批量色标是"设为"：一次批量 IPC 写同一个色标，星级/旗标原样保留', async () => {
    const { result } = setup(['A', 'B']);

    await act(async () => {
      await result.current.runBatch({ kind: 'label', value: 'Purple' });
    });

    expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(0);
    const calls = invokeCalls('batch_update_rating_flag_cmd');
    expect(calls).toHaveLength(1);
    const items = (calls[0].args as { items: BatchCullItem[] }).items;
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toMatchObject({
        rating: 0,
        flag: 'none',
        label: 'Purple',
        syncXmp: true,
      });
    }
  });

  it('部分失败时只将失败项标为未同步，成功项标为已同步', async () => {
    const synced: string[] = [];
    const unsynced: string[] = [];
    const { result } = setup(['A', 'B', 'C'], () => {}, {
      markSynced: (id) => synced.push(id),
      markUnsynced: (id) => unsynced.push(id),
    });
    mockInvokeCommand('batch_update_rating_flag_cmd', {
      succeeded: [0, 2],
      failed: [{ index: 1, filePath: 'D:/shoot/B.ARW', reason: '磁盘只读' }],
      processed: 3,
      cancelled: false,
    } satisfies BatchCullReport);

    await act(async () => {
      await result.current.runBatch({ kind: 'rate', value: 5 });
    });

    expect(synced).toEqual(['A', 'C']);
    expect(unsynced).toEqual(['B']);
  });
});

describe('useBatchOps —— 撤销命令（FR-04）', () => {
  it('整批只压一条命令：撤销一次回退整批，而不是退一张', async () => {
    const pushed: CullCommand[] = [];
    const { result } = setup(['A', 'B', 'C'], (c) => pushed.push(c));

    await act(async () => {
      await result.current.runBatch({ kind: 'flag', value: 'reject' });
    });

    expect(pushed).toHaveLength(1);
    expect(pushed[0].summary).toBe('淘汰 3 张');
    expect(pushed[0].items.map((i) => i.id)).toEqual(['A', 'B', 'C']);
    // before/after 必须成对：撤销写 before，重做写 after。
    expect(pushed[0].items[0].before).toEqual({ rating: 0, flag: 'none', label: '' });
    expect(pushed[0].items[0].after).toEqual({ rating: 0, flag: 'reject', label: '' });
  });

  it('清除批量：命令里的 after 是 0 星 + 未标记，色标不动', async () => {
    const pushed: CullCommand[] = [];
    const { result } = setup(['A', 'B'], (c) => pushed.push(c));

    await act(async () => {
      await result.current.runBatch({ kind: 'clear' });
    });

    expect(pushed[0].summary).toBe('清除 2 张的星级与标记');
    expect(pushed[0].items[0].after).toEqual({ rating: 0, flag: 'none', label: '' });
  });

  it('中途跳过剩余：发 cancel_batch_cull_cmd，且命令只含已处理的照片', async () => {
    const pushed: CullCommand[] = [];
    const cancelSpy = vi.fn();
    let resolveBatch: (r: BatchCullReport) => void = () => {};

    const { result } = setup(['A', 'B', 'C'], (c) => pushed.push(c));
    setInvokeHandler(async (command) => {
      if (command === 'batch_update_rating_flag_cmd') {
        return new Promise<BatchCullReport>((r) => {
          resolveBatch = r;
        });
      }
      if (command === 'cancel_batch_cull_cmd') {
        cancelSpy();
        return undefined;
      }
      return true;
    });

    let running: Promise<void> | null = null;
    act(() => {
      running = result.current.runBatch({ kind: 'rate', value: 5 });
    });

    await waitFor(() => expect(invokeCalls('batch_update_rating_flag_cmd')).toHaveLength(1));

    await act(async () => {
      result.current.skipRemaining();
      resolveBatch({
        succeeded: [0],
        failed: [],
        processed: 1,
        cancelled: true,
      });
      await running;
    });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].items).toHaveLength(1);
    expect(pushed[0].items[0].id).toBe('A');
  });
});

describe('useBatchOps —— 互斥转移与分目录 jpgPath', () => {
  it('批量给含已淘汰照片的选区打星：已淘汰清为 none，已保留维持 pick，UI/撤销快照/IPC 三处一致', async () => {
    mockInvokeCommand('batch_update_rating_flag_cmd', okReport);
    const groups: PhotoGroupInfo[] = [
      makeGroup('A', {
        status: 'COMPLETE',
        raw: rawFile('A', 'ARW', 'D:/shoot/RAW'),
        jpg: jpgFile('A', 'D:/shoot/JPG'),
        rating: 0,
        flag: 'reject',
        label: 'Red',
      }),
      makeGroup('B', {
        status: 'COMPLETE',
        raw: rawFile('B', 'ARW', 'D:/shoot/RAW'),
        jpg: jpgFile('B', 'D:/shoot/JPG'),
        rating: 2,
        flag: 'pick',
        label: '',
      }),
    ];
    const patched: { id: string; patch: Partial<PhotoGroupInfo> }[] = [];
    const pushed: CullCommand[] = [];

    const { result } = renderHook(() =>
      useBatchOps({
        filteredGroups: groups,
        selectedIds: new Set(['A', 'B']),
        onGroupPatched: (id, patch) => patched.push({ id, patch }),
        markSynced: () => {},
        markUnsynced: () => {},
        pushCommand: (c) => pushed.push(c),
        pendingBatch: null,
      }),
    );

    await act(async () => {
      await result.current.runBatch({ kind: 'rate', value: 4 });
    });

    // React 状态补丁：A 解除 reject，B 保留 pick
    expect(patched).toEqual([
      { id: 'A', patch: { rating: 4, flag: 'none', label: 'Red' } },
      { id: 'B', patch: { rating: 4, flag: 'pick', label: '' } },
    ]);

    // 撤销命令：记录 before/after 与配对 jpgPath
    expect(pushed).toHaveLength(1);
    expect(pushed[0].items).toEqual([
      {
        id: 'A',
        path: 'D:/shoot/RAW/A.ARW',
        jpgPath: 'D:/shoot/JPG/A.jpg',
        before: { rating: 0, flag: 'reject', label: 'Red' },
        after: { rating: 4, flag: 'none', label: 'Red' },
      },
      {
        id: 'B',
        path: 'D:/shoot/RAW/B.ARW',
        jpgPath: 'D:/shoot/JPG/B.jpg',
        before: { rating: 2, flag: 'pick', label: '' },
        after: { rating: 4, flag: 'pick', label: '' },
      },
    ]);

    // IPC 载荷：一次批量调用透传 flag='none' 与 jpgPath
    const calls = invokeCalls('batch_update_rating_flag_cmd');
    expect(calls).toHaveLength(1);
    const batchItems = (calls[0].args as { items: BatchCullItem[] }).items;
    expect(batchItems).toHaveLength(2);
    expect(batchItems[0]).toMatchObject({
      filePath: 'D:/shoot/RAW/A.ARW',
      rating: 4,
      flag: 'none',
      label: 'Red',
      syncXmp: true,
      jpgPath: 'D:/shoot/JPG/A.jpg',
    });
    expect(batchItems[1]).toMatchObject({
      filePath: 'D:/shoot/RAW/B.ARW',
      rating: 4,
      flag: 'pick',
      label: '',
      syncXmp: true,
      jpgPath: 'D:/shoot/JPG/B.jpg',
    });
  });

  it('批量淘汰已评分照片：星级清零为 0，与磁盘 Rating=-1 对齐', async () => {
    mockInvokeCommand('batch_update_rating_flag_cmd', okReport);
    const groups: PhotoGroupInfo[] = [
      makeGroup('A', {
        status: 'COMPLETE',
        raw: rawFile('A', 'ARW', 'D:/shoot/RAW'),
        jpg: jpgFile('A', 'D:/shoot/JPG'),
        rating: 3,
        flag: 'none',
        label: 'Blue',
      }),
    ];
    const patched: { id: string; patch: Partial<PhotoGroupInfo> }[] = [];
    const pushed: CullCommand[] = [];

    const { result } = renderHook(() =>
      useBatchOps({
        filteredGroups: groups,
        selectedIds: new Set(['A']),
        onGroupPatched: (id, patch) => patched.push({ id, patch }),
        markSynced: () => {},
        markUnsynced: () => {},
        pushCommand: (c) => pushed.push(c),
        pendingBatch: null,
      }),
    );

    await act(async () => {
      await result.current.runBatch({ kind: 'flag', value: 'reject' });
    });

    expect(patched).toEqual([{ id: 'A', patch: { rating: 0, flag: 'reject', label: 'Blue' } }]);
    expect(pushed[0].items[0]).toMatchObject({
      jpgPath: 'D:/shoot/JPG/A.jpg',
      before: { rating: 3, flag: 'none', label: 'Blue' },
      after: { rating: 0, flag: 'reject', label: 'Blue' },
    });
    const batchItems = (
      invokeCalls('batch_update_rating_flag_cmd')[0].args as { items: BatchCullItem[] }
    ).items;
    expect(batchItems[0]).toMatchObject({
      rating: 0,
      flag: 'reject',
      label: 'Blue',
      syncXmp: true,
      jpgPath: 'D:/shoot/JPG/A.jpg',
    });
  });
});
