import type { RecentFolderEntry } from '../types';
import { folderDisplayName } from './folderDetection';
import { isSameDir } from './pathNormalize';

export const MAX_RECENT_FOLDERS = 10;

/**
 * 判断两条最近文件夹记录是否指向同一对 JPG / RAW 目录（Windows 大小写与斜杠不敏感）。
 */
export function isSameRecentFolder(
  a: Pick<RecentFolderEntry, 'jpgFolder' | 'rawFolder'>,
  b: Pick<RecentFolderEntry, 'jpgFolder' | 'rawFolder'>,
): boolean {
  return isSameDir(a.jpgFolder, b.jpgFolder) && isSameDir(a.rawFolder, b.rawFolder);
}

/**
 * 将本次扫描的目录对置顶写入最近文件夹列表：
 * - 忽略空的 jpgFolder；
 * - 按 Windows 路径大小写/斜杠不敏感去重；
 * - 截断保留最多 10 条。
 */
export function upsertRecentFolder(
  existing: readonly RecentFolderEntry[] | undefined,
  jpgFolder: string,
  rawFolder: string,
  now: number = Date.now(),
): RecentFolderEntry[] {
  const jpg = jpgFolder.trim();
  const raw = rawFolder.trim();
  const list = existing ? [...existing] : [];
  if (!jpg) return list;

  const entry: RecentFolderEntry = {
    jpgFolder: jpg,
    rawFolder: raw,
    label: folderDisplayName(jpg),
    lastOpenedAt: now,
  };

  const deduped = list.filter((item) => !isSameRecentFolder(item, entry));
  return [entry, ...deduped].slice(0, MAX_RECENT_FOLDERS);
}

/**
 * 从最近文件夹列表中移除指定目录对。
 */
export function removeRecentFolderEntry(
  existing: readonly RecentFolderEntry[] | undefined,
  target: Pick<RecentFolderEntry, 'jpgFolder' | 'rawFolder'>,
): RecentFolderEntry[] {
  if (!existing?.length) return [];
  return existing.filter((item) => !isSameRecentFolder(item, target));
}
