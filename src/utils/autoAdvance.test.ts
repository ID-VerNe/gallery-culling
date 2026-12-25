import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_ADVANCE, isAutoAdvanceEnabled } from './autoAdvance';
import { makeSettings } from '../test/settingsFactory';

describe('isAutoAdvanceEnabled', () => {
  it('默认关闭，且设置未加载（null）或缺键时均为 false', () => {
    expect(DEFAULT_AUTO_ADVANCE).toBe(false);
    expect(isAutoAdvanceEnabled(null)).toBe(false);
    expect(isAutoAdvanceEnabled(makeSettings())).toBe(false);
  });

  it('显式配置为 true / false 时按配置值返回', () => {
    expect(isAutoAdvanceEnabled(makeSettings({ autoAdvance: true }))).toBe(true);
    expect(isAutoAdvanceEnabled(makeSettings({ autoAdvance: false }))).toBe(false);
  });
});
