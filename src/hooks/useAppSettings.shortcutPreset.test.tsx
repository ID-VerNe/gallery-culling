import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { ToastProvider } from '../components/Toast';
import { useAppSettings } from './useAppSettings';
import { api } from '../services/api';
import type { AppSettings } from '../types';

const BASE_SETTINGS: AppSettings = {
  photoshopPath: '',
  defaultJpgFolder: '/jpg',
  defaultRawFolder: '/raw',
  thumbnailWidth: 240,
  externalEditors: [],
  lumenEnabled: false,
  lumenExpectAi: false,
  lumenCliPath: '',
  sortOrder: 'filename',
  sortDirection: 'asc',
  includeSubfolders: false,
  recentFolders: [],
  shortcutPreset: 'left_hand',
};

function Harness() {
  const { settings, persistShortcutPreset } = useAppSettings();
  return (
    <div>
      <span data-testid="preset">{settings?.shortcutPreset ?? 'loading'}</span>
      <button type="button" onClick={() => persistShortcutPreset('lightroom_classic')}>
        Switch to Lightroom
      </button>
      <button type="button" onClick={() => persistShortcutPreset('left_hand')}>
        Switch to Left Hand
      </button>
    </div>
  );
}

describe('useAppSettings.persistShortcutPreset', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getSettings').mockResolvedValue(BASE_SETTINGS);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists shortcutPreset immediately via api.saveSettings and updates state', async () => {
    const saveSpy = vi.spyOn(api, 'saveSettings').mockResolvedValue(true);

    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('preset')).toHaveTextContent('left_hand');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Switch to Lightroom' }));

    expect(screen.getByTestId('preset')).toHaveTextContent('lightroom_classic');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledWith({
      ...BASE_SETTINGS,
      shortcutPreset: 'lightroom_classic',
    });
  });

  it('reverts shortcutPreset and surfaces an error toast when api.saveSettings rejects', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(api, 'saveSettings').mockRejectedValue(new Error('disk full'));

    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('preset')).toHaveTextContent('left_hand');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Switch to Lightroom' }));

    await waitFor(() => {
      expect(screen.getByTestId('preset')).toHaveTextContent('left_hand');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/保存快捷键方案失败/);
    expect(consoleSpy).toHaveBeenCalled();
  });
});
