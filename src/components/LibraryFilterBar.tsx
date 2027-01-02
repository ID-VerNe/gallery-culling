/**
 * 顶部可折叠 Library Filter Bar（快捷键 `\` 切换，默认收起以保留最大画布高度）。
 *
 * 支持四种视图标签：
 * - `attributes`：属性胶囊（旗标、0–5★ + 比较符 + 独立未评 0★、五色色标 + 无色标、精修状态）
 * - `metadata`：四列级联 EXIF 分面（拍摄日期 → 相机 → 镜头 → 焦距 / ISO）与实时计数
 * - `text`：查询语法输入框（与宫格 `Ctrl+F` 共用同一份 `gridSearch`）
 * - `both`：属性 + 元数据同屏联动视图
 *
 * 同维度多选按 OR 求值，跨维度按 AND 求值；所有计数均来自 `useCollection` 单遍求值结果。
 */
import React from 'react';
import {
  AlertCircle,
  Check,
  Flag,
  RotateCcw,
  Search,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import type { ColorLabel, CullFlag } from '../types';
import { COLOR_LABELS, LABEL_DOT_CLASS, LABEL_NAMES } from '../utils/labels';
import { QUERY_EXAMPLES, type QueryParseResult } from '../utils/queryMatch';
import {
  isLibraryFilterActive,
  toggleArrayValue,
  usesExifColumnFilter,
  type FacetBucket,
  type FourthMetadataDim,
  type LabelFilterValue,
  type LibraryFilterEvaluation,
  type LibraryFilterState,
  type LibraryFilterTab,
  type RatingComparator,
  type RetouchFilter,
} from '../utils/libraryFilter';

export interface LibraryFilterBarProps {
  isOpen: boolean;
  onClose: () => void;
  activeTab: LibraryFilterTab;
  onTabChange: (tab: LibraryFilterTab) => void;
  filter: LibraryFilterState;
  onFilterChange: (next: LibraryFilterState) => void;
  onResetAll: () => void;
  evaluation: LibraryFilterEvaluation;
  totalCount: number;
  visibleCount: number;
  gridSearch: string;
  onGridSearchChange: (value: string) => void;
  queryParse: QueryParseResult;
}

const TABS: ReadonlyArray<{ id: LibraryFilterTab; label: string }> = [
  { id: 'both', label: '属性 + 元数据' },
  { id: 'attributes', label: '属性' },
  { id: 'metadata', label: '元数据' },
  { id: 'text', label: '文本' },
];

const FLAG_ITEMS: ReadonlyArray<{
  value: CullFlag;
  label: string;
  countKey: 'pick' | 'reject' | 'unflagged';
  activeClass: string;
}> = [
  {
    value: 'pick',
    label: '保留 (Pick)',
    countKey: 'pick',
    activeClass: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
  },
  {
    value: 'reject',
    label: '淘汰 (Reject)',
    countKey: 'reject',
    activeClass: 'bg-rose-500/20 border-rose-400/50 text-rose-200',
  },
  {
    value: 'none',
    label: '未标记',
    countKey: 'unflagged',
    activeClass: 'bg-white/15 border-white/35 text-white',
  },
];

const COMPARATORS: ReadonlyArray<{ value: RatingComparator; label: string }> = [
  { value: '>=', label: '≥' },
  { value: '=', label: '=' },
  { value: '<=', label: '≤' },
];

const STAR_LEVELS = [1, 2, 3, 4, 5] as const;

interface FacetColumnProps {
  title: string;
  allCount: number;
  buckets: readonly FacetBucket[];
  selected: readonly string[];
  onClear: () => void;
  onToggle: (value: string) => void;
  headerRight?: React.ReactNode;
  testId: string;
}

const FacetColumn: React.FC<FacetColumnProps> = ({
  title,
  allCount,
  buckets,
  selected,
  onClear,
  onToggle,
  headerRight,
  testId,
}) => {
  const isAll = selected.length === 0;

  return (
    <div
      data-testid={testId}
      className="flex flex-col min-w-0 bg-background-base border border-border-default rounded-md overflow-hidden"
    >
      <div className="px-2 py-1 bg-background-header border-b border-border-default flex items-center justify-between gap-1 shrink-0">
        <span className="text-[11px] font-semibold text-white/75 truncate">{title}</span>
        {headerRight}
      </div>
      <div className="max-h-32 overflow-y-auto py-0.5 flex flex-col">
        <button
          type="button"
          onClick={onClear}
          aria-pressed={isAll}
          className={`focus-ring px-2 py-1 text-left text-[11px] flex items-center justify-between gap-2 transition-colors ${
            isAll
              ? 'bg-white/15 text-white font-medium'
              : 'text-white/70 hover:bg-white/5 hover:text-white'
          }`}
        >
          <span className="truncate">全部</span>
          <span className="font-mono tabular-nums text-[10px] text-white/55 shrink-0">
            {allCount}
          </span>
        </button>
        {buckets.length === 0 ? (
          <div className="px-2 py-1.5 text-[10px] text-white/40">无 EXIF 数据</div>
        ) : (
          buckets.map((bucket) => {
            const active = selected.includes(bucket.value);
            return (
              <button
                key={bucket.value}
                type="button"
                onClick={() => onToggle(bucket.value)}
                aria-pressed={active}
                className={`focus-ring px-2 py-1 text-left text-[11px] flex items-center justify-between gap-2 transition-colors ${
                  active
                    ? 'bg-sky-500/20 text-sky-100 font-medium'
                    : 'text-white/75 hover:bg-white/5 hover:text-white'
                }`}
                title={`${bucket.value} (${bucket.count})`}
              >
                <span className="flex items-center gap-1 min-w-0 truncate">
                  {active && <Check className="w-3 h-3 text-sky-300 shrink-0" aria-hidden="true" />}
                  <span className="truncate">{bucket.value}</span>
                </span>
                <span className="font-mono tabular-nums text-[10px] text-white/55 shrink-0">
                  {bucket.count}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};

export const LibraryFilterBar: React.FC<LibraryFilterBarProps> = ({
  isOpen,
  onClose,
  activeTab,
  onTabChange,
  filter,
  onFilterChange,
  onResetAll,
  evaluation,
  totalCount,
  visibleCount,
  gridSearch,
  onGridSearchChange,
  queryParse,
}) => {
  if (!isOpen) return null;

  const hasAnyFilter = isLibraryFilterActive(filter) || gridSearch.trim().length > 0;
  const exifFilterActive = usesExifColumnFilter(filter);
  const showAttributes = activeTab === 'attributes' || activeTab === 'both';
  const showMetadata = activeTab === 'metadata' || activeTab === 'both';
  const showText = activeTab === 'text';
  const { attributeCounts, facets, missingExifCount } = evaluation;

  const handleToggleFlag = (flag: CullFlag) => {
    onFilterChange({
      ...filter,
      flags: toggleArrayValue(filter.flags, flag),
    });
  };

  const handleSetRatingComparator = (op: RatingComparator) => {
    if (filter.rating) {
      onFilterChange({ ...filter, rating: { ...filter.rating, op } });
    } else {
      onFilterChange({ ...filter, rating: { op, value: 1 } });
    }
  };

  const handleToggleStar = (star: number) => {
    if (filter.rating && filter.rating.value === star) {
      onFilterChange({ ...filter, rating: null });
    } else {
      onFilterChange({
        ...filter,
        rating: { op: filter.rating?.op ?? '>=', value: star },
      });
    }
  };

  const handleToggleUnrated = () => {
    onFilterChange({ ...filter, unrated: !filter.unrated });
  };

  const handleToggleLabel = (val: LabelFilterValue) => {
    onFilterChange({
      ...filter,
      labels: toggleArrayValue(filter.labels, val),
    });
  };

  const handleToggleRetouched = (val: Exclude<RetouchFilter, 'any'>) => {
    onFilterChange({
      ...filter,
      retouched: filter.retouched === val ? 'any' : val,
    });
  };

  const handleSwitchFourthDim = (dim: FourthMetadataDim) => {
    if (filter.fourthDim === dim) return;
    onFilterChange({
      ...filter,
      fourthDim: dim,
    });
  };

  return (
    <section
      id="library-filter-bar"
      data-testid="library-filter-bar"
      aria-label="图库筛选栏"
      className="bg-background-surface border-b border-border-default px-3 py-2 flex flex-col gap-2 shrink-0 text-xs"
    >
      {/* Top Mode Tabs & Summary */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div
          className="flex items-center gap-1 bg-background-base p-0.5 rounded-md border border-border-default"
          role="tablist"
          aria-label="筛选模式切换"
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onTabChange(tab.id)}
                className={`focus-ring px-2.5 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-white text-black shadow-sm'
                    : 'text-white/65 hover:text-white hover:bg-white/10'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 ml-auto">
          <span
            data-testid="filter-bar-match-count"
            className="text-[11px] font-mono tabular-nums text-white/70"
          >
            显示 {visibleCount} / {totalCount} 张
          </span>
          {hasAnyFilter && (
            <button
              type="button"
              onClick={onResetAll}
              className="focus-ring flex items-center gap-1 px-2 py-1 rounded-md bg-white/10 hover:bg-white/15 text-white text-[11px] transition-colors"
              aria-label="清除全部筛选条件"
              title="清除全部筛选与搜索条件"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              <span>重置</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="focus-ring p-1 rounded-md text-white/60 hover:text-white hover:bg-white/10 transition-colors"
            aria-label="收起图库筛选栏"
            title="收起筛选栏 (快捷键 \)"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Attributes Row */}
      {showAttributes && (
        <div
          data-testid="filter-attributes-row"
          className="flex items-center gap-3 flex-wrap pt-0.5"
        >
          {/* Flags (OR) */}
          <div className="flex items-center gap-1" role="group" aria-label="旗标筛选">
            <Flag className="w-3 h-3 text-white/45 mr-0.5 shrink-0" aria-hidden="true" />
            {FLAG_ITEMS.map((item) => {
              const active = filter.flags.includes(item.value);
              const count = attributeCounts[item.countKey];
              return (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => handleToggleFlag(item.value)}
                  aria-pressed={active}
                  className={`focus-ring px-2 py-1 rounded-md border text-[11px] flex items-center gap-1 transition-colors whitespace-nowrap ${
                    active
                      ? item.activeClass
                      : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
                  }`}
                >
                  <span>{item.label}</span>
                  <span className="font-mono tabular-nums text-[10px] opacity-75">{count}</span>
                </button>
              );
            })}
          </div>

          <span className="h-4 w-px bg-white/15 shrink-0" aria-hidden="true" />

          {/* Star Rating (0-5 + Comparator + Unrated) */}
          <div className="flex items-center gap-1" role="group" aria-label="星级筛选">
            <div className="flex items-center bg-background-base border border-border-default rounded-md p-0.5">
              {COMPARATORS.map((cmp) => {
                const active = (filter.rating?.op ?? '>=') === cmp.value && filter.rating !== null;
                return (
                  <button
                    key={cmp.value}
                    type="button"
                    onClick={() => handleSetRatingComparator(cmp.value)}
                    aria-pressed={active}
                    aria-label={`星级比较符 ${cmp.value}`}
                    className={`focus-ring px-1.5 py-0.5 rounded text-[11px] font-mono transition-colors ${
                      active
                        ? 'bg-amber-400 text-black font-semibold'
                        : 'text-white/65 hover:text-white hover:bg-white/10'
                    }`}
                  >
                    {cmp.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-0.5">
              {STAR_LEVELS.map((star) => {
                const active = filter.rating?.value === star;
                const count = attributeCounts.stars[star];
                return (
                  <button
                    key={star}
                    type="button"
                    onClick={() => handleToggleStar(star)}
                    aria-pressed={active}
                    aria-label={`${star} 星 (${count})`}
                    title={`${filter.rating?.op ?? '>='} ${star} 星（当前恰好 ${star} 星共 ${count} 张）`}
                    className={`focus-ring px-1.5 py-1 rounded-md border text-[11px] font-mono tabular-nums flex items-center gap-0.5 transition-colors ${
                      active
                        ? 'bg-amber-400/20 border-amber-400/50 text-amber-200 font-semibold'
                        : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Star
                      className={`w-3 h-3 ${active ? 'fill-amber-400 text-amber-400' : 'text-amber-300/70'}`}
                      aria-hidden="true"
                    />
                    <span>{star}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={handleToggleUnrated}
              aria-pressed={filter.unrated}
              className={`focus-ring px-2 py-1 rounded-md border text-[11px] flex items-center gap-1 transition-colors whitespace-nowrap ${
                filter.unrated
                  ? 'bg-amber-400/20 border-amber-400/50 text-amber-200 font-medium'
                  : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
              }`}
              title="独立筛选未评分照片（0★，不受保留/淘汰旗标限制）"
            >
              <span>未评 (0★)</span>
              <span className="font-mono tabular-nums text-[10px] opacity-75">
                {attributeCounts.unrated}
              </span>
            </button>
          </div>

          <span className="h-4 w-px bg-white/15 shrink-0" aria-hidden="true" />

          {/* Color Labels (5 colors + Unlabeled, OR) */}
          <div className="flex items-center gap-1" role="group" aria-label="色标筛选">
            {COLOR_LABELS.map((label: ColorLabel) => {
              const active = filter.labels.includes(label);
              const count = attributeCounts.labels[label];
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => handleToggleLabel(label)}
                  aria-pressed={active}
                  aria-label={`色标 ${LABEL_NAMES[label]} (${count})`}
                  title={`${LABEL_NAMES[label]} (${count})`}
                  className={`focus-ring px-2 py-1 rounded-md border text-[11px] flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-white/15 border-white/40 text-white font-medium'
                      : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
                  }`}
                >
                  <span
                    className={`w-2.5 h-2.5 rounded-[9999px] ${LABEL_DOT_CLASS[label]} shrink-0`}
                    aria-hidden="true"
                  />
                  <span>{LABEL_NAMES[label]}</span>
                  <span className="font-mono tabular-nums text-[10px] opacity-75">{count}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => handleToggleLabel('none')}
              aria-pressed={filter.labels.includes('none')}
              className={`focus-ring px-2 py-1 rounded-md border text-[11px] flex items-center gap-1 transition-colors whitespace-nowrap ${
                filter.labels.includes('none')
                  ? 'bg-white/15 border-white/40 text-white font-medium'
                  : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
              }`}
            >
              <span>无色标</span>
              <span className="font-mono tabular-nums text-[10px] opacity-75">
                {attributeCounts.labels.none}
              </span>
            </button>
          </div>

          <span className="h-4 w-px bg-white/15 shrink-0" aria-hidden="true" />

          {/* Retouched status */}
          <div className="flex items-center gap-1" role="group" aria-label="精修状态筛选">
            <Sparkles className="w-3 h-3 text-white/45 mr-0.5 shrink-0" aria-hidden="true" />
            <button
              type="button"
              onClick={() => handleToggleRetouched('retouched')}
              aria-pressed={filter.retouched === 'retouched'}
              className={`focus-ring px-2 py-1 rounded-md border text-[11px] flex items-center gap-1 transition-colors whitespace-nowrap ${
                filter.retouched === 'retouched'
                  ? 'bg-amber-400/20 border-amber-400/50 text-amber-200 font-medium'
                  : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
              }`}
            >
              <span>已修</span>
              <span className="font-mono tabular-nums text-[10px] opacity-75">
                {attributeCounts.retouched}
              </span>
            </button>
            <button
              type="button"
              onClick={() => handleToggleRetouched('unretouched')}
              aria-pressed={filter.retouched === 'unretouched'}
              className={`focus-ring px-2 py-1 rounded-md border text-[11px] flex items-center gap-1 transition-colors whitespace-nowrap ${
                filter.retouched === 'unretouched'
                  ? 'bg-amber-400/20 border-amber-400/50 text-amber-200 font-medium'
                  : 'bg-background-base border-border-default text-white/70 hover:text-white hover:bg-white/5'
              }`}
            >
              <span>未修</span>
              <span className="font-mono tabular-nums text-[10px] opacity-75">
                {attributeCounts.unretouched}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* 4-Column Cascading EXIF Metadata Browser */}
      {showMetadata && (
        <div className="flex flex-col gap-1.5" data-testid="filter-metadata-panel">
          <div className="grid grid-cols-4 gap-2">
            <FacetColumn
              testId="facet-column-date"
              title="拍摄日期"
              allCount={facets.dateTotal}
              buckets={facets.dates}
              selected={filter.dates}
              onClear={() => onFilterChange({ ...filter, dates: [] })}
              onToggle={(v) =>
                onFilterChange({ ...filter, dates: toggleArrayValue(filter.dates, v) })
              }
            />
            <FacetColumn
              testId="facet-column-camera"
              title="相机"
              allCount={facets.cameraTotal}
              buckets={facets.cameras}
              selected={filter.cameras}
              onClear={() => onFilterChange({ ...filter, cameras: [] })}
              onToggle={(v) =>
                onFilterChange({ ...filter, cameras: toggleArrayValue(filter.cameras, v) })
              }
            />
            <FacetColumn
              testId="facet-column-lens"
              title="镜头"
              allCount={facets.lensTotal}
              buckets={facets.lenses}
              selected={filter.lenses}
              onClear={() => onFilterChange({ ...filter, lenses: [] })}
              onToggle={(v) =>
                onFilterChange({ ...filter, lenses: toggleArrayValue(filter.lenses, v) })
              }
            />
            <FacetColumn
              testId="facet-column-fourth"
              title={filter.fourthDim === 'focal' ? '焦距' : 'ISO'}
              allCount={facets.fourthTotal}
              buckets={filter.fourthDim === 'focal' ? facets.focalLengths : facets.isos}
              selected={filter.fourthDim === 'focal' ? filter.focalLengths : filter.isos}
              onClear={() =>
                onFilterChange(
                  filter.fourthDim === 'focal'
                    ? { ...filter, focalLengths: [] }
                    : { ...filter, isos: [] },
                )
              }
              onToggle={(v) =>
                onFilterChange(
                  filter.fourthDim === 'focal'
                    ? { ...filter, focalLengths: toggleArrayValue(filter.focalLengths, v) }
                    : { ...filter, isos: toggleArrayValue(filter.isos, v) },
                )
              }
              headerRight={
                <div className="flex items-center gap-0.5 bg-background-base rounded p-0.5 border border-border-default">
                  <button
                    type="button"
                    onClick={() => handleSwitchFourthDim('focal')}
                    aria-pressed={filter.fourthDim === 'focal'}
                    className={`focus-ring px-1.5 py-0.5 rounded text-[10px] transition-colors ${
                      filter.fourthDim === 'focal'
                        ? 'bg-white text-black font-semibold'
                        : 'text-white/60 hover:text-white'
                    }`}
                  >
                    焦距
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSwitchFourthDim('iso')}
                    aria-pressed={filter.fourthDim === 'iso'}
                    className={`focus-ring px-1.5 py-0.5 rounded text-[10px] transition-colors ${
                      filter.fourthDim === 'iso'
                        ? 'bg-white text-black font-semibold'
                        : 'text-white/60 hover:text-white'
                    }`}
                  >
                    ISO
                  </button>
                </div>
              }
            />
          </div>

          {exifFilterActive && missingExifCount > 0 && (
            <div
              data-testid="filter-missing-exif-notice"
              role="status"
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/10 border border-amber-400/30 text-[11px] text-amber-200"
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                当前会话中有 {missingExifCount} 张照片缺少 EXIF 数据，未包含在元数据列筛选结果中。
              </span>
            </div>
          )}
        </div>
      )}

      {/* Text Query Tab */}
      {showText && (
        <div className="flex flex-col gap-1.5" data-testid="filter-text-panel">
          <div className="flex items-center gap-2">
            <div className="flex-1 flex items-center gap-1.5 bg-background-base border border-border-default rounded-md px-2.5 py-1.5 focus-ring-within-input">
              <Search className="w-3.5 h-3.5 text-white/50 shrink-0" aria-hidden="true" />
              <input
                type="text"
                value={gridSearch}
                onChange={(e) => onGridSearchChange(e.target.value)}
                placeholder="输入文件名或查询语法，例如 rating>=3 label:red|yellow date:2024-06"
                aria-label="筛选栏文本查询"
                className="flex-1 bg-transparent border-none outline-none text-xs text-white placeholder:text-white/40"
              />
              {gridSearch && (
                <button
                  type="button"
                  onClick={() => onGridSearchChange('')}
                  className="focus-ring p-0.5 rounded text-white/50 hover:text-white"
                  aria-label="清空文本查询"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-1 flex-wrap">
              {[...QUERY_EXAMPLES, 'date:2024-06'].map((ex) => (
                <button
                  key={ex}
                  type="button"
                  onClick={() =>
                    onGridSearchChange(gridSearch.trim() ? `${gridSearch.trim()} ${ex}` : ex)
                  }
                  className="focus-ring px-2 py-1 rounded bg-background-base border border-border-default text-[11px] font-mono text-white/70 hover:text-white hover:bg-white/10 transition-colors"
                >
                  {ex}
                </button>
              ))}
            </div>
          </div>
          {queryParse.errors.length > 0 && (
            <div className="text-[11px] text-amber-300" role="alert">
              {queryParse.errors[0]}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
