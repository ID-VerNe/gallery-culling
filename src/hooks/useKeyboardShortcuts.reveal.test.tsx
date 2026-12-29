import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

function Harness(props: Parameters<typeof useKeyboardShortcuts>[0]) {
  useKeyboardShortcuts(props);
  return <input data-testid="text-input" type="text" />;
}

function makeBaseProps() {
  return {
    onPrev: vi.fn(),
    onNext: vi.fn(),
    onRate: vi.fn(),
    onFlag: vi.fn(),
    onClear: vi.fn(),
    onOpenExternal: vi.fn(),
    onRevealInFileManager: vi.fn(),
    onToggleCompare: vi.fn(),
    onTogglePairSource: vi.fn(),
  };
}

describe('useKeyboardShortcuts —— Ctrl/Cmd+R OS reveal', () => {
  it('triggers onRevealInFileManager on Ctrl+R and Meta+R without conflicting with R or Shift+R', () => {
    const props = makeBaseProps();
    render(<Harness {...props} />);

    fireEvent.keyDown(window, { key: 'r', code: 'KeyR', ctrlKey: true });
    expect(props.onRevealInFileManager).toHaveBeenCalledTimes(1);
    expect(props.onClear).not.toHaveBeenCalled();
    expect(props.onTogglePairSource).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'R', code: 'KeyR', metaKey: true });
    expect(props.onRevealInFileManager).toHaveBeenCalledTimes(2);

    // Ctrl+Shift+R must not trigger reveal or clear.
    fireEvent.keyDown(window, { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true });
    expect(props.onRevealInFileManager).toHaveBeenCalledTimes(2);
    expect(props.onClear).not.toHaveBeenCalled();

    // Bare R still clears rating/flag.
    fireEvent.keyDown(window, { key: 'r', code: 'KeyR' });
    expect(props.onClear).toHaveBeenCalledTimes(1);

    // Shift+R still toggles pair source.
    fireEvent.keyDown(window, { key: 'R', code: 'KeyR', shiftKey: true });
    expect(props.onTogglePairSource).toHaveBeenCalledTimes(1);
  });

  it('does not hijack Ctrl+R inside text inputs', () => {
    const props = makeBaseProps();
    const { getByTestId } = render(<Harness {...props} />);
    const input = getByTestId('text-input');
    input.focus();

    fireEvent.keyDown(input, { key: 'r', code: 'KeyR', ctrlKey: true });
    expect(props.onRevealInFileManager).not.toHaveBeenCalled();
  });
});
