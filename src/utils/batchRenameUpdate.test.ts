import { describe, expect, it } from 'vitest';
import type { BatchRenameResult, PhotoGroupInfo } from '../types';
import { applyBatchMetadataUpdate } from './batchMetadataUpdate';
import {
  applyBatchRenameGroups,
  remapGroupId,
  remapSelectedIds,
} from './batchRenameUpdate';

const makeGroup = (overrides: Partial<PhotoGroupInfo> = {}): PhotoGroupInfo => ({
  id: 'IMG_0001',
  baseName: 'IMG_0001',
  status: 'COMPLETE',
  jpg: {
    path: '/shoot/IMG_0001.JPG',
    name: 'IMG_0001.JPG',
    size: 1000,
    mtime: 100,
    extension: 'JPG',
  },
  raw: {
    path: '/shoot/IMG_0001.ARW',
    name: 'IMG_0001.ARW',
    size: 5000,
    mtime: 100,
    extension: 'ARW',
  },
  edited: {
    path: '/shoot/IMG_0001_edit.jpg',
    name: 'IMG_0001_edit.jpg',
    size: 1200,
    mtime: 120,
    extension: 'jpg',
  },
  hasXmp: true,
  retouched: false,
  rating: 4,
  flag: 'pick',
  label: 'red',
  keywords: ['人像', '外景'],
  caption: '旧说明',
  ...overrides,
});

describe('applyBatchRenameGroups & ID remappers', () => {
  it('updates group id, baseName, and paired file paths/names in place without rescanning', () => {
    const g1 = makeGroup();
    const g2 = makeGroup({
      id: 'IMG_0002',
      baseName: 'IMG_0002',
      jpg: { path: '/shoot/IMG_0002.JPG', name: 'IMG_0002.JPG', size: 1000, mtime: 100, extension: 'JPG' },
      raw: undefined,
      edited: undefined,
      status: 'JPG_ONLY',
    });

    const result: BatchRenameResult = {
      renamedGroups: 1,
      renamedFiles: 4,
      canUndo: true,
      mappings: [
        {
          oldGroupId: 'IMG_0001',
          newGroupId: '20260501_001',
          oldBaseName: 'IMG_0001',
          newBaseName: '20260501_001',
          jpgPath: '/shoot/20260501_001.JPG',
          rawPath: '/shoot/20260501_001.ARW',
          editedPath: '/shoot/20260501_001_edit.jpg',
        },
      ],
    };

    const updated = applyBatchRenameGroups([g1, g2], result);
    expect(updated[0].id).toBe('20260501_001');
    expect(updated[0].baseName).toBe('20260501_001');
    expect(updated[0].jpg?.path).toBe('/shoot/20260501_001.JPG');
    expect(updated[0].jpg?.name).toBe('20260501_001.JPG');
    expect(updated[0].raw?.path).toBe('/shoot/20260501_001.ARW');
    expect(updated[0].raw?.name).toBe('20260501_001.ARW');
    expect(updated[0].edited?.path).toBe('/shoot/20260501_001_edit.jpg');
    expect(updated[1]).toBe(g2);

    const remappedSel = remapSelectedIds(new Set(['IMG_0001', 'IMG_0002']), result);
    expect(Array.from(remappedSel)).toEqual(['20260501_001', 'IMG_0002']);
    expect(remapGroupId('IMG_0001', result)).toBe('20260501_001');
    expect(remapGroupId('IMG_0002', result)).toBe('IMG_0002');
  });
});

describe('applyBatchMetadataUpdate with IPTC patch', () => {
  it('appends and deduplicates keywords in append mode while updating caption/creator', () => {
    const g1 = makeGroup();
    const updated = applyBatchMetadataUpdate([g1], ['IMG_0001'], '', '', '', {
      keywords: ['外景', '夜景'],
      keywordMergeMode: 'append',
      caption: '新说明',
      creator: '张三',
    });

    expect(updated[0].keywords).toEqual(['人像', '外景', '夜景']);
    expect(updated[0].caption).toBe('新说明');
    expect(updated[0].creator).toBe('张三');
  });

  it('replaces keywords in replace mode', () => {
    const g1 = makeGroup();
    const updated = applyBatchMetadataUpdate([g1], ['IMG_0001'], '', '', '', {
      keywords: ['商业'],
      keywordMergeMode: 'replace',
    });

    expect(updated[0].keywords).toEqual(['商业']);
    expect(updated[0].caption).toBe('旧说明');
  });
});
