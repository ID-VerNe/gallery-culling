import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PhotoContextMenu, type PhotoContextMenuProps } from './PhotoContextMenu';
import { ShortcutPresetProvider } from '../contexts/ShortcutPresetContext';
import type { ExternalEditorProfile, PhotoGroupInfo, ShortcutPreset } from '../types';

function makePhoto(id: string, overrides: Partial<PhotoGroupInfo> = {}): PhotoGroupInfo {
  return {
    id,
    baseName: id,
    jpg: { name: `${id}.JPG`, extension: 'JPG', path: `D:/JPG/${id}.JPG`, size: 1000, mtime: 1 },
    raw: { name: `${id}.ARW`, extension: 'ARW', path: `D:/RAW/${id}.ARW`, size: 2000, mtime: 1 },
    status: 'COMPLETE',
    rating: 0,
    flag: 'none',
    label: '',
    hasXmp: false,
    retouched: false,
    ...overrides,
  };
}

const editors: ExternalEditorProfile[] = [
  { id: 'ps', name: 'Adobe Photoshop', path: 'C:/PS/Photoshop.exe', isDefault: true },
  { id: 'c1', name: 'Capture One', path: 'C:/C1/CaptureOne.exe', isDefault: false },
];

function renderMenu(
  overrides: Partial<PhotoContextMenuProps> = {},
  preset: ShortcutPreset = 'left_hand',
) {
  const photo = makePhoto('DSC0001');
  const props: PhotoContextMenuProps = {
    isOpen: true,
    x: 120,
    y: 160,
    targetGroups: [photo],
    primaryGroup: photo,
    pinnedId: null,
    externalEditors: editors,
    onClose: vi.fn(),
    onRate: vi.fn(),
    onFlag: vi.fn(),
    onClear: vi.fn(),
    onLabel: vi.fn(),
    onTogglePin: vi.fn(),
    onEditMetadata: vi.fn(),
    onOpenExternal: vi.fn(),
    onOpenWithEditor: vi.fn(),
    onRevealInFileManager: vi.fn(),
    onCopyFilePaths: vi.fn(),
    onExport: vi.fn(),
    ...overrides,
  };

  render(
    <ShortcutPresetProvider preset={preset}>
      <PhotoContextMenu {...props} />
    </ShortcutPresetProvider>,
  );

  return props;
}

describe('PhotoContextMenu', () => {
  it('renders into document.body via portal with ARIA menu role and preset-aware shortcuts', () => {
    renderMenu({}, 'left_hand');
    const menu = screen.getByRole('menu', { name: '照片操作菜单' });
    expect(menu.parentElement).toBe(document.body);
    expect(screen.getByText('F')).toBeInTheDocument();
    expect(screen.getByText('Shift + 1 ~ 5')).toBeInTheDocument();
    expect(screen.getByText('Ctrl/⌘ + R')).toBeInTheDocument();
  });

  it('updates shortcut hints when using lightroom_classic preset', () => {
    renderMenu({}, 'lightroom_classic');
    expect(screen.getByText('P')).toBeInTheDocument();
    expect(screen.getByText('U / 0 / R')).toBeInTheDocument();
    expect(screen.getByText('6 ~ 9')).toBeInTheDocument();
  });

  it('triggers rating, flag, clear, color label, open with editor, reveal, copy, and export actions', async () => {
    const user = userEvent.setup();
    const props = renderMenu();

    await user.click(screen.getByRole('menuitem', { name: '评 4 星' }));
    expect(props.onRate).toHaveBeenCalledWith(4);
    expect(props.onClose).toHaveBeenCalled();

    await user.click(screen.getByRole('menuitem', { name: /标记保留/ }));
    expect(props.onFlag).toHaveBeenCalledWith('pick');

    await user.click(screen.getByRole('menuitem', { name: /色标：红/ }));
    expect(props.onLabel).toHaveBeenCalledWith('Red');

    await user.click(screen.getByRole('menuitem', { name: /打开方式/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Capture One' }));
    expect(props.onOpenWithEditor).toHaveBeenCalledWith(editors[1]);

    await user.click(screen.getByRole('menuitem', { name: /在文件管理器中显示/ }));
    expect(props.onRevealInFileManager).toHaveBeenCalled();

    await user.click(screen.getByRole('menuitem', { name: /复制文件路径/ }));
    expect(props.onCopyFilePaths).toHaveBeenCalled();

    await user.click(screen.getByRole('menuitem', { name: /批量导出/ }));
    expect(props.onExport).toHaveBeenCalled();
  });

  it('shows batch header and batch labels when targeting multiple selected photos', () => {
    const batch = [makePhoto('DSC0001'), makePhoto('DSC0002'), makePhoto('DSC0003')];
    renderMenu({ targetGroups: batch, primaryGroup: batch[0] });

    expect(screen.getByTestId('photo-context-menu-batch-header')).toHaveTextContent('已选 3 张');
    expect(screen.getByText(/在 Adobe Photoshop 中打开 \(3 张\)/)).toBeInTheDocument();
    expect(screen.getByText('复制 3 个文件路径')).toBeInTheDocument();
    expect(screen.getByText('导出已选 3 张…')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /设为对比基准/ })).toBeNull();
  });

  it('dismisses on Escape and outside pointerdown', () => {
    const props = renderMenu();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(document.body);
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it('supports ArrowDown and ArrowUp keyboard navigation across menuitems', () => {
    renderMenu();
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '评 1 星' }));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '评 2 星' }));
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '评 1 星' }));
  });
});
