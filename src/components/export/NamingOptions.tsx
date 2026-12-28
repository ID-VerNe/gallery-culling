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

interface NamingOptionsProps {
  filenameTemplate: string;
  subfolderTemplate: string;
  seqStart: number;
  seqPadding: number;
  onChangeFilenameTemplate: (v: string) => void;
  onChangeSubfolderTemplate: (v: string) => void;
  onChangeSeqStart: (v: number) => void;
  onChangeSeqPadding: (v: number) => void;
  templateError: string | null;
  previewPath: string | null;
  disabled?: boolean;
}

export const NamingOptions: React.FC<NamingOptionsProps> = ({
  filenameTemplate,
  subfolderTemplate,
  seqStart,
  seqPadding,
  onChangeFilenameTemplate,
  onChangeSubfolderTemplate,
  onChangeSeqStart,
  onChangeSeqPadding,
  templateError,
  previewPath,
  disabled = false,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [activeField, setActiveField] = useState<'filename' | 'subfolder'>('filename');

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
        <div className="px-2.5 pb-2.5 pt-1 border-t border-border-default flex flex-col gap-2.5">
          {/* 可点击插入的令牌芯片 */}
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
                  className="focus-ring px-2 py-0.5 rounded bg-background-surface-hover hover:bg-white/15 border border-border-default text-[11px] font-mono text-white/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  {item.token}
                </button>
              ))}
            </div>
          </div>

          {/* 文件名与子目录模板输入 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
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
                placeholder="留空沿用原名，如 {date}_{original}_{seq}"
                className="focus-ring bg-background-surface border border-border-default rounded px-2.5 py-1 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-40"
              />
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
                placeholder="留空保持原相对子目录，如 {date}/{camera}"
                className="focus-ring bg-background-surface border border-border-default rounded px-2.5 py-1 text-white font-mono text-xs outline-none focus:border-white/40 disabled:opacity-40"
              />
            </div>
          </div>

          {/* 序列起始值与补零位数 */}
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-white/70">
            <label htmlFor="export-seq-start" className="flex items-center gap-1.5">
              <span>序号起始</span>
              <input
                id="export-seq-start"
                type="number"
                min={0}
                step={1}
                value={seqStart}
                onChange={(e) => onChangeSeqStart(Number(e.target.value))}
                disabled={disabled}
                className="focus-ring w-16 bg-background-surface border border-border-default rounded px-2 py-0.5 text-white font-mono text-xs tabular-nums outline-none focus:border-white/40 disabled:opacity-40"
              />
            </label>

            <label htmlFor="export-seq-padding" className="flex items-center gap-1.5">
              <span>补零位数</span>
              <input
                id="export-seq-padding"
                type="number"
                min={SEQ_PADDING_MIN}
                max={SEQ_PADDING_MAX}
                step={1}
                value={seqPadding}
                onChange={(e) => onChangeSeqPadding(Number(e.target.value))}
                disabled={disabled}
                className="focus-ring w-14 bg-background-surface border border-border-default rounded px-2 py-0.5 text-white font-mono text-xs tabular-nums outline-none focus:border-white/40 disabled:opacity-40"
              />
            </label>
          </div>

          {templateError && (
            <p role="alert" className="text-[11px] text-red-300/90">
              {templateError}
            </p>
          )}

          {/* 实时首张路径预览 */}
          <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-background-surface border border-border-default text-[11px]">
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
