import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import {
  getMockFullscreen,
  mockInvokeCommand,
  resetMockWindow,
  simulateOsFullscreenChange,
} from './test/setup';
import { makeSettings } from './test/settingsFactory';
import { resetThumbnailLoaderForTest } from './components/ThumbnailGrid';
import type { FolderScanResult, ToneState } from './types';
import { makeGroup } from './test/factories';
import { DEFAULT_TONE } from './utils/autoTone';

const group1 = makeGroup('DSC04821', {
  rating: 4,
  flag: 'pick',
  exif: {
    focalLength: '85mm',
    aperture: 'f/1.8',
    shutterSpeed: '1/640s',
    iso: '100',
  },
});
const group2 = makeGroup('DSC04822', { rating: 0, flag: 'none' });

const scanResult: FolderScanResult = {
  groups: [group1, group2],
  totalCount: 2,
  jpgFolder: 'D:/shoot/JPG',
  rawFolder: '',
  isViewerMode: false,
};

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function mockStartup() {
  mockInvokeCommand('get_settings_cmd', makeSettings());
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('scan_folders_cmd', scanResult);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('update_rating_flag_cmd', true);
}

async function scanPhotos() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
}

beforeEach(() => {
  resetThumbnailLoaderForTest();
  resetMockWindow();
});

describe('App 侧边栏折叠、全屏看图与关灯模式', () => {
  it('按 Ctrl+B 或点击右边沿手柄可收起/展开 390px 右侧边栏，裸 Tab 不拦截焦点遍历，且打开调色面板自动展开', async () => {
    mockStartup();
    await scanPhotos();

    const sidebar = screen.getByTestId('right-sidebar');
    const handle = screen.getByTestId('sidebar-collapse-handle');
    expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    expect(sidebar.className).toContain('w-[390px]');
    expect(handle).toHaveAttribute('aria-keyshortcuts', 'Control+B');

    // 裸 Tab 绝不拦截、不收起侧栏，保留主界面键盘焦点遍历
    expect(fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(true);
    expect(sidebar).toHaveAttribute('data-collapsed', 'false');

    // 按 Ctrl+B 收起边栏
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    expect(sidebar.className).toContain('w-0');

    // 点击右边沿手柄展开
    fireEvent.click(handle);
    expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    expect(sidebar.className).toContain('w-[390px]');

    // 再次收起，再按 E 打开调色面板应自动展开边栏并显示调色面板
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(sidebar).toHaveAttribute('data-collapsed', 'true');

    fireEvent.keyDown(document.body, { key: 'e' });
    expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    expect(screen.getByTestId('sidebar-tonal')).toBeInTheDocument();
  });

  it('在单图、双图对比与前后对照视图下折叠边栏均保留钉选基准状态', async () => {
    mockStartup();
    await scanPhotos();

    // 切换到双图对比并钉选左图
    fireEvent.keyDown(document.body, { key: 'c' });
    fireEvent.keyDown(document.body, { key: 'q', code: 'KeyQ' });
    expect(
      screen.getByRole('button', { name: '取消将 DSC04821 锁定为对比基准' }),
    ).toBeInTheDocument();

    // 折叠并展开边栏，双图对比的钉选状态保持不变
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(screen.getByTestId('right-sidebar')).toHaveAttribute('data-collapsed', 'true');
    expect(
      screen.getByRole('button', { name: '取消将 DSC04821 锁定为对比基准' }),
    ).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(screen.getByTestId('right-sidebar')).toHaveAttribute('data-collapsed', 'false');
    expect(
      screen.getByRole('button', { name: '取消将 DSC04821 锁定为对比基准' }),
    ).toBeInTheDocument();

    // 切换到前后对照视图同样可折叠边栏
    fireEvent.keyDown(document.body, { key: 't' });
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(screen.getByTestId('right-sidebar')).toHaveAttribute('data-collapsed', 'true');
  });

  it('F11 / Shift+F / 工具栏按钮进入全屏看图，隐藏顶栏底栏并支持边缘悬停浮层与 Esc / OS 退出', async () => {
    mockStartup();
    await scanPhotos();

    // 点击工具栏全屏按钮进入全屏
    fireEvent.click(screen.getByRole('button', { name: '全屏看图' }));
    expect(getMockFullscreen()).toBe(true);
    expect(screen.queryByTestId('topbar-chrome')).toBeNull();
    expect(screen.queryByTestId('bottombar-chrome')).toBeNull();
    expect(screen.getByTestId('right-sidebar')).toHaveAttribute('data-collapsed', 'true');

    // 浮层存在且初始隐藏，指针移至顶边/底边后显现
    const topPill = screen.getByTestId('fullscreen-top-bar');
    const bottomBar = screen.getByTestId('fullscreen-bottom-bar');
    expect(topPill).toHaveAttribute('data-revealed', 'false');
    expect(bottomBar).toHaveAttribute('data-revealed', 'false');

    fireEvent.pointerMove(window, { clientX: 600, clientY: 20 });
    expect(topPill).toHaveAttribute('data-revealed', 'true');

    fireEvent.pointerMove(window, { clientX: 600, clientY: window.innerHeight - 20 });
    expect(bottomBar).toHaveAttribute('data-revealed', 'true');
    expect(screen.getByTestId('fullscreen-filename')).toHaveTextContent('DSC04821');

    // 按 Esc 退出全屏，恢复顶栏、底栏与边栏
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(getMockFullscreen()).toBe(false);
    expect(screen.getByTestId('topbar-chrome')).toBeInTheDocument();
    expect(screen.getByTestId('bottombar-chrome')).toBeInTheDocument();
    expect(screen.getByTestId('right-sidebar')).toHaveAttribute('data-collapsed', 'false');

    // 按 Shift+F 进入全屏，同时模拟操作系统窗口退出全屏时恢复顶栏底栏
    fireEvent.keyDown(document.body, { key: 'F', code: 'KeyF', shiftKey: true });
    expect(getMockFullscreen()).toBe(true);
    expect(screen.queryByTestId('topbar-chrome')).toBeNull();

    // 等 programmatic transition 结算后模拟 OS 退出全屏
    await waitFor(() => expect(getMockFullscreen()).toBe(true));
    simulateOsFullscreenChange(false);
    await waitFor(() => {
      expect(screen.getByTestId('topbar-chrome')).toBeInTheDocument();
      expect(screen.getByTestId('bottombar-chrome')).toBeInTheDocument();
    });
  });

  it('按 L 在正常 / 柔和暗场 / 纯黑暗房之间循环，不阻塞选片键，且 Esc 优先退出关灯模式', async () => {
    mockStartup();
    await scanPhotos();

    const root = document.querySelector('[data-lights-out]');
    expect(root).toHaveAttribute('data-lights-out', 'normal');

    // L: normal -> dim -> black -> normal
    fireEvent.keyDown(document.body, { key: 'l' });
    expect(root).toHaveAttribute('data-lights-out', 'dim');

    fireEvent.keyDown(document.body, { key: 'l' });
    expect(root).toHaveAttribute('data-lights-out', 'black');

    // 纯黑暗房下，左手选片键（D 切下一张、F 保留）继续生效
    fireEvent.keyDown(document.body, { key: 'd' });
    await waitFor(() => {
      expect(screen.getByText('2 / 2')).toBeInTheDocument();
    });
    fireEvent.keyDown(document.body, { key: 'f', code: 'KeyF' });
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: '标记保留 (Pick)' }),
      ).toHaveAttribute('aria-pressed', 'true');
    });

    // 打开快捷键帮助弹窗后按 Esc：应优先退出关灯模式，而不是先关弹窗
    fireEvent.keyDown(document.body, { key: 'F1' });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('F11 / Shift + F')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(root).toHaveAttribute('data-lights-out', 'normal');
    // 弹窗仍然保持打开，直到下一次 Esc 才关闭
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });
});
