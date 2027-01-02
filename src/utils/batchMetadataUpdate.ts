import type { IptcPatch, PhotoGroupInfo } from '../types';

function dedupeKeywords(keywords: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keywords) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Pure helper for applying batch lens EXIF and/or IPTC metadata updates to photo groups.
 * Uses a Set for O(1) ID membership lookup instead of O(M) Array.includes per group.
 * Returns the original `groups` reference unchanged when `targetIds` is empty.
 */
export function applyBatchMetadataUpdate(
  groups: PhotoGroupInfo[],
  targetIds: readonly string[],
  lensModel: string,
  focalLength: string,
  aperture: string,
  iptc?: IptcPatch,
): PhotoGroupInfo[] {
  if (targetIds.length === 0) return groups;

  const targetIdSet = new Set(targetIds);
  const hasLensPatch = Boolean(lensModel || focalLength || aperture);
  return groups.map((g) => {
    if (!targetIdSet.has(g.id)) return g;

    const next: PhotoGroupInfo = {
      ...g,
      hasXmp: true,
    };

    if (hasLensPatch || !iptc) {
      next.exif = {
        ...g.exif,
        lensModel: lensModel || g.exif?.lensModel,
        focalLength: focalLength || g.exif?.focalLength,
        aperture: aperture || g.exif?.aperture,
      };
    }

    if (iptc) {
      if (iptc.keywords !== undefined) {
        const merged =
          iptc.keywordMergeMode === 'replace'
            ? dedupeKeywords(iptc.keywords)
            : dedupeKeywords([...(g.keywords ?? []), ...iptc.keywords]);
        next.keywords = merged.length > 0 ? merged : undefined;
      }
      if (iptc.caption !== undefined) {
        next.caption = iptc.caption.trim() || undefined;
      }
      if (iptc.headline !== undefined) {
        next.headline = iptc.headline.trim() || undefined;
      }
      if (iptc.creator !== undefined) {
        next.creator = iptc.creator.trim() || undefined;
      }
      if (iptc.copyright !== undefined) {
        next.copyright = iptc.copyright.trim() || undefined;
      }
    }

    return next;
  });
}
