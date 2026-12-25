/**
 * App 级集成：选文件夹即自动扫描 + 启动一键恢复上次目录 + 互斥锁拦截。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { open } from '@tauri-apps/plugin-dialog';
import App from './App';
import { invokeCount, mockInvokeCommand } from './test/setup';
import { makeGroup } from './test/factories';
import { makeSettings } from './test/settingsFactory';
import type { FolderScanResult } from './types';

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(async () => null),
  save: vi.fn(async () => null),
  message: vi.fn(async () => undefined),
  confirm: vi.fn(async () => false),
}));

const groups = ['DSC_0001', 'DSC_0002', 'DSC_0003'].map((b) =>
  makeGroup(b.toLowerCase(), { baseName: b }),
);

const scanResult: FolderScanResult = {
  groups,
  totalCount: groups.length,
  jpgFolder: '/Photos/2026-05-Kyoto',
  rawFolder: '/Photos/2026-05-Kyoto',
  isViewerMode: false,
};

function mockStartup(opts: { defaultJpgFolder?: string; history?: [number, string] | null } = {}) {
  mockInvokeCommand(
    'get_settings_cmd',
    makeSettings({
      defaultJpgFolder: opts.defaultJpgFolder ?? '/Photos/2026-05-Kyoto',
      defaultRawFolder: opts.defaultJpgFolder ?? '/Photos/2026-05-Kyoto',
    }),
  );
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('load_session_cmd', opts.history ?? null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', null);
  mockInvokeCommand('scan_folders_cmd', scanResult);
}

afterEach(() => {
  vi.mocked(open).mockReset();
  vi.mocked(open).mockResolvedValue(null);
});

describe('App 集成 —— 一键继续上次目录与选完即扫', () => {
  it('重启时存在上次保存目录：空视口展示继续上次目录与打开其他文件夹，一键恢复上次进度', async () => {
    mockStartup({
      defaultJpgFolder: '/Photos/2026-05-Kyoto',
      history: [2, 'time_filename'],
    });

    render(<App />);

    const resumeBtn = await screen.findByRole('button', {
      name: '继续上次目录「2026-05-Kyoto」',
    });
    expect(resumeBtn).toBeEnabled();
    expect(
      screen.getByRole('button', { name: '打开其他文件夹' }),
    ).toBeInTheDocument();

    // 不自动静默扫描
    expect(invokeCount('scan_folders_cmd')).toBe(0);

    // 一键继续 → 扫描并恢复到第 3 张（索引 2）
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(invokeCount('scan_folders_cmd')).toBe(1));
    await waitFor(() =>
      expect(screen.getByLabelText('当前第 3 张，共 3 张')).toBeInTheDocument(),
    );
  });

  it('首次启动从空视口选择非空文件夹：自动探测并直接开始扫描，无需第二次点击', async () => {
    mockStartup({ defaultJpgFolder: '' });
    mockInvokeCommand('probe_folder_cmd', {
      mode: 'mixed',
      jpgCount: 3,
      rawCount: 3,
      subdirCount: 0,
    });
    vi.mocked(open).mockResolvedValueOnce('/Photos/2026-05-Kyoto');

    render(<App />);

    const openBtn = await screen.findByRole('button', { name: '打开照片文件夹' });
    fireEvent.click(openBtn);

    await waitFor(() => expect(invokeCount('scan_folders_cmd')).toBe(1));
    await screen.findByText(/扫描完成/);
    expect(screen.getByTestId('topbar-source-pill')).toHaveTextContent('2026-05-Kyoto');
  });

  it('批量写盘占用互斥锁时，选文件夹仅更新路径并提示阻塞原因，不发起冲突扫描', async () => {
    mockStartup({ defaultJpgFolder: '/Photos/2026-05-Kyoto' });
    mockInvokeCommand('update_rating_flag_cmd', () => new Promise(() => {}));
    mockInvokeCommand('probe_folder_cmd', {
      mode: 'jpg_only',
      jpgCount: 5,
      rawCount: 0,
      subdirCount: 0,
    });

    render(<App />);

    // 先扫描加载照片
    const resumeBtn = await screen.findByRole('button', {
      name: '继续上次目录「2026-05-Kyoto」',
    });
    fireEvent.click(resumeBtn);
    await screen.findByText(/扫描完成/);
    expect(invokeCount('scan_folders_cmd')).toBe(1);

    // 多选 2 张并触发批量写盘以占用互斥锁
    const options = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"][aria-posinset]'),
    );
    fireEvent.click(options[1], { ctrlKey: true });
    fireEvent.click(options[0], { ctrlKey: true });
    fireEvent.keyDown(document.body, { key: '1' });
    fireEvent.click(await screen.findByRole('button', { name: '写入 XMP' }));
    await screen.findByText('正在批量写入 XMP');

    // 此时通过顶栏「打开文件夹」选择新目录
    vi.mocked(open).mockResolvedValueOnce('/Photos/2026-06-Osaka');
    fireEvent.click(screen.getByRole('button', { name: '打开文件夹并自动识别 JPG / RAW' }));

    // 路径已更新为新目录，弹出包含阻塞原因的提示，但不会再次调用 scan_folders_cmd
    await waitFor(() =>
      expect(screen.getByTestId('topbar-source-pill')).toHaveTextContent('2026-06-Osaka'),
    );
    expect(
      await screen.findByText(/正在批量写盘，暂时不能扫描照片/, { selector: 'p' }),
    ).toBeInTheDocument();
    expect(invokeCount('scan_folders_cmd')).toBe(1);
  });
});
