import React from 'react';

export interface ViewportHeaderBarProps {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  actions: React.ReactNode;
}

/**
 * 双栏视口（SplitCompareViewport / BeforeAfterViewport）共用的 36px 顶部控制条。
 *
 * 统一高度、底色、描边、内边距与左右对齐契约，避免两类对照视图的顶部条
 * 各自演进产生视觉与布局漂移。
 */
export const ViewportHeaderBar: React.FC<ViewportHeaderBarProps> = ({
  icon,
  title,
  subtitle,
  actions,
}) => (
  <div className="h-9 bg-background-base border-b border-border-default flex items-center justify-between gap-2 px-3 text-xs text-white/80 select-none shrink-0">
    <div className="flex items-center gap-2 font-medium min-w-0">
      {icon}
      <span className="whitespace-nowrap">{title}</span>
      {subtitle && (
        <span className="text-[11px] text-white/60 truncate hidden lg:inline">
          {subtitle}
        </span>
      )}
    </div>

    <div className="flex items-center gap-2 shrink-0">{actions}</div>
  </div>
);
