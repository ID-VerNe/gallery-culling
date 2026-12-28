/**
 * issue #106：外部打开的静默回落必须可见。
 * - 后端 `open_in_photoshop_cmd` 路径缺失时返回 false（走了默认程序）。
 * - 前端 `openInPhotoshop` 抛错时回落默认程序成功也要 toast。
 * 两条都走 toast，测到才算锁住；改回 `console.warn` 静默必红。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { mockInvokeCommand, mockInvokeError } from '../test/setup';
import { useExternalApps } from './useExternalApps';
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

const setup = () =>
  renderHook(() =>
    useExternalApps({
      currentGroup: group,
      photoshopPath: 'C:/Program Files/Adobe/Adobe Photoshop 2026/Photoshop.exe',
      onGroupPatched: () => {},
    }),
  );

beforeEach(() => {
  toastCalls.length = 0;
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

    const { result } = renderHook(() =>
      useExternalApps({
        currentGroup: g1,
        selectedIds: new Set(['g1', 'g2']),
        visibleGroups: [g1, g2],
        externalEditors: [
          { id: 'c1', name: 'Capture One', path: 'C:/C1/CaptureOne.exe', isDefault: true },
        ],
        onGroupPatched: vi.fn(),
      }),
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
