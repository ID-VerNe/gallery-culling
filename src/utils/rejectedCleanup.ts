import type { PhotoGroupInfo } from '../types';
import { normalizeFilePath } from './pathNormalize';

export interface RejectedCleanupSummary {
  groupCount: number;
  jpgCount: number;
  rawCount: number;
  editedCount: number;
  sidecarCount: number;
  estimatedBytes: number;
}

/**
 * 替换文件路径的扩展名（保留原始路径分隔符，避免误改父目录名里的点号）。
 */
export function replaceExtension(filePath: string, newExt: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const lastDot = filePath.lastIndexOf('.');
  if (lastDot > lastSlash + 1) {
    return `${filePath.slice(0, lastDot)}.${newExt}`;
  }
  return `${filePath}.${newExt}`;
}

/** 筛选出全部已标记为淘汰（`flag === 'reject'`）的照片组。 */
export function getRejectedGroups(groups: readonly PhotoGroupInfo[]): PhotoGroupInfo[] {
  return groups.filter((g) => g.flag === 'reject');
}

/** 统计淘汰组的 JPG、RAW、精修文件、已知旁车数量与预计可回收体积。 */
export function summarizeRejectedGroups(
  rejectedGroups: readonly PhotoGroupInfo[],
): RejectedCleanupSummary {
  let jpgCount = 0;
  let rawCount = 0;
  let editedCount = 0;
  let sidecarCount = 0;
  let estimatedBytes = 0;

  for (const g of rejectedGroups) {
    if (g.jpg) {
      jpgCount += 1;
      estimatedBytes += g.jpg.size;
    }
    if (g.raw) {
      rawCount += 1;
      estimatedBytes += g.raw.size;
    }
    if (g.edited) {
      editedCount += 1;
      estimatedBytes += g.edited.size;
    }
    if (g.hasXmp) {
      sidecarCount += 1;
    }
    // `.acr` 旁车仅属于非 RAW 宿主（与 src-tauri/src/xmp.rs 规则一致）。
    if (g.hasAcr && g.jpg) {
      sidecarCount += 1;
    }
  }

  return {
    groupCount: rejectedGroups.length,
    jpgCount,
    rawCount,
    editedCount,
    sidecarCount,
    estimatedBytes,
  };
}

/**
 * 将单个淘汰照片组展开为待清理文件路径（JPG / RAW / 精修 / 已知 `.xmp` 与非 RAW `.acr`）。
 *
 * 后端 `expand_cleanup_paths` 也会在磁盘上补齐现存 `.xmp`/`.acr` 旁车并去重，
 * 保证即便内存状态尚未刷新也不会留下孤立旁车。
 */
export function expandGroupCleanupPaths(group: PhotoGroupInfo): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const push = (p: string | undefined) => {
    if (!p) return;
    const key = normalizeFilePath(p);
    if (!seen.has(key)) {
      seen.add(key);
      paths.push(p);
    }
  };

  push(group.jpg?.path);
  push(group.raw?.path);
  push(group.edited?.path);

  if (group.hasXmp) {
    const primary = group.raw?.path ?? group.jpg?.path;
    push(primary ? replaceExtension(primary, 'xmp') : undefined);
  }
  if (group.hasAcr && group.jpg?.path) {
    push(replaceExtension(group.jpg.path, 'acr'));
  }

  return paths;
}

/** 汇总所有淘汰组的去重文件路径列表，用于调用后端清理命令。 */
export function collectCleanupPaths(rejectedGroups: readonly PhotoGroupInfo[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();

  for (const group of rejectedGroups) {
    for (const p of expandGroupCleanupPaths(group)) {
      const key = normalizeFilePath(p);
      if (!seen.has(key)) {
        seen.add(key);
        paths.push(p);
      }
    }
  }

  return paths;
}

/**
 * 列出一个照片组关联的所有可能路径（媒体文件 + 对应 `.xmp` + 非 RAW `.acr`），
 * 用于部分失败时判断该组是否受到影响。
 */
function allPossibleGroupKeys(group: PhotoGroupInfo): string[] {
  const keys: string[] = [];
  const addMedia = (p: string | undefined, isRaw: boolean) => {
    if (!p) return;
    keys.push(normalizeFilePath(p));
    keys.push(normalizeFilePath(replaceExtension(p, 'xmp')));
    if (!isRaw) {
      keys.push(normalizeFilePath(replaceExtension(p, 'acr')));
    }
  };
  addMedia(group.jpg?.path, false);
  addMedia(group.raw?.path, true);
  addMedia(group.edited?.path, false);
  return keys;
}

/**
 * 按后端返回的失败路径，把淘汰组拆分为「已完全清理」与「存在失败、需保留在画廊中」。
 *
 * 只要某组内的任意文件（含磁盘上展开出的旁车）清理失败，该组就必须留在画廊状态里，
 * 绝不让用户失去对残留文件的追踪。
 */
export function partitionCleanedGroups(
  rejectedGroups: readonly PhotoGroupInfo[],
  failedPaths: readonly string[],
): { cleanedGroupIds: string[]; failedGroupIds: string[] } {
  const failedSet = new Set(failedPaths.map(normalizeFilePath));
  const cleanedGroupIds: string[] = [];
  const failedGroupIds: string[] = [];

  for (const group of rejectedGroups) {
    const hasFailure = allPossibleGroupKeys(group).some((key) => failedSet.has(key));
    if (hasFailure) {
      failedGroupIds.push(group.id);
    } else {
      cleanedGroupIds.push(group.id);
    }
  }

  return { cleanedGroupIds, failedGroupIds };
}

/** 将字节数格式化为可读的体积文案（如 `1.14 GB`、`24.5 MB`）。 */
export function formatCleanupSize(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(value)} B`;
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}
