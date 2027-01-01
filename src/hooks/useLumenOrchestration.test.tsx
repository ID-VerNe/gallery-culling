import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { ToastProvider } from '../components/Toast';
import { useLumenOrchestration } from './useLumenOrchestration';
import { invokeCalls, mockInvokeCommand } from '../test/setup';
import { makeGroup, rawFile } from '../test/factories';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <ToastProvider>{children}</ToastProvider>
);

describe('useLumenOrchestration —— syncRatings 目录解析', () => {
  it('defaultRawFolder 直接作为目录传给 lumen_sync_ratings_cmd，不截断末级目录名', async () => {
    mockInvokeCommand('lumen_sync_ratings_cmd', { updated: [], conflicts: [] });
    const onRescan = vi.fn();
    const { result } = renderHook(
      () =>
        useLumenOrchestration({
          available: false,
          defaultRawFolder: 'D:/shoot/RAW',
          currentGroup: makeGroup('g1', { raw: rawFile('IMG_0001', 'NEF', 'D:/other/RAW') }),
          onRescan,
          jpgFolder: 'D:/shoot/JPG',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.syncRatings('');
    });

    const calls = invokeCalls('lumen_sync_ratings_cmd');
    expect(calls).toHaveLength(1);
    expect(calls[0].args?.folder).toBe('D:/shoot/RAW');
  });

  it('显式传入 folder 参数时直接作为目录传给 lumen_sync_ratings_cmd', async () => {
    mockInvokeCommand('lumen_sync_ratings_cmd', { updated: [], conflicts: [] });
    const { result } = renderHook(
      () =>
        useLumenOrchestration({
          available: false,
          defaultRawFolder: 'D:/shoot/RAW',
          currentGroup: undefined,
          onRescan: vi.fn(),
          jpgFolder: '',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.syncRatings('E:\\photos\\2026-trip');
    });

    const calls = invokeCalls('lumen_sync_ratings_cmd');
    expect(calls).toHaveLength(1);
    expect(calls[0].args?.folder).toBe('E:\\photos\\2026-trip');
  });

  it('defaultRawFolder 为空时回退到 groupPath(currentGroup) 并仅在此时剥离文件名取父目录', async () => {
    mockInvokeCommand('lumen_sync_ratings_cmd', { updated: [], conflicts: [] });
    const { result } = renderHook(
      () =>
        useLumenOrchestration({
          available: false,
          defaultRawFolder: '',
          currentGroup: makeGroup('g1', { raw: rawFile('IMG_0001', 'NEF', 'D:/shoot/RAW') }),
          onRescan: vi.fn(),
          jpgFolder: '',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.syncRatings('');
    });

    const calls = invokeCalls('lumen_sync_ratings_cmd');
    expect(calls).toHaveLength(1);
    expect(calls[0].args?.folder).toBe('D:/shoot/RAW');
  });
});
