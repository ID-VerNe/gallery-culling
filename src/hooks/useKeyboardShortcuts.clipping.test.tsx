import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

describe('useKeyboardShortcuts —— J 切换溢出警告叠加层', () => {
  it('按 J / j 触发 onToggleClipping，忽略长按 repeat', () => {
    const onToggleClipping = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onRate: vi.fn(),
        onFlag: vi.fn(),
        onOpenExternal: vi.fn(),
        onToggleCompare: vi.fn(),
        onToggleClipping,
      }),
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    expect(onToggleClipping).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', bubbles: true }));
    expect(onToggleClipping).toHaveBeenCalledTimes(2);

    // Repeat events must not flicker the overlay
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', repeat: true, bubbles: true }),
    );
    expect(onToggleClipping).toHaveBeenCalledTimes(2);
  });
});
