import { describe, expect, it } from 'vitest';
import { makeGroup } from '../test/factories';
import { parseQuery } from './queryMatch';
import {
  countActiveFilters,
  EMPTY_LIBRARY_FILTER,
  evaluateLibraryFilter,
  isLibraryFilterActive,
  matchesLibraryFilter,
  toggleArrayValue,
  usesExifColumnFilter,
  type LibraryFilterState,
} from './libraryFilter';
import type { PhotoGroupInfo } from '../types';

const SAMPLE_GROUPS: PhotoGroupInfo[] = [
  makeGroup('p1', {
    baseName: 'DSC_0001',
    rating: 5,
    flag: 'pick',
    label: 'Red',
    retouched: true,
    exif: {
      dateTime: '2024:06:15 09:12:00',
      cameraMake: 'SONY',
      cameraModel: 'ILCE-7M4',
      lensModel: 'FE 35mm F1.4 GM',
      focalLength: '35mm',
      iso: '100',
    },
  }),
  makeGroup('p2', {
    baseName: 'DSC_0002',
    rating: 3,
    flag: 'pick',
    label: 'Yellow',
    retouched: false,
    exif: {
      dateTime: '2024:06:15 10:30:00',
      cameraMake: 'SONY',
      cameraModel: 'ILCE-7M4',
      lensModel: 'FE 85mm F1.4 GM',
      focalLength: '85mm',
      iso: '400',
    },
  }),
  makeGroup('p3', {
    baseName: 'DSC_0003',
    rating: 0,
    flag: 'reject',
    label: undefined,
    retouched: false,
    exif: {
      dateTime: '2024:06:16 14:20:00',
      cameraMake: 'Canon',
      cameraModel: 'EOS R5',
      lensModel: 'RF 50mm F1.2L',
      focalLength: '50mm',
      iso: '1600',
    },
  }),
  makeGroup('p4', {
    baseName: 'DSC_0004',
    rating: 0,
    flag: 'none',
    label: 'Blue',
    retouched: true,
    exif: undefined,
  }),
  makeGroup('p5', {
    baseName: 'DSC_0005',
    rating: 4,
    flag: 'none',
    label: undefined,
    retouched: false,
    exif: {
      dateTime: '2024:06:16 18:05:00',
      cameraMake: 'SONY',
      cameraModel: 'ILCE-7M4',
      lensModel: 'FE 35mm F1.4 GM',
      focalLength: '35mm',
      iso: '3200',
    },
  }),
];

describe('libraryFilter —— 属性胶囊、OR/AND 语义与级联 EXIF 分面', () => {
  it('空筛选状态全量放行并统计属性计数与四列分面', () => {
    const res = evaluateLibraryFilter(SAMPLE_GROUPS, EMPTY_LIBRARY_FILTER, parseQuery(''));
    expect(isLibraryFilterActive(EMPTY_LIBRARY_FILTER)).toBe(false);
    expect(usesExifColumnFilter(EMPTY_LIBRARY_FILTER)).toBe(false);
    expect(countActiveFilters(EMPTY_LIBRARY_FILTER, '')).toBe(0);
    expect(res.visibleGroups).toHaveLength(5);
    expect(res.attributeCounts.pick).toBe(2);
    expect(res.attributeCounts.reject).toBe(1);
    expect(res.attributeCounts.unflagged).toBe(2);
    expect(res.attributeCounts.unrated).toBe(2);
    expect(res.attributeCounts.stars[5]).toBe(1);
    expect(res.attributeCounts.stars[4]).toBe(1);
    expect(res.attributeCounts.stars[3]).toBe(1);
    expect(res.attributeCounts.labels.Red).toBe(1);
    expect(res.attributeCounts.labels.Yellow).toBe(1);
    expect(res.attributeCounts.labels.Blue).toBe(1);
    expect(res.attributeCounts.labels.none).toBe(2);
    expect(res.attributeCounts.retouched).toBe(2);
    expect(res.attributeCounts.unretouched).toBe(3);
    expect(res.missingExifCount).toBe(0);
    expect(res.facets.dates.map((b) => [b.value, b.count])).toEqual([
      ['2024-06-16', 2],
      ['2024-06-15', 2],
    ]);
    expect(res.facets.cameras.map((b) => [b.value, b.count])).toEqual([
      ['ILCE-7M4', 3],
      ['EOS R5', 1],
    ]);
  });

  it('同维度多选按 OR，跨维度按 AND', () => {
    const filter: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      flags: ['pick', 'none'], // p1, p2, p4, p5
      labels: ['Red', 'Blue'], // p1, p4
    };
    const res = evaluateLibraryFilter(SAMPLE_GROUPS, filter, parseQuery(''));
    expect(res.visibleGroups.map((g) => g.id)).toEqual(['p1', 'p4']);
    expect(countActiveFilters(filter, '')).toBe(2);
  });

  it('支持 0-5 星比较符 (>=, <=, =) 与独立未评 (0★) 开关', () => {
    const ge4: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      rating: { op: '>=', value: 4 },
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, ge4, parseQuery('')).visibleGroups.map((g) => g.id),
    ).toEqual(['p1', 'p5']);

    const le3: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      rating: { op: '<=', value: 3 },
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, le3, parseQuery('')).visibleGroups.map((g) => g.id),
    ).toEqual(['p2', 'p3', 'p4']);

    const eq3: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      rating: { op: '=', value: 3 },
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, eq3, parseQuery('')).visibleGroups.map((g) => g.id),
    ).toEqual(['p2']);

    const unratedOnly: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      unrated: true,
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, unratedOnly, parseQuery('')).visibleGroups.map(
        (g) => g.id,
      ),
    ).toEqual(['p3', 'p4']);

    // 独立未评 (0★) 与星级比较符并存时按 OR 合并：0★ 或 ≥5★
    const unratedOr5: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      rating: { op: '>=', value: 5 },
      unrated: true,
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, unratedOr5, parseQuery('')).visibleGroups.map(
        (g) => g.id,
      ),
    ).toEqual(['p1', 'p3', 'p4']);
  });

  it('支持无色标 (none) 与精修状态筛选', () => {
    const unlabeled: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      labels: ['none'],
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, unlabeled, parseQuery('')).visibleGroups.map(
        (g) => g.id,
      ),
    ).toEqual(['p3', 'p5']);

    const retouched: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      retouched: 'retouched',
    };
    expect(
      evaluateLibraryFilter(SAMPLE_GROUPS, retouched, parseQuery('')).visibleGroups.map(
        (g) => g.id,
      ),
    ).toEqual(['p1', 'p4']);
  });

  it('四列 EXIF 分面按 Date → Camera → Lens → Focal/ISO 级联收窄并报告缺 EXIF 数量', () => {
    // 选定拍摄日期 2024-06-15：应级联收窄相机只剩 SONY ILCE-7M4，镜头只剩 35mm & 85mm
    const byDate: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      dates: ['2024-06-15'],
    };
    expect(usesExifColumnFilter(byDate)).toBe(true);
    const res = evaluateLibraryFilter(SAMPLE_GROUPS, byDate, parseQuery(''));
    expect(res.visibleGroups.map((g) => g.id)).toEqual(['p1', 'p2']);
    expect(res.missingExifCount).toBe(1);
    expect(res.facets.cameras.map((b) => [b.value, b.count])).toEqual([['ILCE-7M4', 2]]);
    expect(res.facets.lenses.map((b) => [b.value, b.count])).toEqual([
      ['FE 35mm F1.4 GM', 1],
      ['FE 85mm F1.4 GM', 1],
    ]);

    // 再叠加镜头 + ISO 第四列
    const withIso: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      fourthDim: 'iso',
      cameras: ['ILCE-7M4'],
      isos: ['100', '3200'],
    };
    const resIso = evaluateLibraryFilter(SAMPLE_GROUPS, withIso, parseQuery(''));
    expect(resIso.visibleGroups.map((g) => g.id)).toEqual(['p1', 'p5']);
  });

  it('视觉筛选与文本查询语法共享统一求值引擎（AND 交集）', () => {
    const filter: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      cameras: ['ILCE-7M4'],
    };
    const query = parseQuery('date:2024-06-15 label:red|yellow');
    const res = evaluateLibraryFilter(SAMPLE_GROUPS, filter, query);
    expect(res.visibleGroups.map((g) => g.id)).toEqual(['p1', 'p2']);
    expect(matchesLibraryFilter(SAMPLE_GROUPS[0], filter)).toBe(true);
    expect(matchesLibraryFilter(SAMPLE_GROUPS[2], filter)).toBe(false);
  });

  it('toggleArrayValue 正确切换数组成员', () => {
    expect(toggleArrayValue(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggleArrayValue(['a', 'b'], 'a')).toEqual(['b']);
  });

  it('10,000 张照片单遍求值耗时保持在交互预算内', () => {
    const big: PhotoGroupInfo[] = Array.from({ length: 10_000 }, (_, i) =>
      makeGroup(`p${i}`, {
        baseName: `DSC_${String(i).padStart(5, '0')}`,
        rating: ((i * 5 + 3) % 6) as 0 | 1 | 2 | 3 | 4 | 5,
        flag: i % 3 === 0 ? 'pick' : i % 3 === 1 ? 'reject' : 'none',
        label: i % 5 === 0 ? 'Red' : i % 5 === 1 ? 'Yellow' : undefined,
        exif: {
          dateTime: `2024:06:${String((i % 20) + 1).padStart(2, '0')} 10:00:00`,
          cameraMake: i % 2 === 0 ? 'SONY' : 'Canon',
          cameraModel: i % 2 === 0 ? 'ILCE-7M4' : 'EOS R5',
          lensModel: i % 2 === 0 ? 'FE 35mm F1.4 GM' : 'RF 50mm F1.2L',
          focalLength: i % 2 === 0 ? '35mm' : '50mm',
          iso: String(100 * (1 << (i % 5))),
        },
      }),
    );

    const filter: LibraryFilterState = {
      ...EMPTY_LIBRARY_FILTER,
      flags: ['pick'],
      rating: { op: '>=', value: 3 },
      cameras: ['ILCE-7M4'],
    };

    const start = performance.now();
    const res = evaluateLibraryFilter(big, filter, parseQuery('iso>=200'));
    const elapsed = performance.now() - start;

    expect(res.visibleGroups.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(250);
  });
});
