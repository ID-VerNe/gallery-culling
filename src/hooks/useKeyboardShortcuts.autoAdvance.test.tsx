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

describe('useKeyboardShortcuts —— Backquote (`) 自动前进切换', () => {
  it('按下 `（Backquote）触发 onToggleAutoAdvance 并阻止默认', () => {
    const { onToggleAutoAdvance } = setup();

    const notPrevented = fireEvent.keyDown(document.body, { key: '`', code: 'Backquote' });

    expect(onToggleAutoAdvance).toHaveBeenCalledTimes(1);
    expect(notPrevented).toBe(false);
  });

  it('中文输入法下非合成态按下物理 Backquote 键（e.key 为 ·）同样触发切换', () => {
    const { onToggleAutoAdvance } = setup();

    const notPrevented = fireEvent.keyDown(document.body, { key: '·', code: 'Backquote' });

    expect(onToggleAutoAdvance).toHaveBeenCalledTimes(1);
    expect(notPrevented).toBe(false);
  });

  it('长按重复（repeat=true）与 Shift+`（~）不触发切换', () => {
    const { onToggleAutoAdvance } = setup();

    fireEvent.keyDown(document.body, { key: '`', code: 'Backquote', repeat: true });
    fireEvent.keyDown(document.body, { key: '~', code: 'Backquote', shiftKey: true });

    expect(onToggleAutoAdvance).not.toHaveBeenCalled();
  });

  it('不绑定 CapsLock，避免干扰系统大小写状态', () => {
    const { onToggleAutoAdvance } = setup();

    const notPrevented = fireEvent.keyDown(document.body, { key: 'CapsLock', code: 'CapsLock' });

    expect(onToggleAutoAdvance).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true);
  });

  it('模态框打开或输入框聚焦时不触发切换', () => {
    const { onToggleAutoAdvance } = setup();

    const input = mount(document.createElement('input'));
    fireEvent.keyDown(input, { key: '`', code: 'Backquote' });
    expect(onToggleAutoAdvance).not.toHaveBeenCalled();

    input.blur();
    const dialog = mount(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    fireEvent.keyDown(dialog, { key: '`', code: 'Backquote' });
    expect(onToggleAutoAdvance).not.toHaveBeenCalled();
  });
});
