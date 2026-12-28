import { describe, expect, it, vi } from 'vitest';
import { createPreviewZoomStore } from './previewZoomStore';
import type { PreviewZoomApi } from '../components/PreviewViewport';

function makeApi(
  scale: number,
  zoomBy: (factor: number) => void = vi.fn(),
  reset: () => void = vi.fn(),
  zoomLocked = false,
  toggleZoomLock: () => void = vi.fn(),
): PreviewZoomApi {
  return { scale, zoomBy, reset, zoomLocked, toggleZoomLock };
}

describe('createPreviewZoomStore', () => {
  it('starts with null snapshot and updates subscribers on set()', () => {
    const store = createPreviewZoomStore();
    expect(store.getSnapshot()).toBeNull();

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    const api = makeApi(1);
    store.set(api);
    expect(store.getSnapshot()).toBe(api);
    expect(listener).toHaveBeenCalledTimes(1);

    const nextApi = makeApi(1.25, api.zoomBy, api.reset, api.zoomLocked, api.toggleZoomLock);
    store.set(nextApi);
    expect(store.getSnapshot()).toBe(nextApi);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    store.set(makeApi(1.5, api.zoomBy, api.reset, api.zoomLocked, api.toggleZoomLock));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('skips notifications when scale, zoomLocked, and callbacks are unchanged', () => {
    const store = createPreviewZoomStore();
    const listener = vi.fn();
    store.subscribe(listener);

    // null -> null is a no-op
    store.set(null);
    expect(listener).not.toHaveBeenCalled();

    const zoomBy = vi.fn();
    const reset = vi.fn();
    const toggleZoomLock = vi.fn();
    store.set(makeApi(1, zoomBy, reset, false, toggleZoomLock));
    expect(listener).toHaveBeenCalledTimes(1);

    // Distinct object with identical scale, zoomLocked, and callbacks is a no-op
    store.set(makeApi(1, zoomBy, reset, false, toggleZoomLock));
    expect(listener).toHaveBeenCalledTimes(1);

    // Toggling zoomLocked notifies subscribers even if scale is unchanged
    store.set(makeApi(1, zoomBy, reset, true, toggleZoomLock));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()?.zoomLocked).toBe(true);

    // Clearing back to null notifies once
    store.set(null);
    expect(store.getSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
