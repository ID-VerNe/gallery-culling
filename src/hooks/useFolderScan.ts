import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../services/api';
import { useToast } from '../components/Toast';
import { useTaskProgress } from './useTaskProgress';
import { isTaskCancelled } from '../services/taskApi';
import type {
  FolderMode,
  FolderProbe,
  PhotoGroupInfo,
  RecentFolderEntry,
  SortOrder,
  ToneAdjustments,
} from '../types';
import { folderDisplayName, folderProbeSummary } from '../utils/folderDetection';
import { isSameDir } from '../utils/pathNormalize';

interface ScanResult {
  groups: PhotoGroupInfo[];
}

/**
 * 从扫描结果反推目录构成（#66）。
 *
 * 用分组而不是文件数做判定：一组最多一个 JPG/RAW，含 jpg 的组数就是 JPG 文件数。
 * 空结果一律视为空目录 —— 此时文案要提醒检查子目录，而不是谎报「扫描成功 0 组」。
 */
function deriveDetection(groups: ScanResult['groups']): FolderProbe {
  const jpgCount = groups.filter((g) => g.jpg).length;
  const rawCount = groups.filter((g) => g.raw).length;
  const subdirs = new Set(
    groups.map((g) => g.relativeDir).filter((d): d is string => Boolean(d)),
  );
  const mode: FolderMode =
    groups.length === 0
      ? 'empty'
      : jpgCount > 0 && rawCount > 0
        ? 'mixed'
        : rawCount > 0
          ? 'raw_only'
          : 'jpg_only';
  return { mode, jpgCount, rawCount, subdirCount: subdirs.size };
}

/**
 * 目录扫描：JPG/RAW 路径、排序、进度与取消。
 *
 * 扫描命中后要做的事很多（回填调色、恢复会话位置、丢弃钉基准、记默认目录），
 * 但这些都属于**别的领域**（集合 / 对比 / 设置），所以本 hook 只接收一个
 * `onScanned` 回调把结果交出去，不持有它们的 state。
 *
 * 这样避免了「先抽 handleScan 要传 8-10 个 setter，之后每步都得改它的
 * 参数表」的返工。
 */
export function useFolderScan(opts: {
  /**
   * 扫描成功后把结果交给上层（集合/对比/调色各自消费）。
   *
   * `selectedIndexAtStart` = 扫描**启动那一刻**的选中索引（由 `getSelectedIndex`
   * 提供；调用方未提供则为 null）。完成回调里若它与「当前值」不同，说明用户在
   * 扫描窗口内改过选中 —— 上层必须优先尊重用户操作，而不是恢复会话位置。
   * `scannedJpgFolder` = 扫描启动那一刻的 JPG 目录（issue #108：PA 门控的
   * “当前目录已扫描”快照；完成时才读 state 会被用户中途改输入框带偏）。
   */
  onScanned: (
    groups: ScanResult['groups'],
    initialTones: Record<string, ToneAdjustments>,
    historyIndex: number | null,
    selectedIndexAtStart: number | null,
    scannedJpgFolder: string,
  ) => void;
  /** 重新扫描前清空撤销栈：旧快照可能已指向不存在的照片。 */
  beforeScan?: () => void;
  /** 扫描结束后把本次目录记为默认。 */
  persistFolders: (
    jpg: string,
    raw: string,
    sortOrder: SortOrder,
    includeSubfolders?: boolean,
  ) => void;
  /** 切换「包含子目录」开关时立即持久化设置。 */
  persistIncludeSubfolders?: (includeSubfolders: boolean) => void;
  /** 取「当前选中索引」；用于扫描启动时的快照（判定用户是否在扫描期间动过）。 */
  getSelectedIndex?: () => number;
}) {
  const {
    onScanned,
    beforeScan,
    persistFolders,
    persistIncludeSubfolders,
    getSelectedIndex,
  } = opts;

  const toast = useToast();
  const [jpgFolder, setJpgFolder] = useState('');
  const [rawFolder, setRawFolder] = useState('');
  const [sortOrder, setSortOrder] = useState<SortOrder>('time_filename');
  const [includeSubfolders, setIncludeSubfolders] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  /**
   * UX-15：最近一次扫描的真实失败原因（`null` = 无失败）。
   *
   * 原先失败只走一次 toast 就消失了：批量扫描时用户会同时盯着宫格和
   * 进度条，toast 3 秒后自动退场，等反应过来已经不知道是哪一步坏了。
   * 这里保留文案并在顶栏常驻，用户可自行「忽略」。
   * 用户主动取消**不**算失败（后端以 `任务已取消` 哨兵返回）。
   */
  const [scanError, setScanError] = useState<string | null>(null);
  /**
   * #66：最近一次「自动识别」结果（选目录时的 probe，或扫描结果回填）。
   *
   * `null` = 用户正在手动填路径，顶栏不显示自动识别标记。任何手动编辑都会
   * 清空它，避免把「自动识别」的牌子挂在用户手填的配置上。
   */
  const [folderDetection, setFolderDetection] = useState<FolderProbe | null>(null);

  const scanTask = useTaskProgress('scan');
  // 解构出**稳定引用**的成员：`start/finish/isCancelRequested` 都不随进度
  // 变化，因此 `handleScan` 的 identity 不会因为进度事件每几十毫秒刷新一次
  // 而抖动（否则会连带触发 [sortOrder] 那个重扫 effect）。
  const { start: scanStart, finish: scanFinish, cancel: scanCancel } = scanTask;

  const runScan = useCallback(
    async (targetJpg: string, targetRaw: string) => {
      if (!targetJpg.trim()) return;
      // 扫描是异步的（几百 ms 到几秒）：在**任何 await 之前**快照选中索引与目录，
      // 完成时交给 onScanned 判定「用户在扫描窗口内是否动过选中」与「哪目录已扫描」。
      // 没有这一步，扫描完成会用会话 lastIndex 无条件覆盖用户的点击
      // （2026-10-15 e2e run5 实锤：点击 IMG_010 被翻回 IMG_011，apply 写错文件）。
      const selectedIndexAtStart = getSelectedIndex?.() ?? null;
      const scannedJpgFolder = targetJpg;
      setIsLoading(true);
      // 每次重新扫描都先清掉上一轮的错误，避免旧故障文案挂在新扫描上。
      setScanError(null);
      scanStart();
      beforeScan?.();

      try {
        const res = await api.scanFolders(targetJpg, targetRaw, sortOrder, includeSubfolders || undefined);

        // Populate initial tones from XMP
        const initialTones: Record<string, ToneAdjustments> = {};
        res.groups.forEach((g) => {
          if (g.tone) initialTones[g.id] = g.tone;
        });

        // Check session history for this folder
        const history = await api.loadSession(scannedJpgFolder);

        onScanned(
          res.groups,
          initialTones,
          history ? history[0] : null,
          selectedIndexAtStart,
          scannedJpgFolder,
        );

        // Save as default in settings
        persistFolders(targetJpg, targetRaw, sortOrder, includeSubfolders);

        // #66：扫描结果同样是识别真值 —— 手填路径（不经过 browse）也能看到
        // 「这次到底扫到了什么」，避免「RAW 被静默忽略」再次发生。
        const detection = deriveDetection(res.groups);
        setFolderDetection(detection);

        if (res.groups.length === 0) {
          // 0 组不是「成功」，需要给下一步：开启包含子目录或换目录。
          toast.info(
            includeSubfolders
              ? '扫描完成，但在该文件夹及其子目录里没有找到可识别的 JPG / RAW 照片。请换一个包含照片的文件夹。'
              : '扫描完成，但这个文件夹里没有可识别的 JPG / RAW 照片。\n如果照片在子文件夹里，请开启顶栏「包含子目录」开关后重新扫描，或选择具体子文件夹。',
          );
        } else {
          toast.success(
            `扫描完成，共 ${res.groups.length} 组照片。已按${
              sortOrder === 'time_filename'
                ? '拍摄时间'
                : sortOrder === 'filename'
                  ? '文件名'
                  : '星级'
            }排序。`,
          );
        }
      } catch (err) {
        // 取消不是失败：后端以哨兵文案 `任务已取消` 返回，必须按「已取消」呈现，
        // 否则用户主动取消会被读成"扫描坏了"。按哨兵而非「点过取消按钮」判断，
        // 这样与取消同时发生的真实错误仍会如实报成失败。
        if (isTaskCancelled(err)) {
          toast.info('已取消扫描：照片列表未更新。');
        } else {
          console.error('Scan failed:', err);
          // UX-15：常驻顶栏，不只靠一次 toast。
          setScanError(String(err));
          toast.error(
            `扫描失败：${String(err)}\n请确认文件夹路径存在且有读取权限，然后重试。`,
          );
        }
      } finally {
        scanFinish();
        setIsLoading(false);
      }
    },
    [
      sortOrder,
      includeSubfolders,
      toast,
      scanStart,
      scanFinish,
      beforeScan,
      onScanned,
      persistFolders,
      getSelectedIndex,
    ],
  );

  const handleScan = useCallback(async () => {
    await runScan(jpgFolder, rawFolder);
  }, [runScan, jpgFolder, rawFolder]);

  /**
   * E3：扫描取消要**捕获失败**。原先 `onCancel={() => void scanTask.cancel()}`
   * 把 rejection 丢掉 —— 取消请求失败时按钮悄悄弹回"取消"，用户零反馈。
   */
  const handleCancelScan = useCallback(() => {
    scanCancel().catch((err) => {
      console.error('Cancel scan failed:', err);
      toast.error(`取消扫描失败：${String(err)}\n扫描可能仍在进行，请稍后重试。`);
    });
  }, [scanCancel, toast]);

  // Re-scan when the sort order changes —— **仅限用户主动改排序**。
  //
  // 上一版从 onChange 里直接调 `handleScan()`，闭包拿到的是**旧** sortOrder，
  // 每次改排序都用旧值重扫（F-12）—— 改成 effect 监听 [sortOrder]，由新值驱动。
  //
  // 旧版用「跳过首次」guard 想挡住「settings 回填顺带带回的 sortOrder」，
  // 但 settings 是**异步**加载（useAppSettings 在 useEffect 里 fetch），回填
  // 必然晚于本 effect 首次运行 —— guard 早已置位，迟到变化照样触发扫描：
  // 打开应用即静默自动扫描（2026-10-15 e2e run5 实锤：该次自动扫描与手动
  // 扫描并发，两次会话恢复把用户的点击覆盖掉）。
  //
  // 改为「来源标记」：只有经 `handleSortOrderChange`（用户操作）的改动才重扫；
  // settings 回填走裸 `setSortOrder`，不置标记、不触发。
  const sortOrderChangedByUser = useRef(false);
  const handleSortOrderChange = useCallback((order: SortOrder) => {
    sortOrderChangedByUser.current = true;
    setSortOrder(order);
  }, []);
  useEffect(() => {
    // 无条件消费标记：即使本次变化不触发扫描，也不给下次留脏状态。
    const byUser = sortOrderChangedByUser.current;
    sortOrderChangedByUser.current = false;
    if (!byUser) return;
    if (!jpgFolder.trim()) return;
    void handleScan();
    // 依赖刻意是 [sortOrder] 而非 [handleScan]：
    // handleScan 的 identity 会被 persistFolders（settings 读回后重建）与
    // onScanned 带动而抖动，挂在它上面会让**设置加载完就凭空扫一次目录**。
    // 这里只在排序真的变了时重扫 —— 与拆分前的行为逐字一致。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortOrder]);

  // 目录选择失败（无权限 / 对话框起不来）必须报出来：静默返回空会让用户
  // 以为按钮坏了。用当前值作为对话框起始位置。
  const handleBrowseJpg = useCallback(async () => {
    try {
      const selected = await api.selectFolderDialog(jpgFolder);
      if (selected) {
        setJpgFolder(selected);
        // 浏览按钮同样是手动接管：不能把上一次「自动识别」的标记留在旧路径上。
        setFolderDetection(null);
      }
    } catch (err) {
      toast.error(`无法打开文件夹选择器：${String(err)}`);
    }
  }, [jpgFolder, toast]);

  const handleBrowseRaw = useCallback(async () => {
    try {
      const selected = await api.selectFolderDialog(rawFolder);
      if (selected) {
        setRawFolder(selected);
        setFolderDetection(null);
      }
    } catch (err) {
      toast.error(`无法打开文件夹选择器：${String(err)}`);
    }
  }, [rawFolder, toast]);

  /**
   * #66「选一个目录就够了」：选一个文件夹 → 识别 → 自动填两个源。
   *
   * 判定表：
   * - 仅 JPG：JPG = dir，RAW 留空（保持 viewer 模式）
   * - 仅 RAW / 混合：JPG = dir，RAW = dir（后端同路径只枚举一次）
   * - 空目录：**不改动**原路径（自动识别不能静默清掉用户已有的配置），
   *   只把识别结果与下一步文案画出来。
   *
   * 识别结果会写入 `folderDetection`，顶栏常驻显示；用户手动改任一输入框即清除。
   */
  const handleBrowseAuto = useCallback(async () => {
    try {
      const selected = await api.selectFolderDialog(jpgFolder || rawFolder);
      if (!selected) return;
      const probe = await api.probeFolder(selected, includeSubfolders);

      if (probe.mode === 'empty') {
        setFolderDetection(probe);
        const name = folderDisplayName(selected);
        if (probe.subdirCount > 0 && !includeSubfolders) {
          toast.error(
            `「${name}」根目录没有 JPG 或 RAW 照片，但它下面有 ${probe.subdirCount} 个子文件夹。\n请开启顶栏「包含子目录」开关后重新打开，或选择具体拍摄子文件夹。`,
          );
        } else if (probe.subdirCount > 0) {
          toast.error(
            `「${name}」及其 ${probe.subdirCount} 个子文件夹里没有 JPG 或 RAW 照片。请换一个包含照片的文件夹。`,
          );
        } else {
          toast.error(`「${name}」里没有 JPG 或 RAW 照片。请换一个包含照片的文件夹。`);
        }
        return;
      }

      // 识别成功才改路径；这里是一次显式用户动作，且结果会同时画在顶栏上，
      // 不属于「静默替用户改路径」。
      setJpgFolder(selected);
      setRawFolder(probe.mode === 'jpg_only' ? '' : selected);
      setFolderDetection(probe);
      toast.success(
        `已识别「${folderDisplayName(selected)}」：${folderProbeSummary(probe)}。\n已自动填入扫描源；也可以直接改下面两个路径手动覆盖。`,
      );
    } catch (err) {
      toast.error(
        `识别文件夹失败：${String(err)}\n请确认路径存在且有读取权限，或直接用两个输入框手动指定。`,
      );
    }
  }, [jpgFolder, rawFolder, includeSubfolders, toast]);

  const handleToggleIncludeSubfolders = useCallback(() => {
    setIncludeSubfolders((prev) => {
      const next = !prev;
      persistIncludeSubfolders?.(next);
      return next;
    });
  }, [persistIncludeSubfolders]);

  /**
   * 拖放打开指定路径：先 probe 验证目录并识别 JPG/RAW，非空时立刻填充并触发扫描。
   * 拖入文件、不存在的目录或空目录时不改动已有路径，通过 toast 告知原因。
   */
  const openFolderPath = useCallback(
    async (path: string): Promise<boolean> => {
      const trimmed = path.trim();
      if (!trimmed) return false;
      try {
        const probe = await api.probeFolder(trimmed, includeSubfolders || undefined);
        if (probe.mode === 'empty') {
          setFolderDetection(probe);
          const name = folderDisplayName(trimmed);
          if (probe.subdirCount > 0 && !includeSubfolders) {
            toast.error(
              `「${name}」根目录没有 JPG 或 RAW 照片，但它下面有 ${probe.subdirCount} 个子文件夹。\n请开启顶栏「包含子目录」开关后重新打开，或选择具体拍摄子文件夹。`,
            );
          } else {
            toast.error(`「${name}」里没有 JPG 或 RAW 照片。请换一个包含照片的文件夹。`);
          }
          return false;
        }

        const nextRaw = probe.mode === 'jpg_only' ? '' : trimmed;
        setJpgFolder(trimmed);
        setRawFolder(nextRaw);
        setFolderDetection(probe);
        await runScan(trimmed, nextRaw);
        return true;
      } catch (err) {
        toast.error(
          `无法打开拖入的路径：${String(err)}\n请确认拖入的是包含照片的文件夹且有读取权限。`,
        );
        return false;
      }
    },
    [runScan, toast, includeSubfolders],
  );

  /**
   * 一键打开最近文件夹记录：先探测 JPG 目录是否存在，存在则还原目录对并立即扫描；
   * 若目录已被删除或无法访问，弹错误提示并返回 false，由调用方提示移除失效记录。
   */
  const openRecentFolder = useCallback(
    async (entry: RecentFolderEntry): Promise<boolean> => {
      const targetJpg = entry.jpgFolder.trim();
      const targetRaw = entry.rawFolder.trim();
      if (!targetJpg) return false;
      try {
        const probe = await api.probeFolder(targetJpg, includeSubfolders || undefined);
        setJpgFolder(targetJpg);
        setRawFolder(targetRaw);
        setFolderDetection(!targetRaw || isSameDir(targetJpg, targetRaw) ? probe : null);
        await runScan(targetJpg, targetRaw);
        return true;
      } catch (err) {
        toast.error(
          `无法打开最近文件夹「${entry.label}」：${String(err)}\n该文件夹可能已被移动或删除。`,
        );
        return false;
      }
    },
    [runScan, toast, includeSubfolders],
  );

  // 手动编辑 = 用户接管：清掉「自动识别」标记，避免标记与手填配置自相矛盾。
  const handleJpgFolderChange = useCallback((val: string) => {
    setJpgFolder(val);
    setFolderDetection(null);
  }, []);

  const handleRawFolderChange = useCallback((val: string) => {
    setRawFolder(val);
    setFolderDetection(null);
  }, []);

  return {
    jpgFolder,
    rawFolder,
    sortOrder,
    includeSubfolders,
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
    /** 裸 setter：settings 回填专用（不触发持久化）。 */
    setIncludeSubfolders,
    /** 裸 setter：settings 回填专用（不触发重扫）。用户改排序走 handleSortOrderChange。 */
    setSortOrder,
    /** 用户主动改排序：置来源标记并触发重扫。 */
    handleSortOrderChange,
    dismissScanError: useCallback(() => setScanError(null), []),
  };
}