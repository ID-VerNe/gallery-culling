import React from 'react';
import { AlertTriangle, CheckCircle2, Info, RotateCcw } from 'lucide-react';

export interface BatchOutcomeFailureItem {
  /** 主标识（路径或文件名）。 */
  label: string;
  /** 失败原因。 */
  reason: string;
  /** 可选完整路径，悬停查看。 */
  title?: string;
}

export interface BatchOutcomePanelProps {
  /**
   * 批量写入终态：
   * - `failed` → `role="alert"`（琥珀色警示 + 可折叠失败明细 + 可选重试按钮）；
   * - `cancelled` → `role="status"`（中性取消摘要）；
   * - `succeeded` → `role="status"`（绿色成功摘要）。
   */
  variant: 'succeeded' | 'cancelled' | 'failed';
  /** 面向用户的主摘要文案。 */
  summary: string;
  /** 失败明细列表（`variant === 'failed'` 时展示可折叠列表）。 */
  failures?: BatchOutcomeFailureItem[];
  /** 可选重试失败项回调（仅在 `variant === 'failed'` 且存在失败项时渲染）。 */
  onRetryFailed?: () => void;
  /** 自定义重试按钮文案；缺省为「重试失败的 N 张」。 */
  retryLabel?: string;
  /** 禁用重试按钮（写入进行中或被任务互斥阻塞）。 */
  retryDisabled?: boolean;
  /** 重试按钮 ref（供弹窗焦点路由使用）。 */
  retryButtonRef?: React.Ref<HTMLButtonElement>;
  /** 失败区块的可选无障碍名称。 */
  failureSectionLabel?: string;
}

/**
 * 批量写盘弹窗共用的三态结果反馈面板（`MetadataEditorModal` 与 `LrcatDialog` 共用）。
 *
 * 语义分工：部分/全部失败使用 `role="alert"`（绝不伪装成功），取消与成功使用 `role="status"`。
 */
export const BatchOutcomePanel: React.FC<BatchOutcomePanelProps> = ({
  variant,
  summary,
  failures = [],
  onRetryFailed,
  retryLabel,
  retryDisabled = false,
  retryButtonRef,
  failureSectionLabel,
}) => {
  if (variant === 'failed') {
    const count = failures.length;
    return (
      <div
        className="p-3 bg-amber-950/40 border border-amber-800/50 rounded-xl flex items-start gap-2 text-amber-200 select-text"
        role="alert"
        aria-label={failureSectionLabel}
      >
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="flex-1 min-w-0 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs">{summary}</span>
            {onRetryFailed && count > 0 && (
              <button
                ref={retryButtonRef}
                type="button"
                onClick={onRetryFailed}
                disabled={retryDisabled}
                className="focus-ring shrink-0 flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/15 active:scale-[0.96] text-amber-100 text-[11px] font-medium disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                <span>{retryLabel ?? `重试失败的 ${count} 张`}</span>
              </button>
            )}
          </div>
          {count > 0 && (
            <details open={count <= 3} className="group">
              <summary className="focus-ring cursor-pointer text-[11px] text-amber-200/90 hover:text-amber-100 select-none">
                查看全部 {count} 条失败原因
              </summary>
              <ul className="mt-1.5 flex flex-col gap-1 max-h-40 overflow-y-auto pr-1">
                {failures.map((item, index) => (
                  <li
                    key={`${index}-${item.label}`}
                    className="text-[11px] font-mono break-all text-amber-200/80"
                    title={item.title}
                  >
                    {item.label}（{item.reason}）
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </div>
    );
  }

  if (variant === 'cancelled') {
    return (
      <div
        className="flex items-center gap-2 text-white/80 bg-white/5 border border-white/15 p-3 rounded-xl select-text"
        role="status"
      >
        <Info className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span className="text-xs">{summary}</span>
      </div>
    );
  }

  return (
    <div
      className="flex items-center gap-2 text-emerald-300 bg-emerald-950/40 border border-emerald-800/50 p-3 rounded-xl select-text"
      role="status"
    >
      <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="text-xs">{summary}</span>
    </div>
  );
};
