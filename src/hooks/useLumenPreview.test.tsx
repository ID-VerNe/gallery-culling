/**
 * LUMEN RAW 预览 hook 的降级契约。
 *
 * 这个 hook 的全部价值在于"什么时候**不**发请求"：翻片时引擎抖动、切换照片时
 * 的旧 promise，都不能变成重试风暴或串图。所以断言以 invoke 次数为主。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLumenPreview } from './useLumenPreview';
import {
  getSharedLumenPreviewLoader,
  LUMEN_PREVIEW_DEBOUNCE_MS,
} from '../services/lumenPreviewLoader';
import { LUMEN_UNAVAILABLE } from './useLumenStatus';
import {
  invokeCalls,
  invokeCount,
  lastInvokeArgs,
  mockInvokeCommand,
  mockInvokeError,
} from '../test/setup';
import { makeGroup, rawFile } from '../test/factories';
import type { LumenStatus, PhotoGroupInfo } from '../types';

const available: LumenStatus = {
  available: true,
  enabled: true,
  pinnedVersion: '0.5.2',
  foundVersion: '0.5.2',
  detail: 'ok',
};

const photo = (id: string, overrides: Partial<PhotoGroupInfo> = {}) =>
  makeGroup(id, {
    status: 'RAW_ONLY',
    raw: rawFile(id, 'CR3', 'D:/shoot'),
    jpg: undefined,
    ...overrides,
  });

describe('useLumenPreview', () => {
  it('引擎未启用时零请求：连 lumen_preview_cmd 都不该发出', async () => {
    mockInvokeCommand('lumen_preview_cmd', { previewPath: 'p.jpg', width: 1600, original: false, cached: false });

    renderHook(() => useLumenPreview(photo('a'), LUMEN_UNAVAILABLE));

    await Promise.resolve();

    expect(invokeCount('lumen_preview_cmd')).toBe(0);
    expect(invokeCalls('lumen_preview_cmd')).toHaveLength(0);
  });

  it('有 JPG 时零请求（JPG 优先，速度优先）', async () => {
    mockInvokeCommand('lumen_preview_cmd', { previewPath: 'p.jpg', width: 1600, original: false, cached: false });

    renderHook(() =>
      useLumenPreview(
        photo('a', {
          jpg: { name: 'a.jpg', extension: 'jpg', path: 'D:/shoot/a.jpg', size: 1, mtime: 0 },
        }),
        available,
      ),
    );

    await Promise.resolve();
    expect(invokeCount('lumen_preview_cmd')).toBe(0);
  });

  it('无 raw 路径时零请求', async () => {
    mockInvokeCommand('lumen_preview_cmd', { previewPath: 'p.jpg', width: 1600, original: false, cached: false });

    renderHook(() => useLumenPreview(photo('a', { raw: undefined, status: 'JPG_ONLY' }), available));

    await Promise.resolve();
    expect(invokeCount('lumen_preview_cmd')).toBe(0);
  });

  it('有效 previewPath 经 convertFileSrc 转成 asset URL', async () => {
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'C:/cache/a-1600.jpg',
      width: 1600,
      original: false,
      cached: true,
    });

    const { result } = renderHook(() => useLumenPreview(photo('a'), available));

    await waitFor(() => expect(result.current.url).not.toBeNull());

    expect(result.current.url).toBe('asset://localhost/C:/cache/a-1600.jpg');
    expect(result.current.failed).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  it('按 rawPath + width + original=false 请求', async () => {
    mockInvokeCommand('lumen_preview_cmd', { previewPath: 'p.jpg', width: 1600, original: false, cached: false });

    renderHook(() => useLumenPreview(photo('a'), available, 2200));
    await waitFor(() => expect(invokeCount('lumen_preview_cmd')).toBe(1));

    expect(lastInvokeArgs('lumen_preview_cmd')).toMatchObject({
      filePath: 'D:/shoot/a.CR3',
      width: 2200,
      original: false,
    });
  });

  it('previewPath=null → 标记 failed 且不重试成风暴', async () => {
    mockInvokeCommand('lumen_preview_cmd', { previewPath: null, width: 1600, original: false, cached: false });

    const { result, rerender } = renderHook(({ group }: { group: PhotoGroupInfo }) =>
      useLumenPreview(group, available),
      { initialProps: { group: photo('a') } },
    );

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.url).toBeNull();

    // 反复 rerender（真实场景里光标/滚动会持续触发父组件重渲染）不应再发请求
    for (let i = 0; i < 5; i++) {
      rerender({ group: photo('a') });
      await Promise.resolve();
    }
    expect(invokeCount('lumen_preview_cmd')).toBe(1);
  });

  it('渲染失败（invoke 抛错）→ failed，且不产生未捕获异常', async () => {
    mockInvokeError('lumen_preview_cmd', new Error('sidecar crashed'));

    const onUnhandled = vi.fn();
    window.addEventListener('unhandledrejection', onUnhandled);

    const { result } = renderHook(() => useLumenPreview(photo('a'), available));

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.url).toBeNull();
    expect(result.current.loading).toBe(false);

    window.removeEventListener('unhandledrejection', onUnhandled);
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  it('同一张图最多尝试 MAX_ATTEMPTS=2 次，之后彻底静默', async () => {
    mockInvokeError('lumen_preview_cmd', new Error('sidecar crashed'));

    // width 在依赖数组里，改它就能在**不换图**的前提下强制 effect 重跑
    const { result, rerender } = renderHook(
      ({ group, width }: { group: PhotoGroupInfo; width: number }) =>
        useLumenPreview(group, available, width),
      { initialProps: { group: photo('a'), width: 1600 } },
    );

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(invokeCount('lumen_preview_cmd')).toBe(1);

    // 第二次尝试：仍允许
    rerender({ group: photo('a'), width: 1601 });
    await waitFor(() => expect(invokeCount('lumen_preview_cmd')).toBe(2));

    // 第三次：已达上限，直接标 failed，不再发请求
    rerender({ group: photo('a'), width: 1602 });
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(invokeCount('lumen_preview_cmd')).toBe(2);
  });

  it('切换照片同步作废旧 URL（防串图），不必等新预览回来', async () => {
    // 让 b 的预览挂住，才能观察到「旧 URL 被立刻清空」这个中间态
    let resolveB!: (v: unknown) => void;
    mockInvokeCommand('lumen_preview_cmd', (args) => {
      if (String(args?.filePath).includes('b.CR3')) {
        return new Promise((r) => {
          resolveB = r as (v: unknown) => void;
        });
      }
      return {
        previewPath: String(args?.filePath) + ".thumb",
        width: 1600,
        original: false,
        cached: false,
      };
    });

    const { result, rerender } = renderHook(({ group }: { group: PhotoGroupInfo }) =>
      useLumenPreview(group, available),
      { initialProps: { group: photo('a') } },
    );

    await waitFor(() => expect(result.current.url).toContain('a.CR3'));

    // 不 await act：effect 同步跑完，旧 URL 必须已经没了
    rerender({ group: photo('b') });
    expect(result.current.url).toBeNull();

    await waitFor(() => expect(resolveB).toBeDefined());
    await act(async () => {
      resolveB({ previewPath: 'b.preview', width: 1600, original: false, cached: false });
      await Promise.resolve();
    });
    expect(result.current.url).toBe('asset://localhost/b.preview');
  });

  it('卸载后迟到的响应被丢弃（不写 state、不告警）', async () => {
    let resolve!: (v: unknown) => void;
    mockInvokeCommand('lumen_preview_cmd', () => new Promise((r) => (resolve = r)));

    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = renderHook(() => useLumenPreview(photo('a'), available));

    await waitFor(() => expect(invokeCount('lumen_preview_cmd')).toBe(1));
    unmount();

    await act(async () => {
      resolve({ previewPath: 'late.jpg', width: 1600, original: false, cached: false });
      await Promise.resolve();
    });

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('retry() 清零尝试计数、复位 failed 并重新触发 lumen_preview_cmd', async () => {
    mockInvokeError('lumen_preview_cmd', new Error('sidecar crashed'));

    const { result, rerender } = renderHook(
      ({ group, width }: { group: PhotoGroupInfo; width: number }) =>
        useLumenPreview(group, available, width),
      { initialProps: { group: photo('a'), width: 1600 } },
    );

    await waitFor(() => expect(result.current.failed).toBe(true));
    rerender({ group: photo('a'), width: 1601 });
    await waitFor(() => expect(invokeCount('lumen_preview_cmd')).toBe(2));

    // 已达 MAX_ATTEMPTS 上限后，切换为成功响应并手动 retry()
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'C:/cache/a-recovered.jpg',
      width: 1601,
      original: false,
      cached: false,
    });

    act(() => {
      result.current.retry();
    });

    await waitFor(() => expect(result.current.url).toBe('asset://localhost/C:/cache/a-recovered.jpg'));
    expect(result.current.failed).toBe(false);
    expect(invokeCount('lumen_preview_cmd')).toBe(3);
  });

  it('original=true 时向 lumen_preview_cmd 传递 original: true，且 original/edited 失败计数互不干扰', async () => {
    mockInvokeCommand('lumen_preview_cmd', (args) => {
      if (args?.original === true) {
        return {
          previewPath: 'C:/cache/a-orig-1600.jpg',
          width: 1600,
          original: true,
          cached: false,
        };
      }
      return Promise.reject(new Error('edited failed'));
    });

    const { result, rerender } = renderHook(
      ({ original, width }: { original: boolean; width: number }) =>
        useLumenPreview(photo('a'), available, width, original),
      { initialProps: { original: false, width: 1600 } },
    );

    // edited 变体失败 2 次达到 MAX_ATTEMPTS
    await waitFor(() => expect(result.current.failed).toBe(true));
    rerender({ original: false, width: 1601 });
    await waitFor(() => expect(invokeCount('lumen_preview_cmd')).toBe(2));

    // 切换到 original=true：应独立计数，正常请求并拿到原片 URL
    rerender({ original: true, width: 1601 });
    await waitFor(() =>
      expect(result.current.url).toBe('asset://localhost/C:/cache/a-orig-1600.jpg'),
    );
    expect(result.current.failed).toBe(false);
    expect(lastInvokeArgs('lumen_preview_cmd')).toMatchObject({
      filePath: 'D:/shoot/a.CR3',
      width: 1601,
      original: true,
    });
  });

  it('RAW+JPG 配对在 preferRaw=true 时请求 LUMEN RAW 预览，切回 preferRaw=false 时立即清空', async () => {
    mockInvokeCommand('lumen_preview_cmd', {
      previewPath: 'C:/cache/a-raw-1600.jpg',
      width: 1600,
      original: false,
      cached: false,
    });
    const paired = photo('a', {
      status: 'COMPLETE',
      jpg: { name: 'a.jpg', extension: 'jpg', path: 'D:/shoot/a.jpg', size: 1, mtime: 0 },
    });

    const { result, rerender } = renderHook(
      ({ preferRaw }: { preferRaw: boolean }) =>
        useLumenPreview(paired, available, 1600, false, preferRaw),
      { initialProps: { preferRaw: false } },
    );

    await Promise.resolve();
    expect(invokeCount('lumen_preview_cmd')).toBe(0);
    expect(result.current.url).toBeNull();

    rerender({ preferRaw: true });
    await waitFor(() =>
      expect(result.current.url).toBe('asset://localhost/C:/cache/a-raw-1600.jpg'),
    );
    expect(invokeCount('lumen_preview_cmd')).toBe(1);

    rerender({ preferRaw: false });
    expect(result.current.url).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('以 40ms 间隔快速切过 10 张未缓存 RAW 照片：只为最后一张发 1 次 lumen_preview_cmd', async () => {
    vi.useFakeTimers();
    try {
      mockInvokeCommand('lumen_preview_cmd', (args) => ({
        previewPath: `C:/cache/${String(args?.filePath).split('/').pop()}.jpg`,
        width: 1600,
        original: false,
        cached: false,
      }));

      const groups = Array.from({ length: 10 }, (_, i) => photo(`p${i}`));
      const { result, rerender } = renderHook(
        ({ group }: { group: PhotoGroupInfo }) => useLumenPreview(group, available),
        { initialProps: { group: groups[0] } },
      );

      for (let i = 1; i < groups.length; i++) {
        act(() => {
          vi.advanceTimersByTime(40);
        });
        rerender({ group: groups[i] });
      }

      expect(invokeCount('lumen_preview_cmd')).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(LUMEN_PREVIEW_DEBOUNCE_MS);
        await Promise.resolve();
      });

      expect(invokeCount('lumen_preview_cmd')).toBe(1);
      expect(lastInvokeArgs('lumen_preview_cmd')).toMatchObject({
        filePath: 'D:/shoot/p9.CR3',
      });
      expect(result.current.url).toBe('asset://localhost/C:/cache/p9.CR3.jpg');
    } finally {
      vi.useRealTimers();
    }
  });

  it('照片 A 正在慢渲染时依次切过 B、C 并停在 D：仅 A 与 D 触发 IPC，B 与 C 在队内被丢弃', async () => {
    vi.useFakeTimers();
    try {
      const resolvers = new Map<string, (v: unknown) => void>();
      mockInvokeCommand('lumen_preview_cmd', (args) => {
        const fp = String(args?.filePath);
        return new Promise((r) => {
          resolvers.set(fp, r);
        });
      });

      const { result, rerender } = renderHook(
        ({ group }: { group: PhotoGroupInfo }) => useLumenPreview(group, available),
        { initialProps: { group: photo('A') } },
      );

      // 让 A 超过防抖并进入 in-flight
      await act(async () => {
        vi.advanceTimersByTime(LUMEN_PREVIEW_DEBOUNCE_MS);
      });
      expect(invokeCount('lumen_preview_cmd')).toBe(1);
      expect(resolvers.has('D:/shoot/A.CR3')).toBe(true);

      // A 仍在飞行中，切到 B（超过防抖进入 pendingQueue），再切到 C，再停在 D
      rerender({ group: photo('B') });
      await act(async () => {
        vi.advanceTimersByTime(LUMEN_PREVIEW_DEBOUNCE_MS);
      });
      rerender({ group: photo('C') });
      await act(async () => {
        vi.advanceTimersByTime(LUMEN_PREVIEW_DEBOUNCE_MS);
      });
      rerender({ group: photo('D') });
      await act(async () => {
        vi.advanceTimersByTime(LUMEN_PREVIEW_DEBOUNCE_MS);
      });

      // 并发上限 1：A 未完成前仍只有 1 次 IPC
      expect(invokeCount('lumen_preview_cmd')).toBe(1);

      // 完成 A → 队列只剩未被取消的 D
      await act(async () => {
        resolvers.get('D:/shoot/A.CR3')!({
          previewPath: 'C:/cache/A.jpg',
          width: 1600,
          original: false,
          cached: false,
        });
        await Promise.resolve();
      });

      expect(invokeCount('lumen_preview_cmd')).toBe(2);
      const calledPaths = invokeCalls('lumen_preview_cmd').map((c) => c.args?.filePath);
      expect(calledPaths).toEqual(['D:/shoot/A.CR3', 'D:/shoot/D.CR3']);

      await act(async () => {
        resolvers.get('D:/shoot/D.CR3')!({
          previewPath: 'C:/cache/D.jpg',
          width: 1600,
          original: false,
          cached: false,
        });
        await Promise.resolve();
      });
      expect(result.current.url).toBe('asset://localhost/C:/cache/D.jpg');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preferRaw 来回切换命中 URL 缓存（0 次额外 IPC），retry() 与编辑失效会驱逐缓存且保留 original=true', async () => {
    let seq = 0;
    mockInvokeCommand('lumen_preview_cmd', (args) => {
      seq += 1;
      const suffix = args?.original ? 'orig' : `edit-${seq}`;
      return {
        previewPath: `C:/cache/a-${suffix}.jpg`,
        width: 1600,
        original: Boolean(args?.original),
        cached: false,
      };
    });

    const paired = photo('a', {
      status: 'COMPLETE',
      jpg: { name: 'a.jpg', extension: 'jpg', path: 'D:/shoot/a.jpg', size: 1, mtime: 0 },
    });

    const { result, rerender } = renderHook(
      ({ preferRaw, original }: { preferRaw: boolean; original: boolean }) =>
        useLumenPreview(paired, available, 1600, original, preferRaw),
      { initialProps: { preferRaw: true, original: false } },
    );

    await waitFor(() => expect(result.current.url).toBe('asset://localhost/C:/cache/a-edit-1.jpg'));
    expect(invokeCount('lumen_preview_cmd')).toBe(1);

    // 切到 JPG 再切回 RAW：同步命中前端 URL 缓存，0 次额外 IPC
    rerender({ preferRaw: false, original: false });
    expect(result.current.url).toBeNull();
    rerender({ preferRaw: true, original: false });
    expect(result.current.url).toBe('asset://localhost/C:/cache/a-edit-1.jpg');
    expect(invokeCount('lumen_preview_cmd')).toBe(1);

    // 也缓存 original=true 变体
    rerender({ preferRaw: true, original: true });
    await waitFor(() => expect(result.current.url).toBe('asset://localhost/C:/cache/a-orig.jpg'));
    expect(invokeCount('lumen_preview_cmd')).toBe(2);

    // 编辑失效：只清 original=false，保留 original=true
    getSharedLumenPreviewLoader().invalidateEdited('D:/shoot/a.CR3');

    // original=true 仍命中缓存（0 次额外 IPC）
    rerender({ preferRaw: false, original: true });
    rerender({ preferRaw: true, original: true });
    expect(result.current.url).toBe('asset://localhost/C:/cache/a-orig.jpg');
    expect(invokeCount('lumen_preview_cmd')).toBe(2);

    // 切回 original=false：缓存已被失效，重新发起 IPC
    rerender({ preferRaw: true, original: false });
    await waitFor(() => expect(result.current.url).toBe('asset://localhost/C:/cache/a-edit-3.jpg'));
    expect(invokeCount('lumen_preview_cmd')).toBe(3);

    // retry() 驱逐当前缓存并立即触发新请求
    act(() => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.url).toBe('asset://localhost/C:/cache/a-edit-4.jpg'));
    expect(invokeCount('lumen_preview_cmd')).toBe(4);
  });

  it('双窗格同时挂载两个 useLumenPreview：两个窗格均顺利解析，互不饿死', async () => {
    mockInvokeCommand('lumen_preview_cmd', (args) => ({
      previewPath: `C:/cache/${String(args?.filePath).split('/').pop()}-${args?.original ? 'orig' : 'edit'}.jpg`,
      width: 1600,
      original: Boolean(args?.original),
      cached: false,
    }));

    const { result } = renderHook(() => {
      const left = useLumenPreview(photo('left'), available, 1600, false, false);
      const right = useLumenPreview(photo('right'), available, 1600, true, false);
      return { left, right };
    });

    await waitFor(() => {
      expect(result.current.left.url).toBe('asset://localhost/C:/cache/left.CR3-edit.jpg');
      expect(result.current.right.url).toBe('asset://localhost/C:/cache/right.CR3-orig.jpg');
    });
    expect(invokeCount('lumen_preview_cmd')).toBe(2);
  });
});
