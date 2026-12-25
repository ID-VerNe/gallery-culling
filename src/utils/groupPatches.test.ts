import { describe, it, expect, vi } from 'vitest';
import {
  applyGroupPatches,
  applyMetadataBatch,
  createPatchBatcher,
} from './groupPatches';
import { makeGroup } from '../test/factories';
import type { PhotoGroupInfo } from '../types';

function makeLibrary(size: number): PhotoGroupInfo[] {
  return Array.from({ length: size }, (_, i) =>
    makeGroup(`G_${String(i).padStart(5, '0')}`, {
      baseName: `IMG_${String(i).padStart(5, '0')}`,
      rating: 0,
      flag: 'none',
      label: '',
    }),
  );
}

describe('applyGroupPatches', () => {
  it('returns the exact previous array reference when patches is empty or no IDs match', () => {
    const prev = makeLibrary(5);
    expect(applyGroupPatches(prev, new Map())).toBe(prev);
    expect(applyGroupPatches(prev, new Map([['MISSING', { rating: 5 }]]))).toBe(prev);
  });

  it('applies all matching entries in a single pass and keeps untouched items by reference', () => {
    const prev = makeLibrary(4);
    const patches = new Map<string, Partial<PhotoGroupInfo>>([
      ['G_00001', { rating: 4, flag: 'pick' }],
      ['G_00003', { label: 'Red' }],
      ['MISSING', { rating: 5 }],
    ]);

    const next = applyGroupPatches(prev, patches);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(prev[0]);
    expect(next[1]).toEqual({ ...prev[1], rating: 4, flag: 'pick' });
    expect(next[2]).toBe(prev[2]);
    expect(next[3]).toEqual({ ...prev[3], label: 'Red' });
  });
});

describe('applyMetadataBatch', () => {
  it('returns prev unchanged when targetIds is empty or matches no group', () => {
    const prev = makeLibrary(4);
    expect(applyMetadataBatch(prev, [], '50mm', '50', '1.4')).toBe(prev);
    expect(applyMetadataBatch(prev, ['NOPE'], '50mm', '50', '1.4')).toBe(prev);
  });

  it('updates matching groups via Set lookup and preserves existing EXIF fields when empty', () => {
    const prev = makeLibrary(3);
    prev[1] = {
      ...prev[1],
      exif: { lensModel: 'Old Lens', focalLength: '35mm', aperture: 'f/2' },
    };

    const next = applyMetadataBatch(prev, ['G_00001', 'G_00002'], 'New Lens', '', 'f/1.4');
    expect(next[0]).toBe(prev[0]);
    expect(next[1].hasXmp).toBe(true);
    expect(next[1].exif).toEqual({
      lensModel: 'New Lens',
      focalLength: '35mm',
      aperture: 'f/1.4',
    });
    expect(next[2].hasXmp).toBe(true);
    expect(next[2].exif).toEqual({
      lensModel: 'New Lens',
      focalLength: undefined,
      aperture: 'f/1.4',
    });
  });
});

describe('createPatchBatcher', () => {
  it('flushes first item immediately, then coalesces on maxItems and swaps to a fresh Map each flush', () => {
    const seen: ReadonlyMap<string, Partial<PhotoGroupInfo>>[] = [];
    const batcher = createPatchBatcher((m) => seen.push(m), {
      maxItems: 3,
      intervalMs: 1000,
      now: () => 0,
    });

    // First item flushes immediately for instant optimistic feedback
    batcher.add('A', { rating: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0].size).toBe(1);

    // Subsequent items coalesce until maxItems
    batcher.add('B', { rating: 2 });
    batcher.add('C', { rating: 3 });
    expect(seen).toHaveLength(1);

    batcher.add('D', { rating: 4 });
    expect(seen).toHaveLength(2);
    expect(seen[1].size).toBe(3);

    batcher.add('E', { rating: 5 });
    batcher.flush();
    expect(seen).toHaveLength(3);
    expect(seen[0].size).toBe(1);
    expect(seen[1].size).toBe(3);
    expect(seen[2].size).toBe(1);
    expect(seen[2].get('E')).toEqual({ rating: 5 });
  });

  it('flushes on intervalMs threshold even below maxItems', () => {
    let clock = 0;
    const onFlush = vi.fn();
    const batcher = createPatchBatcher(onFlush, {
      maxItems: 32,
      intervalMs: 100,
      flushFirst: false,
      now: () => clock,
    });

    batcher.add('A', { rating: 1 });
    expect(onFlush).toHaveBeenCalledTimes(0);

    clock = 100;
    batcher.add('B', { rating: 2 });
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0][0].size).toBe(2);
  });
});

describe('performance benchmark: 10,000 groups × 500 patches', () => {
  it('batch patchGroups is at least 5x faster than per-item patchGroup loop and Set metadata beats Array.includes', () => {
    const groups = makeLibrary(10_000);
    const targetIds = Array.from({ length: 500 }, (_, i) => `G_${String(i * 20).padStart(5, '0')}`);
    const patchMap = new Map<string, Partial<PhotoGroupInfo>>(
      targetIds.map((id) => [id, { rating: 5, flag: 'pick', label: 'Red' }]),
    );

    // Warmup JIT
    applyGroupPatches(groups, patchMap);
    applyMetadataBatch(groups, targetIds, '50mm f/1.2', '50mm', 'f/1.2');

    // Baseline: per-item patchGroup loop (O(M * N))
    const t0 = performance.now();
    let baselineGroups = groups;
    for (const [id, patch] of patchMap) {
      baselineGroups = baselineGroups.map((g) => (g.id === id ? { ...g, ...patch } : g));
    }
    const baselinePatchMs = performance.now() - t0;

    // Post-fix: single Map-backed patchGroups pass (O(N + M))
    const t1 = performance.now();
    const batchGroups = applyGroupPatches(groups, patchMap);
    const batchPatchMs = performance.now() - t1;

    const lensModel: string = '50mm f/1.2';
    const focalLength: string = '50mm';
    const aperture: string = 'f/1.2';

    // Baseline: metadata update with Array.includes (O(M * N))
    const t2 = performance.now();
    const baselineMeta = groups.map((g) =>
      targetIds.includes(g.id)
        ? {
            ...g,
            hasXmp: true,
            exif: {
              ...g.exif,
              lensModel: lensModel || g.exif?.lensModel,
              focalLength: focalLength || g.exif?.focalLength,
              aperture: aperture || g.exif?.aperture,
            },
          }
        : g,
    );
    const baselineMetaMs = performance.now() - t2;

    // Post-fix: metadata update with Set lookup (O(N + M))
    const t3 = performance.now();
    const batchMeta = applyMetadataBatch(groups, targetIds, lensModel, focalLength, aperture);
    const batchMetaMs = performance.now() - t3;

    // Verify functional equivalence
    expect(batchGroups).toEqual(baselineGroups);
    expect(batchMeta).toEqual(baselineMeta);

    const patchSpeedup = baselinePatchMs / Math.max(batchPatchMs, 0.001);
    const metaSpeedup = baselineMetaMs / Math.max(batchMetaMs, 0.001);
    console.info(
      `[bench 10k×500] patchGroups: baseline=${baselinePatchMs.toFixed(2)}ms vs batch=${batchPatchMs.toFixed(2)}ms (${patchSpeedup.toFixed(1)}x) | metadata: baseline=${baselineMetaMs.toFixed(2)}ms vs set=${batchMetaMs.toFixed(2)}ms (${metaSpeedup.toFixed(1)}x)`,
    );

    expect(patchSpeedup).toBeGreaterThanOrEqual(5);
    expect(batchMetaMs).toBeLessThan(baselineMetaMs);
  });
});
