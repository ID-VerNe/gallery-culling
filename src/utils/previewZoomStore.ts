import type { PreviewZoomApi } from '../components/PreviewViewport';

/**
 * Lightweight external store for single-photo viewport zoom state.
 *
 * Compatible with React 19 `useSyncExternalStore` so zoom ticks from
 * `PreviewViewport` only rerender subscribed leaf controls (`BottomBarZoomControls`)
 * instead of triggering root `AppShell` and `ThumbnailGrid` rerenders.
 */
export interface PreviewZoomStore {
  getSnapshot: () => PreviewZoomApi | null;
  set: (next: PreviewZoomApi | null) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createPreviewZoomStore(): PreviewZoomStore {
  let current: PreviewZoomApi | null = null;
  const listeners = new Set<() => void>();

  const getSnapshot = () => current;

  const set = (next: PreviewZoomApi | null) => {
    if (
      current === next ||
      (current !== null &&
        next !== null &&
        current.scale === next.scale &&
        current.zoomBy === next.zoomBy &&
        current.reset === next.reset &&
        current.zoomLocked === next.zoomLocked &&
        current.toggleZoomLock === next.toggleZoomLock)
    ) {
      return;
    }
    current = next;
    listeners.forEach((listener) => listener());
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return { getSnapshot, set, subscribe };
}
