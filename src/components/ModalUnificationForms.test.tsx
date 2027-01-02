import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsModal } from './SettingsModal';
import { MetadataEditorModal } from './MetadataEditorModal';
import { XmpConflictDialog } from './XmpConflictDialog';
import { AlbumDialog } from './AlbumDialog';
import { LrcatDialog } from './LrcatDialog';
import { LensPresetPanel } from './LensPresetPanel';
import { RenderOptions } from './export/RenderOptions';
import { WatermarkOptions } from './export/WatermarkOptions';
import { ThumbnailGrid } from './ThumbnailGrid';
import { ToastProvider } from './Toast';
import { TaskMutexProvider } from '../hooks/useTaskMutex';
import { mockInvokeCommand, lastInvokeArgs } from '../test/setup';
import { makeFile, makeGroup } from '../test/factories';
import { MODAL_EXIT_MS } from './Modal';
import type { AppSettings, XmpRefreshConflict } from '../types';

const DEFAULT_SETTINGS: AppSettings = {
  photoshopPath: '',
  defaultJpgFolder: '',
  defaultRawFolder: '',
  sortOrder: 'filename',
  thumbnailWidth: 250,
  lumenEnabled: false,
  lumenCliPath: '',
  lumenExpectAi: false,
  toneAutoSave: true,
  shortcutPreset: 'left_hand',
};

describe('Modal & Form A11y Unification', () => {
  it('SettingsModal locks close while saving, commits pending thumbnail draft, and renders inline alert on save failure', async () => {
    const user = userEvent.setup();
    let rejectSave!: (err: unknown) => void;
    mockInvokeCommand('get_settings_cmd', () => ({ ...DEFAULT_SETTINGS }));
    mockInvokeCommand(
      'save_settings_cmd',
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );

    const onClose = vi.fn();
    render(
      <ToastProvider>
        <SettingsModal isOpen onClose={onClose} onSettingsSaved={vi.fn()} />
      </ToastProvider>,
    );

    const widthInput = await screen.findByLabelText(/缩略图默认生成尺寸/);
    // Field a11y: aria-describedby points to mounted helper text
    expect(widthInput.getAttribute('aria-describedby')).toBeTruthy();

    // Type out-of-range value without blurring, then click Save
    fireEvent.change(widthInput, { target: { value: '999' } });
    await user.click(screen.getByRole('button', { name: /保存设置/ }));

    // Save payload received clamped value 600
    const savedArgs = lastInvokeArgs('save_settings_cmd') as { settings: AppSettings };
    expect(savedArgs.settings.thumbnailWidth).toBe(600);

    // While saving: Cancel and X are disabled and Escape does not close
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '关闭弹窗' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    // Save rejects -> inline role="alert" appears inside the modal
    await act(async () => {
      rejectSave('disk full');
    });
    const dialog = screen.getByRole('dialog');
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('保存设置失败：disk full');
  });

  it('MetadataEditorModal resets syncScope on reopen, guards dirty close with ConfirmDialog, and validates empty fields inline', async () => {
    const user = userEvent.setup();
    mockInvokeCommand('get_lens_presets_cmd', []);

    const g1 = makeGroup('IMG_1', {
      status: 'COMPLETE',
      raw: makeFile('D:/shoot/IMG_1.RW2', { extension: 'RW2', size: 1 }),
      exif: { lensModel: '50mm F2', focalLength: '50mm', aperture: 'f/2.0' },
    });
    const g2 = makeGroup('IMG_2', {
      status: 'COMPLETE',
      raw: makeFile('D:/shoot/IMG_2.RW2', { extension: 'RW2', size: 1 }),
    });

    const onClose = vi.fn();
    const { rerender } = render(
      <ToastProvider>
        <TaskMutexProvider>
          <MetadataEditorModal
            isOpen
            onClose={onClose}
            currentGroup={g1}
            filteredGroups={[g1, g2]}
            allGroups={[g1, g2]}
            onMetadataUpdated={vi.fn()}
          />
        </TaskMutexProvider>
      </ToastProvider>,
    );

    // Switch scope to 'all', then close & reopen -> resets to 'current'
    await user.click(screen.getByRole('radio', { name: /全部扫描照片/ }));
    expect(screen.getByRole('radio', { name: /全部扫描照片/ })).toBeChecked();

    rerender(
      <ToastProvider>
        <TaskMutexProvider>
          <MetadataEditorModal
            isOpen={false}
            onClose={onClose}
            currentGroup={g1}
            filteredGroups={[g1, g2]}
            allGroups={[g1, g2]}
            onMetadataUpdated={vi.fn()}
          />
        </TaskMutexProvider>
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <TaskMutexProvider>
          <MetadataEditorModal
            isOpen
            onClose={onClose}
            currentGroup={g1}
            filteredGroups={[g1, g2]}
            allGroups={[g1, g2]}
            onMetadataUpdated={vi.fn()}
          />
        </TaskMutexProvider>
      </ToastProvider>,
    );
    expect(screen.getByRole('radio', { name: /仅当前选中照片/ })).toBeChecked();

    // Clear all 3 fields -> inline error alert + aria-invalid + disabled submit
    const lensInput = screen.getByLabelText('镜头型号');
    const focalInput = screen.getByLabelText('焦段 / 焦距');
    const apertureInput = screen.getByLabelText('光圈值');
    await user.clear(lensInput);
    await user.clear(focalInput);
    await user.clear(apertureInput);

    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(
      '请至少填写一项镜头信息',
    );
    expect(lensInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: /确认并同步/ })).toBeDisabled();

    // Attempting to close dirty form opens sibling ConfirmDialog instead of closing immediately
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('放弃未保存的镜头元数据？')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '放弃更改' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('XmpConflictDialog stays mounted during exit fade when closing', () => {
    vi.useFakeTimers();
    try {
      const conflicts: XmpRefreshConflict[] = [
        {
          path: 'D:/shoot/A.ARW',
          local: { rating: 5, flag: 'pick', label: 'red' },
          external: { rating: 3, flag: 'none', label: '' },
        },
      ];

      const { rerender, container } = render(
        <ToastProvider>
          <XmpConflictDialog
            isOpen
            conflicts={conflicts}
            onCancel={vi.fn()}
            onApply={vi.fn()}
          />
        </ToastProvider>,
      );

      expect(screen.getByRole('dialog')).toBeInTheDocument();

      rerender(
        <ToastProvider>
          <XmpConflictDialog
            isOpen={false}
            conflicts={[]}
            onCancel={vi.fn()}
            onApply={vi.fn()}
          />
        </ToastProvider>,
      );

      // Panel remains mounted with data-exiting during 150ms fade
      const exitingPanel = container.querySelector('[data-modal-panel="true"][data-exiting="true"]');
      expect(exitingPanel).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(MODAL_EXIT_MS + 10);
      });
      expect(container.querySelector('[data-modal-panel="true"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('AlbumDialog and LrcatDialog surface inline errors and disable Close while busy', async () => {
    const user = userEvent.setup();
    const dismissAlbum = vi.fn();
    render(
      <ToastProvider>
        <AlbumDialog
          isOpen
          onClose={vi.fn()}
          totalCount={3}
          filteredCount={3}
          selectedCount={0}
          saveScope="filtered"
          albumPath={null}
          saving
          opening={false}
          report={null}
          error="保存选片集失败：权限不足"
          onDismissError={dismissAlbum}
          onSave={vi.fn()}
          onOpen={vi.fn()}
          onDismissReport={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(
      '保存选片集失败：权限不足',
    );
    expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '关闭错误提示' }));
    expect(dismissAlbum).toHaveBeenCalledTimes(1);

    const dismissLrcat = vi.fn();
    render(
      <ToastProvider>
        <TaskMutexProvider>
          <LrcatDialog
            isOpen
            onClose={vi.fn()}
            reading={false}
            applying={false}
            report={null}
            plan={null}
            progress={null}
            failures={null}
            cancelling={false}
            error="读取 Lightroom 目录失败：文件损坏"
            onDismissError={dismissLrcat}
            onPick={vi.fn()}
            onApply={vi.fn()}
            onCancel={vi.fn()}
          />
        </TaskMutexProvider>
      </ToastProvider>,
    );

    const alerts = screen.getAllByRole('alert');
    expect(alerts.some((el) => el.textContent?.includes('读取 Lightroom 目录失败：文件损坏'))).toBe(true);
  });

  it('LensPresetPanel, RenderOptions, WatermarkOptions, and ThumbnailGrid expose WCAG form semantics', async () => {
    const user = userEvent.setup();
    mockInvokeCommand('get_lens_presets_cmd', []);

    render(<LensPresetPanel isOpen onApply={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /编辑预设/ }));

    const nameInput = screen.getByLabelText('镜头型号');
    expect(nameInput).toBeRequired();
    expect(nameInput).not.toHaveAttribute('aria-invalid');

    // Submitting empty form with noValidate shows custom role="alert" bound via aria-describedby
    await user.click(screen.getByRole('button', { name: '添加预设' }));
    const err = await screen.findByRole('alert');
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(nameInput.getAttribute('aria-describedby')).toContain(err.id);

    // Typing clears presetError
    await user.type(nameInput, '35mm');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(nameInput).not.toHaveAttribute('aria-invalid');

    // RenderOptions wraps output format radios in <fieldset><legend>输出格式</legend>
    render(
      <RenderOptions
        format="jpg"
        longEdge={0}
        qualityText="92"
        onChangeFormat={vi.fn()}
        onChangeLongEdge={vi.fn()}
        onChangeQuality={vi.fn()}
      />,
    );
    expect(screen.getByRole('group', { name: '输出格式' })).toBeInTheDocument();

    // WatermarkOptions binds aria-describedby only when enabled=true
    const { rerender: rerenderWm } = render(
      <WatermarkOptions
        enabled={false}
        preset="gallery"
        size={14}
        onChangeEnabled={vi.fn()}
        onChangePreset={vi.fn()}
        onChangeSize={vi.fn()}
      />,
    );
    const wmCheckbox = screen.getByLabelText('给成片加底边水印');
    expect(wmCheckbox).not.toHaveAttribute('aria-describedby');

    rerenderWm(
      <WatermarkOptions
        enabled
        preset="gallery"
        size={14}
        onChangeEnabled={vi.fn()}
        onChangePreset={vi.fn()}
        onChangeSize={vi.fn()}
      />,
    );
    const descId = wmCheckbox.getAttribute('aria-describedby');
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)).not.toBeNull();

    // ThumbnailGrid search input sets aria-invalid when queryParse.errors is non-empty
    const { rerender: rerenderGrid } = render(
      <ThumbnailGrid
        groups={[]}
        selectedIndex={0}
        onSelect={vi.fn()}
        searchOpen
        searchQuery="rating>abc"
        onSearchQueryChange={vi.fn()}
        queryParse={{ terms: [], errors: ['无效的星级数值'], pending: [] }}
      />,
    );
    const searchInput = screen.getByRole('textbox', { name: '按查询条件筛选照片' });
    expect(searchInput).toHaveAttribute('aria-invalid', 'true');
    expect(searchInput).toHaveAttribute('aria-describedby', 'grid-query-hint');

    rerenderGrid(
      <ThumbnailGrid
        groups={[]}
        selectedIndex={0}
        onSelect={vi.fn()}
        searchOpen
        searchQuery="rating>=3"
        onSearchQueryChange={vi.fn()}
        queryParse={{ terms: [], errors: [], pending: [] }}
      />,
    );
    expect(searchInput).not.toHaveAttribute('aria-invalid');
  });
});
