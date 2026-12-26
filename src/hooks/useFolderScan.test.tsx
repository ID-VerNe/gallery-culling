/**
 * #66「选一个目录就够了」的前端判定表。
 *
 * 锁三件事：
 * 1. probe 的四种模式如何映射到 JPG / RAW 两个源（空目录绝不清空用户已有路径）；
 * 2. 手动编辑任一输入框会清掉「自动识别」标记（不能让标记与手填配置自相矛盾）；
 * 3. 扫描结果会反填识别状态 —— 手填路径也能看到「这次到底扫到了什么」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { open } from '@tauri-apps/plugin-dialog';
import { useFolderScan } from './useFolderScan';
import { invokeCount, lastInvokeArgs, mockInvokeCommand } from '../test/setup';
import { makeFile, makeGroup } from '../test/factories';
import type { FolderProbe } from '../types';

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(async () => null),
  save: vi.fn(async () => null),
  message: vi.fn(async () => undefined),
  confirm: vi.fn(async () => false),
}));

const opts = () => ({
  onScanned: vi.fn(),
  persistFolders: vi.fn(),
});

const chooseFolder = (path: string) => {
  vi.mocked(open).mockResolvedValueOnce(path);
};

const probe = (mode: FolderProbe['mode'], extra: Partial<FolderProbe> = {}): FolderProbe => ({
  mode,
  jpgCount: mode === 'jpg_only' || mode === 'mixed' ? 12 : 0,
  rawCount: mode === 'raw_only' || mode === 'mixed' ? 4 : 0,
  subdirCount: 0,
  ...extra,
});

const file = (name: string) => makeFile(name, { size: 1, mtime: 1 });

const group = (id: string, status: 'COMPLETE' | 'JPG_ONLY' | 'RAW_ONLY') =>
  makeGroup(id, {
    status,
    ...(status !== 'RAW_ONLY' ? { jpg: file(`${id}.jpg`) } : { jpg: undefined }),
    ...(status !== 'JPG_ONLY' ? { raw: file(`${id}.nef`) } : {}),
  });

afterEach(() => {
  vi.mocked(open).mockReset();
  vi.mocked(open).mockResolvedValue(null);
});

describe('useFolderScan —— 单目录自动识别', () => {
  it('混合目录：两个源都填同一路径', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', probe('mixed'));
    chooseFolder('D:/shoot');
    const { result } = renderHook(() => useFolderScan(o));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });

    expect(result.current.jpgFolder).toBe('D:/shoot');
    expect(result.current.rawFolder).toBe('D:/shoot');
    expect(result.current.folderDetection).toMatchObject({ mode: 'mixed', jpgCount: 12, rawCount: 4 });
  });

  it('纯 JPG 目录：只看 JPG，RAW 保持为空', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', probe('jpg_only'));
    chooseFolder('D:/shoot/jpg');
    const { result } = renderHook(() => useFolderScan(o));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });

    expect(result.current.jpgFolder).toBe('D:/shoot/jpg');
    expect(result.current.rawFolder).toBe('');
    expect(result.current.folderDetection?.mode).toBe('jpg_only');
  });

  it('纯 RAW 目录：同一路径同时填入两个源', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', probe('raw_only'));
    chooseFolder('D:/shoot/raw');
    const { result } = renderHook(() => useFolderScan(o));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });

    expect(result.current.jpgFolder).toBe('D:/shoot/raw');
    expect(result.current.rawFolder).toBe('D:/shoot/raw');
    expect(result.current.folderDetection?.mode).toBe('raw_only');
  });

  it('空目录：不改动已有路径，只把「空目录」标出来', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', probe('empty'));
    chooseFolder('D:/empty');

    const { result } = renderHook(() => useFolderScan(o));
    act(() => result.current.setJpgFolder('D:/kept'));
    act(() => result.current.setRawFolder('D:/kept/raw'));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });

    expect(result.current.jpgFolder).toBe('D:/kept');
    expect(result.current.rawFolder).toBe('D:/kept/raw');
    expect(result.current.folderDetection?.mode).toBe('empty');
  });

  it('识别失败（目录不存在/无权限）时路径不变，也不留下假的识别标记', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', () => {
      throw new Error('RAW 文件夹不存在');
    });
    chooseFolder('D:/missing');

    const { result } = renderHook(() => useFolderScan(o));
    act(() => result.current.setJpgFolder('D:/kept'));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });

    expect(result.current.jpgFolder).toBe('D:/kept');
    expect(result.current.folderDetection).toBeNull();
  });

  it('手动编辑任一输入框会清掉自动识别标记', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', probe('mixed'));
    chooseFolder('D:/shoot');
    const { result } = renderHook(() => useFolderScan(o));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });
    expect(result.current.folderDetection).not.toBeNull();

    act(() => result.current.handleJpgFolderChange('D:/manual/jpg'));
    expect(result.current.folderDetection).toBeNull();

    act(() => result.current.handleRawFolderChange('D:/manual/raw'));
    expect(result.current.folderDetection).toBeNull();
  });

  it('用输入框内的浏览按钮换目录也会清掉自动识别标记', async () => {
    const o = opts();
    mockInvokeCommand('probe_folder_cmd', probe('mixed'));
    chooseFolder('D:/shoot');
    const { result } = renderHook(() => useFolderScan(o));

    await act(async () => {
      await result.current.handleBrowseAuto();
    });
    expect(result.current.folderDetection).not.toBeNull();

    chooseFolder('D:/other');
    await act(async () => {
      await result.current.handleBrowseJpg();
    });

    expect(result.current.jpgFolder).toBe('D:/other');
    expect(result.current.folderDetection).toBeNull();
  });

  it('扫描结果反填识别状态：混合目录即使手填也能看到 JPG/RAW 两侧', async () => {
    const o = opts();
    mockInvokeCommand('scan_folders_cmd', {
      groups: [group('A', 'COMPLETE'), group('B', 'JPG_ONLY'), group('C', 'RAW_ONLY')],
      totalCount: 3,
      jpgFolder: 'D:/shoot',
      rawFolder: '',
      isViewerMode: false,
    });
    mockInvokeCommand('load_session_cmd', null);

    const { result } = renderHook(() => useFolderScan(o));
    act(() => result.current.setJpgFolder('D:/shoot'));

    await act(async () => {
      await result.current.handleScan();
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.folderDetection).toMatchObject({ mode: 'mixed', jpgCount: 2, rawCount: 2 });
  });

  it('初次扫描按当前 sortOrder 与 sortDirection 排序，修改排序状态不触发重新扫描', async () => {
    const o = opts();
    mockInvokeCommand('scan_folders_cmd', {
      groups: [
        makeGroup('a', { baseName: 'A', exif: { cameraModel: 'Sony A7R V' } }),
        makeGroup('b', { baseName: 'B', exif: { cameraModel: 'Canon R5' } }),
        makeGroup('c', { baseName: 'C', exif: undefined }),
      ],
      totalCount: 3,
      jpgFolder: 'D:/shoot',
      rawFolder: '',
      isViewerMode: false,
    });
    mockInvokeCommand('load_session_cmd', null);

    const { result } = renderHook(() => useFolderScan(o));
    act(() => {
      result.current.setJpgFolder('D:/shoot');
      result.current.setSortOrder('camera_model');
      result.current.setSortDirection('desc');
    });

    // 修改 sortOrder / sortDirection 不应自动触发 scan_folders_cmd
    expect(invokeCount('scan_folders_cmd')).toBe(0);

    await act(async () => {
      await result.current.handleScan();
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(invokeCount('scan_folders_cmd')).toBe(1);
    const scannedGroups = o.onScanned.mock.calls[0][0] as Array<{ baseName: string }>;
    // camera_model desc：Sony -> Canon -> 缺失在末尾
    expect(scannedGroups.map((g) => g.baseName)).toEqual(['A', 'B', 'C']);

    // 扫描后再修改 sortOrder / sortDirection 依然零重扫
    act(() => {
      result.current.setSortOrder('flag');
      result.current.setSortDirection('asc');
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(invokeCount('scan_folders_cmd')).toBe(1);
  });

  it('切换包含子目录开关会立即持久化，并将 recursive=true 透传给 probe 与 scan', async () => {
    const persistIncludeSubfolders = vi.fn();
    const o = { ...opts(), persistIncludeSubfolders };
    mockInvokeCommand('probe_folder_cmd', probe('mixed', { subdirCount: 3 }));
    mockInvokeCommand('scan_folders_cmd', {
      groups: [
        makeGroup('Day1/CardA/DSC00001', {
          baseName: 'DSC00001',
          relativeDir: 'Day1/CardA',
          status: 'COMPLETE',
          jpg: file('DSC00001.jpg'),
          raw: file('DSC00001.arw'),
        }),
      ],
      totalCount: 1,
      jpgFolder: 'D:/2026-Wedding',
      rawFolder: 'D:/2026-Wedding',
      isViewerMode: false,
    });
    mockInvokeCommand('load_session_cmd', null);

    const { result } = renderHook(() => useFolderScan(o));
    expect(result.current.includeSubfolders).toBe(false);

    act(() => result.current.handleToggleIncludeSubfolders());
    expect(result.current.includeSubfolders).toBe(true);
    expect(persistIncludeSubfolders).toHaveBeenCalledWith(true);

    chooseFolder('D:/2026-Wedding');
    await act(async () => {
      await result.current.handleBrowseAuto();
    });
    expect(lastInvokeArgs('probe_folder_cmd')).toMatchObject({
      folder: 'D:/2026-Wedding',
      recursive: true,
    });

    await act(async () => {
      await result.current.handleScan();
    });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(lastInvokeArgs('scan_folders_cmd')).toMatchObject({
      jpgFolder: 'D:/2026-Wedding',
      recursive: true,
    });
    expect(result.current.folderDetection?.subdirCount).toBe(1);
    expect(o.persistFolders).toHaveBeenCalledWith(
      'D:/2026-Wedding',
      'D:/2026-Wedding',
      'time_filename',
      true,
      'asc',
    );
  });
});
