/**
 * 右侧栏只读 EXIF 与文件信息检查面板（390px，快捷键 Shift+I 切换，Esc 关闭）。
 *
 * 分组展示：
 * 1. 相机与镜头（Camera & Lens）
 * 2. 曝光与拍摄（Exposure & Shooting）
 * 3. 图像与色彩（Image & Color）
 * 4. 文件与旁车（File & Sidecars，含 PhotoFileInfo 与 RAW/JPG/XMP/ACR 徽标）
 *
 * 严格只读：手动镜头元数据编辑统一留在 `MetadataEditorModal`（快捷键 G），
 * 面板顶部提供直达入口，避免双处编辑状态分叉。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Copy,
  FileText,
  Image as ImageIcon,
  Info,
  SlidersHorizontal,
  SunMedium,
  X,
} from 'lucide-react';
import type { PhotoFileInfo, PhotoGroupInfo } from '../types';

export interface ExifInspectorPanelProps {
  group?: PhotoGroupInfo;
  onClose: () => void;
  onOpenMetadataEditor?: () => void;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatFileMtime(mtimeSec: number): string {
  if (!Number.isFinite(mtimeSec) || mtimeSec <= 0) return '—';
  const d = new Date(mtimeSec * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function orientationLabel(orientation?: number): string | undefined {
  switch (orientation) {
    case 1:
      return '正常 (1)';
    case 3:
      return '旋转 180° (3)';
    case 6:
      return '顺时针 90° (6)';
    case 8:
      return '逆时针 90° (8)';
    default:
      return orientation !== undefined ? String(orientation) : undefined;
  }
}

interface FieldRowProps {
  label: string;
  value?: string | null;
  mono?: boolean;
  copiedKey: string | null;
  rowKey: string;
  onCopy: (key: string, value: string) => void;
}

const FieldRow: React.FC<FieldRowProps> = ({
  label,
  value,
  mono = false,
  copiedKey,
  rowKey,
  onCopy,
}) => {
  const display = value && value.trim().length > 0 ? value : '—';
  const canCopy = Boolean(value && value.trim().length > 0);
  const isCopied = copiedKey === rowKey;

  return (
    <div className="flex items-start justify-between gap-2 py-1 border-b border-border-subtle last:border-b-0">
      <span className="text-[11px] text-white/55 shrink-0 pt-0.5">{label}</span>
      <div className="flex items-center gap-1 min-w-0 justify-end">
        <span
          className={`text-xs text-white/90 text-right break-all ${
            mono ? 'font-mono tabular-nums' : ''
          }`}
          title={canCopy ? display : undefined}
        >
          {display}
        </span>
        {canCopy && (
          <button
            type="button"
            onClick={() => onCopy(rowKey, value!)}
            className="focus-ring p-1 rounded text-white/45 hover:text-white hover:bg-white/10 transition-colors shrink-0"
            title={`复制${label}`}
            aria-label={`复制${label}`}
          >
            {isCopied ? (
              <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
          </button>
        )}
      </div>
    </div>
  );
};

interface SectionProps {
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}

const InspectorSection: React.FC<SectionProps> = ({ title, icon, children }) => (
  <section className="rounded-md bg-background-surface border border-border-default px-3 py-2.5 flex flex-col gap-1">
    <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-white/65 mb-1">
      {icon}
      <span>{title}</span>
    </h3>
    <div>{children}</div>
  </section>
);

export const ExifInspectorPanel: React.FC<ExifInspectorPanelProps> = ({
  group,
  onClose,
  onOpenMetadataEditor,
}) => {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback((key: string, value: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => {});
    }
    setCopiedKey(key);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopiedKey(null);
      timerRef.current = null;
    }, 1500);
  }, []);

  const exif = group?.exif;
  const primaryFile: PhotoFileInfo | undefined = group?.raw ?? group?.jpg;
  const secondaryFile: PhotoFileInfo | undefined =
    group?.raw && group?.jpg ? group.jpg : undefined;

  const dimensionsText =
    exif?.pixelWidth && exif?.pixelHeight
      ? `${exif.pixelWidth} × ${exif.pixelHeight} (${((exif.pixelWidth * exif.pixelHeight) / 1_000_000).toFixed(1)} MP)`
      : undefined;

  return (
    <aside
      id="exif-inspector-panel"
      aria-label="EXIF 与文件信息面板"
      className="h-full w-full flex flex-col bg-background-base border-l border-border-default text-white select-text"
    >
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-border-default bg-background-header flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Info className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-white">EXIF 与文件信息</div>
            {group && (
              <div className="text-[10px] font-mono text-white/60 truncate" title={group.baseName}>
                {group.baseName}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {onOpenMetadataEditor && group && (
            <button
              type="button"
              onClick={onOpenMetadataEditor}
              className="focus-ring flex items-center gap-1 px-2 py-1 rounded-md text-[11px] bg-background-surface-hover hover:bg-white/10 text-white/85 hover:text-white transition-colors"
              title="打开手动镜头与元数据编辑器 (快捷键 G)"
              aria-label="编辑镜头元数据"
              aria-keyshortcuts="G"
            >
              <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
              <span>编辑镜头 (G)</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="focus-ring p-1 rounded-md text-white/60 hover:text-white hover:bg-white/10 transition-colors"
            title="关闭 EXIF 信息面板 (Esc 或 Shift+I)"
            aria-label="关闭 EXIF 信息面板"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3">
        {!group ? (
          <div className="flex-1 flex items-center justify-center text-xs text-white/50">
            当前没有选中照片
          </div>
        ) : (
          <>
            {/* Sidecar & Format Badges */}
            <div className="flex items-center flex-wrap gap-1.5" data-testid="exif-sidecar-badges">
              {group.raw && (
                <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-amber-200 font-mono text-[10px] font-semibold">
                  RAW · {group.raw.extension.toUpperCase()}
                </span>
              )}
              {group.jpg && (
                <span className="px-2 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 text-sky-200 font-mono text-[10px] font-semibold">
                  JPG · {group.jpg.extension.toUpperCase()}
                </span>
              )}
              {group.hasXmp && (
                <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 font-mono text-[10px] font-semibold">
                  XMP
                </span>
              )}
              {group.hasAcr && (
                <span className="px-2 py-0.5 rounded bg-purple-500/20 border border-purple-400/40 text-purple-200 font-mono text-[10px] font-semibold">
                  ACR
                </span>
              )}
              {group.retouched && (
                <span className="px-2 py-0.5 rounded bg-amber-400/20 border border-amber-400/40 text-amber-200 text-[10px] font-semibold">
                  已精修
                </span>
              )}
              {group.edited && (
                <span className="px-2 py-0.5 rounded bg-purple-500/20 border border-purple-400/40 text-purple-200 text-[10px] font-semibold">
                  含成品
                </span>
              )}
            </div>

            {!exif && (
              <div className="rounded-md bg-amber-500/10 border border-amber-400/30 px-3 py-2 text-xs text-amber-200">
                该照片未读取到 EXIF 元数据（可按 G 手动补充镜头信息）。
              </div>
            )}

            {/* 1. Camera & Lens */}
            <InspectorSection
              title="相机与镜头"
              icon={<Camera className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />}
            >
              <FieldRow
                label="厂商"
                value={exif?.cameraMake}
                copiedKey={copiedKey}
                rowKey="cameraMake"
                onCopy={handleCopy}
              />
              <FieldRow
                label="机身型号"
                value={exif?.cameraModel}
                copiedKey={copiedKey}
                rowKey="cameraModel"
                onCopy={handleCopy}
              />
              <FieldRow
                label="镜头型号"
                value={exif?.lensModel}
                copiedKey={copiedKey}
                rowKey="lensModel"
                onCopy={handleCopy}
              />
              <FieldRow
                label="焦距"
                value={exif?.focalLength}
                mono
                copiedKey={copiedKey}
                rowKey="focalLength"
                onCopy={handleCopy}
              />
              <FieldRow
                label="等效 35mm"
                value={exif?.focalLength35mm}
                mono
                copiedKey={copiedKey}
                rowKey="focalLength35mm"
                onCopy={handleCopy}
              />
            </InspectorSection>

            {/* 2. Exposure & Shooting */}
            <InspectorSection
              title="曝光与拍摄"
              icon={<SunMedium className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />}
            >
              <FieldRow
                label="快门速度"
                value={exif?.shutterSpeed}
                mono
                copiedKey={copiedKey}
                rowKey="shutterSpeed"
                onCopy={handleCopy}
              />
              <FieldRow
                label="光圈"
                value={exif?.aperture}
                mono
                copiedKey={copiedKey}
                rowKey="aperture"
                onCopy={handleCopy}
              />
              <FieldRow
                label="ISO"
                value={exif?.iso ? `ISO ${exif.iso}` : undefined}
                mono
                copiedKey={copiedKey}
                rowKey="iso"
                onCopy={handleCopy}
              />
              <FieldRow
                label="曝光补偿"
                value={exif?.exposureBias}
                mono
                copiedKey={copiedKey}
                rowKey="exposureBias"
                onCopy={handleCopy}
              />
              <FieldRow
                label="曝光模式"
                value={exif?.exposureProgram}
                copiedKey={copiedKey}
                rowKey="exposureProgram"
                onCopy={handleCopy}
              />
              <FieldRow
                label="测光模式"
                value={exif?.meteringMode}
                copiedKey={copiedKey}
                rowKey="meteringMode"
                onCopy={handleCopy}
              />
              <FieldRow
                label="白平衡"
                value={exif?.whiteBalance}
                copiedKey={copiedKey}
                rowKey="whiteBalance"
                onCopy={handleCopy}
              />
              <FieldRow
                label="闪光灯"
                value={exif?.flash}
                copiedKey={copiedKey}
                rowKey="flash"
                onCopy={handleCopy}
              />
              <FieldRow
                label="拍摄时间"
                value={exif?.dateTime}
                mono
                copiedKey={copiedKey}
                rowKey="dateTime"
                onCopy={handleCopy}
              />
            </InspectorSection>

            {/* 3. Image & Color */}
            <InspectorSection
              title="图像与色彩"
              icon={<ImageIcon className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />}
            >
              <FieldRow
                label="像素尺寸"
                value={dimensionsText}
                mono
                copiedKey={copiedKey}
                rowKey="dimensions"
                onCopy={handleCopy}
              />
              <FieldRow
                label="色彩空间"
                value={exif?.colorSpace}
                copiedKey={copiedKey}
                rowKey="colorSpace"
                onCopy={handleCopy}
              />
              <FieldRow
                label="方向"
                value={orientationLabel(exif?.orientation)}
                copiedKey={copiedKey}
                rowKey="orientation"
                onCopy={handleCopy}
              />
            </InspectorSection>

            {/* 4. File Details */}
            <InspectorSection
              title="文件详情"
              icon={<FileText className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />}
            >
              {primaryFile && (
                <>
                  <FieldRow
                    label="文件名"
                    value={primaryFile.name}
                    mono
                    copiedKey={copiedKey}
                    rowKey="fileName"
                    onCopy={handleCopy}
                  />
                  <FieldRow
                    label="扩展名"
                    value={primaryFile.extension.toUpperCase()}
                    mono
                    copiedKey={copiedKey}
                    rowKey="fileExt"
                    onCopy={handleCopy}
                  />
                  <FieldRow
                    label="文件大小"
                    value={formatFileSize(primaryFile.size)}
                    mono
                    copiedKey={copiedKey}
                    rowKey="fileSize"
                    onCopy={handleCopy}
                  />
                  <FieldRow
                    label="修改时间"
                    value={formatFileMtime(primaryFile.mtime)}
                    mono
                    copiedKey={copiedKey}
                    rowKey="fileMtime"
                    onCopy={handleCopy}
                  />
                  <FieldRow
                    label="完整路径"
                    value={primaryFile.path}
                    mono
                    copiedKey={copiedKey}
                    rowKey="filePath"
                    onCopy={handleCopy}
                  />
                </>
              )}
              {secondaryFile && (
                <>
                  <FieldRow
                    label="配对 JPG"
                    value={`${secondaryFile.name} (${formatFileSize(secondaryFile.size)})`}
                    mono
                    copiedKey={copiedKey}
                    rowKey="jpgName"
                    onCopy={handleCopy}
                  />
                  <FieldRow
                    label="JPG 路径"
                    value={secondaryFile.path}
                    mono
                    copiedKey={copiedKey}
                    rowKey="jpgPath"
                    onCopy={handleCopy}
                  />
                </>
              )}
              {group.relativeDir && (
                <FieldRow
                  label="子目录"
                  value={group.relativeDir}
                  mono
                  copiedKey={copiedKey}
                  rowKey="relativeDir"
                  onCopy={handleCopy}
                />
              )}
            </InspectorSection>
          </>
        )}
      </div>
    </aside>
  );
};
