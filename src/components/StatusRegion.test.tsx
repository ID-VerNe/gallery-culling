import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusRegion } from './StatusRegion';

describe('StatusRegion —— 持久挂载的 live region (WCAG 4.1.3)', () => {
  it('默认 politeness="polite" 渲染 role="status" + aria-live="polite" + aria-atomic="true"，空内容时保持挂载', () => {
    const { rerender } = render(<StatusRegion>{null}</StatusRegion>);

    const region = screen.getByRole('status');
    expect(region).toBeInTheDocument();
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveAttribute('aria-atomic', 'true');
    expect(region).toBeEmptyDOMElement();

    rerender(<StatusRegion>已完成 3 项</StatusRegion>);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent('已完成 3 项');
  });

  it('politeness="assertive" 渲染 role="alert" + aria-live="assertive"，并支持自定义 aria-atomic', () => {
    const { rerender } = render(
      <StatusRegion politeness="assertive" atomic={false} id="err-region">
        {null}
      </StatusRegion>,
    );

    const region = screen.getByRole('alert');
    expect(region).toHaveAttribute('id', 'err-region');
    expect(region).toHaveAttribute('aria-live', 'assertive');
    expect(region).toHaveAttribute('aria-atomic', 'false');
    expect(region).toBeEmptyDOMElement();

    rerender(
      <StatusRegion politeness="assertive" atomic={false} id="err-region">
        写盘失败
      </StatusRegion>,
    );
    expect(screen.getByRole('alert')).toBe(region);
    expect(region).toHaveTextContent('写盘失败');
  });

  it('支持 as="span" 用于行内状态读数', () => {
    render(<StatusRegion as="span">当前缩放 125%</StatusRegion>);
    const region = screen.getByRole('status');
    expect(region.tagName).toBe('SPAN');
    expect(region).toHaveTextContent('当前缩放 125%');
  });
});
