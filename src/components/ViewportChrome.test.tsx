import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ViewportHeaderBar } from './ViewportHeaderBar';
import { SyncLockButton } from './SyncLockButton';
import { ViewportNavChevrons } from './ViewportNavChevrons';
import { HoldOriginalBanner } from './HoldOriginalBanner';

describe('ViewportHeaderBar', () => {
  it('renders 36px header layout with icon, title, subtitle, and actions', () => {
    const { container } = render(
      <ViewportHeaderBar
        icon={<span data-testid="hdr-icon" />}
        title="双图对比视图"
        subtitle="点击设为基准"
        actions={<button type="button">操作</button>}
      />,
    );

    const bar = container.firstElementChild as HTMLElement;
    expect(bar.className).toContain('h-9');
    expect(screen.getByTestId('hdr-icon')).toBeInTheDocument();
    expect(screen.getByText('双图对比视图')).toBeInTheDocument();
    expect(screen.getByText('点击设为基准')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '操作' })).toBeInTheDocument();
  });
});

describe('SyncLockButton', () => {
  it('renders unified active copy and high-contrast white styling when sync is true', () => {
    const onToggle = vi.fn();
    render(<SyncLockButton sync={true} onToggle={onToggle} />);

    const btn = screen.getByRole('button', { name: '切换双图联动同步缩放' });
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    expect(btn).toHaveTextContent('联动同步');
    expect(btn.className).toContain('bg-white');
    expect(btn.className).toContain('text-black');
    expect(btn.className).toContain('shadow-sm');

    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('renders unified inactive copy and subtle styling when sync is false', () => {
    render(<SyncLockButton sync={false} onToggle={vi.fn()} ariaLabel="自定义标签" />);

    const btn = screen.getByRole('button', { name: '自定义标签' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(btn).toHaveTextContent('独立缩放');
    expect(btn.className).not.toContain('bg-white text-black');
  });
});

describe('ViewportNavChevrons', () => {
  it('renders prev and next buttons when callbacks are supplied and stops propagation', () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const onParentClick = vi.fn();

    render(
      <div onClick={onParentClick}>
        <ViewportNavChevrons onPrev={onPrev} onNext={onNext} />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: '上一张照片（快捷键 A）' }));
    fireEvent.click(screen.getByRole('button', { name: '下一张照片（快捷键 D）' }));

    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('omits buttons when callbacks are not provided', () => {
    const { container } = render(<ViewportNavChevrons />);
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
});

describe('HoldOriginalBanner', () => {
  it('renders input-agnostic copy as a static status banner without pulsing animation', () => {
    render(<HoldOriginalBanner />);

    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent('正在查看原片（松开恢复）');
    expect(banner.textContent).not.toContain('V 键');
    expect(banner.className).not.toContain('animate-pulse');
    expect(banner.className).toContain('pointer-events-none');
  });
});
