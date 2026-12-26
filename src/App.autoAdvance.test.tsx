/**
 * App 级端到端自动前进契约测试：
 * 1. BottomBar 与 SettingsModal 共享持久化设置并实时同步；
 * 2. 单图模式下 1-5 / F / X / Shift+1-5 乐观更新、入队 XMP 并经 guardedNext 推进；
 * 3. 多选（selectedIds.size > 1）、双图对比（split）、R 清除、末张均不推进，且底栏在多选/双图下展示暂停态；
 * 4. 未保存调色时自动前进触发 guardToneLeave 确认框而非硬切；
 * 5. CapsLock 快捷键可切换并持久化；Ctrl+Z 撤销上一张改动、A 返回上一张。
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { invokeCalls, lastInvokeArgs, mockInvokeCommand } from './test/setup';
import { makeGroup } from './test/factories';
import { makeSettings } from './test/settingsFactory';
import type { AppSettings, FolderScanResult, PhotoGroupInfo, ToneState } from './types';
import { DEFAULT_TONE } from './utils/autoTone';

const photos: PhotoGroupInfo[] = [
  makeGroup('g1', { baseName: 'DSC_0001' }),
  makeGroup('g2', { baseName: 'DSC_0002' }),
  makeGroup('g3', { baseName: 'DSC_0003' }),
];

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function setupApp(settingsOverride: Partial<AppSettings> = {}, groups: PhotoGroupInfo[] = photos) {
  let persisted: AppSettings = makeSettings(settingsOverride);
  mockInvokeCommand('get_settings_cmd', () => ({ ...persisted }));
  mockInvokeCommand('save_settings_cmd', (args) => {
    const next = (args as { settings?: AppSettings } | undefined)?.settings;
    if (next) persisted = { ...next };
    return true;
  });
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('update_rating_flag_cmd', true);
  mockInvokeCommand('check_cull_state_cmd', []);
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('scan_folders_cmd', {
    groups,
    totalCount: groups.length,
    jpgFolder: 'D:/shoot/JPG',
    rawFolder: '',
    isViewerMode: false,
  } satisfies FolderScanResult);

  return { getPersisted: () => persisted };
}

async function renderAndScan() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
}

function counterStatus() {
  return screen.getByRole('status', { name: /当前第 \d+ 张，共 \d+ 张/ });
}

describe('App —— 自动前进（persistent toggle + smart context guards）', () => {
  it('底栏点击开启自动前进后落盘并与设置弹窗双向同步', async () => {
    const { getPersisted } = setupApp();
    await renderAndScan();

    const toggleBtn = screen.getByRole('button', { name: /自动前进：已关闭/ });
    fireEvent.click(toggleBtn);

    await waitFor(() => expect(getPersisted().autoAdvance).toBe(true));
    expect(screen.getByRole('button', { name: /自动前进：已开启/ })).toHaveAttribute(
      'data-auto-advance-state',
      'active',
    );

    // 打开设置弹窗，复选框应已同步为勾选态；取消勾选并保存后底栏立即回到关闭态。
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const checkbox = await screen.findByLabelText('评级、旗标或色标后自动切到下一张');
    expect(checkbox).toBeChecked();

    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /保存设置/ }));

    await waitFor(() => expect(getPersisted().autoAdvance).toBe(false));
    expect(screen.getByRole('button', { name: /自动前进：已关闭/ })).toHaveAttribute(
      'data-auto-advance-state',
      'inactive',
    );
  });

  it('开启自动前进后，单图按 1-5 / F / X / Shift+1-5 更新元数据并推进到下一张；末张不越界', async () => {
    setupApp({ autoAdvance: true });
    await renderAndScan();

    expect(counterStatus()).toHaveTextContent('1 / 3');

    // 第 1 张按 4 → 打 4 星并自动切到第 2 张
    fireEvent.keyDown(document.body, { key: '4' });
    await waitFor(() => expect(counterStatus()).toHaveTextContent('2 / 3'));
    expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ rating: 4 });

    // 第 2 张按 F → 标记保留并自动切到第 3 张
    fireEvent.keyDown(document.body, { key: 'f' });
    await waitFor(() => expect(counterStatus()).toHaveTextContent('3 / 3'));
    expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ flag: 'pick' });

    // 末张（第 3 张）按 Shift+1 → 打红色标，停留在第 3 张不回绕
    fireEvent.keyDown(document.body, { key: '!', code: 'Digit1', shiftKey: true });
    await waitFor(() =>
      expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ label: 'Red' }),
    );
    expect(counterStatus()).toHaveTextContent('3 / 3');

    // 末张按 X → 标记淘汰，仍停留在第 3 张
    fireEvent.keyDown(document.body, { key: 'x' });
    await waitFor(() =>
      expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ flag: 'reject' }),
    );
    expect(counterStatus()).toHaveTextContent('3 / 3');
  });

  it('按 R 清除星级与旗标时不推进到下一张', async () => {
    setupApp({ autoAdvance: true });
    await renderAndScan();

    expect(counterStatus()).toHaveTextContent('1 / 3');
    fireEvent.keyDown(document.body, { key: 'r' });

    await waitFor(() => expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(1));
    expect(counterStatus()).toHaveTextContent('1 / 3');
  });

  it('双图对比模式（split）自动暂停并在底栏展示暂停态，评级/旗标/色标不推进', async () => {
    setupApp({ autoAdvance: true });
    await renderAndScan();

    fireEvent.keyDown(document.body, { key: 'c' });

    const pausedBtn = await screen.findByRole('button', { name: /自动前进：已暂停/ });
    expect(pausedBtn).toHaveAttribute('data-auto-advance-state', 'paused');
    expect(counterStatus()).toHaveTextContent('1 / 3');

    fireEvent.keyDown(document.body, { key: '5' });
    await waitFor(() => expect(invokeCalls('update_rating_flag_cmd')).toHaveLength(1));
    expect(counterStatus()).toHaveTextContent('1 / 3');
  });

  it('多选（selectedIds.size > 1）自动暂停并在底栏展示暂停态，不推进选区', async () => {
    setupApp({ autoAdvance: true });
    await renderAndScan();

    // 在宫格内按 Ctrl+A 触发全选（3 张）
    const listbox = screen.getByRole('listbox');
    listbox.focus();
    fireEvent.keyDown(listbox, { key: 'a', ctrlKey: true });

    const pausedBtn = await screen.findByRole('button', { name: /自动前进：已暂停/ });
    expect(pausedBtn).toHaveAttribute('data-auto-advance-state', 'paused');
    expect(counterStatus()).toHaveTextContent('1 / 3');

    // 多选按 3 弹批量确认框，不推进到下一张
    fireEvent.keyDown(document.body, { key: '3' });
    await screen.findByText('确认批量修改');
    expect(counterStatus()).toHaveTextContent('1 / 3');
  });

  it('未保存调色改动时自动前进经由 guardedNext 触发离开确认', async () => {
    setupApp({ autoAdvance: true, toneAutoSave: false });
    await renderAndScan();

    fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);
    const slider = await screen.findByRole('slider', { name: /曝光/ });
    fireEvent.change(slider, { target: { value: '1.0' } });
    slider.blur();

    // 打星后自动前进应触发 guardToneLeave，弹出未保存确认框而非静默切图
    fireEvent.keyDown(document.body, { key: '4' });
    await screen.findByText('调色改动尚未保存');
    expect(counterStatus()).toHaveTextContent('1 / 3');
  });

  it('取消评分或取消色标时不触发自动前进', async () => {
    setupApp({ autoAdvance: true }, [
      makeGroup('g1', { baseName: 'DSC_0001', rating: 4, label: 'Red' }),
      makeGroup('g2', { baseName: 'DSC_0002' }),
      makeGroup('g3', { baseName: 'DSC_0003' }),
    ]);
    await renderAndScan();

    expect(counterStatus()).toHaveTextContent('1 / 3');

    // 第 1 张已有 4 星，再按 4 取消评分 → 归零但停留在第 1 张
    fireEvent.keyDown(document.body, { key: '4' });
    await waitFor(() =>
      expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ rating: 0 }),
    );
    expect(counterStatus()).toHaveTextContent('1 / 3');

    // 第 1 张已有 Red 色标，再按 Shift+1 取消色标 → 清空但仍停留在第 1 张
    fireEvent.keyDown(document.body, { key: '!', code: 'Digit1', shiftKey: true });
    await waitFor(() =>
      expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ label: '' }),
    );
    expect(counterStatus()).toHaveTextContent('1 / 3');
  });

  it('`（Backquote）切换自动前进并持久化（CapsLock 不触发）；Ctrl+Z 撤销后按 A 返回上一张', async () => {
    const { getPersisted } = setupApp({ autoAdvance: false });
    await renderAndScan();

    // CapsLock 不应触发自动前进开关，避免影响系统大小写状态
    fireEvent.keyDown(document.body, { key: 'CapsLock', code: 'CapsLock' });
    expect(getPersisted().autoAdvance).toBe(false);

    fireEvent.keyDown(document.body, { key: '`', code: 'Backquote' });
    await waitFor(() => expect(getPersisted().autoAdvance).toBe(true));

    fireEvent.keyDown(document.body, { key: '5' });
    await waitFor(() => expect(counterStatus()).toHaveTextContent('2 / 3'));

    // Ctrl+Z 撤销刚才第 1 张的 5 星改动
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() =>
      expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({ rating: 0 }),
    );

    // 按 A 回到第 1 张
    fireEvent.keyDown(document.body, { key: 'a' });
    await waitFor(() => expect(counterStatus()).toHaveTextContent('1 / 3'));
  });
});
