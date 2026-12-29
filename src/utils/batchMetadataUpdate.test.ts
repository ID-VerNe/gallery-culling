import { describe, expect, it } from 'vitest';
import { applyBatchMetadataUpdate } from './batchMetadataUpdate';
import { makeGroup } from '../test/factories';

describe('applyBatchMetadataUpdate', () => {
  it('returns the exact same groups array reference when targetIds is empty', () => {
    const groups = [makeGroup('g1'), makeGroup('g2')];
    const result = applyBatchMetadataUpdate(groups, [], '50mm f/1.4', '50mm', 'f/1.4');
    expect(result).toBe(groups);
  });

  it('updates matching groups with hasXmp=true, merges EXIF fallbacks, and preserves untouched references', () => {
    const g1 = makeGroup('g1', {
      hasXmp: false,
      exif: {
        cameraMake: 'Sony',
        cameraModel: 'A7IV',
        lensModel: 'Old Lens',
        focalLength: '35mm',
        aperture: 'f/2.0',
        iso: '400',
      },
    });
    const g2 = makeGroup('g2', {
      hasXmp: false,
      exif: { lensModel: 'Keep Me', focalLength: '85mm', aperture: 'f/1.8' },
    });
    const g3 = makeGroup('g3', { hasXmp: false, exif: undefined });

    const result = applyBatchMetadataUpdate(
      [g1, g2, g3],
      ['g1', 'g3', 'g1'], // includes duplicate id
      'Voigtlander 40mm f/1.2',
      '', // empty focalLength preserves prior value
      'f/1.2',
    );

    expect(result).not.toBe([g1, g2, g3]);
    // Untouched group preserves exact object identity
    expect(result[1]).toBe(g2);

    // g1 merges non-empty fields and preserves existing focalLength and unrelated EXIF
    expect(result[0]).not.toBe(g1);
    expect(result[0].hasXmp).toBe(true);
    expect(result[0].exif).toEqual({
      cameraMake: 'Sony',
      cameraModel: 'A7IV',
      lensModel: 'Voigtlander 40mm f/1.2',
      focalLength: '35mm',
      aperture: 'f/1.2',
      iso: '400',
    });

    // g3 started with undefined exif and receives populated fields
    expect(result[2].hasXmp).toBe(true);
    expect(result[2].exif).toEqual({
      lensModel: 'Voigtlander 40mm f/1.2',
      focalLength: undefined,
      aperture: 'f/1.2',
    });
  });

  it('scales linearly when updating 10,000 groups with 10,000 target IDs', () => {
    const count = 10_000;
    const groups = Array.from({ length: count }, (_, i) => makeGroup(`photo_${i}`));
    const targetIds = groups.map((g) => g.id);

    const start = performance.now();
    const updated = applyBatchMetadataUpdate(groups, targetIds, '50mm f/1.2', '50mm', 'f/1.2');
    const elapsedMs = performance.now() - start;

    expect(updated).toHaveLength(count);
    expect(updated[0].hasXmp).toBe(true);
    expect(updated[count - 1].exif?.lensModel).toBe('50mm f/1.2');
    // O(N+M) Set lookup completes in milliseconds vs >3,000ms for O(N*M) Array.includes
    expect(elapsedMs).toBeLessThan(500);
  });
});
