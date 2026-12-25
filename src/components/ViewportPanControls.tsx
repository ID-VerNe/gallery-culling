/**
 * 视口方向平移按钮组（WCAG 2.2 SC 2.5.7 / G219）。
 *
 * 为无法长按拖拽的单指针用户（轨迹球、头控、触控轻点等）提供与键盘方向键
 * 同口径的离散平移控件。四个原生 `<button type="button">` 直接转发至共享的
 * `panBy` 动作，由各 hook 统一执行夹紧与惯性取消。
 *
 * 两种落位形态：
 * - `inline`：嵌入双栏顶部 `ViewportZoomBar`，适应态下禁用；
 * - `overlay`：单图 `PreviewViewport` 放大后浮于右下角，不挤占底栏 36px 宽度预算。
 */
import React from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide-react';
import { PAN_STEP } from '../utils/viewportZoom';

export interface ViewportPanControlsProps {
  /** 当前视口是否可平移；为 false 时四个方向按钮全部禁用。 */
  canPan: boolean;
  /** 程序化平移回调（与键盘方向键共用 `useZoomPan.panBy` / `useDualZoomPan.panBy`）。 */
  onPanBy: (dx: number, dy: number) => void;
  /** 单次点击平移步长（px），默认与键盘方向键一致（80px）。 */
  step?: number;
  /** 呈现形态：`inline`（顶部缩放条内联）或 `overlay`（单图视口右下角浮层）。 */
  variant?: 'inline' | 'overlay';
  className?: string;
}

export const ViewportPanControls: React.FC<ViewportPanControlsProps> = ({
  canPan,
  onPanBy,
  step = PAN_STEP,
  variant = 'inline',
  className = '',
}) => {
  const isOverlay = variant === 'overlay';
  const containerClass = isOverlay
    ? `absolute bottom-3 right-3 z-20 pointer-events-auto flex items-center gap-0.5 bg-background-base/85 backdrop-blur-md border border-border-default rounded-md p-1 shadow-sm ${className}`
    : `flex items-center gap-0.5 border-l border-white/10 pl-0.5 ml-0.5 ${className}`;

  const buttonClass =
    'focus-ring tap-target p-1 text-white/70 hover:text-white hover:bg-white/15 rounded active:scale-[0.96] press disabled:opacity-40 disabled:cursor-not-allowed';

  return (
    <div
      role="group"
      aria-label="平移照片"
      onDoubleClick={(e) => e.stopPropagation()}
      className={containerClass}
    >
      <button
        type="button"
        onClick={() => onPanBy(step, 0)}
        disabled={!canPan}
        className={buttonClass}
        title="向左平移 (←)"
        aria-label="向左平移"
      >
        <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={() => onPanBy(0, step)}
        disabled={!canPan}
        className={buttonClass}
        title="向上平移 (↑)"
        aria-label="向上平移"
      >
        <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={() => onPanBy(0, -step)}
        disabled={!canPan}
        className={buttonClass}
        title="向下平移 (↓)"
        aria-label="向下平移"
      >
        <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={() => onPanBy(-step, 0)}
        disabled={!canPan}
        className={buttonClass}
        title="向右平移 (→)"
        aria-label="向右平移"
      >
        <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>
  );
};
