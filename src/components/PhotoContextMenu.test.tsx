import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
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

    await user.click(screen.getByRole('menuitemradio', { name: '评 4 星' }));
    expect(props.onRate).toHaveBeenCalledWith(4);
    expect(props.onClose).toHaveBeenCalled();

    await user.click(screen.getByRole('menuitemcheckbox', { name: /标记保留/ }));
    expect(props.onFlag).toHaveBeenCalledWith('pick');

    await user.click(screen.getByRole('menuitemradio', { name: /色标：红/ }));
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

  it('shows batch header, batch labels, and aria-checked=false on toggle items in batch mode', () => {
    const batch = [
      makePhoto('DSC0001', { rating: 4, flag: 'pick', label: 'Red' }),
      makePhoto('DSC0002', { rating: 2, flag: 'reject', label: 'Blue' }),
      makePhoto('DSC0003'),
    ];
    renderMenu({ targetGroups: batch, primaryGroup: batch[0] });

    expect(screen.getByTestId('photo-context-menu-batch-header')).toHaveTextContent('已选 3 张');
    expect(screen.getByText(/在 Adobe Photoshop 中打开 \(3 张\)/)).toBeInTheDocument();
    expect(screen.getByText('复制 3 个文件路径')).toBeInTheDocument();
    expect(screen.getByText('导出已选 3 张…')).toBeInTheDocument();
    expect(screen.queryByRole('menuitemcheckbox', { name: /设为对比基准/ })).toBeNull();

    expect(screen.getByRole('menuitemradio', { name: '评 4 星' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('menuitemcheckbox', { name: /标记保留/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('menuitemcheckbox', { name: /标记淘汰/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('menuitemradio', { name: /色标：红/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('exposes accurate aria-checked states and .tap-target on rating stars and color labels', () => {
    const photo = makePhoto('DSC0001', { rating: 3, flag: 'pick', label: 'Green' });
    renderMenu({ targetGroups: [photo], primaryGroup: photo, pinnedId: photo.id });

    const star3 = screen.getByRole('menuitemradio', { name: '评 3 星' });
    const star4 = screen.getByRole('menuitemradio', { name: '评 4 星' });
    expect(star3).toHaveAttribute('aria-checked', 'true');
    expect(star4).toHaveAttribute('aria-checked', 'false');
    expect(star3.className).toContain('tap-target');

    const green = screen.getByRole('menuitemradio', { name: /色标：绿/ });
    const red = screen.getByRole('menuitemradio', { name: /色标：红/ });
    expect(green).toHaveAttribute('aria-checked', 'true');
    expect(red).toHaveAttribute('aria-checked', 'false');
    expect(green.className).toContain('tap-target');

    expect(screen.getByRole('menuitemcheckbox', { name: /标记保留/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menuitemcheckbox', { name: /标记淘汰/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('menuitemcheckbox', { name: /取消对比基准/ })).toHaveAttribute('aria-checked', 'true');
  });

  it('focuses first enabled menuitem on open and supports ArrowDown/ArrowUp/Home/End across all menuitem roles', () => {
    renderMenu();
    const menu = screen.getByRole('menu', { name: '照片操作菜单' });
    const star1 = screen.getByRole('menuitemradio', { name: '评 1 星' });
    const star2 = screen.getByRole('menuitemradio', { name: '评 2 星' });
    const exportItem = screen.getByRole('menuitem', { name: /批量导出/ });

    expect(document.activeElement).toBe(star1);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(star2);

    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(star1);

    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(exportItem);

    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(star1);
  });

  it('dismisses on Escape, Tab, Shift+Tab, and outside pointerdown, restoring focus on keyboard dismissal', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);
    trigger.focus();

    const props = renderMenu();
    const menu = screen.getByRole('menu', { name: '照片操作菜单' });

    fireEvent.keyDown(menu, { key: 'Tab' });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);

    screen.getByRole('menuitemradio', { name: '评 1 星' }).focus();
    fireEvent.keyDown(menu, { key: 'Tab', shiftKey: true });
    expect(props.onClose).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(trigger);

    screen.getByRole('menuitemradio', { name: '评 1 星' }).focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(trigger);

    fireEvent.pointerDown(document.body);
    expect(props.onClose).toHaveBeenCalledTimes(4);

    trigger.remove();
  });

  it('restores focus after non-modal action but skips focus restoration for modal actions', async () => {
    const user = userEvent.setup();
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);
    trigger.focus();

    const props = renderMenu();
    await user.click(screen.getByRole('menuitem', { name: /复制文件路径/ }));
    expect(props.onCopyFilePaths).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);

    const metaItem = screen.getByRole('menuitem', { name: /编辑镜头元数据/ });
    metaItem.focus();
    fireEvent.click(metaItem);
    expect(props.onEditMetadata).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(trigger);

    const exportItem = screen.getByRole('menuitem', { name: /批量导出/ });
    exportItem.focus();
    fireEvent.click(exportItem);
    expect(props.onExport).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(trigger);

    trigger.remove();
  });

  it('supports ArrowRight, ArrowLeft, and Escape for Open With submenu with proper ARIA attributes', () => {
    const props = renderMenu();
    const menu = screen.getByRole('menu', { name: '照片操作菜单' });
    const openWithBtn = screen.getByRole('menuitem', { name: /打开方式/ });

    expect(openWithBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(openWithBtn).toHaveAttribute('aria-expanded', 'false');

    openWithBtn.focus();
    fireEvent.keyDown(menu, { key: 'ArrowRight' });

    expect(openWithBtn).toHaveAttribute('aria-expanded', 'true');
    const submenu = screen.getByRole('menu', { name: '打开方式' });
    expect(submenu).toBeInTheDocument();
    expect(document.activeElement).toBe(
      within(submenu).getByRole('menuitem', { name: /Adobe Photoshop/ }),
    );

    // ArrowLeft collapses submenu and returns focus to trigger
    fireEvent.keyDown(menu, { key: 'ArrowLeft' });
    expect(openWithBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu', { name: '打开方式' })).toBeNull();
    expect(document.activeElement).toBe(openWithBtn);

    // Re-open with ArrowRight, then Escape collapses submenu without closing main menu
    fireEvent.keyDown(menu, { key: 'ArrowRight' });
    const reopenedSubmenu = screen.getByRole('menu', { name: '打开方式' });
    expect(document.activeElement).toBe(
      within(reopenedSubmenu).getByRole('menuitem', { name: /Adobe Photoshop/ }),
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(openWithBtn).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(openWithBtn);
  });
});
