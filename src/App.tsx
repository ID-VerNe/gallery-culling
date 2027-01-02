import { useState, useMemo, useCallback, useEffect, useRef, lazy, Suspense } from 'react';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { FolderOpen } from 'lucide-react';
import { TopBar } from './components/TopBar';
import { LibraryFilterBar } from './components/LibraryFilterBar';
import { ThumbnailGrid } from './components/ThumbnailGrid';
import { PreviewViewport } from './components/PreviewViewport';
import { ExifInspectorPanel } from './components/ExifInspectorPanel';
import { BottomBar } from './components/BottomBar';
import { PhotoContextMenu } from './components/PhotoContextMenu';
import { normalizeExternalEditors } from './utils/externalEditors';
import type { MovedFilesInfo } from './components/BatchExportModal';
import type { AlbumSaveScope } from './components/AlbumDialog';
import { applyBatchMetadataUpdate } from './utils/batchMetadataUpdate';
import {
  applyBatchRenameGroups,
  remapGroupId,
  remapSelectedIds,
} from './utils/batchRenameUpdate';

const BeforeAfterViewport = lazy(() =>
  import('./components/BeforeAfterViewport').then((m) => ({ default: m.BeforeAfterViewport })),
);
const SplitCompareViewport = lazy(() =>
  import('./components/SplitCompareViewport').then((m) => ({ default: m.SplitCompareViewport })),
);
const SurveyViewport = lazy(() =>
  import('./components/SurveyViewport').then((m) => ({ default: m.SurveyViewport })),
);
const TonalAdjuster = lazy(() =>
  import('./components/TonalAdjuster').then((m) => ({ default: m.TonalAdjuster })),
);
const BatchExportModal = lazy(() =>
  import('./components/BatchExportModal').then((m) => ({ default: m.BatchExportModal })),
);
const TrashRejectedModal = lazy(() =>
  import('./components/TrashRejectedModal').then((m) => ({ default: m.TrashRejectedModal })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const MetadataEditorModal = lazy(() =>
  import('./components/MetadataEditorModal').then((m) => ({ default: m.MetadataEditorModal })),
);
const ShortcutHelpModal = lazy(() =>
  import('./components/ShortcutHelpModal').then((m) => ({ default: m.ShortcutHelpModal })),
);
const ConfirmDialog = lazy(() =>
  import('./components/ConfirmDialog').then((m) => ({ default: m.ConfirmDialog })),
);
const XmpConflictDialog = lazy(() =>
  import('./components/XmpConflictDialog').then((m) => ({ default: m.XmpConflictDialog })),
);
const AlbumDialog = lazy(() =>
  import('./components/AlbumDialog').then((m) => ({ default: m.AlbumDialog })),
);
const LrcatDialog = lazy(() =>
  import('./components/LrcatDialog').then((m) => ({ default: m.LrcatDialog })),
);
const BatchRenameModal = lazy(() =>
  import('./components/BatchRenameModal').then((m) => ({ default: m.BatchRenameModal })),
);

/**
 * 首次打开门控：关闭的弹窗启动时不挂载也不拉取 chunk；首次打开后保持挂载，
 * 以便关闭时完整保留 Modal 内部的 150ms `MODAL_EXIT_MS` 退场淡出过渡。
 */
function useHasOpened(isOpen: boolean): boolean {
  const [opened, setOpened] = useState(isOpen);
  if (isOpen && !opened) {
    setOpened(true);
  }
  return opened || isOpen;
}
import { ToastProvider, useToast } from './components/Toast';
import { ShortcutPresetProvider } from './contexts/ShortcutPresetContext';
import { TaskProgressBar } from './components/TaskProgressBar';
import { api } from './services/api';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useLumenStartupNotice } from './hooks/useLumenStartupNotice';
import { useLumenEngine } from './hooks/useLumenEngine';
import { LumenEngineBanner } from './components/LumenEngineBanner';
import { useAppSettings } from './hooks/useAppSettings';
import { useAutoUpdate } from './hooks/useAutoUpdate';
import { useCollection } from './hooks/useCollection';
import { useComparePin } from './hooks/useComparePin';
import { useFolderScan } from './hooks/useFolderScan';
import { useBatchOps } from './hooks/useBatchOps';
import { useRatingFlagSync, type UndoConflict } from './hooks/useRatingFlagSync';
import { useXmpRefresh } from './hooks/useXmpRefresh';
import { useAlbum } from './hooks/useAlbum';
import { useLrcatImport } from './hooks/useLrcatImport';
import { useToneEditing } from './hooks/useToneEditing';
import {
  useHistogramAnalysis,
  type ActiveHistogramSource,
} from './hooks/useHistogramAnalysis';
import { useSidebarCrossFade, type SidebarPanel } from './hooks/useSidebarCrossFade';
import { useToneBatch } from './hooks/useToneBatch';
import { useTaskMutex, useActivity, TaskMutexProvider } from './hooks/useTaskMutex';
import { useSessionDebounce } from './hooks/useSessionDebounce';
import { toLumenGateStatus, useLumenStatus } from './hooks/useLumenStatus';
import { useLumenOrchestration } from './hooks/useLumenOrchestration';
import { useExternalApps } from './hooks/useExternalApps';
import { useScanSessionPolicy } from './hooks/useScanSessionPolicy';
import { selectStatusPanes } from './utils/statusViewModel';
import {
  createPreviewZoomStore,
  type PreviewZoomStore,
} from './utils/previewZoomStore';
import { selectViewportEmptyState } from './utils/viewportEmptyState';
import {
  BatchRenameResult,
  IptcPatch,
  LoupeOverlayMode,
  LumenEngineStatus,
  PairSourceMode,
  PhotoGroupInfo,
  RecentFolderEntry,
  SortDirection,
  SortOrder,
  ToneAdjustments,
  TrashOutcome,
  ViewMode,
} from './types';
import {
  EMPTY_LIBRARY_FILTER,
  type LibraryFilterState,
  type LibraryFilterTab,
} from './utils/libraryFilter';
import type { FocusPeakingColor, FocusPeakingSensitivity } from './utils/imageAnalysis';
/** 多图筛选（Survey）视图最多同时渲染 12 张，与 SurveyViewport.SURVEY_MAX_TILES 保持一致。 */
const SURVEY_MAX_TILES = 12;
import { DEFAULT_TONE } from './utils/autoTone';
import { isToneAutoSaveEnabled } from './utils/toneAutoSave';
import { resolveShortcutPreset } from './utils/shortcutCatalog';
import { sortAlbumGroups, toAlbumItems } from './utils/albumGroups';
import { defaultSortDirection, sortPhotoGroups } from './utils/sortPhotoGroups';
import { isSameDir } from './utils/pathNormalize';
import { usesExifField } from './utils/queryMatch';
import { fileNameOf } from './utils/pathNormalize';
import type { ContextMenuPoint } from './utils/menuKeyboard';


function AppShell() {
  const toast = useToast();
  // issue #68：随包引擎在后台预热，失败时弹常驻错误提示（不静默降级）。
  useLumenStartupNotice();
  // issue #75：引擎改为运行时下载；这里只显示下载/失败状态与重试入口，不阻塞首屏。
  const lumenEngine = useLumenEngine();
  /** FR-09：一张表回答「现在能不能开始」。各任务只声明自己是否在跑。 */
  const mutex = useTaskMutex();

  // 读回设置并回填默认目录。必须在 jpgFolder/rawFolder/sortOrder 的 state
  // 声明之后挂载，所以放在它们后面。
  // issue #108 PB：回填默认目录时同步预读该目录的会话断点（只读不写），
  // 暂存 startupHistoryRef，扫描完成时作兜底（扫描时读回为空才用），
  // 与 userMovedDuringScan 的“用户优先”不冲突。经由回调异步触发，
  // 此时后面声明的 startupHistoryRef 已初始化（与 setJpgFolder 同模式）。
  const {
    settings,
    recentFolders,
    applySettings,
    persistFolders,
    persistIncludeSubfolders,
    persistSortPreference,
    persistShortcutPreset,
    removeRecentFolder,
    clearRecentFolders,
    lumenRefreshToken,
  } = useAppSettings((s) => {
    if (s.defaultJpgFolder) {
      setJpgFolder(s.defaultJpgFolder);
      const folder = s.defaultJpgFolder;
      void api
        .loadSession(folder)
        .then((h) => {
          if (h) startupHistoryRef.current = { folder, index: h[0] };
        })
        .catch(() => {});
    }
    if (s.defaultRawFolder) setRawFolder(s.defaultRawFolder);
    if (s.sortOrder) {
      const restoredOrder = s.sortOrder as SortOrder;
      setSortOrder(restoredOrder);
      setSortDirection(s.sortDirection ?? defaultSortDirection(restoredOrder));
    }
    if (typeof s.includeSubfolders === 'boolean') {
      setIncludeSubfolders(s.includeSubfolders);
    }
  });
  const {
    dialog: updateDialog,
    currentVersion,
    checkState: updateCheckState,
    skippedVersion,
    checkNow,
    restoreSkipped,
  } = useAutoUpdate();

  // 模态框开关（导出 / 设置 / 元数据 / 批量重命名 / 快捷键帮助）。
  const [isExportOpen, setIsExportOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isMetadataOpen, setIsMetadataOpen] = useState(false);
  const [isBatchRenameOpen, setIsBatchRenameOpen] = useState(false);
  const [isShortcutHelpOpen, setIsShortcutHelpOpen] = useState(false);

  const collection = useCollection();
  const {
    groups,
    filteredGroups,
    visibleGroups,
    selectedVisibleIndex,
    selectedIndex,
    compareIndex,
    currentGroup,
    filterMode,
    libraryFilter,
    filterBarOpen,
    filterEvaluation,
    hasVisualFilter,
    activeFilterCount,
    queryParse,
    visibleSelectedIds,
    gridSearch,
    gridSearchOpen,
    gridSearchFocusToken,
    handleLibraryFilterChange: applyLibraryFilterChange,
    resetAllFilters: applyResetAllFilters,
    reorderGroups,
    handlePrev: selectPrev,
    handleNext: selectNext,
    handleSelectPhoto: selectPhoto,
    setGroups,
    setSelectedIndex,
    setCompareIndex,
    setSelectedIds,
    setFilterMode,
    setLibraryFilter,
    setFilterBarOpen,
    setGridSearch,
    setGridSearchOpen,
    setGridSearchFocusToken,
  } = collection;

  const rejectedCount = useMemo(
    () => groups.reduce((acc, g) => acc + (g.flag === 'reject' ? 1 : 0), 0),
    [groups],
  );

  const [loupeOverlayMode, setLoupeOverlayMode] = useState<LoupeOverlayMode>('compact');
  const [showExifInspector, setShowExifInspector] = useState(false);
  const [filterBarTab, setFilterBarTab] = useState<LibraryFilterTab>('both');


  /**
   * 最新选中索引的 ref 镜像：扫描完成的「用户是否动过」判定需要读**当前值**，
   * 而 handleScanned 是空依赖 useCallback（闭包拿不到最新 state）。
   * 渲染期赋值与 useSessionDebounce 的 sessionRef 同一模式。
   */
  const selectedIndexRef = useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;

  /**
   * issue #108 PB：启动预读的会话断点（folder 精确匹配）。
   * settings 回填时填充；handleScanned 空依赖读它做兜底。
   */
  const startupHistoryRef = useRef<{ folder: string; index: number } | null>(null);

  /**
   * issue #108 PA：当前已完成扫描的目录（state，驱动 useSessionDebounce 的
   * hasScanned 门控重新渲染）。换目录后 false 直到新目录扫描完成。
   */
  const [scannedFolder, setScannedFolder] = useState('');

  /** 稳定引用：useFolderScan 的 handleScan 依赖它，内联箭头会让 identity 抖动。 */
  const getSelectedIndex = useCallback(() => selectedIndexRef.current, []);

  /**
   * 选片集身份的清空通道。
   *
   * `handleScanned` 是空依赖 useCallback，拿不到后面才声明的 `album`；而扫描
   * 成功就意味着集合换了来源，「来自选片集 xxx」的标签必须当场撤掉，否则顶栏
   * 会声称这批照片来自某本选片集，实际却是刚扫的目录。
   *
   * 与 `selectedIndexRef` / `oneToOneRef` 同一个模式：用一个 ref 把「后声明的
   * 能力」交给「先声明的回调」。
   */
  const albumClearRef = useRef<() => void>(() => {});

  /** 乐观更新落回集合：评级、调色保存、AI 蒙版三处共用同一入口。 */
  const patchGroup = useCallback(
    (id: string, patch: Partial<PhotoGroupInfo>) => {
      setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, ...patch } : g)));
    },
    [],
  );

  /**
   * 扫描成功后的集合/对比状态更新。
   *
   * 独立成 useCallback：它是 useFolderScan 的入参，每次渲染新建函数会让
   * handleScan 的 identity 抖动，进而触发重扫 effect。
   */
  const rating = useRatingFlagSync({
    currentGroup,
    onGroupPatched: patchGroup,
    selectedCount: visibleSelectedIds.size,
  });
  const {
    unsyncedIds,
    pendingBatch,
    setPendingBatch,
    canUndo,
    canRedo,
    undoSummary,
    redoSummary,
    markSynced,
    markUnsynced,
    rate: handleRate,
    setFlag: handleFlag,
    applyRating,
    applyFlag,
    applyLabel,
    setLabel,
    pushCommand,
    retrySync: handleRetrySync,
    clearRatingFlag: handleClearRatingFlag,
    rotatePhotos,
    undo: handleUndo,
    redo: handleRedo,
    pendingConflict,
    confirmConflict,
    dismissConflict,
    clearCullUndo,
  } = rating;

  const [isTrashModalOpen, setIsTrashModalOpen] = useState(false);
  const [isTrashRunning, setIsTrashRunning] = useState(false);
  useActivity('trash', isTrashRunning);

  /** 废片移入回收站后，仅把后端确认移走的 trashedPaths 从当前集合中移除或降级，并清空撤销栈。 */
  const handlePhotosTrashed = useCallback(
    (outcome: TrashOutcome) => {
      if (outcome.trashedPaths.length === 0) return;
      const trashedSet = new Set(outcome.trashedPaths);

      const removedIds = new Set<string>();
      setGroups((prev) => {
        const next: PhotoGroupInfo[] = [];
        for (const g of prev) {
          const rawRemoved = !!g.raw && trashedSet.has(g.raw.path);
          const jpgRemoved = !!g.jpg && trashedSet.has(g.jpg.path);
          if (!rawRemoved && !jpgRemoved) {
            next.push(g);
            continue;
          }
          const nextRaw = rawRemoved ? undefined : g.raw;
          const nextJpg = jpgRemoved ? undefined : g.jpg;
          if (!nextRaw && !nextJpg) {
            removedIds.add(g.id);
            continue;
          }
          next.push({
            ...g,
            raw: nextRaw,
            jpg: nextJpg,
            status: nextRaw && nextJpg ? 'COMPLETE' : nextRaw ? 'RAW_ONLY' : 'JPG_ONLY',
            hasXmp: nextRaw ? g.hasXmp : false,
            hasAcr: nextJpg ? g.hasAcr : false,
          });
        }
        return next;
      });

      // 同步基于当前 groups 计算被完全移走的 ID，避免批处理延迟 updater
      for (const g of groups) {
        const rawRemoved = !!g.raw && trashedSet.has(g.raw.path);
        const jpgRemoved = !!g.jpg && trashedSet.has(g.jpg.path);
        if (!rawRemoved && !jpgRemoved) continue;
        const nextRaw = rawRemoved ? undefined : g.raw;
        const nextJpg = jpgRemoved ? undefined : g.jpg;
        if (!nextRaw && !nextJpg) removedIds.add(g.id);
      }

      if (removedIds.size > 0) {
        setSelectedIds((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const id of prev) {
            if (removedIds.has(id)) changed = true;
            else next.add(id);
          }
          return changed ? next : prev;
        });
        setPinnedId((prev) => (prev && removedIds.has(prev) ? null : prev));
      }

      clearCullUndo();
    },
    [groups, setGroups, setSelectedIds, clearCullUndo],
  );

  /** 非破坏性 90° 旋转：多选时旋转所有可见选中照片，否则旋转当前照片。 */
  const handleRotate = useCallback(
    (direction: 'cw' | 'ccw') => {
      const targets =
        visibleSelectedIds.size > 1
          ? visibleGroups.filter((g) => visibleSelectedIds.has(g.id))
          : currentGroup
            ? [currentGroup]
            : [];
      if (targets.length === 0) return;
      void rotatePhotos(direction, targets);
    },
    [visibleSelectedIds, visibleGroups, currentGroup, rotatePhotos],
  );
  const handleRotateCcw = useCallback(() => handleRotate('ccw'), [handleRotate]);
  const handleRotateCw = useCallback(() => handleRotate('cw'), [handleRotate]);

  /** 批量导出「原片移动」提交成功后，从当前网格集合中移除已移走的文件/照片组并清空失效撤销栈。 */
  const handleFilesMoved = useCallback(
    ({ movedGroups, includeRaw, includeJpg, outcome }: MovedFilesInfo) => {
      const movedIds = new Set(movedGroups.map((g) => g.id));
      const movedPaths =
        outcome.movedPaths !== undefined ? new Set(outcome.movedPaths) : null;
      const failedPaths = new Set(outcome.failed.map((f) => f.path));
      const canFallbackWithoutMovedPaths =
        movedPaths === null && outcome.skipped === 0;

      const isRemovedPath = (filePath: string) =>
        movedPaths !== null
          ? movedPaths.has(filePath)
          : canFallbackWithoutMovedPaths && !failedPaths.has(filePath);

      // 在 `setGroups` updater 外部同步计算被完全移走的组 ID，避免 React 19 自动批处理延迟 updater 导致判断落空。
      const removedIds = new Set<string>();
      for (const g of movedGroups) {
        const rawRemoved = includeRaw && !!g.raw && isRemovedPath(g.raw.path);
        const jpgRemoved = includeJpg && !!g.jpg && isRemovedPath(g.jpg.path);
        const nextRaw = rawRemoved ? undefined : g.raw;
        const nextJpg = jpgRemoved ? undefined : g.jpg;
        if (!nextRaw && !nextJpg) {
          removedIds.add(g.id);
        }
      }

      setGroups((prev) => {
        const next: PhotoGroupInfo[] = [];
        for (const g of prev) {
          if (!movedIds.has(g.id)) {
            next.push(g);
            continue;
          }
          const rawRemoved = includeRaw && !!g.raw && isRemovedPath(g.raw.path);
          const jpgRemoved = includeJpg && !!g.jpg && isRemovedPath(g.jpg.path);
          const nextRaw = rawRemoved ? undefined : g.raw;
          const nextJpg = jpgRemoved ? undefined : g.jpg;
          if (!nextRaw && !nextJpg) {
            continue;
          }
          next.push({
            ...g,
            raw: nextRaw,
            jpg: nextJpg,
            status: nextRaw && nextJpg ? 'COMPLETE' : nextRaw ? 'RAW_ONLY' : 'JPG_ONLY',
            hasXmp: nextRaw ? g.hasXmp : false,
            hasAcr: nextJpg ? g.hasAcr : false,
          });
        }
        return next;
      });

      if (removedIds.size > 0) {
        setSelectedIds((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const id of prev) {
            if (removedIds.has(id)) {
              changed = true;
            } else {
              next.add(id);
            }
          }
          return changed ? next : prev;
        });
        setPinnedId((prev) => (prev && removedIds.has(prev) ? null : prev));
      }

      clearCullUndo();
    },
    [setGroups, setSelectedIds, clearCullUndo],
  );

  /**
   * FR-08：切回窗口时从 XMP 增量读取外部改动。
   *
   * 放在 `rating` 之后：采用外部值要把「未同步」角标一起撤掉（`markSynced`），
   * 否则磁盘已是真值、格子还挂着红角标。
   */
  const xmpRefresh = useXmpRefresh({
    groups,
    onGroupPatched: patchGroup,
    onSynced: markSynced,
  });
  const handleRefreshXmp = useCallback(() => {
    void xmpRefresh.refreshNow();
  }, [xmpRefresh.refreshNow]);

  const batch = useBatchOps({
    filteredGroups: visibleGroups,
    selectedIds: visibleSelectedIds,
    onGroupPatched: patchGroup,
    markSynced,
    markUnsynced,
    pushCommand,
    pendingBatch,
  });
  const {
    batchProgress,
    batchCancelling,
    pendingBatchSummary,
    runBatch,
    skipRemaining,
  } = batch;

  /**
   * 扫描成功后的会话恢复/钳制策略（issue #112 抽出 `useScanSessionPolicy`）。
   *
   * `toneSeed` / `setPinnedId` 声明在回调之后（useFolderScan 依赖本回调
   * 的稳定 identity），经 ref 前转（与 `albumClearRef` 同一模式）。
   */
  const toneSeedRef = useRef<(tones: Record<string, ToneAdjustments>) => void>(() => {});
  const setPinnedIdRef = useRef<(id: string | null) => void>(() => {});
  const lrcatDismissRef = useRef<() => void>(() => {});
  const callToneSeed = useCallback(
    (tones: Record<string, ToneAdjustments>) => toneSeedRef.current(tones),
    [],
  );
  const callSetPinnedId = useCallback(
    (id: string | null) => setPinnedIdRef.current(id),
    [],
  );
  const handleBeforeScan = useCallback(() => {
    clearCullUndo();
    lrcatDismissRef.current();
  }, [clearCullUndo]);
  const handleScanned = useScanSessionPolicy({
    setGroups,
    setScannedFolder,
    toneSeed: callToneSeed,
    setSelectedIndex,
    setCompareIndex,
    setPinnedId: callSetPinnedId,
    albumClearRef,
    selectedIndexRef,
    startupHistoryRef,
  });

  const scan = useFolderScan({
    onScanned: handleScanned,
    // 重新扫描后旧命令指向的照片可能已不在列表里，撤销会写到一个不该碰的文件上；同时清理旧 LR 导入计划。
    beforeScan: handleBeforeScan,
    persistFolders,
    persistIncludeSubfolders,
    getSelectedIndex,
  });
  const {
    jpgFolder,
    rawFolder,
    sortOrder,
    includeSubfolders,
    sortDirection,
    isLoading,
    scanError,
    scanTask,
    handleScan,
    handleCancelScan,
    handleBrowseJpg,
    handleBrowseRaw,
    handleBrowseAuto,
    openFolderPath,
    openRecentFolder,
    handleJpgFolderChange,
    handleRawFolderChange,
    handleToggleIncludeSubfolders,
    folderDetection,
    setJpgFolder,
    setRawFolder,
    setIncludeSubfolders,
    setSortOrder,
    setSortDirection,
    dismissScanError,
  } = scan;
  const [isHoldOriginal, setIsHoldOriginal] = useState(false);
  const [pairSourceMode, setPairSourceMode] = useState<PairSourceMode>('jpg');
  const [previewActiveSource, setPreviewActiveSource] = useState<PairSourceMode | null>(null);
  const [previewImageEl, setPreviewImageEl] = useState<HTMLImageElement | null>(null);
  const [previewLoadToken, setPreviewLoadToken] = useState(0);
  const [compareHistogramSource, setCompareHistogramSource] =
    useState<ActiveHistogramSource | null>(null);
  const [showHighlightClipping, setShowHighlightClipping] = useState(false);
  const [showShadowClipping, setShowShadowClipping] = useState(false);
  const [focusPeakingEnabled, setFocusPeakingEnabled] = useState(false);
  const [focusPeakingSensitivity, setFocusPeakingSensitivity] =
    useState<FocusPeakingSensitivity>('medium');
  const [focusPeakingColor, setFocusPeakingColor] = useState<FocusPeakingColor>('emerald');
  const [surveyFocusedId, setSurveyFocusedId] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [missingRecentEntry, setMissingRecentEntry] = useState<RecentFolderEntry | null>(null);

  const scanBusyReason = useCallback((): string | null => {
    if (isLoading || scanTask.isRunning) {
      return '正在扫描照片，请等待完成或取消后再打开其他文件夹。';
    }
    return mutex.blockReason('scan');
  }, [isLoading, scanTask.isRunning, mutex]);

  // Tauri 窗口拖放监听：拖入悬停显示全视口遮罩，放下后经 guardToneLeave 识别并扫描首个目录。
  const dropActionRef = useRef<(paths: string[]) => void>(() => {});

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    try {
      const win = getCurrentWebviewWindow();
      void win
        .onDragDropEvent((event) => {
          if (disposed) return;
          const { payload } = event;
          if (payload.type === 'enter' || payload.type === 'over') {
            setIsDragOver(true);
          } else if (payload.type === 'leave') {
            setIsDragOver(false);
          } else if (payload.type === 'drop') {
            setIsDragOver(false);
            if (payload.paths.length > 0) {
              dropActionRef.current(payload.paths);
            }
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // 非 Tauri 浏览器预览环境（如无头截图）下静默降级。
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // LUMEN RAW engine handshake (P0). Zero requests while disabled — the hook
  // itself owns the 1.5s delay and the silent degradation.
  // N-12：主动重探令牌。`useLumenStatus` 依赖 `enabled`/`cliPath`，但用户可能在
  // 弹窗里改了路径又撤销，或引擎在运行中才装好——保存设置或后台下载/重试进入
  // `ready` 时自增令牌，让引擎状态**当场刷新**，而不是停留在启动时的陈旧快照。
  const [engineReadyRefreshToken, setEngineReadyRefreshToken] = useState(0);
  const prevEnginePhaseRef = useRef<LumenEngineStatus['phase'] | null>(null);
  useEffect(() => {
    const phase = lumenEngine.status?.phase ?? null;
    const prevPhase = prevEnginePhaseRef.current;
    prevEnginePhaseRef.current = phase;
    // 仅在从非 ready 阶段（如 downloading / verifying / failed / missing）过渡到 ready 时重探，
    // 避免应用启动直接落入 ready 时触发重复探测。
    if (phase === 'ready' && prevPhase !== null && prevPhase !== 'ready') {
      setEngineReadyRefreshToken((t) => t + 1);
    }
  }, [lumenEngine.status?.phase]);

  const lumenStatus = useLumenStatus(
    settings?.lumenEnabled ?? false,
    settings?.lumenCliPath ?? '',
    lumenRefreshToken + engineReadyRefreshToken,
  );
  // 只有握手成功（版本 1.6.0 匹配）才出现 LUMEN RAW 专属入口
  const lumenAvailable = lumenStatus.available;
  // LUMEN 前端编排（FE-06）：能力探测、AI 蒙版、宫格开关、评级同步。
  const lumen = useLumenOrchestration({
    available: lumenAvailable,
    defaultRawFolder: settings?.defaultRawFolder,
    currentGroup,
    onRescan: handleScan,
    jpgFolder,
  });
  const configuredExternalEditors = useMemo(
    () => normalizeExternalEditors(settings?.externalEditors, settings?.photoshopPath),
    [settings?.externalEditors, settings?.photoshopPath],
  );

  // 外部应用交互与视图模式（FE-06）：Luminar 往返的终点就是切视图，同单元。
  const external = useExternalApps({
    currentGroup,
    selectedIds: visibleSelectedIds,
    visibleGroups,
    allGroups: groups,
    currentFolder: scannedFolder || jpgFolder,
    externalEditors: configuredExternalEditors,
    photoshopPath: settings?.photoshopPath,
    onGroupPatched: patchGroup,
  });

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    primaryGroup: PhotoGroupInfo;
    targetGroups: PhotoGroupInfo[];
    pane?: 'left' | 'right';
  } | null>(null);

  const handleCloseContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleGridPhotoContextMenu = useCallback(
    (point: ContextMenuPoint, group: PhotoGroupInfo, targetGroups: PhotoGroupInfo[]) => {
      setContextMenu({
        x: point.x,
        y: point.y,
        primaryGroup: group,
        targetGroups,
      });
    },
    [],
  );

  const handleViewportPhotoContextMenu = useCallback(
    (point: ContextMenuPoint, group: PhotoGroupInfo) => {
      setContextMenu({
        x: point.x,
        y: point.y,
        primaryGroup: group,
        targetGroups: [group],
      });
    },
    [],
  );

  const handleSplitPhotoContextMenu = useCallback(
    (point: ContextMenuPoint, group: PhotoGroupInfo, pane: 'left' | 'right') => {
      setContextMenu({
        x: point.x,
        y: point.y,
        primaryGroup: group,
        targetGroups: [group],
        pane,
      });
    },
    [],
  );

  const tone = useToneEditing({
    currentGroup,
    viewMode: external.viewMode,
    lumenAvailable,
    lumenCapsAiMasks: lumen.caps?.aiMasks,
    // issue #67：缺键 = 用户没设置过 → 默认开启；显式 false 才关闭。
    autoSaveEnabled: isToneAutoSaveEnabled(settings),
    onGroupsPatched: patchGroup,
    onMasksLoaded: lumen.onMasksLoaded,
  });
  const {
    toneMap,
    tonalPanelVisible,
    toneDivergent,
    isSavingTone,
    isAutoToning,
    autoSaveStatus,
    autoSaveError,
    pendingLeaveTone,
    currentTone,
    setPreviewImage,
    handleToggleTonalPanel,
    handleUserToneChange,
    handleResetTone,
    guardToneLeave,
    closeTonePanel,
    handleAutoTone,
    handleSaveTone,
    handleApplyLumenPreset,
    handleApplyLumenMask,
    setPendingLeaveTone,
    setShowTonalPanel,
    seedToneMap: toneSeed,
    toneDirty,
    discardToneEditsFor,
  } = tone;
  toneSeedRef.current = toneSeed;

  // 切目录与拖放都必须经过 guardToneLeave：手动调色未保存时弹确认，自动保存开启时先刷盘。
  const handleSelectRecentFolder = useCallback(
    (entry: RecentFolderEntry) => {
      const blocked = scanBusyReason();
      if (blocked) {
        toast.info(blocked);
        return;
      }
      guardToneLeave(() => {
        void openRecentFolder(entry).then((result) => {
          if (result.status === 'missing') setMissingRecentEntry(entry);
        });
      });
    },
    [scanBusyReason, guardToneLeave, openRecentFolder, toast],
  );

  dropActionRef.current = (paths: string[]) => {
    const firstPath = paths[0];
    if (!firstPath) return;
    const blocked = scanBusyReason();
    if (blocked) {
      toast.info(blocked);
      return;
    }
    guardToneLeave(() => {
      if (paths.length > 1) {
        toast.info(`一次仅支持打开一个文件夹，已忽略其余 ${paths.length - 1} 项。`);
      }
      void openFolderPath(firstPath);
    });
  };

  const exifPanelVisible = showExifInspector && !!currentGroup;

  const handleCycleLoupeOverlay = useCallback(() => {
    setLoupeOverlayMode((prev) =>
      prev === 'compact' ? 'detailed' : prev === 'detailed' ? 'off' : 'compact',
    );
  }, []);

  const handleToggleTonalPanelExclusive = useCallback(() => {
    if (!tonalPanelVisible) {
      setShowExifInspector(false);
    }
    handleToggleTonalPanel();
  }, [tonalPanelVisible, handleToggleTonalPanel]);

  const handleToggleExifInspector = useCallback(() => {
    if (exifPanelVisible) {
      setShowExifInspector(false);
      return;
    }
    if (!currentGroup) return;
    guardToneLeave(() => {
      setShowTonalPanel(false);
      setShowExifInspector(true);
    });
  }, [exifPanelVisible, currentGroup, guardToneLeave, setShowTonalPanel]);

  // Esc 关闭右侧 EXIF 检查面板并退回缩略图宫格（有模态框打开时不拦截）。
  useEffect(() => {
    if (!exifPanelVisible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      setShowExifInspector(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exifPanelVisible]);

  /**
   * PB-13：右侧栏交叉淡入（grid / tonal / exif 三态共享 EXIT_MS = 200ms 过渡）。
   * 切换时退场面板在 EXIT_MS 内仍挂载、标 `data-exiting`，进场面板同位叠放，
   * 由 CSS opacity 过渡完成交叉淡入，不做位移。
   */
  const sidebarActive: SidebarPanel = tonalPanelVisible
    ? 'tonal'
    : exifPanelVisible
      ? 'exif'
      : 'grid';
  const sidebarFade = useSidebarCrossFade(sidebarActive);

  /**
   * FR-07：把当前面板的 6 个调色参数套用到其余可见选中照片。
   * 目标 = 可见选中 ∩ 当前可见列表 − 源本身；进度与取消都在这里。
   */
  const toneBatch = useToneBatch({
    filteredGroups: visibleGroups,
    selectedIds: visibleSelectedIds,
    sourceGroup: currentGroup,
    tone: currentTone,
    onGroupPatched: patchGroup,
    onToneDiscarded: discardToneEditsFor,
  });

  // FR-09：把三个「App 层可见」的长任务接进互斥表。
  // 导出/渲染在弹窗内部自己注册（它们的状态不在 App 层）；AI 蒙版同理。
  useActivity('scan', scanTask.isRunning);
  useActivity('batch-write', batchProgress !== null);
  useActivity('apply-tone', toneBatch.toneBatchProgress !== null);

  const swapIndices = useCallback(() => {
    const temp = selectedIndex;
    setSelectedIndex(compareIndex);
    setCompareIndex(temp);
  }, [selectedIndex, compareIndex]);

  const pin = useComparePin({
    filteredGroups,
    selectedIndex,
    compareIndex,
    currentGroup,
    onSwapIndices: swapIndices,
  });
  const {
    pinnedId,
    isPinnedOnLeft,
    isLeftPinned,
    isRightPinned,
    leftCompareGroup,
    rightCompareGroup,
    togglePinLeft: handleTogglePinLeft,
    togglePinRight: handleTogglePinRight,
    togglePinCurrent: handleTogglePinCurrent,
    togglePinBenchmark: handleTogglePinBenchmark,
    swap: handleSwapCompare,
    setPinnedId,
  } = pin;
  setPinnedIdRef.current = setPinnedId;

  /**
   * FR-10：选片集。
   *
   * `onLoaded` 替宿主做四件收尾 —— 换集合、灌调色基线、重置选中、清撤销栈。
   * 尤其是撤销栈：里面存的是**上一个集合**的照片，留着会让 Ctrl+Z 把标记写到
   * 不在视图里的文件上（与重扫同一个理由）。
   */
  const album = useAlbum({
    inlineErrors: true,
    onLoaded: (load) => {
      const sortedGroups = sortAlbumGroups(load.groups, sortOrder, sortDirection);
      setGroups(sortedGroups);
      // 调色基线必须一起灌：少了它面板显示全 0，一点保存就把真实调色覆盖成 0。
      toneSeed(load.tones);
      setFilterMode('all');
      setLibraryFilter(EMPTY_LIBRARY_FILTER);
      setGridSearch('');
      setGridSearchOpen(false);
      setSelectedIndex(0);
      setCompareIndex(sortedGroups.length > 1 ? 1 : 0);
      setSelectedIds(new Set());
      setPinnedId(null);
      clearCullUndo();
      lrcatDismissRef.current();
    },
  });
  albumClearRef.current = album.clear;

  const [isAlbumOpen, setIsAlbumOpen] = useState(false);

  const handleExitAlbum = useCallback(() => {
    guardToneLeave(() => {
      if (jpgFolder.trim()) {
        const blocked = scanBusyReason();
        if (blocked) {
          toast.info(blocked);
          return;
        }
        album.clear();
        void handleScan();
        return;
      }
      album.clear();
      setGroups([]);
      setScannedFolder('');
      toneSeed({});
      setFilterMode('all');
      setLibraryFilter(EMPTY_LIBRARY_FILTER);
      setGridSearch('');
      setGridSearchOpen(false);
      setSelectedIndex(0);
      setCompareIndex(0);
      setSelectedIds(new Set());
      setPinnedId(null);
      clearCullUndo();
      lrcatDismissRef.current();
    });
  }, [
    guardToneLeave,
    jpgFolder,
    scanBusyReason,
    toast,
    album.clear,
    handleScan,
    setGroups,
    toneSeed,
    setFilterMode,
    setLibraryFilter,
    setGridSearch,
    setGridSearchOpen,
    setSelectedIndex,
    setCompareIndex,
    setSelectedIds,
    setPinnedId,
    clearCullUndo,
  ]);

  /**
   * FR-11：Lightroom 目录导入。
   *
   * 写盘走 `patchGroup`（与手动评级同一条乐观更新路径），逐张 `coalesce=false`
   * —— 每张只改一次，没必要等合并窗口。互斥用 `batch-write`：导入写的就是
   * 批量评级，不该另开一个活动。
   */
  const lrcat = useLrcatImport({
    groups,
    onGroupPatched: patchGroup,
    pushCommand,
    markSynced,
    markUnsynced,
    inlineErrors: true,
  });
  lrcatDismissRef.current = lrcat.dismiss;
  const [isLrcatOpen, setIsLrcatOpen] = useState(false);

  /**
   * 保存范围：有可见多选就存可见选中，否则存当前筛选 —— 范围写在按钮上，不让用户猜。
   * 仅在选片集弹窗打开时才计算目标集合，关闭态返回空数组避免每次渲染 O(N) 扫描。
   */
  const albumSaveScope: AlbumSaveScope = visibleSelectedIds.size > 0 ? 'selected' : 'filtered';
  const albumSaveGroups = useMemo(() => {
    if (!isAlbumOpen) return [];
    return albumSaveScope === 'selected'
      ? visibleGroups.filter((g) => visibleSelectedIds.has(g.id))
      : visibleGroups;
  }, [isAlbumOpen, albumSaveScope, visibleGroups, visibleSelectedIds]);
  /** 优先回填当前打开的选片集路径，否则存到「当前目录旁边」使相对路径生效。 */
  const albumDefaultPath = album.path
    ? album.path
    : jpgFolder.trim()
      ? `${jpgFolder.trim().replace(/[\\/]+$/, '')}.galleryalbum`
      : undefined;

  /**
   * 改排序（文件夹视图与选片集视图共用内存排序）：
   * 不触发磁盘重扫、不清空撤销栈，并按当前照片 id 保持选中不跳走。
   * 切换到新排序键时自动落到该键的自然方向（星级降序、其余升序）。
   */
  const handleSortChange = useCallback(
    (order: SortOrder) => {
      const nextDirection = defaultSortDirection(order);
      setSortOrder(order);
      setSortDirection(nextDirection);
      reorderGroups((prev) => sortPhotoGroups(prev, order, nextDirection));
      persistSortPreference(order, nextDirection);
    },
    [reorderGroups, setSortOrder, setSortDirection, persistSortPreference],
  );

  /** 切换当前排序键的升序 / 降序方向（内存重排，保持选中与撤销栈）。 */
  const handleSortDirectionToggle = useCallback(() => {
    const nextDirection: SortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
    setSortDirection(nextDirection);
    reorderGroups((prev) => sortPhotoGroups(prev, sortOrder, nextDirection));
    persistSortPreference(sortOrder, nextDirection);
  }, [reorderGroups, sortDirection, sortOrder, setSortDirection, persistSortPreference]);

  // 「有基准且基准在左」的对比模式下，± 与宫格点击作用在**对比候选**而非当前
  // 照片 —— 用户此时盯着右窗格。判定留在 AppShell（它是唯一同时持有
  // viewMode / pinnedId / isPinnedOnLeft 的地方），useCollection 只管改索引。
  const isCompareNav = external.viewMode === 'split' && !!pinnedId && isPinnedOnLeft;
  const handlePrev = useCallback(
    () => selectPrev(isCompareNav),
    [selectPrev, isCompareNav],
  );
  const handleNext = useCallback(
    () => selectNext(isCompareNav, filteredGroups.length),
    [selectNext, isCompareNav, filteredGroups.length],
  );
  const handleSelectPhoto = useCallback(
    (visibleIndex: number) =>
      selectPhoto(visibleIndex, {
        isCompareNav,
        hasPinned: !!pinnedId,
        total: filteredGroups.length,
      }),
    [selectPhoto, isCompareNav, pinnedId, filteredGroups.length],
  );

  const handleHoldOriginalStart = useCallback(() => {
    setIsHoldOriginal(true);
  }, []);

  const handleHoldOriginalEnd = useCallback(() => {
    setIsHoldOriginal(false);
  }, []);

  const handlePreviewImageElement = useCallback(
    (el: HTMLImageElement | null) => {
      setPreviewImage(el);
      setPreviewImageEl(el);
    },
    [setPreviewImage],
  );

  const handlePreviewImageLoaded = useCallback(() => {
    setPreviewLoadToken((t) => t + 1);
  }, []);

  const handleToggleClipping = useCallback(() => {
    const next = !(showHighlightClipping || showShadowClipping);
    setShowHighlightClipping(next);
    setShowShadowClipping(next);
  }, [showHighlightClipping, showShadowClipping]);

  const handleToggleHighlightClipping = useCallback(() => {
    setShowHighlightClipping((prev) => !prev);
  }, []);

  const handleToggleShadowClipping = useCallback(() => {
    setShowShadowClipping((prev) => !prev);
  }, []);

  const handleToggleFocusPeaking = useCallback(() => {
    setFocusPeakingEnabled((prev) => !prev);
  }, []);

  // Multi-Photo Survey View (N) state & orchestration
  const surveyGroups = useMemo(
    () => visibleGroups.filter((g) => visibleSelectedIds.has(g.id)),
    [visibleGroups, visibleSelectedIds],
  );
  const displayedSurveyGroups = useMemo(
    () => surveyGroups.slice(0, SURVEY_MAX_TILES),
    [surveyGroups],
  );
  const focusedSurveyGroup = useMemo(() => {
    if (displayedSurveyGroups.length === 0) return undefined;
    if (surveyFocusedId) {
      const found = displayedSurveyGroups.find((g) => g.id === surveyFocusedId);
      if (found) return found;
    }
    return displayedSurveyGroups[0];
  }, [displayedSurveyGroups, surveyFocusedId]);

  const enterSurveyMode = useCallback(() => {
    // Keep right sidebar ThumbnailGrid visible so users can Ctrl/Cmd+Click or Shift+Click live
    setShowTonalPanel(false);
    if (visibleSelectedIds.size < 2 && visibleGroups.length >= 2) {
      const start = selectedVisibleIndex >= 0 ? selectedVisibleIndex : 0;
      let autoSlice = visibleGroups.slice(start, start + 4);
      if (autoSlice.length < 2) {
        autoSlice = visibleGroups.slice(Math.max(0, visibleGroups.length - 4));
      }
      setSelectedIds(new Set(autoSlice.map((g) => g.id)));
      setSurveyFocusedId(currentGroup?.id ?? autoSlice[0]?.id ?? null);
    } else if (visibleSelectedIds.size > 0) {
      const initialFocus =
        currentGroup && visibleSelectedIds.has(currentGroup.id)
          ? currentGroup.id
          : visibleGroups.find((g) => visibleSelectedIds.has(g.id))?.id ?? null;
      setSurveyFocusedId(initialFocus);
    }
    external.setViewMode('survey');
  }, [
    setShowTonalPanel,
    visibleSelectedIds,
    visibleGroups,
    selectedVisibleIndex,
    setSelectedIds,
    currentGroup,
    external,
  ]);

  const handleViewModeChange = useCallback(
    (nextMode: ViewMode) => {
      if (nextMode === 'survey' && external.viewMode !== 'survey') {
        enterSurveyMode();
      } else {
        external.setViewMode(nextMode);
      }
    },
    [external, enterSurveyMode],
  );

  const handleToggleSurvey = useCallback(() => {
    if (external.viewMode === 'survey') {
      if (focusedSurveyGroup) {
        const idx = filteredGroups.findIndex((g) => g.id === focusedSurveyGroup.id);
        if (idx >= 0) setSelectedIndex(idx);
      }
      external.setViewMode('single');
    } else {
      enterSurveyMode();
    }
  }, [external, focusedSurveyGroup, filteredGroups, setSelectedIndex, enterSurveyMode]);

  const handleDismissSurveyTile = useCallback(
    (id: string) => {
      const currentIdx = displayedSurveyGroups.findIndex((g) => g.id === id);
      if (id === focusedSurveyGroup?.id && displayedSurveyGroups.length > 1) {
        const nextTile =
          displayedSurveyGroups[currentIdx + 1] ?? displayedSurveyGroups[currentIdx - 1];
        setSurveyFocusedId(nextTile?.id ?? null);
      }
      setSelectedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
    [displayedSurveyGroups, focusedSurveyGroup?.id, setSelectedIds],
  );

  const handleOpenSurveyTileInSingle = useCallback(
    (id: string) => {
      const idx = filteredGroups.findIndex((g) => g.id === id);
      if (idx >= 0) setSelectedIndex(idx);
      external.setViewMode('single');
    },
    [filteredGroups, setSelectedIndex, external],
  );

  const handleExitSurvey = useCallback(() => {
    if (focusedSurveyGroup) {
      const idx = filteredGroups.findIndex((g) => g.id === focusedSurveyGroup.id);
      if (idx >= 0) setSelectedIndex(idx);
    }
    external.setViewMode('single');
  }, [focusedSurveyGroup, filteredGroups, setSelectedIndex, external]);

  const handleSurveyStepFocus = useCallback(
    (delta: number) => {
      if (displayedSurveyGroups.length === 0) return;
      const curIdx = focusedSurveyGroup
        ? displayedSurveyGroups.findIndex((g) => g.id === focusedSurveyGroup.id)
        : 0;
      const nextIdx = Math.max(
        0,
        Math.min(displayedSurveyGroups.length - 1, (curIdx >= 0 ? curIdx : 0) + delta),
      );
      setSurveyFocusedId(displayedSurveyGroups[nextIdx].id);
    },
    [displayedSurveyGroups, focusedSurveyGroup],
  );

  const activeHistogramSource: ActiveHistogramSource =
    external.viewMode === 'single'
      ? {
          imgElement: previewImageEl,
          photoId: currentGroup?.id,
          imageLoadToken: previewLoadToken,
          tone: currentTone,
          paneLabel: undefined,
          sourceBadge: previewActiveSource,
          lumenActive: previewActiveSource === 'raw',
        }
      : (compareHistogramSource ?? {
          imgElement: null,
          photoId: currentGroup?.id,
          imageLoadToken: 0,
          tone: currentTone,
          paneLabel: undefined,
          sourceBadge: null,
          lumenActive: false,
        });

  const { histogram, status: histogramStatus } = useHistogramAnalysis({
    imgElement: activeHistogramSource.imgElement,
    photoId: activeHistogramSource.photoId,
    imageLoadToken: activeHistogramSource.imageLoadToken,
    tone: activeHistogramSource.tone,
    isHoldOriginal: external.viewMode === 'split' ? false : isHoldOriginal,
    lumenActive: activeHistogramSource.lumenActive,
    enabled: tonalPanelVisible,
  });

  // Save session when index changes — debounced (M-17).
  //
  // 原先 `selectedIndex` 每变一次就一次 IPC + 一次 SQLite 写：连按方向键约
  // 10 张/秒 = 每秒 10 次磁盘写，而只有最后一次索引有价值。防抖窗口与四个
  // flush 点（目录切换 / 卸载 / 页面隐藏 / Tauri 关闭请求）都在 hook 内部。
  useSessionDebounce({
    // 选片集视图没有单一目录，也就没有「上次看到哪」可记：写进去的索引会在
    // 下次扫描那个目录时被当成用户的位置恢复，而它其实来自另一批照片。
    jpgFolder: album.path ? '' : jpgFolder,
    rawFolder,
    lastIndex: selectedIndex,
    sortOrder,
    // issue #108 PA：当前目录未完成扫描前不写盘（防启动初值 0 覆盖断点）。
    // 同目录判断走 isSameDir（写法分叉不误关门，与 PK 同口径）。
    hasScanned: !album.path && jpgFolder !== '' && isSameDir(scannedFolder, jpgFolder),
  });

  // Metadata batch updated handler (EXIF lens and/or IPTC metadata)
  const handleMetadataUpdated = useCallback(
    (
      targetIds: string[],
      lensModel: string,
      focalLength: string,
      aperture: string,
      iptc?: IptcPatch,
    ) => {
      setGroups((prev) =>
        applyBatchMetadataUpdate(prev, targetIds, lensModel, focalLength, aperture, iptc),
      );
    },
    [],
  );

  // Batch rename in-place state update (no rescan needed)
  const handleBatchRenamed = useCallback(
    (result: BatchRenameResult) => {
      if (result.mappings.length === 0) return;
      setGroups((prev) => applyBatchRenameGroups(prev, result));
      setSelectedIds((prev) => remapSelectedIds(prev, result));
      setPinnedId((prev) => remapGroupId(prev, result));
      clearCullUndo();
    },
    [clearCullUndo, setPinnedId],
  );

  const batchRenameSelectedGroups = useMemo(() => {
    if (visibleSelectedIds.size > 0) {
      return visibleGroups.filter((g) => visibleSelectedIds.has(g.id));
    }
    return currentGroup ? [currentGroup] : [];
  }, [visibleSelectedIds, visibleGroups, currentGroup]);

  // C3：切图/选片也走保护 —— 调色有未保存改动时先确认，避免切走即丢失。
  const guardedPrev = useCallback(
    () => guardToneLeave(handlePrev),
    [guardToneLeave, handlePrev],
  );
  const guardedNext = useCallback(
    () => guardToneLeave(handleNext),
    [guardToneLeave, handleNext],
  );
  const guardedSelect = useCallback(
    (i: number) => guardToneLeave(() => handleSelectPhoto(i)),
    [guardToneLeave, handleSelectPhoto],
  );

  const handleFocusSearch = useCallback(() => {
    guardToneLeave(() => {
      // The grid has to be mounted for the field to exist.
      setShowTonalPanel(false);
      setShowExifInspector(false);
      setGridSearchOpen(true);
      setGridSearchFocusToken((t) => t + 1);
    });
  }, [guardToneLeave, setShowTonalPanel, setGridSearchOpen, setGridSearchFocusToken]);

  const handleLibraryFilterChange = useCallback(
    (next: LibraryFilterState) => {
      guardToneLeave(() => applyLibraryFilterChange(next));
    },
    [guardToneLeave, applyLibraryFilterChange],
  );

  const handleToggleFilterBar = useCallback(() => {
    setFilterBarOpen((prev) => !prev);
  }, [setFilterBarOpen]);

  // FR-05：`Z` = 1:1 细节。缩放状态属于视口，App 只做键位 → 视口的转发，
  // 因此用 ref 通道（而不是把 zoom 提到 App：双栏/前后对照各有一份，提上来
  // 就说不清 `Z` 该切哪个）。
  const oneToOneRef = useRef<() => void>(() => {});
  const handleToggleOneToOne = useCallback(() => oneToOneRef.current(), []);
  const zoomLockRef = useRef<() => void>(() => {});
  const handleToggleZoomLock = useCallback(() => zoomLockRef.current(), []);

  /**
   * 状态栏缩放组（issue #62）：单图视口把缩放面交给外部订阅 store，
   * 仅由 BottomBarZoomControls 叶子订阅，避免每次滚轮缩放触发 AppShell 整树重渲染。
   */
  const previewZoomStoreRef = useRef<PreviewZoomStore | null>(null);
  if (!previewZoomStoreRef.current) {
    previewZoomStoreRef.current = createPreviewZoomStore();
  }
  const previewZoomStore = previewZoomStoreRef.current;

  const handleFilterReset = useCallback(() => {
    guardToneLeave(() => applyResetAllFilters());
  }, [guardToneLeave, applyResetAllFilters]);

  const handleClearSearch = useCallback(() => {
    setGridSearch('');
    setGridSearchOpen(false);
  }, [setGridSearch, setGridSearchOpen]);

  const handleSearchOpenChange = useCallback(
    (open: boolean) => {
      setGridSearchOpen(open);
      if (!open) setGridSearch('');
      else setGridSearchFocusToken((t) => t + 1);
    },
    [setGridSearchOpen, setGridSearch, setGridSearchFocusToken],
  );

  /**
   * 状态栏窗格（issue #62）：三视口共用同一个底栏；双图按 `L` / `R` 分两组，
   * 每组的动作回调都绑定本窗格自己的 group —— 给左图点红标不能落到右图。
   */
  const statusPanes = useMemo(
    () =>
      selectStatusPanes({
        viewMode: external.viewMode,
        leftCompareGroup,
        rightCompareGroup,
        toneMap,
        currentGroup,
        currentTone,
        surveyFocusedGroup: focusedSurveyGroup,
        applyRating,
        applyFlag,
        applyLabel,
        handleRate,
        handleFlag,
        setLabel,
      }),
    [
    external.viewMode,
    leftCompareGroup,
    rightCompareGroup,
    toneMap,
    currentGroup,
    currentTone,
    focusedSurveyGroup,
    handleRate,
    handleFlag,
    setLabel,
    applyRating,
    applyFlag,
    applyLabel,
  ]);

  const shortcutPreset = resolveShortcutPreset(settings);

  // 配对照片（RAW+JPG）图像源切换开关：仅在 LUMEN 可用且当前视图含配对照片时启用。
  const isPairedGroup = (g?: PhotoGroupInfo) => Boolean(g?.jpg?.path && g?.raw?.path);
  const hasPairedInActiveView =
    external.viewMode === 'split'
      ? isPairedGroup(leftCompareGroup) || isPairedGroup(rightCompareGroup)
      : isPairedGroup(currentGroup);
  const pairSourceDisabled = !lumenAvailable || !hasPairedInActiveView;
  const pairSourceDisabledReason = !lumenAvailable
    ? 'LUMEN RAW 引擎未启用或不可用，无法切换到 RAW 预览'
    : !currentGroup && external.viewMode !== 'split'
      ? '当前没有可切换的配对照片'
      : '仅 RAW+JPG 配对照片支持切换图像源（当前为单 JPG 或单 RAW）';

  const handleTogglePairSource = useCallback(() => {
    if (pairSourceDisabled) return;
    setPairSourceMode((prev) => (prev === 'jpg' ? 'raw' : 'jpg'));
  }, [pairSourceDisabled]);

  // Register keyboard shortcuts (left-hand default or Lightroom Classic preset)
  const isSurveyMode = external.viewMode === 'survey';
  useKeyboardShortcuts({
    onPrev: isSurveyMode ? () => handleSurveyStepFocus(-1) : guardedPrev,
    onNext: isSurveyMode ? () => handleSurveyStepFocus(1) : guardedNext,
    // Survey 模式下单键评级/旗标/色标仅作用于当前聚焦卡片，绝不触发全选批量写盘；
    // 其它模式保持原有 B1 分流（多选 >=2 弹批量确认）。
    onRate: isSurveyMode
      ? (r) => {
          if (focusedSurveyGroup) void handleRate(r, focusedSurveyGroup);
        }
      : applyRating,
    onFlag: isSurveyMode
      ? (f) => {
          if (focusedSurveyGroup) void handleFlag(f, focusedSurveyGroup);
        }
      : applyFlag,
    onLabel: isSurveyMode
      ? (l) => {
          if (focusedSurveyGroup) void setLabel(l, focusedSurveyGroup);
        }
      : applyLabel,
    onClear: isSurveyMode
      ? () => {
          if (focusedSurveyGroup) void handleClearRatingFlag(focusedSurveyGroup);
        }
      : () => void handleClearRatingFlag(),
    onOpenExternal: () => void external.openExternal(),
    onRevealInFileManager: () => void external.revealInFileManager(),
    onToggleCompare: external.toggleCompare,
    onToggleSurvey: handleToggleSurvey,
    onSwapCompare: handleSwapCompare,
    onTogglePinReference: handleTogglePinBenchmark,
    onPinLeft: handleTogglePinLeft,
    onPinRight: handleTogglePinRight,
    onTogglePinCurrent: handleTogglePinCurrent,
    // SH-03：空格在按钮/链接/role=option 聚焦时不再静默，给一条可感知反馈。
    onNotify: (message) => toast.info(message),
    onOpenMetadataModal: () => setIsMetadataOpen(true),
    onOpenBatchRename: () => setIsBatchRenameOpen(true),
    onToggleBeforeAfter: external.toggleBeforeAfter,
    onToggleTonalPanel: handleToggleTonalPanelExclusive,
    onCycleLoupeOverlay: handleCycleLoupeOverlay,
    onToggleExifInspector: handleToggleExifInspector,
    onToggleFilterBar: handleToggleFilterBar,
    onToggleClipping: handleToggleClipping,
    onToggleFocusPeaking: handleToggleFocusPeaking,
    onTogglePairSource: handleTogglePairSource,
    onToggleOneToOne: handleToggleOneToOne,
    onToggleZoomLock: handleToggleZoomLock,
    onHoldOriginalStart: handleHoldOriginalStart,
    onHoldOriginalEnd: handleHoldOriginalEnd,
    onFocusSearch: handleFocusSearch,
    onOpenShortcutHelp: () => setIsShortcutHelpOpen((prev) => !prev),
    onOpenExport: () => setIsExportOpen(true),
    onUndo: () => void handleUndo(),
    onRedo: () => void handleRedo(),
    onRotateCcw: handleRotateCcw,
    onRotateCw: handleRotateCw,
    shortcutPreset,
  });

  // Empty-state copy. "No folder loaded" and "filter matched nothing" are
  // different problems and must not share a message.
  const viewportEmptyState = useMemo(
    () =>
      selectViewportEmptyState({
        totalCount: groups.length,
        filteredCount: filteredGroups.length,
        visibleCount: visibleGroups.length,
        filterMode,
        hasActiveFilter: hasVisualFilter || filterMode !== 'all',
        gridSearch,
        onBrowseAuto: handleBrowseAuto,
        onShowAll: handleFilterReset,
        onClearSearch: handleClearSearch,
        recentFolders,
        onSelectRecentFolder: handleSelectRecentFolder,
      }),
    [
      groups.length,
      filteredGroups.length,
      visibleGroups.length,
      filterMode,
      hasVisualFilter,
      gridSearch,
      handleBrowseAuto,
      handleFilterReset,
      handleClearSearch,
      recentFolders,
      handleSelectRecentFolder,
    ],
  );

  // 只在查询用到相机参数时才统计缺 EXIF 张数；按 groups / queryParse 记忆化，
  // 避免翻页/调色/多选等无关渲染重复扫描整个集合并分配临时数组。
  const queryExifMissing = useMemo(() => {
    if (!usesExifField(queryParse)) return 0;
    let missing = 0;
    for (let i = 0; i < groups.length; i++) {
      if (!groups[i].exif) missing++;
    }
    return missing;
  }, [groups, queryParse]);

  const exportMounted = useHasOpened(isExportOpen);
  const trashModalMounted = useHasOpened(isTrashModalOpen);
  const settingsMounted = useHasOpened(isSettingsOpen);
  const metadataMounted = useHasOpened(isMetadataOpen);
  const batchRenameMounted = useHasOpened(isBatchRenameOpen);
  const albumMounted = useHasOpened(isAlbumOpen);
  const lrcatMounted = useHasOpened(isLrcatOpen);
  const shortcutHelpMounted = useHasOpened(isShortcutHelpOpen);
  const pendingBatchMounted = useHasOpened(pendingBatch !== null);
  const pendingLeaveToneMounted = useHasOpened(pendingLeaveTone !== null);
  const pendingConflictMounted = useHasOpened(pendingConflict !== null);
  const xmpConflictMounted = useHasOpened(xmpRefresh.conflicts !== null);
  const missingRecentMounted = useHasOpened(missingRecentEntry !== null);

  return (
    <ShortcutPresetProvider preset={shortcutPreset}>
    <div className="relative flex flex-col h-screen w-screen bg-background-base text-white overflow-hidden antialiased">
      {/* Top Controls Bar */}
      <TopBar
        jpgFolder={jpgFolder}
        rawFolder={rawFolder}
        onJpgFolderChange={handleJpgFolderChange}
        onRawFolderChange={handleRawFolderChange}
        onBrowseJpg={handleBrowseJpg}
        onBrowseRaw={handleBrowseRaw}
        onBrowseAuto={handleBrowseAuto}
        recentFolders={recentFolders}
        onSelectRecentFolder={handleSelectRecentFolder}
        onRemoveRecentFolder={removeRecentFolder}
        onClearRecentFolders={clearRecentFolders}
        folderDetection={folderDetection}
        includeSubfolders={includeSubfolders}
        onToggleIncludeSubfolders={handleToggleIncludeSubfolders}
        onScan={handleScan}
        isLoading={isLoading || scanTask.isRunning}
        scanProgress={
          scanTask.progress
            ? { processed: scanTask.progress.processed, total: scanTask.progress.total }
            : undefined
        }
        scanError={scanError}
        onDismissScanError={dismissScanError}
        filterBarOpen={filterBarOpen}
        onToggleFilterBar={handleToggleFilterBar}
        activeFilterCount={activeFilterCount}
        onResetFilters={handleFilterReset}
        sortOrder={sortOrder}
        sortDirection={sortDirection}
        onSortChange={handleSortChange}
        onToggleSortDirection={handleSortDirectionToggle}
        viewMode={external.viewMode}
        onViewModeChange={handleViewModeChange}
        focusPeakingEnabled={focusPeakingEnabled}
        focusPeakingSensitivity={focusPeakingSensitivity}
        focusPeakingColor={focusPeakingColor}
        onToggleFocusPeaking={handleToggleFocusPeaking}
        onFocusPeakingSensitivityChange={setFocusPeakingSensitivity}
        onFocusPeakingColorChange={setFocusPeakingColor}
        pairSourceMode={pairSourceMode}
        onPairSourceModeChange={setPairSourceMode}
        pairSourceDisabled={pairSourceDisabled}
        pairSourceDisabledReason={pairSourceDisabledReason}
        onOpenExportModal={() => setIsExportOpen(true)}
        onOpenSettingsModal={() => setIsSettingsOpen(true)}
        onToggleTonalAdjuster={handleToggleTonalPanelExclusive}
        tonalPanelVisible={tonalPanelVisible}
        tonalToggleDisabled={!currentGroup}
        onToggleExifInspector={handleToggleExifInspector}
        exifPanelVisible={exifPanelVisible}
        exifToggleDisabled={!currentGroup}
        onOpenLuminar={external.openLuminar}
        isLuminarRunning={external.isLuminarRunning}
        onRefreshXmp={handleRefreshXmp}
        isRefreshingXmp={xmpRefresh.refreshing}
        scanBlockedReason={mutex.blockReason('scan')}
        onOpenAlbum={() => setIsAlbumOpen(true)}
        albumName={album.path ? fileNameOf(album.path) : null}
        albumCount={album.path ? groups.length : undefined}
        onExitAlbum={album.path ? handleExitAlbum : undefined}
        onImportLrcat={() => setIsLrcatOpen(true)}
        rejectedCount={rejectedCount}
        onOpenTrashModal={() => setIsTrashModalOpen(true)}
      />

      {/* 顶部可折叠 Library Filter Bar（快捷键 `\`） */}
      <LibraryFilterBar
        isOpen={filterBarOpen}
        onClose={() => setFilterBarOpen(false)}
        activeTab={filterBarTab}
        onTabChange={setFilterBarTab}
        filter={libraryFilter}
        onFilterChange={handleLibraryFilterChange}
        onResetAll={handleFilterReset}
        evaluation={filterEvaluation}
        totalCount={groups.length}
        visibleCount={visibleGroups.length}
        gridSearch={gridSearch}
        onGridSearchChange={setGridSearch}
        queryParse={queryParse}
      />

      {/* 引擎下载状态（issue #75）：进度/失败常驻在顶栏下方，不阻塞任何操作 */}
      <LumenEngineBanner
        status={lumenEngine.status}
        retrying={lumenEngine.retrying}
        onRetry={lumenEngine.retry}
        onOpenSettings={() => setIsSettingsOpen(true)}
      />

      {/* Scan progress (M-05) — 空闲时不渲染，不留空白条 */}
      <TaskProgressBar
        className="px-4 py-2 border-b border-border-default bg-background-header shrink-0"
        isRunning={scanTask.isRunning}
        processed={scanTask.progress?.processed ?? 0}
        total={scanTask.progress?.total ?? 0}
        label="正在扫描照片"
        onCancel={handleCancelScan}
        cancelRequested={scanTask.cancelRequested}
        cancelStalled={scanTask.cancelStalled}
        onForceFinish={scanTask.finish}
      />

      {/* B1：批量写盘进度（逐张写 XMP，可跳过剩余） */}
      <TaskProgressBar
        className="px-4 py-2 border-b border-border-default bg-background-header shrink-0"
        isRunning={batchProgress !== null}
        processed={batchProgress?.processed ?? 0}
        total={batchProgress?.total ?? 0}
        label="正在批量写入 XMP"
        onCancel={skipRemaining}
        cancelRequested={batchCancelling}
      />

      {/* FR-07：套用调色进度（逐张写 XMP / 可选 LUMEN 工程） */}
      <TaskProgressBar
        className="px-4 py-2 border-b border-border-default bg-background-header shrink-0"
        isRunning={toneBatch.toneBatchProgress !== null}
        processed={toneBatch.toneBatchProgress?.processed ?? 0}
        total={toneBatch.toneBatchProgress?.total ?? 0}
        label="正在套用调色"
        onCancel={toneBatch.skipRemaining}
        cancelRequested={toneBatch.toneBatchCancelling}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex overflow-hidden">
        {/* Center Viewport */}
        {external.viewMode === 'single' && (
          <PreviewViewport
            group={currentGroup}
            tone={currentTone}
            isHoldOriginal={isHoldOriginal}
            lumenStatus={lumenStatus}
            onPrev={guardedPrev}
            onNext={guardedNext}
            onZoomApi={previewZoomStore.set}
            emptyState={viewportEmptyState}
            onImageElement={handlePreviewImageElement}
            onImageLoaded={handlePreviewImageLoaded}
            showHighlightClipping={showHighlightClipping}
            showShadowClipping={showShadowClipping}
            focusPeakingEnabled={focusPeakingEnabled}
            focusPeakingSensitivity={focusPeakingSensitivity}
            focusPeakingColor={focusPeakingColor}
            oneToOneRef={oneToOneRef}
            zoomLockRef={zoomLockRef}
            pairSourceMode={pairSourceMode}
            onActiveSourceChange={setPreviewActiveSource}
            onPhotoContextMenu={handleViewportPhotoContextMenu}
            loupeOverlayMode={loupeOverlayMode}
          />
        )}

        {external.viewMode === 'before_after' && (
          <Suspense fallback={<div className="flex-1 bg-background-base" aria-hidden="true" />}>
            <BeforeAfterViewport
              group={currentGroup}
              tone={currentTone}
              isHoldOriginal={isHoldOriginal}
              onOpenLuminar={external.openLuminar}
              onToggleTonalAdjuster={handleToggleTonalPanelExclusive}
              isTonalPanelOpen={tonalPanelVisible}
              isLuminarRunning={external.isLuminarRunning}
              emptyState={viewportEmptyState}
              lumenStatus={lumenStatus}
              showHighlightClipping={showHighlightClipping}
              showShadowClipping={showShadowClipping}
              onHistogramSourceChange={setCompareHistogramSource}
              pairSourceMode={pairSourceMode}
              onPhotoContextMenu={handleViewportPhotoContextMenu}
              loupeOverlayMode={loupeOverlayMode}
            />
          </Suspense>
        )}

        {external.viewMode === 'split' && (
          <Suspense fallback={<div className="flex-1 bg-background-base" aria-hidden="true" />}>
            <SplitCompareViewport
              leftGroup={visibleGroups.length > 0 ? leftCompareGroup : undefined}
              rightGroup={visibleGroups.length > 0 ? rightCompareGroup : undefined}
              isLeftPinned={isLeftPinned}
              isRightPinned={isRightPinned}
              onTogglePinLeft={handleTogglePinLeft}
              onTogglePinRight={handleTogglePinRight}
              onSwap={handleSwapCompare}
              lumenStatus={lumenStatus}
              getTone={(g) => toneMap[g.id] || g.tone}
              /* C7：对比视图补翻页入口，与单图一致 */
              onPrev={guardedPrev}
              onNext={guardedNext}
              emptyState={viewportEmptyState}
              showHighlightClipping={showHighlightClipping}
              showShadowClipping={showShadowClipping}
              focusPeakingEnabled={focusPeakingEnabled}
              focusPeakingSensitivity={focusPeakingSensitivity}
              focusPeakingColor={focusPeakingColor}
              onHistogramSourceChange={setCompareHistogramSource}
              zoomLockRef={zoomLockRef}
              pairSourceMode={pairSourceMode}
              onPhotoContextMenu={handleSplitPhotoContextMenu}
              loupeOverlayMode={loupeOverlayMode}
            />
          </Suspense>
        )}        {external.viewMode === 'survey' && (
          <Suspense fallback={<div className="flex-1 bg-background-base" aria-hidden="true" />}>
            <SurveyViewport
              groups={surveyGroups}
              totalAvailable={visibleGroups.length}
              focusedId={focusedSurveyGroup?.id ?? null}
              onFocusTile={setSurveyFocusedId}
              onDismissTile={handleDismissSurveyTile}
              onOpenSingle={handleOpenSurveyTileInSingle}
              onExitSurvey={handleExitSurvey}
              lumenStatus={lumenStatus}
              getTone={(g) => toneMap[g.id] || g.tone}
              pairSourceMode={pairSourceMode}
            />
          </Suspense>
        )}

        {/* Right Sidebar (Thumbnail Grid OR Tonal Adjuster) */}
        {/* PB-13：交叉淡入。容器相对定位，两面绝对叠放，opacity 过渡；退场面板
            在 EXIT_MS 内仍挂载并标 data-exiting，由 useSidebarCrossFade 管理。
            duration-200 与状态栏的过渡同速（issue #62：底栏不再有随悬停变化的几何）。 */}
        <div
          data-testid="right-sidebar"
          className="relative w-[390px] h-full shrink-0 bg-background-base overflow-hidden transition-opacity duration-200"
        >
          {sidebarFade.mounted.map((panel) => {
            const isExiting = panel.exiting;
            // 进场的 opacity-100；退场的 opacity-0。两者都走 duration-200。
            const layerClass =
              'absolute inset-0 transition-opacity duration-200 ease-out ' +
              (isExiting ? 'opacity-0' : 'opacity-100');
            const dataExiting = isExiting ? 'true' : null;
            if (panel.key === 'tonal') {
              return (
                <div
                  key="tonal"
                  data-testid="sidebar-tonal"
                  data-exiting={dataExiting}
                  className={layerClass}
                  aria-hidden={isExiting ? 'true' : undefined}
                >
                  <Suspense
                    fallback={<div className="h-full w-full bg-background-base" aria-hidden="true" />}
                  >
                    <TonalAdjuster
                      tone={currentTone || DEFAULT_TONE}
                      onChange={handleUserToneChange}
                      onReset={handleResetTone}
                      onAuto={handleAutoTone}
                      autoTonePending={isAutoToning}
                      onSave={handleSaveTone}
                      isSaving={isSavingTone}
                      divergent={toneDivergent}
                      masks={lumen.masks}
                      onApplyMask={
                        lumen.caps?.aiMasks && lumenAvailable
                          ? handleApplyLumenMask
                          : undefined
                      }
                      lumenPresets={lumen.caps?.presets ?? []}
                      aiAvailable={lumen.caps?.aiMasks ?? false}
                      /* 换照片（含箭头键切图，面板不卸载）时重置「已套用预设」显示 */
                      photoId={currentGroup?.id}
                      onApplyPreset={lumenAvailable ? handleApplyLumenPreset : undefined}
                      onClose={closeTonePanel}
                      dirty={toneDirty}
                      autoSaveEnabled={isToneAutoSaveEnabled(settings)}
                      autoSaveStatus={autoSaveStatus}
                      autoSaveError={autoSaveError}
                      toneTargetCount={toneBatch.toneTargetCount}
                      onApplyToSelected={({ writeLumen }) =>
                        void toneBatch.runApplyTone({ writeLumen })
                      }
                      applying={toneBatch.toneBatchProgress !== null}
                      histogram={histogram}
                      histogramStatus={histogramStatus}
                      histogramPaneLabel={activeHistogramSource.paneLabel}
                      histogramSource={activeHistogramSource.sourceBadge}
                      showHighlightClipping={showHighlightClipping}
                      showShadowClipping={showShadowClipping}
                      onToggleHighlightClipping={handleToggleHighlightClipping}
                      onToggleShadowClipping={handleToggleShadowClipping}
                    />
                  </Suspense>
                </div>
              );
            }
            if (panel.key === 'exif') {
              return (
                <div
                  key="exif"
                  data-testid="sidebar-exif"
                  data-exiting={dataExiting}
                  className={layerClass}
                  aria-hidden={isExiting ? 'true' : undefined}
                >
                  <ExifInspectorPanel
                    group={currentGroup}
                    onClose={() => setShowExifInspector(false)}
                    onOpenMetadataEditor={() => setIsMetadataOpen(true)}
                  />
                </div>
              );
            }
            return (
              <div
                key="grid"
                data-testid="sidebar-grid"
                data-exiting={dataExiting}
                className={layerClass}
                aria-hidden={isExiting ? 'true' : undefined}
              >
                <ThumbnailGrid
                  groups={visibleGroups}
                  selectedIndex={selectedVisibleIndex}
                  pinnedId={pinnedId}
                  onSelect={guardedSelect}
                  searchQuery={gridSearch}
                  searchOpen={gridSearchOpen}
                  searchFocusToken={gridSearchFocusToken}
                  onSearchQueryChange={setGridSearch}
                  onFilterReset={handleFilterReset}
                  emptyState={viewportEmptyState}
                  queryParse={queryParse}
                  queryExifMissing={queryExifMissing}
                  onSearchOpenChange={handleSearchOpenChange}
                  totalLoaded={filteredGroups.length}
                  candidateId={rightCompareGroup?.id}
                  /* B1：多选（Ctrl/Shift 点选、Ctrl+A、方向键重置为单选） */
                  selectedIds={visibleSelectedIds}
                  onSelectionChange={setSelectedIds}
                  /* B6：写盘失败的照片显示持久"未同步"角标 + 点击重试 */
                  unsyncedIds={unsyncedIds}
                  onRetrySync={handleRetrySync}
                  onPhotoContextMenu={handleGridPhotoContextMenu}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Bottom Status Bar（issue #62：常驻文档流，三视口共用） */}
      <BottomBar
        panes={statusPanes}
        zoomStore={previewZoomStore}
        viewMode={external.viewMode}
        currentGroup={currentGroup}
        currentIndex={selectedIndex}
        totalCount={filteredGroups.length}
        onOpenExternal={() => void external.openExternal()}
        onOpenWithEditor={(editor) =>
          void external.openExternal({ editorPath: editor.path, editorName: editor.name })
        }
        onRevealInFileManager={() => void external.revealInFileManager()}
        onCopyFilePath={() => void external.copyFilePaths()}
        externalEditors={configuredExternalEditors}
        selectedCount={visibleSelectedIds.size}
        onOpenMetadataModal={() => setIsMetadataOpen(true)}
        onOpenShortcutHelp={() => setIsShortcutHelpOpen(true)}
        searchActive={gridSearch.trim().length > 0}
        searchResultCount={visibleGroups.length}
        onUndo={() => void handleUndo()}
        canUndo={canUndo}
        undoSummary={undoSummary}
        onRedo={() => void handleRedo()}
        canRedo={canRedo}
        redoSummary={redoSummary}
        // issue #32 / SH-15 + SH-06：双图里「当前照片」语义歧义，且 V 不作用于
        // 双图视口 —— 这两个入口只给单图 / 前后对照接线。
        isPinnedCurrent={
          external.viewMode !== 'split' &&
          external.viewMode !== 'survey' &&
          !!currentGroup &&
          pinnedId === currentGroup.id
        }
        onTogglePinCurrent={
          external.viewMode !== 'split' && external.viewMode !== 'survey'
            ? handleTogglePinCurrent
            : undefined
        }
        onHoldOriginalStart={
          external.viewMode !== 'split' && external.viewMode !== 'survey'
            ? handleHoldOriginalStart
            : undefined
        }
        onHoldOriginalEnd={
          external.viewMode !== 'split' && external.viewMode !== 'survey'
            ? handleHoldOriginalEnd
            : undefined
        }
        shortcutPreset={shortcutPreset}
        showHighlightClipping={showHighlightClipping}
        showShadowClipping={showShadowClipping}
        onRotateCcw={handleRotateCcw}
        onRotateCw={handleRotateCw}
      />

      {/* Shared Photo Context Menu */}
      <PhotoContextMenu
        isOpen={contextMenu !== null}
        x={contextMenu?.x ?? 0}
        y={contextMenu?.y ?? 0}
        targetGroups={contextMenu?.targetGroups ?? []}
        primaryGroup={contextMenu?.primaryGroup ?? null}
        pinnedId={pinnedId}
        externalEditors={configuredExternalEditors}
        onClose={handleCloseContextMenu}
        onRate={(rating) => {
          if (!contextMenu) return;
          if (contextMenu.targetGroups.length > 1) {
            applyRating(rating);
          } else {
            void handleRate(rating, contextMenu.primaryGroup);
          }
        }}
        onFlag={(flag) => {
          if (!contextMenu) return;
          if (contextMenu.targetGroups.length > 1) {
            applyFlag(flag);
          } else {
            void handleFlag(flag, contextMenu.primaryGroup);
          }
        }}
        onClear={() => {
          if (!contextMenu) return;
          if (contextMenu.targetGroups.length > 1) {
            void handleClearRatingFlag();
          } else {
            void handleClearRatingFlag(contextMenu.primaryGroup);
          }
        }}
        onLabel={(label) => {
          if (!contextMenu) return;
          if (contextMenu.targetGroups.length > 1) {
            applyLabel(label);
          } else {
            void setLabel(label, contextMenu.primaryGroup);
          }
        }}
        onTogglePin={
          contextMenu?.pane === 'left'
            ? handleTogglePinLeft
            : contextMenu?.pane === 'right'
              ? handleTogglePinRight
              : contextMenu && contextMenu.targetGroups.length === 1
                ? () => {
                    handleTogglePinCurrent();
                  }
                : undefined
        }
        onEditMetadata={() => setIsMetadataOpen(true)}
        onBatchRename={() => setIsBatchRenameOpen(true)}
        onOpenExternal={() => {
          if (!contextMenu) return;
          void external.openExternal({ targetGroups: contextMenu.targetGroups });
        }}
        onOpenWithEditor={(editor) => {
          if (!contextMenu) return;
          void external.openExternal({
            editorPath: editor.path,
            editorName: editor.name,
            targetGroups: contextMenu.targetGroups,
          });
        }}
        onRevealInFileManager={() => {
          if (!contextMenu) return;
          void external.revealInFileManager(contextMenu.primaryGroup);
        }}
        onCopyFilePaths={() => {
          if (!contextMenu) return;
          void external.copyFilePaths(contextMenu.targetGroups);
        }}
        onExport={() => setIsExportOpen(true)}
      />

      {/* Batch Export Modal */}
      {exportMounted && (
        <Suspense fallback={null}>
          <BatchExportModal
            isOpen={isExportOpen}
            onClose={() => setIsExportOpen(false)}
            groups={groups}
            lumenStatus={toLumenGateStatus(lumenStatus)}
            lumenDetail={lumenStatus.detail}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onError={toast.error}
            filterMode={filterMode}
            libraryFilter={libraryFilter}
            queryParse={queryParse}
            selectedIds={visibleSelectedIds}
            onFilesMoved={handleFilesMoved}
          />
        </Suspense>
      )}

      {/* Trash Rejected Photos Modal */}
      {trashModalMounted && (
        <Suspense fallback={null}>
          <TrashRejectedModal
            isOpen={isTrashModalOpen}
            onClose={() => setIsTrashModalOpen(false)}
            groups={groups}
            onTrashed={handlePhotosTrashed}
            blockedReason={isTrashRunning ? null : mutex.blockReason('trash')}
            onRunningChange={setIsTrashRunning}
          />
        </Suspense>
      )}

      {/* Settings Modal */}
      {settingsMounted && (
        <Suspense fallback={null}>
          <SettingsModal
            isOpen={isSettingsOpen}
            onClose={() => setIsSettingsOpen(false)}
            onSettingsSaved={applySettings}
            onError={(msg) => toast.error(msg)}
            lumenStatus={lumenStatus}
            capabilities={lumen.caps}
            onSyncRatings={lumenAvailable ? lumen.syncRatings : undefined}
            savedLumenEnabled={settings?.lumenEnabled ?? false}
            currentVersion={currentVersion}
            updateCheckState={updateCheckState}
            skippedVersion={skippedVersion}
            onCheckUpdate={checkNow}
            onRestoreSkipped={restoreSkipped}
          />
        </Suspense>
      )}

      {/* Manual Lens & IPTC Metadata Editor Modal */}
      {metadataMounted && (
        <Suspense fallback={null}>
          <MetadataEditorModal
            isOpen={isMetadataOpen}
            onClose={() => setIsMetadataOpen(false)}
            currentGroup={currentGroup}
            filteredGroups={filteredGroups}
            allGroups={groups}
            onMetadataUpdated={handleMetadataUpdated}
          />
        </Suspense>
      )}

      {/* Transactional In-Place Batch Rename Modal */}
      {batchRenameMounted && (
        <Suspense fallback={null}>
          <BatchRenameModal
            isOpen={isBatchRenameOpen}
            onClose={() => setIsBatchRenameOpen(false)}
            selectedGroups={batchRenameSelectedGroups}
            filteredGroups={filteredGroups}
            allGroups={groups}
            onRenamed={handleBatchRenamed}
            onError={toast.error}
          />
        </Suspense>
      )}

      {/* FR-10：选片集（存为 / 打开 / 缺失报告） */}
      {albumMounted && (
        <Suspense fallback={null}>
          <AlbumDialog
            isOpen={isAlbumOpen}
            onClose={() => {
              setIsAlbumOpen(false);
              album.dismissError();
            }}
            totalCount={groups.length}
            filteredCount={filteredGroups.length}
            visibleCount={visibleGroups.length}
            isSearchFiltering={gridSearch.trim().length > 0}
            selectedCount={visibleSelectedIds.size}
            saveScope={albumSaveScope}
            albumPath={album.path}
            saving={album.saving}
            opening={album.opening}
            report={album.report}
            error={album.error}
            onDismissError={album.dismissError}
            onSave={() =>
              void album.saveAs(toAlbumItems(albumSaveGroups), albumDefaultPath)
            }
            onOpen={() => guardToneLeave(() => void album.open())}
            onDismissReport={album.dismissReport}
          />
        </Suspense>
      )}

      {lrcatMounted && (
        <Suspense fallback={null}>
          <LrcatDialog
            isOpen={isLrcatOpen}
            onClose={() => {
              setIsLrcatOpen(false);
              lrcat.dismiss();
            }}
            reading={lrcat.reading}
            applying={lrcat.applying}
            report={lrcat.report}
            plan={lrcat.plan}
            completedIds={lrcat.completedIds}
            outcome={lrcat.outcome}
            progress={lrcat.progress}
            failures={lrcat.failures}
            cancelling={lrcat.cancelling}
            error={lrcat.error}
            onDismissError={lrcat.dismissError}
            onPick={() => void lrcat.pick()}
            onApply={(overwrite) => void lrcat.apply(overwrite)}
            onRetryFailed={() => void lrcat.retryFailed()}
            onCancel={lrcat.cancel}
          />
        </Suspense>
      )}

      {/* Keyboard & mouse reference */}
      {shortcutHelpMounted && (
        <Suspense fallback={null}>
          <ShortcutHelpModal
            isOpen={isShortcutHelpOpen}
            onClose={() => setIsShortcutHelpOpen(false)}
            shortcutPreset={shortcutPreset}
            onShortcutPresetChange={persistShortcutPreset}
          />
        </Suspense>
      )}

      {updateDialog}

      {/* B1：批量写盘前的确认（≥2 张才进入这里，写盘不可轻易回退） */}
      {pendingBatchMounted && (
        <Suspense fallback={null}>
          <ConfirmDialog
            isOpen={pendingBatch !== null}
            onClose={() => setPendingBatch(null)}
            onConfirm={() => {
              const action = pendingBatch;
              setPendingBatch(null);
              if (action) void runBatch(action);
            }}
            title="确认批量修改"
            message={`${pendingBatchSummary}\n\n改动会立即写入每张照片的 XMP 侧边栏；整批算一步，可以一次撤销（Ctrl+Z）。`}
            confirmLabel="写入 XMP"
            cancelLabel="取消"
            destructive={pendingBatch?.kind === 'clear'}
          />
        </Suspense>
      )}

      {/* C3：调色未保存时离开（翻页/切换照片/关面板）需要二次确认 */}
      {pendingLeaveToneMounted && (
        <Suspense fallback={null}>
          <ConfirmDialog
            isOpen={pendingLeaveTone !== null}
            onClose={() => setPendingLeaveTone(null)}
            onConfirm={() => {
              const action = pendingLeaveTone;
              setPendingLeaveTone(null);
              action?.run();
            }}
            title="调色改动尚未保存"
            message={
              '当前照片的调色改动还没有保存到 XMP / 工程，离开后这些改动会丢失。\n\n是否放弃改动并继续？'
            }
            confirmLabel="放弃改动"
            cancelLabel="继续编辑"
            destructive
          />
        </Suspense>
      )}

      {/* FR-04：撤销/重做前发现磁盘被别的程序改过 —— 不盲目覆盖 */}
      {pendingConflictMounted && (
        <Suspense fallback={null}>
          <ConfirmDialog
            isOpen={pendingConflict !== null}
            onClose={dismissConflict}
            onConfirm={() => void confirmConflict()}
            title="磁盘内容已被其他程序修改"
            message={conflictMessage(pendingConflict)}
            confirmLabel={pendingConflict?.direction === 'redo' ? '仍要重做' : '仍要撤销'}
            cancelLabel="取消"
            destructive
          />
        </Suspense>
      )}

      {/* FR-08：外部改了、本地也有未落盘的意图 —— 三选一，不自动覆盖 */}
      {xmpConflictMounted && (
        <Suspense fallback={null}>
          <XmpConflictDialog
            isOpen={xmpRefresh.conflicts !== null}
            conflicts={xmpRefresh.conflicts ?? []}
            busy={xmpRefresh.resolving}
            onCancel={xmpRefresh.dismissConflicts}
            onApply={(choices) => void xmpRefresh.resolveConflicts(choices)}
          />
        </Suspense>
      )}

      {/* 最近文件夹已不存在时提示移除失效记录 */}
      {missingRecentMounted && (
        <Suspense fallback={null}>
          <ConfirmDialog
            isOpen={missingRecentEntry !== null}
            onClose={() => setMissingRecentEntry(null)}
            onConfirm={() => {
              if (missingRecentEntry) removeRecentFolder(missingRecentEntry);
              setMissingRecentEntry(null);
            }}
            title="移除失效的最近文件夹"
            message={
              missingRecentEntry
                ? `文件夹「${missingRecentEntry.label}」（${missingRecentEntry.jpgFolder}）无法访问，可能已被移动或删除。\n\n是否将其从最近文件夹列表中移除？`
                : ''
            }
            confirmLabel="移除记录"
            cancelLabel="保留"
            destructive
          />
        </Suspense>
      )}

      {/* 全视口拖放遮罩：拖入悬停时立刻给出明确反馈 */}
      {isDragOver && (
        <div
          role="status"
          aria-live="polite"
          data-testid="window-drop-overlay"
          className="fixed inset-0 z-50 pointer-events-none bg-background-base/80 backdrop-blur-sm flex items-center justify-center p-8"
        >
          <div className="w-full max-w-[460px] border-2 border-dashed border-white/40 rounded-2xl bg-background-toast px-10 py-8 flex flex-col items-center gap-3 text-center shadow-2xl">
            <div className="w-14 h-14 rounded-2xl bg-background-surface-hover border border-border-default flex items-center justify-center">
              <FolderOpen className="w-7 h-7 text-white" aria-hidden="true" />
            </div>
            <div className="text-base font-semibold text-white">松开以打开照片文件夹</div>
            <div className="text-xs text-white/60">
              自动识别 JPG / RAW 并立即开始扫描
            </div>
          </div>
        </div>
      )}
    </div>
    </ShortcutPresetProvider>
  );
}

/**
 * 冲突确认框正文：最多列 5 张，其余折叠成一句。
 *
 * 只显示文件名不显示全路径 —— 弹窗宽度有限，而用户认得出自己的照片；
 * 完整路径在 tooltip 与日志里。
 */
function conflictMessage(conflict: UndoConflict | null): string {
  if (!conflict) return '';
  const lines = conflict.details.slice(0, 5).map((d) => {
    const name = fileNameOf(d.path);
    return `· ${name}：${d.detail}`;
  });
  if (conflict.details.length > 5) {
    lines.push(`…另有 ${conflict.details.length - 5} 张`);
  }
  return [
    `${conflict.details.length} 张照片的 XMP 已被其他程序修改：`,
    ...lines,
    '',
    conflict.direction === 'undo'
      ? '继续撤销会覆盖这些外部改动。'
      : '继续重做会覆盖这些外部改动。',
  ].join('\n');
}

export default function App() {
  return (
    <ToastProvider>
      <TaskMutexProvider>
        <AppShell />
      </TaskMutexProvider>
    </ToastProvider>
  );
}
