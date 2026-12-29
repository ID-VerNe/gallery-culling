import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useAppSettings } from './useAppSettings';
import type { AppSettings } from '../types';
import { mockInvokeCommand, mockInvokeError, invokeCount, lastInvokeArgs } from '../test/setup';

const toastApi = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
vi.mock('../components/Toast', () => ({ useToast: () => toastApi }));

const baseSettings: AppSettings = {
  defaultJpgFolder: 'D:/shoot',
  defaultRawFolder: '',
  photoshopPath: '',
  thumbnailWidth: 200,
  sortOrder: 'rating',
  sortDirection: 'desc',
  lumenEnabled: true,
  lumenCliPath: '',
  lumenExpectAi: false,
  toneAutoSave: true,
  includeSubfolders: true,
  recentFolders: [
    { jpgFolder: 'D:/old', rawFolder: 'D:/old-raw', label: 'old', lastOpenedAt: 1 },
  ],
};

describe('useAppSettings sortDirection 持久化', () => {
  it('persistSortPreference 立即落库 sortOrder/sortDirection，且不覆盖最近目录与子目录开关', async () => {
    mockInvokeCommand('get_settings_cmd', baseSettings);
    mockInvokeCommand('save_settings_cmd', true);

    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.settings).not.toBeNull());

    act(() => result.current.persistSortPreference('filename', 'desc'));
    expect(lastInvokeArgs('save_settings_cmd')).toMatchObject({
      settings: expect.objectContaining({
        sortOrder: 'filename',
        sortDirection: 'desc',
        includeSubfolders: true,
        recentFolders: baseSettings.recentFolders,
        defaultJpgFolder: 'D:/shoot',
      }),
    });
  });

  it('persistFolders 同时写入子目录开关、排序方向与最近目录', async () => {
    mockInvokeCommand('get_settings_cmd', baseSettings);
    mockInvokeCommand('save_settings_cmd', true);

    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.settings).not.toBeNull());

    act(() => result.current.persistFolders('D:/new', 'D:/new-raw', 'rating', true, 'desc'));
    expect(lastInvokeArgs('save_settings_cmd')).toMatchObject({
      settings: expect.objectContaining({
        defaultJpgFolder: 'D:/new',
        sortOrder: 'rating',
        sortDirection: 'desc',
        includeSubfolders: true,
        recentFolders: expect.arrayContaining([
          expect.objectContaining({ jpgFolder: 'D:/new' }),
        ]),
      }),
    });
  });

  it('初始设置加载完成前（settings === null）五个持久化回调均静默跳过，不调用 save_settings_cmd', async () => {
    let resolveLoad!: (value: AppSettings) => void;
    mockInvokeCommand(
      'get_settings_cmd',
      () => new Promise<AppSettings>((resolve) => { resolveLoad = resolve; }),
    );
    mockInvokeCommand('save_settings_cmd', true);

    const { result } = renderHook(() => useAppSettings());
    expect(result.current.settings).toBeNull();

    act(() => {
      result.current.persistFolders('D:/a', '', 'filename', false, 'asc');
      result.current.persistIncludeSubfolders(false);
      result.current.removeRecentFolder({ jpgFolder: 'D:/old', rawFolder: 'D:/old-raw' });
      result.current.clearRecentFolders();
      result.current.persistSortPreference('filename', 'asc');
    });

    expect(invokeCount('save_settings_cmd')).toBe(0);
    expect(result.current.settings).toBeNull();

    act(() => resolveLoad(baseSettings));
    await waitFor(() => expect(result.current.settings).not.toBeNull());
  });

  it('五个持久化回调在初始加载及多次状态更新重渲染后保持引用稳定', async () => {
    mockInvokeCommand('get_settings_cmd', baseSettings);
    mockInvokeCommand('save_settings_cmd', true);

    const { result, rerender } = renderHook(() => useAppSettings());
    const initial = {
      persistFolders: result.current.persistFolders,
      persistIncludeSubfolders: result.current.persistIncludeSubfolders,
      removeRecentFolder: result.current.removeRecentFolder,
      clearRecentFolders: result.current.clearRecentFolders,
      persistSortPreference: result.current.persistSortPreference,
    };

    await waitFor(() => expect(result.current.settings).not.toBeNull());

    act(() => {
      result.current.persistIncludeSubfolders(false);
      result.current.persistSortPreference('filename', 'asc');
    });
    rerender();

    expect(result.current.persistFolders).toBe(initial.persistFolders);
    expect(result.current.persistIncludeSubfolders).toBe(initial.persistIncludeSubfolders);
    expect(result.current.removeRecentFolder).toBe(initial.removeRecentFolder);
    expect(result.current.clearRecentFolders).toBe(initial.clearRecentFolders);
    expect(result.current.persistSortPreference).toBe(initial.persistSortPreference);
    // 同一渲染周期内连续两次更新应读到同步写入的 settingsRef.current，互不覆盖
    expect(result.current.settings).toMatchObject({
      includeSubfolders: false,
      sortOrder: 'filename',
      sortDirection: 'asc',
    });
  });

  it('save_settings_cmd 失败时各回调按各自错误前缀记录 console.error', async () => {
    mockInvokeCommand('get_settings_cmd', baseSettings);
    const saveErr = new Error('disk full');
    mockInvokeError('save_settings_cmd', saveErr);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { result } = renderHook(() => useAppSettings());
      await waitFor(() => expect(result.current.settings).not.toBeNull());

      act(() => result.current.persistFolders('D:/new', '', 'rating', true, 'desc'));
      await waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith('Failed to persist settings:', saveErr),
      );

      act(() => result.current.persistIncludeSubfolders(false));
      await waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith('Failed to persist includeSubfolders:', saveErr),
      );

      act(() =>
        result.current.removeRecentFolder({ jpgFolder: 'D:/old', rawFolder: 'D:/old-raw' }),
      );
      await waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith('Failed to persist recent folders:', saveErr),
      );

      act(() => result.current.clearRecentFolders());
      await waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith('Failed to clear recent folders:', saveErr),
      );

      act(() => result.current.persistSortPreference('filename', 'asc'));
      await waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith('Failed to persist sort preference:', saveErr),
      );
    } finally {
      errSpy.mockRestore();
    }
  });
});
