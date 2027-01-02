import { describe, expect, it } from 'vitest';
import {
  XMP_LABEL_SET_PRESETS,
  DEFAULT_XMP_INTEROP,
  resolveXmpInterop,
  validateColorLabelSet,
  xmpInteropEqual,
} from './xmpInterop';

describe('xmpInterop helpers', () => {
  it('resolves undefined config to Lightroom English default', () => {
    const resolved = resolveXmpInterop(undefined);
    expect(resolved).toEqual(DEFAULT_XMP_INTEROP);
    expect(resolved.labelSetPreset).toBe('lightroom_en');
    expect(resolved.colorLabels).toEqual({
      red: 'Red',
      yellow: 'Yellow',
      green: 'Green',
      blue: 'Blue',
      purple: 'Purple',
    });
  });

  it('includes Lightroom Simplified Chinese and Adobe Bridge presets', () => {
    expect(XMP_LABEL_SET_PRESETS.lightroom_zh_cn.values).toEqual({
      red: '红色',
      yellow: '黄色',
      green: '绿色',
      blue: '蓝色',
      purple: '紫色',
    });
    expect(XMP_LABEL_SET_PRESETS.adobe_bridge.values).toEqual({
      red: 'Select',
      yellow: 'Second',
      green: 'Approved',
      blue: 'Review',
      purple: 'To Do',
    });
  });

  it('validates non-empty and unique color labels (case-insensitive)', () => {
    expect(validateColorLabelSet(XMP_LABEL_SET_PRESETS.lightroom_zh_cn.values)).toBeNull();
    expect(
      validateColorLabelSet({
        ...XMP_LABEL_SET_PRESETS.lightroom_en.values,
        green: '   ',
      }),
    ).toContain('不能为空');
    expect(
      validateColorLabelSet({
        ...XMP_LABEL_SET_PRESETS.lightroom_en.values,
        yellow: 'red',
      }),
    ).toContain('重复');
  });

  it('compares two XmpInteropConfig values accurately', () => {
    const a = resolveXmpInterop(undefined);
    const b = resolveXmpInterop({ xmpInterop: { ...a } });
    expect(xmpInteropEqual(a, b)).toBe(true);
    expect(xmpInteropEqual(a, { ...b, urgencyDualSync: true })).toBe(false);
    expect(
      xmpInteropEqual(a, {
        ...b,
        colorLabels: { ...b.colorLabels, red: '红色' },
      }),
    ).toBe(false);
  });
});
