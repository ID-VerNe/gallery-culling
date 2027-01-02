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

export interface TemplateFieldErrors {
  filenameError: string | null;
  subfolderError: string | null;
}

/** 分别校验文件名模板与子目录模板的非法路径段/字符，便于按字段绑定 aria-invalid / aria-describedby。 */
export function validateTemplateFields(
  filenameTemplate: string,
  subfolderTemplate: string,
): TemplateFieldErrors {
  let filenameError: string | null = null;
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
      filenameError = '文件名模板不能包含路径分隔符（/、\\）、.. 或非法字符（<>:"|?*）';
    }
  }

  let subfolderError: string | null = null;
  const sub = subfolderTemplate.trim();
  if (sub) {
    if (sub.startsWith('/') || sub.startsWith('\\') || WINDOWS_DRIVE_RE.test(sub)) {
      subfolderError = '子目录模板必须是相对路径，不能以 /、\\ 或盘符开头';
    } else {
      for (const seg of sub.split(/[/\\]/)) {
        if (!seg) {
          subfolderError = '子目录模板不能包含空的路径段（如连续的 // 或末尾 /）';
          break;
        }
        if (seg === '.' || seg === '..' || WINDOWS_DRIVE_RE.test(seg)) {
          subfolderError = '子目录模板不能包含 .、.. 或盘符引用';
          break;
        }
        if (INVALID_PATH_CHAR_RE.test(seg)) {
          subfolderError = '子目录模板包含非法路径字符（<>:"|?*）';
          break;
        }
      }
    }
  }

  return { filenameError, subfolderError };
}

/** 校验静态模板输入是否包含路径穿越或非法字符；返回 null 表示合法。 */
export function validateTemplateInput(
  filenameTemplate: string,
  subfolderTemplate: string,
): string | null {
  const { filenameError, subfolderError } = validateTemplateFields(
    filenameTemplate,
    subfolderTemplate,
  );
  return filenameError ?? subfolderError;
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
  const camera = sanitizeTokenValue(group.exif?.cameraModel ?? '') || 'Unknown';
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

interface CompiledSegment {
  text: string;
  hasDate: boolean;
  hasCamera: boolean;
  hasOriginal: boolean;
  hasRating: boolean;
  hasLabel: boolean;
}

export interface CompiledSubfolderTemplate {
  /** 子目录模板为空（解析时回退到 `group.relativeDir`）。 */
  isEmpty: boolean;
  /** 非空且不含逐张动态令牌（仅常量文本和/或 `{seq}`）时的预计算子目录；含动态令牌时为 null。 */
  staticSubdir: string | null;
  /** 按编译结果解析给定照片组的相对子目录，语义与 `resolvePreviewSubdir` 严格一致。 */
  resolve: (group: PhotoGroupInfo) => string;
}

/**
 * 预编译子目录模板：一次性切分路径段、预替换 `{seq}`、标记各段出现的动态令牌。
 *
 * 供 `useExportForm` 在大规模候选集合上避免每次按键重复解析模板与多余令牌计算。
 */
export function compileSubfolderTemplate(
  subfolderTemplate: string,
  seqStart: number,
  seqPadding: number,
): CompiledSubfolderTemplate {
  const sub = subfolderTemplate.trim();
  if (!sub) {
    return {
      isEmpty: true,
      staticSubdir: null,
      resolve: (group) => group.relativeDir?.trim() ?? '',
    };
  }

  const seq = String(clampSeqStart(seqStart)).padStart(clampSeqPadding(seqPadding), '0');
  const rawSegments = sub.split(/[/\\]/);
  const compiledSegments: CompiledSegment[] = [];
  let needsDate = false;
  let needsCamera = false;
  let needsOriginal = false;
  let needsRating = false;
  let needsLabel = false;

  for (const rawSeg of rawSegments) {
    const text = rawSeg.includes('{seq}') ? rawSeg.split('{seq}').join(seq) : rawSeg;
    const hasDate = text.includes('{date}');
    const hasCamera = text.includes('{camera}');
    const hasOriginal = text.includes('{original}');
    const hasRating = text.includes('{rating}');
    const hasLabel = text.includes('{label}');
    if (hasDate) needsDate = true;
    if (hasCamera) needsCamera = true;
    if (hasOriginal) needsOriginal = true;
    if (hasRating) needsRating = true;
    if (hasLabel) needsLabel = true;
    compiledSegments.push({ text, hasDate, hasCamera, hasOriginal, hasRating, hasLabel });
  }

  const isDynamic = needsDate || needsCamera || needsOriginal || needsRating || needsLabel;
  if (!isDynamic) {
    const parts: string[] = [];
    for (const seg of compiledSegments) {
      const cleaned = sanitizeTokenValue(seg.text);
      if (cleaned) parts.push(cleaned);
    }
    const staticSubdir = parts.join('/');
    return {
      isEmpty: false,
      staticSubdir,
      resolve: () => staticSubdir,
    };
  }

  return {
    isEmpty: false,
    staticSubdir: null,
    resolve: (group: PhotoGroupInfo) => {
      const date = needsDate ? extractDateToken(group.exif?.dateTime) : '';
      const camera = needsCamera ? sanitizeTokenValue(group.exif?.cameraModel ?? '') || 'Unknown' : '';
      const original = needsOriginal ? sanitizeTokenValue(group.baseName) || 'photo' : '';
      const rating = needsRating ? `${group.rating}s` : '';
      const label = needsLabel ? sanitizeTokenValue(group.label ?? '') || 'None' : '';

      const parts: string[] = [];
      for (const seg of compiledSegments) {
        let replaced = seg.text;
        if (seg.hasDate) replaced = replaced.split('{date}').join(date);
        if (seg.hasCamera) replaced = replaced.split('{camera}').join(camera);
        if (seg.hasOriginal) replaced = replaced.split('{original}').join(original);
        if (seg.hasRating) replaced = replaced.split('{rating}').join(rating);
        if (seg.hasLabel) replaced = replaced.split('{label}').join(label);
        const cleaned = sanitizeTokenValue(replaced);
        if (cleaned) parts.push(cleaned);
      }
      return parts.join('/');
    },
  };
}

/** 计算给定候选组的相对输出子目录（用于前端目标目录冲突检测与实时预览）。 */
export function resolvePreviewSubdir(
  group: PhotoGroupInfo,
  subfolderTemplate: string,
  seqStart: number,
  seqPadding: number,
): string {
  return compileSubfolderTemplate(subfolderTemplate, seqStart, seqPadding).resolve(group);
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

/** 计算原地批量重命名的目标文件名主干（复用导出令牌解析与非法字符清洗规则）。 */
export function resolveRenameStem(
  template: string,
  group: PhotoGroupInfo,
  seqNumber: number,
  seqPadding: number,
): string {
  const trimmed = template.trim();
  if (!trimmed) return group.baseName;
  return sanitizeTokenValue(applyTokens(trimmed, group, seqNumber, seqPadding)) || group.baseName;
}
