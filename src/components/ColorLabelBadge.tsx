import React from 'react';
import type { ColorLabel } from '../types';
import { LABEL_FILL_CLASS, LABEL_SHAPES, type LabelShape } from '../utils/labels';

export type ColorLabelBadgeSize = 'xs' | 'sm' | 'md';

export interface ColorLabelBadgeProps {
  /** 规范色标值（Red / Yellow / Green / Blue / Purple）。 */
  label: ColorLabel;
  /**
   * 尺寸档位：
   * - `xs` (10px)：冲突弹窗等紧凑文本旁
   * - `sm` (12px)：缩略图宫格左上角覆盖层
   * - `md` (14px)：底栏 24px 命中盒内的色标按钮
   */
  size?: ColorLabelBadgeSize;
  /**
   * 可访问名称。提供时外层包 `role="img"` 供读屏播报（用于缩略图角标）；
   * 省略时直接输出 `aria-hidden="true"` 的纯装饰 SVG（用于已有 `aria-label` 的按钮或带文字的场景）。
   */
  ariaLabel?: string;
  /** 原生悬浮提示（仅在提供 `ariaLabel` 时挂在外层容器上）。 */
  title?: string;
  className?: string;
}

const SIZE_CLASS: Record<ColorLabelBadgeSize, string> = {
  xs: 'w-2.5 h-2.5',
  sm: 'w-3 h-3',
  md: 'w-3.5 h-3.5',
};

const SHAPE_STROKE_PROPS = {
  stroke: 'rgba(0, 0, 0, 0.75)',
  strokeWidth: 2.4,
  strokeLinejoin: 'round' as const,
  paintOrder: 'stroke fill',
};

function renderShape(shape: LabelShape, fillClass: string): React.ReactNode {
  switch (shape) {
    case 'circle':
      return <circle cx="8" cy="8" r="5.2" className={fillClass} {...SHAPE_STROKE_PROPS} />;
    case 'triangle':
      return (
        <polygon
          points="8,2.2 13.8,12.8 2.2,12.8"
          className={fillClass}
          {...SHAPE_STROKE_PROPS}
        />
      );
    case 'square':
      return (
        <rect
          x="3.2"
          y="3.2"
          width="9.6"
          height="9.6"
          rx="1.2"
          className={fillClass}
          {...SHAPE_STROKE_PROPS}
        />
      );
    case 'diamond':
      return (
        <polygon
          points="8,1.8 14.2,8 8,14.2 1.8,8"
          className={fillClass}
          {...SHAPE_STROKE_PROPS}
        />
      );
    case 'star':
      return (
        <polygon
          points="8,1.9 9.65,6.03 14.09,6.32 10.66,9.17 11.76,13.48 8,11.1 4.24,13.48 5.34,9.17 1.91,6.32 6.35,6.03"
          className={fillClass}
          {...SHAPE_STROKE_PROPS}
        />
      );
  }
}

/**
 * 共享照片色标徽章：用「颜色 + 几何形状」双重编码表达五色色标（WCAG 2.2 SC 1.4.1 / G111），
 * 并通过深色外描边与阴影在深色底栏与亮部照片上均保持 >= 3:1 非文本对比度（SC 1.4.11）。
 */
export const ColorLabelBadge: React.FC<ColorLabelBadgeProps> = ({
  label,
  size = 'sm',
  ariaLabel,
  title,
  className = '',
}) => {
  const shape = LABEL_SHAPES[label];
  const fillClass = LABEL_FILL_CLASS[label];

  const svg = (
    <svg
      viewBox="0 0 16 16"
      className={`color-label-badge block shrink-0 overflow-visible drop-shadow-[0_1px_1px_rgba(0,0,0,0.65)] ${SIZE_CLASS[size]} ${ariaLabel ? '' : className}`.trim()}
      aria-hidden="true"
      focusable="false"
      data-label={label}
      data-label-shape={shape}
    >
      {renderShape(shape, fillClass)}
    </svg>
  );

  if (ariaLabel) {
    return (
      <span
        role="img"
        aria-label={ariaLabel}
        title={title}
        className={`inline-flex items-center justify-center shrink-0 ${className}`.trim()}
      >
        {svg}
      </span>
    );
  }

  return svg;
};
