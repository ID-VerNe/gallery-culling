import type { PhotoGroupInfo } from '../types';

/**
 * Pure helper for applying batch lens metadata updates to photo groups.
 * Uses a Set for O(1) ID membership lookup instead of O(M) Array.includes per group.
 * Returns the original `groups` reference unchanged when `targetIds` is empty.
 */
export function applyBatchMetadataUpdate(
  groups: PhotoGroupInfo[],
  targetIds: readonly string[],
  lensModel: string,
  focalLength: string,
  aperture: string,
): PhotoGroupInfo[] {
  if (targetIds.length === 0) return groups;

  const targetIdSet = new Set(targetIds);
  return groups.map((g) => {
    if (!targetIdSet.has(g.id)) return g;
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
}
