import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SourceRow, type SourceRowProps } from './SourceRow';

const baseProps = (over: Partial<SourceRowProps> = {}): SourceRowProps => ({
  jpgFolder: 'D:/Shoots/2026-Wedding',
  rawFolder: 'D:/Shoots/2026-Wedding',
  onJpgFolderChange: vi.fn(),
  onRawFolderChange: vi.fn(),
  onBrowseJpg: vi.fn(),
  onBrowseRaw: vi.fn(),
  onBrowseAuto: vi.fn(),
  onScan: vi.fn(),
  isLoading: false,
  onOpenSettingsModal: vi.fn(),
  ...over,
});

describe('SourceRow —— 包含子目录开关', () => {
  it('默认渲染为未开启（aria-pressed=false），点击触发回调', () => {
    const onToggle = vi.fn();
    render(<SourceRow {...baseProps({ onToggleIncludeSubfolders: onToggle })} />);

    const btn = screen.getByRole('button', { name: '包含子目录' });
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.className).toContain('focus-ring');

    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('开启态设置 aria-pressed=true 与高亮边框样式', () => {
    render(<SourceRow {...baseProps({ includeSubfolders: true })} />);

    const btn = screen.getByRole('button', { name: '包含子目录' });
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.className).toContain('border-white/50');
  });
});
