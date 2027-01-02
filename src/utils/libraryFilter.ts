/**
 * 顶部 Library Filter Bar 的状态模型与单遍求值引擎。
 *
 * 视觉筛选（属性胶囊 + 四列级联 EXIF 元数据）与文本查询（`queryMatch.ts`）
 * 编译到同一套 `QueryTermGroup[]` 求值模型：
 * - 同一维度内多选按 OR 求值（例如 红 OR 黄、镜头 A OR 镜头 B）；
 * - 不同维度之间按 AND 求值；
 * - 单遍 O(n) 遍历同时产出过滤下标、属性计数、四列级联 EXIF 计数与缺 EXIF 统计，
 *   保证 10,000 张照片会话 < 16 ms。
 */
import type { ColorLabel, CullFlag, PhotoGroupInfo } from '../types';
import {
  cameraDisplayName,
  matchesParsedQuery,
  matchesTermGroups,
  normalizeExifDate,
  type QueryParseResult,
  type QueryTerm,
  type QueryTermGroup,
} from './queryMatch';

export type RatingComparator = '>=' | '<=' | '=';
export type RetouchFilter = 'any' | 'retouched' | 'unretouched';
export type LibraryFilterTab = 'attributes' | 'metadata' | 'text' | 'both';
export type FourthMetadataDim = 'focal' | 'iso';
export type LabelFilterValue = ColorLabel | 'none';

export interface LibraryFilterState {
  /** 旗标多选（组内 OR）：'pick' | 'reject' | 'none' */
  flags: readonly CullFlag[];
  /** 星级阈值与比较符（1..5），null 表示未启用 */
  rating: { op: RatingComparator; value: number } | null;
  /** 独立未评分开关（= 0★，不受旗标状态限制；与 rating 同开时组内 OR） */
  unrated: boolean;
  /** 色标多选（组内 OR）：五色或 'none'（无色标） */
  labels: readonly LabelFilterValue[];
  /** 精修状态筛选 */
  retouched: RetouchFilter;
  /** 四列级联元数据筛选（列内 OR，列间 AND） */
  dates: readonly string[];
  cameras: readonly string[];
  lenses: readonly string[];
  fourthDim: FourthMetadataDim;
  focalLengths: readonly string[];
  isos: readonly string[];
}

export const EMPTY_LIBRARY_FILTER: LibraryFilterState = {
  flags: [],
  rating: null,
  unrated: false,
  labels: [],
  retouched: 'any',
  dates: [],
  cameras: [],
  lenses: [],
  fourthDim: 'focal',
  focalLengths: [],
  isos: [],
};

export interface FacetBucket {
  value: string;
  count: number;
}

export interface AttributeCounts {
  pick: number;
  reject: number;
  unflagged: number;
  unrated: number;
  stars: Record<1 | 2 | 3 | 4 | 5, number>;
  labels: Record<LabelFilterValue, number>;
  retouched: number;
  unretouched: number;
}

export interface LibraryFilterEvaluation {
  /** 命中全部视觉筛选 + 文本查询的下标（相对于原始 `groups`） */
  filteredIndices: number[];
  /** 命中项对应的照片列表 */
  visibleGroups: PhotoGroupInfo[];
  /** 属性区各胶囊实时计数（全量 `groups` 口径） */
  attributeCounts: AttributeCounts;
  /** 四列级联元数据分面（Date → Camera → Lens → Focal / ISO） */
  facets: {
    dates: FacetBucket[];
    cameras: FacetBucket[];
    lenses: FacetBucket[];
    focalLengths: FacetBucket[];
    isos: FacetBucket[];
    dateTotal: number;
    cameraTotal: number;
    lensTotal: number;
    fourthTotal: number;
  };
  /** 当任一 EXIF 列筛选激活时，缺少 EXIF 数据（或缺失该列字段）的照片张数 */
  missingExifCount: number;
}

/** 是否有任一视觉筛选条件处于激活态。 */
export function isLibraryFilterActive(state: LibraryFilterState): boolean {
  return (
    state.flags.length > 0 ||
    state.rating !== null ||
    state.unrated ||
    state.labels.length > 0 ||
    state.retouched !== 'any' ||
    state.dates.length > 0 ||
    state.cameras.length > 0 ||
    state.lenses.length > 0 ||
    state.focalLengths.length > 0 ||
    state.isos.length > 0
  );
}

/** 是否启用了任一元数据 EXIF 列筛选。 */
export function usesExifColumnFilter(state: LibraryFilterState): boolean {
  return (
    state.dates.length > 0 ||
    state.cameras.length > 0 ||
    state.lenses.length > 0 ||
    state.focalLengths.length > 0 ||
    state.isos.length > 0
  );
}

/** 统计当前激活的筛选维度数（供工具栏徽章展示）。 */
export function countActiveFilters(
  state: LibraryFilterState,
  textQuery?: string,
): number {
  let count = 0;
  if (state.flags.length > 0) count++;
  if (state.rating !== null) count++;
  if (state.unrated) count++;
  if (state.labels.length > 0) count++;
  if (state.retouched !== 'any') count++;
  if (state.dates.length > 0) count++;
  if (state.cameras.length > 0) count++;
  if (state.lenses.length > 0) count++;
  if (state.focalLengths.length > 0) count++;
  if (state.isos.length > 0) count++;
  if (textQuery && textQuery.trim().length > 0) count++;
  return count;
}

/** 切换数组中的某个值（不可变，用于多选 OR 胶囊/分面项）。 */
export function toggleArrayValue<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function parseNumericToken(raw: string): number | null {
  const cleaned = raw
    .trim()
    .replace(/^iso\s*/i, '')
    .replace(/mm$/i, '')
    .trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** 将视觉属性维度编译为统一的 `QueryTermGroup[]`（不含元数据列）。 */
export function compileAttributeGroups(state: LibraryFilterState): QueryTermGroup[] {
  const groups: QueryTermGroup[] = [];

  if (state.flags.length > 0) {
    groups.push({
      terms: state.flags.map((flag) => ({
        field: 'flag',
        op: '=',
        value: flag,
        negated: false,
        raw: `flag:${flag}`,
      })),
    });
  }

  if (state.unrated || state.rating !== null) {
    const ratingTerms: QueryTerm[] = [];
    if (state.unrated) {
      ratingTerms.push({
        field: 'rating',
        op: '=',
        value: 0,
        negated: false,
        raw: 'rating=0',
      });
    }
    if (state.rating !== null) {
      ratingTerms.push({
        field: 'rating',
        op: state.rating.op,
        value: state.rating.value,
        negated: false,
        raw: `rating${state.rating.op}${state.rating.value}`,
      });
    }
    groups.push({ terms: ratingTerms });
  }

  if (state.labels.length > 0) {
    groups.push({
      terms: state.labels.map((label) => ({
        field: 'label',
        op: '=',
        value: label.toLowerCase(),
        negated: false,
        raw: `label:${label.toLowerCase()}`,
      })),
    });
  }

  if (state.retouched === 'retouched') {
    groups.push({
      terms: [
        {
          field: 'retouched',
          op: '=',
          value: true,
          negated: false,
          raw: 'retouched',
        },
      ],
    });
  } else if (state.retouched === 'unretouched') {
    groups.push({
      terms: [
        {
          field: 'retouched',
          op: '=',
          value: true,
          negated: true,
          raw: '-retouched',
        },
      ],
    });
  }

  return groups;
}

/** 将完整的 `LibraryFilterState` 编译为统一的 `QueryTermGroup[]`（供筛选与导出共用）。 */
export function compileLibraryFilterToGroups(state: LibraryFilterState): QueryTermGroup[] {
  const groups = compileAttributeGroups(state);

  if (state.dates.length > 0) {
    groups.push({
      terms: state.dates.map((d) => ({
        field: 'date',
        op: 'exact',
        value: d,
        negated: false,
        raw: `date:${d}`,
      })),
    });
  }

  if (state.cameras.length > 0) {
    groups.push({
      terms: state.cameras.map((c) => ({
        field: 'camera',
        op: 'exact',
        value: c.toLowerCase(),
        negated: false,
        raw: `camera:${c}`,
      })),
    });
  }

  if (state.lenses.length > 0) {
    groups.push({
      terms: state.lenses.map((l) => ({
        field: 'lens',
        op: 'exact',
        value: l.toLowerCase(),
        negated: false,
        raw: `lens:${l}`,
      })),
    });
  }

  if (state.focalLengths.length > 0) {
    const terms: QueryTerm[] = [];
    for (const f of state.focalLengths) {
      const n = parseNumericToken(f);
      if (n !== null) {
        terms.push({
          field: 'focal',
          op: '=',
          value: n,
          negated: false,
          raw: `focal=${n}`,
        });
      }
    }
    if (terms.length > 0) groups.push({ terms });
  }

  if (state.isos.length > 0) {
    const terms: QueryTerm[] = [];
    for (const iso of state.isos) {
      const n = parseNumericToken(iso);
      if (n !== null) {
        terms.push({
          field: 'iso',
          op: '=',
          value: n,
          negated: false,
          raw: `iso=${n}`,
        });
      }
    }
    if (terms.length > 0) groups.push({ terms });
  }

  return groups;
}

/** 快捷谓词：判断单张照片是否满足 `LibraryFilterState`（供导出等外部调用复用）。 */
export function matchesLibraryFilter(
  group: PhotoGroupInfo,
  state: LibraryFilterState,
): boolean {
  if (!isLibraryFilterActive(state)) return true;
  return matchesTermGroups(group, compileLibraryFilterToGroups(state));
}

function sortedNumericBuckets(map: Map<string, number>): FacetBucket[] {
  return Array.from(map.entries())
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => {
      const na = parseNumericToken(a.value);
      const nb = parseNumericToken(b.value);
      if (na !== null && nb !== null && na !== nb) return na - nb;
      return a.value.localeCompare(b.value);
    });
}

function sortedCountBuckets(map: Map<string, number>): FacetBucket[] {
  return Array.from(map.entries())
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

function sortedDateBuckets(map: Map<string, number>): FacetBucket[] {
  return Array.from(map.entries())
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.value.localeCompare(a.value));
}

/**
 * 单遍 O(n) 求值：同时计算过滤结果、属性计数、四列级联 EXIF 分面与缺失 EXIF 统计。
 */
export function evaluateLibraryFilter(
  groups: readonly PhotoGroupInfo[],
  state: LibraryFilterState,
  queryParse?: QueryParseResult,
): LibraryFilterEvaluation {
  const attrGroups = compileAttributeGroups(state);
  const hasAttrGroups = attrGroups.length > 0;
  const hasTextQuery =
    !!queryParse &&
    queryParse.errors.length === 0 &&
    (queryParse.terms.length > 0 || (queryParse.termGroups?.length ?? 0) > 0);

  const dateSet = state.dates.length > 0 ? new Set(state.dates) : null;
  const cameraSet =
    state.cameras.length > 0 ? new Set(state.cameras.map((c) => c.toLowerCase())) : null;
  const lensSet =
    state.lenses.length > 0 ? new Set(state.lenses.map((l) => l.toLowerCase())) : null;
  const focalSet = state.focalLengths.length > 0 ? new Set(state.focalLengths) : null;
  const isoSet = state.isos.length > 0 ? new Set(state.isos) : null;
  const exifActive = usesExifColumnFilter(state);

  const attributeCounts: AttributeCounts = {
    pick: 0,
    reject: 0,
    unflagged: 0,
    unrated: 0,
    stars: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    labels: { Red: 0, Yellow: 0, Green: 0, Blue: 0, Purple: 0, none: 0 },
    retouched: 0,
    unretouched: 0,
  };

  const dateMap = new Map<string, number>();
  const cameraMap = new Map<string, number>();
  const lensMap = new Map<string, number>();
  const focalMap = new Map<string, number>();
  const isoMap = new Map<string, number>();

  let dateTotal = 0;
  let cameraTotal = 0;
  let lensTotal = 0;
  let fourthTotal = 0;
  let missingExifCount = 0;

  const filteredIndices: number[] = [];
  const visibleGroups: PhotoGroupInfo[] = [];

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];

    // 1. 全量属性计数（单遍内顺带统计，供属性胶囊实时显示）
    if (g.flag === 'pick') attributeCounts.pick++;
    else if (g.flag === 'reject') attributeCounts.reject++;
    else attributeCounts.unflagged++;

    if (g.rating === 0) attributeCounts.unrated++;
    else if (g.rating >= 1 && g.rating <= 5) {
      attributeCounts.stars[g.rating as 1 | 2 | 3 | 4 | 5]++;
    }

    if (
      g.label === 'Red' ||
      g.label === 'Yellow' ||
      g.label === 'Green' ||
      g.label === 'Blue' ||
      g.label === 'Purple'
    ) {
      attributeCounts.labels[g.label]++;
    } else {
      attributeCounts.labels.none++;
    }

    if (g.retouched) attributeCounts.retouched++;
    else attributeCounts.unretouched++;

    // 2. 属性 + 文本查询前置过滤
    if (hasAttrGroups && !matchesTermGroups(g, attrGroups)) continue;
    if (hasTextQuery && queryParse && !matchesParsedQuery(g, queryParse)) continue;

    // 若启用了 EXIF 列筛选且该照片无 EXIF，计入缺失统计
    if (exifActive && !g.exif) {
      missingExifCount++;
    }

    // 3. 级联四列元数据计数与匹配（Date → Camera → Lens → Focal / ISO）
    const dateVal = normalizeExifDate(g.exif?.dateTime);
    dateTotal++;
    if (dateVal) {
      dateMap.set(dateVal, (dateMap.get(dateVal) ?? 0) + 1);
    }
    if (dateSet && (!dateVal || !dateSet.has(dateVal))) continue;

    const camVal = cameraDisplayName(g);
    cameraTotal++;
    if (camVal) {
      cameraMap.set(camVal, (cameraMap.get(camVal) ?? 0) + 1);
    }
    if (cameraSet && (!camVal || !cameraSet.has(camVal.toLowerCase()))) continue;

    const lensVal = g.exif?.lensModel?.trim() || null;
    lensTotal++;
    if (lensVal) {
      lensMap.set(lensVal, (lensMap.get(lensVal) ?? 0) + 1);
    }
    if (lensSet && (!lensVal || !lensSet.has(lensVal.toLowerCase()))) continue;

    const focalVal = g.exif?.focalLength?.trim() || null;
    const isoVal = g.exif?.iso?.trim() || null;
    fourthTotal++;
    if (focalVal) {
      focalMap.set(focalVal, (focalMap.get(focalVal) ?? 0) + 1);
    }
    if (isoVal) {
      isoMap.set(isoVal, (isoMap.get(isoVal) ?? 0) + 1);
    }
    if (focalSet && (!focalVal || !focalSet.has(focalVal))) continue;
    if (isoSet && (!isoVal || !isoSet.has(isoVal))) continue;

    filteredIndices.push(i);
    visibleGroups.push(g);
  }

  return {
    filteredIndices,
    visibleGroups,
    attributeCounts,
    facets: {
      dates: sortedDateBuckets(dateMap),
      cameras: sortedCountBuckets(cameraMap),
      lenses: sortedCountBuckets(lensMap),
      focalLengths: sortedNumericBuckets(focalMap),
      isos: sortedNumericBuckets(isoMap),
      dateTotal,
      cameraTotal,
      lensTotal,
      fourthTotal,
    },
    missingExifCount,
  };
}
