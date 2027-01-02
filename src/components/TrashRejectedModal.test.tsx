import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TrashRejectedModal } from './TrashRejectedModal';
import { ToastProvider } from './Toast';
import type { PhotoGroupInfo, TrashOutcome } from '../types';
import { api } from '../services/api';

vi.mock('../services/api', () => ({
  api: {
    trashPhotos: vi.fn(),
  },
}));

function makeGroup(overrides: Partial<PhotoGroupInfo> & { id: string; baseName: string }): PhotoGroupInfo {
  return {
    status: 'COMPLETE',
    rating: 0,
    flag: 'reject',
    label: '',
    hasXmp: false,
    hasAcr: false,
    retouched: false,
    ...overrides,
  };
}

const sampleGroups: PhotoGroupInfo[] = [
  makeGroup({
    id: 'g1',
    baseName: 'IMG_001',
    flag: 'reject',
    hasXmp: true,
    hasAcr: true,
    raw: { name: 'IMG_001.CR3', extension: 'cr3', path: '/photos/IMG_001.CR3', size: 20 * 1024 * 1024, mtime: 1 },
    jpg: { name: 'IMG_001.JPG', extension: 'jpg', path: '/photos/IMG_001.JPG', size: 5 * 1024 * 1024, mtime: 1 },
  }),
  makeGroup({
    id: 'g2',
    baseName: 'IMG_002',
    flag: 'reject',
    status: 'RAW_ONLY',
    hasXmp: false,
    raw: { name: 'IMG_002.ARW', extension: 'arw', path: '/photos/IMG_002.ARW', size: 30 * 1024 * 1024, mtime: 2 },
  }),
  makeGroup({
    id: 'g3',
    baseName: 'IMG_003',
    flag: 'pick',
    jpg: { name: 'IMG_003.JPG', extension: 'jpg', path: '/photos/IMG_003.JPG', size: 4 * 1024 * 1024, mtime: 3 },
  }),
];

describe('TrashRejectedModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('displays rejected counts, sidecars, reclaimable size, safety note, and updates with checkboxes', () => {
    render(
      <ToastProvider>
        <TrashRejectedModal
          isOpen
          onClose={vi.fn()}
          groups={sampleGroups}
          onTrashed={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(screen.getByText('2 组')).toBeInTheDocument();
    expect(screen.getAllByText(/55\.0 MB/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('IMG_001.CR3')).toBeInTheDocument();
    expect(screen.getByText('IMG_001.xmp')).toBeInTheDocument();
    expect(screen.getByText('IMG_001.JPG')).toBeInTheDocument();
    expect(screen.getByText('IMG_001.acr')).toBeInTheDocument();
    expect(screen.getByText('IMG_002.ARW')).toBeInTheDocument();
    expect(screen.queryByText('IMG_003.JPG')).not.toBeInTheDocument();
    expect(screen.getByText(/系统回收站 \/ 废纸篓/)).toBeInTheDocument();

    // Uncheck RAW -> only JPG + .acr remains (5.0 MB)
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    expect(screen.queryByText('IMG_001.CR3')).not.toBeInTheDocument();
    expect(screen.queryByText('IMG_001.xmp')).not.toBeInTheDocument();
    expect(screen.getByText('IMG_001.JPG')).toBeInTheDocument();
    expect(screen.getByText('IMG_001.acr')).toBeInTheDocument();

    // Uncheck JPG as well -> confirm disabled + visible hint
    fireEvent.click(checkboxes[1]);
    expect(screen.getByText(/请至少勾选一种存在待清理文件的类型/)).toBeInTheDocument();
    const confirmBtn = screen.getByRole('button', { name: /移入回收站/ });
    expect(confirmBtn).toBeDisabled();
  });

  it('renders inline empty state when there are 0 rejected photos', () => {
    render(
      <ToastProvider>
        <TrashRejectedModal
          isOpen
          onClose={vi.fn()}
          groups={[sampleGroups[2]]}
          onTrashed={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(screen.getByText('没有需要清理的废片')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /移入回收站/ })).not.toBeInTheDocument();
  });

  it('displays visible blockedReason and disables confirm when another task is running', () => {
    render(
      <ToastProvider>
        <TrashRejectedModal
          isOpen
          onClose={vi.fn()}
          groups={sampleGroups}
          onTrashed={vi.fn()}
          blockedReason="正在导出照片，暂时不能清理废片。"
        />
      </ToastProvider>,
    );

    expect(screen.getByText('正在导出照片，暂时不能清理废片。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /移入回收站/ })).toBeDisabled();
  });

  it('calls api.trashPhotos, invokes onTrashed, and displays role=alert on partial failure', async () => {
    const partialOutcome: TrashOutcome = {
      trashedPaths: ['/photos/IMG_001.CR3', '/photos/IMG_001.JPG'],
      sidecarsTrashed: 2,
      failed: [{ path: '/photos/IMG_002.ARW', error: '文件被其他程序占用' }],
    };
    vi.mocked(api.trashPhotos).mockResolvedValueOnce(partialOutcome);

    const onTrashed = vi.fn();
    const onClose = vi.fn();
    const onRunningChange = vi.fn();

    render(
      <ToastProvider>
        <TrashRejectedModal
          isOpen
          onClose={onClose}
          groups={sampleGroups}
          onTrashed={onTrashed}
          onRunningChange={onRunningChange}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /移入回收站/ }));

    await waitFor(() => {
      expect(api.trashPhotos).toHaveBeenCalledWith([
        '/photos/IMG_001.CR3',
        '/photos/IMG_001.JPG',
        '/photos/IMG_002.ARW',
      ]);
    });

    expect(onTrashed).toHaveBeenCalledWith(partialOutcome);
    expect(onClose).not.toHaveBeenCalled();
    expect(onRunningChange).toHaveBeenNthCalledWith(1, true);
    expect(onRunningChange).toHaveBeenNthCalledWith(2, false);

    const alerts = await screen.findAllByRole('alert');
    const failureAlert = alerts.find((el) => el.textContent?.includes('/photos/IMG_002.ARW'));
    expect(failureAlert).toBeDefined();
    expect(failureAlert).toHaveTextContent('文件被其他程序占用');
  });
});
