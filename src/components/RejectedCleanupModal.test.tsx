import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RejectedCleanupModal } from './RejectedCleanupModal';
import { TaskMutexProvider, useActivity } from '../hooks/useTaskMutex';
import {
  invokeCount,
  lastInvokeArgs,
  mockInvokeCommand,
  resetInvokeMocks,
} from '../test/setup';
import type { PhotoGroupInfo } from '../types';
import type { TaskActivity } from '../utils/taskMutex';

const SAMPLE_GROUPS: PhotoGroupInfo[] = [
  {
    id: 'r1',
    baseName: 'IMG_0001',
    jpg: { name: 'IMG_0001.JPG', extension: 'jpg', path: 'D:/JPG/IMG_0001.JPG', size: 4_000_000, mtime: 1 },
    raw: { name: 'IMG_0001.ARW', extension: 'arw', path: 'D:/RAW/IMG_0001.ARW', size: 24_000_000, mtime: 1 },
    status: 'COMPLETE',
    rating: 0,
    flag: 'reject',
    label: '',
    hasXmp: true,
    hasAcr: true,
    retouched: false,
  },
  {
    id: 'r2',
    baseName: 'IMG_0002',
    jpg: { name: 'IMG_0002.JPG', extension: 'jpg', path: 'D:/JPG/IMG_0002.JPG', size: 5_000_000, mtime: 2 },
    status: 'JPG_ONLY',
    rating: 0,
    flag: 'reject',
    label: '',
    hasXmp: false,
    hasAcr: false,
    retouched: false,
  },
  {
    id: 'p1',
    baseName: 'IMG_0003',
    jpg: { name: 'IMG_0003.JPG', extension: 'jpg', path: 'D:/JPG/IMG_0003.JPG', size: 5_000_000, mtime: 3 },
    status: 'JPG_ONLY',
    rating: 4,
    flag: 'pick',
    label: '',
    hasXmp: false,
    hasAcr: false,
    retouched: false,
  },
];

const ActiveTaskBlocker: React.FC<{ activity: TaskActivity }> = ({ activity }) => {
  useActivity(activity, true);
  return null;
};

describe('RejectedCleanupModal', () => {
  beforeEach(() => {
    resetInvokeMocks();
  });

  it('展示准确的淘汰组数、JPG/RAW/旁车计数与预计体积', () => {
    render(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={SAMPLE_GROUPS}
          onGroupsCleaned={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText(/2 组淘汰照片/)).toBeInTheDocument();
    expect(screen.getByText(/2 JPG/)).toBeInTheDocument();
    expect(screen.getByText(/1 RAW/)).toBeInTheDocument();
    expect(screen.getByText(/2 XMP\/ACR 旁车/)).toBeInTheDocument();
    expect(screen.getByText(/约 31\.5 MB/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认清理 (2 组)' })).toBeEnabled();
  });

  it('默认选择「移至回收站」，确认后调用 trash_photos_cmd 并移除已清理组', async () => {
    const user = userEvent.setup();
    const onGroupsCleaned = vi.fn();
    mockInvokeCommand('trash_photos_cmd', { succeeded: 5, skipped: 0, failed: [] });

    render(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={SAMPLE_GROUPS}
          onGroupsCleaned={onGroupsCleaned}
        />
      </TaskMutexProvider>,
    );

    await user.click(screen.getByRole('button', { name: '确认清理 (2 组)' }));

    await waitFor(() => {
      expect(invokeCount('trash_photos_cmd')).toBe(1);
    });
    expect(lastInvokeArgs('trash_photos_cmd')).toEqual({
      filePaths: [
        'D:/JPG/IMG_0001.JPG',
        'D:/RAW/IMG_0001.ARW',
        'D:/RAW/IMG_0001.xmp',
        'D:/JPG/IMG_0001.acr',
        'D:/JPG/IMG_0002.JPG',
      ],
    });
    expect(onGroupsCleaned).toHaveBeenCalledWith(['r1', 'r2']);
    expect(screen.getByRole('status')).toHaveTextContent(/已完成回收站清理.*移出 2 组照片.*成功处理 5 个文件/);
  });

  it('切换到「移至 _Rejected 子目录」并确认时调用 quarantine_photos_cmd', async () => {
    const user = userEvent.setup();
    const onGroupsCleaned = vi.fn();
    mockInvokeCommand('quarantine_photos_cmd', { succeeded: 5, skipped: 0, failed: [] });

    render(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={SAMPLE_GROUPS}
          onGroupsCleaned={onGroupsCleaned}
        />
      </TaskMutexProvider>,
    );

    await user.click(screen.getByRole('radio', { name: /移至 _Rejected 子目录/ }));
    await user.click(screen.getByRole('button', { name: '确认清理 (2 组)' }));

    await waitFor(() => {
      expect(invokeCount('quarantine_photos_cmd')).toBe(1);
    });
    expect(onGroupsCleaned).toHaveBeenCalledWith(['r1', 'r2']);
    expect(screen.getByRole('status')).toHaveTextContent(/已完成 _Rejected 隔离.*移出 2 组照片/);
  });

  it('有后台任务（如扫描/导出）运行时显示互斥原因并禁用确认按钮', () => {
    render(
      <TaskMutexProvider>
        <ActiveTaskBlocker activity="scan" />
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={SAMPLE_GROUPS}
          onGroupsCleaned={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    expect(screen.getByText('正在扫描照片，暂时不能清理淘汰照片。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认清理 (2 组)' })).toBeDisabled();
  });

  it('部分文件失败时保留受影响组并在弹窗内展示失败计数与文件清单', async () => {
    const user = userEvent.setup();
    const onGroupsCleaned = vi.fn();
    const onError = vi.fn();
    mockInvokeCommand('trash_photos_cmd', {
      succeeded: 4,
      skipped: 0,
      failed: [{ path: 'D:/RAW/IMG_0001.ARW', reason: '文件被占用' }],
    });

    render(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={SAMPLE_GROUPS}
          onGroupsCleaned={onGroupsCleaned}
          onError={onError}
        />
      </TaskMutexProvider>,
    );

    await user.click(screen.getByRole('button', { name: '确认清理 (2 组)' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    // r1 有文件失败，必须保留；r2 全部成功，立即移除。
    expect(onGroupsCleaned).toHaveBeenCalledWith(['r2']);
    expect(screen.getByRole('alert')).toHaveTextContent(/部分清理失败.*失败 1 个.*保留 1 组/);
    expect(screen.getByText(/D:\/RAW\/IMG_0001\.ARW（文件被占用）/)).toBeInTheDocument();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('存在精修成果时默认排除并突出提示，仅在显式勾选后才一并清理', async () => {
    const user = userEvent.setup();
    mockInvokeCommand('trash_photos_cmd', { succeeded: 4, skipped: 0, failed: [] });

    const groupsWithEdited: PhotoGroupInfo[] = [
      {
        ...SAMPLE_GROUPS[0],
        edited: {
          name: 'IMG_0001_edit.tif',
          extension: 'tif',
          path: 'D:/JPG/IMG_0001_edit.tif',
          size: 10_000_000,
          mtime: 1,
        },
      },
    ];

    const { rerender } = render(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={groupsWithEdited}
          onGroupsCleaned={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    // 默认排除精修：汇总显示「已排除 1 精修」，且体积不含 10MB 精修文件（28MB ≈ 26.7 MB）
    expect(screen.getByText(/已排除 1 精修/)).toBeInTheDocument();
    expect(screen.getByText(/约 26\.7 MB/)).toBeInTheDocument();
    expect(
      screen.getByText(/检测到 1 个精修成果文件，默认已排除，不会被清理/),
    ).toBeInTheDocument();

    const checkbox = screen.getByRole('checkbox', {
      name: /一并清理精修成果（高风险，默认排除）/,
    });
    expect(checkbox).not.toBeChecked();

    // 默认确认：绝不传 edited 路径
    await user.click(screen.getByRole('button', { name: '确认清理 (1 组)' }));
    await waitFor(() => {
      expect(invokeCount('trash_photos_cmd')).toBe(1);
    });
    expect(lastInvokeArgs('trash_photos_cmd')).toEqual({
      filePaths: [
        'D:/JPG/IMG_0001.JPG',
        'D:/RAW/IMG_0001.ARW',
        'D:/RAW/IMG_0001.xmp',
        'D:/JPG/IMG_0001.acr',
      ],
    });
    expect(screen.getByRole('status')).toHaveTextContent(/已保留 1 个精修成果未动/);

    // 显式勾选后：文案变为风险警告，体积计入精修文件（38MB ≈ 36.2 MB），确认时才传入 edited 路径
    await user.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(screen.getByText(/含 1 精修/)).toBeInTheDocument();
    expect(screen.getByText(/约 36\.2 MB/)).toBeInTheDocument();
    expect(screen.getByText(/注意：已勾选一并清理 1 个精修成果文件/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '确认清理 (1 组)' }));
    await waitFor(() => {
      expect(invokeCount('trash_photos_cmd')).toBe(2);
    });
    expect(lastInvokeArgs('trash_photos_cmd')).toEqual({
      filePaths: [
        'D:/JPG/IMG_0001.JPG',
        'D:/RAW/IMG_0001.ARW',
        'D:/JPG/IMG_0001_edit.tif',
        'D:/RAW/IMG_0001.xmp',
        'D:/JPG/IMG_0001.acr',
      ],
    });

    // 关闭再重新打开后，必须恢复为未勾选（默认排除）
    rerender(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen={false}
          onClose={vi.fn()}
          groups={groupsWithEdited}
          onGroupsCleaned={vi.fn()}
        />
      </TaskMutexProvider>,
    );
    rerender(
      <TaskMutexProvider>
        <RejectedCleanupModal
          isOpen
          onClose={vi.fn()}
          groups={groupsWithEdited}
          onGroupsCleaned={vi.fn()}
        />
      </TaskMutexProvider>,
    );
    expect(
      screen.getByRole('checkbox', { name: /一并清理精修成果（高风险，默认排除）/ }),
    ).not.toBeChecked();
  });
});
