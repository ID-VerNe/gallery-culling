import React, { useEffect, useMemo } from 'react';
import { Check, LayoutGrid, Star, X } from 'lucide-react';
import type { LumenStatus, PairSourceMode, PhotoGroupInfo, ToneAdjustments } from '../types';
import { useViewportImage } from '../hooks/useViewportImage';
import { LUMEN_UNAVAILABLE } from '../hooks/useLumenStatus';
import { getToneFilterString } from '../utils/autoTone';
import { isColorLabel, LABEL_DOT_CLASS, LABEL_NAMES } from '../utils/labels';

export const SURVEY_MAX_TILES = 12;

/**
 * 为 1..12 张选片计算自动平衡的网格行列数，最大化单张平铺面积：
 * 1 -> 1x1, 2 -> 2x1, 3 -> 3x1, 4 -> 2x2, 5..6 -> 3x2, 7..9 -> 3x3, 10..12 -> 4x3。
 */
export function computeSurveyGridLayout(count: number): { cols: number; rows: number } {
  const clamped = Math.max(0, Math.min(SURVEY_MAX_TILES, Math.floor(count)));
  if (clamped <= 1) return { cols: 1, rows: 1 };
  if (clamped === 2) return { cols: 2, rows: 1 };
  if (clamped === 3) return { cols: 3, rows: 1 };
  if (clamped === 4) return { cols: 2, rows: 2 };
  if (clamped <= 6) return { cols: 3, rows: 2 };
  if (clamped <= 9) return { cols: 3, rows: 3 };
  return { cols: 4, rows: 3 };
}

export interface SurveyViewportProps {
  /** 当前被选入多图筛选视图的照片（来自 selectedIds）。 */
  groups: PhotoGroupInfo[];
  /** 当前过滤工作集总张数（用于区分「目录仅 0–1 张」与「用户手动移出至仅剩 1 张」）。 */
  totalAvailable?: number;
  /** 当前聚焦的平铺卡片 ID；单键评级/旗标/色标仅作用于它。 */
  focusedId: string | null;
  onFocusTile: (id: string) => void;
  /** 点击右上角 X 或按 Backspace/Delete 移出该张照片。 */
  onDismissTile: (id: string) => void;
  /** 双击或按 Enter 在单图视图中打开该张照片。 */
  onOpenSingle: (id: string) => void;
  /** 按 Esc 退出多图筛选视图回到单图视图。 */
  onExitSurvey: () => void;
  lumenStatus?: LumenStatus;
  getTone?: (group: PhotoGroupInfo) => ToneAdjustments | undefined;
  pairSourceMode?: PairSourceMode;
}

interface SurveyTileProps {
  group: PhotoGroupInfo;
  focused: boolean;
  tone?: ToneAdjustments;
  lumenStatus: LumenStatus;
  preferRaw: boolean;
  onFocus: () => void;
  onDismiss: () => void;
  onOpenSingle: () => void;
}

const SurveyTile: React.FC<SurveyTileProps> = React.memo(
  ({ group, focused, tone, lumenStatus, preferRaw, onFocus, onDismiss, onOpenSingle }) => {
    // 严格走中等分辨率预览（1024px），绝不触发 useLumenDetail 1:1 RAW 解码。
    const image = useViewportImage(group, lumenStatus, 1024, false, preferRaw);
    const toneFilter = image.lumenActive ? 'none' : getToneFilterString(tone);
    const colorLabel = isColorLabel(group.label) ? group.label : null;

    return (
      <div
        role="option"
        aria-selected={focused}
        data-testid={`survey-tile-${group.id}`}
        data-focused={focused ? 'true' : 'false'}
        onClick={onFocus}
        onDoubleClick={onOpenSingle}
        className={`relative flex flex-col min-w-0 min-h-0 rounded-md overflow-hidden bg-background-base border transition-colors select-none cursor-pointer ${
          focused
            ? 'border-amber-400 ring-2 ring-amber-400/70'
            : 'border-border-default hover:border-white/40'
        }`}
      >
        {/* Preview area */}
        <div className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden bg-background-base p-1">
          {image.src ? (
            <img
              src={image.src}
              alt={group.baseName}
              draggable={false}
              onError={image.markBroken}
              style={{
                imageOrientation: 'from-image',
                filter: toneFilter,
              }}
              className="max-h-full max-w-full object-contain pointer-events-none"
            />
          ) : (
            <div className="text-[11px] text-white/50 text-center px-2">
              {image.loading ? '正在渲染 RAW…' : image.rawOnly ? 'RAW 预览不可用' : '预览加载失败'}
            </div>
          )}

          {/* Top-right dismiss button (WCAG 2.2 >= 24x24px tap-target) */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss();
            }}
            data-testid={`survey-dismiss-${group.id}`}
            aria-label={`移出多图视图 ${group.baseName}`}
            title="从多图视图移除 (Backspace / Delete)"
            className="focus-ring press tap-target absolute top-1.5 right-1.5 flex items-center justify-center rounded-md bg-background-base/80 hover:bg-rose-500/80 text-white/80 hover:text-white border border-border-default active:scale-[0.96]"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Compact bottom metadata strip */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-2 py-1 bg-background-panel border-t border-border-subtle text-[11px]">
          <div className="flex items-center gap-1.5 min-w-0">
            {colorLabel && (
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${LABEL_DOT_CLASS[colorLabel]}`}
                title={`色标：${LABEL_NAMES[colorLabel]}`}
                aria-label={`色标：${LABEL_NAMES[colorLabel]}`}
              />
            )}
            <span className="font-mono text-white/90 truncate" title={group.baseName}>
              {group.baseName}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {group.rating > 0 && (
              <span
                className="flex items-center gap-0.5 text-amber-400 font-mono tabular-nums"
                aria-label={`${group.rating} 星`}
              >
                <Star className="w-3 h-3 fill-amber-400 text-amber-400" aria-hidden="true" />
                <span>{group.rating}</span>
              </span>
            )}
            {group.flag === 'pick' && (
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-400/40 text-[10px] font-medium leading-none"
                aria-label="已保留"
              >
                <Check className="w-2.5 h-2.5" aria-hidden="true" />
                <span>保留</span>
              </span>
            )}
            {group.flag === 'reject' && (
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-400/40 text-[10px] font-medium leading-none"
                aria-label="已淘汰"
              >
                <X className="w-2.5 h-2.5" aria-hidden="true" />
                <span>淘汰</span>
              </span>
            )}
          </div>
        </div>
      </div>
    );
  },
);
SurveyTile.displayName = 'SurveyTile';

export const SurveyViewport: React.FC<SurveyViewportProps> = ({
  groups,
  totalAvailable = groups.length,
  focusedId,
  onFocusTile,
  onDismissTile,
  onOpenSingle,
  onExitSurvey,
  lumenStatus = LUMEN_UNAVAILABLE,
  getTone,
  pairSourceMode = 'jpg',
}) => {
  const displayedGroups = useMemo(() => groups.slice(0, SURVEY_MAX_TILES), [groups]);
  const overflowCount = Math.max(0, groups.length - SURVEY_MAX_TILES);
  const { cols, rows } = useMemo(
    () => computeSurveyGridLayout(displayedGroups.length),
    [displayedGroups.length],
  );

  const effectiveFocusedId = useMemo(() => {
    if (displayedGroups.length === 0) return null;
    if (focusedId && displayedGroups.some((g) => g.id === focusedId)) return focusedId;
    return displayedGroups[0].id;
  }, [displayedGroups, focusedId]);

  const focusedIndex = useMemo(
    () =>
      effectiveFocusedId ? displayedGroups.findIndex((g) => g.id === effectiveFocusedId) : -1,
    [displayedGroups, effectiveFocusedId],
  );

  useEffect(() => {
    const isDialogOpen = () =>
      document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
    const isPopupMenuOpen = () => document.querySelector('[role="menu"]') !== null;
    const isFormControlOrEditing = (el: Element | null): boolean =>
      !!el &&
      (el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        (el as HTMLElement).isContentEditable ||
        el.tagName === 'SELECT');
    const isFocusInsideGrid = (): boolean => {
      const active = document.activeElement;
      return (
        !!active &&
        active.closest('[data-testid="sidebar-grid"] [role="listbox"]') !== null
      );
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isDialogOpen() || isPopupMenuOpen()) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isFormControlOrEditing(e.target as Element | null)) return;

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        onExitSurvey();
        return;
      }

      if (isFocusInsideGrid()) return;
      if (displayedGroups.length === 0 || focusedIndex < 0) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextIdx = Math.max(0, focusedIndex - 1);
        onFocusTile(displayedGroups[nextIdx].id);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const nextIdx = Math.min(displayedGroups.length - 1, focusedIndex + 1);
        onFocusTile(displayedGroups[nextIdx].id);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const nextIdx = Math.max(0, focusedIndex - cols);
        onFocusTile(displayedGroups[nextIdx].id);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = Math.min(displayedGroups.length - 1, focusedIndex + cols);
        onFocusTile(displayedGroups[nextIdx].id);
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        if (effectiveFocusedId) onDismissTile(effectiveFocusedId);
        return;
      }
      if (e.key === 'Enter') {
        // Don't hijack Enter if user focused an explicit button (e.g. dismiss button)
        const targetEl = e.target as Element | null;
        if (targetEl?.tagName === 'BUTTON') return;
        e.preventDefault();
        if (effectiveFocusedId) onOpenSingle(effectiveFocusedId);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    displayedGroups,
    focusedIndex,
    effectiveFocusedId,
    cols,
    onFocusTile,
    onDismissTile,
    onOpenSingle,
    onExitSurvey,
  ]);

  const showEmptyPrompt =
    displayedGroups.length === 0 || (displayedGroups.length < 2 && totalAvailable < 2);

  if (showEmptyPrompt) {
    return (
      <div
        data-testid="survey-empty-state"
        className="flex-1 flex flex-col items-center justify-center gap-3 bg-background-base px-6 text-center select-none"
      >
        <div className="w-12 h-12 rounded-xl bg-background-surface-hover border border-border-default flex items-center justify-center text-white/60">
          <LayoutGrid className="w-6 h-6" aria-hidden="true" />
        </div>
        <h2 className="text-base font-semibold text-white">
          {totalAvailable < 2 ? '当前照片不足 2 张，无法多图对比' : '未选择用于多图筛选的照片'}
        </h2>
        <p className="text-xs text-white/60 max-w-md leading-relaxed">
          {totalAvailable < 2
            ? '请打开包含至少 2 张照片的文件夹，或放宽当前筛选条件后再进入多图筛选视图（N）。'
            : '请在右侧缩略图宫格中使用 Ctrl/⌘ + 点击 或 Shift + 点击 选择 2–12 张照片，即可在此同屏对比并逐张淘汰。'}
        </p>
        <button
          type="button"
          onClick={onExitSurvey}
          className="focus-ring press tap-target mt-1 px-3 py-1.5 rounded-md bg-background-surface-hover hover:bg-white/10 border border-border-default text-xs text-white active:scale-[0.96]"
        >
          返回单图视图 (Esc)
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="survey-viewport"
      className="flex-1 flex flex-col min-w-0 min-h-0 bg-background-base overflow-hidden"
    >
      {overflowCount > 0 && (
        <div
          role="status"
          data-testid="survey-overflow-notice"
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-amber-500/15 border-b border-amber-400/30 text-xs text-amber-200"
        >
          <span>
            已选中 {groups.length} 张照片，多图视图最多同时显示前 {SURVEY_MAX_TILES} 张（另有{' '}
            {overflowCount} 张未显示）。移出任意卡片后将自动补位。
          </span>
        </div>
      )}

      <div
        role="listbox"
        aria-label="多图筛选网格"
        data-testid="survey-grid"
        data-cols={cols}
        data-rows={rows}
        style={{
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
        }}
        className="flex-1 min-h-0 grid gap-2 p-2.5 overflow-hidden"
      >
        {displayedGroups.map((group) => (
          <SurveyTile
            key={group.id}
            group={group}
            focused={group.id === effectiveFocusedId}
            tone={getTone?.(group)}
            lumenStatus={lumenStatus}
            preferRaw={pairSourceMode === 'raw'}
            onFocus={() => onFocusTile(group.id)}
            onDismiss={() => onDismissTile(group.id)}
            onOpenSingle={() => onOpenSingle(group.id)}
          />
        ))}
      </div>
    </div>
  );
};
