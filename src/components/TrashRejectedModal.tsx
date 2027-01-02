import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileWarning, Loader2, Trash2 } from 'lucide-react';
import type { PhotoGroupInfo, TrashFailure, TrashOutcome } from '../types';
import { api } from '../services/api';
import { Modal, ModalFooterButton } from './Modal';
import { useToast } from './Toast';

export interface TrashRejectedModalProps {
  isOpen: boolean;
  onClose: () => void;
  groups: PhotoGroupInfo[];
  /** 回收站移动完成后回调：仅把后端确认移走的 trashedPaths 同步移除出当前列表。 */
  onTrashed: (outcome: TrashOutcome) => void;
  /** FR-09 互斥阻塞原因（非空时禁用确认按钮并常驻展示）。 */
  blockedReason?: string | null;
  /** 通知宿主「清理废片」任务开始/结束，用于注册到 taskMutex。 */
  onRunningChange?: (running: boolean) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

interface AffectedPreviewItem {
  key: string;
  filename: string;
  extension: string;
  kind: 'RAW' | 'JPG' | 'XMP' | 'ACR';
  size?: number;
}

export const TrashRejectedModal: React.FC<TrashRejectedModalProps> = ({
  isOpen,
  onClose,
  groups,
  onTrashed,
  blockedReason,
  onRunningChange,
}) => {
  const toast = useToast();
  const [includeRaw, setIncludeRaw] = useState(true);
  const [includeJpg, setIncludeJpg] = useState(true);
  const [isRunning, setIsRunning] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [failures, setFailures] = useState<TrashFailure[]>([]);
  const [lastSummary, setLastSummary] = useState<string | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  // 每次重新打开时重置瞬态错误与勾选，避免上次会话的失败列表残留
  useEffect(() => {
    if (isOpen) {
      setIncludeRaw(true);
      setIncludeJpg(true);
      setInlineError(null);
      setFailures([]);
      setLastSummary(null);
    }
  }, [isOpen]);

  const rejectedGroups = useMemo(
    () => groups.filter((g) => g.flag === 'reject'),
    [groups],
  );

  const stats = useMemo(() => {
    let rawCount = 0;
    let jpgCount = 0;
    let xmpCount = 0;
    let acrCount = 0;
    let rawBytes = 0;
    let jpgBytes = 0;

    for (const g of rejectedGroups) {
      if (g.raw) {
        rawCount += 1;
        rawBytes += g.raw.size || 0;
        if (g.hasXmp) xmpCount += 1;
      }
      if (g.jpg) {
        jpgCount += 1;
        jpgBytes += g.jpg.size || 0;
        if (g.hasAcr) acrCount += 1;
      }
    }

    return { rawCount, jpgCount, xmpCount, acrCount, rawBytes, jpgBytes };
  }, [rejectedGroups]);

  const { selectedPaths, previewItems, reclaimableBytes, selectedSidecars } = useMemo(() => {
    const paths: string[] = [];
    const items: AffectedPreviewItem[] = [];
    let bytes = 0;
    let sidecars = 0;

    for (const g of rejectedGroups) {
      if (includeRaw && g.raw) {
        paths.push(g.raw.path);
        bytes += g.raw.size || 0;
        items.push({
          key: `raw:${g.raw.path}`,
          filename: g.raw.name,
          extension: g.raw.extension.toUpperCase(),
          kind: 'RAW',
          size: g.raw.size,
        });
        if (g.hasXmp) {
          sidecars += 1;
          items.push({
            key: `xmp:${g.raw.path}`,
            filename: `${g.baseName}.xmp`,
            extension: 'XMP',
            kind: 'XMP',
          });
        }
      }
      if (includeJpg && g.jpg) {
        paths.push(g.jpg.path);
        bytes += g.jpg.size || 0;
        items.push({
          key: `jpg:${g.jpg.path}`,
          filename: g.jpg.name,
          extension: g.jpg.extension.toUpperCase(),
          kind: 'JPG',
          size: g.jpg.size,
        });
        if (g.hasAcr) {
          sidecars += 1;
          items.push({
            key: `acr:${g.jpg.path}`,
            filename: `${g.baseName}.acr`,
            extension: 'ACR',
            kind: 'ACR',
          });
        }
      }
    }

    return {
      selectedPaths: paths,
      previewItems: items,
      reclaimableBytes: bytes,
      selectedSidecars: sidecars,
    };
  }, [rejectedGroups, includeRaw, includeJpg]);

  const hasRejected = rejectedGroups.length > 0;
  const nothingSelected = hasRejected && selectedPaths.length === 0;
  const canConfirm =
    hasRejected && !nothingSelected && !isRunning && !blockedReason;

  const handleConfirm = async () => {
    if (!canConfirm) return;
    setInlineError(null);
    setFailures([]);
    setLastSummary(null);
    setIsRunning(true);
    onRunningChange?.(true);

    try {
      const outcome = await api.trashPhotos(selectedPaths);
      if (outcome.trashedPaths.length > 0) {
        onTrashed(outcome);
      }

      if (outcome.failed.length > 0) {
        setFailures(outcome.failed);
        const sidecarNote =
          outcome.sidecarsTrashed > 0
            ? `及 ${outcome.sidecarsTrashed} 个伴随文件`
            : '';
        setLastSummary(
          `已移入回收站 ${outcome.trashedPaths.length} 个主文件${sidecarNote}，另有 ${outcome.failed.length} 个文件移入失败。`,
        );
      } else {
        const sidecarNote =
          outcome.sidecarsTrashed > 0
            ? `（含 ${outcome.sidecarsTrashed} 个伴随文件）`
            : '';
        toast.success(
          `已将 ${outcome.trashedPaths.length} 个废片文件${sidecarNote}移入系统回收站`,
        );
        onClose();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setInlineError(message || '移入回收站失败');
    } finally {
      setIsRunning(false);
      onRunningChange?.(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      disableClose={isRunning}
      maxWidth="max-w-xl"
      icon={<Trash2 className="w-4 h-4 text-rose-400" aria-hidden="true" />}
      title="清理废片（移入系统回收站）"
      subtitle={
        hasRejected
          ? `共 ${rejectedGroups.length} 组已淘汰照片，预计可释放约 ${formatBytes(reclaimableBytes)}`
          : '当前筛选集合中没有标记为淘汰的废片'
      }
      alert={inlineError}
      onDismissAlert={() => setInlineError(null)}
      initialFocusRef={confirmRef}
      footer={
        <>
          <ModalFooterButton
            variant="secondary"
            onClick={onClose}
            disabled={isRunning}
          >
            {failures.length > 0 ? '关闭' : '取消'}
          </ModalFooterButton>
          {hasRejected && (
            <ModalFooterButton
              ref={confirmRef}
              variant="destructive"
              onClick={handleConfirm}
              disabled={!canConfirm}
            >
              {isRunning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>正在移入回收站…</span>
                </>
              ) : (
                <>
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>
                    移入回收站（{selectedPaths.length} 个主文件
                    {selectedSidecars > 0 ? ` + ${selectedSidecars} 个伴随` : ''}）
                  </span>
                </>
              )}
            </ModalFooterButton>
          )}
        </>
      }
    >
      <div className="space-y-4 text-xs text-white/80">
        {!hasRejected ? (
          <div className="flex flex-col items-center justify-center py-8 px-4 text-center rounded-lg border border-border-default bg-background-base/50">
            <CheckCircle2 className="w-8 h-8 text-emerald-400/80 mb-2" aria-hidden="true" />
            <p className="text-sm font-medium text-white">没有需要清理的废片</p>
            <p className="mt-1 text-xs text-white/55">
              在选片时按 X 将废片标记为「淘汰」后，可在此一键安全移入系统回收站。
            </p>
          </div>
        ) : (
          <>
            {/* Summary cards */}
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-lg border border-border-default bg-background-base/70 px-3 py-2">
                <div className="text-[11px] text-white/55">废片组数</div>
                <div className="mt-0.5 text-base font-semibold text-white tabular-nums">
                  {rejectedGroups.length} 组
                </div>
              </div>
              <div className="rounded-lg border border-border-default bg-background-base/70 px-3 py-2">
                <div className="text-[11px] text-white/55">待移入文件</div>
                <div className="mt-0.5 text-base font-semibold text-white tabular-nums">
                  {selectedPaths.length} 主文件
                  {selectedSidecars > 0 && (
                    <span className="ml-1 text-xs font-normal text-white/60">
                      +{selectedSidecars} 伴随
                    </span>
                  )}
                </div>
              </div>
              <div className="rounded-lg border border-border-default bg-background-base/70 px-3 py-2">
                <div className="text-[11px] text-white/55">可释放空间</div>
                <div className="mt-0.5 text-base font-semibold text-rose-300 tabular-nums">
                  {formatBytes(reclaimableBytes)}
                </div>
              </div>
            </div>

            {/* File type selection checkboxes */}
            <fieldset className="space-y-2 rounded-lg border border-border-default bg-background-base/40 p-3">
              <legend className="px-1 text-[11px] font-medium text-white/65">
                选择要移入回收站的文件类型
              </legend>

              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={includeRaw}
                  disabled={isRunning || stats.rawCount === 0}
                  onChange={(e) => setIncludeRaw(e.target.checked)}
                  className="mt-0.5 rounded border-border-default bg-background-base accent-rose-500 disabled:opacity-40"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className={stats.rawCount === 0 ? 'text-white/40' : 'text-white font-medium'}>
                      RAW 原片（含伴随 .xmp）
                    </span>
                    <span className="text-[11px] text-white/55 tabular-nums">
                      {stats.rawCount} RAW
                      {stats.xmpCount > 0 ? ` · ${stats.xmpCount} .xmp` : ''}
                      {stats.rawBytes > 0 ? ` · ${formatBytes(stats.rawBytes)}` : ''}
                    </span>
                  </div>
                </div>
              </label>

              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={includeJpg}
                  disabled={isRunning || stats.jpgCount === 0}
                  onChange={(e) => setIncludeJpg(e.target.checked)}
                  className="mt-0.5 rounded border-border-default bg-background-base accent-rose-500 disabled:opacity-40"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className={stats.jpgCount === 0 ? 'text-white/40' : 'text-white font-medium'}>
                      JPG 图片（含伴随 .acr）
                    </span>
                    <span className="text-[11px] text-white/55 tabular-nums">
                      {stats.jpgCount} JPG
                      {stats.acrCount > 0 ? ` · ${stats.acrCount} .acr` : ''}
                      {stats.jpgBytes > 0 ? ` · ${formatBytes(stats.jpgBytes)}` : ''}
                    </span>
                  </div>
                </div>
              </label>

              {nothingSelected && (
                <p className="text-[11px] text-amber-300 pt-1">
                  请至少勾选一种存在待清理文件的类型（RAW 或 JPG）。
                </p>
              )}
            </fieldset>

            {/* Scrollable affected file list */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-white/60">
                <span>将受影响的文件清单</span>
                <span className="tabular-nums">{previewItems.length} 项</span>
              </div>
              <div className="max-h-44 overflow-y-auto rounded-lg border border-border-default bg-background-base/60 divide-y divide-white/5">
                {previewItems.length === 0 ? (
                  <div className="px-3 py-4 text-center text-white/45">
                    当前勾选条件下没有待移入的文件
                  </div>
                ) : (
                  previewItems.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-mono ${
                            item.kind === 'RAW'
                              ? 'bg-amber-500/20 text-amber-200'
                              : item.kind === 'JPG'
                                ? 'bg-sky-500/20 text-sky-200'
                                : 'bg-white/10 text-white/65'
                          }`}
                        >
                          {item.extension}
                        </span>
                        <span className="truncate text-white/85 font-mono">
                          {item.filename}
                        </span>
                      </div>
                      {typeof item.size === 'number' && (
                        <span className="shrink-0 text-white/45 tabular-nums">
                          {formatBytes(item.size)}
                        </span>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Amber safety note */}
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" aria-hidden="true" />
              <div className="space-y-0.5 leading-relaxed">
                <p className="font-medium text-amber-100">
                  安全提示：文件将移入系统回收站 / 废纸篓，不会永久彻底删除。
                </p>
                <p className="text-[11px] text-amber-200/80">
                  如需找回误删照片，可直接从系统回收站还原；操作完成后当前撤销栈将被清空。
                </p>
              </div>
            </div>

            {/* Task mutex blocked reason */}
            {blockedReason && (
              <div
                role="status"
                className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200"
              >
                {blockedReason}
              </div>
            )}
          </>
        )}

        {/* Partial or complete failure report */}
        {failures.length > 0 && (
          <div
            role="alert"
            className="space-y-2 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-rose-100"
          >
            <div className="flex items-center gap-2 font-medium text-rose-200">
              <FileWarning className="w-4 h-4 shrink-0 text-rose-400" aria-hidden="true" />
              <span>{lastSummary || `有 ${failures.length} 个文件未能移入回收站`}</span>
            </div>
            <p className="text-[11px] text-rose-200/80">
              未成功移入回收站的文件已保留在当前照片列表中，您可以关闭外部占用程序后重试：
            </p>
            <ul className="max-h-32 overflow-y-auto space-y-1 text-[11px] font-mono">
              {failures.map((f) => (
                <li
                  key={f.path}
                  className="rounded bg-black/30 px-2 py-1 break-all"
                >
                  <div className="text-rose-100">{f.path}</div>
                  <div className="text-rose-300/85 font-sans">{f.error}</div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
};
