import React from 'react';

/**
 * 按住查看原片的顶部状态横幅（单图 / 前后对照共用）。
 *
 * 文案与输入方式解耦（兼容按住 V 键与按住底栏「看原片」按钮），
 * 且刻意保持静态、不加闪烁/脉冲动效（保留 F-20 规则）。
 */
export const HoldOriginalBanner: React.FC = () => (
  <div
    role="status"
    className="absolute top-4 left-1/2 -translate-x-1/2 z-20 bg-background-base/90 backdrop-blur-md px-3.5 py-1.5 rounded-md text-xs font-semibold text-amber-300 border border-amber-500/40 flex items-center gap-2 pointer-events-none"
  >
    <span>正在查看原片（松开恢复）</span>
  </div>
);
