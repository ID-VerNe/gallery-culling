/**
 * WP6 状态真值集成回归：M-07（同屏计数单一真值）与 N-04（对比候选落回可见集）。
 *
 * 这两条只能在整体 App 里验证 —— 它们分别由 `visibleGroups` ↔ `BottomBar`
 * 的传参链、以及 `gridSearch` 触发的救援 effect 决定，都不是纯函数。
 * 索引联动的纯逻辑矩阵见 `utils/compareGroups.test.ts`。
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { mockInvokeCommand } from './test/setup';
import { makeGroup } from './test/factories';
import { makeSettings } from './test/settingsFactory';
import type { FolderScanResult, ToneState } from './types';
import { DEFAULT_TONE } from './utils/autoTone';

// `DSC_1` 命中索引 0、1；`rating>=4` 命中索引 0、3（非连续），用于验证跳过隐藏项。
const allGroups = [
  makeGroup('dsc_1001', { baseName: 'DSC_1001', rating: 5 }),
  makeGroup('dsc_1002', { baseName: 'DSC_1002', rating: 2 }),
  makeGroup('dsc_2001', { baseName: 'DSC_2001', rating: 1 }),
  makeGroup('dsc_2002', { baseName: 'DSC_2002', rating: 4 }),
  makeGroup('dsc_3001', { baseName: 'DSC_3001', rating: 0 }),
];

const scanResult: FolderScanResult = {
  groups: allGroups,
  totalCount: allGroups.length,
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
}

async function scanFive() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
}

/** 打开宫格搜索并返回输入框。 */
function openSearch() {
  fireEvent.click(screen.getByRole('button', { name: '按条件筛选照片' }));
  return screen.getByRole('textbox', { name: '按查询条件筛选照片' });
}

describe('WP6 集成 —— 搜索计数单一真值 (M-07)', () => {
  it('搜索激活后，底栏给出「命中数/工作集」与「当前在筛选结果中的位置」', async () => {
    mockStartup();
    await scanFive();

    const input = openSearch();
    fireEvent.change(input, { target: { value: 'DSC_1' } });

    // 命中 2 张、工作集 5 张、当前停在筛选结果第 1/2 张。
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 1\/2/)).toBeInTheDocument(),
    );
  });

  it('清空搜索后计数回到整集口径', async () => {
    mockStartup();
    await scanFive();

    const input = openSearch();
    fireEvent.change(input, { target: { value: 'DSC_1' } });
    await waitFor(() => expect(screen.getByText(/宫格筛选 2\/5/)).toBeInTheDocument());

    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() =>
      expect(screen.queryByText(/宫格筛选/)).not.toBeInTheDocument(),
    );
  });

  it('搜索激活时按 A / D 只在匹配结果内步进并在边界停止', async () => {
    mockStartup();
    await scanFive();

    const input = openSearch();
    fireEvent.change(input, { target: { value: 'DSC_1' } });
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 1\/2/)).toBeInTheDocument(),
    );
    // 失焦搜索框以便全局快捷键 A / D 生效
    input.blur();

    // 按 D：从第 1 张匹配移动到第 2 张匹配（DSC_1002）
    fireEvent.keyDown(window, { key: 'd' });
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 2\/2/)).toBeInTheDocument(),
    );
    expect(within(document.querySelector('[data-status-bar]')!).getByText('DSC_1002')).toBeInTheDocument();

    // 再按 D：停在边界 DSC_1002，不跳到隐藏的 DSC_2001
    fireEvent.keyDown(window, { key: 'd' });
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 2\/2/)).toBeInTheDocument(),
    );
    expect(within(document.querySelector('[data-status-bar]')!).getByText('DSC_1002')).toBeInTheDocument();

    // 按 A：回到 DSC_1001
    fireEvent.keyDown(window, { key: 'a' });
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 1\/2/)).toBeInTheDocument(),
    );
    expect(within(document.querySelector('[data-status-bar]')!).getByText('DSC_1001')).toBeInTheDocument();
  });
});

describe('WP6 集成 —— 对比候选随搜索收窄 (N-04)', () => {
  it('搜索把宫格收窄后，右侧候选不再停留在搜索结果之外', async () => {
    mockStartup();
    await scanFive();

    // 进入对比模式
    fireEvent.click(screen.getByRole('button', { name: /双图对比/ }));

    // 点第 2 张：selectedIndex=1，compareIndex 被推到 2 → 右图为 DSC_2001
    fireEvent.click(screen.getByRole('option', { name: /DSC_1002/ }));
    await waitFor(() =>
      expect(screen.getAllByText('DSC_2001').length).toBeGreaterThan(0),
    );

    // 搜索只命中前两张：compareIndex=2 已落在可见集之外
    const input = openSearch();
    fireEvent.change(input, { target: { value: 'DSC_1' } });

    // 修复前：右图仍是 DSC_2001（不在搜索结果里）；修复后候选被拉回可见集
    await waitFor(() =>
      expect(screen.queryAllByText('DSC_2001')).toHaveLength(0),
    );
    expect(screen.getAllByText('DSC_1001').length).toBeGreaterThan(0);
  });

  it('双图对比在搜索激活时点击首项，右候选跳到 filteredIndices 的第二项', async () => {
    mockStartup();
    await scanFive();

    fireEvent.click(screen.getByRole('button', { name: /双图对比/ }));

    // `rating>=4` 命中非连续的两张：DSC_1001 (idx 0) 与 DSC_2002 (idx 3)
    const input = openSearch();
    fireEvent.change(input, { target: { value: 'rating>=4' } });
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 1\/2/)).toBeInTheDocument(),
    );

    // 点击首项 DSC_1001 → 右候选应为 DSC_2002，而非被过滤掉的 DSC_1002
    fireEvent.click(screen.getByRole('option', { name: /DSC_1001/ }));
    await waitFor(() => {
      const statusBar = document.querySelector('[data-status-bar]') as HTMLElement;
      expect(within(statusBar).getByRole('group', { name: '左窗格 DSC_1001' })).toBeInTheDocument();
      expect(within(statusBar).getByRole('group', { name: '右窗格 DSC_2002' })).toBeInTheDocument();
    });
  });
});

describe('格头精修快捷筛选 —— 零命中不消失', () => {
  it('零张已修时点击「已修」显示空状态但保留两个精修按钮，再点一次恢复原搜索条件', async () => {
    mockStartup();
    await scanFive();

    // 先输入一个既有搜索条件
    const input = openSearch();
    fireEvent.change(input, { target: { value: 'DSC_1' } });
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 1\/2/)).toBeInTheDocument(),
    );

    // 点击「已修」→ 0 命中，进入 EmptyGridState，但「未修 / 已修」仍可见且「已修」高亮
    const retouchedBtn = screen.getByRole('button', { name: '只看已精修的照片' });
    fireEvent.click(retouchedBtn);

    await waitFor(() => {
      const emptyHeading = screen.getByText('没有匹配的照片');
      expect(emptyHeading).toBeInTheDocument();
      const emptyContainer = emptyHeading.closest('[role="status"]') as HTMLElement;
      expect(within(emptyContainer).getByRole('button', { name: '清空搜索' })).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '只看未精修的照片' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '只看已精修的照片' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByText(/宫格筛选 0\/5 · 当前 0\/0/)).toBeInTheDocument();

    // 再点一次「已修」→ 只移除 retouched，保留原来的 DSC_1 并恢复 2 张匹配
    fireEvent.click(screen.getByRole('button', { name: '只看已精修的照片' }));
    await waitFor(() =>
      expect(screen.getByText(/宫格筛选 2\/5 · 当前 1\/2/)).toBeInTheDocument(),
    );
    expect((screen.getByRole('textbox', { name: '按查询条件筛选照片' }) as HTMLInputElement).value).toBe('DSC_1');
  });
});
