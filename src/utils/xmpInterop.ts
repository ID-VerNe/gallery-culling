import type {
  AppSettings,
  XmpColorLabelSet,
  XmpInteropConfig,
  XmpLabelSetPreset,
} from '../types';

export const XMP_LABEL_SET_PRESETS: Record<
  Exclude<XmpLabelSetPreset, 'custom'>,
  { label: string; values: XmpColorLabelSet }
> = {
  lightroom_en: {
    label: 'Lightroom 英文默认',
    values: {
      red: 'Red',
      yellow: 'Yellow',
      green: 'Green',
      blue: 'Blue',
      purple: 'Purple',
    },
  },
  lightroom_zh_cn: {
    label: 'Lightroom 简体中文',
    values: {
      red: '红色',
      yellow: '黄色',
      green: '绿色',
      blue: '蓝色',
      purple: '紫色',
    },
  },
  adobe_bridge: {
    label: 'Adobe Bridge',
    values: {
      red: 'Select',
      yellow: 'Second',
      green: 'Approved',
      blue: 'Review',
      purple: 'To Do',
    },
  },
};

export const DEFAULT_XMP_INTEROP: XmpInteropConfig = {
  labelSetPreset: 'lightroom_en',
  colorLabels: { ...XMP_LABEL_SET_PRESETS.lightroom_en.values },
  urgencyDualSync: false,
  urgencyReadPrecedence: 'xmp_label',
  pickHandoffMode: 'local_only',
  pickHandoffKeyword: 'Pick',
  pickHandoffRating: 1,
};

export function resolveXmpInterop(
  settings?: Pick<AppSettings, 'xmpInterop'> | null,
): XmpInteropConfig {
  const raw = settings?.xmpInterop;
  if (!raw) {
    return {
      ...DEFAULT_XMP_INTEROP,
      colorLabels: { ...DEFAULT_XMP_INTEROP.colorLabels },
    };
  }
  return {
    labelSetPreset: raw.labelSetPreset || 'lightroom_en',
    colorLabels: {
      red: raw.colorLabels?.red ?? DEFAULT_XMP_INTEROP.colorLabels.red,
      yellow: raw.colorLabels?.yellow ?? DEFAULT_XMP_INTEROP.colorLabels.yellow,
      green: raw.colorLabels?.green ?? DEFAULT_XMP_INTEROP.colorLabels.green,
      blue: raw.colorLabels?.blue ?? DEFAULT_XMP_INTEROP.colorLabels.blue,
      purple: raw.colorLabels?.purple ?? DEFAULT_XMP_INTEROP.colorLabels.purple,
    },
    urgencyDualSync: Boolean(raw.urgencyDualSync),
    urgencyReadPrecedence:
      raw.urgencyReadPrecedence === 'photoshop_urgency'
        ? 'photoshop_urgency'
        : 'xmp_label',
    pickHandoffMode:
      raw.pickHandoffMode === 'xmp_keyword' || raw.pickHandoffMode === 'fallback_rating'
        ? raw.pickHandoffMode
        : 'local_only',
    pickHandoffKeyword: raw.pickHandoffKeyword ?? DEFAULT_XMP_INTEROP.pickHandoffKeyword,
    pickHandoffRating:
      typeof raw.pickHandoffRating === 'number' &&
      raw.pickHandoffRating >= 1 &&
      raw.pickHandoffRating <= 5
        ? Math.round(raw.pickHandoffRating)
        : 1,
  };
}

const SLOT_NAMES: Array<{ key: keyof XmpColorLabelSet; name: string }> = [
  { key: 'red', name: '红色' },
  { key: 'yellow', name: '黄色' },
  { key: 'green', name: '绿色' },
  { key: 'blue', name: '蓝色' },
  { key: 'purple', name: '紫色' },
];

/** 校验 5 个色标槽位非空且互不重复（大小写不敏感）。返回 null 表示合法。 */
export function validateColorLabelSet(set: XmpColorLabelSet): string | null {
  const seen = new Map<string, string>();
  for (const { key, name } of SLOT_NAMES) {
    const val = (set[key] ?? '').trim();
    if (!val) {
      return `「${name}」色标文字不能为空`;
    }
    const lower = val.toLowerCase();
    const dupOf = seen.get(lower);
    if (dupOf) {
      return `色标文字「${val}」在「${dupOf}」与「${name}」中重复`;
    }
    seen.set(lower, name);
  }
  return null;
}

export function xmpInteropEqual(a: XmpInteropConfig, b: XmpInteropConfig): boolean {
  return (
    a.labelSetPreset === b.labelSetPreset &&
    a.colorLabels.red === b.colorLabels.red &&
    a.colorLabels.yellow === b.colorLabels.yellow &&
    a.colorLabels.green === b.colorLabels.green &&
    a.colorLabels.blue === b.colorLabels.blue &&
    a.colorLabels.purple === b.colorLabels.purple &&
    a.urgencyDualSync === b.urgencyDualSync &&
    a.urgencyReadPrecedence === b.urgencyReadPrecedence &&
    a.pickHandoffMode === b.pickHandoffMode &&
    a.pickHandoffKeyword === b.pickHandoffKeyword &&
    a.pickHandoffRating === b.pickHandoffRating
  );
}
