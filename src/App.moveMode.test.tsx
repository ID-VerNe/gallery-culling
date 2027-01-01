/**
 * 原片移动模式在 App 层的安全收口：
 * 1. React 19 批处理下，移走已选/已钉选照片后立即清理 selectedIds、pinnedId 与挑片撤销栈；
 * 2. 移动模式发生源文件删除失败时，关掉导出弹窗后 App 仍保留常驻错误 Toast。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from './App';
import { invokeCount, mockInvokeCommand } from './test/setup';
import { makeSettings } from './test/settingsFactory';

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
  rating: i === 1 ? 5 : 0,
  flag: i === 1 ? 'pick' : 'none',
  label: '',
  hasXmp: false,
});

function mockStartup(groups = [photo(1), photo(2)]) {
  mockInvokeCommand('get_settings_cmd', makeSettings());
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
    totalFiles: groups.length * 2,
    skippedFiles: 0,
  });
}

const gridCells = () =>
  within(screen.getByRole('listbox')).queryAllByRole('option');

async function scanInitial() {
  mockStartup();
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: /扫描照片目录/ });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
  await waitFor(() => expect(gridCells()).toHaveLength(2));
}

describe('App —— 原片移动模式状态同步与失败 Toast', () => {
  it('移动完成后清理 pinnedId、selectedIds 与挑片撤销栈，且部分失败在关窗后保留错误 Toast', async () => {
    const user = userEvent.setup();
    mockInvokeCommand('batch_export_cmd', {
      exported: 2,
      skipped: 0,
      failed: [{ path: 'D:/shoot/IMG_1.CR3', reason: '无法删除源文件：拒绝访问' }],
      cancelled: false,
      movedPaths: ['D:/shoot/IMG_1.JPG', 'D:/shoot/IMG_1.CR3'],
    });

    await scanInitial();

    // 选中第 1 张，钉选为对比基准，并打星产生一条撤销历史
    fireEvent.click(gridCells()[0]);
    fireEvent.keyDown(document.body, { key: ' ' });
    await waitFor(() => {
      expect(gridCells()[0].getAttribute('aria-label')).toContain('已设为对比基准');
    });

    fireEvent.keyDown(document.body, { key: '4' });
    await waitFor(() => expect(invokeCount('update_rating_flag_cmd')).toBeGreaterThanOrEqual(1));
    const ratingCallsBeforeMove = invokeCount('update_rating_flag_cmd');

    // 打开批量导出弹窗 -> 切到原片移动 -> 填写目录 -> 确认移动
    await user.click(screen.getByRole('button', { name: /批量挑选导出照片/ }));
    const moveRadio = await screen.findByLabelText(/原片移动/);
    await user.click(moveRadio);
    await user.type(screen.getByLabelText('目标导出目录'), 'D:/archive');
    await user.click(screen.getByRole('button', { name: '开始移动' }));
    await user.click(await screen.findByRole('button', { name: '确认移动' }));

    // 第 1 张已从宫格移除，且不再残留对比基准标记
    await waitFor(() => expect(gridCells()).toHaveLength(1));
    expect(gridCells()[0].getAttribute('aria-label')).not.toContain('已设为对比基准');

    // 关闭弹窗后，由 App.tsx onError={toast.error} 接住的失败 Toast 依然常驻可见
    await user.click(screen.getByRole('button', { name: '关闭' }));
    const toastAlert = await screen.findByRole('alert');
    expect(toastAlert).toHaveTextContent(/移动未完全成功/);

    // 挑片撤销栈已被清空：按 Ctrl+Z 不再对已移走的源文件发 update_rating_flag_cmd
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(invokeCount('update_rating_flag_cmd')).toBe(ratingCallsBeforeMove);
  });
});
