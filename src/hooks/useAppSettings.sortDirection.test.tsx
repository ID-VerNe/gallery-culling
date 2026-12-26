import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useAppSettings } from './useAppSettings';
import type { AppSettings } from '../types';
import { mockInvokeCommand, lastInvokeArgs } from '../test/setup';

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
});
