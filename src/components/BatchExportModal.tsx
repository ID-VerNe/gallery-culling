import React, { useEffect, useId, useRef, useState } from 'react';
import { FolderOpen, FolderInput, Download, AlertTriangle } from 'lucide-react';
import {
  ExportItem,
  ExportNamingOptions,
  ExportOutcome,
  FilterMode,
  PhotoGroupInfo,
} from '../types';
import { api } from '../services/api';
import { Modal, ModalFooterButton } from './Modal';
import { useFieldA11y } from './FormA11y';
import { TaskProgressBar } from './TaskProgressBar';
import { useExportForm } from '../hooks/useExportForm';
import { useExportRun } from '../hooks/useExportRun';
import { useActivity, useTaskMutex } from '../hooks/useTaskMutex';
import { CopyOptions } from './export/CopyOptions';
import { RenderOptions } from './export/RenderOptions';
import { WatermarkOptions } from './export/WatermarkOptions';
import { NamingOptions } from './export/NamingOptions';
import { OverwriteToggle } from './export/OverwriteToggle';
import { ExportModeSelector } from './export/ExportModeSelector';
import { LumenGateNotice, type LumenGateStatus } from './export/LumenGateNotice';
import { ExportResultPanel } from './export/ExportResultPanel';
import { EXPORT_FILTERS } from './export/exportFilters';
import { EXPORT_MODES, formatUsesWatermark } from './export/exportConfig';
import type { QueryParseResult } from '../utils/queryMatch';
import type { LibraryFilterState } from '../utils/libraryFilter';

export interface MovedFilesInfo {
  movedGroups: PhotoGroupInfo[];
  includeRaw: boolean;
  includeJpg: boolean;
  outcome: ExportOutcome;
}

interface BatchExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  groups: PhotoGroupInfo[];
  /**
   * LUMEN 引擎状态。默认 `available` 让本组件在未接入探测时保持既有行为
   * （复制路径完全不依赖引擎）。
   */
  lumenStatus?: LumenGateStatus;
  /** 引擎不可用的具体原因。 */
  lumenDetail?: string;
  /** 「去设置」入口。 */
  onOpenSettings?: () => void;
  onError?: (message: string) => void;
  /**
   * 宫格当前的 chips 档位与查询解析结果。
   * 供「当前筛选结果」这一档复用宫格的谓词（报告 §5.5 第 5 点）。
   */
  filterMode?: FilterMode;
  libraryFilter?: LibraryFilterState;
  queryParse?: QueryParseResult;
  /** 宫格当前多选的照片组 ID 集合。 */
  selectedIds?: ReadonlySet<string>;
  /** 移动模式提交成功后通知宿主移除/刷新受影响的网格项。 */
  onFilesMoved?: (info: MovedFilesInfo) => void;
}

/**
 * 导出弹窗的**容器**。
 *
 * 职责只有三件：分区顺序、Modal 壳、footer 组装。
 * 表单状态归 `useExportForm`，执行与结果归 `useExportRun`，文案归 `exportMessages`，
 * 呈现归 `export/*` 组件。这里出现第二处 `if (mode === ...)` 就说明逻辑漏了。
 *
 * **成功不弹 Toast**：结果条就在本弹窗里、与用户视线同一屏，再弹一条同义句是
 * 纯噪音。只有失败才走 `onError` —— 它是唯一能在用户关掉弹窗后仍然留存的提示。
 */
export const BatchExportModal: React.FC<BatchExportModalProps> = ({
  isOpen,
  onClose,
  groups,
  lumenStatus = 'available',
  lumenDetail,
  onOpenSettings,
  onError,
  filterMode,
  libraryFilter,
  queryParse,
  selectedIds,
  onFilesMoved,
}) => {
  /** 阻断原因的常驻展示位（footer 左侧）。 */
  const validationId = useId();
  /** In-dialog error alert for open-folder or cancel failures. */
  const [modalAlert, setModalAlert] = useState<string | null>(null);
  /** 移动模式执行前的二次确认弹窗开关。 */
  const [confirmMoveOpen, setConfirmMoveOpen] = useState(false);
  /** 避免首次打开空白目标目录时立刻触发 assertive alert；用户编辑或失焦后再报行内错误。 */
  const [targetTouched, setTargetTouched] = useState(false);
  const resultActionRef = useRef<HTMLButtonElement | null>(null);

  // 探测中按「可用」放行（乐观）：用户此刻多半还在填目录，真不可用时后端会逐项计入 failed。
  const lumenAvailable = lumenStatus !== 'unavailable';
  const form = useExportForm({
    groups,
    lumenAvailable,
    lumenDetail,
    filterMode,
    libraryFilter,
    queryParse,
    selectedIds,
    enabled: isOpen,
  });
  const run = useExportRun({
    mode: form.mode,
    resetSignal: form.resetSignal,
    onError: (msg) => {
      if (msg.startsWith('取消')) setModalAlert(msg);
      onError?.(msg);
    },
  });

  useEffect(() => {
    setModalAlert(null);
  }, [isOpen, form.resetSignal]);

  useEffect(() => {
    if (!isOpen) {
      setConfirmMoveOpen(false);
      setTargetTouched(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (form.mode !== 'move') {
      setConfirmMoveOpen(false);
    }
  }, [form.mode]);

  const targetFolderError = form.targetIsSourceDir
    ? '导出目标不能是源照片所在目录，请另选一个目标文件夹'
    : targetTouched && !form.targetFolder.trim()
      ? '请先选择导出目标文件夹。'
      : null;
  const folderA11y = useFieldA11y({
    hasHint: true,
    hasError: !!targetFolderError,
  });
  const copyOptionsError =
    (form.mode === 'copy' || form.mode === 'move') && !form.includeRaw && !form.includeJpg
      ? form.mode === 'move'
        ? '请至少勾选一种要移动的文件类型。'
        : '请至少勾选一种要复制的文件类型。'
      : null;

  const isExporting = run.isRunning;
  const focusPhase = isExporting ? 'busy' : run.result ? 'result' : 'idle';
  /**
   * FR-09：导出/渲染接进全局互斥表。
   * 复制与渲染在后端是两个命令、两种资源（渲染还要占 LUMEN 进程），
   * 所以注册成两种活动，各自的阻塞原因也不同。
   */
  const mutex = useTaskMutex();
  const activity = form.mode === 'render' ? 'render' : 'export';
  useActivity(activity, isExporting);
  const blockedReason = mutex.blockReason(activity);
  const spec = EXPORT_MODES[form.mode];
  /** 复制/移动模式下「组」与「文件」不是一回事，只有真的不等时才补一句，避免噪音。 */
  const showFileCount =
    (form.mode === 'copy' || form.mode === 'move') &&
    form.expectedFileCount !== form.candidates.length;

  const handleExport = async () => {
    // 按钮在 validation / 互斥阻塞时就是 disabled，正常路径走不到这里。
    // 保留这道闸是因为 `run` 一旦发出就是一次真实写盘 —— 宁可多挡一次。
    if (form.validation || blockedReason) return;

    const candidatesSnapshot = form.candidates;
    const items: ExportItem[] = candidatesSnapshot.map((g) => ({
      baseName: g.baseName,
      jpgPath: g.jpg?.path,
      rawPath: g.raw?.path,
      ...(g.relativeDir ? { relativeDir: g.relativeDir } : {}),
      ...(g.exif?.dateTime ? { dateTime: g.exif.dateTime } : {}),
      ...(g.exif?.cameraModel ? { cameraModel: g.exif.cameraModel } : {}),
      ...(g.rating > 0 ? { rating: g.rating } : {}),
      ...(g.label ? { label: g.label } : {}),
      ...(g.exif ? { exif: g.exif } : {}),
    }));

    const hasNaming =
      form.filenameTemplate.trim().length > 0 ||
      form.subfolderTemplate.trim().length > 0;
    const naming: ExportNamingOptions | null = hasNaming
      ? {
          ...(form.filenameTemplate.trim()
            ? { filenameTemplate: form.filenameTemplate.trim() }
            : {}),
          ...(form.subfolderTemplate.trim()
            ? { subfolderTemplate: form.subfolderTemplate.trim() }
            : {}),
          seqStart: form.seqStart,
          seqPadding: form.seqPadding,
        }
      : null;

    const isMove = form.mode === 'move';
    const exportOpts =
      isMove || naming ? { ...(isMove ? { moveFiles: true } : {}), ...(naming ? { naming } : {}) } : undefined;

    // 全组件唯一的模式分叉：调不同的命令，产出同一种 outcome。
    // 之后的进度、取消、结果文案全部共用。
    await run.run({
      invoke:
        form.mode === 'render'
          ? () =>
              api.batchRenderExport(
                items,
                form.targetFolder,
                form.renderFormat,
                form.renderLongEdge,
                form.quality,
                form.overwrite,
                // 没勾就不传对象，后端清单里也不会出现 watermark 字段。
                // 勾了但格式不是 JPEG 也照样传：后端会安全忽略，格式规则
                // 只由后端说一遍，前端不复制第二份。
                form.watermarkEnabled
                  ? {
                      enabled: true,
                      preset: form.watermarkPreset,
                      size: form.watermarkSize,
                    }
                  : null,
                ...(naming ? [naming] : []),
              )
          : () =>
              api.batchExport(
                items,
                form.targetFolder,
                form.includeRaw,
                form.includeJpg,
                form.overwrite,
                ...(exportOpts ? [exportOpts] : []),
              ),
      targetFolder: form.targetFolder,
      onCompleted: isMove
        ? (outcome) => {
            if (outcome.exported > 0) {
              onFilesMoved?.({
                movedGroups: candidatesSnapshot,
                includeRaw: form.includeRaw,
                includeJpg: form.includeJpg,
                outcome,
              });
            }
          }
        : undefined,
    });
  };

  /**
   * 打开结果目录。
   *
   * 传的是**结果里记录的那个目录**（`run.result.folder`），不是表单当前值 ——
   * 用户可能在导出完成后改了输入框，那时该打开的是真的产生了文件的那个。
   */
  const handleOpenFolder = async (folder: string) => {
    setModalAlert(null);
    try {
      await api.openFolder(folder);
    } catch (e) {
      const msg = `无法打开导出目录：${String(e)}`;
      setModalAlert(msg);
      onError?.(msg);
    }
  };

  const handleSubmitClick = () => {
    if (form.validation || blockedReason) return;
    if (form.mode === 'move') {
      setConfirmMoveOpen(true);
      return;
    }
    void handleExport();
  };

  const handleConfirmMove = () => {
    setConfirmMoveOpen(false);
    void handleExport();
  };

  return (
    <>
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="批量挑选导出"
      subtitle="按所选范围导出全部已扫描照片，也可直接选择「当前多选」或「当前筛选结果」"
      maxWidth="max-w-xl"
      // D2：导出进行中拦截关闭路径（X / Esc），配合下方禁用的「关闭」按钮，
      // 避免用户误以为「关闭 = 取消导出」。
      disableClose={isExporting}
      alert={modalAlert}
      onDismissAlert={() => setModalAlert(null)}
      focusKey={focusPhase}
      initialFocusRef={run.result ? resultActionRef : undefined}
      icon={<Download className="w-4 h-4" aria-hidden="true" />}
      footer={
        <>
          {/*
            footer 左侧是**唯一的状态说明位**，按上下文切换：
            导出中 → 关闭语义；否则 → 预计量 + 阻断原因。

            阻断原因必须常驻可见：主按钮在 `validation` 非空时就是 disabled，
            而 disabled 按钮不可聚焦，任何挂在它身上的说明（title /
            aria-describedby）键盘与读屏都拿不到。唯一可靠的办法是画在屏幕上。
          */}
          <div className="mr-auto min-w-0 flex flex-col gap-0.5 text-[11px] leading-tight">
            {isExporting ? (
              <span className="text-white/70">{spec.runningNotice}</span>
            ) : (
              <>
                <span className="text-white/70">
                  {spec.estimateVerb}:{' '}
                  <b className="text-white font-mono tabular-nums">
                    {form.candidates.length}
                  </b>{' '}
                  {spec.estimateUnit}
                  {showFileCount && (
                    <span className="text-white/50">
                      （共{' '}
                      <b className="font-mono tabular-nums">{form.expectedFileCount}</b>{' '}
                      个文件）
                    </span>
                  )}
                </span>
                {form.validation && (
                  <span id={validationId} className="text-amber-200/90">
                    {form.validation}
                  </span>
                )}
                {/* FR-09：被其它长任务挡住时同样常驻说明。 */}
                {!form.validation && blockedReason && (
                  <span id={validationId} className="text-amber-200/90">
                    {blockedReason}
                  </span>
                )}
              </>
            )}
          </div>
          <ModalFooterButton
            variant="secondary"
            onClick={onClose}
            disabled={isExporting}
          >
            关闭
          </ModalFooterButton>
          <ModalFooterButton
            variant={form.mode === 'move' ? 'destructive' : 'primary'}
            onClick={handleSubmitClick}
            disabled={isExporting || !form.canRun || !!blockedReason}
            aria-describedby={form.validation || blockedReason ? validationId : undefined}
          >
            {form.mode === 'move' ? (
              <FolderInput className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{isExporting ? spec.running : spec.action}</span>
          </ModalFooterButton>
        </>
      }
    >
      {/* 1. 导出方式：最上层的决策，决定下面出现哪些选项 */}
      <ExportModeSelector
        value={form.mode}
        onChange={form.setMode}
        disabled={isExporting}
      />

      {/* 2. 目标目录 */}
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="export-target-folder"
          className="text-white/80 font-medium cursor-pointer"
        >
          目标导出目录
        </label>
        <div className="flex items-center gap-2">
          <input
            id="export-target-folder"
            type="text"
            value={form.targetFolder}
            onChange={(e) => {
              setTargetTouched(true);
              form.setTargetFolder(e.target.value);
            }}
            onBlur={() => setTargetTouched(true)}
            disabled={isExporting}
            placeholder="请选择或粘贴保存挑选照片的文件夹…"
            title={form.targetFolder || undefined}
            {...folderA11y.inputProps}
            className="focus-ring flex-1 min-w-0 bg-background-base border border-border-default rounded-md px-3 py-1.5 text-white outline-none font-mono text-xs focus:border-white/40 disabled:opacity-40 disabled:cursor-not-allowed"
          />
          <button
            onClick={form.browseTarget}
            disabled={isExporting}
            className="focus-ring px-3.5 py-1.5 bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white rounded-md flex items-center gap-1.5 press shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
            <span>浏览</span>
          </button>
        </div>
        <p id={folderA11y.hintId} className="text-[11px] text-white/50">
          不能与源照片所在目录相同，避免覆盖原片。
        </p>
        {targetFolderError && (
          <p id={folderA11y.errorId} role="alert" className="text-[11px] text-red-300/90">
            {targetFolderError}
          </p>
        )}
      </div>

      {/* 3. 导出范围 */}
      <fieldset>
        <legend className="text-white/80 font-medium mb-1.5">导出范围</legend>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-background-base p-2.5 rounded border border-border-default">
          {EXPORT_FILTERS.map((filter) => (
            <label
              key={filter.value}
              htmlFor={`export-filter-${filter.value}`}
              className="focus-ring-within flex items-center gap-2 cursor-pointer rounded p-1 hover:bg-background-surface-hover transition-colors"
            >
              <input
                id={`export-filter-${filter.value}`}
                type="radio"
                name="export_filter"
                value={filter.value}
                checked={form.filter === filter.value}
                onChange={() => form.setFilter(filter.value)}
                disabled={isExporting}
                className="accent-white"
              />
              <span className="text-white/80">
                {filter.label}{' '}
                <span className="text-white/60 font-mono tabular-nums">
                  ({form.countsByFilter[filter.value]})
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {/* 4. 模式专属选项：同一位置互换，用户不会看到两套并存 */}
      {form.mode === 'copy' || form.mode === 'move' ? (
        <>
          {form.mode === 'move' && (
            <div
              role="note"
              className="flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-snug text-amber-200"
            >
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-300" aria-hidden="true" />
              <span>
                移动模式将在文件全部成功写入目标目录后删除源目录中的对应文件（含 XMP / ACR 旁车）；若中途取消则源文件全部保留。
              </span>
            </div>
          )}
          <CopyOptions
            mode={form.mode}
            includeRaw={form.includeRaw}
            includeJpg={form.includeJpg}
            onChangeRaw={form.setIncludeRaw}
            onChangeJpg={form.setIncludeJpg}
            error={copyOptionsError}
            disabled={isExporting}
          />
        </>
      ) : (
        <>
          <RenderOptions
            format={form.renderFormat}
            longEdge={form.renderLongEdge}
            qualityText={form.qualityText}
            qualityNotice={form.qualityNotice}
            jpgOnlyCount={form.jpgOnlyCount}
            onChangeFormat={form.setRenderFormat}
            onChangeLongEdge={form.setRenderLongEdge}
            onChangeQuality={form.setQualityText}
            onCommitQuality={form.commitQuality}
            disabled={isExporting}
          />
          {/*
            水印只对 JPEG 有意义（宿主要在导出的 JPEG 上重编码贴字）。
            切到 TIFF / DNG 时整区消失，与水印一起关掉的选择不会丢失 ——
            表单状态保留，切回来还是用户调好的样子。
          */}
          {formatUsesWatermark(form.renderFormat) && (
            <WatermarkOptions
              enabled={form.watermarkEnabled}
              preset={form.watermarkPreset}
              size={form.watermarkSize}
              onChangeEnabled={form.setWatermarkEnabled}
              onChangePreset={form.setWatermarkPreset}
              onChangeSize={form.setWatermarkSize}
              disabled={isExporting}
            />
          )}
          {/* 引擎状态只在成片模式有意义；复制路径完全不依赖它 */}
          <LumenGateNotice
            status={lumenStatus}
            detail={lumenDetail}
            onOpenSettings={onOpenSettings}
            disabled={isExporting}
          />
        </>
      )}

      {/* 5. 命名与子目录模板（可选折叠区，复制 / 移动 / 成片共用） */}
      <NamingOptions
        filenameTemplate={form.filenameTemplate}
        subfolderTemplate={form.subfolderTemplate}
        seqStart={form.seqStart}
        seqPadding={form.seqPadding}
        seqStartText={form.seqStartText}
        seqPaddingText={form.seqPaddingText}
        seqStartNotice={form.seqStartNotice}
        seqPaddingNotice={form.seqPaddingNotice}
        onChangeFilenameTemplate={form.setFilenameTemplate}
        onChangeSubfolderTemplate={form.setSubfolderTemplate}
        onChangeSeqStart={form.setSeqStart}
        onChangeSeqPadding={form.setSeqPadding}
        onChangeSeqStartText={form.setSeqStartText}
        onChangeSeqPaddingText={form.setSeqPaddingText}
        onCommitSeqStart={form.commitSeqStart}
        onCommitSeqPadding={form.commitSeqPadding}
        filenameError={form.filenameError}
        subfolderError={form.subfolderError}
        templateError={form.templateError}
        previewPath={form.previewPath}
        disabled={isExporting}
      />

      {/* 6. 覆盖策略：所有模式共用的修饰项 */}
      <OverwriteToggle
        checked={form.overwrite}
        onChange={form.setOverwrite}
        disabled={isExporting}
      />

      {/* 7. 进度 + 取消（M-05） + 卡死强制结束（E2） */}
      <TaskProgressBar
        isRunning={isExporting}
        processed={run.progress?.processed ?? 0}
        total={run.progress?.total ?? 0}
        label={spec.progressLabel}
        current={run.progress?.current}
        onCancel={run.cancel}
        cancelRequested={run.cancelRequested}
        cancelStalled={run.cancelStalled}
        onForceFinish={run.forceFinish}
        className="bg-background-base border border-border-default rounded p-2.5"
      />

      {/* 7. 结果：成功走绿色 status，部分失败走琥珀色 alert（必须立即知晓） */}
      <ExportResultPanel
        result={run.result}
        onOpenFolder={handleOpenFolder}
        actionRef={resultActionRef}
      />
    </Modal>

    {/* 移动模式二次确认弹窗（兄弟节点入 Modal 栈，Esc 只关确认层不关主弹窗） */}
    <Modal
      isOpen={confirmMoveOpen}
      onClose={() => setConfirmMoveOpen(false)}
      title="确认永久移动源文件"
      maxWidth="max-w-md"
      icon={<AlertTriangle className="w-4 h-4 text-amber-400" aria-hidden="true" />}
      footer={
        <>
          <ModalFooterButton
            variant="secondary"
            onClick={() => setConfirmMoveOpen(false)}
          >
            取消
          </ModalFooterButton>
          <ModalFooterButton
            variant="destructive"
            onClick={handleConfirmMove}
          >
            <FolderInput className="w-3.5 h-3.5" aria-hidden="true" />
            <span>确认移动</span>
          </ModalFooterButton>
        </>
      }
    >
      <div className="flex flex-col gap-2.5 text-xs text-white/80 leading-relaxed">
        <p>
          即将移动{' '}
          <b className="text-white font-mono tabular-nums">{form.candidates.length}</b>{' '}
          组照片
          {showFileCount && (
            <span className="text-white/60">
              （共 <b className="font-mono tabular-nums">{form.expectedFileCount}</b> 个文件）
            </span>
          )}{' '}
          至目标目录：
        </p>
        <p className="px-2.5 py-1.5 rounded bg-background-base border border-border-default font-mono text-[11px] text-white/90 break-all">
          {form.targetFolder}
        </p>
        <div
          role="note"
          className="flex items-start gap-2 rounded border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-[11px] leading-snug text-rose-100"
        >
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-rose-400" aria-hidden="true" />
          <span>
            写入成功后，源目录中的对应文件（含 XMP / ACR 旁车）将被永久删除，不会进入回收站，无法恢复。
          </span>
        </div>
      </div>
    </Modal>
    </>
  );
};
