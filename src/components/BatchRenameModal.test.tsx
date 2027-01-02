import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BatchRenameModal } from './BatchRenameModal';
import { TaskMutexProvider, useActivity } from '../hooks/useTaskMutex';
import type { TaskActivity } from '../utils/taskMutex';
import { mockInvokeCommand, invokeCalls } from '../test/setup';
import type { BatchRenameResult, PhotoGroupInfo } from '../types';

const GROUP_1: PhotoGroupInfo = {
  id: 'IMG_0001',
  baseName: 'IMG_0001',
  status: 'COMPLETE',
  raw: { path: '/shoot/IMG_0001.ARW', name: 'IMG_0001.ARW', size: 1000, mtime: 100, extension: 'ARW' },
  jpg: { path: '/shoot/IMG_0001.JPG', name: 'IMG_0001.JPG', size: 500, mtime: 100, extension: 'JPG' },
  edited: { path: '/shoot/IMG_0001_edit.jpg', name: 'IMG_0001_edit.jpg', size: 600, mtime: 100, extension: 'jpg' },
  hasXmp: true,
  hasAcr: true,
  retouched: false,
  rating: 4,
  flag: 'pick',
  label: 'red',
};

const GROUP_2: PhotoGroupInfo = {
  id: 'IMG_0002',
  baseName: 'IMG_0002',
  status: 'RAW_ONLY',
  raw: { path: '/shoot/IMG_0002.ARW', name: 'IMG_0002.ARW', size: 1000, mtime: 100, extension: 'ARW' },
  hasXmp: false,
  retouched: false,
  rating: 3,
  flag: 'none',
  label: '',
};

const ALL_GROUPS = [GROUP_1, GROUP_2];

function Blocker({ activity }: { activity: TaskActivity }) {
  useActivity(activity, true);
  return null;
}

describe('BatchRenameModal', () => {

  it('renders live before/after preview with paired asset badges and applies rename + single-step undo', async () => {
    const renameResult: BatchRenameResult = {
      renamedGroups: 2,
      renamedFiles: 6,
      canUndo: true,
      mappings: [
        {
          oldGroupId: 'IMG_0001',
          newGroupId: '2026_001',
          oldBaseName: 'IMG_0001',
          newBaseName: '2026_001',
          rawPath: '/shoot/2026_001.ARW',
          jpgPath: '/shoot/2026_001.JPG',
          editedPath: '/shoot/2026_001_edit.jpg',
        },
        {
          oldGroupId: 'IMG_0002',
          newGroupId: '2026_002',
          oldBaseName: 'IMG_0002',
          newBaseName: '2026_002',
          rawPath: '/shoot/2026_002.ARW',
        },
      ],
    };
    const undoResult: BatchRenameResult = {
      renamedGroups: 2,
      renamedFiles: 6,
      canUndo: false,
      mappings: [
        {
          oldGroupId: '2026_001',
          newGroupId: 'IMG_0001',
          oldBaseName: '2026_001',
          newBaseName: 'IMG_0001',
          rawPath: '/shoot/IMG_0001.ARW',
          jpgPath: '/shoot/IMG_0001.JPG',
          editedPath: '/shoot/IMG_0001_edit.jpg',
        },
      ],
    };

    mockInvokeCommand('batch_rename_cmd', renameResult);
    mockInvokeCommand('undo_batch_rename_cmd', undoResult);

    const onRenamed = vi.fn();
    const user = userEvent.setup();
    render(
      <TaskMutexProvider>
        <BatchRenameModal
          isOpen
          onClose={vi.fn()}
          selectedGroups={ALL_GROUPS}
          filteredGroups={ALL_GROUPS}
          allGroups={ALL_GROUPS}
          onRenamed={onRenamed}
        />
      </TaskMutexProvider>,
    );

    // Paired asset badges for GROUP_1
    expect(screen.getAllByText('RAW').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('JPG')).toBeInTheDocument();
    expect(screen.getByText('XMP')).toBeInTheDocument();
    expect(screen.getByText('ACR')).toBeInTheDocument();
    expect(screen.getByText('精修')).toBeInTheDocument();

    // Update template to a deterministic pattern
    const templateInput = screen.getByLabelText('命名模板');
    fireEvent.change(templateInput, { target: { value: '2026_{seq}' } });

    expect(screen.getByText('2026_001')).toBeInTheDocument();
    expect(screen.getByText('2026_002')).toBeInTheDocument();

    // Apply rename
    await user.click(screen.getByRole('button', { name: /应用重命名/ }));

    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(renameResult));
    expect(invokeCalls('batch_rename_cmd')).toHaveLength(1);
    expect(screen.getByText(/已重命名 2 组（共 6 个文件/)).toBeInTheDocument();

    // Undo rename
    await user.click(screen.getByRole('button', { name: /撤销本次重命名/ }));
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(undoResult));
    expect(invokeCalls('undo_batch_rename_cmd')).toHaveLength(1);
  });

  it('disables apply and shows inline collision warnings when two groups resolve to the same name', async () => {
    render(
      <TaskMutexProvider>
        <BatchRenameModal
          isOpen
          onClose={vi.fn()}
          selectedGroups={ALL_GROUPS}
          filteredGroups={ALL_GROUPS}
          allGroups={ALL_GROUPS}
          onRenamed={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    const templateInput = screen.getByLabelText('命名模板');
    fireEvent.change(templateInput, { target: { value: 'SAME_NAME' } });

    expect(screen.getAllByText(/冲突/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /应用重命名/ })).toBeDisabled();
  });

  it('disables apply when another mutually exclusive task is running', () => {
    render(
      <TaskMutexProvider>
        <Blocker activity="scan" />
        <BatchRenameModal
          isOpen
          onClose={vi.fn()}
          selectedGroups={ALL_GROUPS}
          filteredGroups={ALL_GROUPS}
          allGroups={ALL_GROUPS}
          onRenamed={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    expect(screen.getByRole('button', { name: /应用重命名/ })).toBeDisabled();
  });
});
