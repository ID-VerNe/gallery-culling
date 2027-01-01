import { describe, expect, it } from 'vitest';
import {
  defaultSortDirection,
  SORT_ORDER_LABELS,
  SORT_ORDER_OPTIONS,
  sortDirectionLabel,
  sortPhotoGroups,
} from './sortPhotoGroups';
import { makeFile, makeGroup } from '../test/factories';
import type { PhotoGroupInfo } from '../types';

function photo(
  baseName: string,
  over: Partial<PhotoGroupInfo> = {},
): PhotoGroupInfo {
  return makeGroup(baseName.toLowerCase(), {
    baseName,
    jpg: makeFile(`/shoot/${baseName}.JPG`, { mtime: 100 }),
    ...over,
  });
}

describe('defaultSortDirection', () => {
  it('星级默认降序，其余排序键默认升序', () => {
    expect(defaultSortDirection('rating')).toBe('desc');
    expect(defaultSortDirection('time_filename')).toBe('asc');
    expect(defaultSortDirection('filename')).toBe('asc');
    expect(defaultSortDirection('flag')).toBe('asc');
    expect(defaultSortDirection('color_label')).toBe('asc');
    expect(defaultSortDirection('camera_model')).toBe('asc');
  });
});

describe('SORT_ORDER_OPTIONS 与 sortDirectionLabel', () => {
  it('SORT_ORDER_OPTIONS 与 SORT_ORDER_LABELS 保持顺序与中性文案一致', () => {
    expect(SORT_ORDER_OPTIONS).toEqual([
      { value: 'time_filename', label: SORT_ORDER_LABELS.time_filename },
      { value: 'filename', label: SORT_ORDER_LABELS.filename },
      { value: 'rating', label: SORT_ORDER_LABELS.rating },
      { value: 'flag', label: SORT_ORDER_LABELS.flag },
      { value: 'color_label', label: SORT_ORDER_LABELS.color_label },
      { value: 'camera_model', label: SORT_ORDER_LABELS.camera_model },
    ]);
    expect(SORT_ORDER_LABELS.rating).toBe('星级');
  });

  it('为全部 6 个排序键在升序/降序下返回准确中文顺序说明', () => {
    expect(sortDirectionLabel('time_filename', 'asc')).toBe('从早到晚');
    expect(sortDirectionLabel('time_filename', 'desc')).toBe('从晚到早');
    expect(sortDirectionLabel('filename', 'asc')).toBe('A 到 Z');
    expect(sortDirectionLabel('filename', 'desc')).toBe('Z 到 A');
    expect(sortDirectionLabel('rating', 'asc')).toBe('0 到 5 星');
    expect(sortDirectionLabel('rating', 'desc')).toBe('5 到 0 星');
    expect(sortDirectionLabel('flag', 'asc')).toBe('保留到淘汰');
    expect(sortDirectionLabel('flag', 'desc')).toBe('淘汰到保留');
    expect(sortDirectionLabel('color_label', 'asc')).toBe('红到紫');
    expect(sortDirectionLabel('color_label', 'desc')).toBe('紫到红');
    expect(sortDirectionLabel('camera_model', 'asc')).toBe('A 到 Z');
    expect(sortDirectionLabel('camera_model', 'desc')).toBe('Z 到 A');
  });
});

describe('sortPhotoGroups', () => {
  it('不修改原数组（纯函数 / 不可变）', () => {
    const input = [photo('DSC_0003'), photo('DSC_0001'), photo('DSC_0002')];
    const snapshot = input.map((g) => g.id);

    const sorted = sortPhotoGroups(input, 'filename', 'asc');
    expect(sorted).not.toBe(input);
    expect(input.map((g) => g.id)).toEqual(snapshot);
    expect(sorted.map((g) => g.baseName)).toEqual(['DSC_0001', 'DSC_0002', 'DSC_0003']);
  });

  it('filename：支持升序与降序（忽略大小写）', () => {
    const input = [photo('img_b'), photo('IMG_A'), photo('img_c')];
    expect(sortPhotoGroups(input, 'filename', 'asc').map((g) => g.baseName)).toEqual([
      'IMG_A',
      'img_b',
      'img_c',
    ]);
    expect(sortPhotoGroups(input, 'filename', 'desc').map((g) => g.baseName)).toEqual([
      'img_c',
      'img_b',
      'IMG_A',
    ]);
  });

  it('rating：默认降序，支持切换升序，同分按 baseName 升序兜底', () => {
    const input = [
      photo('b', { rating: 5 }),
      photo('a', { rating: 1 }),
      photo('A_top', { rating: 5 }),
      photo('c', { rating: 3 }),
    ];
    expect(sortPhotoGroups(input, 'rating').map((g) => g.baseName)).toEqual([
      'A_top',
      'b',
      'c',
      'a',
    ]);
    expect(sortPhotoGroups(input, 'rating', 'asc').map((g) => g.baseName)).toEqual([
      'a',
      'c',
      'A_top',
      'b',
    ]);
  });

  it('flag：升序为 pick → none → reject，降序相反，同态按 baseName 兜底', () => {
    const input = [
      photo('d', { flag: 'reject' }),
      photo('b', { flag: 'pick' }),
      photo('c', { flag: 'none' }),
      photo('a', { flag: 'pick' }),
    ];
    expect(sortPhotoGroups(input, 'flag', 'asc').map((g) => g.baseName)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
    expect(sortPhotoGroups(input, 'flag', 'desc').map((g) => g.baseName)).toEqual([
      'd',
      'c',
      'a',
      'b',
    ]);
  });

  it('color_label：按 ColorLabel 顺序排列，无色标/未知色标在升降序下始终排在末尾', () => {
    const input = [
      photo('no_label_b', { label: '' }),
      photo('purple', { label: 'Purple' }),
      photo('red', { label: 'Red' }),
      photo('no_label_a', { label: '' }),
      photo('green', { label: 'Green' }),
      photo('yellow', { label: 'Yellow' }),
      photo('blue', { label: 'Blue' }),
    ];
    expect(sortPhotoGroups(input, 'color_label', 'asc').map((g) => g.baseName)).toEqual([
      'red',
      'yellow',
      'green',
      'blue',
      'purple',
      'no_label_a',
      'no_label_b',
    ]);
    expect(sortPhotoGroups(input, 'color_label', 'desc').map((g) => g.baseName)).toEqual([
      'purple',
      'blue',
      'green',
      'yellow',
      'red',
      'no_label_a',
      'no_label_b',
    ]);
  });

  it('camera_model：按相机型号忽略大小写排序，缺失相机型号在升降序下始终排在末尾', () => {
    const input = [
      photo('missing_b', { exif: undefined }),
      photo('sony', { exif: { cameraModel: 'Sony A7R V' } }),
      photo('canon', { exif: { cameraModel: 'Canon R5' } }),
      photo('missing_a', { exif: { cameraModel: '  ' } }),
      photo('nikon', { exif: { cameraModel: 'nikon Z8' } }),
    ];
    expect(sortPhotoGroups(input, 'camera_model', 'asc').map((g) => g.baseName)).toEqual([
      'canon',
      'nikon',
      'sony',
      'missing_a',
      'missing_b',
    ]);
    expect(sortPhotoGroups(input, 'camera_model', 'desc').map((g) => g.baseName)).toEqual([
      'sony',
      'nikon',
      'canon',
      'missing_a',
      'missing_b',
    ]);
  });

  it('time_filename：优先按 exif.dateTime 其次 mtime；缺失 dateTime 在升降序下始终排在末尾', () => {
    const input = [
      photo('no_exif_late', {
        exif: undefined,
        jpg: makeFile('/shoot/no_exif_late.JPG', { mtime: 500 }),
      }),
      photo('t2', {
        exif: { dateTime: '2025:06:01 12:00:00' },
        jpg: makeFile('/shoot/t2.JPG', { mtime: 100 }),
      }),
      photo('t1_b', {
        exif: { dateTime: '2025:06:01 10:00:00' },
        jpg: makeFile('/shoot/t1_b.JPG', { mtime: 200 }),
      }),
      photo('t1_a', {
        exif: { dateTime: '2025:06:01 10:00:00' },
        jpg: makeFile('/shoot/t1_a.JPG', { mtime: 200 }),
      }),
      photo('no_exif_early', {
        exif: {},
        jpg: makeFile('/shoot/no_exif_early.JPG', { mtime: 300 }),
      }),
    ];

    expect(sortPhotoGroups(input, 'time_filename', 'asc').map((g) => g.baseName)).toEqual([
      't1_a',
      't1_b',
      't2',
      'no_exif_early',
      'no_exif_late',
    ]);
    expect(sortPhotoGroups(input, 'time_filename', 'desc').map((g) => g.baseName)).toEqual([
      't2',
      't1_a',
      't1_b',
      'no_exif_late',
      'no_exif_early',
    ]);
  });
});
