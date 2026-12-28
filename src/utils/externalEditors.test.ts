import { describe, expect, it } from 'vitest';
import {
  areExternalEditorsEqual,
  getConfiguredExternalEditors,
  getDefaultExternalEditor,
  inferEditorNameFromPath,
  normalizeExternalEditors,
  syncLegacyPhotoshopPath,
} from './externalEditors';
import type { ExternalEditorProfile } from '../types';

describe('externalEditors utilities', () => {
  it('migrates legacy photoshopPath when externalEditors is empty', () => {
    const result = normalizeExternalEditors([], 'C:/Program Files/Adobe/Photoshop.exe');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      name: 'Adobe Photoshop',
      path: 'C:/Program Files/Adobe/Photoshop.exe',
      isDefault: true,
    });
  });

  it('normalizes duplicate ids and guarantees exactly one default editor', () => {
    const raw: ExternalEditorProfile[] = [
      { id: 'ed', name: 'Photoshop', path: 'C:/ps.exe', isDefault: false },
      { id: 'ed', name: 'Capture One', path: 'C:/c1.exe', isDefault: false },
    ];
    const normalized = normalizeExternalEditors(raw, '');
    expect(normalized).toHaveLength(2);
    expect(normalized[0].id).not.toBe(normalized[1].id);
    expect(normalized.filter((e) => e.isDefault)).toHaveLength(1);
    expect(normalized[0].isDefault).toBe(true);
  });

  it('filters out blank paths in getConfiguredExternalEditors and resolves default', () => {
    const raw: ExternalEditorProfile[] = [
      { id: 'a', name: 'Empty', path: '   ', isDefault: true },
      { id: 'b', name: 'Lightroom', path: 'C:/lr.exe', isDefault: false },
    ];
    const configured = getConfiguredExternalEditors(raw);
    expect(configured).toHaveLength(1);
    expect(configured[0].id).toBe('b');
    expect(configured[0].isDefault).toBe(true);
    expect(getDefaultExternalEditor(raw)?.path).toBe('C:/lr.exe');
    expect(syncLegacyPhotoshopPath(raw)).toBe('C:/lr.exe');
  });

  it('infers friendly names from common executable paths', () => {
    expect(inferEditorNameFromPath('C:\\Adobe\\Photoshop.exe')).toBe('Adobe Photoshop');
    expect(inferEditorNameFromPath('/Applications/Lightroom Classic.app')).toBe('Adobe Lightroom');
    expect(inferEditorNameFromPath('/Applications/Capture One 23.app')).toBe('Capture One');
    expect(inferEditorNameFromPath('C:/Tools/AffinityPhoto.exe')).toBe('AffinityPhoto');
  });

  it('compares editor lists deeply in areExternalEditorsEqual', () => {
    const a: ExternalEditorProfile[] = [
      { id: '1', name: 'PS', path: 'C:/ps.exe', isDefault: true },
    ];
    const b: ExternalEditorProfile[] = [
      { id: '1', name: 'PS', path: 'C:/ps.exe', isDefault: true },
    ];
    const c: ExternalEditorProfile[] = [
      { id: '1', name: 'PS', path: 'C:/ps2.exe', isDefault: true },
    ];
    expect(areExternalEditorsEqual(a, b)).toBe(true);
    expect(areExternalEditorsEqual(a, c)).toBe(false);
  });
});
