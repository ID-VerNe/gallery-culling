import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';

/** Top edge hover-reveal band height in px. */
const TOP_EDGE_PX = 88;
/** Bottom edge hover-reveal band height in px. */
const BOTTOM_EDGE_PX = 104;

export interface FullscreenLoupeState {
  isFullscreen: boolean;
  topEdgeRevealed: boolean;
  bottomEdgeRevealed: boolean;
  enterFullscreen: () => void;
  exitFullscreen: () => void;
  toggleFullscreen: () => void;
}

/**
 * Manages native OS fullscreen loupe mode and edge hover-reveal state.
 *
 * - Calls Tauri `getCurrentWindow().setFullscreen(next)` when available,
 *   while updating React state immediately so browser dev/test environments
 *   work seamlessly even without the native WebView host.
 * - Subscribes to native `onResized` (querying `isFullscreen()`) and browser
 *   `fullscreenchange` so exiting fullscreen via OS controls restores chrome.
 * - Tracks pointer proximity to the top/bottom viewport edges when edge
 *   hover-reveal is active (fullscreen loupe or Lights Out pure-black mode).
 */
export function useFullscreenLoupe(edgeRevealEnabled: boolean): FullscreenLoupeState {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [topEdgeRevealed, setTopEdgeRevealed] = useState(false);
  const [bottomEdgeRevealed, setBottomEdgeRevealed] = useState(false);

  /** Mirrors `isFullscreen` for synchronous reads in callbacks/listeners. */
  const isFullscreenRef = useRef(false);
  isFullscreenRef.current = isFullscreen;

  /** Tracks whether a programmatic `setFullscreen` transition is in flight. */
  const pendingTargetRef = useRef<boolean | null>(null);

  const applyFullscreen = useCallback((next: boolean) => {
    isFullscreenRef.current = next;
    setIsFullscreen(next);
    if (!next) {
      setTopEdgeRevealed(false);
      setBottomEdgeRevealed(false);
    }

    pendingTargetRef.current = next;
    try {
      const win = getCurrentWindow();
      if (typeof win?.setFullscreen === 'function') {
        void win
          .setFullscreen(next)
          .catch(() => {
            // Non-Tauri browser environment or denied OS call: keep UI state consistent.
          })
          .finally(() => {
            if (pendingTargetRef.current === next) {
              pendingTargetRef.current = null;
            }
          });
      } else {
        pendingTargetRef.current = null;
      }
    } catch {
      pendingTargetRef.current = null;
    }
  }, []);

  const enterFullscreen = useCallback(() => {
    applyFullscreen(true);
  }, [applyFullscreen]);

  const exitFullscreen = useCallback(() => {
    applyFullscreen(false);
  }, [applyFullscreen]);

  const toggleFullscreen = useCallback(() => {
    applyFullscreen(!isFullscreenRef.current);
  }, [applyFullscreen]);

  // Sync with native OS window fullscreen changes (e.g. OS exit controls).
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    try {
      const win = getCurrentWindow();
      if (typeof win?.onResized === 'function' && typeof win?.isFullscreen === 'function') {
        void win
          .onResized(() => {
            if (disposed || pendingTargetRef.current !== null) return;
            void win
              .isFullscreen()
              .then((nativeFs) => {
                if (disposed || typeof nativeFs !== 'boolean') return;
                if (nativeFs !== isFullscreenRef.current) {
                  isFullscreenRef.current = nativeFs;
                  setIsFullscreen(nativeFs);
                  if (!nativeFs) {
                    setTopEdgeRevealed(false);
                    setBottomEdgeRevealed(false);
                  }
                }
              })
              .catch(() => {});
          })
          .then((fn) => {
            if (disposed) fn();
            else unlisten = fn;
          })
          .catch(() => {});
      }
    } catch {
      // Non-Tauri environment.
    }

    const onBrowserFullscreenChange = () => {
      if (pendingTargetRef.current !== null) return;
      if (!document.fullscreenElement && isFullscreenRef.current) {
        // Only sync down if browser actually entered native fullscreen earlier.
        // We avoid forcibly exiting React fullscreen if browser fullscreen was never active.
      }
    };
    document.addEventListener('fullscreenchange', onBrowserFullscreenChange);

    return () => {
      disposed = true;
      unlisten?.();
      document.removeEventListener('fullscreenchange', onBrowserFullscreenChange);
    };
  }, []);

  // Track pointer proximity to top and bottom edges for hover-reveal bars.
  useEffect(() => {
    const active = isFullscreen || edgeRevealEnabled;
    if (!active) {
      setTopEdgeRevealed(false);
      setBottomEdgeRevealed(false);
      return;
    }

    const handlePointerMove = (e: MouseEvent | PointerEvent) => {
      const h = window.innerHeight || 0;
      const nearTop = e.clientY <= TOP_EDGE_PX;
      const nearBottom = h > 0 && e.clientY >= h - BOTTOM_EDGE_PX;
      setTopEdgeRevealed((prev) => (prev === nearTop ? prev : nearTop));
      setBottomEdgeRevealed((prev) => (prev === nearBottom ? prev : nearBottom));
    };

    const handlePointerLeave = () => {
      setTopEdgeRevealed(false);
      setBottomEdgeRevealed(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('mousemove', handlePointerMove);
    document.addEventListener('mouseleave', handlePointerLeave);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('mousemove', handlePointerMove);
      document.removeEventListener('mouseleave', handlePointerLeave);
    };
  }, [isFullscreen, edgeRevealEnabled]);

  return {
    isFullscreen,
    topEdgeRevealed,
    bottomEdgeRevealed,
    enterFullscreen,
    exitFullscreen,
    toggleFullscreen,
  };
}
