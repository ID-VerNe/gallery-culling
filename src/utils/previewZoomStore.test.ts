import { describe, expect, it, vi } from 'vitest';
import { createPreviewZoomStore } from './previewZoomStore';
import type { PreviewZoomApi } from '../components/PreviewViewport';

function makeApi(
  scale: number,
  zoomBy: (factor: number) => void = vi.fn(),
  reset: () => void = vi.fn(),
): PreviewZoomApi {
  return { scale, zoomBy, reset };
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

    const nextApi = makeApi(1.25, api.zoomBy, api.reset);
    store.set(nextApi);
    expect(store.getSnapshot()).toBe(nextApi);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    store.set(makeApi(1.5, api.zoomBy, api.reset));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('skips notifications when scale and callbacks are unchanged', () => {
    const store = createPreviewZoomStore();
    const listener = vi.fn();
    store.subscribe(listener);

    // null -> null is a no-op
    store.set(null);
    expect(listener).not.toHaveBeenCalled();

    const zoomBy = vi.fn();
    const reset = vi.fn();
    store.set(makeApi(1, zoomBy, reset));
    expect(listener).toHaveBeenCalledTimes(1);

    // Distinct object with identical scale, zoomBy, and reset is a no-op
    store.set(makeApi(1, zoomBy, reset));
    expect(listener).toHaveBeenCalledTimes(1);

    // Clearing back to null notifies once
    store.set(null);
    expect(store.getSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
