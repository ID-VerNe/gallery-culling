import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { mockInvokeCommand } from '../test/setup';
import { makeSettings } from '../test/settingsFactory';
import { jpgFile, makeGroup } from '../test/factories';
import { DEFAULT_TONE } from '../utils/autoTone';
import type { FolderScanResult, PhotoGroupInfo, ToneState } from '../types';

const renderCounters = vi.hoisted(() => ({
  topBar: 0,
  thumbnailGrid: 0,
  cellById: new Map<string, number>(),
  reset() {
    this.topBar = 0;
    this.thumbnailGrid = 0;
    this.cellById.clear();
  },
  totalCellRenders() {
    let sum = 0;
    for (const count of this.cellById.values()) sum += count;
    return sum;
  },
}));

/**
 * Wraps a component with a render counter while preserving whether it was
 * originally wrapped in `React.memo`. If `React.memo` is removed from the
 * source component, the wrapper will NOT add `React.memo`, so regression tests
 * will fail immediately.
 */
function wrapPreservingMemo<P extends object>(
  Comp: unknown,
  onRender: (props: P) => void,
): React.ComponentType<P> {
  if (
    typeof Comp === 'object' &&
    Comp !== null &&
    'type' in Comp &&
    typeof (Comp as { type: unknown }).type === 'function'
  ) {
    const memoComp = Comp as {
      type: React.ComponentType<P>;
      compare?: ((prev: Readonly<P>, next: Readonly<P>) => boolean) | null;
    };
    const Inner = memoComp.type;
    const Tracked: React.FC<P> = (props) => {
      onRender(props);
      return React.createElement(Inner, props);
    };
    return React.memo(Tracked, memoComp.compare ?? undefined);
  }
  const Plain = Comp as React.ComponentType<P>;
  const Tracked: React.FC<P> = (props) => {
    onRender(props);
    return React.createElement(Plain, props);
  };
  return Tracked;
}

vi.mock('./TopBar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TopBar')>();
  return {
    ...actual,
    TopBar: wrapPreservingMemo(actual.TopBar, () => {
      renderCounters.topBar += 1;
    }),
  };
});

vi.mock('./ThumbnailGrid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ThumbnailGrid')>();
  return {
    ...actual,
    ThumbnailGrid: wrapPreservingMemo(actual.ThumbnailGrid, () => {
      renderCounters.thumbnailGrid += 1;
    }),
  };
});

vi.mock('./GridPhotoCell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./GridPhotoCell')>();
  return {
    ...actual,
    GridPhotoCell: wrapPreservingMemo<import('./GridPhotoCell').GridPhotoCellProps>(
      actual.GridPhotoCell,
      (props) => {
        const prev = renderCounters.cellById.get(props.group.id) ?? 0;
        renderCounters.cellById.set(props.group.id, prev + 1);
      },
    ),
  };
});

import App from '../App';
import { ThumbnailGrid, resetThumbnailLoaderForTest } from './ThumbnailGrid';
import { useZoomPan } from '../hooks/useZoomPan';

function makePhotos(count: number): PhotoGroupInfo[] {
  return Array.from({ length: count }, (_, i) =>
    makeGroup(`p${i}`, { jpg: jpgFile(`p${i}`, 'D:/shoot') }),
  );
}

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function mockAppStartup(groups: PhotoGroupInfo[]) {
  const scanResult: FolderScanResult = {
    groups,
    totalCount: groups.length,
    jpgFolder: 'D:/shoot',
    rawFolder: '',
    isViewerMode: false,
  };
  mockInvokeCommand('get_settings_cmd', makeSettings());
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('scan_folders_cmd', scanResult);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('update_rating_flag_cmd', true);
  mockInvokeCommand('apply_tone_cmd', {
    xmpWritten: true,
    lumenApplied: false,
    projectPath: null,
    warnings: [],
  });
}

beforeEach(() => {
  resetThumbnailLoaderForTest();
  renderCounters.reset();
});

describe('Render isolation: zoom external store & memoized grid', () => {
  it('wheel zoom ticks in App single view trigger 0 AppShell, 0 ThumbnailGrid, and 0 GridPhotoCell renders while updating BottomBar zoom readout', async () => {
    const groups = makePhotos(12);
    mockAppStartup(groups);

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);
    await screen.findByText(/扫描完成/);

    // Wait for thumbnails & initial zoom readout ('适应' at scale=1) to settle.
    const listbox = await screen.findByRole('listbox');
    await waitFor(() => expect(within(listbox).getAllByRole('option').length).toBeGreaterThanOrEqual(6));
    const zoomGroup = await screen.findByRole('group', { name: '缩放控制' });
    expect(within(zoomGroup).getByText('适应')).toBeInTheDocument();

    const wheelHost = document.querySelector('[data-viewport-photo]') as HTMLElement;
    expect(wheelHost).not.toBeNull();

    renderCounters.reset();

    fireEvent.wheel(wheelHost, { clientX: 600, clientY: 400, deltaY: -100 });
    await waitFor(() => expect(within(zoomGroup).getByText('125%')).toBeInTheDocument());

    expect(renderCounters.topBar).toBe(0);
    expect(renderCounters.thumbnailGrid).toBe(0);
    expect(renderCounters.totalCellRenders()).toBe(0);

    // Second wheel tick also isolates renders and updates readout.
    fireEvent.wheel(wheelHost, { clientX: 600, clientY: 400, deltaY: -100 });
    await waitFor(() => expect(within(zoomGroup).getByText('156%')).toBeInTheDocument());

    expect(renderCounters.topBar).toBe(0);
    expect(renderCounters.thumbnailGrid).toBe(0);
    expect(renderCounters.totalCellRenders()).toBe(0);
  });

  it('stepping selectedIndex by 1 rerenders at most 2 GridPhotoCell instances', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
    const groups = makePhotos(12);
    const onSelect = vi.fn();
    const onSelectionChange = vi.fn();

    const { rerender } = render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={onSelect}
        selectedIds={new Set()}
        onSelectionChange={onSelectionChange}
      />,
    );

    const mountedCount = (await screen.findAllByRole('option')).length;
    expect(mountedCount).toBeGreaterThanOrEqual(6);
    await waitFor(() => expect(document.querySelectorAll('img').length).toBe(mountedCount));

    renderCounters.reset();

    rerender(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={1}
        onSelect={onSelect}
        selectedIds={new Set()}
        onSelectionChange={onSelectionChange}
      />,
    );

    expect(renderCounters.thumbnailGrid).toBe(1);
    expect(renderCounters.totalCellRenders()).toBeLessThanOrEqual(2);
    expect(renderCounters.cellById.get('p0')).toBe(1);
    expect(renderCounters.cellById.get('p1')).toBe(1);
  });

  it('patching 1 photo group (rating/flag) rerenders exactly 1 GridPhotoCell instance', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
    const groups = makePhotos(12);
    const onSelect = vi.fn();
    const onSelectionChange = vi.fn();

    const { rerender } = render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={onSelect}
        selectedIds={new Set()}
        onSelectionChange={onSelectionChange}
      />,
    );

    const mountedCount = (await screen.findAllByRole('option')).length;
    expect(mountedCount).toBeGreaterThanOrEqual(6);
    await waitFor(() => expect(document.querySelectorAll('img').length).toBe(mountedCount));

    renderCounters.reset();

    // Patch only p2 (rating 0 -> 4) while keeping all other group references identical.
    const nextGroups = groups.map((g) => (g.id === 'p2' ? { ...g, rating: 4 } : g));
    rerender(
      <ThumbnailGrid
        groups={nextGroups}
        selectedIndex={0}
        onSelect={onSelect}
        selectedIds={new Set()}
        onSelectionChange={onSelectionChange}
      />,
    );

    expect(renderCounters.thumbnailGrid).toBe(1);
    expect(renderCounters.totalCellRenders()).toBe(1);
    expect(renderCounters.cellById.get('p2')).toBe(1);
  });

  it('rating a single photo in App rerenders only the modified GridPhotoCell instance', async () => {
    const groups = makePhotos(12);
    mockAppStartup(groups);

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);
    await screen.findByText(/扫描完成/);

    const listbox = await screen.findByRole('listbox');
    const mountedCount = within(listbox).getAllByRole('option').length;
    expect(mountedCount).toBeGreaterThanOrEqual(6);
    await waitFor(() => expect(listbox.querySelectorAll('img').length).toBe(mountedCount));

    renderCounters.reset();

    // Rate the active photo (p0) via BottomBar star button.
    fireEvent.click(screen.getByRole('button', { name: '评 4 星' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '评 4 星' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );

    expect(renderCounters.thumbnailGrid).toBe(1);
    expect(renderCounters.totalCellRenders()).toBe(1);
    expect(renderCounters.cellById.get('p0')).toBe(1);
  });

  it('tone slider drags in TonalAdjuster trigger 0 ThumbnailGrid renders while the grid remains mounted', async () => {
    const groups = makePhotos(6);
    mockAppStartup(groups);

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);
    await screen.findByText(/扫描完成/);
    const listbox = await screen.findByRole('listbox');
    await waitFor(() => expect(within(listbox).getAllByRole('option').length).toBe(6));

    // Open TonalAdjuster: during the 200ms cross-fade, sidebar-grid stays mounted with data-exiting="true".
    fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);
    expect(document.querySelector('[data-testid="sidebar-tonal"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="sidebar-grid"]')).not.toBeNull();

    const exposureSlider = await screen.findByRole('slider', { name: /曝光/ });

    renderCounters.reset();

    // Drag exposure slider multiple times while ThumbnailGrid is still mounted.
    fireEvent.change(exposureSlider, { target: { value: '0.5' } });
    fireEvent.change(exposureSlider, { target: { value: '1.0' } });
    fireEvent.change(exposureSlider, { target: { value: '1.5' } });

    // Confirm AppShell actually rerendered for the slider drags, while ThumbnailGrid stayed at 0.
    expect(renderCounters.topBar).toBeGreaterThanOrEqual(3);
    expect(renderCounters.thumbnailGrid).toBe(0);
    expect(renderCounters.totalCellRenders()).toBe(0);
  });

  it('useZoomPan keeps zoomBy referentially stable across zoom ticks', () => {
    const { result } = renderHook(() => useZoomPan('photo-1'));
    const initialZoomBy = result.current.zoomBy;

    act(() => {
      result.current.zoomBy(1.25);
    });
    expect(result.current.scale).toBeCloseTo(1.25);
    expect(result.current.zoomBy).toBe(initialZoomBy);

    act(() => {
      result.current.zoomBy(1.25);
    });
    expect(result.current.scale).toBeCloseTo(1.5625);
    expect(result.current.zoomBy).toBe(initialZoomBy);
  });
});
