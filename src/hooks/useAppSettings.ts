import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../services/api';
import { useToast } from '../components/Toast';
import type { AppSettings, RecentFolderEntry, SortOrder } from '../types';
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

  /**
   * 扫描结束后把本次用的目录记为下次默认值，并置顶写入最近文件夹（最多 10 条）。
   *
   * 失败只 `console.error`：扫描本身已经成功，不能因为「记不住默认目录」
   * 就把它报成失败。
   */
  const persistFolders = useCallback(
    (jpg: string, raw: string, sortOrder: SortOrder, includeSubfolders?: boolean) => {
      const current = settingsRef.current;
      if (!current) return;
      const next: AppSettings = {
        ...current,
        defaultJpgFolder: jpg,
        defaultRawFolder: raw,
        sortOrder,
        ...(includeSubfolders !== undefined ? { includeSubfolders } : {}),
        recentFolders: upsertRecentFolder(current.recentFolders, jpg, raw),
      };
      settingsRef.current = next;
      setSettings(next);
      api
        .saveSettings(next)
        .catch((err) => console.error('Failed to persist settings:', err));
    },
    [],
  );

  /**
   * 切换并持久化「自动前进」偏好。
   *
   * 乐观更新本地设置，保证底栏状态立即反映，同时写入 SQLite 以便重启后保持；
   * 写入失败时回滚本地状态并弹出错误提示，避免界面与磁盘长期漂移。
   */
  const toggleAutoAdvance = useCallback(async () => {
    const prev = settingsRef.current;
    if (!prev) return;
    const next: AppSettings = { ...prev, autoAdvance: !(prev.autoAdvance ?? false) };
    settingsRef.current = next;
    setSettings(next);
    try {
      await api.saveSettings(next);
    } catch (err) {
      console.error('Failed to persist autoAdvance:', err);
      settingsRef.current = prev;
      setSettings(prev);
      toast.error(`保存自动前进设置失败：${String(err)}`);
    }
  }, [toast]);

  /** 切换顶栏「包含子目录」开关后立即持久化到 SQLite。 */
  const persistIncludeSubfolders = useCallback(
    (includeSubfolders: boolean) => {
      const current = settingsRef.current;
      if (!current) return;
      const next: AppSettings = { ...current, includeSubfolders };
      settingsRef.current = next;
      setSettings(next);
      api
        .saveSettings(next)
        .catch((err) => console.error('Failed to persist includeSubfolders:', err));
    },
    [],
  );

  /** 从最近文件夹历史中移除单条记录并持久化。 */
  const removeRecentFolder = useCallback(
    (entry: Pick<RecentFolderEntry, 'jpgFolder' | 'rawFolder'>) => {
      const current = settingsRef.current;
      if (!current) return;
      const next: AppSettings = {
        ...current,
        recentFolders: removeRecentFolderEntry(current.recentFolders, entry),
      };
      settingsRef.current = next;
      setSettings(next);
      api
        .saveSettings(next)
        .catch((err) => console.error('Failed to persist recent folders:', err));
    },
    [],
  );

  /** 清空最近文件夹历史并持久化。 */
  const clearRecentFolders = useCallback(() => {
    const current = settingsRef.current;
    if (!current) return;
    const next: AppSettings = {
      ...current,
      recentFolders: [],
    };
    settingsRef.current = next;
    setSettings(next);
    api
      .saveSettings(next)
      .catch((err) => console.error('Failed to clear recent folders:', err));
  }, []);

  return {
    settings,
    recentFolders: settings?.recentFolders ?? [],
    applySettings,
    persistFolders,
    toggleAutoAdvance,
    persistIncludeSubfolders,
    removeRecentFolder,
    clearRecentFolders,
    lumenRefreshToken,
  };
}