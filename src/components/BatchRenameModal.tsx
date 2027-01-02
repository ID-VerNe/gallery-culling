import React, { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Pencil, RotateCcw } from 'lucide-react';
import type { BatchRenameResult, PhotoGroupInfo, RenameGroupRequest } from '../types';
import { api } from '../services/api';
import { Modal, ModalFooterButton } from './Modal';
import { useActivity, useTaskMutex } from '../hooks/useTaskMutex';
import { resolveRenameStem, validateTemplateFields } from './export/exportTemplates';
import { clampSeqPadding, clampSeqStart } from './export/exportConfig';

export interface BatchRenameModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedGroups: PhotoGroupInfo[];
  filteredGroups: PhotoGroupInfo[];
  allGroups: PhotoGroupInfo[];
  onRenamed: (result: BatchRenameResult) => void;
  onError?: (message: string) => void;
}

type RenameScope = 'selected' | 'filtered' | 'all';

const TOKENS = ['{date}', '{seq}', '{camera}', '{original}', '{rating}', '{label}'] as const;

function parentDirKey(group: PhotoGroupInfo): string {
  const path = group.raw?.path || group.jpg?.path || '';
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut > 0 ? path.slice(0, cut).toLowerCase() : '';
}

function getPairedBadges(group: PhotoGroupInfo): string[] {
  const badges: string[] = [];
  if (group.raw) badges.push('RAW');
  if (group.jpg) badges.push('JPG');
  if (group.hasXmp) badges.push('XMP');
  if (group.hasAcr) badges.push('ACR');
  if (group.edited) badges.push('精修');
  return badges;
}

interface PreviewRow {
  group: PhotoGroupInfo;
  oldBaseName: string;
  newBaseName: string;
  changed: boolean;
  badges: string[];
  collisionReason: string | null;
}

export const BatchRenameModal: React.FC<BatchRenameModalProps> = ({
  isOpen,
  onClose,
  selectedGroups,
  filteredGroups,
  allGroups,
  onRenamed,
  onError,
}) => {
  const [scope, setScope] = useState<RenameScope>('selected');
  const [template, setTemplate] = useState('{date}_{seq}');
  const [seqStart, setSeqStart] = useState(1);
  const [seqPadding, setSeqPadding] = useState(3);
  const [isRunning, setIsRunning] = useState(false);
  const [isUndoing, setIsUndoing] = useState(false);
  const [modalAlert, setModalAlert] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<BatchRenameResult | null>(null);

  const templateId = useId();
  const seqStartId = useId();
  const seqPadId = useId();

  const mutex = useTaskMutex();
  useActivity('batch-write', isRunning || isUndoing);
  const blockedReason = mutex.blockReason('batch-write');

  useEffect(() => {
    if (isOpen) {
      setScope(selectedGroups.length > 0 ? 'selected' : 'filtered');
      setModalAlert(null);
      setLastResult(null);
    }
  }, [isOpen, selectedGroups.length]);

  const targetGroups = useMemo(() => {
    if (scope === 'selected') return selectedGroups;
    if (scope === 'filtered') return filteredGroups;
    return allGroups;
  }, [scope, selectedGroups, filteredGroups, allGroups]);

  const templateError = useMemo(() => {
    if (!template.trim()) return '请输入命名模板';
    return validateTemplateFields(template, '').filenameError;
  }, [template]);

  const previewRows = useMemo<PreviewRow[]>(() => {
    const start = clampSeqStart(seqStart);
    const pad = clampSeqPadding(seqPadding);

    const targetIdSet = new Set(targetGroups.map((g) => g.id));
    // 非本批次内的既有文件键（用于检测覆盖非目标照片）
    const externalKeys = new Set<string>();
    for (const g of allGroups) {
      if (targetIdSet.has(g.id)) continue;
      externalKeys.add(`${parentDirKey(g)}\0${g.baseName.toLowerCase()}`);
    }

    const rawRows = targetGroups.map((group, idx) => {
      const newBaseName = templateError
        ? group.baseName
        : resolveRenameStem(template, group, start + idx, pad);
      return {
        group,
        oldBaseName: group.baseName,
        newBaseName,
        changed: newBaseName !== group.baseName,
        badges: getPairedBadges(group),
        dirKey: parentDirKey(group),
      };
    });

    // 批内重名检测（同目录大小写不敏感）
    const targetCounts = new Map<string, number>();
    for (const row of rawRows) {
      const k = `${row.dirKey}\0${row.newBaseName.toLowerCase()}`;
      targetCounts.set(k, (targetCounts.get(k) ?? 0) + 1);
    }

    return rawRows.map((row) => {
      const k = `${row.dirKey}\0${row.newBaseName.toLowerCase()}`;
      let collisionReason: string | null = null;
      if ((targetCounts.get(k) ?? 0) > 1) {
        collisionReason = '批内目标重名';
      } else if (row.changed && externalKeys.has(k)) {
        collisionReason = '与目录中已有照片重名';
      }
      return {
        group: row.group,
        oldBaseName: row.oldBaseName,
        newBaseName: row.newBaseName,
        changed: row.changed,
        badges: row.badges,
        collisionReason,
      };
    });
  }, [targetGroups, allGroups, template, seqStart, seqPadding, templateError]);

  const collisionCount = useMemo(
    () => previewRows.filter((r) => r.collisionReason !== null).length,
    [previewRows],
  );
  const changedCount = useMemo(
    () => previewRows.filter((r) => r.changed).length,
    [previewRows],
  );

  const canApply =
    !isRunning &&
    !isUndoing &&
    !blockedReason &&
    !templateError &&
    collisionCount === 0 &&
    changedCount > 0;

  const handleInsertToken = (token: string) => {
    setTemplate((prev) => `${prev}${token}`);
  };

  const handleApply = async () => {
    if (!canApply) return;
    setModalAlert(null);
    setLastResult(null);
    setIsRunning(true);
    try {
      const requests: RenameGroupRequest[] = previewRows
        .filter((r) => r.changed)
        .map((r) => ({
          groupId: r.group.id,
          oldBaseName: r.oldBaseName,
          newBaseName: r.newBaseName,
          jpgPath: r.group.jpg?.path,
          rawPath: r.group.raw?.path,
          editedPath: r.group.edited?.path,
        }));
      const result = await api.batchRename(requests);
      onRenamed(result);
      setLastResult(result);
    } catch (err) {
      const msg = `批量重命名失败：${String(err)}`;
      setModalAlert(msg);
      onError?.(msg);
    } finally {
      setIsRunning(false);
    }
  };

  const handleUndo = async () => {
    if (!lastResult?.canUndo || isRunning || isUndoing || blockedReason) return;
    setModalAlert(null);
    setIsUndoing(true);
    try {
      const undone = await api.undoBatchRename();
      onRenamed(undone);
      setLastResult(undone);
    } catch (err) {
      const msg = `撤销重命名失败：${String(err)}`;
      setModalAlert(msg);
      onError?.(msg);
    } finally {
      setIsUndoing(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="原地批量重命名"
      maxWidth="max-w-3xl"
      disableClose={isRunning || isUndoing}
      alert={modalAlert}
      onDismissAlert={() => setModalAlert(null)}
      icon={<Pencil className="w-4 h-4" aria-hidden="true" />}
      footer={
        <>
          <div className="mr-auto min-w-0 flex flex-col gap-0.5 text-[11px] leading-snug">
            {blockedReason ? (
              <span className="text-amber-200/90">{blockedReason}</span>
            ) : collisionCount > 0 ? (
              <span className="text-rose-300">
                存在 {collisionCount} 处文件名冲突，请调整模板（如加入 {'{seq}'}）后再执行。
              </span>
            ) : (
              <span className="text-white/70">
                将原地重命名{' '}
                <strong className="text-white font-mono tabular-nums">{changedCount}</strong>{' '}
                组照片及其配对 RAW/JPG/XMP/ACR（不复制文件内容）
              </span>
            )}
          </div>
          <ModalFooterButton
            variant="secondary"
            onClick={onClose}
            disabled={isRunning || isUndoing}
          >
            {lastResult ? '关闭' : '取消'}
          </ModalFooterButton>
          <ModalFooterButton
            variant="primary"
            onClick={() => void handleApply()}
            disabled={!canApply}
          >
            {isRunning ? '正在重命名…' : `应用重命名 (${changedCount})`}
          </ModalFooterButton>
        </>
      }
    >
      {/* Scope selector */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-white/70">目标范围：</span>
        {(
          [
            { id: 'selected', label: `已选照片 (${selectedGroups.length})` },
            { id: 'filtered', label: `当前筛选集 (${filteredGroups.length})` },
            { id: 'all', label: `全部照片 (${allGroups.length})` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={isRunning || isUndoing}
            onClick={() => setScope(item.id)}
            className={`focus-ring px-2.5 py-1 rounded-md border text-xs press disabled:opacity-40 ${
              scope === item.id
                ? 'bg-white text-black border-white font-medium'
                : 'bg-background-base border-border-default text-white/80 hover:bg-white/10'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Template + Sequence controls */}
      <div className="space-y-2.5 rounded-xl border border-border-default bg-background-header p-3.5">
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div className="sm:col-span-2">
            <label htmlFor={templateId} className="block text-xs font-medium text-white/80 mb-1">
              命名模板
            </label>
            <input
              id={templateId}
              type="text"
              value={template}
              disabled={isRunning || isUndoing}
              onChange={(e) => setTemplate(e.target.value)}
              placeholder="例如: {date}_{seq}"
              className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-60"
            />
          </div>
          <div>
            <label htmlFor={seqStartId} className="block text-xs font-medium text-white/80 mb-1">
              起始序号
            </label>
            <input
              id={seqStartId}
              type="number"
              min={0}
              max={999999}
              value={seqStart}
              disabled={isRunning || isUndoing}
              onChange={(e) => setSeqStart(Number(e.target.value) || 0)}
              className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-60"
            />
          </div>
          <div>
            <label htmlFor={seqPadId} className="block text-xs font-medium text-white/80 mb-1">
              序号位数
            </label>
            <input
              id={seqPadId}
              type="number"
              min={1}
              max={6}
              value={seqPadding}
              disabled={isRunning || isUndoing}
              onChange={(e) => setSeqPadding(Number(e.target.value) || 1)}
              className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-60"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] leading-snug text-white/60">插入令牌：</span>
          {TOKENS.map((tok) => (
            <button
              key={tok}
              type="button"
              disabled={isRunning || isUndoing}
              onClick={() => handleInsertToken(tok)}
              className="focus-ring px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 font-mono text-[11px] leading-snug text-white/90 press disabled:opacity-40"
            >
              {tok}
            </button>
          ))}
        </div>

        {templateError && (
          <p role="alert" className="text-[11px] leading-snug text-rose-300">
            {templateError}
          </p>
        )}
      </div>

      {/* Result banner with single-step Undo */}
      {lastResult && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-200"
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            {lastResult.canUndo
              ? `已重命名 ${lastResult.renamedGroups} 组（共 ${lastResult.renamedFiles} 个文件，含配对资产）。`
              : `已撤销上一次批量重命名，恢复 ${lastResult.renamedGroups} 组（${lastResult.renamedFiles} 个文件）。`}
          </span>
          {lastResult.canUndo && (
            <button
              type="button"
              disabled={isRunning || isUndoing || !!blockedReason}
              onClick={() => void handleUndo()}
              className="focus-ring flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/20 text-white text-xs shrink-0 press disabled:opacity-40"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              {isUndoing ? '撤销中…' : '撤销本次重命名'}
            </button>
          )}
        </div>
      )}

      {/* Collision warning */}
      {collisionCount > 0 && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-rose-500/35 bg-rose-950/30 px-3 py-2 text-xs text-rose-200"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>
            检测到 {collisionCount} 处目标文件名冲突，已阻止执行以防覆盖数据。请添加 {'{seq}'} 或修改模板。
          </span>
        </div>
      )}

      {/* Live scrollable before/after preview table */}
      <div className="rounded-xl border border-border-default overflow-hidden">
        <div className="max-h-64 overflow-y-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-background-header border-b border-border-default text-[11px] leading-snug text-white/65">
              <tr>
                <th className="px-3 py-2 font-medium">当前文件名</th>
                <th className="px-3 py-2 font-medium">重命名后</th>
                <th className="px-3 py-2 font-medium">配对资产</th>
                <th className="px-3 py-2 font-medium">状态</th>
              </tr>
            </thead>
            <tbody>
              {previewRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-3 py-6 text-center text-white/50">
                    当前范围内没有可重命名的照片
                  </td>
                </tr>
              ) : (
                previewRows.map((row) => (
                  <tr
                    key={row.group.id}
                    className={
                      row.collisionReason
                        ? 'border-b border-border-subtle last:border-b-0 bg-rose-950/30 text-rose-200'
                        : 'border-b border-border-subtle last:border-b-0 hover:bg-white/5 text-white/85'
                    }
                  >
                    <td className="px-3 py-1.5 font-mono truncate max-w-[180px]" title={row.oldBaseName}>
                      {row.oldBaseName}
                    </td>
                    <td className="px-3 py-1.5 font-mono truncate max-w-[200px]" title={row.newBaseName}>
                      {row.newBaseName}
                    </td>
                    <td className="px-3 py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {row.badges.map((b) => (
                          <span
                            key={b}
                            className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-mono text-white/75"
                          >
                            {b}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-[11px] leading-snug">
                      {row.collisionReason ? (
                        <span className="text-rose-300 font-medium">{row.collisionReason}</span>
                      ) : row.changed ? (
                        <span className="text-emerald-300">将重命名</span>
                      ) : (
                        <span className="text-white/45">无变化</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </Modal>
  );
};
