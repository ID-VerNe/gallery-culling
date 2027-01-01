/**
 * FR-11：Lightroom 目录导入的入口与报告。
 *
 * 一个弹窗承担三件事：选文件、说清「能对上多少」、让用户决定要不要覆盖。
 *
 * 三条刻意设计：
 * - **覆盖默认关**。用户在 LR 里标的是一份判断，在本应用里标的也是一份；
 *   默认覆盖等于用旧判断盖掉新判断，且不可逆（没有导入前的快照）。
 * - **写入张数写在按钮上**（「导入 42 张」），勾选覆盖后这个数字会变 ——
 *   让用户在按下之前就知道会影响多少张。
 * - **未匹配列表默认收起但不隐藏入口**。LR 有、当前目录没有的照片很常见
 *   （整库几十万张），默认展开会把真正的信息淹掉；但完全不给入口，用户就
 *   无法回答「我明明在 LR 里标了」。
 */
import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Database } from 'lucide-react';
import { Modal, ModalFooterButton } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { TaskProgressBar } from './TaskProgressBar';
import { BatchOutcomePanel } from './BatchOutcomePanel';
import { useTaskMutex } from '../hooks/useTaskMutex';
import { fileNameOf } from '../utils/pathNormalize';
import { selectLrcatWrites } from '../utils/lrcatMatch';
import type { LrcatPlan } from '../utils/lrcatMatch';
import type { LrcatReadResult } from '../types';
import type { LrcatFailure, LrcatOutcome, LrcatProgress } from '../hooks/useLrcatImport';

interface LrcatDialogProps {
  isOpen: boolean;
  onClose: () => void;
  reading: boolean;
  applying: boolean;
  report: LrcatReadResult | null;
  plan: LrcatPlan | null;
  completedIds?: ReadonlySet<string>;
  outcome?: LrcatOutcome | null;
  progress: LrcatProgress | null;
  failures: LrcatFailure[] | null;
  cancelling: boolean;
  /** Optional in-dialog error message from read/apply failures. */
  error?: string | null;
  onDismissError?: () => void;
  onPick: () => void;
  onApply: (overwrite: boolean) => void;
  onRetryFailed?: () => void;
  onCancel: () => void;
}

/** 报告里的路径只留末两段：完整路径塞进弹窗会挤成一团。 */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/');
}

export const LrcatDialog: React.FC<LrcatDialogProps> = ({
  isOpen,
  onClose,
  reading,
  applying,
  report,
  plan,
  completedIds,
  outcome,
  progress,
  failures,
  cancelling,
  error,
  onDismissError,
  onPick,
  onApply,
  onRetryFailed,
  onCancel,
}) => {
  const [overwrite, setOverwrite] = useState(false);
  const [showUnmatched, setShowUnmatched] = useState(false);
  const [isOverwriteConfirmOpen, setIsOverwriteConfirmOpen] = useState(false);

  const mutex = useTaskMutex();
  const blockedReason = !applying ? mutex.blockReason('batch-write') : null;
  const blockedId = useId();
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  // 关闭弹窗或切换目录报告时一律复位危险开关与展开态，确保「覆盖」默认关。
  useEffect(() => {
    setOverwrite(false);
    setShowUnmatched(false);
    setIsOverwriteConfirmOpen(false);
  }, [isOpen, report]);

  const remainingItems =
    plan && completedIds && completedIds.size > 0
      ? plan.items.filter((item) => !completedIds.has(item.group.id))
      : plan?.items ?? [];

  const writePlan = plan
    ? selectLrcatWrites(remainingItems, overwrite)
    : { writes: [], skipped: 0 };
  const writeCount = writePlan.writes.length;
  const skippedCount = writePlan.skipped;
  const busy = reading || applying;

  // 兼容仅传 `failures` 的调用方：若未传结构化 `outcome` 但有 `failures`，折算为失败态。
  const effectiveOutcome: LrcatOutcome | null =
    outcome ??
    (failures && failures.length > 0
      ? {
          status: 'failed',
          written: 0,
          skipped: 0,
          failed: failures,
          cancelled: false,
        }
      : null);

  const handleApplyClick = () => {
    if (busy || writeCount === 0 || blockedReason) return;
    if (overwrite) {
      setIsOverwriteConfirmOpen(true);
      return;
    }
    onApply(false);
  };

  const renderOutcomePanel = () => {
    if (!effectiveOutcome) return null;

    if (effectiveOutcome.status === 'failed' && effectiveOutcome.failed.length > 0) {
      const summary = effectiveOutcome.cancelled
        ? `已取消：成功导入 ${effectiveOutcome.written} 张，${effectiveOutcome.failed.length} 张写盘失败。`
        : effectiveOutcome.written > 0
          ? `部分失败：已导入 ${effectiveOutcome.written} 张，${effectiveOutcome.failed.length} 张写盘失败。`
          : `导入失败：共 ${effectiveOutcome.failed.length} 张写盘失败。`;

      return (
        <BatchOutcomePanel
          variant="failed"
          summary={summary}
          failureSectionLabel="导入失败报告"
          failures={effectiveOutcome.failed.map((f) => ({
            label: f.name,
            reason: f.reason,
            title: f.path || undefined,
          }))}
          onRetryFailed={onRetryFailed}
          retryDisabled={busy || !!blockedReason}
          retryButtonRef={retryBtnRef}
        />
      );
    }

    if (effectiveOutcome.status === 'cancelled') {
      return (
        <BatchOutcomePanel
          variant="cancelled"
          summary={`已取消：取消前已导入 ${effectiveOutcome.written} 张，其余照片未修改。`}
        />
      );
    }

    return (
      <BatchOutcomePanel
        variant="succeeded"
        summary={
          effectiveOutcome.skipped > 0
            ? `已从 Lightroom 导入 ${effectiveOutcome.written} 张（${effectiveOutcome.skipped} 张已有判断，未覆盖）。`
            : `已从 Lightroom 导入 ${effectiveOutcome.written} 张。`
        }
      />
    );
  };

  const focusPhase = applying ? 'busy' : effectiveOutcome ? 'result' : 'idle';

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title="导入 Lightroom 目录"
        subtitle="把 Lightroom 里的评级、旗标、色标对齐到当前文件夹的照片。只读，不改动 .lrcat。"
        icon={<Database className="w-4 h-4" aria-hidden="true" />}
        maxWidth="max-w-xl"
        disableClose={busy}
        alert={error}
        onDismissAlert={onDismissError}
        focusKey={focusPhase}
        initialFocusRef={
          effectiveOutcome
            ? effectiveOutcome.status === 'failed' && onRetryFailed
              ? retryBtnRef
              : closeBtnRef
            : undefined
        }
        footer={
          <div className="flex flex-col gap-2 w-full">
            {blockedReason && (
              <span id={blockedId} className="text-[11px] leading-snug text-amber-200/90">
                {blockedReason}
              </span>
            )}
            <div className="flex items-center gap-2 w-full">
              <ModalFooterButton
                variant="secondary"
                onClick={onPick}
                disabled={busy}
              >
                {reading ? '读取中…' : report ? '换一个目录…' : '选择目录…'}
              </ModalFooterButton>
              <div className="ml-auto flex items-center gap-2">
                <ModalFooterButton
                  ref={closeBtnRef}
                  variant="secondary"
                  onClick={onClose}
                  disabled={busy}
                >
                  关闭
                </ModalFooterButton>
                <ModalFooterButton
                  variant="primary"
                  onClick={handleApplyClick}
                  disabled={busy || writeCount === 0 || !!blockedReason}
                  aria-label={`导入 ${writeCount} 张`}
                  aria-describedby={blockedReason ? blockedId : undefined}
                >
                  {applying ? '导入中…' : `导入 ${writeCount} 张`}
                </ModalFooterButton>
              </div>
            </div>
          </div>
        }
      >
        <div className="space-y-4 text-sm text-white/80">
          {!report ? (
            <p className="text-[12px] text-white/60 leading-relaxed">
              选一个 <span className="font-mono text-white/80">.lrcat</span> 文件。只对齐
              <span className="text-white/85">当前文件夹</span>
              里的照片，不会把整库搬过来；Lightroom 正在运行也能读（会复制一份副本）。
            </p>
          ) : (
            <>
              {/* 来源与规模 */}
              <div className="flex items-center gap-2 flex-wrap text-[12px] text-white/60">
                <span className="text-white/85" title={report.catalog}>
                  {fileNameOf(report.catalog)}
                </span>
                <span aria-hidden="true">·</span>
                <span>库里 {report.total} 张</span>
                {report.skippedVirtual > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>跳过虚拟副本 {report.skippedVirtual} 张</span>
                  </>
                )}
                {report.copied && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-amber-200/90">Lightroom 正在运行，读的是副本</span>
                  </>
                )}
              </div>

              {/* 匹配结果 */}
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-md bg-white/5 px-2 py-2">
                  <div className="text-lg font-medium tabular-nums tracking-[-0.01em] text-white">
                    {plan?.items.length ?? 0}
                  </div>
                  <div className="text-[11px] text-white/50">能对上</div>
                </div>
                <div className="rounded-md bg-white/5 px-2 py-2">
                  <div className="text-lg font-medium tabular-nums tracking-[-0.01em] text-white">
                    {plan?.missingInLr ?? 0}
                  </div>
                  <div className="text-[11px] text-white/50">LR 里没有</div>
                </div>
                <div className="rounded-md bg-white/5 px-2 py-2">
                  <div className="text-lg font-medium tabular-nums tracking-[-0.01em] text-white">
                    {plan?.unmatched.length ?? 0}
                  </div>
                  <div className="text-[11px] text-white/50">当前目录没有</div>
                </div>
              </div>

              {/* 覆盖开关 */}
              <label className="flex items-start gap-2 text-[12px] text-white/70 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overwrite}
                  onChange={(e) => setOverwrite(e.target.checked)}
                  disabled={busy}
                  className="mt-0.5 accent-white"
                />
                <span>
                  覆盖已有判断
                  <span className="block text-[11px] text-white/45 leading-snug">
                    不勾时只填空白（0 星、无旗标、无色标）；勾了按 Lightroom 的值改写。
                  </span>
                </span>
              </label>

              <p className="text-[11px] text-white/50" role="status">
                将写入 {writeCount} 张
                {skippedCount > 0 && `，跳过 ${skippedCount} 张（已有判断 / 无值 / 值相同）`}。
              </p>

              {/* 实时进度与取消 */}
              <TaskProgressBar
                isRunning={applying}
                processed={progress?.processed ?? 0}
                total={progress?.total ?? 0}
                label="正在从 Lightroom 导入"
                current={progress?.current}
                onCancel={onCancel}
                cancelRequested={cancelling}
                className="bg-background-base border border-border-default rounded p-2.5"
              />

              {/* 三态写入结果反馈（成功 / 取消 / 失败与重试） */}
              {renderOutcomePanel()}

              {/* 未匹配（LR 有、当前目录没有） */}
              {plan && plan.unmatched.length > 0 && (
                <section className="space-y-1">
                  <button
                    type="button"
                    onClick={() => setShowUnmatched((v) => !v)}
                    className="focus-ring flex items-center gap-1 text-[11px] text-white/50 hover:text-white underline"
                    aria-expanded={showUnmatched}
                  >
                    <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                    {showUnmatched ? '收起' : '查看'} Lightroom 有、当前目录没有的{' '}
                    {plan.unmatched.length} 张
                  </button>
                  {showUnmatched && (
                    <ul className="max-h-40 overflow-y-auto space-y-1 pr-1">
                      {plan.unmatched.map((p) => (
                        <li
                          key={p.path}
                          className="text-[11px] font-mono text-white/60 truncate"
                          title={p.path}
                        >
                          {shortPath(p.path)}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {plan && plan.byName > 0 && (
                <p className="text-[11px] text-white/45 leading-snug">
                  其中 {plan.byName} 张是「同目录同名」对上的（LR 记的是另一种格式，例如 JPG 对 RAW）。
                </p>
              )}
            </>
          )}
        </div>
      </Modal>

      {/* 覆盖已有判断二次确认：作为 Modal 兄弟节点渲染，避免焦点陷阱与 Escape 冲突。 */}
      <ConfirmDialog
        isOpen={isOverwriteConfirmOpen}
        onClose={() => setIsOverwriteConfirmOpen(false)}
        onConfirm={() => onApply(true)}
        destructive
        icon={<Database className="w-4 h-4" aria-hidden="true" />}
        title={`将覆盖 ${writeCount} 张照片的现有判断`}
        message={`确定要按 Lightroom 目录的值写入 ${writeCount} 张照片吗？这会覆盖已有的星级、旗标或色标（导入后可通过 Ctrl+Z 一步撤销）。`}
        confirmLabel={`确认覆盖并导入 ${writeCount} 张`}
        cancelLabel="返回"
      />
    </>
  );
};
