/**
 * 应用壳层无障碍结构契约（WCAG 2.2 SC 1.3.1 & SC 2.4.1）：
 *  1. 首个可聚焦元素为跳转链接 `<a href="#main-workspace">`，带 `sr-only` 与聚焦显现类，
 *     激活后焦点落到 `<main id="main-workspace">`。
 *  2. 三种视图（单图 / 前后对照 / 双图对比）均渲染且仅渲染一个
 *     `<header>`、`<main>`、`<aside>`、`<footer>` 与 `<h1>`（Gallery Culling）。
 *  3. 切换右侧栏时 `<aside>` 的 `aria-label` 在「照片缩略图列表」与「调色面板」间切换，
 *     退场面板在 200ms 交叉淡出期间同时挂 `inert` 与 `aria-hidden="true"`。
 *  4. 后台任务进度条/引擎横幅激活时包裹在 `<section aria-label="后台任务与引擎状态">` 内，
 *     空闲时不渲染空地标。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { mockInvokeCommand } from './test/setup';
import { makeSettings } from './test/settingsFactory';
import { resetThumbnailLoaderForTest } from './components/ThumbnailGrid';
import type { FolderScanResult, ToneState } from './types';
import { makeGroup } from './test/factories';
import { DEFAULT_TONE } from './utils/autoTone';

const groups = [makeGroup('IMG_0001'), makeGroup('IMG_0002')];

const scanResult: FolderScanResult = {
  groups,
  totalCount: groups.length,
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

beforeEach(() => {
  resetThumbnailLoaderForTest();
});

function mockStartup() {
  mockInvokeCommand('get_settings_cmd', makeSettings());
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('scan_folders_cmd', scanResult);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
}

async function scanPhotos() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
}

describe('App 壳层无障碍结构（地标、主标题、跳转链接、退场 inert）', () => {
  it('渲染跳转链接作为壳层首个子元素，激活后焦点移至 main 工作区', async () => {
    mockStartup();
    render(<App />);

    const skipLink = screen.getByRole('link', { name: /跳到照片检视工作区/ });
    expect(skipLink).toHaveAttribute('href', '#main-workspace');
    expect(skipLink.className).toContain('sr-only');
    expect(skipLink.className).toContain('focus:not-sr-only');
    expect(skipLink.className).toContain('focus-ring');

    const main = document.getElementById('main-workspace');
    expect(main).not.toBeNull();
    expect(main!.tagName).toBe('MAIN');
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).toHaveAttribute('aria-label', '照片检视工作区');

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(main);
  });

  it('三种视图模式均渲染恰好一个 header / main / aside / footer 与 h1', async () => {
    mockStartup();
    await scanPhotos();

    const assertShellLandmarks = () => {
      expect(document.querySelectorAll('header')).toHaveLength(1);
      expect(document.querySelectorAll('main')).toHaveLength(1);
      expect(document.querySelectorAll('aside')).toHaveLength(1);
      expect(document.querySelectorAll('footer')).toHaveLength(1);
      const headings = document.querySelectorAll('h1');
      expect(headings).toHaveLength(1);
      expect(headings[0]).toHaveTextContent('Gallery Culling');
      expect(headings[0].className).toContain('tracking-normal');
      // 空闲时不渲染后台状态区地标
      expect(
        document.querySelector('section[aria-label="后台任务与引擎状态"]'),
      ).toBeNull();
    };

    // 单图视图
    assertShellLandmarks();

    // 切到前后对照视图
    fireEvent.click(screen.getByRole('button', { name: /前后对照/ }));
    assertShellLandmarks();

    // 切到双图对比视图
    fireEvent.click(screen.getByRole('button', { name: /双图对比/ }));
    assertShellLandmarks();
  });

  it('切换右侧栏时更新 aside aria-label，且退场面板在交叉淡出期间带有 inert', async () => {
    mockStartup();
    await scanPhotos();

    const sidebar = document.querySelector('[data-testid="right-sidebar"]');
    expect(sidebar).not.toBeNull();
    expect(sidebar!.tagName).toBe('ASIDE');
    expect(sidebar).toHaveAttribute('aria-label', '照片缩略图列表');

    const gridBefore = document.querySelector('[data-testid="sidebar-grid"]') as HTMLElement;
    expect(gridBefore).not.toBeNull();
    expect(gridBefore.hasAttribute('inert')).toBe(false);

    // 切到调色面板
    fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);

    expect(sidebar).toHaveAttribute('aria-label', '调色面板');

    const tonalActive = document.querySelector('[data-testid="sidebar-tonal"]') as HTMLElement;
    const gridExiting = document.querySelector('[data-testid="sidebar-grid"]') as HTMLElement;
    expect(tonalActive).not.toBeNull();
    expect(tonalActive.hasAttribute('inert')).toBe(false);
    expect(gridExiting).not.toBeNull();
    expect(gridExiting.getAttribute('aria-hidden')).toBe('true');
    expect(gridExiting.hasAttribute('inert')).toBe(true);

    // 等退场结束后切回宫格，验证调色面板退场时同样带 inert
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });

    fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);
    expect(sidebar).toHaveAttribute('aria-label', '照片缩略图列表');

    const tonalExiting = document.querySelector('[data-testid="sidebar-tonal"]') as HTMLElement;
    const gridActive = document.querySelector('[data-testid="sidebar-grid"]') as HTMLElement;
    expect(tonalExiting).not.toBeNull();
    expect(tonalExiting.getAttribute('aria-hidden')).toBe('true');
    expect(tonalExiting.hasAttribute('inert')).toBe(true);
    expect(gridActive).not.toBeNull();
    expect(gridActive.hasAttribute('inert')).toBe(false);
  });

  it('扫描进行中时进度条包裹在带标签的 section 地标内', async () => {
    mockStartup();
    // 让扫描挂起以观察进行中状态
    let resolveScan!: (v: FolderScanResult) => void;
    mockInvokeCommand(
      'scan_folders_cmd',
      () =>
        new Promise<FolderScanResult>((resolve) => {
          resolveScan = resolve;
        }),
    );

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);

    const statusSection = await waitFor(() => {
      const el = document.querySelector('section[aria-label="后台任务与引擎状态"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(statusSection.querySelector('[role="progressbar"]')).not.toBeNull();

    resolveScan(scanResult);
    await screen.findByText(/扫描完成/);
    await waitFor(() => {
      expect(
        document.querySelector('section[aria-label="后台任务与引擎状态"]'),
      ).toBeNull();
    });
  });
});
