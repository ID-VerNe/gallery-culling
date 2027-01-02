import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  computeSurveyGridLayout,
  SURVEY_MAX_TILES,
  SurveyViewport,
} from './SurveyViewport';
import { jpgFile, makeGroup } from '../test/factories';

function makePhotos(count: number) {
  return Array.from({ length: count }, (_, i) =>
    makeGroup(`p${i + 1}`, {
      baseName: `DSC00${i + 1}`,
      jpg: jpgFile(`DSC00${i + 1}`, 'D:/shoot'),
      rating: i === 0 ? 4 : 0,
      flag: i === 0 ? 'pick' : i === 1 ? 'reject' : 'none',
      label: i === 0 ? 'Red' : '',
    }),
  );
}

describe('computeSurveyGridLayout', () => {
  it('computes auto-balanced grid dimensions for 1..12 tiles', () => {
    expect(computeSurveyGridLayout(1)).toEqual({ cols: 1, rows: 1 });
    expect(computeSurveyGridLayout(2)).toEqual({ cols: 2, rows: 1 });
    expect(computeSurveyGridLayout(3)).toEqual({ cols: 3, rows: 1 });
    expect(computeSurveyGridLayout(4)).toEqual({ cols: 2, rows: 2 });
    expect(computeSurveyGridLayout(6)).toEqual({ cols: 3, rows: 2 });
    expect(computeSurveyGridLayout(9)).toEqual({ cols: 3, rows: 3 });
    expect(computeSurveyGridLayout(12)).toEqual({ cols: 4, rows: 3 });
    expect(computeSurveyGridLayout(20)).toEqual({ cols: 4, rows: 3 });
  });
});

describe('SurveyViewport', () => {
  it('renders 6 selected photos in a 3x2 grid with metadata strip and dismiss button', () => {
    const photos = makePhotos(6);
    const onDismiss = vi.fn();
    const onFocus = vi.fn();
    const onOpenSingle = vi.fn();

    render(
      <SurveyViewport
        groups={photos}
        totalAvailable={6}
        focusedId="p1"
        onFocusTile={onFocus}
        onDismissTile={onDismiss}
        onOpenSingle={onOpenSingle}
        onExitSurvey={vi.fn()}
      />,
    );

    const grid = screen.getByTestId('survey-grid');
    expect(grid).toHaveAttribute('data-cols', '3');
    expect(grid).toHaveAttribute('data-rows', '2');

    const tile1 = screen.getByTestId('survey-tile-p1');
    expect(tile1).toHaveAttribute('data-focused', 'true');
    expect(tile1).toHaveTextContent('DSC001');
    expect(tile1).toHaveTextContent('4');
    expect(tile1).toHaveTextContent('保留');

    const tile2 = screen.getByTestId('survey-tile-p2');
    expect(tile2).toHaveAttribute('data-focused', 'false');
    expect(tile2).toHaveTextContent('淘汰');

    // Clicking dismiss button removes tile without focusing
    fireEvent.click(screen.getByTestId('survey-dismiss-p2'));
    expect(onDismiss).toHaveBeenCalledWith('p2');

    // Double-clicking tile opens it in single view
    fireEvent.doubleClick(tile2);
    expect(onOpenSingle).toHaveBeenCalledWith('p2');
  });

  it('caps rendered tiles at 12 and displays an overflow notice when >12 photos are selected', () => {
    const photos = makePhotos(15);
    render(
      <SurveyViewport
        groups={photos}
        totalAvailable={15}
        focusedId="p1"
        onFocusTile={vi.fn()}
        onDismissTile={vi.fn()}
        onOpenSingle={vi.fn()}
        onExitSurvey={vi.fn()}
      />,
    );

    expect(screen.getByTestId('survey-overflow-notice')).toHaveTextContent(
      `已选中 15 张照片，多图视图最多同时显示前 ${SURVEY_MAX_TILES} 张（另有 3 张未显示）`,
    );
    expect(screen.getAllByRole('option')).toHaveLength(SURVEY_MAX_TILES);
  });

  it('shows a clear empty prompt when fewer than 2 photos exist in the folder', () => {
    const onExit = vi.fn();
    render(
      <SurveyViewport
        groups={makePhotos(1)}
        totalAvailable={1}
        focusedId="p1"
        onFocusTile={vi.fn()}
        onDismissTile={vi.fn()}
        onOpenSingle={vi.fn()}
        onExitSurvey={onExit}
      />,
    );

    expect(screen.getByTestId('survey-empty-state')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /返回单图视图/ }));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('supports arrow navigation, Backspace/Delete dismissal, Enter to open single, and Esc to exit', () => {
    const photos = makePhotos(4);
    const onFocus = vi.fn();
    const onDismiss = vi.fn();
    const onOpenSingle = vi.fn();
    const onExit = vi.fn();

    render(
      <SurveyViewport
        groups={photos}
        totalAvailable={4}
        focusedId="p1"
        onFocusTile={onFocus}
        onDismissTile={onDismiss}
        onOpenSingle={onOpenSingle}
        onExitSurvey={onExit}
      />,
    );

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onFocus).toHaveBeenCalledWith('p2');

    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(onFocus).toHaveBeenCalledWith('p3');

    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(onDismiss).toHaveBeenCalledWith('p1');

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onOpenSingle).toHaveBeenCalledWith('p1');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
