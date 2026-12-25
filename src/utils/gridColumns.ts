/**
 * 宫格列数（3 列 / 4 列）的本地持久化辅助函数。
 *
 * 刻意存 `localStorage` 而非 Rust 侧 `AppSettings`：
 * - 设置弹窗保存会整包覆写 `AppSettings`，额外 UI 偏好字段有被覆盖的风险；
 * - 异步 IPC 回填会延迟首帧列数渲染，造成首屏 3→4 跳动；
 * - 损坏或缺失条目安全回落到默认值 3，永不抛出。
 */

export type GridColumns = 3 | 4;

export const GRID_COLUMNS_KEY = 'gc:grid:columns';

export const DEFAULT_GRID_COLUMNS: GridColumns = 3;

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** 读取已保存的宫格列数；缺失、损坏或存储不可用时安全回落为 3。 */
export function readGridColumns(storage?: Storage | null): GridColumns {
  const target = resolveStorage(storage);
  if (!target) return DEFAULT_GRID_COLUMNS;
  try {
    const raw = target.getItem(GRID_COLUMNS_KEY);
    if (raw === '4') return 4;
    if (raw === '3') return 3;
    return DEFAULT_GRID_COLUMNS;
  } catch {
    return DEFAULT_GRID_COLUMNS;
  }
}

/** 写入宫格列数；存储不可用或配额满时静默忽略，不阻塞交互。 */
export function writeGridColumns(
  columns: GridColumns,
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(GRID_COLUMNS_KEY, String(columns));
  } catch {
    // 忽略配额不足 / 隐私模式等存储异常
  }
}
