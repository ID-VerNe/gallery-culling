/**
 * 命名与子目录模板配置区（可折叠）—— **纯呈现**。
 *
 * 支持点击令牌按钮向当前焦点输入框插入 `{date}` / `{seq}` / `{camera}` /
 * `{original}` / `{rating}` / `{label}`，并实时展示首张候选照片的输出相对路径。
 */
import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  NAMING_TOKENS,
  SEQ_PADDING_MAX,
  SEQ_PADDING_MIN,
} from './exportConfig';
import { useFieldA11y } from '../FormA11y';

interface NamingOptionsProps {
  filenameTemplate: string;
  subfolderTemplate: string;
  seqStart: number;
  seqPadding: number;
  seqStartText?: string;
  seqPaddingText?: string;
  seqStartNotice?: string | null;
  seqPaddingNotice?: string | null;
  onChangeFilenameTemplate: (v: string) => void;
  onChangeSubfolderTemplate: (v: string) => void;
  onChangeSeqStart?: (v: number) => void;
  onChangeSeqPadding?: (v: number) => void;
  onChangeSeqStartText?: (v: string) => void;
  onChangeSeqPaddingText?: (v: string) => void;
  onCommitSeqStart?: () => void;
  onCommitSeqPadding?: () => void;
  filenameError?: string | null;
  subfolderError?: string | null;
  templateError?: string | null;
  previewPath: string | null;
  disabled?: boolean;
}

export const NamingOptions: React.FC<NamingOptionsProps> = ({
  filenameTemplate,
  subfolderTemplate,
  seqStart,
  seqPadding,
  seqStartText,
  seqPaddingText,
  seqStartNotice = null,
  seqPaddingNotice = null,
  onChangeFilenameTemplate,
  onChangeSubfolderTemplate,
  onChangeSeqStart,
  onChangeSeqPadding,
  onChangeSeqStartText,
  onChangeSeqPaddingText,
  onCommitSeqStart,
  onCommitSeqPadding,
  filenameError,
  subfolderError,
  templateError = null,
  previewPath,
  disabled = false,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [activeField, setActiveField] = useState<'filename' | 'subfolder'>('filename');

  const hasPerFieldErrorProps =
    filenameError !== undefined || subfolderError !== undefined;
  const resolvedFilenameError = hasPerFieldErrorProps
    ? (filenameError ?? null)
    : templateError && templateError.includes('文件名')
      ? templateError
      : null;
  const resolvedSubfolderError = hasPerFieldErrorProps
    ? (subfolderError ?? null)
    : templateError && !resolvedFilenameError
      ? templateError
      : null;

  const filenameA11y = useFieldA11y({
    hasHint: true,
    hasError: !!resolvedFilenameError,
  });
  const subfolderA11y = useFieldA11y({
    hasHint: true,
    hasError: !!resolvedSubfolderError,
  });
  const seqStartA11y = useFieldA11y({
    hasHint: true,
    hasStatus: !!seqStartNotice,
  });
  const seqPaddingA11y = useFieldA11y({
    hasHint: true,
    hasStatus: !!seqPaddingNotice,
  });

  const hasCustom =
    filenameTemplate.trim().length > 0 || subfolderTemplate.trim().length > 0;

  const insertToken = (token: string) => {
    if (disabled) return;
    if (activeField === 'subfolder') {
      onChangeSubfolderTemplate(`${subfolderTemplate}${token}`);
    } else {
      onChangeFilenameTemplate(`${filenameTemplate}${token}`);
    }
  };

  const startDisplayValue = seqStartText ?? String(seqStart);
  const paddingDisplayValue = seqPaddingText ?? String(seqPadding);

  return (
    <div className="bg-background-base border border-border-default rounded">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="focus-ring w-full flex items-center justify-between gap-2 px-2.5 py-2 text-left text-white/80 hover:bg-background-surface-hover rounded transition-colors"
      >
        <span className="flex items-center gap-1.5 font-medium">
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
          )}
          <span>命名与子目录模板</span>
        </span>
        <span className="text-[11px] text-white/50 truncate">
          {hasCustom ? '已启用自定义模板' : '可选：按令牌重命名或分目录'}
        </span>
      </button>

      {expanded && (
        <div className="px-2.5 pb-2.5 pt-2 border-t border-border-default flex flex-col gap-2.5">
          {/* 文件名与子目录模板输入（置于令牌芯片之前，保持顺向 Tab 焦点序 · WCAG SC 2.4.3） */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1">
              <label
                htmlFor="export-filename-template"
                className="text-[11px] text-white/70"
              >
                文件名模板（不含扩展名）
              </label>
              <input
                id="export-filename-template"
                type="text"
                value={filenameTemplate}
                onFocus={() => setActiveField('filename')}
                onChange={(e) => onChangeFilenameTemplate(e.target.value)}
                disabled={disabled}
                placeholder="例如 {date}_{original}_{seq}"
                {...filenameA11y.inputProps}
                className="focus-ring bg-background-surface border border-border-default rounded px-2.5 py-1 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-40"
              />
              <p id={filenameA11y.hintId} className="text-[11px] text-white/50 leading-snug">
                留空沿用原名；示例：<span className="font-mono">{'{date}_{original}_{seq}'}</span>
              </p>
              {resolvedFilenameError && (
                <p
                  id={filenameA11y.errorId}
                  role="alert"
                  className="text-[11px] text-red-300/90 leading-snug"
                >
                  {resolvedFilenameError}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <label
                htmlFor="export-subfolder-template"
                className="text-[11px] text-white/70"
              >
                子目录模板（/ 分隔）
              </label>
              <input
                id="export-subfolder-template"
                type="text"
                value={subfolderTemplate}
                onFocus={() => setActiveField('subfolder')}
                onChange={(e) => onChangeSubfolderTemplate(e.target.value)}
                disabled={disabled}
                placeholder="例如 {date}/{camera}"
                {...subfolderA11y.inputProps}
                className="focus-ring bg-background-surface border border-border-default rounded px-2.5 py-1 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-40"
              />
              <p id={subfolderA11y.hintId} className="text-[11px] text-white/50 leading-snug">
                留空保持原相对子目录；示例：<span className="font-mono">{'{date}/{camera}'}</span>
              </p>
              {resolvedSubfolderError && (
                <p
                  id={subfolderA11y.errorId}
                  role="alert"
                  className="text-[11px] text-red-300/90 leading-snug"
                >
                  {resolvedSubfolderError}
                </p>
              )}
            </div>
          </div>

          {/* 可点击插入的令牌芯片（位于输入框下方，直接展示中文标签与令牌 · WCAG SC 3.3.2 / SC 2.4.3） */}
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-white/60">
              点击插入令牌到{activeField === 'subfolder' ? '子目录模板' : '文件名模板'}：
            </span>
            <div className="flex flex-wrap gap-1.5">
              {NAMING_TOKENS.map((item) => (
                <button
                  key={item.token}
                  type="button"
                  disabled={disabled}
                  onClick={() => insertToken(item.token)}
                  title={`${item.label}：${item.hint}`}
                  className="focus-ring inline-flex items-center gap-1 px-2 py-0.5 rounded bg-background-surface-hover hover:bg-white/15 border border-border-default text-[11px] text-white/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  <span>{item.label}</span>
                  <span className="font-mono text-white/60">{item.token}</span>
                </button>
              ))}
            </div>
          </div>

          {/* 序列起始值与补零位数（常驻范围提示 + 失焦规整说明，静态 aria-describedby 不抢 live region） */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px] text-white/70">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <label htmlFor="export-seq-start" className="shrink-0">
                  序号起始
                </label>
                <input
                  id="export-seq-start"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={startDisplayValue}
                  onChange={(e) => {
                    if (onChangeSeqStartText) {
                      onChangeSeqStartText(e.target.value);
                    } else {
                      onChangeSeqStart?.(Number(e.target.value));
                    }
                  }}
                  onBlur={onCommitSeqStart}
                  disabled={disabled}
                  {...seqStartA11y.inputProps}
                  className="focus-ring w-20 bg-background-surface border border-border-default rounded px-2 py-0.5 text-white font-mono text-xs tabular-nums outline-none focus:border-white/40 disabled:opacity-40"
                />
                <span id={seqStartA11y.hintId} className="text-white/50">
                  允许 &gt;= 0
                </span>
              </div>
              {seqStartNotice && (
                <p id={seqStartA11y.statusId} className="text-amber-200/80 leading-snug">
                  {seqStartNotice}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <label htmlFor="export-seq-padding" className="shrink-0">
                  补零位数
                </label>
                <input
                  id="export-seq-padding"
                  type="number"
                  inputMode="numeric"
                  min={SEQ_PADDING_MIN}
                  max={SEQ_PADDING_MAX}
                  step={1}
                  value={paddingDisplayValue}
                  onChange={(e) => {
                    if (onChangeSeqPaddingText) {
                      onChangeSeqPaddingText(e.target.value);
                    } else {
                      onChangeSeqPadding?.(Number(e.target.value));
                    }
                  }}
                  onBlur={onCommitSeqPadding}
                  disabled={disabled}
                  {...seqPaddingA11y.inputProps}
                  className="focus-ring w-16 bg-background-surface border border-border-default rounded px-2 py-0.5 text-white font-mono text-xs tabular-nums outline-none focus:border-white/40 disabled:opacity-40"
                />
                <span id={seqPaddingA11y.hintId} className="text-white/50">
                  允许 {SEQ_PADDING_MIN}–{SEQ_PADDING_MAX}
                </span>
              </div>
              {seqPaddingNotice && (
                <p id={seqPaddingA11y.statusId} className="text-amber-200/80 leading-snug">
                  {seqPaddingNotice}
                </p>
              )}
            </div>
          </div>

          {/* 实时首张路径预览（role="status" + aria-atomic="true"，不额外声明 aria-live 以免与进度条冲突） */}
          <div
            role="status"
            aria-atomic="true"
            className="flex items-center gap-1.5 px-2 py-1 rounded bg-background-surface border border-border-default text-[11px]"
          >
            <span className="text-white/50 shrink-0">输出预览：</span>
            <span
              className="font-mono text-white/80 truncate"
              title={previewPath ?? undefined}
            >
              {previewPath ?? '暂无候选照片'}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
