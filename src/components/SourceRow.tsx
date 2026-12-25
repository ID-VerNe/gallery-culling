import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Aperture, ChevronDown, FolderOpen, RefreshCw, Settings } from 'lucide-react';
import type { FolderProbe } from '../types';
import { folderDisplayName, folderProbeSummary } from '../utils/folderDetection';

/**
 * Row 1 — 照片从哪来 + 系统入口。
 *
 * 与 `ToolbarRow` 的边界是语义性的而非任意的：本行只回答"扫哪里"，
 * 另一行只回答"看什么 / 做什么"。两者之间不共享任何局部变量。
 *
 * 注意：扫描按钮在本行，**不在** ToolbarRow —— 旧计划文档把扫描按钮
 * 记在 ToolbarRow 是错的，会把 UX-14（扫描进度文案）的接线落到错误的一行。
 */
export interface SourceRowProps {
  jpgFolder: string;
  rawFolder: string;
  onJpgFolderChange: (val: string) => void;
  onRawFolderChange: (val: string) => void;
  onBrowseJpg: () => void;
  onBrowseRaw: () => void;
  /**
   * #66：选一个文件夹 → 识别 JPG / RAW / 混合 → 自动填两个源并开始扫描。
   * 两个手动输入框收纳在目录药丸弹层中作为覆盖入口。
   */
  onBrowseAuto: () => void;
  /** #66：最近一次自动识别结果；null 表示用户正在手动填路径。 */
  folderDetection?: FolderProbe | null;
  onScan: () => void;
  isLoading: boolean;
  /** UX-14：扫描进度。缺省时按钮只显示「扫描中…」，有值时显示「已发现 N 张」。 */
  scanProgress?: { processed: number; total: number };
  /** UX-15：扫描失败的错误文案。缺省表示没有失败。 */
  scanError?: string | null;
  onDismissScanError?: () => void;
  onOpenSettingsModal: () => void;
  /**
   * FR-09：扫描被其它长任务挡住的原因（常驻文案，不是 title）。
   *
   * disabled 按钮不可聚焦，读屏拿不到 title —— 原因必须画在屏幕上。
   * null/缺省表示没有被挡。
   */
  scanBlockedReason?: string | null;
}

/** 弹层内「标签 + 路径输入 + 浏览按钮」的文件夹选择器。 */
const FolderInput: React.FC<{
  id: string;
  label: string;
  value: string;
  placeholder: string;
  ariaLabel: string;
  browseTitle: string;
  browseAriaLabel: string;
  onChange: (val: string) => void;
  onBrowse: () => void;
}> = ({
  id,
  label,
  value,
  placeholder,
  ariaLabel,
  browseTitle,
  browseAriaLabel,
  onChange,
  onBrowse,
}) => (
  <div>
    <label htmlFor={id} className="block text-[11px] font-medium text-white/60 mb-1.5 cursor-pointer">
      {label}
    </label>
    <div className="flex items-center gap-1.5">
      <input
        id={id}
        type="text"
        className="flex-1 h-8 px-2.5 rounded-lg bg-background-base border border-border-default text-xs font-mono text-white placeholder:text-white/30 focus:outline-none focus-ring min-w-0"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
      />
      <button
        type="button"
        onClick={onBrowse}
        className="focus-ring h-8 w-8 rounded-lg bg-background-surface-hover hover:bg-white/10 border border-border-default flex items-center justify-center text-white/80 hover:text-white active:scale-[0.96] transition-transform shrink-0"
        title={browseTitle}
        aria-label={browseAriaLabel}
      >
        <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>
  </div>
);

export const SourceRow: React.FC<SourceRowProps> = ({
  jpgFolder,
  rawFolder,
  onJpgFolderChange,
  onRawFolderChange,
  onBrowseJpg,
  onBrowseRaw,
  onBrowseAuto,
  folderDetection,
  onScan,
  isLoading,
  scanProgress,
  scanError,
  onDismissScanError,
  onOpenSettingsModal,
  scanBlockedReason,
}) => {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverContainerRef = useRef<HTMLDivElement>(null);
  const pillButtonRef = useRef<HTMLButtonElement>(null);
  const wasLoadingRef = useRef(isLoading);

  const closePopover = useCallback((returnFocus = true) => {
    setPopoverOpen(false);
    if (returnFocus) {
      pillButtonRef.current?.focus();
    }
  }, []);

  // 扫描启动时自动收起弹层，并将键盘焦点归还给目录药丸按钮。
  useEffect(() => {
    const scanStarted = !wasLoadingRef.current && isLoading;
    wasLoadingRef.current = isLoading;
    if (scanStarted && popoverOpen) {
      closePopover(true);
    }
  }, [isLoading, popoverOpen, closePopover]);

  // Escape 或点击外部关闭弹层并归还焦点。
  useEffect(() => {
    if (!popoverOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePopover(true);
      }
    };
    const handleMouseDown = (e: MouseEvent) => {
      if (
        popoverContainerRef.current &&
        !popoverContainerRef.current.contains(e.target as Node)
      ) {
        closePopover(true);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [popoverOpen, closePopover]);

  // UX-15：失败态优先于一切 —— 禁用扫描按钮并把原因说清楚，
  // 否则用户只看到按钮转圈结束却不知道出了什么事。
  const hasError = !!scanError;
  const blocked = !!scanBlockedReason;
  const scanned = scanProgress ? scanProgress.processed : 0;
  const total = scanProgress ? scanProgress.total : 0;
  const detectionSummary = folderDetection ? folderProbeSummary(folderDetection) : null;
  const activeFolderPath = jpgFolder.trim() || rawFolder.trim();
  const displayFolderName = activeFolderPath
    ? folderDisplayName(activeFolderPath)
    : '未选择文件夹';

  const handlePopoverRescan = () => {
    closePopover(true);
    onScan();
  };

  return (
    <div className="flex items-center gap-2 min-w-0">
      {/* 应用标识（A11）：截图 / 切窗时能一眼答出"这是什么应用"。 */}
      <div
        role="img"
        aria-label="Gallery Culling — 摄影选片工具"
        className="flex items-center gap-1.5 pl-1 pr-0.5 shrink-0 select-none"
        title="Gallery Culling — 摄影选片工具"
      >
        <Aperture className="w-4 h-4 text-white/80" aria-hidden="true" />
        <span className="text-[11px] font-semibold text-white/90 whitespace-nowrap hidden md:inline">
          Gallery Culling
        </span>
      </div>

      {/* 可折叠目录来源药丸 + 锚定弹层（展开后可分别编辑 JPG / RAW 路径） */}
      <div ref={popoverContainerRef} className="relative flex items-center min-w-0">
        <button
          ref={pillButtonRef}
          id="topbar-source-pill"
          data-testid="topbar-source-pill"
          type="button"
          onClick={() => setPopoverOpen((prev) => !prev)}
          aria-expanded={popoverOpen}
          aria-haspopup="dialog"
          aria-controls="topbar-source-popover"
          aria-label={`目录设置：${displayFolderName}${detectionSummary ? `，${detectionSummary}` : ''}`}
          title={
            activeFolderPath
              ? `${activeFolderPath}${detectionSummary ? `（${detectionSummary}）` : ''}`
              : '点击设置或分别指定 JPG / RAW 目录'
          }
          className="focus-ring h-7 px-2.5 rounded-lg bg-background-surface-hover hover:bg-white/10 border border-border-default flex items-center gap-1.5 text-xs transition-colors min-w-0 max-w-[440px]"
        >
          <FolderOpen className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
          <span
            className={`font-medium truncate ${
              activeFolderPath ? 'text-white' : 'text-white/60'
            }`}
          >
            {displayFolderName}
          </span>
          {detectionSummary && (
            <>
              <span className="text-white/30 shrink-0" aria-hidden="true">
                ·
              </span>
              <span
                role="status"
                data-testid="topbar-folder-detection"
                className={`truncate ${
                  folderDetection?.mode === 'empty' ? 'text-amber-200/90' : 'text-white/60'
                }`}
                title={`自动识别：${detectionSummary}`}
              >
                <span className="sr-only">已识别 </span>
                {detectionSummary}
              </span>
            </>
          )}
          <ChevronDown
            className={`w-3.5 h-3.5 text-white/60 shrink-0 transition-transform ${
              popoverOpen ? 'rotate-180' : ''
            }`}
            aria-hidden="true"
          />
        </button>

        {popoverOpen && (
          <div
            id="topbar-source-popover"
            data-testid="topbar-source-popover"
            role="dialog"
            aria-label="目录设置"
            className="absolute left-0 top-full mt-2 w-[420px] max-w-[calc(100vw-24px)] rounded-xl bg-background-toast border border-border-default shadow-2xl shadow-black/80 p-3.5 z-50"
          >
            <div className="space-y-3">
              <FolderInput
                id="topbar-jpg-input"
                label="JPG 目录"
                value={jpgFolder}
                placeholder="选择或输入 JPG 文件夹路径…"
                ariaLabel="JPG 照片文件夹路径"
                browseTitle="浏览 JPG 文件夹"
                browseAriaLabel="浏览选择 JPG 文件夹"
                onChange={onJpgFolderChange}
                onBrowse={onBrowseJpg}
              />

              <FolderInput
                id="topbar-raw-input"
                label="RAW 目录（可选）"
                value={rawFolder}
                placeholder="可选：RAW 文件夹路径…"
                ariaLabel="RAW 原片文件夹路径（可选）"
                browseTitle="浏览 RAW 文件夹"
                browseAriaLabel="浏览选择 RAW 文件夹"
                onChange={onRawFolderChange}
                onBrowse={onBrowseRaw}
              />

              <div className="pt-2 border-t border-border-subtle flex items-center justify-between gap-3">
                <span className="text-[11px] text-white/50">选择文件夹后将自动开始扫描</span>
                <button
                  type="button"
                  onClick={handlePopoverRescan}
                  disabled={isLoading || hasError || blocked || !jpgFolder.trim()}
                  aria-label="按当前路径重新扫描"
                  className="focus-ring h-7 px-3 rounded-md bg-white hover:bg-white/90 text-black active:scale-[0.96] disabled:bg-white/10 disabled:text-white/40 disabled:cursor-not-allowed text-xs font-medium transition-transform shrink-0"
                >
                  重新扫描
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* #66 主入口：一个文件夹就够了。选完即自动识别并开始扫描。 */}
      <button
        type="button"
        onClick={onBrowseAuto}
        className="focus-ring h-7 flex items-center gap-1.5 px-2.5 bg-background-surface-hover hover:bg-white/10 border border-border-subtle text-white/90 active:scale-[0.96] rounded-lg transition-transform shrink-0 whitespace-nowrap"
        title="打开一个文件夹，自动识别 JPG / RAW / 混合并立即开始扫描"
        aria-label="打开文件夹并自动识别 JPG / RAW"
      >
        <FolderOpen className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
        <span>打开文件夹</span>
      </button>

      {/* Scan / Refresh */}
      <button
        type="button"
        onClick={onScan}
        disabled={isLoading || hasError || blocked || !jpgFolder.trim()}
        className="focus-ring h-7 flex items-center gap-1.5 px-2.5 bg-background-surface-hover hover:bg-white/10 border border-border-subtle text-white/90 active:scale-[0.96] disabled:bg-white/10 disabled:text-white/40 disabled:cursor-not-allowed rounded-lg font-medium transition-transform shrink-0 whitespace-nowrap"
        aria-label={isLoading ? '正在扫描照片目录' : '扫描照片目录'}
        aria-live="polite"
        title={
          hasError
            ? scanError!
            : isLoading
              ? '正在扫描照片目录…'
              : blocked
                ? scanBlockedReason!
                : !jpgFolder.trim()
                  ? '请先选择或输入 JPG 文件夹'
                  : '扫描照片目录'
        }
      >
        <RefreshCw
          className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`}
          aria-hidden="true"
        />
        {/* UX-14：扫描中给出实时的「已发现 N 张」，而不是一个不动的转圈。 */}
        <span className="pb-[1px]">
          {isLoading
            ? total > 0
              ? `已发现 ${scanned} 张…`
              : '扫描中…'
            : '扫描照片'}
        </span>
      </button>

      {/* FR-09：被别的长任务挡住时常驻显示原因。
          不能只放 title —— disabled 按钮不可聚焦，键盘与读屏都拿不到。 */}
      {blocked && !hasError && (
        <span
          role="status"
          className="text-[10px] leading-tight text-amber-200/90 max-w-[150px] shrink-0"
        >
          {scanBlockedReason}
        </span>
      )}

      {/* UX-15：失败原因用 role=alert 说出来，并给出关闭入口（否则用户只能靠猜）。 */}
      {hasError && (
        <div
          role="alert"
          data-testid="topbar-scan-error"
          className="flex items-center gap-1.5 text-[11px] text-red-300 min-w-0 truncate"
        >
          <span className="truncate" title={scanError!}>
            {scanError}
          </span>
          {onDismissScanError && (
            <button
              type="button"
              onClick={onDismissScanError}
              className="focus-ring text-red-300/70 hover:text-red-200 shrink-0 underline"
              title="忽略此错误"
              aria-label="忽略扫描错误"
            >
              忽略
            </button>
          )}
        </div>
      )}

      <div className="ml-auto" />

      {/* Settings */}
      <button
        type="button"
        onClick={onOpenSettingsModal}
        className="focus-ring p-1.5 text-white/60 hover:text-white hover:bg-background-surface-hover rounded-md active:scale-[0.96] transition-transform shrink-0"
        title="设置"
        aria-label="设置"
      >
        <Settings className="w-4 h-4" aria-hidden="true" />
      </button>
    </div>
  );
};