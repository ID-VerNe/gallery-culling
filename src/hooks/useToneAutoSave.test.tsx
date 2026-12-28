import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useToneAutoSave } from './useToneAutoSave';
import { invokeCalls, mockInvokeCommand, mockInvokeError } from '../test/setup';
import { makeGroup } from '../test/factories';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { PhotoGroupInfo } from '../types';

const toneReportOk = {
  xmpWritten: true,
  lumenApplied: true,
  projectPath: 'D:/shoot/IMG_0001.lumen',
  warnings: [],
};

describe('useToneAutoSave —— 错误传播、并发手动保存排队与按图隔离', () => {
  it('手动保存（saveToneNow）遇到 apply_tone_cmd 拒绝时必须 reject', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockInvokeError('apply_tone_cmd', new Error('磁盘只读'));
      const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
      const { result } = renderHook(() =>
        useToneAutoSave({
          currentGroup: g1,
          onGroupsPatched: vi.fn(),
        }),
      );

      await expect(
        act(async () => {
          await result.current.saveToneNow({
            groupId: 'g1',
            path: 'D:/shoot/JPG/IMG_0001.jpg',
            tone: { ...DEFAULT_TONE, exposure: 1.0 },
          });
        }),
      ).rejects.toThrow('磁盘只读');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('手动保存遇到部分同步警告（XMP 写入但 LUMEN 未同步）时必须 reject，且不误清分歧标记', async () => {
    mockInvokeCommand('apply_tone_cmd', {
      xmpWritten: true,
      lumenApplied: false,
      projectPath: null,
      warnings: ['引擎超时'],
    });
    const onPersistSuccess = vi.fn();
    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    const { result } = renderHook(() =>
      useToneAutoSave({
        currentGroup: g1,
        onPersistSuccess,
        onGroupsPatched: vi.fn(),
      }),
    );

    await expect(
      act(async () => {
        await result.current.saveToneNow({
          groupId: 'g1',
          path: 'D:/shoot/JPG/IMG_0001.jpg',
          tone: { ...DEFAULT_TONE, exposure: 0.5 },
        });
      }),
    ).rejects.toThrow(/LUMEN RAW 未同步：引擎超时/);
    expect(onPersistSuccess).not.toHaveBeenCalled();
  });

  it('自动保存写盘飞行中触发手动保存：排队等待并写入最新值，按真实结果 resolve/reject', async () => {
    const resolvers: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    mockInvokeCommand(
      'apply_tone_cmd',
      () =>
        new Promise((resolve, reject) => {
          resolvers.push({ resolve, reject });
        }),
    );
    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    const { result } = renderHook(() =>
      useToneAutoSave({
        currentGroup: g1,
        onGroupsPatched: vi.fn(),
      }),
    );

    // 启动一次飞行中的自动保存
    act(() => {
      result.current.scheduleAutoSave({
        groupId: 'g1',
        path: 'D:/shoot/JPG/IMG_0001.jpg',
        tone: { ...DEFAULT_TONE, exposure: 0.4 },
      });
      result.current.flushAutoSave();
    });
    expect(invokeCalls('apply_tone_cmd')).toHaveLength(1);

    // 自动保存尚未完成时触发手动保存（带更新的 exposure: 1.5）
    let manualSettled = false;
    let manualError: unknown = null;
    let manualPromise!: Promise<void>;
    act(() => {
      manualPromise = result.current
        .saveToneNow({
          groupId: 'g1',
          path: 'D:/shoot/JPG/IMG_0001.jpg',
          tone: { ...DEFAULT_TONE, exposure: 1.5 },
        })
        .then(
          () => {
            manualSettled = true;
          },
          (err) => {
            manualSettled = true;
            manualError = err;
          },
        );
    });

    // 不得提前 resolve
    await Promise.resolve();
    expect(manualSettled).toBe(false);
    expect(invokeCalls('apply_tone_cmd')).toHaveLength(1);

    // 第一次自动保存落地 -> 自动拉起排队的手动保存
    await act(async () => {
      resolvers[0].resolve(toneReportOk);
      await Promise.resolve();
    });
    expect(invokeCalls('apply_tone_cmd')).toHaveLength(2);
    expect(invokeCalls('apply_tone_cmd')[1].args?.tone).toMatchObject({ exposure: 1.5 });
    expect(manualSettled).toBe(false);

    // 手动保存写入失败 -> manualPromise 必须随之 reject
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(async () => {
        resolvers[1].reject(new Error('权限不足'));
        await manualPromise;
      });
      expect(manualSettled).toBe(true);
      expect(manualError).toBeInstanceOf(Error);
      expect((manualError as Error).message).toContain('权限不足');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('scheduleAutoSave 仅在 job 属于当前照片时更新 autoSaveStatus，且保留多张照片的待写任务', async () => {
    mockInvokeCommand('apply_tone_cmd', toneReportOk);
    const g2 = makeGroup('g2', { baseName: 'IMG_0002' });
    const { result } = renderHook(
      ({ currentGroup }: { currentGroup: PhotoGroupInfo }) =>
        useToneAutoSave({
          currentGroup,
          onGroupsPatched: vi.fn(),
        }),
      { initialProps: { currentGroup: g2 } },
    );

    // 对非当前照片 g1 调度自动保存：不得把 g2 的 autoSaveStatus 改成 saving
    act(() => {
      result.current.scheduleAutoSave({
        groupId: 'g1',
        path: 'D:/shoot/JPG/IMG_0001.jpg',
        tone: { ...DEFAULT_TONE, exposure: 0.7 },
      });
    });
    expect(result.current.autoSaveStatus).toBe('idle');

    // 再对 g2 调度自动保存：两者均保留在待写 Map 中，flush 时两张都落盘
    act(() => {
      result.current.scheduleAutoSave({
        groupId: 'g2',
        path: 'D:/shoot/JPG/IMG_0002.jpg',
        tone: { ...DEFAULT_TONE, exposure: 0.9 },
      });
    });
    expect(result.current.autoSaveStatus).toBe('saving');

    await act(async () => {
      result.current.flushAutoSave();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokeCalls('apply_tone_cmd').map((c) => c.args?.filePath)).toEqual([
      'D:/shoot/JPG/IMG_0001.jpg',
      'D:/shoot/JPG/IMG_0002.jpg',
    ]);
  });
});
