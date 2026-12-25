import React from 'react';

export type StatusPoliteness = 'polite' | 'assertive';

export interface StatusRegionProps extends React.HTMLAttributes<HTMLElement> {
  /**
   * 播报优先级：
   * - `polite` → `role="status"` + `aria-live="polite"`（常规状态更新）
   * - `assertive` → `role="alert"` + `aria-live="assertive"`（需要立即知晓的错误或警告）
   */
  politeness?: StatusPoliteness;
  /** 是否整块重播（默认 `true`，单条状态文案适用；列表型可传 `false`）。 */
  atomic?: boolean;
  /** 容器标签（默认 `div`，行内读数可用 `span`）。 */
  as?: 'div' | 'span' | 'p';
  children?: React.ReactNode;
}

/**
 * 持久挂载的 ARIA live region（WCAG 2.2 SC 4.1.3）。
 *
 * NVDA / JAWS / VoiceOver 会忽略「与文本同时挂载」的 live region，
 * 因此本组件在 `children` 为空时也必须留在 DOM 中，等状态文本填入后再由
 * 辅助技术自动播报，且不抢占键盘焦点。
 */
export const StatusRegion: React.FC<StatusRegionProps> = ({
  politeness = 'polite',
  atomic = true,
  as = 'div',
  children,
  ...rest
}) => {
  const Tag = as;
  const role = politeness === 'assertive' ? 'alert' : 'status';

  return (
    <Tag
      role={role}
      aria-live={politeness}
      aria-atomic={atomic ? 'true' : 'false'}
      {...rest}
    >
      {children}
    </Tag>
  );
};
