import type { BatchRenameResult, PhotoGroupInfo, RenamedGroupMapping } from '../types';
import { fileNameOf } from './pathNormalize';

/**
 * In-place refresh of `PhotoGroupInfo[]` after a transactional batch rename or undo,
 * avoiding a full directory rescan while keeping file paths, names, and group IDs consistent.
 */
export function applyBatchRenameGroups(
  groups: PhotoGroupInfo[],
  result: BatchRenameResult,
): PhotoGroupInfo[] {
  if (result.mappings.length === 0) return groups;

  const byOldId = new Map<string, RenamedGroupMapping>();
  for (const mapping of result.mappings) {
    byOldId.set(mapping.oldGroupId, mapping);
  }

  let changed = false;
  const next = groups.map((g) => {
    const mapping = byOldId.get(g.id);
    if (!mapping) return g;
    changed = true;
    return {
      ...g,
      id: mapping.newGroupId,
      baseName: mapping.newBaseName,
      jpg:
        g.jpg && mapping.jpgPath
          ? { ...g.jpg, path: mapping.jpgPath, name: fileNameOf(mapping.jpgPath) }
          : g.jpg,
      raw:
        g.raw && mapping.rawPath
          ? { ...g.raw, path: mapping.rawPath, name: fileNameOf(mapping.rawPath) }
          : g.raw,
      edited:
        g.edited && mapping.editedPath
          ? { ...g.edited, path: mapping.editedPath, name: fileNameOf(mapping.editedPath) }
          : g.edited,
    };
  });

  return changed ? next : groups;
}

export function remapSelectedIds(
  selectedIds: Set<string>,
  result: BatchRenameResult,
): Set<string> {
  if (selectedIds.size === 0 || result.mappings.length === 0) return selectedIds;

  const byOldId = new Map<string, string>();
  for (const mapping of result.mappings) {
    byOldId.set(mapping.oldGroupId, mapping.newGroupId);
  }

  let changed = false;
  const next = new Set<string>();
  for (const id of selectedIds) {
    const remapped = byOldId.get(id);
    if (remapped && remapped !== id) {
      changed = true;
      next.add(remapped);
    } else {
      next.add(id);
    }
  }
  return changed ? next : selectedIds;
}

export function remapGroupId(
  id: string | null,
  result: BatchRenameResult,
): string | null {
  if (!id || result.mappings.length === 0) return id;
  for (const mapping of result.mappings) {
    if (mapping.oldGroupId === id) {
      return mapping.newGroupId;
    }
  }
  return id;
}
