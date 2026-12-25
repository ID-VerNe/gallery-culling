import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TaskProgressBar } from './TaskProgressBar';

describe('TaskProgressBar —— progressbar 与 cancelStalled 播报 (WCAG 4.1.2 / 4.1.3)', () => {
  it('暴露 role="progressbar" 及 valuemin/valuemax/valuenow/label', () => {
    render(
      <TaskProgressBar
        isRunning
        processed={3}
        total={10}
        label="正在扫描照片"
      />,
    );

    const bar = screen.getByRole('progressbar', { name: '正在扫描照片' });
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '10');
    expect(bar).toHaveAttribute('aria-valuenow', '3');
  });

  it('持久挂载 assertive StatusRegion，cancelStalled 变为 true 时在原 role="alert" 中播报警告', () => {
    const onForceFinish = vi.fn();
    const { rerender } = render(
      <TaskProgressBar
        isRunning
        processed={3}
        total={10}
        label="正在导出"
        cancelStalled={false}
        onForceFinish={onForceFinish}
      />,
    );

    const alertRegion = screen.getByRole('alert');
    expect(alertRegion).toHaveAttribute('aria-live', 'assertive');
    expect(alertRegion).toBeEmptyDOMElement();

    rerender(
      <TaskProgressBar
        isRunning
        processed={3}
        total={10}
        label="正在导出"
        cancelStalled
        onForceFinish={onForceFinish}
      />,
    );

    expect(screen.getByRole('alert')).toBe(alertRegion);
    expect(alertRegion).toHaveTextContent('取消请求无响应，任务可能仍在后台运行。');
    fireEvent.click(screen.getByRole('button', { name: '强制结束' }));
    expect(onForceFinish).toHaveBeenCalledTimes(1);
  });
});
