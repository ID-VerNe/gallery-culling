import type { PhotoGroupInfo } from '../types';

/** Coalesced batch flush thresholds for cancellable async batch loops. */
export const BATCH_PATCH_MAX_ITEMS = 32;
export const BATCH_PATCH_INTERVAL_MS = 100;

/**
 * Apply a Map of per-group patches in a single O(N) pass.
 * Returns the original `prev` array reference unchanged when no IDs match,
 * avoiding downstream `useCollection` memo recomputation.
 */
export function applyGroupPatches(
  prev: PhotoGroupInfo[],
  patches: ReadonlyMap<string, Partial<PhotoGroupInfo>>,
): PhotoGroupInfo[] {
  if (patches.size === 0) return prev;
  let changed = false;
  const next = prev.map((g) => {
    const patch = patches.get(g.id);
    if (!patch) return g;
    changed = true;
    return { ...g, ...patch };
  });
  return changed ? next : prev;
}

/**
 * Apply an EXIF metadata batch update in a single O(N + M) pass using a Set
 * lookup instead of O(M * N) `Array.includes`.
 * Returns `prev` unchanged when `targetIds` is empty or matches no group.
 */
export function applyMetadataBatch(
  prev: PhotoGroupInfo[],
  targetIds: readonly string[],
  lensModel: string,
  focalLength: string,
  aperture: string,
): PhotoGroupInfo[] {
  if (targetIds.length === 0) return prev;
  const targetSet = new Set(targetIds);
  let changed = false;
  const next = prev.map((g) => {
    if (!targetSet.has(g.id)) return g;
    changed = true;
    return {
      ...g,
      hasXmp: true,
      exif: {
        ...g.exif,
        lensModel: lensModel || g.exif?.lensModel,
        focalLength: focalLength || g.exif?.focalLength,
        aperture: aperture || g.exif?.aperture,
      },
    };
  });
  return changed ? next : prev;
}

export interface PatchBatcherOptions {
  maxItems?: number;
  intervalMs?: number;
  /** Flush the first item immediately so optimistic updates appear without initial lag. */
  flushFirst?: boolean;
  now?: () => number;
}

export interface PatchBatcher {
  add: (id: string, patch: Partial<PhotoGroupInfo>) => void;
  flush: () => void;
}

/**
 * Accumulates per-item patches in a local Map and flushes them via `onFlush`
 * on a bounded cadence (first item immediately by default, then every
 * `maxItems` items or `intervalMs` ms) plus a guaranteed final `flush()` in
 * the caller's `finally` block.
 *
 * Swaps to a fresh Map before invoking `onFlush` so React's functional state
 * updater (`setGroups(prev => ...)`) never observes a cleared Map.
 */
export function createPatchBatcher(
  onFlush: (patches: ReadonlyMap<string, Partial<PhotoGroupInfo>>) => void,
  opts: PatchBatcherOptions = {},
): PatchBatcher {
  const maxItems = opts.maxItems ?? BATCH_PATCH_MAX_ITEMS;
  const intervalMs = opts.intervalMs ?? BATCH_PATCH_INTERVAL_MS;
  const flushFirst = opts.flushFirst ?? true;
  const now = opts.now ?? Date.now;

  let pending = new Map<string, Partial<PhotoGroupInfo>>();
  let hasFlushed = !flushFirst;
  let lastFlushAt = now();

  const flush = () => {
    if (pending.size === 0) return;
    const batch = pending;
    pending = new Map();
    hasFlushed = true;
    lastFlushAt = now();
    onFlush(batch);
  };

  const add = (id: string, patch: Partial<PhotoGroupInfo>) => {
    const existing = pending.get(id);
    pending.set(id, existing ? { ...existing, ...patch } : patch);
    if (!hasFlushed || pending.size >= maxItems || now() - lastFlushAt >= intervalMs) {
      flush();
    }
  };

  return { add, flush };
}
