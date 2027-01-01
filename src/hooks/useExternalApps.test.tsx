/**
 * issue #106：外部打开的静默回落必须可见。
 * - 后端 `open_in_photoshop_cmd` 路径缺失时返回 false（走了默认程序）。
 * - 前端 `openInPhotoshop` 抛错时回落默认程序成功也要 toast。
 * 两条都走 toast，测到才算锁住；改回 `console.warn` 静默必红。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { invokeCount, mockInvokeCommand, mockInvokeError } from '../test/setup';
import { useExternalApps } from './useExternalApps';
import { TaskMutexProvider, useTaskMutex, type TaskMutexApi } from './useTaskMutex';
import type { PhotoGroupInfo } from '../types';
import { makeGroup, makeFile } from '../test/factories';

const { toastApi, toastCalls } = vi.hoisted(() => {
  const calls: { kind: 'success' | 'error' | 'info'; message: string }[] = [];
  const push =
    (kind: 'success' | 'error' | 'info') => (message: string) => {
      calls.push({ kind, message });
    };
  return {
    toastCalls: calls,
    toastApi: { success: push('success'), error: push('error'), info: push('info') },
  };
});

vi.mock('../components/Toast', () => ({ useToast: () => toastApi }));

const group = makeGroup('g1', {
  baseName: 'DSC00001',
  raw: makeFile('D:/shoot/RAW/DSC00001.ARW', { extension: 'ARW', size: 1, mtime: 1 }),
  jpg: makeFile('D:/shoot/JPG/DSC00001.JPG', { extension: 'JPG', size: 1, mtime: 1 }),
  status: 'COMPLETE',
});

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

const setup = () =>
  renderHook(
    () =>
      useExternalApps({
        currentGroup: group,
        photoshopPath: 'C:/Program Files/Adobe/Adobe Photoshop 2026/Photoshop.exe',
        onGroupPatched: () => {},
      }),
    { wrapper },
  );

beforeEach(() => {
  toastCalls.length = 0;
  mutexRef = null;
});

describe('useExternalApps —— 回落必须可见 (issue #106)', () => {
  it('后端回落(false)时 toast 提示已改用默认程序带设置指引', async () => {
    mockInvokeCommand('open_in_photoshop_cmd', false);
    const { result } = setup();
    await act(async () => {
      await result.current.openExternal();
    });
    expect(toastCalls.some((c) => c.message.includes('默认程序'))).toBe(true);
    expect(toastCalls.some((c) => c.message.includes('Photoshop 路径'))).toBe(true);
  });

  it('PS 启动失败回落成功时同样要 toast（而非仅 console.warn）', async () => {
    mockInvokeError('open_in_photoshop_cmd', new Error('启动 Photoshop 失败'));
    mockInvokeCommand('open_in_default_app_cmd', true);
    const { result } = setup();
    await act(async () => {
      await result.current.openExternal();
    });
    expect(toastCalls.some((c) => c.message.includes('默认程序'))).toBe(true);
  });

  it('PS 直连成功时不走回落 toast', async () => {
    mockInvokeCommand('open_in_photoshop_cmd', true);
    const { result } = setup();
    await act(async () => {
      await result.current.openExternal();
    });
    expect(toastCalls.some((c) => c.message.includes('默认程序'))).toBe(false);
  });
});

/**
 * issue #225：Luminar 进程能启动但自身 FailFast 崩溃时，toast 必须
 * 保留退出码诊断（0x80131623），并给出可执行下一步；不能再甩锅
 * 「未安装 / 未允许 Photoshop 插件」。
 */
describe('useExternalApps —— Luminar 失败诊断 (issue #225)', () => {
  it('0x80131623 FailFast 透传到 toast，并给出事件查看器指引', async () => {
    mockInvokeError(
      'open_in_luminar_roundtrip_cmd',
      new Error(
        'Luminar AI 自身异常终止（.NET FailFast，Exit Code: -2146232797 / 0x80131623）',
      ),
    );
    const { result } = setup();
    await act(async () => {
      await result.current.openLuminar();
    });
    const error = toastCalls.find((c) => c.kind === 'error');
    expect(error?.message).toContain('0x80131623');
    expect(error?.message).toContain('事件查看器');
    expect(error?.message).not.toContain('请确认 Luminar AI 已安装');
  });
});

describe('useExternalApps —— 多编辑器、批量发送、文件管理器定位与复制路径', () => {
  it('多选 >1 张时将所有选中路径批量发送给指定或默认编辑器', async () => {
    const received: unknown[] = [];
    mockInvokeCommand('open_in_photoshop_cmd', (args) => {
      received.push(args);
      return true;
    });

    const g1: PhotoGroupInfo = {
      id: 'g1',
      baseName: 'IMG_001',
      status: 'JPG_ONLY',
      jpg: { name: 'IMG_001.JPG', extension: 'JPG', path: 'D:/JPG/IMG_001.JPG', size: 100, mtime: 1 },
      rating: 0,
      flag: 'none',
      label: '',
      hasXmp: false,
      retouched: false,
    };
    const g2: PhotoGroupInfo = {
      id: 'g2',
      baseName: 'IMG_002',
      status: 'JPG_ONLY',
      jpg: { name: 'IMG_002.JPG', extension: 'JPG', path: 'D:/JPG/IMG_002.JPG', size: 100, mtime: 1 },
      rating: 0,
      flag: 'none',
      label: '',
      hasXmp: false,
      retouched: false,
    };

    const { result } = renderHook(
      () =>
        useExternalApps({
          currentGroup: g1,
          selectedIds: new Set(['g1', 'g2']),
          visibleGroups: [g1, g2],
          externalEditors: [
            { id: 'c1', name: 'Capture One', path: 'C:/C1/CaptureOne.exe', isDefault: true },
          ],
          onGroupPatched: vi.fn(),
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.openExternal();
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      filePaths: ['D:/JPG/IMG_001.JPG', 'D:/JPG/IMG_002.JPG'],
      editorPath: 'C:/C1/CaptureOne.exe',
    });
  });

  it('revealInFileManager 调用 reveal_in_file_manager_cmd 并在失败时提示 toast', async () => {
    const calls: unknown[] = [];
    mockInvokeCommand('reveal_in_file_manager_cmd', (args) => {
      calls.push(args);
      return true;
    });
    const { result } = setup();
    await act(async () => {
      await result.current.revealInFileManager();
    });
    expect(calls).toHaveLength(1);

    mockInvokeError('reveal_in_file_manager_cmd', new Error('file missing'));
    await act(async () => {
      await result.current.revealInFileManager();
    });
    expect(toastCalls.some((c) => c.kind === 'error' && c.message.includes('file missing'))).toBe(
      true,
    );
  });

  it('copyFilePaths 将当前或批量文件路径写入剪贴板并提示成功', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const { result } = setup();
    await act(async () => {
      await result.current.copyFilePaths();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(toastCalls.some((c) => c.kind === 'success' && c.message.includes('已复制文件路径'))).toBe(
      true,
    );
  });
});

describe('useExternalApps —— Luminar 往返防重入、互斥与导航守卫', () => {
  const groupB = makeGroup('g2', {
    baseName: 'DSC00002',
    raw: makeFile('D:/shoot/RAW/DSC00002.ARW', { extension: 'ARW', size: 1, mtime: 1 }),
    jpg: makeFile('D:/shoot/JPG/DSC00002.JPG', { extension: 'JPG', size: 1, mtime: 1 }),
    status: 'COMPLETE',
  });

  it('快速连点 openLuminar 只发起一次往返，运行期间阻塞 scan/export 并在 finally 释放（成功与失败）', async () => {
    let resolveFirst!: (val: string) => void;
    mockInvokeCommand(
      'open_in_luminar_roundtrip_cmd',
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const onGroupPatched = vi.fn();
    const { result } = renderHook(
      () =>
        useExternalApps({
          currentGroup: group,
          allGroups: [group, groupB],
          currentFolder: 'D:/shoot/JPG',
          onGroupPatched,
        }),
      { wrapper },
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.openLuminar();
      p2 = result.current.openLuminar();
    });

    // 仅调用一次 IPC，且互斥表已阻塞 scan 与 export
    expect(invokeCount('open_in_luminar_roundtrip_cmd')).toBe(1);
    expect(mutexRef!.canStart('scan')).toBe(false);
    expect(mutexRef!.canStart('export')).toBe(false);
    expect(mutexRef!.blockReason('scan')).toBe('正在外部编辑，暂时不能扫描照片。');

    await act(async () => {
      resolveFirst('D:/shoot/JPG/DSC00001_edited.tif');
      await Promise.all([p1, p2]);
    });

    expect(mutexRef!.canStart('scan')).toBe(true);
    expect(mutexRef!.canStart('export')).toBe(true);
    expect(result.current.isLuminarRunning).toBe(false);
    expect(onGroupPatched).toHaveBeenCalledWith('g1', expect.objectContaining({ edited: expect.any(Object) }));
    expect(result.current.viewMode).toBe('before_after');

    // 失败路径同样释放互斥锁
    mockInvokeError('open_in_luminar_roundtrip_cmd', new Error('boom'));
    await act(async () => {
      await result.current.openLuminar();
    });
    expect(mutexRef!.canStart('scan')).toBe(true);
    expect(result.current.isLuminarRunning).toBe(false);
  });

  it('往返期间切换到同目录另一张照片时，仍回写原组但不强切 before_after 视图', async () => {
    let resolveRoundtrip!: (val: string) => void;
    mockInvokeCommand(
      'open_in_luminar_roundtrip_cmd',
      () =>
        new Promise<string>((resolve) => {
          resolveRoundtrip = resolve;
        }),
    );

    const onGroupPatched = vi.fn();
    const { result, rerender } = renderHook(
      ({ currentGroup, allGroups, currentFolder }) =>
        useExternalApps({
          currentGroup,
          allGroups,
          currentFolder,
          onGroupPatched,
        }),
      {
        wrapper,
        initialProps: {
          currentGroup: group,
          allGroups: [group, groupB],
          currentFolder: 'D:/shoot/JPG',
        },
      },
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.openLuminar();
    });

    // 用户在精修期间切换到照片 B（仍在同一目录）
    rerender({
      currentGroup: groupB,
      allGroups: [group, groupB],
      currentFolder: 'D:/shoot/JPG',
    });

    await act(async () => {
      resolveRoundtrip('D:/shoot/JPG/DSC00001_edited.tif');
      await pending;
    });

    expect(onGroupPatched).toHaveBeenCalledWith('g1', expect.objectContaining({ edited: expect.any(Object) }));
    expect(result.current.viewMode).toBe('single');
    expect(toastCalls.some((c) => c.kind === 'info' && c.message.includes('DSC00001'))).toBe(true);
  });

  it('往返期间切换到其他目录时，不回写已离开的分组也不切换视图', async () => {
    let resolveRoundtrip!: (val: string) => void;
    mockInvokeCommand(
      'open_in_luminar_roundtrip_cmd',
      () =>
        new Promise<string>((resolve) => {
          resolveRoundtrip = resolve;
        }),
    );

    const onGroupPatched = vi.fn();
    const { result, rerender } = renderHook(
      ({ currentGroup, allGroups, currentFolder }) =>
        useExternalApps({
          currentGroup,
          allGroups,
          currentFolder,
          onGroupPatched,
        }),
      {
        wrapper,
        initialProps: {
          currentGroup: group,
          allGroups: [group],
          currentFolder: 'D:/shoot/JPG',
        },
      },
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.openLuminar();
    });

    // 用户切换到另一个文件夹
    rerender({
      currentGroup: groupB,
      allGroups: [groupB],
      currentFolder: 'D:/other/JPG',
    });

    await act(async () => {
      resolveRoundtrip('D:/shoot/JPG/DSC00001_edited.tif');
      await pending;
    });

    expect(onGroupPatched).not.toHaveBeenCalled();
    expect(result.current.viewMode).toBe('single');
  });
});
