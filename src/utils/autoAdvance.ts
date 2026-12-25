import type { AppSettings } from '../types';

/**
 * 自动前进的默认值：关闭（`false`）。
 *
 * 与 Rust 侧 `AppSettings::default().auto_advance = false` 同一口径：
 * settings 表缺 `auto_advance` 键或设置尚未读回时均按关闭处理，避免既有用户
 * 在未主动开启前遇到意外跳图。
 */
export const DEFAULT_AUTO_ADVANCE = false;

/** 读取「打分/标记后自动下一张」是否生效；缺键按默认关闭。 */
export function isAutoAdvanceEnabled(settings: AppSettings | null): boolean {
  return settings?.autoAdvance ?? DEFAULT_AUTO_ADVANCE;
}
