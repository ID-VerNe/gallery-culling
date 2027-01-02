import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { ToastProvider } from '../components/Toast';
import { useLumenToneActions, TONE_STATE_DEBOUNCE_MS } from './useLumenToneActions';
import { invokeCalls, invokeCount, mockInvokeCommand, mockInvokeError } from '../test/setup';
import { makeGroup } from '../test/factories';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { PhotoGroupInfo, ToneAdjustments } from '../types';

describe('useLumenToneActions —— 蒙版错误透传、中文化 toast 与切图守卫', () => {
  it('套用 sky 蒙版成功时 toast 显示中文「天空」而非英文 sky', async () => {
    mockInvokeCommand('lumen_apply_mask_cmd', {
      masks: [{ index: 0, name: 'sky', kind: 'sky' }],
      elapsedMs: 1200,
    });
    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    const onMasksLoaded = vi.fn();
    let applyMask!: (region: string, dehaze: number) => Promise<void>;

    function Harness() {
      const actions = useLumenToneActions({
        currentGroup: g1,
        showTonalPanel: false,
        lumenCapsAiMasks: true,
        toneMap: {},
        onToneChange: vi.fn(),
        onGroupsPatched: vi.fn(),
        onMasksLoaded,
        onDivergentChange: vi.fn(),
      });
      applyMask = actions.handleApplyLumenMask;
      return null;
    }

    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    await act(async () => {
      await applyMask('sky', 60);
    });

    expect(onMasksLoaded).toHaveBeenCalledWith([{ index: 0, name: 'sky', kind: 'sky' }]);
    expect(await screen.findByText(/已套用「天空」蒙版/)).toBeInTheDocument();
  });

  it('AI 蒙版失败时必须重新抛出错误，让上层 useAiMask 保持弹窗打开并展示 maskError', async () => {
    mockInvokeError('lumen_apply_mask_cmd', new Error('未检测到天空区域'));
    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    let applyMask!: (region: string, dehaze: number) => Promise<void>;

    function Harness() {
      const actions = useLumenToneActions({
        currentGroup: g1,
        showTonalPanel: false,
        lumenCapsAiMasks: true,
        toneMap: {},
        onToneChange: vi.fn(),
        onGroupsPatched: vi.fn(),
        onMasksLoaded: vi.fn(),
        onDivergentChange: vi.fn(),
      });
      applyMask = actions.handleApplyLumenMask;
      return null;
    }

    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    await expect(
      act(async () => {
        await applyMask('sky', 60);
      }),
    ).rejects.toThrow('未检测到天空区域');
  });

  it('预设与蒙版飞行中切图：仍更新原照片磁盘基线，但丢弃对新照片的 UI 回调', async () => {
    let resolvePreset!: () => void;
    let resolveMask!: (v: unknown) => void;
    mockInvokeCommand(
      'lumen_apply_preset_cmd',
      () => new Promise<void>((r) => (resolvePreset = r)),
    );
    mockInvokeCommand('get_tone_state_cmd', {
      tone: { ...DEFAULT_TONE, exposure: 1.1 },
      xmpTone: { ...DEFAULT_TONE, exposure: 1.1 },
      lumenTone: { ...DEFAULT_TONE, exposure: 1.1 },
      divergent: true,
      lumenAvailable: true,
    });
    mockInvokeCommand(
      'lumen_apply_mask_cmd',
      () => new Promise((r) => (resolveMask = r)),
    );

    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    const g2 = makeGroup('g2', { baseName: 'IMG_0002' });
    const onToneChange = vi.fn<(t: ToneAdjustments) => void>();
    const onGroupsPatched = vi.fn();
    const onMasksLoaded = vi.fn();
    const onDivergentChange = vi.fn();

    let applyPreset!: (name: string) => Promise<boolean>;
    let applyMask!: (region: string, dehaze: number) => Promise<void>;

    function Harness({ group }: { group: PhotoGroupInfo }) {
      const actions = useLumenToneActions({
        currentGroup: group,
        showTonalPanel: false,
        lumenCapsAiMasks: true,
        toneMap: {},
        onToneChange,
        onGroupsPatched,
        onMasksLoaded,
        onDivergentChange,
      });
      applyPreset = actions.handleApplyLumenPreset;
      applyMask = actions.handleApplyLumenMask;
      return null;
    }

    const view = render(
      <ToastProvider>
        <Harness group={g1} />
      </ToastProvider>,
    );

    // 清空初始 effect 的调用记录
    onDivergentChange.mockClear();
    onMasksLoaded.mockClear();

    let presetPromise!: Promise<boolean>;
    let maskPromise!: Promise<void>;
    act(() => {
      presetPromise = applyPreset('Portra Warm');
      maskPromise = applyMask('sky', 50);
    });

    // 切到 g2
    view.rerender(
      <ToastProvider>
        <Harness group={g2} />
      </ToastProvider>,
    );
    onDivergentChange.mockClear();
    onMasksLoaded.mockClear();

    await act(async () => {
      resolvePreset();
      resolveMask({ masks: [{ index: 0, name: 'sky', kind: 'sky' }], elapsedMs: 500 });
      await presetPromise;
      await maskPromise;
    });

    // 原照片的磁盘基线必须仍然更新
    expect(onGroupsPatched).toHaveBeenCalledWith('g1', {
      tone: { ...DEFAULT_TONE, exposure: 1.1 },
    });
    // 但新照片的滑杆、分歧标记与蒙版列表不得被旧结果污染
    expect(onToneChange).not.toHaveBeenCalled();
    expect(onDivergentChange).not.toHaveBeenCalled();
    expect(onMasksLoaded).not.toHaveBeenCalled();
  });

  it('打开调色面板读回状态时同步照片磁盘基线，且不把持久化值写入 toneMap', async () => {
    const persisted = { ...DEFAULT_TONE, exposure: 0.75, contrast: 12 };
    mockInvokeCommand('get_tone_state_cmd', {
      tone: persisted,
      xmpTone: persisted,
      lumenTone: persisted,
      divergent: false,
      lumenAvailable: true,
    });

    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    const onToneChange = vi.fn<(t: ToneAdjustments) => void>();
    const onGroupsPatched = vi.fn();
    const onDivergentChange = vi.fn();

    function Harness() {
      useLumenToneActions({
        currentGroup: g1,
        showTonalPanel: true,
        lumenCapsAiMasks: false,
        toneMap: {},
        onToneChange,
        onGroupsPatched,
        onMasksLoaded: vi.fn(),
        onDivergentChange,
      });
      return null;
    }

    await act(async () => {
      render(
        <ToastProvider>
          <Harness />
        </ToastProvider>,
      );
    });

    expect(onGroupsPatched).toHaveBeenCalledWith('g1', { tone: persisted });
    expect(onToneChange).not.toHaveBeenCalled();
    expect(onDivergentChange).toHaveBeenCalledWith(false);
  });

  it('getToneState 飞行中用户拖动滑杆：仍同步磁盘基线且绝不覆盖本地编辑', async () => {
    let resolveState!: (v: unknown) => void;
    mockInvokeCommand(
      'get_tone_state_cmd',
      () => new Promise((r) => (resolveState = r)),
    );

    const g1 = makeGroup('g1', { baseName: 'IMG_0001' });
    const persisted = { ...DEFAULT_TONE, exposure: 0.5 };
    const localEdit = { ...DEFAULT_TONE, exposure: 1.8 };
    const onToneChange = vi.fn<(t: ToneAdjustments) => void>();
    const onGroupsPatched = vi.fn();

    function Harness({ toneMap }: { toneMap: Record<string, ToneAdjustments> }) {
      useLumenToneActions({
        currentGroup: g1,
        showTonalPanel: true,
        lumenCapsAiMasks: false,
        toneMap,
        onToneChange,
        onGroupsPatched,
        onMasksLoaded: vi.fn(),
        onDivergentChange: vi.fn(),
      });
      return null;
    }

    const view = render(
      <ToastProvider>
        <Harness toneMap={{}} />
      </ToastProvider>,
    );

    // 飞行中用户拖动滑杆写入 toneMap
    view.rerender(
      <ToastProvider>
        <Harness toneMap={{ g1: localEdit }} />
      </ToastProvider>,
    );

    await act(async () => {
      resolveState({
        tone: persisted,
        xmpTone: persisted,
        lumenTone: persisted,
        divergent: false,
        lumenAvailable: true,
      });
    });

    expect(onGroupsPatched).toHaveBeenCalledWith('g1', { tone: persisted });
    expect(onToneChange).not.toHaveBeenCalled();
  });

  it('面板已打开时在防抖窗口内连续切换 5 张照片：只发 1 次 get_tone_state_cmd 且零次 lumen_list_masks_cmd', async () => {
    vi.useFakeTimers();
    try {
      const persisted = { ...DEFAULT_TONE, exposure: 0.9 };
      mockInvokeCommand('get_tone_state_cmd', (args) => ({
        tone: persisted,
        xmpTone: DEFAULT_TONE,
        lumenTone: persisted,
        divergent: true,
        lumenAvailable: true,
        masks: args?.includeMasks ? [{ index: 0, name: 'sky', kind: 'sky' }] : undefined,
      }));

      const groups = ['g0', 'g1', 'g2', 'g3', 'g4', 'g5'].map((id, i) =>
        makeGroup(id, { baseName: `IMG_000${i}` }),
      );
      const onGroupsPatched = vi.fn();
      const onMasksLoaded = vi.fn();
      const onDivergentChange = vi.fn();

      function Harness({ group }: { group: PhotoGroupInfo }) {
        useLumenToneActions({
          currentGroup: group,
          showTonalPanel: true,
          lumenCapsAiMasks: true,
          toneMap: {},
          onToneChange: vi.fn(),
          onGroupsPatched,
          onMasksLoaded,
          onDivergentChange,
        });
        return null;
      }

      const view = render(
        <ToastProvider>
          <Harness group={groups[0]} />
        </ToastProvider>,
      );

      // 首次打开面板的读回先落地
      await act(async () => {
        await Promise.resolve();
      });
      const initialCalls = invokeCount('get_tone_state_cmd');
      expect(initialCalls).toBe(1);
      expect(invokeCount('lumen_list_masks_cmd')).toBe(0);

      // 在防抖窗口内连续切换 5 张照片（g1 -> g5）
      for (let i = 1; i <= 5; i++) {
        view.rerender(
          <ToastProvider>
            <Harness group={groups[i]} />
          </ToastProvider>,
        );
        act(() => {
          vi.advanceTimersByTime(20);
        });
      }

      // 防抖未到期前不应发出额外请求
      expect(invokeCount('get_tone_state_cmd')).toBe(initialCalls);

      // 到达防抖窗口后，只为最终停留的 g5 发出 1 次合并请求
      await act(async () => {
        vi.advanceTimersByTime(TONE_STATE_DEBOUNCE_MS);
        await Promise.resolve();
      });

      const calls = invokeCalls('get_tone_state_cmd');
      expect(calls).toHaveLength(initialCalls + 1);
      expect(calls[calls.length - 1].args).toMatchObject({
        filePath: expect.stringContaining('IMG_0005'),
        includeMasks: true,
      });
      expect(invokeCount('lumen_list_masks_cmd')).toBe(0);
      expect(onGroupsPatched).toHaveBeenLastCalledWith('g5', { tone: persisted });
      expect(onMasksLoaded).toHaveBeenLastCalledWith([{ index: 0, name: 'sky', kind: 'sky' }]);
      expect(onDivergentChange).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
