import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ThumbnailGrid } from './ThumbnailGrid';
import { SplitCompareViewport } from './SplitCompareViewport';
import type { PhotoGroupInfo } from '../types';

function makePhoto(id: string): PhotoGroupInfo {
  return {
    id,
    baseName: id,
    jpg: { name: `${id}.JPG`, extension: 'JPG', path: `D:/JPG/${id}.JPG`, size: 1000, mtime: 1 },
    status: 'JPG_ONLY',
    rating: 0,
    flag: 'none',
    label: '',
    hasXmp: false,
    retouched: false,
  };
}

describe('Context menu integration across ThumbnailGrid and SplitCompareViewport', () => {
  it('preserves active multi-selection when right-clicking a selected cell, and selects clicked cell when right-clicking an unselected cell', () => {
    const groups = [makePhoto('p0'), makePhoto('p1'), makePhoto('p2')];
    const onSelect = vi.fn();
    const onSelectionChange = vi.fn();
    const onPhotoContextMenu = vi.fn();

    render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={onSelect}
        selectedIds={new Set(['p0', 'p1'])}
        onSelectionChange={onSelectionChange}
        onPhotoContextMenu={onPhotoContextMenu}
      />,
    );

    const options = screen.getAllByRole('option');
    // Right-clicking already-selected p1 keeps batch [p0, p1]
    fireEvent.contextMenu(options[1], { clientX: 50, clientY: 60 });
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(1);
    expect(onPhotoContextMenu.mock.calls[0][1].id).toBe('p1');
    expect(onPhotoContextMenu.mock.calls[0][2].map((g: PhotoGroupInfo) => g.id)).toEqual([
      'p0',
      'p1',
    ]);

    // Right-clicking unselected p2 selects p2 and passes [p2]
    fireEvent.contextMenu(options[2], { clientX: 90, clientY: 100 });
    expect(onSelect).toHaveBeenCalledWith(2);
    expect(onSelectionChange).toHaveBeenCalledWith(new Set(['p2']));
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(2);
    expect(onPhotoContextMenu.mock.calls[1][1].id).toBe('p2');
    expect(onPhotoContextMenu.mock.calls[1][2].map((g: PhotoGroupInfo) => g.id)).toEqual(['p2']);
  });

  it('passes pane-specific left/right groups in SplitCompareViewport and ignores empty panes', () => {
    const left = makePhoto('left-photo');
    const onPhotoContextMenu = vi.fn();

    const { container } = render(
      <SplitCompareViewport
        leftGroup={left}
        rightGroup={undefined}
        isLeftPinned={true}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
        onPhotoContextMenu={onPhotoContextMenu}
      />,
    );

    // Only left pane has data-viewport-photo; right pane is empty state
    const panes = container.querySelectorAll('[data-viewport-photo]');
    expect(panes).toHaveLength(1);
    fireEvent.contextMenu(panes[0], { clientX: 100, clientY: 120 });
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(1);
    expect(onPhotoContextMenu.mock.calls[0][1].id).toBe('left-photo');
    expect(onPhotoContextMenu.mock.calls[0][2]).toBe('left');

    // Right-clicking empty right pane text must not trigger context menu
    const emptyRight = screen.getByText('右侧未选择');
    fireEvent.contextMenu(emptyRight);
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(1);
  });
});
