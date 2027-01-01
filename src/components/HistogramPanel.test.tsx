import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { HistogramPanel } from './HistogramPanel';
import type { HistogramData } from '../utils/imageAnalysis';

function makeHistogram(highlightClipPct: number, shadowClipPct: number): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);
  r[120] = 50;
  g[128] = 60;
  b[135] = 45;
  luma[128] = 55;
  return {
    r,
    g,
    b,
    luma,
    totalPixels: 1000,
    highlightClipPct,
    shadowClipPct,
    maxCount: 60,
  };
}

describe('HistogramPanel', () => {
  it('renders RGB/luminance canvas, clipping percentages, J badge, and fires independent toggle callbacks', () => {
    const onToggleShadow = vi.fn();
    const onToggleHighlight = vi.fn();

    render(
      <HistogramPanel
        histogram={makeHistogram(2.4, 1.8)}
        status="ready"
        showShadowClipping={true}
        showHighlightClipping={false}
        onToggleShadowClipping={onToggleShadow}
        onToggleHighlightClipping={onToggleHighlight}
      />,
    );

    expect(screen.getByRole('img', { name: 'RGB 与亮度直方图' })).toBeInTheDocument();

    const shadowBtn = screen.getByRole('button', { name: '切换暗部溢出警告叠加层' });
    const highlightBtn = screen.getByRole('button', { name: /切换高光溢出警告叠加层/ });

    expect(shadowBtn).toHaveAttribute('aria-pressed', 'true');
    expect(shadowBtn).toHaveTextContent('暗部溢出 1.8%');

    expect(highlightBtn).toHaveAttribute('aria-pressed', 'false');
    expect(highlightBtn).toHaveTextContent('高光溢出 2.4%');
    expect(highlightBtn).toHaveTextContent('J');

    fireEvent.click(shadowBtn);
    expect(onToggleShadow).toHaveBeenCalledTimes(1);
    expect(onToggleHighlight).not.toHaveBeenCalled();

    fireEvent.click(highlightBtn);
    expect(onToggleHighlight).toHaveBeenCalledTimes(1);
  });

  it('shows subtle unavailable state without zeroed percentages and disables clipping toggles', () => {
    const onToggleShadow = vi.fn();
    const onToggleHighlight = vi.fn();

    render(
      <HistogramPanel
        histogram={null}
        status="unavailable"
        showShadowClipping={true}
        showHighlightClipping={true}
        onToggleShadowClipping={onToggleShadow}
        onToggleHighlightClipping={onToggleHighlight}
      />,
    );

    expect(screen.getByTestId('histogram-unavailable')).toHaveTextContent('直方图暂不可用');
    expect(screen.queryByText(/0\.0%/)).toBeNull();

    const shadowBtn = screen.getByRole('button', { name: '切换暗部溢出警告叠加层' });
    const highlightBtn = screen.getByRole('button', { name: /切换高光溢出警告叠加层/ });
    expect(shadowBtn).toBeDisabled();
    expect(highlightBtn).toBeDisabled();
    expect(shadowBtn).toHaveAttribute('aria-pressed', 'false');
    expect(highlightBtn).toHaveAttribute('aria-pressed', 'false');
    expect(shadowBtn.className).not.toContain('bg-blue-500/20');
    expect(highlightBtn.className).not.toContain('bg-red-500/20');

    fireEvent.click(shadowBtn);
    fireEvent.click(highlightBtn);
    expect(onToggleShadow).not.toHaveBeenCalled();
    expect(onToggleHighlight).not.toHaveBeenCalled();
  });

  it('renders measuredPaneLabel when provided for compare modes', () => {
    render(
      <HistogramPanel
        histogram={makeHistogram(0, 0)}
        status="ready"
        measuredPaneLabel="左图 · IMG_0001"
      />,
    );

    expect(screen.getByTestId('histogram-pane-label')).toHaveTextContent('左图 · IMG_0001');
  });

  it('renders active RAW and JPG source badges clearly', () => {
    const { rerender } = render(
      <HistogramPanel
        histogram={makeHistogram(0.4, 0.1)}
        status="ready"
        sourceBadge="raw"
      />,
    );

    const rawBadge = screen.getByTestId('histogram-source-badge');
    expect(rawBadge).toHaveTextContent('RAW');
    expect(rawBadge).toHaveAttribute('data-source', 'raw');

    rerender(
      <HistogramPanel
        histogram={makeHistogram(0.4, 0.1)}
        status="ready"
        sourceBadge="jpg"
      />,
    );

    const jpgBadge = screen.getByTestId('histogram-source-badge');
    expect(jpgBadge).toHaveTextContent('JPG');
    expect(jpgBadge).toHaveAttribute('data-source', 'jpg');
  });

  it('links ready canvas to a dynamic sr-only tonal and clipping summary via aria-describedby', () => {
    const hist = makeHistogram(2.4, 1.8);
    render(<HistogramPanel histogram={hist} status="ready" />);

    const canvas = screen.getByRole('img', { name: 'RGB 与亮度直方图' });
    const describedBy = canvas.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();

    const summaryEl = document.getElementById(describedBy!);
    expect(summaryEl).not.toBeNull();
    expect(summaryEl).toHaveClass('sr-only');
    expect(summaryEl!.textContent).toContain('影调均衡');
    expect(summaryEl!.textContent).toContain('暗部溢出 1.8%');
    expect(summaryEl!.textContent).toContain('高光溢出 2.4%');
  });

  it('guards against totalPixels === 0 in the dynamic histogram summary', () => {
    const emptyHist: HistogramData = {
      r: new Uint32Array(256),
      g: new Uint32Array(256),
      b: new Uint32Array(256),
      luma: new Uint32Array(256),
      totalPixels: 0,
      highlightClipPct: 0,
      shadowClipPct: 0,
      maxCount: 0,
    };
    render(<HistogramPanel histogram={emptyHist} status="ready" />);

    const canvas = screen.getByRole('img', { name: 'RGB 与亮度直方图' });
    const summaryEl = document.getElementById(canvas.getAttribute('aria-describedby')!);
    expect(summaryEl!.textContent).toContain('暂无有效像素数据');
    expect(summaryEl!.textContent).not.toContain('NaN');
  });

  it('hides blank canvas in idle/unavailable states and keeps a persistent role=status live region', () => {
    const { container, rerender } = render(
      <HistogramPanel histogram={null} status="idle" />,
    );

    const canvas = container.querySelector('canvas')!;
    expect(canvas).toHaveAttribute('aria-hidden', 'true');
    expect(canvas).not.toHaveAttribute('role');
    expect(canvas).not.toHaveAttribute('aria-label');

    // Persistent live status region mounted BEFORE unavailable text appears
    const statusRegion = screen.getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toBeEmptyDOMElement();

    rerender(<HistogramPanel histogram={null} status="unavailable" />);
    expect(canvas).toHaveAttribute('aria-hidden', 'true');
    expect(canvas).not.toHaveAttribute('role');
    expect(screen.getByRole('status')).toHaveTextContent('直方图暂不可用');
  });

  it('uses distinct downward vs upward triangle icons and descriptive hatch tooltips for shadow and highlight toggles', () => {
    render(<HistogramPanel histogram={makeHistogram(1.2, 0.5)} status="ready" />);

    const shadowTriangle = screen.getByTestId('shadow-clip-triangle');
    const highlightTriangle = screen.getByTestId('highlight-clip-triangle');

    expect(shadowTriangle.className).toContain('border-t-[7px]');
    expect(shadowTriangle.className).not.toContain('border-b-[7px]');
    expect(highlightTriangle.className).toContain('border-b-[7px]');
    expect(highlightTriangle.className).not.toContain('border-t-[7px]');

    const shadowBtn = screen.getByRole('button', { name: '切换暗部溢出警告叠加层' });
    const highlightBtn = screen.getByRole('button', { name: /切换高光溢出警告叠加层/ });
    expect(shadowBtn.getAttribute('title')).toContain('蓝色');
    expect(shadowBtn.getAttribute('title')).toContain('-45°');
    expect(highlightBtn.getAttribute('title')).toContain('红色');
    expect(highlightBtn.getAttribute('title')).toContain('+45°');
  });
});
