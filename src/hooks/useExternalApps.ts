import { useCallback, useRef, useState } from 'react';
import type React from 'react';
import { api } from '../services/api';
import type {
  ExternalEditorProfile,
  PhotoFileInfo,
  PhotoGroupInfo,
  ViewMode,
} from '../types';
import { useToast } from '../components/Toast';
import { useTaskMutex } from './useTaskMutex';
import { groupPath } from '../utils/groupPath';
import { getDefaultExternalEditor } from '../utils/externalEditors';
import { isSameDir } from '../utils/pathNormalize';

export interface OpenExternalOptions {
  /** 指定外部编辑器可执行文件路径；缺省时使用默认外部编辑器或回落 Photoshop / 系统默认程序。 */
  editorPath?: string;
  /** 指定外部编辑器显示名称（用于失败提示文案）。 */
  editorName?: string;
  /** 显式指定要打开的照片分组（如右键菜单）；缺省时按多选选区或当前照片决定。 */
  targetGroups?: PhotoGroupInfo[];
}

export interface UseExternalAppsArgs {
  /** 当前分组（外部打开与往返的目标）。 */
  currentGroup?: PhotoGroupInfo;
  /** 宫格多选集合；当选中多于 1 张且未显式传 targetGroups 时，外部打开将批量发送全部选中照片。 */
  selectedIds?: Set<string>;
  /** 当前可见分组列表（用于按展示顺序解析 selectedIds）。 */
  visibleGroups?: PhotoGroupInfo[];
  /** 当前目录全部照片分组（用于往返完成时确认源照片是否仍在当前目录）。 */
  allGroups?: PhotoGroupInfo[];
  /** 当前所在文件夹路径（用于往返完成时确认未切换目录）。 */
  currentFolder?: string;
  /** 设置里的外部编辑器配置列表。 */
  externalEditors?: ExternalEditorProfile[];
  /** 设置里的 Photoshop 路径（向后兼容）；缺失时直接用默认程序打开。 */
  photoshopPath?: string;
  /** 把往返成品乐观落回集合（App 的 patchGroup）。 */
  onGroupPatched: (id: string, patch: Partial<PhotoGroupInfo>) => void;
}

export interface UseExternalAppsResult {
  /** 视图模式（single / split / before_after）。 */
  viewMode: ViewMode;
  setViewMode: React.Dispatch<React.SetStateAction<ViewMode>>;
  toggleCompare: () => void;
  toggleBeforeAfter: () => void;
  /** 外部编辑器 / 默认程序打开当前照片或批量多选照片（快捷键 W）。失败自动回落默认程序。 */
  openExternal: (options?: OpenExternalOptions) => Promise<void>;
  /** 在系统文件管理器（Finder / 资源管理器）中定位照片文件（快捷键 Ctrl/Cmd+R）。 */
  revealInFileManager: (targetGroup?: PhotoGroupInfo) => Promise<void>;
  /** 复制当前或批量选中的照片文件路径到剪贴板。 */
  copyFilePaths: (targetGroups?: PhotoGroupInfo[]) => Promise<void>;
  /** Luminar AI 往返：成功后把 edited 落回集合并切到前后对照视图。 */
  openLuminar: () => Promise<void>;
  /** 往返进行中（视图按钮的禁用/旋转态）。 */
  isLuminarRunning: boolean;
}

/**
 * 外部应用交互与视图模式。
 *
 * 视图模式与外部跳转合成一个 hook 的理由：**Luminar 往返的终点就是切视图**
 * （成功后自动进前后对照），两者是同一个交互单元；拆开就要为「往返完成」
 * 建一个回调桥，反而多一层间接。
 *
 * 口径（与抽取前的 App.tsx 逐一核对）：
 *  - 外部打开：支持多编辑器与宫格多选批量发送；失败/回落 → 默认程序并 toast（带设置指引，issue #106 非静默）；
 *  - 文件管理器定位：调用 `reveal_in_file_manager_cmd`；
 *  - 往返：全程 try/catch/finally，`isLuminarRunning` 保证不重入；
 *    edited 信息（路径/名/扩展/大小/时间）按原样构造后走 onGroupPatched；
 *  - 视图切换：toggle 类在 single 与目标模式间互切，不做三态轮转。
 */
export function useExternalApps({
  currentGroup,
  selectedIds,
  visibleGroups,
  allGroups,
  currentFolder,
  externalEditors,
  photoshopPath,
  onGroupPatched,
}: UseExternalAppsArgs): UseExternalAppsResult {
  const toast = useToast();
  const mutex = useTaskMutex();
  const [viewMode, setViewMode] = useState<ViewMode>('single');
  const [isLuminarRunning, setIsLuminarRunning] = useState(false);

  const luminarInFlightRef = useRef(false);
  const currentGroupIdRef = useRef<string | null>(currentGroup?.id ?? null);
  currentGroupIdRef.current = currentGroup?.id ?? null;
  const groupsRef = useRef<PhotoGroupInfo[] | undefined>(allGroups ?? visibleGroups);
  groupsRef.current = allGroups ?? visibleGroups;
  const currentFolderRef = useRef<string | undefined>(currentFolder);
  currentFolderRef.current = currentFolder;
  const onGroupPatchedRef = useRef(onGroupPatched);
  onGroupPatchedRef.current = onGroupPatched;

  const resolveTargetGroups = useCallback(
    (explicit?: PhotoGroupInfo[]): PhotoGroupInfo[] => {
      if (explicit && explicit.length > 0) return explicit;
      if (selectedIds && selectedIds.size > 1 && visibleGroups && visibleGroups.length > 0) {
        const picked = visibleGroups.filter((g) => selectedIds.has(g.id));
        if (picked.length > 0) return picked;
      }
      return currentGroup ? [currentGroup] : [];
    },
    [currentGroup, selectedIds, visibleGroups],
  );

  const openExternal = useCallback(
    async (options?: OpenExternalOptions) => {
      const targets = resolveTargetGroups(options?.targetGroups);
      if (targets.length === 0) return;

      const paths: string[] = [];
      const seen = new Set<string>();
      for (const group of targets) {
        const p = groupPath(group);
        if (p && !seen.has(p)) {
          seen.add(p);
          paths.push(p);
        }
      }
      if (paths.length === 0) return;

      const defaultEditor = getDefaultExternalEditor(externalEditors, photoshopPath);
      const resolvedEditorPath =
        options?.editorPath !== undefined
          ? options.editorPath
          : defaultEditor?.path ?? photoshopPath;
      const resolvedEditorName =
        options?.editorName ||
        (options?.editorPath !== undefined ? '外部编辑器' : defaultEditor?.name) ||
        'Photoshop';

      const payload: string | string[] = paths.length === 1 ? paths[0] : paths;

      try {
        const openedInEditor = await api.openInPhotoshop(payload, resolvedEditorPath);
        if (openedInEditor === false) {
          toast.info(
            'Photoshop 路径未配置或不存在，已改用默认程序打开。\n请在「设置」中确认 Photoshop 路径。',
          );
        }
      } catch (e) {
        console.warn(`${resolvedEditorName} failed, falling back to default:`, e);
        try {
          for (const targetPath of paths) {
            await api.openInDefaultApp(targetPath);
          }
          toast.info(
            `${resolvedEditorName} 打开失败，已改用默认程序打开。\n请在「设置」中确认外部编辑器或 Photoshop 路径。`,
          );
        } catch (fallbackErr) {
          toast.error(
            `无法打开该照片：${String(fallbackErr)}\n请在「设置」中确认外部编辑器或 Photoshop 路径，或安装一个能打开此格式的程序。`,
          );
        }
      }
    },
    [resolveTargetGroups, externalEditors, photoshopPath, toast],
  );

  const revealInFileManager = useCallback(
    async (targetGroup?: PhotoGroupInfo) => {
      const group = targetGroup ?? currentGroup;
      if (!group) return;
      const targetPath = groupPath(group);
      if (!targetPath) return;

      try {
        await api.revealInFileManager(targetPath);
      } catch (err) {
        console.error('Reveal in file manager failed:', err);
        toast.error(`无法在文件管理器中显示该照片：${String(err)}`);
      }
    },
    [currentGroup, toast],
  );

  const copyFilePaths = useCallback(
    async (targetGroups?: PhotoGroupInfo[]) => {
      const targets = resolveTargetGroups(targetGroups);
      if (targets.length === 0) return;

      const paths: string[] = [];
      const seen = new Set<string>();
      for (const group of targets) {
        const p = groupPath(group);
        if (p && !seen.has(p)) {
          seen.add(p);
          paths.push(p);
        }
      }
      if (paths.length === 0) return;

      const text = paths.join('\n');
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          document.execCommand('copy');
          document.body.removeChild(textarea);
        }
        toast.success(
          paths.length > 1 ? `已复制 ${paths.length} 个文件路径` : '已复制文件路径',
        );
      } catch (err) {
        console.error('Copy file path failed:', err);
        toast.error(`复制文件路径失败：${String(err)}`);
      }
    },
    [resolveTargetGroups, toast],
  );

  const openLuminar = useCallback(async () => {
    if (luminarInFlightRef.current) return;
    if (!currentGroup) return;
    const targetPath = groupPath(currentGroup);
    if (!targetPath) return;

    if (!mutex.canStart('external-edit')) {
      toast.info(mutex.blockReason('external-edit') ?? '当前有其他任务正在进行，暂时不能外部编辑。');
      return;
    }

    const originGroupId = currentGroup.id;
    const originBaseName = currentGroup.baseName;
    const originFolder = currentFolderRef.current;

    luminarInFlightRef.current = true;
    const release = mutex.begin('external-edit');
    setIsLuminarRunning(true);
    try {
      const editedPath = await api.openInLuminarRoundtrip(targetPath);
      const ext = editedPath.split('.').pop() || 'tif';
      const editedInfo: PhotoFileInfo = {
        path: editedPath,
        name: editedPath.split(/[/\\]/).pop() || 'edited.tif',
        extension: ext,
        size: 0,
        mtime: Date.now() / 1000,
      };

      const latestFolder = currentFolderRef.current;
      const folderMatches =
        originFolder === undefined || latestFolder === undefined
          ? true
          : originFolder === '' || latestFolder === ''
            ? originFolder === latestFolder
            : isSameDir(originFolder, latestFolder);

      const latestGroups = groupsRef.current;
      const groupStillExists =
        folderMatches &&
        (latestGroups === undefined || latestGroups.some((g) => g.id === originGroupId));

      if (!groupStillExists) {
        toast.info(
          `Luminar AI 精修已完成（${originBaseName}），但当前已离开原目录或该照片不在列表中，未切换当前视图。`,
        );
        return;
      }

      onGroupPatchedRef.current(originGroupId, { edited: editedInfo });

      if (currentGroupIdRef.current === originGroupId) {
        // Automatically switch to Before/After comparison view only when still viewing the same photo.
        setViewMode('before_after');
        toast.success('Luminar AI 精修完成，已切换到前后对照视图查看效果。');
      } else {
        toast.info(
          `Luminar AI 精修完成，已将精修结果关联到「${originBaseName}」，当前视图保持不变。`,
        );
      }
    } catch (err) {
      console.error('Luminar roundtrip failed:', err);
      // issue #225：进程能启动却崩掉时，不能怪「未安装 / 插件设置」。
      // 指引改为可执行下一步：重试 + 查 Windows 事件查看器里的 Luminar 记录。
      toast.error(
        `调用 Luminar AI 失败或未完成：${String(err)}\n请重试；若持续失败，请查看 Windows「事件查看器 → Windows 日志 → 应用程序」中 Luminar AI 的错误记录并反馈。`,
      );
    } finally {
      luminarInFlightRef.current = false;
      release();
      setIsLuminarRunning(false);
    }
  }, [currentGroup, mutex, toast]);

  const toggleCompare = useCallback(() => {
    setViewMode((m) => (m === 'split' ? 'single' : 'split'));
  }, []);

  const toggleBeforeAfter = useCallback(() => {
    setViewMode((m) => (m === 'before_after' ? 'single' : 'before_after'));
  }, []);

  return {
    viewMode,
    setViewMode,
    toggleCompare,
    toggleBeforeAfter,
    openExternal,
    revealInFileManager,
    copyFilePaths,
    openLuminar,
    isLuminarRunning,
  };
}
