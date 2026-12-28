import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BottomBar } from './BottomBar';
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
    await user.click(chevron);

    expect(screen.getByRole('menu', { name: '外部打开与文件定位' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: /Adobe Lightroom/ }));
    expect(onOpenWithEditor).toHaveBeenCalledWith(editors[1]);

    await user.click(chevron);
    await user.click(screen.getByRole('menuitem', { name: /在文件管理器中显示/ }));
    expect(onRevealInFileManager).toHaveBeenCalledTimes(1);

    await user.click(chevron);
    await user.click(screen.getByRole('menuitem', { name: /复制 3 个文件路径/ }));
    expect(onCopyFilePath).toHaveBeenCalledTimes(1);
  });
});
