import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useNumericDraft } from './useNumericDraft';

describe('useNumericDraft', () => {
  it('allows clearing and intermediate digits without immediate clamping, then clamps on commit', () => {
    const onChange = vi.fn();
    const { result } = renderHook(() =>
      useNumericDraft({
        value: 200,
        min: 100,
        max: 600,
        fallback: 200,
        onChange,
      }),
    );

    expect(result.current.text).toBe('200');
    expect(result.current.numericValue).toBe(200);
    expect(result.current.notice).toBeNull();

    // Clearing input does not snap back to 200 immediately
    act(() => {
      result.current.setText('');
    });
    expect(result.current.text).toBe('');
    expect(onChange).not.toHaveBeenCalled();

    // Typing an intermediate out-of-range digit ("3") keeps raw text
    act(() => {
      result.current.setText('3');
    });
    expect(result.current.text).toBe('3');
    expect(onChange).not.toHaveBeenCalled();

    // Typing a valid in-range integer ("350") notifies onChange immediately
    act(() => {
      result.current.setText('350');
    });
    expect(result.current.text).toBe('350');
    expect(result.current.numericValue).toBe(350);
    expect(onChange).toHaveBeenLastCalledWith(350);

    // Out-of-range commit clamps and sets notice
    act(() => {
      result.current.setText('900');
    });
    expect(result.current.text).toBe('900');
    let committed = 0;
    act(() => {
      committed = result.current.commit();
    });
    expect(committed).toBe(600);
    expect(result.current.text).toBe('600');
    expect(result.current.notice).toContain('600');
    expect(onChange).toHaveBeenLastCalledWith(600);

    // Next keystroke clears notice
    act(() => {
      result.current.setText('400');
    });
    expect(result.current.notice).toBeNull();
  });

  it('resolves empty string to fallback on commit', () => {
    const onChange = vi.fn();
    const { result } = renderHook(() =>
      useNumericDraft({
        value: 92,
        min: 50,
        max: 100,
        fallback: 92,
        onChange,
      }),
    );

    act(() => {
      result.current.setText('');
    });
    let committed = 0;
    act(() => {
      committed = result.current.commit();
    });
    expect(committed).toBe(92);
    expect(result.current.text).toBe('92');
    expect(result.current.notice).toContain('92');
  });
});
