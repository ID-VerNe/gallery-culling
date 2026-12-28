/**
 * 批量导出命名与子目录模板的纯前端校验与预览解析（与后端 `commands/export.rs` 同口径）。
 *
 * 后端仍是最终安全边界（CWE-22 校验在 Rust 侧无条件执行），前端镜像这份规则是为了：
 *  1. 用户输入非法路径段（如 `..`、绝对路径、非法字符）时立即给出行内提示并阻断提交；
 *  2. 实时预览第一张候选照片的最终输出路径，让令牌效果所见即所得。
 */
import type { ExportMode, PhotoGroupInfo, RenderFormat } from '../../types';
import { clampSeqPadding, clampSeqStart } from './exportConfig';

const INVALID_PATH_CHAR_RE = /[<>:"|?*\0]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/** 校验静态模板输入是否包含路径穿越或非法字符；返回 null 表示合法。 */
export function validateTemplateInput(
  filenameTemplate: string,
  subfolderTemplate: string,
): string | null {
  const fname = filenameTemplate.trim();
  if (fname) {
    if (
      fname.includes('/') ||
      fname.includes('\\') ||
      fname.includes('..') ||
      fname === '.' ||
      INVALID_PATH_CHAR_RE.test(fname) ||
      WINDOWS_DRIVE_RE.test(fname)
    ) {
      return '文件名模板不能包含路径分隔符（/、\\）、.. 或非法字符（<>:"|?*）';
    }
  }

  const sub = subfolderTemplate.trim();
  if (sub) {
    if (sub.startsWith('/') || sub.startsWith('\\') || WINDOWS_DRIVE_RE.test(sub)) {
      return '子目录模板必须是相对路径，不能以 /、\\ 或盘符开头';
    }
    for (const seg of sub.split(/[/\\]/)) {
      if (!seg) {
        return '子目录模板不能包含空的路径段（如连续的 // 或末尾 /）';
      }
      if (seg === '.' || seg === '..' || WINDOWS_DRIVE_RE.test(seg)) {
        return '子目录模板不能包含 .、.. 或盘符引用';
      }
      if (INVALID_PATH_CHAR_RE.test(seg)) {
        return '子目录模板包含非法路径字符（<>:"|?*）';
      }
    }
  }

  return null;
}

function sanitizeTokenValue(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[/\\<>:"|?*\0]/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

function extractDateToken(dateTime?: string): string {
  if (!dateTime) return 'unknown-date';
  const trimmed = dateTime.trim();
  if (trimmed.length >= 10) {
    const prefix = trimmed.slice(0, 10).replace(/:/g, '-');
    if (/^\d{4}-\d{2}-\d{2}$/.test(prefix)) return prefix;
  }
  return 'unknown-date';
}

function applyTokens(
  template: string,
  group: PhotoGroupInfo,
  seqStart: number,
  seqPadding: number,
): string {
  const date = extractDateToken(group.exif?.dateTime);
  const seq = String(clampSeqStart(seqStart)).padStart(clampSeqPadding(seqPadding), '0');
  const camera = sanitizeTokenValue(group.exif?.cameraModel ?? '') || 'UnknownCamera';
  const original = sanitizeTokenValue(group.baseName) || 'photo';
  const rating = `${group.rating}s`;
  const label = sanitizeTokenValue(group.label ?? '') || 'None';

  return template
    .split('{date}').join(date)
    .split('{seq}').join(seq)
    .split('{camera}').join(camera)
    .split('{original}').join(original)
    .split('{rating}').join(rating)
    .split('{label}').join(label);
}

/** 计算给定候选组的相对输出子目录（用于前端目标目录冲突检测与实时预览）。 */
export function resolvePreviewSubdir(
  group: PhotoGroupInfo,
  subfolderTemplate: string,
  seqStart: number,
  seqPadding: number,
): string {
  const sub = subfolderTemplate.trim();
  if (!sub) {
    return group.relativeDir?.trim() ?? '';
  }
  const parts: string[] = [];
  for (const rawSeg of sub.split(/[/\\]/)) {
    const replaced = applyTokens(rawSeg, group, seqStart, seqPadding);
    const cleaned = sanitizeTokenValue(replaced);
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('/');
}

/** 计算首张候选照片的相对输出路径预览（例如 `2026-05-10/IMG_0001_0001.NEF`）。 */
export function resolveExportPreviewPath(args: {
  group: PhotoGroupInfo;
  mode: ExportMode;
  includeRaw: boolean;
  includeJpg: boolean;
  renderFormat: RenderFormat;
  filenameTemplate: string;
  subfolderTemplate: string;
  seqStart: number;
  seqPadding: number;
}): string {
  const {
    group,
    mode,
    includeRaw,
    includeJpg,
    renderFormat,
    filenameTemplate,
    subfolderTemplate,
    seqStart,
    seqPadding,
  } = args;

  const subdir = resolvePreviewSubdir(group, subfolderTemplate, seqStart, seqPadding);
  const trimmedFname = filenameTemplate.trim();
  const stem = trimmedFname
    ? sanitizeTokenValue(applyTokens(trimmedFname, group, seqStart, seqPadding)) || group.baseName
    : group.baseName;

  let ext = 'jpg';
  if (mode === 'render') {
    ext = renderFormat;
  } else if (includeRaw && group.raw?.extension) {
    ext = group.raw.extension.replace(/^\./, '');
  } else if (includeJpg && group.jpg?.extension) {
    ext = group.jpg.extension.replace(/^\./, '');
  } else if (group.raw?.extension) {
    ext = group.raw.extension.replace(/^\./, '');
  } else if (group.jpg?.extension) {
    ext = group.jpg.extension.replace(/^\./, '');
  }

  const fileName = `${stem}.${ext}`;
  return subdir ? `${subdir}/${fileName}` : fileName;
}
