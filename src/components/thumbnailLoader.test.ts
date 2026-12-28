/**
 * thumbnailLoader 单元单测（issue #116 承接 perf N-09 本体）。
 *
 * ThumbnailGrid.perf.test.tsx 的集成用例侧重「滚走滚回 / 切面板」的 IPC 计数，
 * 这里直接对 loader 做本体断言：并发共享 inflight、完成命中不发 IPC、
 * 失败不缓存可重试、LUMEN 无预览不缓存。README(vitest config)约定 pool=vmForks。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  GRID_THUMB_WIDTH,
  getSharedThumbnailLoader,
  resetThumbnailLoaderForTest,
} from './thumbnailLoader';
import {
  invokeCount,
  mockInvokeCommand,
  mockInvokeError,
  setInvokeHandler,
} from '../test/setup';

beforeEach(() => {
  resetThumbnailLoaderForTest();
});

describe('thumbnailLoader —— 去重与缓存（issue #116 承接 N-09）', () => {
  it('GRID_THUMB_WIDTH 是独立产品值恒为 200', () => {
    expect(GRID_THUMB_WIDTH).toBe(200);
  });

  it('同一路径并发共享 inflight，只发一次 IPC', async () => {
    let resolveThumb!: (value: string) => void;
    const pending = new Promise<string>((res) => {
      resolveThumb = res;
    });
    setInvokeHandler((command) => {
      if (command === 'get_thumbnail_cmd') return pending;
      throw new Error(`unexpected command in test: ${command}`);
    });

    const loader = getSharedThumbnailLoader();
    const a = loader.thumbnail('D:/shoot/shared.CR3', 200);
    const b = loader.thumbnail('D:/shoot/shared.CR3', 200);
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);
    expect(b).toBe(a); // 共享同一个 Promise 实例

    resolveThumb('thumb-shared.jpg');
    await expect(a).resolves.toBe('asset://localhost/thumb-shared.jpg');
    await expect(b).resolves.toBe('asset://localhost/thumb-shared.jpg');
  });

  it('完成命中缓存：再次请求不发 IPC', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const loader = getSharedThumbnailLoader();

    await expect(loader.thumbnail('D:/shoot/a.CR3', 200)).resolves.toBe(
      'asset://localhost/thumb.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);

    await expect(loader.thumbnail('D:/shoot/a.CR3', 200)).resolves.toBe(
      'asset://localhost/thumb.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);
  });

  it('不同宽度或路径不复用缓存', async () => {
    mockInvokeCommand('get_thumbnail_cmd', (args) =>
      `thumb-${String(args?.filePath)}-${String(args?.width)}`,
    );
    const loader = getSharedThumbnailLoader();

    await loader.thumbnail('D:/shoot/a.CR3', 200);
    await loader.thumbnail('D:/shoot/a.CR3', 400);
    await loader.thumbnail('D:/shoot/b.CR3', 200);
    expect(invokeCount('get_thumbnail_cmd')).toBe(3);
  });

  it('失败不缓存：下一次重试重新发 IPC 并成功', async () => {
    mockInvokeError('get_thumbnail_cmd', new Error('磁盘抖动'));
    const loader = getSharedThumbnailLoader();

    await expect(loader.thumbnail('D:/shoot/r1.CR3', 200)).rejects.toThrow('磁盘抖动');
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);

    mockInvokeCommand('get_thumbnail_cmd', 'recovered.jpg');
    await expect(loader.thumbnail('D:/shoot/r1.CR3', 200)).resolves.toBe(
      'asset://localhost/recovered.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(2);
  });

  it('reset 清掉模块级缓存：同一请求重新发 IPC', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const first = getSharedThumbnailLoader();
    await first.thumbnail('D:/shoot/reset.CR3', 200);
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);

    resetThumbnailLoaderForTest();
    const second = getSharedThumbnailLoader();
    expect(second).not.toBe(first);
    await second.thumbnail('D:/shoot/reset.CR3', 200);
    expect(invokeCount('get_thumbnail_cmd')).toBe(2);
  });

  it('24 个唯一键并发派发：在途 IPC 峰值不超过 8，且排队项按 LIFO 顺序出队', async () => {
    let inFlight = 0;
    let peak = 0;
    const dispatchedOrder: string[] = [];
    const resolvers = new Map<string, (value: string) => void>();

    setInvokeHandler((command, args) => {
      if (command !== 'get_thumbnail_cmd') {
        throw new Error(`unexpected command in test: ${command}`);
      }
      const filePath = String(args?.filePath);
      dispatchedOrder.push(filePath);
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      return new Promise<string>((resolve) => {
        resolvers.set(filePath, (val) => {
          inFlight -= 1;
          resolve(val);
        });
      });
    });

    const loader = getSharedThumbnailLoader();
    const paths = Array.from({ length: 24 }, (_, i) => `D:/shoot/p${i}.CR3`);
    const promises = paths.map((p) => loader.thumbnail(p, 200));

    // 前 8 个立即可进入在途，其余 16 个留在 LIFO 队列
    expect(invokeCount('get_thumbnail_cmd')).toBe(8);
    expect(peak).toBe(8);

    // 逐个完成在途任务：每释放一个槽位，应优先弹出最新入队的（p23, p22, ..., p8）
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    while (resolvers.size > 0) {
      const [nextPath, resolve] = resolvers.entries().next().value as [
        string,
        (value: string) => void,
      ];
      resolvers.delete(nextPath);
      resolve(`thumb-${nextPath}`);
      await flushMicrotasks();
    }

    const results = await Promise.all(promises);
    expect(results).toHaveLength(24);
    expect(peak).toBe(8);
    expect(invokeCount('get_thumbnail_cmd')).toBe(24);
    // 前 8 个按提交顺序派发，后续 16 个按 LIFO 逆序派发
    expect(dispatchedOrder.slice(0, 8)).toEqual(paths.slice(0, 8));
    expect(dispatchedOrder.slice(8)).toEqual(paths.slice(8).reverse());
  });

  it('排队期间 AbortSignal 触发：跳过 IPC、不缓存，后续重试可成功', async () => {
    const dispatched: string[] = [];
    const resolvers = new Map<string, (value: string) => void>();

    setInvokeHandler((command, args) => {
      if (command !== 'get_thumbnail_cmd') {
        throw new Error(`unexpected command in test: ${command}`);
      }
      const filePath = String(args?.filePath);
      dispatched.push(filePath);
      return new Promise<string>((resolve) => {
        resolvers.set(filePath, resolve);
      });
    });

    const loader = getSharedThumbnailLoader();
    // 占满 8 个在途槽位
    const activePromises = Array.from({ length: 8 }, (_, i) =>
      loader.thumbnail(`D:/shoot/slot-${i}.CR3`, 200),
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(8);

    // 第 9、10 个进入排队；第 9 个在派发前被取消
    const abortedCtrl = new AbortController();
    const keptCtrl = new AbortController();
    const abortedPromise = loader.thumbnail('D:/shoot/aborted.CR3', 200, abortedCtrl.signal);
    const keptPromise = loader.thumbnail('D:/shoot/kept.CR3', 200, keptCtrl.signal);

    abortedCtrl.abort();
    await expect(abortedPromise).rejects.toThrow(/aborted/i);

    // 排空所有在途槽位
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    while (resolvers.size > 0) {
      const [p, res] = resolvers.entries().next().value as [string, (v: string) => void];
      resolvers.delete(p);
      res(`ok-${p}`);
      await flushMicrotasks();
    }

    await Promise.all(activePromises);
    await expect(keptPromise).resolves.toBe('asset://localhost/ok-D:/shoot/kept.CR3');

    // 被取消的排队项绝不能发出 IPC
    expect(dispatched).not.toContain('D:/shoot/aborted.CR3');
    expect(invokeCount('get_thumbnail_cmd')).toBe(9);

    // 被取消项未进入缓存：重新请求时应正常发 IPC 并成功
    setInvokeHandler(null);
    mockInvokeCommand('get_thumbnail_cmd', 'retried.jpg');
    await expect(loader.thumbnail('D:/shoot/aborted.CR3', 200)).resolves.toBe(
      'asset://localhost/retried.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(10);
  });

  it('同键多订阅者：仅部分取消时保留排队，全部取消才移除', async () => {
    const dispatched: string[] = [];
    const resolvers = new Map<string, (value: string) => void>();

    setInvokeHandler((command, args) => {
      if (command !== 'get_thumbnail_cmd') {
        throw new Error(`unexpected command in test: ${command}`);
      }
      const filePath = String(args?.filePath);
      dispatched.push(filePath);
      return new Promise<string>((resolve) => {
        resolvers.set(filePath, resolve);
      });
    });

    const loader = getSharedThumbnailLoader();
    const blockers = Array.from({ length: 8 }, (_, i) =>
      loader.thumbnail(`D:/shoot/block-${i}.CR3`, 200),
    );

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = loader.thumbnail('D:/shoot/multi.CR3', 200, ctrlA.signal);
    const pB = loader.thumbnail('D:/shoot/multi.CR3', 200, ctrlB.signal);

    // 仅取消 A，B 仍活跃 -> 不得移除队列项
    ctrlA.abort();
    await expect(pA).rejects.toThrow(/aborted/i);

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    while (resolvers.size > 0) {
      const [p, res] = resolvers.entries().next().value as [string, (v: string) => void];
      resolvers.delete(p);
      res(`done-${p}`);
      await flushMicrotasks();
    }

    await Promise.all(blockers);
    await expect(pB).resolves.toBe('asset://localhost/done-D:/shoot/multi.CR3');
    expect(dispatched.filter((p) => p === 'D:/shoot/multi.CR3')).toHaveLength(1);
  });

  it('已中止的 AbortSignal 立即拒绝且不发 IPC', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'never.jpg');
    const loader = getSharedThumbnailLoader();
    const ctrl = new AbortController();
    ctrl.abort();

    await expect(loader.thumbnail('D:/shoot/pre-aborted.CR3', 200, ctrl.signal)).rejects.toThrow(
      /aborted/i,
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(0);
  });

  it('invalidate(path, width) 驱逐缓存，下一次请求重新发 IPC', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb-v1.jpg');
    const loader = getSharedThumbnailLoader();

    await expect(loader.thumbnail('D:/shoot/inv.CR3', 200)).resolves.toBe(
      'asset://localhost/thumb-v1.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);

    // 驱逐其它宽度不影响 200
    loader.invalidate('D:/shoot/inv.CR3', 400);
    await expect(loader.thumbnail('D:/shoot/inv.CR3', 200)).resolves.toBe(
      'asset://localhost/thumb-v1.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);

    // 驱逐对应键后重新走 IPC
    loader.invalidate('D:/shoot/inv.CR3', 200);
    mockInvokeCommand('get_thumbnail_cmd', 'thumb-v2.jpg');
    await expect(loader.thumbnail('D:/shoot/inv.CR3', 200)).resolves.toBe(
      'asset://localhost/thumb-v2.jpg',
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(2);
  });
});
