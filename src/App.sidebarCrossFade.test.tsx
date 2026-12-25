/**
 * issue #18 · PB-13 右侧栏交叉淡入——结构契约（jsdom 测不了过渡视觉）。
 *
 * 钉的三件事：
 *  1. 右侧栏容器有过渡类（`transition-opacity` + `duration-`），交叉淡入靠它。
 *  2. 切换瞬间，旧面板标 `data-exiting="true"` 仍在 DOM 里（退场面板延迟卸载）。
 *  3. 推进 EXIT_MS 后，退场面板才从 DOM 卸载。
 *
 * 不钉：过渡看着顺不顺（jsdom 不渲染像素，由真机回签）。
 *
 * 计时器说明：不用 `vi.useFakeTimers()`——它会卡住 RTL 的 `findByText/findByRole`
 * 轮询（那些内部也走 setTimeout）。退场延迟只有 200ms（`EXIT_MS`），直接用真实计时器 +
 * `waitFor`（默认 1s 足够覆盖）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { invokeCount, mockInvokeCommand } from './test/setup';
import { makeSettings } from './test/settingsFactory';
import { resetThumbnailLoaderForTest } from './components/ThumbnailGrid';
import type { FolderScanResult, ToneState } from './types';
import { makeGroup } from './test/factories';
import { DEFAULT_TONE } from './utils/autoTone';

const group = makeGroup('IMG_0001');

const scanResult: FolderScanResult = {
  groups: [group],
  totalCount: 1,
  jpgFolder: 'D:/shoot/JPG',
  rawFolder: '',
  isViewerMode: false,
};

// issue #107：模块级 loader 跨用例存活 — 每用例从空缓存起测。
beforeEach(() => {
  resetThumbnailLoaderForTest();
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      const child = this.firstElementChild as HTMLElement | null;
      const h = child?.style?.height ? parseFloat(child.style.height) : 0;
      return Number.isFinite(h) && h > 0 ? h : 800;
    },
  });
  HTMLElement.prototype.scrollTo = function (
    optionsOrX?: ScrollToOptions | number,
    y?: number,
  ) {
    const top =
      typeof optionsOrX === 'object' && optionsOrX !== null
        ? optionsOrX.top
        : y;
    if (typeof top === 'number') {
      this.scrollTop = top;
      this.dispatchEvent(new Event('scroll'));
    }
  };
});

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
}

async function scanPhotos() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
}

const togglePanel = () =>
  fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);

describe('App 右侧栏交叉淡入（PB-13）', () => {
  it('右侧栏容器带 transition-opacity + duration 类', async () => {
    mockStartup();
    await scanPhotos();
    const sidebar = document.querySelector('[data-testid="right-sidebar"]');
    expect(sidebar).not.toBeNull();
    expect(sidebar!.className).toContain('transition-opacity');
    expect(sidebar!.className).toMatch(/duration-\d+/);
  });

  it('切换瞬间旧面板仍挂载且带 data-exiting，新面板不带', async () => {
    mockStartup();
    await scanPhotos();

    // 起点：宫格在场（没有 data-exiting）
    let gridPanel = document.querySelector('[data-testid="sidebar-grid"]');
    expect(gridPanel).not.toBeNull();
    expect(gridPanel!.getAttribute('data-exiting')).toBeNull();

    // 切到调色面板
    togglePanel();

    // 调色面板挂载
    const tonalPanel = document.querySelector('[data-testid="sidebar-tonal"]');
    expect(tonalPanel).not.toBeNull();
    expect(tonalPanel!.getAttribute('data-exiting')).toBeNull();
    // 宫格仍在 DOM，但标了 data-exiting
    gridPanel = document.querySelector('[data-testid="sidebar-grid"]');
    expect(gridPanel).not.toBeNull();
    expect(gridPanel!.getAttribute('data-exiting')).toBe('true');
  });

  it('issue #107：切回宫格不重发 get_thumbnail_cmd（模块级 loader）', async () => {
    resetThumbnailLoaderForTest();
    mockStartup();
    await scanPhotos();
    await waitFor(() => expect(invokeCount('get_thumbnail_cmd')).toBe(1));

    // 切到调色面板：宫格退场卸载。
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });

    // 切回宫格：模块级缓存命中，IPC 计数不变（实例级回归前会到 2）。
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).not.toBeNull();
    });
    // 等宫格缩略图落定后再读数：若重发，这里会先爬升。
    await waitFor(() =>
      expect(
        document.querySelector('[data-testid="sidebar-grid"] img'),
      ).not.toBeNull(),
    );
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);
  });

  it('推进 EXIT_MS 后退场面板从 DOM 卸载', async () => {
    mockStartup();
    await scanPhotos();
    togglePanel();
    // 切换瞬间宫格仍在
    expect(document.querySelector('[data-testid="sidebar-grid"]')).not.toBeNull();
    // 退场延迟只有 200ms（EXIT_MS）；waitFor 默认 1s 足够覆盖
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });
    // 调色面板仍在
    expect(document.querySelector('[data-testid="sidebar-tonal"]')).not.toBeNull();
  });

  it('退场中的 sidebar-grid 与 sidebar-tonal 均带 pointer-events-none 与 aria-hidden', async () => {
    mockStartup();
    await scanPhotos();

    // 切到调色面板：grid 退场，tonal 进场
    togglePanel();
    const exitingGrid = document.querySelector('[data-testid="sidebar-grid"]');
    const enteringTonal = document.querySelector('[data-testid="sidebar-tonal"]');
    expect(exitingGrid).not.toBeNull();
    expect(exitingGrid!.className).toContain('pointer-events-none');
    expect(exitingGrid!.getAttribute('aria-hidden')).toBe('true');
    expect(enteringTonal).not.toBeNull();
    expect(enteringTonal!.className).not.toContain('pointer-events-none');
    expect(enteringTonal!.getAttribute('aria-hidden')).toBeNull();

    // 等 grid 卸载后再切回宫格：tonal 退场，grid 进场
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });
    togglePanel();
    const exitingTonal = document.querySelector('[data-testid="sidebar-tonal"]');
    const enteringGrid = document.querySelector('[data-testid="sidebar-grid"]');
    expect(exitingTonal).not.toBeNull();
    expect(exitingTonal!.className).toContain('pointer-events-none');
    expect(exitingTonal!.getAttribute('aria-hidden')).toBe('true');
    expect(enteringGrid).not.toBeNull();
    expect(enteringGrid!.className).not.toContain('pointer-events-none');
    expect(enteringGrid!.getAttribute('aria-hidden')).toBeNull();
  });

  it('4 列密度在切去调色面板卸载后再切回保持不变，且重启应用后从 localStorage 恢复', async () => {
    mockStartup();
    const first = render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());
    fireEvent.click(scanBtn);
    await screen.findByText(/扫描完成/);

    // 切换到 4 列
    fireEvent.click(screen.getByRole('button', { name: '切换为一行 4 张缩略图' }));
    expect(
      screen.getByRole('button', { name: '切换为一行 4 张缩略图' }),
    ).toHaveAttribute('aria-pressed', 'true');

    // 切到调色面板并等宫格卸载
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });

    // 切回宫格：仍为 4 列
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).not.toBeNull();
    });
    expect(
      screen.getByRole('button', { name: '切换为一行 4 张缩略图' }),
    ).toHaveAttribute('aria-pressed', 'true');

    // 模拟重启应用：重新挂载 App，直接从 localStorage 恢复 4 列
    first.unmount();
    render(<App />);
    const reloadScanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(reloadScanBtn).toBeEnabled());
    fireEvent.click(reloadScanBtn);
    await screen.findByText(/扫描完成/);
    expect(
      screen.getByRole('button', { name: '切换为一行 4 张缩略图' }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  it('未切图切回宫格恢复滚动位置；在调色面板期间键盘切图后切回宫格滚到新图', async () => {
    const manyGroups = Array.from({ length: 90 }, (_, i) =>
      makeGroup(`IMG_${String(i + 1).padStart(4, '0')}`),
    );
    mockStartup();
    mockInvokeCommand('scan_folders_cmd', {
      ...scanResult,
      groups: manyGroups,
      totalCount: manyGroups.length,
    });

    await scanPhotos();

    // 在宫格滚动到 900px（selectedIndex 仍为 0）
    const listBefore = screen.getByRole('listbox');
    listBefore.scrollTop = 900;
    fireEvent.scroll(listBefore);

    // 切到调色面板并等宫格卸载
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });

    // 未切图直接切回宫格：恢复到 900px
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).not.toBeNull();
    });
    const listRestored = screen.getByRole('listbox');
    expect(listRestored.scrollTop).toBe(900);

    // 再次切到调色面板并等宫格卸载
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).toBeNull();
    });

    // 在调色面板打开期间用键盘往后切 45 张照片（issue #61：单手快捷键 d 切下一张，落到第 15 行，远超 900px）
    for (let i = 0; i < 45; i++) {
      fireEvent.keyDown(window, { key: 'd' });
    }

    // 切回宫格：因为 selectedIndex 变了，不再停在 900px，而是滚到新选中项附近
    togglePanel();
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-grid"]')).not.toBeNull();
    });
    const listAfterNav = screen.getByRole('listbox');
    await waitFor(() => {
      expect(listAfterNav.scrollTop).toBeGreaterThan(900);
    });
  });
});
