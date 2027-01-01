import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BottomBar } from './BottomBar';
import { STATUS_BAR } from './viewportBarStyles';
import type { ExternalEditorProfile, PhotoGroupInfo } from '../types';

const samplePhoto: PhotoGroupInfo = {
  id: 'DSC0001',
  baseName: 'DSC0001',
  jpg: { name: 'DSC0001.JPG', extension: 'JPG', path: 'D:/JPG/DSC0001.JPG', size: 1000, mtime: 1 },
  status: 'JPG_ONLY',
  rating: 0,
  flag: 'none',
  label: '',
  hasXmp: false,
  retouched: false,
};

const editors: ExternalEditorProfile[] = [
  { id: 'ps', name: 'Adobe Photoshop', path: 'C:/PS/Photoshop.exe', isDefault: true },
  { id: 'lr', name: 'Adobe Lightroom', path: 'C:/LR/Lightroom.exe', isDefault: false },
];

describe('BottomBar external open split button', () => {
  it('shows batch count on primary button when selectedCount > 1 and opens dropdown menu from chevron', async () => {
    const user = userEvent.setup();
    const onOpenExternal = vi.fn();
    const onOpenWithEditor = vi.fn();
    const onRevealInFileManager = vi.fn();
    const onCopyFilePath = vi.fn();

    render(
      <BottomBar
        currentGroup={samplePhoto}
        currentIndex={0}
        totalCount={5}
        selectedCount={3}
        externalEditors={editors}
        onOpenExternal={onOpenExternal}
        onOpenWithEditor={onOpenWithEditor}
        onRevealInFileManager={onRevealInFileManager}
        onCopyFilePath={onCopyFilePath}
      />,
    );

    const primaryBtn = screen.getByRole('button', { name: /批量打开已选 3 张照片/ });
    expect(primaryBtn).toHaveTextContent('外部打开 (3)');
    await user.click(primaryBtn);
    expect(onOpenExternal).toHaveBeenCalledTimes(1);

    const chevron = screen.getByRole('button', { name: '更多外部打开选项' });
    expect(chevron.className).toContain('tap-target');
    expect(chevron.parentElement?.className).not.toContain('overflow-hidden');
    expect(STATUS_BAR).toContain('overflow-x-clip');
    expect(STATUS_BAR).not.toContain('overflow-hidden');

    await user.click(chevron);

    const menu = screen.getByRole('menu', { name: '外部打开与文件定位' });
    expect(menu).toBeInTheDocument();
    expect(chevron).toHaveAttribute('aria-controls', menu.id);

    const items = screen.getAllByRole('menuitem');
    for (const item of items) {
      expect(item.className).toContain('focus-ring-inset');
    }

    await user.click(screen.getByRole('menuitem', { name: /Adobe Lightroom/ }));
    expect(onOpenWithEditor).toHaveBeenCalledWith(editors[1]);

    await user.click(chevron);
    await user.click(screen.getByRole('menuitem', { name: /在文件管理器中显示/ }));
    expect(onRevealInFileManager).toHaveBeenCalledTimes(1);

    await user.click(chevron);
    await user.click(screen.getByRole('menuitem', { name: /复制 3 个文件路径/ }));
    expect(onCopyFilePath).toHaveBeenCalledTimes(1);
  });

  it('supports ArrowDown/ArrowUp open, Home/End navigation, Escape focus return, Tab dismissal, and non-stealing outside pointer click', () => {
    const onOpenExternal = vi.fn();
    const onOpenWithEditor = vi.fn();
    const onRevealInFileManager = vi.fn();
    const onCopyFilePath = vi.fn();

    render(
      <BottomBar
        currentGroup={samplePhoto}
        currentIndex={0}
        totalCount={5}
        externalEditors={editors}
        onOpenExternal={onOpenExternal}
        onOpenWithEditor={onOpenWithEditor}
        onRevealInFileManager={onRevealInFileManager}
        onCopyFilePath={onCopyFilePath}
      />,
    );

    const chevron = screen.getByRole('button', { name: '更多外部打开选项' });
    chevron.focus();

    // ArrowDown opens menu and focuses first item
    fireEvent.keyDown(chevron, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: '外部打开与文件定位' });
    const psItem = screen.getByRole('menuitem', { name: /Adobe Photoshop/ });
    const lrItem = screen.getByRole('menuitem', { name: /Adobe Lightroom/ });
    const copyItem = screen.getByRole('menuitem', { name: /复制文件路径/ });
    expect(document.activeElement).toBe(psItem);

    // ArrowDown / End / Home navigation
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(lrItem);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(copyItem);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(psItem);

    // Escape closes and returns focus to chevron
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '外部打开与文件定位' })).toBeNull();
    expect(document.activeElement).toBe(chevron);

    // ArrowUp opens menu and focuses last item
    fireEvent.keyDown(chevron, { key: 'ArrowUp' });
    const copyItem2 = screen.getByRole('menuitem', { name: /复制文件路径/ });
    expect(document.activeElement).toBe(copyItem2);

    // Tab closes menu
    fireEvent.keyDown(screen.getByRole('menu', { name: '外部打开与文件定位' }), { key: 'Tab' });
    expect(screen.queryByRole('menu', { name: '外部打开与文件定位' })).toBeNull();

    // Outside pointer click closes menu without stealing focus to trigger
    fireEvent.keyDown(chevron, { key: 'ArrowDown' });
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.pointerDown(outside);
    expect(screen.queryByRole('menu', { name: '外部打开与文件定位' })).toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('focuses fallback default-program menuitem when no external editors are configured', () => {
    render(
      <BottomBar
        currentGroup={samplePhoto}
        currentIndex={0}
        totalCount={5}
        externalEditors={[]}
        onOpenExternal={vi.fn()}
      />,
    );

    const chevron = screen.getByRole('button', { name: '更多外部打开选项' });
    fireEvent.click(chevron);
    const fallbackItem = screen.getByRole('menuitem', { name: /使用默认程序打开/ });
    expect(document.activeElement).toBe(fallbackItem);
    expect(fallbackItem.className).toContain('focus-ring-inset');
  });
});
