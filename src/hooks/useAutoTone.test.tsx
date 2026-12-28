import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAutoTone } from './useAutoTone';
import { mockInvokeCommand } from '../test/setup';
import { makeGroup, rawFile } from '../test/factories';
import type { PhotoGroupInfo } from '../types';

describe('useAutoTone —— 切图后丢弃迟到的自动调色结果', () => {
  it('LUMEN 预览采样飞行中切图：丢弃迟到结果，不触发新照片的 onUserToneChange', async () => {
    let resolvePreview!: (v: { previewPath: string }) => void;
    mockInvokeCommand(
      'lumen_preview_cmd',
      () =>
        new Promise((r) => {
          resolvePreview = r;
        }),
    );

    const g1 = makeGroup('g1', {
      status: 'RAW_ONLY',
      raw: rawFile('IMG_0001'),
      jpg: undefined,
    });
    const g2 = makeGroup('g2', {
      status: 'RAW_ONLY',
      raw: rawFile('IMG_0002'),
      jpg: undefined,
    });
    const onUserToneChange = vi.fn();

    const { result, rerender } = renderHook(
      ({ currentGroup }: { currentGroup: PhotoGroupInfo }) =>
        useAutoTone({
          currentGroup,
          viewMode: 'single',
          lumenAvailable: true,
          onUserToneChange,
        }),
      { initialProps: { currentGroup: g1 } },
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleAutoTone();
    });
    expect(result.current.isAutoToning).toBe(true);

    // 预览尚未返回即切到 g2：spinner 立即复位
    rerender({ currentGroup: g2 });
    expect(result.current.isAutoToning).toBe(false);

    // 旧照片的预览返回：必须被静默丢弃
    await act(async () => {
      resolvePreview({ previewPath: 'D:/cache/IMG_0001_preview.jpg' });
      await pending;
    });
    expect(onUserToneChange).not.toHaveBeenCalled();
    expect(result.current.isAutoToning).toBe(false);
  });
});
