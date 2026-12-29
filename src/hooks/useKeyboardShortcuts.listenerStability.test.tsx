import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import App from '../App';
import { mockInvokeCommand } from '../test/setup';
import { makeGroup } from '../test/factories';
import { makeSettings } from '../test/settingsFactory';
import type { FolderScanResult, ShortcutPreset } from '../types';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useKeyboardShortcuts listener stability', () => {
  it('binds global listeners once across rerenders with fresh callbacks and toggled shortcutPreset while invoking latest handlers', () => {
    const winAdd = vi.spyOn(window, 'addEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');
    const docAdd = vi.spyOn(document, 'addEventListener');
    const docRemove = vi.spyOn(document, 'removeEventListener');

    const prevV1 = vi.fn();
    const prevV2 = vi.fn();
    const nextV1 = vi.fn();
    const nextV2 = vi.fn();
    const rateV1 = vi.fn();
    const flagV1 = vi.fn();
    const flagV2 = vi.fn();

    const { rerender, unmount } = renderHook(
      ({
        onPrev,
        onNext,
        onFlag,
        shortcutPreset,
      }: {
        onPrev: () => void;
        onNext: () => void;
        onFlag: (flag: 'pick' | 'reject' | 'none') => void;
        shortcutPreset: ShortcutPreset;
      }) =>
        useKeyboardShortcuts({
          onPrev,
          onNext,
          onRate: rateV1,
          onFlag,
          onOpenExternal: () => {},
          onToggleCompare: () => {},
          shortcutPreset,
        }),
      {
        initialProps: {
          onPrev: prevV1,
          onNext: nextV1,
          onFlag: flagV1,
          shortcutPreset: 'left_hand' as ShortcutPreset,
        },
      },
    );

    const countEvent = (spy: ReturnType<typeof vi.spyOn>, type: string) =>
      spy.mock.calls.filter((args: unknown[]) => args[0] === type).length;

    expect(countEvent(winAdd, 'keydown')).toBe(1);
    expect(countEvent(winAdd, 'keyup')).toBe(1);
    expect(countEvent(winAdd, 'blur')).toBe(1);
    expect(countEvent(docAdd, 'visibilitychange')).toBe(1);

    // Rerender with brand-new callbacks and switched preset
    rerender({
      onPrev: prevV2,
      onNext: nextV2,
      onFlag: flagV2,
      shortcutPreset: 'lightroom_classic',
    });
    rerender({
      onPrev: prevV2,
      onNext: nextV2,
      onFlag: flagV2,
      shortcutPreset: 'lightroom_classic',
    });

    // Listeners were NOT detached or re-attached
    expect(countEvent(winAdd, 'keydown')).toBe(1);
    expect(countEvent(winAdd, 'keyup')).toBe(1);
    expect(countEvent(winAdd, 'blur')).toBe(1);
    expect(countEvent(docAdd, 'visibilitychange')).toBe(1);
    expect(countEvent(winRemove, 'keydown')).toBe(0);

    // Latest callback + latest preset ('p' = pick in lightroom_classic, 'ArrowRight' = next) work
    fireEvent.keyDown(window, { key: 'a' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'p' });

    expect(prevV1).not.toHaveBeenCalled();
    expect(prevV2).toHaveBeenCalledTimes(1);
    expect(nextV1).not.toHaveBeenCalled();
    expect(nextV2).toHaveBeenCalledTimes(1);
    expect(flagV1).not.toHaveBeenCalled();
    expect(flagV2).toHaveBeenCalledWith('pick');

    unmount();
    expect(countEvent(winRemove, 'keydown')).toBe(1);
    expect(countEvent(winRemove, 'keyup')).toBe(1);
    expect(countEvent(winRemove, 'blur')).toBe(1);
    expect(countEvent(docRemove, 'visibilitychange')).toBe(1);
  });

  it('keeps window keydown listener registration count constant across AppShell navigation renders', async () => {
    const groups = [makeGroup('g1'), makeGroup('g2'), makeGroup('g3')];
    const scanResult: FolderScanResult = {
      groups,
      totalCount: groups.length,
      jpgFolder: 'D:/shoot/JPG',
      rawFolder: '',
      isViewerMode: false,
    };
    mockInvokeCommand('get_settings_cmd', makeSettings());
    mockInvokeCommand('save_settings_cmd', true);
    mockInvokeCommand('save_session_cmd', true);
    mockInvokeCommand('scan_folders_cmd', scanResult);
    mockInvokeCommand('load_session_cmd', null);
    mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
    mockInvokeCommand('get_tone_state_cmd', null);

    const winAdd = vi.spyOn(window, 'addEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);
    await screen.findByText(/扫描完成/);

    const countKeydown = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls.filter((args: unknown[]) => args[0] === 'keydown').length;

    const addBefore = countKeydown(winAdd);
    const removeBefore = countKeydown(winRemove);

    // Step through photos multiple times to trigger AppShell rerenders
    fireEvent.keyDown(window, { key: 'd' });
    fireEvent.keyDown(window, { key: 'd' });
    fireEvent.keyDown(window, { key: 'a' });

    expect(countKeydown(winAdd)).toBe(addBefore);
    expect(countKeydown(winRemove)).toBe(removeBefore);
  });
});
