/**
 * 导出弹窗的**表单状态机**（state + 派生 + 校验，不含运行与文案）。
 *
 * 边界：
 *  - 这里只管「用户填了什么」以及「这些填写能不能执行」；
 *  - 运行进度、取消、结果提示归 `useExportRun`；
 *  - 句子怎么拼归 `exportMessages`，这里只调用它的校验入口。
 *
 * 为什么不把 `validation` 留在组件里：按钮的 `disabled` 与「点了按钮后的提示」
 * 必须来自同一个判断，否则会出现「按钮可点但点了报错」或反过来的割裂。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../services/api';
import type {
  ExportMode,
  FilterMode,
  PhotoGroupInfo,
  RenderFormat,
  WatermarkPresetName,
} from '../types';
import { buildValidationMessage } from '../components/export/exportMessages';
import {
  DEFAULT_EXPORT_FILTER,
  EXPORT_FILTERS,
  resolveExportFilter,
  type ExportFilterContext,
  type ExportFilterValue,
} from '../components/export/exportFilters';
import { matchesFilter } from '../utils/filterMatch';
import { matchesQuery, matchesTermGroups, type QueryParseResult } from '../utils/queryMatch';
import {
  compileLibraryFilterToGroups,
  isLibraryFilterActive,
  type LibraryFilterState,
} from '../utils/libraryFilter';
import {
  DEFAULT_RENDER_QUALITY,
  DEFAULT_SEQ_PADDING,
  DEFAULT_SEQ_START,
  DEFAULT_WATERMARK_SIZE,
  RENDER_QUALITY_MAX,
  RENDER_QUALITY_MIN,
  SEQ_PADDING_MAX,
  SEQ_PADDING_MIN,
  clampSeqPadding,
  clampSeqStart,
} from '../components/export/exportConfig';
import { useNumericDraft } from './useNumericDraft';
import {
  compileSubfolderTemplate,
  resolveExportPreviewPath,
  validateTemplateFields,
} from '../components/export/exportTemplates';
import { normalizeDir, normalizedParentDirOf } from '../utils/pathNormalize';

/** 无查询时的空解析结果（稳定引用，避免每次渲染新建）。 */
const EMPTY_QUERY: QueryParseResult = { terms: [], errors: [], pending: [] };

/** 从未打开过弹窗时的稳定空派生默认值，避免关闭态分配新数组/对象。 */
const EMPTY_CANDIDATES: PhotoGroupInfo[] = [];
const EMPTY_COUNTS_BY_FILTER = Object.fromEntries(
  EXPORT_FILTERS.map((f) => [f.value, 0]),
) as Record<ExportFilterValue, number>;

interface DerivedExportSnapshot {
  candidates: PhotoGroupInfo[];
  countsByFilter: Record<ExportFilterValue, number>;
  jpgOnlyCount: number;
  expectedFileCount: number;
  targetIsSourceDir: boolean;
}

const EMPTY_DERIVED_SNAPSHOT: DerivedExportSnapshot = {
  candidates: EMPTY_CANDIDATES,
  countsByFilter: EMPTY_COUNTS_BY_FILTER,
  jpgOnlyCount: 0,
  expectedFileCount: 0,
  targetIsSourceDir: false,
};

export interface UseExportFormOptions {
  groups: PhotoGroupInfo[];
  /** LUMEN 引擎是否可用 —— 成片模式的硬前置。 */
  lumenAvailable: boolean;
  /** 引擎不可用时的具体原因，透传给校验文案。 */
  lumenDetail?: string;
  /**
   * 宫格当前的 chips 档位与查询解析结果。
   *
   * 只服务 `current_query` 这一档 —— 让「导出范围 = 当前筛选结果」复用同一份
   * 谓词，而不是在导出侧再实现一遍。缺省时该档等价于「全部非淘汰」。
   */
  filterMode?: FilterMode;
  libraryFilter?: LibraryFilterState;
  queryParse?: QueryParseResult;
  /** 宫格当前多选的照片组 ID 集合；打开弹窗时若有有效多选则自动默认切到 `selected` 档。 */
  selectedIds?: ReadonlySet<string>;
  /**
   * 是否启用派生计算（默认 `true`，保持既有调用方与单测兼容）。
   *
   * 弹窗关闭时传 `false`：跳过 7 次全量 filter 与 2 次 reduce，同时保留上次
   * 派生快照，供 Modal 150ms 退场淡出时展示稳定计数；重新打开时立即用最新
   * `groups` / `filterMode` / `queryParse` 重算。
   */
  enabled?: boolean;
}

export interface ExportForm {
  // —— 模式 ——
  mode: ExportMode;
  setMode: (m: ExportMode) => void;

  // —— 目标目录 ——
  targetFolder: string;
  setTargetFolder: (v: string) => void;
  browseTarget: () => Promise<void>;

  // —— 复制选项（仅 copy 模式生效）——
  includeRaw: boolean;
  setIncludeRaw: (v: boolean) => void;
  includeJpg: boolean;
  setIncludeJpg: (v: boolean) => void;

  /**
   * 覆盖目标目录中的同名文件。两种模式共用，默认 `false`。
   *
   * 默认关是刻意的：不覆盖是保护用户已有文件的正确默认。但**没有**这个开关时，
   * 「调色 → 导出 → 再调 → 再导出」这条成片工作流的第二次导出会全部 skipped，
   * 用户拿到的仍是上一版，且界面没有任何办法让他覆盖。默认安全 ≠ 只能安全。
   */
  overwrite: boolean;
  setOverwrite: (v: boolean) => void;

  // —— 导出范围 ——
  filter: ExportFilterValue;
  setFilter: (v: ExportFilterValue) => void;
  /** 每个范围下的候选数量，供单选项的计数徽标使用。 */
  countsByFilter: Record<ExportFilterValue, number>;

  // —— 成片选项（仅 render 模式生效）——
  renderFormat: RenderFormat;
  setRenderFormat: (v: RenderFormat) => void;
  renderLongEdge: number;
  setRenderLongEdge: (v: number) => void;
  /** 输入框的原始文本：允许清空和中间态（如只敲了 "9"）。 */
  qualityText: string;
  setQualityText: (v: string) => void;
  /** 夹取后的实际质量 —— 运行与摘要都以它为准。 */
  quality: number;
  /**
   * 失焦时把输入框文本规整为夹取后的值（输入 200 → 显示 100）。
   *
   * 不做实时改写是刻意的：用户输入「9」想打「92」时，实时夹到 50 会把中间态打掉。
   * 也不自增 `resetSignal` —— 这是对同一次输入的收尾，不是新的输入。
   */
  commitQuality: () => void;
  /**
   * 质量被规整时的说明（如「已调整为 50（允许 50–100）」）。
   *
   * 静默改写输入框是不行的：用户会以为是自己输错了、或者程序乱改。`null`
   * 表示这次失焦没有发生规整。下一次键入即清除。
   */
  qualityNotice: string | null;

  // —— 成片水印（仅 render 模式 + JPEG 输出生效）——
  /**
   * 是否给成片加底边水印。默认关：水印多一次 JPEG 重编码，是用户的主动选择。
   */
  watermarkEnabled: boolean;
  setWatermarkEnabled: (v: boolean) => void;
  watermarkPreset: WatermarkPresetName;
  setWatermarkPreset: (v: WatermarkPresetName) => void;
  /** 底边高度占短边的百分比。UI 滑杆限定 8–35，后端再夹一次防脚本直调。 */
  watermarkSize: number;
  setWatermarkSize: (v: number) => void;

  // —— 命名与子目录模板（复制 / 移动 / 成片共用）——
  filenameTemplate: string;
  setFilenameTemplate: (v: string) => void;
  subfolderTemplate: string;
  setSubfolderTemplate: (v: string) => void;
  seqStart: number;
  setSeqStart: (v: number) => void;
  seqStartText: string;
  setSeqStartText: (v: string) => void;
  commitSeqStart: () => void;
  seqStartNotice: string | null;
  seqPadding: number;
  setSeqPadding: (v: number) => void;
  seqPaddingText: string;
  setSeqPaddingText: (v: string) => void;
  commitSeqPadding: () => void;
  seqPaddingNotice: string | null;
  /** 文件名模板的字段级校验错误。 */
  filenameError: string | null;
  /** 子目录模板的字段级校验错误。 */
  subfolderError: string | null;
  /** 模板校验错误（路径穿越、非法字符等，等价于 `filenameError ?? subfolderError`）。 */
  templateError: string | null;
  /** 首张候选照片的实时输出相对路径预览。 */
  previewPath: string | null;

  // —— 派生 ——
  candidates: PhotoGroupInfo[];
  /**
   * 本次预计真正落盘的**文件**数。
   *
   * 为什么需要它：`candidates` 数的是照片**组**，而结果条的「已导出 N 个」
   * 数的是**文件** —— 复制模式下一组可能产出 RAW + XMP + JPG 三个文件。
   * 只显示组数时，「预计 11 组」和「已导出 18 个」永远对不上，用户无法验算。
   *
   * 口径与后端 `export_items` 完全一致：勾了 RAW 且该组有 RAW 计 1，RAW 旁
   * 有 XMP 再计 1，勾了 JPG 且该组有 JPG 计 1。成片模式一图一文件，等于候选数。
   */
  expectedFileCount: number;
  targetIsSourceDir: boolean;
  /**
   * 候选里**仅含 JPG**（没有 RAW）的组数。
   *
   * 供成片设置提示「二次压缩」：这类组只能拿 JPG 当渲染源，再输出 JPEG 就是
   * 压第二次。数「没有 RAW 的组」而不是「有 RAW 的组」—— 只有前者才会真正
   * 吃到二次压缩，混拍场景下提示的数字才对得上用户看到的候选。
   */
  jpgOnlyCount: number;
  /** 表单层面的阻断原因；`null` 表示可以执行。 */
  validation: string | null;
  /** 表单层面是否可执行（不含「正在运行」，由容器再叠加）。 */
  canRun: boolean;

  /**
   * 输入每变化一次自增。容器监听它清空上一次的结果提示，
   * 这样 hook 既不用持有结果状态，容器也不用维护「哪些字段算输入」的依赖数组。
   */
  resetSignal: number;
}

/**
 * 把 setter 包成「写入值 + 通知重置」。
 *
 * `useState` 的 setter 引用恒定，所以这里返回的包装器也恒定 —— 传给子组件不会
 * 引起无谓重渲染。用统一包装而不是在每个 setter 里手写 `bump()`，是为了让
 * 「新增字段」这件事在结构上就带上重置语义，不靠人记得补。
 */
function useBumpingSetter<T>(
  setValue: (v: T) => void,
  bump: () => void,
): (v: T) => void {
  return useCallback(
    (v: T) => {
      setValue(v);
      bump();
    },
    [setValue, bump],
  );
}

export function useExportForm({
  groups,
  lumenAvailable,
  lumenDetail,
  filterMode = 'all',
  libraryFilter,
  queryParse,
  selectedIds,
  enabled = true,
}: UseExportFormOptions): ExportForm {
  const hasValidSelection = useMemo(
    () =>
      !!selectedIds &&
      selectedIds.size > 0 &&
      groups.some((g) => g.flag !== 'reject' && selectedIds.has(g.id)),
    [groups, selectedIds],
  );

  const [mode, setModeRaw] = useState<ExportMode>('copy');
  const [targetFolder, setTargetFolderRaw] = useState('');
  const [includeRaw, setIncludeRawRaw] = useState(true);
  const [includeJpg, setIncludeJpgRaw] = useState(true);
  const [overwrite, setOverwriteRaw] = useState(false);
  const [filter, setFilterRaw] = useState<ExportFilterValue>(() =>
    hasValidSelection ? 'selected' : DEFAULT_EXPORT_FILTER,
  );
  const [renderFormat, setRenderFormatRaw] = useState<RenderFormat>('jpg');
  const [renderLongEdge, setRenderLongEdgeRaw] = useState(0);
  const qualityDraft = useNumericDraft({
    value: DEFAULT_RENDER_QUALITY,
    min: RENDER_QUALITY_MIN,
    max: RENDER_QUALITY_MAX,
    fallback: DEFAULT_RENDER_QUALITY,
  });
  const [watermarkEnabled, setWatermarkEnabledRaw] = useState(false);
  const [watermarkPreset, setWatermarkPresetRaw] =
    useState<WatermarkPresetName>('gallery');
  const [watermarkSize, setWatermarkSizeRaw] = useState(DEFAULT_WATERMARK_SIZE);
  const [filenameTemplate, setFilenameTemplateRaw] = useState('');
  const [subfolderTemplate, setSubfolderTemplateRaw] = useState('');
  const seqStartDraft = useNumericDraft({
    value: DEFAULT_SEQ_START,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    fallback: DEFAULT_SEQ_START,
    formatNotice: (clamped) => `已调整为 ${clamped}（允许 >= 0）`,
  });
  const seqPaddingDraft = useNumericDraft({
    value: DEFAULT_SEQ_PADDING,
    min: SEQ_PADDING_MIN,
    max: SEQ_PADDING_MAX,
    fallback: DEFAULT_SEQ_PADDING,
  });
  const [resetSignal, setResetSignal] = useState(0);

  // 每次弹窗由关 → 开时：
  // 1) 若上次停留在破坏性的 `move` 模式，一律重置回安全的 `copy` 模式；
  // 2) 若当前存在非淘汰多选，自动切到 `selected` 档；若处于 `selected` 档但已无有效多选，回退默认档。
  const prevEnabledRef = useRef(enabled);
  useLayoutEffect(() => {
    const wasEnabled = prevEnabledRef.current;
    prevEnabledRef.current = enabled;
    if (enabled && !wasEnabled) {
      setModeRaw((cur) => (cur === 'move' ? 'copy' : cur));
      if (hasValidSelection) {
        setFilterRaw('selected');
      } else {
        setFilterRaw((cur) => (cur === 'selected' ? DEFAULT_EXPORT_FILTER : cur));
      }
    }
  }, [enabled, hasValidSelection]);

  const bump = useCallback(() => setResetSignal((n) => n + 1), []);

  const setMode = useBumpingSetter(setModeRaw, bump);
  const setTargetFolder = useBumpingSetter(setTargetFolderRaw, bump);
  const setIncludeRaw = useBumpingSetter(setIncludeRawRaw, bump);
  const setIncludeJpg = useBumpingSetter(setIncludeJpgRaw, bump);
  const setOverwrite = useBumpingSetter(setOverwriteRaw, bump);
  const setFilter = useBumpingSetter(setFilterRaw, bump);
  const setRenderFormat = useBumpingSetter(setRenderFormatRaw, bump);
  const setRenderLongEdge = useBumpingSetter(setRenderLongEdgeRaw, bump);
  /** 键入即清掉上一条规整说明 —— 那句话只对「刚刚那一次失焦」成立。 */
  const setQualityText = useBumpingSetter(qualityDraft.setText, bump);
  const setWatermarkEnabled = useBumpingSetter(setWatermarkEnabledRaw, bump);
  const setWatermarkPreset = useBumpingSetter(setWatermarkPresetRaw, bump);
  const setWatermarkSize = useBumpingSetter(setWatermarkSizeRaw, bump);
  const setFilenameTemplate = useBumpingSetter(setFilenameTemplateRaw, bump);
  const setSubfolderTemplate = useBumpingSetter(setSubfolderTemplateRaw, bump);
  const setSeqStartText = useBumpingSetter(seqStartDraft.setText, bump);
  const setSeqPaddingText = useBumpingSetter(seqPaddingDraft.setText, bump);
  const setSeqStart = useCallback(
    (v: number) => {
      setSeqStartText(String(clampSeqStart(v)));
    },
    [setSeqStartText],
  );
  const setSeqPadding = useCallback(
    (v: number) => {
      setSeqPaddingText(String(clampSeqPadding(v)));
    },
    [setSeqPaddingText],
  );
  const seqStart = seqStartDraft.numericValue;
  const seqStartText = seqStartDraft.text;
  const seqStartNotice = seqStartDraft.notice;
  const seqPadding = seqPaddingDraft.numericValue;
  const seqPaddingText = seqPaddingDraft.text;
  const seqPaddingNotice = seqPaddingDraft.notice;

  /**
   * 上一次 `enabled=true` 提交的派生快照。
   *
   * 弹窗关闭后（`enabled` 从 `true` → `false`），Modal 仍有 150ms 退场淡出期，
   * 期间返回这份快照可避免计数闪成 0；从未打开过时返回 `EMPTY_DERIVED_SNAPSHOT`。
   */
  const lastSnapshotRef = useRef<DerivedExportSnapshot>(EMPTY_DERIVED_SNAPSHOT);

  /**
   * `current_query` 档的求值上下文。
   *
   * 刻意用 `matchesQuery` 而不是 `matchesParsedQuery`：后者在语法出错时放行
   * 全部（宫格的行为），而导出绝不能靠猜。错误时 `queryInvalid` 让这一档
   * 候选归零，走既有的「没有候选」校验拦住导出。
   */
  const filterContext = useMemo<ExportFilterContext | null>(() => {
    if (!enabled) return null;
    const parsed = queryParse ?? EMPTY_QUERY;
    const compiledVisual =
      libraryFilter && isLibraryFilterActive(libraryFilter)
        ? compileLibraryFilterToGroups(libraryFilter)
        : null;
    return {
      matchesChips: (g) =>
        matchesFilter(g, filterMode) &&
        (!compiledVisual || matchesTermGroups(g, compiledVisual)),
      matchesQuery: (g) =>
        matchesQuery(g, parsed.terms) &&
        (!parsed.termGroups ||
          parsed.termGroups.length === 0 ||
          matchesTermGroups(g, parsed.termGroups)),
      queryInvalid: parsed.errors.length > 0,
      selectedIds,
    };
  }, [enabled, filterMode, libraryFilter, queryParse, selectedIds]);

  // `resolveExportFilter` 返回配置表里的常量引用，所以下面这层 useMemo 依赖是稳定的。
  const activeFilter = resolveExportFilter(filter);
  const candidates = useMemo(() => {
    if (!enabled || !filterContext) return lastSnapshotRef.current.candidates;
    return groups.filter((g) => activeFilter.test(g, filterContext));
  }, [enabled, groups, activeFilter, filterContext]);

  const countsByFilter = useMemo(() => {
    if (!enabled || !filterContext) return lastSnapshotRef.current.countsByFilter;
    const counts = {} as Record<ExportFilterValue, number>;
    for (const f of EXPORT_FILTERS) {
      counts[f.value] = groups.filter((g) => f.test(g, filterContext)).length;
    }
    return counts;
  }, [enabled, groups, filterContext]);

  /** 仅含 JPG 的候选组数（成片模式的二次压缩提示用）。 */
  const jpgOnlyCount = useMemo(() => {
    if (!enabled) return lastSnapshotRef.current.jpgOnlyCount;
    return candidates.reduce((n, g) => (g.raw ? n : n + 1), 0);
  }, [enabled, candidates]);

  /**
   * 预计落盘文件数 —— 逐条对齐后端 `export_items` 的复制逻辑：
   * 勾 RAW 且该组有 RAW → 1；该 RAW 旁存在 XMP → 再 +1；勾 JPG 且该组有 JPG → +1；
   * JPG 宿主旁存在同名 `.acr` → 再 +1（issue #206，旁车只跟非 RAW 宿主）。
   *
   * 成片模式一图一文件，等于候选组数（渲不出的是 failed，不在预计量里承诺）。
   */
  const expectedFileCount = useMemo(() => {
    if (!enabled) return lastSnapshotRef.current.expectedFileCount;
    if (mode !== 'copy' && mode !== 'move') return candidates.length;
    return candidates.reduce((n, g) => {
      const raw = includeRaw && g.raw ? 1 : 0;
      const xmp = includeRaw && g.raw && g.hasXmp ? 1 : 0;
      const jpg = includeJpg && g.jpg ? 1 : 0;
      const acr = includeJpg && g.jpg && g.hasAcr ? 1 : 0;
      return n + raw + xmp + jpg + acr;
    }, 0);
  }, [enabled, mode, candidates, includeRaw, includeJpg]);

  const { filenameError, subfolderError } = useMemo(
    () => validateTemplateFields(filenameTemplate, subfolderTemplate),
    [filenameTemplate, subfolderTemplate],
  );
  const templateError = filenameError ?? subfolderError;

  /**
   * 源目录索引（随 `[enabled, candidates]` 重建一次）：
   * - `sourceDirSet`：所有候选源文件的归一化父目录集合；
   * - `candidatesBySourceDir`：按源目录分桶的候选列表（用于动态模板命中前缀后的精确核验）；
   * - `emptyTemplateConflictTargets`：空子目录模板下会与任一源文件父目录冲突的目标目录集合（含嵌套 `relativeDir`）。
   */
  const sourceDirIndex = useMemo(() => {
    if (!enabled) return null;
    const sourceDirSet = new Set<string>();
    const candidatesBySourceDir = new Map<string, PhotoGroupInfo[]>();
    const emptyTemplateConflictTargets = new Set<string>();

    for (const g of candidates) {
      const rel = g.relativeDir?.trim() ?? '';
      const normRel = rel ? normalizeDir(rel) : '';
      const jpgDir = g.jpg?.path != null ? normalizedParentDirOf(g.jpg.path) : null;
      const rawDir = g.raw?.path != null ? normalizedParentDirOf(g.raw.path) : null;

      const addDir = (srcDir: string) => {
        sourceDirSet.add(srcDir);
        const bucket = candidatesBySourceDir.get(srcDir);
        if (bucket) {
          bucket.push(g);
        } else {
          candidatesBySourceDir.set(srcDir, [g]);
        }
        if (!normRel) {
          emptyTemplateConflictTargets.add(srcDir);
        } else {
          const suffix = `/${normRel}`;
          if (srcDir.endsWith(suffix)) {
            emptyTemplateConflictTargets.add(srcDir.slice(0, srcDir.length - suffix.length));
          }
        }
      };

      if (jpgDir !== null) addDir(jpgDir);
      if (rawDir !== null && rawDir !== jpgDir) addDir(rawDir);
    }

    return { sourceDirSet, candidatesBySourceDir, emptyTemplateConflictTargets };
  }, [enabled, candidates]);

  const compiledSubfolderTemplate = useMemo(
    () => compileSubfolderTemplate(subfolderTemplate, seqStart, seqPadding),
    [subfolderTemplate, seqStart, seqPadding],
  );

  /**
   * 目标目录（含有效子目录） = 任一候选的源目录 → 必须拦下（`fs::copy` 同路径会截断原片）。
   *
   * 性能：空模板与静态/`{seq}` 模板走 O(1) Set 查找；动态模板先按 `normalizedTarget` 前缀剪枝源目录集合，
   * 仅对落入目标子树内的源目录分桶逐项解析，消除每次按键的全量 O(N) 扫描。
   */
  const targetIsSourceDir = useMemo(() => {
    if (!enabled) return lastSnapshotRef.current.targetIsSourceDir;
    const target = targetFolder.trim();
    if (!target || !sourceDirIndex) return false;
    const normalizedTarget = normalizeDir(target);

    if (compiledSubfolderTemplate.isEmpty) {
      return sourceDirIndex.emptyTemplateConflictTargets.has(normalizedTarget);
    }

    if (compiledSubfolderTemplate.staticSubdir !== null) {
      const sub = compiledSubfolderTemplate.staticSubdir;
      const effectiveTarget = sub
        ? normalizeDir(`${normalizedTarget}/${sub}`)
        : normalizedTarget;
      return sourceDirIndex.sourceDirSet.has(effectiveTarget);
    }

    const prefix = normalizedTarget ? `${normalizedTarget}/` : '/';
    for (const srcDir of sourceDirIndex.sourceDirSet) {
      if (srcDir !== normalizedTarget && !srcDir.startsWith(prefix)) continue;
      const bucket = sourceDirIndex.candidatesBySourceDir.get(srcDir);
      if (!bucket) continue;
      for (const g of bucket) {
        const subdir = compiledSubfolderTemplate.resolve(g);
        const effectiveTarget = subdir
          ? normalizeDir(`${normalizedTarget}/${subdir}`)
          : normalizedTarget;
        if (effectiveTarget === srcDir) return true;
      }
    }
    return false;
  }, [enabled, sourceDirIndex, targetFolder, compiledSubfolderTemplate]);

  const previewPath = useMemo(() => {
    const first = candidates[0];
    if (!first) return null;
    return resolveExportPreviewPath({
      group: first,
      mode,
      includeRaw,
      includeJpg,
      renderFormat,
      filenameTemplate,
      subfolderTemplate,
      seqStart,
      seqPadding,
    });
  }, [
    candidates,
    mode,
    includeRaw,
    includeJpg,
    renderFormat,
    filenameTemplate,
    subfolderTemplate,
    seqStart,
    seqPadding,
  ]);

  // 提交后同步更新快照：确保紧随其后的关闭渲染立即拿到最新计数，同时避免在 render 期间写 ref。
  useLayoutEffect(() => {
    if (!enabled) return;
    lastSnapshotRef.current = {
      candidates,
      countsByFilter,
      jpgOnlyCount,
      expectedFileCount,
      targetIsSourceDir,
    };
  }, [enabled, candidates, countsByFilter, jpgOnlyCount, expectedFileCount, targetIsSourceDir]);

  const quality = qualityDraft.numericValue;
  const qualityText = qualityDraft.text;
  const qualityNotice = qualityDraft.notice;

  const validation = useMemo(
    () =>
      buildValidationMessage({
        mode,
        targetFolder,
        targetIsSourceDir,
        candidateCount: candidates.length,
        expectedFileCount,
        templateError,
        includeRaw,
        includeJpg,
        lumenAvailable,
        lumenDetail,
      }),
    [
      mode,
      targetFolder,
      targetIsSourceDir,
      candidates.length,
      expectedFileCount,
      templateError,
      includeRaw,
      includeJpg,
      lumenAvailable,
      lumenDetail,
    ],
  );

  const browseTarget = useCallback(async () => {
    const selected = await api.selectFolderDialog(targetFolder);
    // 用户取消选择时返回 null：不能把空值写回去覆盖已有输入。
    if (selected) setTargetFolder(selected);
  }, [targetFolder, setTargetFolder]);

  const commitQuality = useCallback(() => {
    qualityDraft.commit();
  }, [qualityDraft.commit]);

  const commitSeqStart = useCallback(() => {
    seqStartDraft.commit();
  }, [seqStartDraft.commit]);

  const commitSeqPadding = useCallback(() => {
    seqPaddingDraft.commit();
  }, [seqPaddingDraft.commit]);

  return {
    mode,
    setMode,
    targetFolder,
    setTargetFolder,
    browseTarget,
    includeRaw,
    setIncludeRaw,
    includeJpg,
    setIncludeJpg,
    overwrite,
    setOverwrite,
    filter,
    setFilter,
    countsByFilter,
    renderFormat,
    setRenderFormat,
    renderLongEdge,
    setRenderLongEdge,
    qualityText,
    setQualityText,
    quality,
    commitQuality,
    qualityNotice,
    watermarkEnabled,
    setWatermarkEnabled,
    watermarkPreset,
    setWatermarkPreset,
    watermarkSize,
    setWatermarkSize,
    filenameTemplate,
    setFilenameTemplate,
    subfolderTemplate,
    setSubfolderTemplate,
    seqStart,
    setSeqStart,
    seqStartText,
    setSeqStartText,
    commitSeqStart,
    seqStartNotice,
    seqPadding,
    setSeqPadding,
    seqPaddingText,
    setSeqPaddingText,
    commitSeqPadding,
    seqPaddingNotice,
    filenameError,
    subfolderError,
    templateError,
    previewPath,
    candidates,
    expectedFileCount,
    targetIsSourceDir,
    jpgOnlyCount,
    validation,
    canRun: validation === null,
    resetSignal,
  };
}
