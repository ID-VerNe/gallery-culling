import React, { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Trash2 } from 'lucide-react';
import type { CleanupMode, CleanupOutcome, PhotoGroupInfo } from '../types';
import { api } from '../services/api';
import { useActivity, useTaskMutex } from '../hooks/useTaskMutex';
import {
  collectCleanupPaths,
  formatCleanupSize,
  getRejectedGroups,
  partitionCleanedGroups,
  summarizeRejectedGroups,
} from '../utils/rejectedCleanup';
import { Modal } from './Modal';

export interface RejectedCleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  groups: PhotoGroupInfo[];
  onGroupsCleaned: (removedGroupIds: string[]) => void;
  onError?: (message: string) => void;
}

interface CleanupResultBanner {
  mode: CleanupMode;
  cleanedGroups: number;
  keptGroups: number;
  excludedEditedCount: number;
  outcome: CleanupOutcome;
}

const MODE_OPTIONS: readonly {
  value: CleanupMode;
  title: string;
  description: string;
}[] = [
  {
    value: 'trash',
    title: '移至回收站',
    description: '将配对的 JPG、RAW 与 XMP/ACR 旁车移入系统回收站，可在系统中还原。',
  },
  {
    value: 'quarantine',
    title: '移至 _Rejected 子目录',
    description: '在原目录旁创建 _Rejected 文件夹并移入配对文件，便于再次复核。',
  },
];

export const RejectedCleanupModal: React.FC<RejectedCleanupModalProps> = ({
  isOpen,
  onClose,
  groups,
  onGroupsCleaned,
  onError,
}) => {
  const blockReasonId = useId();
  const includeEditedId = useId();
  const [mode, setMode] = useState<CleanupMode>('trash');
  const [includeEdited, setIncludeEdited] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<CleanupResultBanner | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const mutex = useTaskMutex();
  useActivity('cleanup', isRunning);
  // 运行期间自身占用 cleanup 锁，不应显示「被其它任务阻塞」提示。
  const blockedReason = isRunning ? null : mutex.blockReason('cleanup');

  // 每次重新打开时重置上次执行结果，并恢复「默认排除精修成果」的安全初值。
  useEffect(() => {
    if (isOpen) {
      setIncludeEdited(false);
      setResult(null);
      setRunError(null);
    }
  }, [isOpen]);

  const rejectedGroups = useMemo(() => getRejectedGroups(groups), [groups]);
  const summary = useMemo(
    () => summarizeRejectedGroups(rejectedGroups, { includeEdited }),
    [rejectedGroups, includeEdited],
  );
  const targetPaths = useMemo(
    () => collectCleanupPaths(rejectedGroups, { includeEdited }),
    [rejectedGroups, includeEdited],
  );

  const summaryParts = useMemo(() => {
    const parts = [
      `${summary.groupCount} 组淘汰照片`,
      `${summary.jpgCount} JPG`,
      `${summary.rawCount} RAW`,
    ];
    if (summary.editedCount > 0) {
      parts.push(
        includeEdited
          ? `含 ${summary.editedCount} 精修`
          : `已排除 ${summary.editedCount} 精修`,
      );
    }
    parts.push(`${summary.sidecarCount} XMP/ACR 旁车`);
    parts.push(`约 ${formatCleanupSize(summary.estimatedBytes)}`);
    return parts.join(' · ');
  }, [summary, includeEdited]);

  const canConfirm =
    !isRunning && rejectedGroups.length > 0 && targetPaths.length > 0 && !blockedReason;

  const handleConfirm = async () => {
    if (!canConfirm) return;

    const targetGroups = rejectedGroups;
    const scopeOptions = { includeEdited };
    const filePaths = collectCleanupPaths(targetGroups, scopeOptions);
    const excludedEditedCount = includeEdited ? 0 : summary.editedCount;
    setIsRunning(true);
    setResult(null);
    setRunError(null);

    try {
      const outcome =
        mode === 'trash'
          ? await api.trashPhotos(filePaths)
          : await api.quarantinePhotos(filePaths);

      const failedPaths = outcome.failed.map((f) => f.path);
      const { cleanedGroupIds, failedGroupIds } = partitionCleanedGroups(
        targetGroups,
        failedPaths,
        scopeOptions,
      );

      if (cleanedGroupIds.length > 0) {
        onGroupsCleaned(cleanedGroupIds);
      }

      setResult({
        mode,
        cleanedGroups: cleanedGroupIds.length,
        keptGroups: failedGroupIds.length,
        excludedEditedCount,
        outcome,
      });

      if (outcome.failed.length > 0) {
        onError?.(
          `部分淘汰文件清理失败（${outcome.failed.length} 个文件未能处理），相关照片已保留在画廊中。`,
        );
      }
    } catch (e) {
      const msg = `清理淘汰照片失败：${String(e)}`;
      setRunError(msg);
      onError?.(msg);
    } finally {
      setIsRunning(false);
    }
  };

  const actionLabel = isRunning
    ? '清理中…'
    : `确认清理 (${rejectedGroups.length} 组)`;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="清理淘汰照片"
      maxWidth="max-w-lg"
      disableClose={isRunning}
      icon={<Trash2 className="w-4 h-4 text-rose-400" aria-hidden="true" />}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={isRunning}
            className="focus-ring px-3.5 py-1.5 rounded-md bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white/80 press disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-background-surface-hover"
          >
            {result && rejectedGroups.length === 0 ? '关闭' : '取消'}
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={!canConfirm}
            aria-describedby={blockedReason ? blockReasonId : undefined}
            className="focus-ring flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white active:scale-[0.96] disabled:bg-white/10 disabled:text-white/40 disabled:cursor-not-allowed font-medium transition-transform shadow-sm tabular-nums"
          >
            <span>{actionLabel}</span>
          </button>
        </>
      }
    >
      <p className="text-xs text-white/70 leading-relaxed">
        以下已标记为淘汰的照片及其配对文件将被一并处理。
      </p>

      {/* 汇总条：组数 / JPG / RAW / 旁车 / 体积 */}
      <div className="bg-background-base border border-border-default rounded-lg px-3 py-2.5">
        <p className="text-xs font-medium text-white tabular-nums">{summaryParts}</p>
      </div>

      {/* 精修成果保护提示：存在 group.edited 时强提示默认排除，需手动勾选才会纳入清理 */}
      {summary.editedCount > 0 && (
        <div
          role="note"
          className="p-3 bg-amber-950/40 border border-amber-800/50 rounded-lg flex flex-col gap-2 text-amber-200 text-xs"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span className="leading-snug">
              {includeEdited
                ? `注意：已勾选一并清理 ${summary.editedCount} 个精修成果文件，将随淘汰原片一同移出，请确认不再需要这些精修成品。`
                : `检测到 ${summary.editedCount} 个精修成果文件，默认已排除，不会被清理。`}
            </span>
          </div>
          <label
            htmlFor={includeEditedId}
            className="flex items-center gap-2 pl-6 text-[11px] text-amber-200/90 cursor-pointer select-none"
          >
            <input
              id={includeEditedId}
              type="checkbox"
              checked={includeEdited}
              disabled={isRunning}
              onChange={(e) => setIncludeEdited(e.target.checked)}
              className="focus-ring rounded border-amber-800/50 bg-background-base accent-rose-600 disabled:opacity-40"
            />
            <span>一并清理精修成果（高风险，默认排除）</span>
          </label>
        </div>
      )}

      {/* 处理方式选择 */}
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-white/70">处理方式</span>
        <div role="radiogroup" aria-label="处理方式" className="flex flex-col gap-2">
          {MODE_OPTIONS.map((option) => {
            const selected = mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={isRunning}
                onClick={() => setMode(option.value)}
                className={`focus-ring w-full text-left p-3 rounded-lg border transition-colors flex items-start gap-3 disabled:opacity-60 disabled:cursor-not-allowed ${
                  selected
                    ? 'bg-background-surface-hover border-white/80'
                    : 'bg-background-base border-border-default hover:bg-background-surface'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                    selected
                      ? 'border-white bg-white'
                      : 'border-white/30 bg-background-base'
                  }`}
                >
                  {selected && (
                    <span className="w-1.5 h-1.5 rounded-full bg-background-base" />
                  )}
                </span>
                <div className="flex flex-col gap-0.5 min-w-0">
                  <span className="text-xs font-semibold text-white">
                    {option.title}
                  </span>
                  <span className="text-[11px] leading-snug text-white/60">
                    {option.description}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <p className="text-[11px] text-white/50 leading-snug">
        处理完成后将自动从当前画廊列表中移除，不会永久跳过回收站删除。
      </p>

      {/* 任务互斥提示：常驻渲染，确保 disabled 按钮的阻塞原因对键盘与读屏可见 */}
      {blockedReason && (
        <div
          id={blockReasonId}
          role="status"
          className="p-3 bg-amber-950/40 border border-amber-800/50 rounded-lg flex items-start gap-2 text-amber-200 text-xs"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{blockedReason}</span>
        </div>
      )}

      {/* 异常错误横幅 */}
      {runError && (
        <div
          role="alert"
          className="p-3 bg-amber-950/40 border border-amber-800/50 rounded-lg flex items-start gap-2 text-amber-200 text-xs select-text"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="min-w-0 break-all">{runError}</span>
        </div>
      )}

      {/* 内联结果汇总横幅 */}
      {result && result.outcome.failed.length === 0 && (
        <div
          role="status"
          className="p-3 bg-emerald-950/40 border border-emerald-800/50 rounded-lg flex items-start gap-2 text-emerald-300 text-xs select-text"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="min-w-0 tabular-nums">
            已完成{result.mode === 'trash' ? '回收站清理' : ' _Rejected 隔离'}：移出{' '}
            {result.cleanedGroups} 组照片，成功处理 {result.outcome.succeeded} 个文件
            {result.outcome.skipped > 0 ? `，跳过 ${result.outcome.skipped} 个不存在项` : ''}
            {result.excludedEditedCount > 0
              ? `，已保留 ${result.excludedEditedCount} 个精修成果未动`
              : ''}
            。
          </span>
        </div>
      )}

      {result && result.outcome.failed.length > 0 && (
        <div
          role="alert"
          className="p-3 bg-amber-950/40 border border-amber-800/50 rounded-lg flex flex-col gap-2 text-amber-200 text-xs select-text"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span className="min-w-0 tabular-nums">
              部分清理失败：成功 {result.outcome.succeeded} 个文件
              {result.outcome.skipped > 0 ? `，跳过 ${result.outcome.skipped} 个` : ''}，失败{' '}
              {result.outcome.failed.length} 个。已移除 {result.cleanedGroups} 组，保留{' '}
              {result.keptGroups} 组受影响照片。
            </span>
          </div>
          <ul className="flex flex-col gap-1 max-h-36 overflow-y-auto pl-6 pr-1">
            {result.outcome.failed.map((failure, index) => (
              <li
                key={`${index}-${failure.path}`}
                className="text-[11px] font-mono break-all text-amber-200/80"
              >
                {failure.path}（{failure.reason}）
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
};
