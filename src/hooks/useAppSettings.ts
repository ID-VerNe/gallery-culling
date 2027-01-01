import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../services/api';
import { useToast } from '../components/Toast';
import type {
  AppSettings,
  RecentFolderEntry,
  ShortcutPreset,
  SortDirection,
  SortOrder,
} from '../types';
import { removeRecentFolderEntry, upsertRecentFolder } from '../utils/recentFolders';

/**
 * 全局设置：启动时读回一次并回填默认目录，设置弹窗保存后原地更新。
 *
 * 回填走 `onFoldersLoaded` 回调而不是直接持有 jpgFolder 的 setter —— 那些
 * setter 由 useFolderScan 产出，而 useFolderScan 又要用这里的 persistFolders，
 * 直接持有会变成循环依赖。回调把解环的责任交给调用方。
 *
 * `lumenRefreshToken` 与 settings 同生命周期（N-12）：设置里改了 lumen-cli
 * 路径之后必须**强制重探**引擎握手，否则 UI 会一直显示改之前的可用性。
 * 用递增令牌而不是布尔量，是因为同一次保存可能需要触发多次重探
 * （连点两次保存），布尔量会把第二次吞掉。
 */
export function useAppSettings(onFoldersLoaded?: (s: AppSettings) => void) {
  const toast = useToast();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const settingsRef = useRef<AppSettings | null>(null);
  settingsRef.current = settings;
  const [lumenRefreshToken, setLumenRefreshToken] = useState(0);

  // Load initial settings and default paths on startup
  useEffect(() => {
    api
      .getSettings()
      .then((s) => {
        settingsRef.current = s;
        setSettings(s);
        onFoldersLoaded?.(s);
      })
      .catch((err) => {
        // Without this the app looks healthy with settings === null, and the
        // "save folder as default" branch never runs (F-04).
        console.error('Failed to load settings:', err);
        toast.error(
          '无法读取本地设置，将使用默认值。\n如果你的默认文件夹没有自动填充，请到「设置」中重新指定。',
        );
      });
    // onFoldersLoaded 由调用方内联（lambda），每次渲染都是新引用；
    // 只在首次加载时跑一次，故刻意不把它列入依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast]);

  /** 设置弹窗保存成功。N-12：顺带强制重探引擎。 */
  const applySettings = useCallback((s: AppSettings) => {
    settingsRef.current = s;
    setSettings(s);
    setLumenRefreshToken((t) => t + 1);
  }, []);

  /** 共享的设置更新与持久化逻辑：同步更新 ref/state 并静默捕获落库异常。 */
  const updateAndPersistSettings = useCallback(
    (updater: (current: AppSettings) => AppSettings, errorMessage: string) => {
      const current = settingsRef.current;
      if (!current) return;
      const next = updater(current);
      settingsRef.current = next;
      setSettings(next);
      api.saveSettings(next).catch((err) => console.error(errorMessage, err));
    },
    [],
  );

  /**
   * 扫描结束后把本次用的目录记为下次默认值，并置顶写入最近文件夹（最多 10 条）。
   *
   * 失败只 `console.error`：扫描本身已经成功，不能因为「记不住默认目录」
   * 就把它报成失败。
   */
  const persistFolders = useCallback(
    (jpg: string, raw: string, sortOrder: SortOrder, includeSubfolders?: boolean, sortDirection?: SortDirection) => {
      updateAndPersistSettings(
        (current) => ({
          ...current,
          defaultJpgFolder: jpg,
          defaultRawFolder: raw,
          sortOrder,
          ...(includeSubfolders !== undefined ? { includeSubfolders } : {}),
          ...(sortDirection !== undefined ? { sortDirection } : {}),
          recentFolders: upsertRecentFolder(current.recentFolders, jpg, raw),
        }),
        'Failed to persist settings:',
      );
    },
    [updateAndPersistSettings],
  );

  /** 切换顶栏「包含子目录」开关后立即持久化到 SQLite。 */
  const persistIncludeSubfolders = useCallback(
    (includeSubfolders: boolean) => {
      updateAndPersistSettings(
        (current) => ({ ...current, includeSubfolders }),
        'Failed to persist includeSubfolders:',
      );
    },
    [updateAndPersistSettings],
  );

  /** 从最近文件夹历史中移除单条记录并持久化。 */
  const removeRecentFolder = useCallback(
    (entry: Pick<RecentFolderEntry, 'jpgFolder' | 'rawFolder'>) => {
      updateAndPersistSettings(
        (current) => ({
          ...current,
          recentFolders: removeRecentFolderEntry(current.recentFolders, entry),
        }),
        'Failed to persist recent folders:',
      );
    },
    [updateAndPersistSettings],
  );

  /** 清空最近文件夹历史并持久化。 */
  const clearRecentFolders = useCallback(() => {
    updateAndPersistSettings(
      (current) => ({
        ...current,
        recentFolders: [],
      }),
      'Failed to clear recent folders:',
    );
  }, [updateAndPersistSettings]);

  /** 切换排序键/升降序时立即持久化，不改目录与最近文件夹。 */
  const persistSortPreference = useCallback(
    (sortOrder: SortOrder, sortDirection: SortDirection) => {
      updateAndPersistSettings(
        (current) => ({ ...current, sortOrder, sortDirection }),
        'Failed to persist sort preference:',
      );
    },
    [updateAndPersistSettings],
  );

  /** 切换快捷键方案后立即持久化，失败时回滚并给出用户可见错误提示。 */
  const persistShortcutPreset = useCallback(
    (shortcutPreset: ShortcutPreset) => {
      const current = settingsRef.current;
      if (!current || current.shortcutPreset === shortcutPreset) return;
      const next: AppSettings = { ...current, shortcutPreset };
      settingsRef.current = next;
      setSettings(next);
      api.saveSettings(next).catch((err) => {
        console.error('Failed to persist shortcutPreset:', err);
        if (settingsRef.current === next) {
          settingsRef.current = current;
          setSettings(current);
        }
        toast.error('保存快捷键方案失败，已恢复原方案。请稍后重试或到「设置」中重新保存。');
      });
    },
    [toast],
  );

  return {
    settings,
    recentFolders: settings?.recentFolders ?? [],
    applySettings,
    persistFolders,
    persistIncludeSubfolders,
    persistSortPreference,
    persistShortcutPreset,
    removeRecentFolder,
    clearRecentFolders,
    lumenRefreshToken,
  };
}