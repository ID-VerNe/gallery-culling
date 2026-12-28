import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import App from '../../App';
import { TopBar } from '../../components/TopBar';
import { ViewportEmptyStateView } from '../../components/ViewportEmptyState';
import { useAppSettings } from '../useAppSettings';
import { MAX_RECENT_FOLDERS, removeRecentFolderEntry, upsertRecentFolder } from '../../utils/recentFolders';
import { selectViewportEmptyState } from '../../utils/viewportEmptyState';
import {
  emitDragDropEvent,
  invokeCalls,
  invokeCount,
  lastInvokeArgs,
  mockInvokeCommand,
  mockInvokeError,
} from '../../test/setup';
import { makeSettings } from '../../test/settingsFactory';
import { makeGroup } from '../../test/factories';
import { DEFAULT_TONE } from '../../utils/autoTone';
import type { FolderScanResult, RecentFolderEntry, ToneState } from '../../types';

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function makeRecent(index: number, overrides: Partial<RecentFolderEntry> = {}): RecentFolderEntry {
  return {
    jpgFolder: `D:\\Photos\\Shoot_${index}`,
    rawFolder: `D:\\Photos\\Shoot_${index}`,
    label: `Shoot_${index}`,
    lastOpenedAt: 1_700_000_000 + index,
    ...overrides,
  };
}

function mockAppStartup(settingsOverrides: Partial<ReturnType<typeof makeSettings>> = {}) {
  mockInvokeCommand('get_settings_cmd', makeSettings({ defaultJpgFolder: '', ...settingsOverrides }));
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('cancel_scan_cmd', undefined);
}

describe('recentFolders —— LRU 去重与 10 条上限', () => {
  it('按 Windows 路径大小写与斜杠不敏感去重，并将最新项置顶', () => {
    const initial: RecentFolderEntry[] = [
      makeRecent(1, { jpgFolder: 'D:\\Photos\\Kyoto', rawFolder: 'D:\\Photos\\Kyoto', label: 'Kyoto' }),
      makeRecent(2, { jpgFolder: 'E:\\Shoots\\Studio', rawFolder: '', label: 'Studio' }),
    ];

    const updated = upsertRecentFolder(initial, 'd:/photos/kyoto/', 'D:/Photos/KYOTO', 2_000);
    expect(updated).toHaveLength(2);
    expect(updated[0]).toEqual({
      jpgFolder: 'd:/photos/kyoto/',
      rawFolder: 'D:/Photos/KYOTO',
      label: 'kyoto',
      lastOpenedAt: 2_000,
    });
    expect(updated[1].label).toBe('Studio');
  });

  it('超过 10 条时自动截断为最近 10 条', () => {
    let list: RecentFolderEntry[] = [];
    for (let i = 1; i <= 12; i += 1) {
      list = upsertRecentFolder(list, `D:\\Photos\\Shoot_${i}`, '', 1000 + i);
    }

    expect(list).toHaveLength(MAX_RECENT_FOLDERS);
    expect(list[0].label).toBe('Shoot_12');
    expect(list[list.length - 1].label).toBe('Shoot_3');
  });

  it('removeRecentFolderEntry 按归一化路径移除目标项', () => {
    const list = [
      makeRecent(1, { jpgFolder: 'D:\\Photos\\A', rawFolder: '' }),
      makeRecent(2, { jpgFolder: 'D:\\Photos\\B', rawFolder: '' }),
    ];
    const next = removeRecentFolderEntry(list, { jpgFolder: 'd:/photos/a/', rawFolder: '' });
    expect(next).toHaveLength(1);
    expect(next[0].jpgFolder).toBe('D:\\Photos\\B');
  });

  it('useAppSettings.persistFolders 更新本地 state 并持久化 recentFolders', async () => {
    mockInvokeCommand('get_settings_cmd', makeSettings({ recentFolders: [makeRecent(1)] }));
    mockInvokeCommand('save_settings_cmd', true);

    const { result } = renderHook(() => useAppSettings());
    await waitFor(() => expect(result.current.settings).not.toBeNull());

    act(() => {
      result.current.persistFolders('E:\\Shoots\\NewShoot', 'E:\\Shoots\\NewShoot', 'filename');
    });

    expect(result.current.recentFolders).toHaveLength(2);
    expect(result.current.recentFolders[0].label).toBe('NewShoot');

    const saved = (lastInvokeArgs('save_settings_cmd') as { settings: { recentFolders: RecentFolderEntry[] } })
      .settings;
    expect(saved.recentFolders).toHaveLength(2);
    expect(saved.recentFolders[0].jpgFolder).toBe('E:\\Shoots\\NewShoot');

    act(() => {
      result.current.clearRecentFolders();
    });
    expect(result.current.recentFolders).toEqual([]);
  });
});

describe('SourceRow / TopBar —— 最近文件夹下拉菜单', () => {
  function renderTopBarWithRecent(
    recentFolders: RecentFolderEntry[],
    handlers: {
      onSelectRecentFolder?: (e: RecentFolderEntry) => void;
      onRemoveRecentFolder?: (e: RecentFolderEntry) => void;
      onClearRecentFolders?: () => void;
    } = {},
  ) {
    return render(
      <TopBar
        jpgFolder=""
        rawFolder=""
        tonalPanelVisible={false}
        onJpgFolderChange={vi.fn()}
        onRawFolderChange={vi.fn()}
        onBrowseJpg={vi.fn()}
        onBrowseRaw={vi.fn()}
        onBrowseAuto={vi.fn()}
        recentFolders={recentFolders}
        onSelectRecentFolder={handlers.onSelectRecentFolder}
        onRemoveRecentFolder={handlers.onRemoveRecentFolder}
        onClearRecentFolders={handlers.onClearRecentFolders}
        onScan={vi.fn()}
        isLoading={false}
        filterMode="all"
        onFilterChange={vi.fn()}
        sortOrder="time_filename"
        onSortChange={vi.fn()}
        viewMode="single"
        onViewModeChange={vi.fn()}
        onOpenExportModal={vi.fn()}
        onOpenSettingsModal={vi.fn()}
      />,
    );
  }

  it('最多展示 10 条记录，支持点击选择、清空与 Escape 关闭', () => {
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const entries = Array.from({ length: 12 }, (_, idx) => makeRecent(idx + 1));

    renderTopBarWithRecent(entries, {
      onSelectRecentFolder: onSelect,
      onClearRecentFolders: onClear,
    });

    const trigger = screen.getByRole('button', { name: '最近文件夹' });
    fireEvent.click(trigger);

    const popover = screen.getByTestId('recent-folders-popover');
    expect(popover).toBeInTheDocument();
    const listItems = popover.querySelectorAll('li > button');
    expect(listItems).toHaveLength(10);
    expect(screen.getByText('10 项')).toBeInTheDocument();

    // Escape 关闭
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('recent-folders-popover')).toBeNull();

    // 重新打开并选择第一条
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('recent-folders-popover').querySelectorAll('li > button')[0]);
    expect(onSelect).toHaveBeenCalledWith(entries[0]);
    expect(screen.queryByTestId('recent-folders-popover')).toBeNull();

    // 重新打开并清空
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '清空记录' }));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('recent-folders-popover')).toBeNull();
  });
});

describe('ViewportEmptyStateView —— 拖放提示与最近打开快捷列表', () => {
  it('初始空态最多渲染 5 条最近文件夹并支持一键打开', () => {
    const onSelect = vi.fn();
    const entries = Array.from({ length: 7 }, (_, idx) => makeRecent(idx + 1));
    const state = selectViewportEmptyState({
      totalCount: 0,
      filteredCount: 0,
      onBrowseAuto: vi.fn(),
      onShowAll: vi.fn(),
      recentFolders: entries,
      onSelectRecentFolder: onSelect,
    });

    render(<ViewportEmptyStateView emptyState={state} />);

    expect(screen.getByTestId('viewport-drop-hint-card')).toBeInTheDocument();
    expect(screen.getByText(/拖放到窗口任意位置/)).toBeInTheDocument();

    const list = screen.getByTestId('empty-state-recent-folders');
    const buttons = list.querySelectorAll('button');
    expect(buttons).toHaveLength(5);

    fireEvent.click(buttons[0]);
    expect(onSelect).toHaveBeenCalledWith(entries[0]);
  });

  it('空态最近文件夹渲染完整 jpgFolder 与独立 rawFolder，区分同名目录', () => {
    const entries: RecentFolderEntry[] = [
      makeRecent(1, {
        jpgFolder: 'D:\\CardA\\DCIM',
        rawFolder: 'D:\\CardA\\RAW',
        label: 'DCIM',
      }),
      makeRecent(2, {
        jpgFolder: 'E:\\CardB\\DCIM',
        rawFolder: 'E:\\CardB\\DCIM',
        label: 'DCIM',
      }),
    ];
    const state = selectViewportEmptyState({
      totalCount: 0,
      filteredCount: 0,
      onBrowseAuto: vi.fn(),
      onShowAll: vi.fn(),
      recentFolders: entries,
      onSelectRecentFolder: vi.fn(),
    });

    render(<ViewportEmptyStateView emptyState={state} />);
    const list = screen.getByTestId('empty-state-recent-folders');
    expect(list.textContent).toContain('D:\\CardA\\DCIM');
    expect(list.textContent).toContain('RAW: D:\\CardA\\RAW');
    expect(list.textContent).toContain('E:\\CardB\\DCIM');
    const buttons = list.querySelectorAll('button');
    expect(buttons[0].getAttribute('title')).toContain('RAW: D:\\CardA\\RAW');
    expect(buttons[1].getAttribute('title')).toBe('E:\\CardB\\DCIM');
  });
});

describe('App 集成 —— 窗口拖放与最近文件夹一键打开', () => {
  it('拖入悬停显示全视口遮罩，离开隐藏，放下后立即 probe 并扫描首个目录', async () => {
    mockAppStartup();
    mockInvokeCommand('probe_folder_cmd', {
      mode: 'mixed',
      jpgCount: 2,
      rawCount: 2,
      subdirCount: 0,
    });
    const scanResult: FolderScanResult = {
      groups: [makeGroup('dsc_1', { baseName: 'DSC_1' })],
      totalCount: 1,
      jpgFolder: 'D:/DropShoot',
      rawFolder: 'D:/DropShoot',
      isViewerMode: false,
    };
    mockInvokeCommand('scan_folders_cmd', scanResult);

    render(<App />);
    await waitFor(() => expect(invokeCount('get_settings_cmd')).toBe(1));

    act(() => {
      emitDragDropEvent({ type: 'enter', paths: ['D:/DropShoot'], position: { x: 100, y: 100 } });
    });
    expect(screen.getByTestId('window-drop-overlay')).toBeInTheDocument();

    act(() => {
      emitDragDropEvent({ type: 'leave' });
    });
    expect(screen.queryByTestId('window-drop-overlay')).toBeNull();

    act(() => {
      emitDragDropEvent({
        type: 'drop',
        paths: ['D:/DropShoot', 'D:/IgnoredSecond'],
        position: { x: 100, y: 100 },
      });
    });

    await waitFor(() => expect(invokeCount('scan_folders_cmd')).toBe(1));
    expect(invokeCalls('probe_folder_cmd')[0].args).toEqual({ folder: 'D:/DropShoot' });
    expect(invokeCalls('scan_folders_cmd')[0].args).toMatchObject({
      jpgFolder: 'D:/DropShoot',
      rawFolder: 'D:/DropShoot',
    });
    expect(screen.getByText(/已忽略其余 1 项/)).toBeInTheDocument();
  });

  it('扫描进行中拖入新文件夹时被互斥拦截并弹提示，不中断当前扫描', async () => {
    mockAppStartup({ defaultJpgFolder: 'D:/BusyShoot' });
    mockInvokeCommand('scan_folders_cmd', () => new Promise(() => {}));
    mockInvokeCommand('probe_folder_cmd', {
      mode: 'jpg_only',
      jpgCount: 5,
      rawCount: 0,
      subdirCount: 0,
    });

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);

    await waitFor(() => expect(screen.getByRole('progressbar')).toBeInTheDocument());

    act(() => {
      emitDragDropEvent({ type: 'drop', paths: ['D:/OtherShoot'], position: { x: 50, y: 50 } });
    });

    await waitFor(() =>
      expect(
        screen.getByText('正在扫描照片，请等待完成或取消后再打开其他文件夹。'),
      ).toBeInTheDocument(),
    );
    expect(invokeCount('probe_folder_cmd')).toBe(0);
  });

  it('拖入文件而非文件夹时提示错误且不破坏已有路径', async () => {
    mockAppStartup({ defaultJpgFolder: 'D:/Existing' });
    mockInvokeError('probe_folder_cmd', new Error('文件夹不存在或不是有效目录：D:/photo.jpg'));

    render(<App />);
    const jpgInput = (await screen.findByLabelText('JPG 照片文件夹路径')) as HTMLInputElement;
    await waitFor(() => expect(jpgInput.value).toBe('D:/Existing'));

    act(() => {
      emitDragDropEvent({ type: 'drop', paths: ['D:/photo.jpg'], position: { x: 10, y: 10 } });
    });

    await waitFor(() => expect(screen.getByText(/无法打开拖入的路径/)).toBeInTheDocument());
    expect(jpgInput.value).toBe('D:/Existing');
  });

  it('点击已删除的最近文件夹时提示错误并提供移除记录确认框', async () => {
    const missing = makeRecent(1, {
      jpgFolder: 'D:\\DeletedShoot',
      rawFolder: '',
      label: 'DeletedShoot',
    });
    mockAppStartup({ recentFolders: [missing] });
    mockInvokeError('probe_folder_cmd', new Error('文件夹不存在或不是有效目录：D:\\DeletedShoot'));

    render(<App />);
    const quickOpenBtn = await screen.findByRole('button', { name: /DeletedShoot/ });
    fireEvent.click(quickOpenBtn);

    await waitFor(() =>
      expect(screen.getByText('移除失效的最近文件夹')).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: '移除记录' }));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /DeletedShoot/ })).toBeNull(),
    );
    const saved = (lastInvokeArgs('save_settings_cmd') as { settings: { recentFolders: RecentFolderEntry[] } })
      .settings;
    expect(saved.recentFolders).toEqual([]);
  });

  it('独立 RAW 目录缺失时打开移除记录确认框；扫描临时报错时不弹出移除确认框', async () => {
    const missingRaw = makeRecent(1, {
      jpgFolder: 'D:\\Shoot\\JPG',
      rawFolder: 'D:\\Shoot\\MissingRAW',
      label: 'ShootWithMissingRaw',
    });
    mockAppStartup({ recentFolders: [missingRaw] });
    mockInvokeCommand('probe_folder_cmd', (args) => {
      const folder = String((args as { folder?: string })?.folder ?? '');
      if (folder.includes('MissingRAW')) {
        throw new Error(`文件夹不存在或不是有效目录：${folder}`);
      }
      return { mode: 'jpg_only', jpgCount: 3, rawCount: 0, subdirCount: 0 };
    });

    const { unmount } = render(<App />);
    const btn = await screen.findByRole('button', { name: /ShootWithMissingRaw/ });
    fireEvent.click(btn);

    await waitFor(() =>
      expect(screen.getByText('移除失效的最近文件夹')).toBeInTheDocument(),
    );
    unmount();

    // 扫描临时失败（目录均存在，但 scan_folders_cmd 抛错）→ 不应弹移除确认框
    const validRecent = makeRecent(2, {
      jpgFolder: 'D:\\ValidShoot',
      rawFolder: 'D:\\ValidShoot',
      label: 'ValidShoot',
    });
    mockAppStartup({ recentFolders: [validRecent] });
    mockInvokeCommand('probe_folder_cmd', {
      mode: 'mixed',
      jpgCount: 2,
      rawCount: 2,
      subdirCount: 0,
    });
    mockInvokeError('scan_folders_cmd', new Error('I/O timeout'));

    render(<App />);
    const validBtn = await screen.findByRole('button', { name: /ValidShoot/ });
    fireEvent.click(validBtn);

    await waitFor(() => expect(screen.getByText(/扫描失败/)).toBeInTheDocument());
    expect(screen.queryByText('移除失效的最近文件夹')).toBeNull();
  });

  it('已加载会话时拖入空目录不覆盖 topbar-folder-detection 状态徽章', async () => {
    mockAppStartup();
    mockInvokeCommand('probe_folder_cmd', (args) => {
      const folder = String((args as { folder?: string })?.folder ?? '');
      if (folder.includes('EmptyDrop')) {
        return { mode: 'empty', jpgCount: 0, rawCount: 0, subdirCount: 0 };
      }
      return { mode: 'mixed', jpgCount: 2, rawCount: 2, subdirCount: 0 };
    });
    mockInvokeCommand('scan_folders_cmd', {
      groups: [makeGroup('dsc_1', { baseName: 'DSC_1' })],
      totalCount: 1,
      jpgFolder: 'D:/LoadedShoot',
      rawFolder: 'D:/LoadedShoot',
      isViewerMode: false,
    });

    render(<App />);
    await waitFor(() => expect(invokeCount('get_settings_cmd')).toBe(1));

    act(() => {
      emitDragDropEvent({ type: 'drop', paths: ['D:/LoadedShoot'], position: { x: 10, y: 10 } });
    });
    const badge = await screen.findByTestId('topbar-folder-detection');
    const beforeText = badge.textContent;

    act(() => {
      emitDragDropEvent({ type: 'drop', paths: ['D:/EmptyDrop'], position: { x: 10, y: 10 } });
    });
    await waitFor(() => expect(screen.getByText(/没有 JPG 或 RAW 照片/)).toBeInTheDocument());
    expect(screen.getByTestId('topbar-folder-detection').textContent).toBe(beforeText);
  });
});
