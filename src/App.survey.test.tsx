import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { mockInvokeCommand } from './test/setup';
import { jpgFile, makeGroup } from './test/factories';
import { makeSettings } from './test/settingsFactory';
import type { FolderScanResult, ToneState } from './types';
import { DEFAULT_TONE } from './utils/autoTone';

const photos = Array.from({ length: 6 }, (_, i) =>
  makeGroup(`g${i + 1}`, {
    baseName: `DSC0482${i + 1}`,
    jpg: jpgFile(`DSC0482${i + 1}`, 'D:/shoot/JPG'),
  }),
);

const scanResult: FolderScanResult = {
  groups: photos,
  totalCount: photos.length,
  jpgFolder: 'D:/shoot/JPG',
  rawFolder: '',
};

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function setupApp(updateSpy?: (args: unknown) => void) {
  mockInvokeCommand('get_settings_cmd', makeSettings());
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('scan_folders_cmd', scanResult);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('update_rating_flag_cmd', (args: unknown) => {
    updateSpy?.(args);
    return true;
  });
}

async function renderAndScan() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
}

describe('App —— 多图筛选视图 (N) 与实时峰值对焦 (K)', () => {
  it('选中不足 2 张时按 N 自动填充当前及后续 3 张，且在 Survey 模式下单键打星/保留仅改聚焦卡片、不弹批量确认', async () => {
    const updateSpy = vi.fn();
    setupApp(updateSpy);
    await renderAndScan();

    // Press N with 0 selected -> enters Survey mode and auto-populates 4 tiles (2x2)
    fireEvent.keyDown(window, { key: 'n' });
    const grid = await screen.findByTestId('survey-grid');
    expect(grid).toHaveAttribute('data-cols', '2');
    expect(grid).toHaveAttribute('data-rows', '2');
    expect(screen.getByTestId('survey-tile-g1')).toHaveAttribute('data-focused', 'true');
    expect(screen.getByTestId('survey-tile-g4')).toBeInTheDocument();

    // Press F (Pick) -> updates ONLY focused tile g1, does NOT open batch confirm dialog
    fireEvent.keyDown(window, { key: 'f' });
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('survey-tile-g1')).toHaveTextContent('保留');
    expect(screen.getByTestId('survey-tile-g2')).not.toHaveTextContent('保留');

    // Step focus with D to g2 and rate 5 stars -> updates ONLY g2
    fireEvent.keyDown(window, { key: 'd' });
    expect(screen.getByTestId('survey-tile-g2')).toHaveAttribute('data-focused', 'true');
    fireEvent.keyDown(window, { key: '5' });
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('survey-tile-g2')).toHaveTextContent('5');
    expect(screen.getByTestId('survey-tile-g1')).not.toHaveTextContent('5');

    // Dismiss g2 via Backspace -> reflows remaining 3 tiles into 3x1
    fireEvent.keyDown(window, { key: 'Backspace' });
    await waitFor(() => {
      expect(screen.queryByTestId('survey-tile-g2')).toBeNull();
      expect(screen.getByTestId('survey-grid')).toHaveAttribute('data-cols', '3');
      expect(screen.getByTestId('survey-grid')).toHaveAttribute('data-rows', '1');
    });

    // Double-click g3 -> returns to single view
    fireEvent.doubleClick(screen.getByTestId('survey-tile-g3'));
    await waitFor(() => expect(screen.queryByTestId('survey-viewport')).toBeNull());
  });

  it('按 K 切换峰值对焦叠加层与左上角状态胶囊，并遵循 repeat 守卫', async () => {
    setupApp();
    await renderAndScan();

    expect(screen.queryByTestId('focus-peaking-badge')).toBeNull();

    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => expect(screen.getByTestId('focus-peaking-badge')).toBeInTheDocument());

    // Repeat keydown should be ignored
    fireEvent.keyDown(window, { key: 'k', repeat: true });
    expect(screen.getByTestId('focus-peaking-badge')).toBeInTheDocument();

    // Pressing K again turns it off
    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => expect(screen.queryByTestId('focus-peaking-badge')).toBeNull());
  });
});
