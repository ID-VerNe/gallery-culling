import type { CullFlag, PhotoGroupInfo, SortDirection, SortOrder } from '../types';
import { COLOR_LABELS } from './labels';

/**
 * 各排序键的默认方向：星级默认降序（高星在前），其余默认升序。
 */
export function defaultSortDirection(order: SortOrder): SortDirection {
  return order === 'rating' ? 'desc' : 'asc';
}

/** 排序键的中文简称（下拉选项与扫描完成提示共享唯一真值）。 */
export const SORT_ORDER_LABELS: Record<SortOrder, string> = {
  time_filename: '拍摄时间',
  filename: '文件名',
  rating: '星级',
  flag: '标记状态',
  color_label: '色标',
  camera_model: '相机型号',
};

/** 排序下拉选项顺序与中性文案，与 `SORT_ORDER_LABELS` 保持单一真值。 */
export const SORT_ORDER_OPTIONS: ReadonlyArray<{ value: SortOrder; label: string }> = (
  Object.entries(SORT_ORDER_LABELS) as [SortOrder, string][]
).map(([value, label]) => ({ value, label }));

const SORT_DIRECTION_LABELS: Record<SortOrder, Record<SortDirection, string>> = {
  time_filename: { asc: '从早到晚', desc: '从晚到早' },
  filename: { asc: 'A 到 Z', desc: 'Z 到 A' },
  rating: { asc: '0 到 5 星', desc: '5 到 0 星' },
  flag: { asc: '保留到淘汰', desc: '淘汰到保留' },
  color_label: { asc: '红到紫', desc: '紫到红' },
  camera_model: { asc: 'A 到 Z', desc: 'Z 到 A' },
};

/** 按当前排序键与升降序返回语义准确的中文顺序说明。 */
export function sortDirectionLabel(order: SortOrder, direction: SortDirection): string {
  return SORT_DIRECTION_LABELS[order][direction];
}

const FLAG_RANK: Record<CullFlag, number> = {
  pick: 0,
  none: 1,
  reject: 2,
};

function byBaseName(a: PhotoGroupInfo, b: PhotoGroupInfo): number {
  return a.baseName.toLowerCase().localeCompare(b.baseName.toLowerCase());
}

function mtimeOf(g: PhotoGroupInfo): number {
  return g.raw?.mtime ?? g.jpg?.mtime ?? 0;
}

function dateTimeOf(g: PhotoGroupInfo): string {
  return g.exif?.dateTime?.trim() ?? '';
}

function cameraModelOf(g: PhotoGroupInfo): string {
  return g.exif?.cameraModel?.trim() ?? '';
}

function colorLabelRank(label: string | undefined): number {
  if (!label) return -1;
  return (COLOR_LABELS as readonly string[]).indexOf(label);
}

/**
 * 内存排序照片分组（纯函数，不修改原数组）。
 *
 * - 文件夹视图与选片集视图共用此唯一真值；
 * - 缺失 EXIF 拍摄时间、缺失相机型号或无色标的照片，无论升序/降序一律稳定排在末尾，
 *   并以忽略大小写的 `baseName` 作为确定性兜底键。
 */
export function sortPhotoGroups(
  groups: readonly PhotoGroupInfo[],
  order: SortOrder,
  direction: SortDirection = defaultSortDirection(order),
): PhotoGroupInfo[] {
  const dir = direction === 'desc' ? -1 : 1;
  const copy = [...groups];

  switch (order) {
    case 'filename':
      return copy.sort((a, b) => byBaseName(a, b) * dir);

    case 'rating':
      return copy.sort((a, b) => (a.rating - b.rating) * dir || byBaseName(a, b));

    case 'flag':
      return copy.sort((a, b) => {
        const ra = FLAG_RANK[a.flag] ?? FLAG_RANK.none;
        const rb = FLAG_RANK[b.flag] ?? FLAG_RANK.none;
        return (ra - rb) * dir || byBaseName(a, b);
      });

    case 'color_label':
      return copy.sort((a, b) => {
        const ra = colorLabelRank(a.label);
        const rb = colorLabelRank(b.label);
        const hasA = ra >= 0;
        const hasB = rb >= 0;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (!hasA) return byBaseName(a, b);
        return (ra - rb) * dir || byBaseName(a, b);
      });

    case 'camera_model':
      return copy.sort((a, b) => {
        const ca = cameraModelOf(a);
        const cb = cameraModelOf(b);
        const hasA = ca.length > 0;
        const hasB = cb.length > 0;
        if (hasA !== hasB) return hasA ? -1 : 1;
        if (!hasA) return byBaseName(a, b);
        return ca.toLowerCase().localeCompare(cb.toLowerCase()) * dir || byBaseName(a, b);
      });

    case 'time_filename':
    default:
      return copy.sort((a, b) => {
        const ta = dateTimeOf(a);
        const tb = dateTimeOf(b);
        const hasDateA = ta.length > 0;
        const hasDateB = tb.length > 0;
        if (hasDateA !== hasDateB) return hasDateA ? -1 : 1;
        if (hasDateA && hasDateB) {
          const cmp = ta.localeCompare(tb);
          if (cmp !== 0) return cmp * dir;
        }
        const ma = mtimeOf(a);
        const mb = mtimeOf(b);
        const hasMtimeA = ma > 0;
        const hasMtimeB = mb > 0;
        if (hasMtimeA !== hasMtimeB) return hasMtimeA ? -1 : 1;
        if (ma !== mb) return (ma - mb) * dir;
        return byBaseName(a, b);
      });
  }
}
