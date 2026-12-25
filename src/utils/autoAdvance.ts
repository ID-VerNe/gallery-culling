import type { AppSettings } from '../types';

/**
 * 自动前进的默认值：缺省关闭。
 *
 * 与 Rust 侧 `AppSettings::default().auto_advance = false` 同一口径：
 * settings 表缺 `auto_advance` 键或设置尚未读回时均按关闭处理，
 * 只有用户显式开启并保存为 `true` 才启用自动前进。
 */
export const DEFAULT_AUTO_ADVANCE = false;

/** 读取「自动前进」是否开启；缺键或设置尚未加载时按默认关闭。 */
export function isAutoAdvanceEnabled(settings: AppSettings | null): boolean {
  return settings?.autoAdvance ?? DEFAULT_AUTO_ADVANCE;
}
