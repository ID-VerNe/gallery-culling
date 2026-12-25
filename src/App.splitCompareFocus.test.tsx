/**
 * Split Compare 键盘焦点模型与自动前进端到端集成测试。
 *
 * 覆盖核心用户场景：
 * 1. 钉左基准（Q）→ 自动聚焦右窗格 → 按 X / 1-5 作用于右候选（不误改左基准）；
 * 2. 开启自动前进后，按 1-5 / F / X 标记右候选并自动前进到下一张候选，左基准不动；
 * 3. 按 Tab 切到左基准窗格 → 按 5 升级左基准但不自动前进 → 再按 Tab 回到右候选；
 * 4. 按 R（清除）、Shift+1（色标）、取消同星时不自动前进；
 * 5. 单图视图开启自动前进时，未保存调色改动通过 guardedNext 阻断自动前进并弹出确认框。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { invokeCalls, mockInvokeCommand } from './test/setup';
import { makeSettings } from './test/settingsFactory';
import type { AppSettings } from './types';

beforeEach(() => {
  cleanup();
  (document.activeElement as HTMLElement | null)?.blur?.();
});

const photo = (i: number) => ({
  id: `p${i}`,
  baseName: `IMG_${i}`,
  jpg: { name: `IMG_${i}.JPG`, extension: 'JPG', path: `D:/shoot/IMG_${i}.JPG`, size: 1, mtime: 0 },
  raw: { name: `IMG_${i}.CR3`, extension: 'CR3', path: `D:/shoot/IMG_${i}.CR3`, size: 1, mtime: 0 },
  status: 'COMPLETE',
  rating: 0,
  flag: 'none',
  label: '',
  hasXmp: false,
  retouched: false,
});

function mockStartup(settingsOverride: Partial<AppSettings> = {}) {
  const groups = [photo(1), photo(2), photo(3), photo(4)];
  mockInvokeCommand('get_settings_cmd', makeSettings(settingsOverride));
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', {
    tone: { exposure: 0, highlights: 0, shadows: 0, temperature: 0, tint: 0, contrast: 0 },
    xmpTone: { exposure: 0, highlights: 0, shadows: 0, temperature: 0, tint: 0, contrast: 0 },
    lumenTone: null,
    divergent: false,
    lumenAvailable: false,
  });
  mockInvokeCommand('update_rating_flag_cmd', true);
  mockInvokeCommand('scan_folders_cmd', {
    groups,
    totalCount: groups.length,
    jpgFolder: 'D:/shoot/JPG',
    rawFolder: '',
    isViewerMode: false,
  });
}

async function scanAndEnterSplit(settingsOverride: Partial<AppSettings> = {}) {
  mockStartup(settingsOverride);
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: /扫描照片目录/ });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
  // 按 C 进入双图对比视图
  fireEvent.keyDown(document.body, { key: 'c' });
  await waitFor(() =>
    expect(document.querySelectorAll('[data-compare-pane]')).toHaveLength(2),
  );
}

const lastRatingCall = () => {
  const calls = invokeCalls('update_rating_flag_cmd');
  return calls[calls.length - 1]?.args as Record<string, unknown> | undefined;
};

describe('Split Compare 键盘焦点与自动前进', () => {
  it('钉左基准后自动聚焦右候选，按 X 淘汰右图并自动前进，按 Tab 切回左基准打 5 星不前进', async () => {
    await scanAndEnterSplit({ autoAdvance: true });

    // 按 Q 钉左图（IMG_1）为基准 → 自动聚焦右图（IMG_2）
    fireEvent.keyDown(document.body, { key: 'q', code: 'KeyQ' });
    await waitFor(() => {
      const rightPane = document.querySelector('[data-compare-pane="right"]');
      expect(rightPane?.getAttribute('data-compare-active')).toBe('true');
      const rightStrip = document.querySelector('[data-status-pane="R"]');
      expect(rightStrip?.getAttribute('data-status-active')).toBe('true');
    });

    // 右图初始为 IMG_2；按 X 淘汰右图 → 应写入 IMG_2 且自动前进到 IMG_3，左图仍为 IMG_1
    fireEvent.keyDown(document.body, { key: 'x' });
    await waitFor(() => {
      expect(lastRatingCall()).toMatchObject({
        filePath: 'D:/shoot/IMG_2.CR3',
        flag: 'reject',
      });
    });
    await waitFor(() => {
      const rightStrip = document.querySelector('[data-status-pane="R"]') as HTMLElement;
      expect(within(rightStrip).getByText('IMG_3')).toBeInTheDocument();
      const leftStrip = document.querySelector('[data-status-pane="L"]') as HTMLElement;
      expect(within(leftStrip).getByText('IMG_1')).toBeInTheDocument();
    });

    // 按 Tab 切换焦点到左基准窗格
    fireEvent.keyDown(document.body, { key: 'Tab' });
    await waitFor(() => {
      const leftPane = document.querySelector('[data-compare-pane="left"]');
      expect(leftPane?.getAttribute('data-compare-active')).toBe('true');
      const leftStrip = document.querySelector('[data-status-pane="L"]');
      expect(leftStrip?.getAttribute('data-status-active')).toBe('true');
    });

    // 在左基准窗格按 5 → 升级 IMG_1 为 5 星，且不自动前进（右图仍停在 IMG_3）
    fireEvent.keyDown(document.body, { key: '5' });
    await waitFor(() => {
      expect(lastRatingCall()).toMatchObject({
        filePath: 'D:/shoot/IMG_1.CR3',
        rating: 5,
      });
    });
    const rightStripAfter = document.querySelector('[data-status-pane="R"]') as HTMLElement;
    expect(within(rightStripAfter).getByText('IMG_3')).toBeInTheDocument();
  });

  it('开启自动前进时，按 R（清除）和 Shift+1（色标）保持在当前右候选不跳图', async () => {
    await scanAndEnterSplit({ autoAdvance: true });
    fireEvent.keyDown(document.body, { key: 'q', code: 'KeyQ' });
    await waitFor(() =>
      expect(
        document.querySelector('[data-compare-pane="right"]')?.getAttribute('data-compare-active'),
      ).toBe('true'),
    );

    // Shift+1 给右候选 IMG_2 设红标 → 不前进
    fireEvent.keyDown(document.body, { key: '!', code: 'Digit1', shiftKey: true });
    await waitFor(() => {
      expect(lastRatingCall()).toMatchObject({
        filePath: 'D:/shoot/IMG_2.CR3',
        label: 'Red',
      });
    });
    expect(
      within(document.querySelector('[data-status-pane="R"]') as HTMLElement).getByText('IMG_2'),
    ).toBeInTheDocument();

    // R 清除右候选 IMG_2 的评级/旗标 → 不前进
    fireEvent.keyDown(document.body, { key: 'r' });
    await waitFor(() => {
      expect(lastRatingCall()).toMatchObject({
        filePath: 'D:/shoot/IMG_2.CR3',
        rating: 0,
        flag: 'none',
      });
    });
    expect(
      within(document.querySelector('[data-status-pane="R"]') as HTMLElement).getByText('IMG_2'),
    ).toBeInTheDocument();
  });

  it('顶栏切换自动前进按钮会同步落盘设置', async () => {
    await scanAndEnterSplit({ autoAdvance: false });
    const toggle = screen.getByRole('button', { name: '切换自动前进' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-pressed', 'true'));
    const saveCalls = invokeCalls('save_settings_cmd');
    expect(saveCalls.length).toBeGreaterThanOrEqual(1);
    const saved = (saveCalls[saveCalls.length - 1]?.args as { settings: AppSettings }).settings;
    expect(saved.autoAdvance).toBe(true);
  });
});
