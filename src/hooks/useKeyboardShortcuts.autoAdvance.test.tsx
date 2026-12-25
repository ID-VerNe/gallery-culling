import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, renderHook } from '@testing-library/react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

const mounted: HTMLElement[] = [];

function mount<T extends HTMLElement>(el: T): T {
  document.body.appendChild(el);
  mounted.push(el);
  el.focus();
  return el;
}

afterEach(() => {
  while (mounted.length) mounted.pop()?.remove();
});

function setup() {
  const onToggleAutoAdvance = vi.fn();
  renderHook(() =>
    useKeyboardShortcuts({
      onPrev: vi.fn(),
      onNext: vi.fn(),
      onRate: vi.fn(),
      onFlag: vi.fn(),
      onOpenExternal: vi.fn(),
      onToggleCompare: vi.fn(),
      onToggleAutoAdvance,
    }),
  );
  return { onToggleAutoAdvance };
}

describe('useKeyboardShortcuts —— CapsLock 自动前进切换', () => {
  it('按下 CapsLock 触发 onToggleAutoAdvance 并阻止默认', () => {
    const { onToggleAutoAdvance } = setup();

    const notPrevented = fireEvent.keyDown(document.body, { key: 'CapsLock', code: 'CapsLock' });

    expect(onToggleAutoAdvance).toHaveBeenCalledTimes(1);
    expect(notPrevented).toBe(false);
  });

  it('长按重复（repeat=true）不重复切换', () => {
    const { onToggleAutoAdvance } = setup();

    fireEvent.keyDown(document.body, { key: 'CapsLock', code: 'CapsLock', repeat: true });

    expect(onToggleAutoAdvance).not.toHaveBeenCalled();
  });

  it('模态框打开或输入框聚焦时不触发切换', () => {
    const { onToggleAutoAdvance } = setup();

    const input = mount(document.createElement('input'));
    fireEvent.keyDown(input, { key: 'CapsLock', code: 'CapsLock' });
    expect(onToggleAutoAdvance).not.toHaveBeenCalled();

    input.blur();
    const dialog = mount(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    fireEvent.keyDown(dialog, { key: 'CapsLock', code: 'CapsLock' });
    expect(onToggleAutoAdvance).not.toHaveBeenCalled();
  });
});
