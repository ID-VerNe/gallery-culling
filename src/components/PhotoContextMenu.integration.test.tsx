import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ThumbnailGrid } from './ThumbnailGrid';
import { PreviewViewport } from './PreviewViewport';
import { BeforeAfterViewport } from './BeforeAfterViewport';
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

describe('Context menu integration across ThumbnailGrid and viewports', () => {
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
    expect(onPhotoContextMenu.mock.calls[0][0]).toEqual({ x: 50, y: 60 });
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
    expect(onPhotoContextMenu.mock.calls[1][0]).toEqual({ x: 90, y: 100 });
    expect(onPhotoContextMenu.mock.calls[1][1].id).toBe('p2');
    expect(onPhotoContextMenu.mock.calls[1][2].map((g: PhotoGroupInfo) => g.id)).toEqual(['p2']);
  });

  it('triggers context menu via Shift+F10 and ContextMenu keys in ThumbnailGrid with listbox rect fallback', () => {
    const groups = [makePhoto('p0'), makePhoto('p1'), makePhoto('p2')];
    const onPhotoContextMenu = vi.fn();

    render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={vi.fn()}
        selectedIds={new Set(['p0', 'p1'])}
        onSelectionChange={vi.fn()}
        onPhotoContextMenu={onPhotoContextMenu}
      />,
    );

    const listbox = screen.getByRole('listbox');
    listbox.focus();

    fireEvent.keyDown(listbox, { key: 'F10', shiftKey: true });
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(1);
    expect(onPhotoContextMenu.mock.calls[0][0]).toEqual({
      x: expect.any(Number),
      y: expect.any(Number),
    });
    expect(onPhotoContextMenu.mock.calls[0][1].id).toBe('p0');
    expect(onPhotoContextMenu.mock.calls[0][2].map((g: PhotoGroupInfo) => g.id)).toEqual([
      'p0',
      'p1',
    ]);

    fireEvent.keyDown(listbox, { key: 'ContextMenu' });
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(2);
  });

  it('triggers context menu via Shift+F10 and ContextMenu in PreviewViewport and BeforeAfterViewport', () => {
    const photo = makePhoto('preview-photo');
    const onPreviewMenu = vi.fn();
    const { container: previewContainer, unmount: unmountPreview } = render(
      <PreviewViewport
        group={photo}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onPhotoContextMenu={onPreviewMenu}
      />,
    );

    const previewPane = previewContainer.querySelector('[data-viewport-photo]') as HTMLElement;
    expect(previewPane).toHaveAttribute('tabindex', '0');
    expect(previewPane.className).toContain('focus-ring-inset');
    previewPane.focus();
    fireEvent.keyDown(previewPane, { key: 'F10', shiftKey: true });
    expect(onPreviewMenu).toHaveBeenCalledTimes(1);
    expect(onPreviewMenu.mock.calls[0][1].id).toBe('preview-photo');
    unmountPreview();

    const onBeforeAfterMenu = vi.fn();
    const { container: baContainer } = render(
      <BeforeAfterViewport
        group={photo}
        onPhotoContextMenu={onBeforeAfterMenu}
      />,
    );
    const baPanes = baContainer.querySelectorAll<HTMLElement>('[data-viewport-photo]');
    expect(baPanes).toHaveLength(2);
    for (const pane of baPanes) {
      expect(pane).toHaveAttribute('tabindex', '0');
      expect(pane.className).toContain('focus-ring-inset');
    }
    fireEvent.keyDown(baPanes[0], { key: 'ContextMenu' });
    fireEvent.keyDown(baPanes[1], { key: 'F10', shiftKey: true });
    expect(onBeforeAfterMenu).toHaveBeenCalledTimes(2);
    expect(onBeforeAfterMenu.mock.calls[0][1].id).toBe('preview-photo');
    expect(onBeforeAfterMenu.mock.calls[1][1].id).toBe('preview-photo');
  });

  it('passes pane-specific left/right groups in SplitCompareViewport for pointer and keyboard triggers and ignores empty panes', () => {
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
    const panes = container.querySelectorAll<HTMLElement>('[data-viewport-photo]');
    expect(panes).toHaveLength(1);
    expect(panes[0]).toHaveAttribute('tabindex', '0');
    expect(panes[0].className).toContain('focus-ring-inset');

    fireEvent.contextMenu(panes[0], { clientX: 100, clientY: 120 });
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(1);
    expect(onPhotoContextMenu.mock.calls[0][0]).toEqual({ x: 100, y: 120 });
    expect(onPhotoContextMenu.mock.calls[0][1].id).toBe('left-photo');
    expect(onPhotoContextMenu.mock.calls[0][2]).toBe('left');

    fireEvent.keyDown(panes[0], { key: 'F10', shiftKey: true });
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(2);
    expect(onPhotoContextMenu.mock.calls[1][1].id).toBe('left-photo');
    expect(onPhotoContextMenu.mock.calls[1][2]).toBe('left');

    // Right-clicking empty right pane text must not trigger context menu
    const emptyRight = screen.getByText('右侧未选择');
    fireEvent.contextMenu(emptyRight);
    expect(onPhotoContextMenu).toHaveBeenCalledTimes(2);
  });
});
