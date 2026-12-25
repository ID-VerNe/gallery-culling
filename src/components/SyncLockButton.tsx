import React from 'react';
import { Link, Unlink } from 'lucide-react';

export interface SyncLockButtonProps {
  sync: boolean;
  onToggle: () => void;
  title?: string;
  ariaLabel?: string;
}

const DEFAULT_TITLE =
  '开启后双图同步缩放和平移；关闭后滚轮/拖拽/± 只作用于聚焦窗格';

/**
 * 双栏视口共用的缩放联动开关。
 *
 * 统一文案（联动同步 / 独立缩放）、高对比激活态（bg-white text-black shadow-sm）
 * 与 aria-pressed 语义，确保双图对比与前后对照保持一致的肌肉记忆。
 */
export const SyncLockButton: React.FC<SyncLockButtonProps> = ({
  sync,
  onToggle,
  title = DEFAULT_TITLE,
  ariaLabel = '切换双图联动同步缩放',
}) => (
  <button
    type="button"
    onClick={onToggle}
    className={`focus-ring flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium active:scale-[0.96] press ${
      sync
        ? 'bg-white text-black shadow-sm'
        : 'bg-background-surface-hover text-white/70 hover:text-white hover:bg-white/10'
    }`}
    title={title}
    aria-label={ariaLabel}
    aria-pressed={sync}
  >
    {sync ? (
      <Link className="w-3 h-3" aria-hidden="true" />
    ) : (
      <Unlink className="w-3 h-3" aria-hidden="true" />
    )}
    <span className="pb-[1px] whitespace-nowrap">
      {sync ? '联动同步' : '独立缩放'}
    </span>
  </button>
);
