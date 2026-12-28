import type { ExternalEditorProfile } from '../types';

export const LEGACY_PHOTOSHOP_EDITOR_ID = 'photoshop-default';

export function buildExternalEditorId(name: string, index: number): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `${slug}-${index + 1}` : `editor-${index + 1}`;
}

/**
 * Normalize configured external editors and seamlessly migrate legacy `photoshopPath`
 * when `externalEditors` has not yet been populated.
 */
export function normalizeExternalEditors(
  editors?: ExternalEditorProfile[] | null,
  legacyPhotoshopPath?: string | null,
): ExternalEditorProfile[] {
  const source = Array.isArray(editors) ? editors : [];
  const cleaned: ExternalEditorProfile[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < source.length; i += 1) {
    const item = source[i];
    if (!item) continue;
    const path = (item.path ?? '').trim();
    const name = (item.name ?? '').trim();
    if (!path && !name) continue;
    let id = (item.id ?? '').trim() || buildExternalEditorId(name || 'editor', i);
    while (seenIds.has(id)) {
      id = `${id}-${i + 1}`;
    }
    seenIds.add(id);
    cleaned.push({
      id,
      name: name || inferEditorNameFromPath(path) || `编辑器 ${cleaned.length + 1}`,
      path,
      isDefault: Boolean(item.isDefault),
    });
  }

  if (cleaned.length === 0) {
    const legacyPath = (legacyPhotoshopPath ?? '').trim();
    if (legacyPath) {
      return [
        {
          id: LEGACY_PHOTOSHOP_EDITOR_ID,
          name: inferEditorNameFromPath(legacyPath) || 'Adobe Photoshop',
          path: legacyPath,
          isDefault: true,
        },
      ];
    }
    return [];
  }

  const firstDefaultIdx = cleaned.findIndex((item) => item.isDefault);
  const resolvedDefaultIdx = firstDefaultIdx >= 0 ? firstDefaultIdx : 0;
  return cleaned.map((item, idx) => ({
    ...item,
    isDefault: idx === resolvedDefaultIdx,
  }));
}

/**
 * Return only editors with a non-empty executable path (usable for launching).
 */
export function getConfiguredExternalEditors(
  editors?: ExternalEditorProfile[] | null,
  legacyPhotoshopPath?: string | null,
): ExternalEditorProfile[] {
  const normalized = normalizeExternalEditors(editors, legacyPhotoshopPath);
  const valid = normalized.filter((item) => item.path.trim().length > 0);
  if (valid.length === 0) return [];
  const hasDefault = valid.some((item) => item.isDefault);
  if (hasDefault) return valid;
  return valid.map((item, idx) => ({ ...item, isDefault: idx === 0 }));
}

export function getDefaultExternalEditor(
  editors?: ExternalEditorProfile[] | null,
  legacyPhotoshopPath?: string | null,
): ExternalEditorProfile | null {
  const configured = getConfiguredExternalEditors(editors, legacyPhotoshopPath);
  return configured.find((item) => item.isDefault) ?? configured[0] ?? null;
}

/**
 * Keep legacy `photoshopPath` synchronized with the default editor's path
 * so older code paths (e.g. Luminar roundtrip or downgraded installs) keep working.
 */
export function syncLegacyPhotoshopPath(
  editors?: ExternalEditorProfile[] | null,
  fallbackPath = '',
): string {
  const defaultEditor = getDefaultExternalEditor(editors, fallbackPath);
  return defaultEditor?.path ?? '';
}

export function inferEditorNameFromPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return '';
  const segments = trimmed.split(/[/\\]+/).filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  const stripped = last.replace(/\.(exe|app|lnk|cmd|bat)$/i, '');
  if (!stripped) return '';
  if (/photoshop/i.test(stripped)) return 'Adobe Photoshop';
  if (/lightroom/i.test(stripped)) return 'Adobe Lightroom';
  if (/capture\s*one/i.test(stripped)) return 'Capture One';
  if (/luminar/i.test(stripped)) return 'Luminar';
  return stripped;
}

export function areExternalEditorsEqual(
  a?: ExternalEditorProfile[] | null,
  b?: ExternalEditorProfile[] | null,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (
      l.id !== r.id ||
      l.name !== r.name ||
      l.path !== r.path ||
      Boolean(l.isDefault) !== Boolean(r.isDefault)
    ) {
      return false;
    }
  }
  return true;
}
