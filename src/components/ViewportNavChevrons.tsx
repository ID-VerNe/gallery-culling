import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export interface ViewportNavChevronsProps {
  onPrev?: () => void;
  onNext?: () => void;
}

/**
 * 三视口（单图 / 双图对比 / 前后对照）共用的左右翻页覆盖层按钮。
 *
 * 仅当宿主传入对应回调时渲染；按钮样式高对比、自带 backdrop-blur，
 * 在任意亮暗照片边缘都清晰可见。
 */
export const ViewportNavChevrons: React.FC<ViewportNavChevronsProps> = ({
  onPrev,
  onNext,
}) => (
  <>
    {onPrev && (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onPrev();
        }}
        className="focus-ring absolute left-3 top-1/2 -translate-y-1/2 p-3 z-20 bg-background-base/70 hover:ring-1 hover:ring-white/25 active:scale-[0.96] text-white rounded-full press backdrop-blur-sm pointer-events-auto"
        title="上一张 (A)"
        aria-label="上一张照片（快捷键 A）"
      >
        <ChevronLeft className="w-6 h-6" aria-hidden="true" />
      </button>
    )}
    {onNext && (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onNext();
        }}
        className="focus-ring absolute right-3 top-1/2 -translate-y-1/2 p-3 z-20 bg-background-base/70 hover:ring-1 hover:ring-white/25 active:scale-[0.96] text-white rounded-full press backdrop-blur-sm pointer-events-auto"
        title="下一张 (D)"
        aria-label="下一张照片（快捷键 D）"
      >
        <ChevronRight className="w-6 h-6" aria-hidden="true" />
      </button>
    )}
  </>
);
