import { describe, expect, it } from 'vitest';
import type { PhotoGroupInfo } from '../types';
import {
  collectCleanupPaths,
  expandGroupCleanupPaths,
  formatCleanupSize,
  getRejectedGroups,
  partitionCleanedGroups,
  replaceExtension,
  summarizeRejectedGroups,
} from './rejectedCleanup';

function makeGroup(overrides: Partial<PhotoGroupInfo> = {}): PhotoGroupInfo {
  return {
    id: overrides.id ?? 'g1',
    baseName: overrides.baseName ?? 'DSC0001',
    jpg: overrides.jpg,
    raw: overrides.raw,
    edited: overrides.edited,
    status: overrides.status ?? 'COMPLETE',
    rating: overrides.rating ?? 0,
    flag: overrides.flag ?? 'reject',
    label: overrides.label ?? '',
    hasXmp: overrides.hasXmp ?? false,
    hasAcr: overrides.hasAcr ?? false,
    retouched: overrides.retouched ?? false,
  };
}

describe('rejectedCleanup 工具函数', () => {
  it('replaceExtension 只替换文件名扩展名，不误伤目录中的点号', () => {
    expect(replaceExtension('D:/shoot.v2/RAW/IMG_001.ARW', 'xmp')).toBe(
      'D:/shoot.v2/RAW/IMG_001.xmp',
    );
    expect(replaceExtension('D:\\shoot.v2\\JPG\\IMG_001.JPG', 'acr')).toBe(
      'D:\\shoot.v2\\JPG\\IMG_001.acr',
    );
    expect(replaceExtension('D:/shoot.v2/noext', 'xmp')).toBe('D:/shoot.v2/noext.xmp');
  });

  it('getRejectedGroups 只返回 flag === reject 的照片组', () => {
    const groups = [
      makeGroup({ id: 'a', flag: 'pick' }),
      makeGroup({ id: 'b', flag: 'reject' }),
      makeGroup({ id: 'c', flag: 'none' }),
      makeGroup({ id: 'd', flag: 'reject' }),
    ];
    expect(getRejectedGroups(groups).map((g) => g.id)).toEqual(['b', 'd']);
  });

  it('summarizeRejectedGroups 默认排除精修体积，仅在 includeEdited: true 时计入体积', () => {
    const groups = [
      makeGroup({
        id: 'g1',
        jpg: { name: 'A.JPG', extension: 'jpg', path: 'D:/JPG/A.JPG', size: 5_000_000, mtime: 1 },
        raw: { name: 'A.ARW', extension: 'arw', path: 'D:/RAW/A.ARW', size: 25_000_000, mtime: 1 },
        edited: { name: 'A_edit.tif', extension: 'tif', path: 'D:/JPG/A_edit.tif', size: 10_000_000, mtime: 1 },
        hasXmp: true,
        hasAcr: true,
      }),
      makeGroup({
        id: 'g2',
        status: 'RAW_ONLY',
        raw: { name: 'B.ARW', extension: 'arw', path: 'D:/RAW/B.ARW', size: 20_000_000, mtime: 1 },
        hasXmp: true,
        // RAW-only 即使有 hasAcr=true 也不计入非 RAW 旁车
        hasAcr: true,
      }),
    ];

    expect(summarizeRejectedGroups(groups)).toEqual({
      groupCount: 2,
      jpgCount: 1,
      rawCount: 2,
      editedCount: 1,
      sidecarCount: 3, // g1 的 xmp + acr，加上 g2 的 xmp
      estimatedBytes: 50_000_000, // 默认不含 A_edit.tif 的 10MB
    });

    expect(summarizeRejectedGroups(groups, { includeEdited: true })).toEqual({
      groupCount: 2,
      jpgCount: 1,
      rawCount: 2,
      editedCount: 1,
      sidecarCount: 3,
      estimatedBytes: 60_000_000,
    });
  });

  it('expandGroupCleanupPaths 默认排除精修成果，显式开启 includeEdited 时才纳入', () => {
    const group = makeGroup({
      jpg: { name: 'A.JPG', extension: 'jpg', path: 'D:/shoot/A.JPG', size: 100, mtime: 1 },
      raw: { name: 'A.ARW', extension: 'arw', path: 'D:/shoot/A.ARW', size: 200, mtime: 1 },
      edited: { name: 'A_edit.jpg', extension: 'jpg', path: 'D:/shoot/A_edit.jpg', size: 150, mtime: 1 },
      hasXmp: true,
      hasAcr: true,
    });

    expect(expandGroupCleanupPaths(group)).toEqual([
      'D:/shoot/A.JPG',
      'D:/shoot/A.ARW',
      'D:/shoot/A.xmp',
      'D:/shoot/A.acr',
    ]);

    expect(expandGroupCleanupPaths(group, { includeEdited: true })).toEqual([
      'D:/shoot/A.JPG',
      'D:/shoot/A.ARW',
      'D:/shoot/A_edit.jpg',
      'D:/shoot/A.xmp',
      'D:/shoot/A.acr',
    ]);
  });

  it('partitionCleanedGroups 在默认排除精修时不移除仅含精修的组', () => {
    const editedOnly = makeGroup({
      id: 'e1',
      edited: { name: 'E_edit.tif', extension: 'tif', path: 'D:/JPG/E_edit.tif', size: 100, mtime: 1 },
    });

    expect(partitionCleanedGroups([editedOnly], [])).toEqual({
      cleanedGroupIds: [],
      failedGroupIds: [],
    });

    expect(partitionCleanedGroups([editedOnly], [], { includeEdited: true })).toEqual({
      cleanedGroupIds: ['e1'],
      failedGroupIds: [],
    });
  });

  it('collectCleanupPaths 跨组去重', () => {
    const g1 = makeGroup({
      id: 'g1',
      jpg: { name: 'A.JPG', extension: 'jpg', path: 'D:/shoot/A.JPG', size: 100, mtime: 1 },
      hasXmp: true,
    });
    const g2 = makeGroup({
      id: 'g2',
      jpg: { name: 'A.JPG', extension: 'jpg', path: 'd:\\shoot\\A.jpg', size: 100, mtime: 1 },
      hasXmp: true,
    });
    expect(collectCleanupPaths([g1, g2])).toEqual(['D:/shoot/A.JPG', 'D:/shoot/A.xmp']);
  });

  it('partitionCleanedGroups 在组内任意文件（含磁盘展开的旁车）失败时保留该组', () => {
    const g1 = makeGroup({
      id: 'g1',
      jpg: { name: 'A.JPG', extension: 'jpg', path: 'D:/JPG/A.JPG', size: 100, mtime: 1 },
      raw: { name: 'A.ARW', extension: 'arw', path: 'D:/RAW/A.ARW', size: 200, mtime: 1 },
      hasXmp: false,
    });
    const g2 = makeGroup({
      id: 'g2',
      jpg: { name: 'B.JPG', extension: 'jpg', path: 'D:/JPG/B.JPG', size: 100, mtime: 1 },
      raw: { name: 'B.ARW', extension: 'arw', path: 'D:/RAW/B.ARW', size: 200, mtime: 1 },
      hasXmp: false,
    });

    // 即使 g2 的 hasXmp 在内存里是 false，只要后端报告 B.xmp 失败，g2 也必须保留。
    const partitioned = partitionCleanedGroups([g1, g2], ['d:\\raw\\B.xmp']);
    expect(partitioned).toEqual({
      cleanedGroupIds: ['g1'],
      failedGroupIds: ['g2'],
    });
  });

  it('formatCleanupSize 格式化字节数', () => {
    expect(formatCleanupSize(0)).toBe('0 B');
    expect(formatCleanupSize(512)).toBe('512 B');
    expect(formatCleanupSize(1024 * 1024 * 2.5)).toBe('2.50 MB');
    expect(formatCleanupSize(1024 * 1024 * 1024 * 1.14)).toBe('1.14 GB');
  });
});
