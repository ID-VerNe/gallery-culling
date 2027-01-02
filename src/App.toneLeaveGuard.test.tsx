import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { mockInvokeCommand, mockInvokeError } from './test/setup';
import { makeGroup } from './test/factories';
import { makeSettings } from './test/settingsFactory';
import type { FolderScanResult, ToneState } from './types';
import { DEFAULT_TONE } from './utils/autoTone';

const groups = [
  makeGroup('g1', { baseName: 'IMG_0001' }),
  makeGroup('g2', { baseName: 'IMG_0002' }),
];

const scanResult: FolderScanResult = {
  groups,
  totalCount: groups.length,
  jpgFolder: 'D:/shoot/JPG',
  rawFolder: '',
};

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function mockStartup(opts: { lumenEnabled?: boolean } = {}) {
  mockInvokeCommand(
    'get_settings_cmd',
    makeSettings({
      toneAutoSave: false,
      lumenEnabled: opts.lumenEnabled ?? false,
      lumenCliPath: opts.lumenEnabled ? 'C:/lumen/lumen-cli.exe' : '',
    }),
  );
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('scan_folders_cmd', scanResult);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('list_lumen_masks_cmd', []);
  if (opts.lumenEnabled) {
    mockInvokeCommand('check_lumen_status_cmd', {
      available: true,
      version: '1.6.0',
      detail: 'ok',
    });
    mockInvokeCommand('get_lumen_capabilities_cmd', {
      presets: ['Neutral'],
      aiMasks: true,
      version: '1.6.0',
    });
  }
}

async function openDirtyTonalPanel() {
  render(<App />);
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());
  fireEvent.click(scanBtn);
  await screen.findByText(/扫描完成/);
  fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);
  await screen.findByRole('button', { name: '保存调色' });
  fireEvent.change(screen.getByRole('slider', { name: /曝光/ }), {
    target: { value: '1.2' },
  });
  await screen.findByText('未保存');
}

describe('App —— 调色面板离开保护与手动保存错误出口', () => {
  it('手动保存失败时显示行内 saveError，绝不显示绿色「已保存」', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockStartup();
      mockInvokeError('apply_tone_cmd', new Error('磁盘已满'));
      await openDirtyTonalPanel();

      const panel = screen.getByRole('region', { name: '快速调色控制面板' });
      const saveBtn = within(panel).getByRole('button', { name: '保存调色' });
      fireEvent.click(saveBtn);

      await within(panel).findByText(/保存调色失败：磁盘已满/);
      expect(saveBtn).toHaveTextContent('保存失败');
      expect(saveBtn).not.toHaveTextContent('已保存');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('手动保存部分同步告警（warnings 非空）时显示行内 saveError，不显示「已保存」', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockStartup();
      mockInvokeCommand('apply_tone_cmd', {
        xmpWritten: true,
        lumenApplied: false,
        projectPath: null,
        warnings: ['LUMEN 引擎无响应'],
      });
      await openDirtyTonalPanel();

      const panel = screen.getByRole('region', { name: '快速调色控制面板' });
      const saveBtn = within(panel).getByRole('button', { name: '保存调色' });
      fireEvent.click(saveBtn);

      await within(panel).findByText(/保存调色失败：XMP 已写入，但 LUMEN RAW 未同步：LUMEN 引擎无响应/);
      expect(saveBtn).toHaveTextContent('保存失败');
      expect(saveBtn).not.toHaveTextContent('已保存');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('AI 蒙版套用失败时保持 ConfirmDialog 打开并显示 maskError', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockStartup({ lumenEnabled: true });
      mockInvokeCommand('get_tone_state_cmd', {
        ...toneState,
        lumenAvailable: true,
      });
      mockInvokeCommand('lumen_status_cmd', {
        available: true,
        enabled: true,
        pinnedVersion: '1.6.0',
        foundVersion: '1.6.0',
        detail: 'ok',
      });
      mockInvokeCommand('lumen_capabilities_cmd', {
        presets: ['Neutral'],
        aiMasks: true,
        version: '1.6.0',
      });
      mockInvokeCommand('lumen_list_masks_cmd', []);
      mockInvokeError('lumen_apply_mask_cmd', new Error('ONNX 模型加载失败'));

      render(<App />);
      const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
      await waitFor(() => expect(scanBtn).toBeEnabled());
      fireEvent.click(scanBtn);
      await screen.findByText(/扫描完成/);
      fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);

      const maskSelect = await screen.findByLabelText(/AI 局部蒙版/, {}, { timeout: 4000 });
      fireEvent.change(maskSelect, { target: { value: 'sky' } });
      fireEvent.click(screen.getByRole('button', { name: /^套用$/ }));

      const dlg = await screen.findByRole('dialog');
      expect(dlg).toHaveTextContent('天空');
      fireEvent.click(within(dlg).getByRole('button', { name: '检测并应用' }));

      await within(dlg).findByText(/ONNX 模型加载失败/);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('未保存调色时按 E / Ctrl+F / 点顶栏调色按钮 / 切筛选，均通过 guardToneLeave 弹确认框', async () => {
    mockStartup();
    await openDirtyTonalPanel();

    // 1. 按 E 键关闭面板 -> 弹未保存确认框
    fireEvent.keyDown(window, { key: 'e' });
    let dlg = await screen.findByRole('dialog');
    expect(dlg).toHaveTextContent('调色改动尚未保存');
    fireEvent.click(within(dlg).getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 2. 按 Ctrl+F 聚焦搜索 -> 弹未保存确认框
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    dlg = await screen.findByRole('dialog');
    expect(dlg).toHaveTextContent('调色改动尚未保存');
    fireEvent.click(within(dlg).getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 3. 点顶栏调色按钮 -> 弹未保存确认框
    fireEvent.click(screen.getAllByRole('button', { name: '调色面板' })[0]);
    dlg = await screen.findByRole('dialog');
    expect(dlg).toHaveTextContent('调色改动尚未保存');
    fireEvent.click(within(dlg).getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 4. 在筛选栏切换属性筛选 -> 弹未保存确认框
    fireEvent.click(screen.getByRole('button', { name: '切换筛选栏' }));
    const filterBar = screen.getByTestId('library-filter-bar');
    fireEvent.click(within(filterBar).getByRole('button', { name: /保留 \(Pick\)/ }));
    dlg = await screen.findByRole('dialog');
    expect(dlg).toHaveTextContent('调色改动尚未保存');
    fireEvent.click(within(dlg).getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
