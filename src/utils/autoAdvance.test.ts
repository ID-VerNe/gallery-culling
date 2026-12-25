import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_ADVANCE, isAutoAdvanceEnabled } from './autoAdvance';
import { makeSettings } from '../test/settingsFactory';

describe('autoAdvance 设置口径', () => {
  it('默认关闭（DEFAULT_AUTO_ADVANCE === false）', () => {
    expect(DEFAULT_AUTO_ADVANCE).toBe(false);
    expect(isAutoAdvanceEnabled(null)).toBe(false);
    expect(isAutoAdvanceEnabled(makeSettings())).toBe(false);
  });

  it('显式 true / false 按值生效', () => {
    expect(isAutoAdvanceEnabled(makeSettings({ autoAdvance: true }))).toBe(true);
    expect(isAutoAdvanceEnabled(makeSettings({ autoAdvance: false }))).toBe(false);
  });
});
