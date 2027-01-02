import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react';
import { ToastProvider } from '../components/Toast';
import { TaskMutexProvider } from './useTaskMutex';
import { useRatingFlagSync } from './useRatingFlagSync';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { ToolbarRow } from '../components/ToolbarRow';
import { BottomBar } from '../components/BottomBar';
import { findShortcut } from '../utils/shortcutCatalog';
import { api } from '../services/api';
import type { PhotoGroupInfo } from '../types';

vi.mock('../services/api', () => ({
  api: {
    setPhotoOrientation: vi.fn(),
    updateRatingFlag: vi.fn(),
    checkCullState: vi.fn(),
  },
}));

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <ToastProvider>
    <TaskMutexProvider>{children}</TaskMutexProvider>
  </ToastProvider>
);

function makePhoto(id: string, orientation?: number): PhotoGroupInfo {
  return {
    id,
    baseName: id,
    status: 'RAW_ONLY',
    rating: 0,
    flag: 'none',
    label: '',
    hasXmp: false,
    retouched: false,
    orientation,
    raw: { name: `${id}.CR3`, extension: 'cr3', path: `/photos/${id}.CR3`, size: 1000, mtime: 1 },
  };
}

describe('Non-destructive rotation & Trash Rejected UI wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.setPhotoOrientation).mockResolvedValue({ succeeded: 1, failed: [] });
  });

  it('registers rotate-ccw and rotate-cw in both shortcut presets', () => {
    expect(findShortcut('rotate-ccw', 'left_hand')?.keys).toBe('Ctrl/⌘ + [');
    expect(findShortcut('rotate-cw', 'left_hand')?.keys).toBe('Ctrl/⌘ + ]');
    expect(findShortcut('rotate-ccw', 'lightroom_classic')?.keys).toBe('Ctrl/⌘ + [');
    expect(findShortcut('rotate-cw', 'lightroom_classic')?.keys).toBe('Ctrl/⌘ + ]');
  });

  it('fires onRotateCcw on Ctrl+[ and onRotateCw on Ctrl+]', () => {
    const onRotateCcw = vi.fn();
    const onRotateCw = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onRate: vi.fn(),
        onFlag: vi.fn(),
        onOpenExternal: vi.fn(),
        onToggleCompare: vi.fn(),
        onRotateCcw,
        onRotateCw,
      }),
    );

    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', ctrlKey: true });
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', ctrlKey: true });

    expect(onRotateCcw).toHaveBeenCalledTimes(1);
    expect(onRotateCw).toHaveBeenCalledTimes(1);
  });

  it('rotates multiple photos with optimistic patch, persists via API, and supports undo/redo', async () => {
    const patches: Array<{ id: string; patch: Partial<PhotoGroupInfo> }> = [];
    const p1 = makePhoto('P1', 1);
    const p2 = makePhoto('P2', 6);
    vi.mocked(api.setPhotoOrientation).mockResolvedValue({ succeeded: 2, failed: [] });

    const { result } = renderHook(
      () =>
        useRatingFlagSync({
          currentGroup: p1,
          onGroupPatched: (id, patch) => patches.push({ id, patch }),
          selectedCount: 2,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.rotatePhotos('cw', [p1, p2]);
    });

    expect(api.setPhotoOrientation).toHaveBeenCalledWith([
      { filePath: '/photos/P1.CR3', orientation: 6 },
      { filePath: '/photos/P2.CR3', orientation: 3 },
    ]);
    expect(patches).toEqual([
      { id: 'P1', patch: { orientation: 6, hasXmp: true } },
      { id: 'P2', patch: { orientation: 3, hasXmp: true } },
    ]);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.undoSummary).toContain('顺时针旋转 90°');

    // Undo restores previous orientations (1 and 6)
    await act(async () => {
      await result.current.undo();
    });
    expect(api.setPhotoOrientation).toHaveBeenLastCalledWith([
      { filePath: '/photos/P1.CR3', orientation: 1 },
      { filePath: '/photos/P2.CR3', orientation: 6 },
    ]);
    expect(result.current.canRedo).toBe(true);

    // Redo reapplies (6 and 3)
    await act(async () => {
      await result.current.redo();
    });
    expect(api.setPhotoOrientation).toHaveBeenLastCalledWith([
      { filePath: '/photos/P1.CR3', orientation: 6 },
      { filePath: '/photos/P2.CR3', orientation: 3 },
    ]);
  });

  it('ToolbarRow disables 清理废片 when rejectedCount is 0 and enables with count when > 0', () => {
    const onOpenTrashModal = vi.fn();
    const { rerender } = render(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
        rejectedCount={0}
        onOpenTrashModal={onOpenTrashModal}
      />,
    );

    const disabledBtn = screen.getByRole('button', { name: /清理废片/ });
    expect(disabledBtn).toBeDisabled();

    rerender(
      <ToolbarRow
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        tonalPanelVisible={false}
        rejectedCount={4}
        onOpenTrashModal={onOpenTrashModal}
      />,
    );

    const enabledBtn = screen.getByRole('button', { name: '清理废片（4 张）' });
    expect(enabledBtn).not.toBeDisabled();
    fireEvent.click(enabledBtn);
    expect(onOpenTrashModal).toHaveBeenCalledTimes(1);
  });

  it('BottomBar renders Rotate Left and Rotate Right icon buttons with accessible labels', () => {
    const onRotateCcw = vi.fn();
    const onRotateCw = vi.fn();
    render(
      <BottomBar
        currentGroup={makePhoto('P1', 1)}
        currentIndex={0}
        totalCount={1}
        onOpenExternal={vi.fn()}
        onRotateCcw={onRotateCcw}
        onRotateCw={onRotateCw}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '逆时针旋转 90°' }));
    fireEvent.click(screen.getByRole('button', { name: '顺时针旋转 90°' }));
    expect(onRotateCcw).toHaveBeenCalledTimes(1);
    expect(onRotateCw).toHaveBeenCalledTimes(1);
  });
});
