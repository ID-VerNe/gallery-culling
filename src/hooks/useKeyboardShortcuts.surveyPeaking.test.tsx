import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

describe('useKeyboardShortcuts —— N 多图对比与 K 峰值对焦', () => {
  it('按 N / n 触发 onToggleSurvey，按 K / k 触发 onToggleFocusPeaking，均忽略 repeat 与修饰键', () => {
    const onToggleSurvey = vi.fn();
    const onToggleFocusPeaking = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onRate: vi.fn(),
        onFlag: vi.fn(),
        onOpenExternal: vi.fn(),
        onToggleCompare: vi.fn(),
        onToggleSurvey,
        onToggleFocusPeaking,
      }),
    );

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', bubbles: true }));
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'n', repeat: true, bubbles: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }),
    );
    expect(onToggleSurvey).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', bubbles: true }));
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', repeat: true, bubbles: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }),
    );
    expect(onToggleFocusPeaking).toHaveBeenCalledTimes(2);
  });

  it('输入框聚焦或模态弹窗打开时忽略 N / K', () => {
    const onToggleSurvey = vi.fn();
    const onToggleFocusPeaking = vi.fn();

    renderHook(() =>
      useKeyboardShortcuts({
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onRate: vi.fn(),
        onFlag: vi.fn(),
        onOpenExternal: vi.fn(),
        onToggleCompare: vi.fn(),
        onToggleSurvey,
        onToggleFocusPeaking,
      }),
    );

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    document.body.removeChild(input);
    expect(onToggleSurvey).not.toHaveBeenCalled();
    expect(onToggleFocusPeaking).not.toHaveBeenCalled();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    document.body.removeChild(dialog);
    expect(onToggleSurvey).not.toHaveBeenCalled();
    expect(onToggleFocusPeaking).not.toHaveBeenCalled();
  });
});
