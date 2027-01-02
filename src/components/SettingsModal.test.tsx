/**
 * 首选项弹窗里的 LUMEN RAW 区块。
 *
 * 两条契约：引擎开关本身不得被禁用（用户必须能打开它）、握手 detail 的如实展示；
 * 以及保存时整份设置（含新增字段）一次性上报。宫格缩略图的 LUMEN 开关已随
 * issue #192 下线（宫格恒走相机内嵌图）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { open } from '@tauri-apps/plugin-dialog';
import { SettingsModal } from './SettingsModal';
import { mockInvokeCommand, mockInvokeError } from '../test/setup';
import { makeSettings } from '../test/settingsFactory';
import type { AppSettings, LumenStatus } from '../types';

const baseSettings: AppSettings = makeSettings({
  defaultRawFolder: 'D:/shoot/RAW',
  photoshopPath: 'C:/Program Files/Adobe/Photoshop.exe',
});

const okStatus: LumenStatus = {
  available: true,
  enabled: true,
  pinnedVersion: '0.5.2',
  foundVersion: '0.5.2',
  detail: '已连接',
};

function setup(overrides: Partial<AppSettings> = {}, lumenStatus?: LumenStatus | null) {
  mockInvokeCommand('get_settings_cmd', { ...baseSettings, ...overrides });
  mockInvokeCommand('save_settings_cmd', true);

  const onSettingsSaved = vi.fn();
  const onClose = vi.fn();
  const onError = vi.fn();

  const user = userEvent.setup();
  render(
    <SettingsModal
      isOpen
      onClose={onClose}
      onSettingsSaved={onSettingsSaved}
      onError={onError}
      lumenStatus={lumenStatus ?? null}
    />,
  );

  return { user, onSettingsSaved, onClose, onError };
}

const engineToggle = () => screen.getByLabelText(/启用 LUMEN RAW 引擎/);
const saveButton = () => screen.getByRole('button', { name: /保存设置/ });

describe('SettingsModal —— LUMEN RAW 开关', () => {
  it('lumenEnabled=false 时引擎开关仍可操作（用户必须能打开它）', async () => {
    setup({ lumenEnabled: false });

    await waitFor(() => expect(engineToggle()).toBeInTheDocument());
    expect(engineToggle()).toBeEnabled();
  });

  it('lumenEnabled=false 时不渲染握手状态区域', async () => {
    setup({ lumenEnabled: false }, { ...okStatus, available: false, detail: '未启用' });

    await waitFor(() => expect(engineToggle()).toBeInTheDocument());
    expect(screen.queryByRole('status', { name: '' })).toBeNull();
    expect(screen.queryByText('未启用')).toBeNull();
  });

  it('引擎开关本身不是 disabled（用户必须能打开它）', async () => {
    setup({ lumenEnabled: false });
    await waitFor(() => expect(engineToggle()).toBeEnabled());
    expect(engineToggle()).not.toBeDisabled();
  });
});

describe('SettingsModal —— 握手状态展示', () => {
  it('available=true 时展示版本号', async () => {
    setup({ lumenEnabled: true }, okStatus);

    await waitFor(() => expect(screen.getByText('已连接 LUMEN RAW 0.5.2')).toBeInTheDocument());
  });

  it('available=false 时如实展示 detail（版本不匹配的诊断信息）', async () => {
    const detail = 'LUMEN RAW 版本不匹配：需要 0.5.2，实际找到 0.4.8';
    setup({ lumenEnabled: true }, { ...okStatus, available: false, foundVersion: '0.4.8', detail });

    await waitFor(() => expect(screen.getByText(detail)).toBeInTheDocument());
    expect(screen.queryByText(/已连接 LUMEN RAW/)).toBeNull();
  });

  it('握手区域是 aria-live=polite，引擎状态变化会被读屏播报', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const { container } = render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        lumenStatus={{ ...okStatus, available: false, detail: '找不到 lumen-cli.exe' }}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(
        '找不到 lumen-cli.exe',
      ),
    );
    // aria-live 区域同时带 role=status
    expect(container.querySelector('[role="status"]')).not.toBeNull();
  });

  it('有 lumenStatus 但引擎未启用时不显示状态区', async () => {
    setup({ lumenEnabled: false }, okStatus);
    await waitFor(() => expect(engineToggle()).toBeInTheDocument());
    expect(screen.queryByText(/已连接 LUMEN RAW/)).toBeNull();
  });

  it('lumenStatus 为 null 且引擎启用时显示探测中占位', async () => {
    setup({ lumenEnabled: true }, null);
    await waitFor(() => expect(screen.getByText('正在探测引擎…')).toBeInTheDocument());
  });
});

describe('SettingsModal —— 保存', () => {
  it('保存时透传用户刚改的路径字段', async () => {
    const { user, onSettingsSaved } = setup({ lumenEnabled: true });

    await waitFor(() => expect(engineToggle()).toBeEnabled());
    const path = screen.getByLabelText('lumen-cli.exe 路径');
    await user.clear(path);
    await user.type(path, 'C:/tools/lumen-cli.exe');

    await user.click(saveButton());

    await waitFor(() => expect(onSettingsSaved).toHaveBeenCalled());
    expect(onSettingsSaved.mock.calls[0][0]).toMatchObject({
      lumenCliPath: 'C:/tools/lumen-cli.exe',
    });
  });

  it('保存失败时走 onError，不调用 onSettingsSaved', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    mockInvokeError('save_settings_cmd', new Error('db locked'));

    const onSettingsSaved = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<SettingsModal isOpen onClose={onClose} onSettingsSaved={onSettingsSaved} onError={onError} />);

    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());

    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.calls[0][0]).toContain('保存设置失败');
    expect(onSettingsSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('读取设置失败时渲染错误 + 重试，且不渲染表单', async () => {
    mockInvokeError('get_settings_cmd', new Error('no db'));

    const onError = vi.fn();
    render(<SettingsModal isOpen onClose={vi.fn()} onSettingsSaved={vi.fn()} onError={onError} />);

    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.calls[0][0]).toContain('读取设置失败');
    // D3：失败不再永久停在「正在读取设置…」，而是可读错误 + 重试入口。
    expect(screen.queryByText('正在读取设置…')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('读取设置失败');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    // 表单未渲染，保存按钮保持禁用。
    expect(screen.queryByLabelText(/启用 LUMEN RAW 引擎/)).toBeNull();
    expect(screen.getByRole('button', { name: /保存设置/ })).toBeDisabled();
  });

  it('读取失败后点「重试」重新拉取并渲染表单 (D3)', async () => {
    mockInvokeError('get_settings_cmd', new Error('no db'));
    const user = userEvent.setup();
    render(<SettingsModal isOpen onClose={vi.fn()} onSettingsSaved={vi.fn()} onError={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument(),
    );

    // 后端恢复后，重试应成功载入表单。
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    await user.click(screen.getByRole('button', { name: '重试' }));

    await waitFor(() => expect(engineToggle()).toBeEnabled());
  });

  it('取消按钮不保存', async () => {
    const { user, onSettingsSaved, onClose } = setup({ lumenEnabled: true });

    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '取消' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSettingsSaved).not.toHaveBeenCalled();
  });
});

describe('SettingsModal —— 评级同步', () => {
  it('引擎不可用时不显示同步评级按钮', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const onSyncRatings = vi.fn(async () => 3);
    render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        lumenStatus={{ ...okStatus, available: false, detail: 'nope' }}
        onSyncRatings={onSyncRatings}
      />,
    );

    await waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /从 LUMEN RAW 同步评级/ })).toBeNull();
  });

  it('引擎可用时显示同步按钮并在点击后回报数量', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const onSyncRatings = vi.fn(async () => 7);
    const onError = vi.fn();
    const user = userEvent.setup();
    render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        onError={onError}
        lumenStatus={okStatus}
        onSyncRatings={onSyncRatings}
      />,
    );

    const button = await screen.findByRole('button', { name: /从 LUMEN RAW 同步评级/ });
    await user.click(button);

    await waitFor(() => expect(onSyncRatings).toHaveBeenCalledWith(''));
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('同步 7 张'));
    expect(screen.getByText(/已从 LUMEN RAW 同步 7 张的评级到侧边栏/)).toBeInTheDocument();
  });

  it('同步返回 0 张时在设置区块内展示内联无变化提示', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const onSyncRatings = vi.fn(async () => 0);
    const user = userEvent.setup();
    render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        lumenStatus={okStatus}
        onSyncRatings={onSyncRatings}
      />,
    );

    const button = await screen.findByRole('button', { name: /从 LUMEN RAW 同步评级/ });
    await user.click(button);

    expect(
      await screen.findByText('LUMEN RAW 侧没有需要同步的评级变化。'),
    ).toBeInTheDocument();
  });

  it('同步抛出异常时展示内联错误并在弹窗顶部告警', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const onSyncRatings = vi.fn(async () => {
      throw new Error('catalog busy');
    });
    const onError = vi.fn();
    const user = userEvent.setup();
    render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        onError={onError}
        lumenStatus={okStatus}
        onSyncRatings={onSyncRatings}
      />,
    );

    const button = await screen.findByRole('button', { name: /从 LUMEN RAW 同步评级/ });
    await user.click(button);

    expect(await screen.findAllByText(/同步评级失败：Error: catalog busy/)).not.toHaveLength(0);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('同步评级失败'));
  });
});

describe('SettingsModal —— 待保存停用状态与原生文件选择器错误处理', () => {
  it('savedLumenEnabled=true 且取消勾选时，显示待停用文案而非已连接版本', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const user = userEvent.setup();
    render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        lumenStatus={okStatus}
        savedLumenEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByText('已连接 LUMEN RAW 0.5.2')).toBeInTheDocument());
    await user.click(engineToggle());

    expect(screen.getByText('将停用 LUMEN RAW 引擎（保存后生效）')).toBeInTheDocument();
    expect(screen.queryByText(/已连接 LUMEN RAW/)).toBeNull();
  });

  it('外部编辑器或 lumen-cli 文件选择器抛错时展示错误告警而不是未处理异常', async () => {
    mockInvokeCommand('get_settings_cmd', { ...baseSettings, lumenEnabled: true });
    const onError = vi.fn();
    const user = userEvent.setup();
    vi.mocked(open).mockRejectedValueOnce(new Error('dialog unavailable'));

    render(
      <SettingsModal
        isOpen
        onClose={vi.fn()}
        onSettingsSaved={vi.fn()}
        onError={onError}
        lumenStatus={okStatus}
      />,
    );

    const browseEditorBtn = await screen.findByRole('button', { name: /选择外部编辑器.*路径/ });
    await user.click(browseEditorBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent('无法打开文件对话框');
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('无法打开文件对话框'));

    vi.mocked(open).mockRejectedValueOnce(new Error('lumen picker failed'));
    const browseLumenBtn = screen.getByRole('button', { name: '选择 lumen-cli 路径' });
    await user.click(browseLumenBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent('打开文件对话框失败');
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('打开文件对话框失败'));
  });
});

describe('SettingsModal —— 快捷键方案预设切换', () => {
  it('默认选中左手单手方案，点击 Lightroom Classic 并保存后透传 shortcutPreset', async () => {
    const { user, onSettingsSaved } = setup();

    const leftCard = await screen.findByRole('button', { name: /左手单手方案（默认）/ });
    const lrCard = screen.getByRole('button', { name: /Lightroom Classic 兼容/ });

    expect(leftCard).toHaveAttribute('aria-pressed', 'true');
    expect(lrCard).toHaveAttribute('aria-pressed', 'false');

    await user.click(lrCard);
    expect(leftCard).toHaveAttribute('aria-pressed', 'false');
    expect(lrCard).toHaveAttribute('aria-pressed', 'true');

    await user.click(saveButton());
    await waitFor(() => expect(onSettingsSaved).toHaveBeenCalled());
    expect(onSettingsSaved.mock.calls[0][0]).toMatchObject({
      shortcutPreset: 'lightroom_classic',
    });
  });

  it('未保存的快捷键方案修改在取消时触发放弃确认弹窗', async () => {
    const { user, onClose } = setup();

    const lrCard = await screen.findByRole('button', { name: /Lightroom Classic 兼容/ });
    await user.click(lrCard);

    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/放弃未保存/)).toBeInTheDocument();
  });
});

describe('SettingsModal —— 多外部编辑器列表与迁移', () => {
  it('自动迁移旧 photoshopPath，并支持新增第二编辑器、切换默认与保存同步', async () => {
    const { user, onSettingsSaved } = setup({
      photoshopPath: 'C:/Program Files/Adobe/Photoshop.exe',
      externalEditors: [],
    });

    const firstName = await screen.findByLabelText('外部编辑器 1 名称');
    expect(firstName).toHaveValue('Adobe Photoshop');
    const firstPath = screen.getByLabelText('外部编辑器 1 可执行路径');
    expect(firstPath).toHaveValue('C:/Program Files/Adobe/Photoshop.exe');

    await user.click(screen.getByRole('button', { name: /添加外部编辑器/ }));
    const secondName = screen.getByLabelText('外部编辑器 2 名称');
    const secondPath = screen.getByLabelText('外部编辑器 2 可执行路径');
    await user.type(secondName, 'Capture One');
    await user.type(secondPath, 'C:/Program Files/Capture One/CaptureOne.exe');

    const setDefaultButtons = screen.getAllByRole('button', { name: /设为默认/ });
    await user.click(setDefaultButtons[0]);

    await user.click(saveButton());
    await waitFor(() => expect(onSettingsSaved).toHaveBeenCalled());
    const saved = onSettingsSaved.mock.calls[0][0] as AppSettings;
    expect(saved.externalEditors).toHaveLength(2);
    expect(saved.externalEditors?.[1]).toMatchObject({
      name: 'Capture One',
      path: 'C:/Program Files/Capture One/CaptureOne.exe',
      isDefault: true,
    });
    expect(saved.photoshopPath).toBe('C:/Program Files/Capture One/CaptureOne.exe');
  });
});

describe('SettingsModal —— XMP 与 Lightroom 互通配置', () => {
  it('支持切换简体中文色标预设、校验重复色标并保存 Urgency 与留用交接设置', async () => {
    const { user, onSettingsSaved } = setup();

    // 切换到 Lightroom 简体中文预设
    const presetSelect = await screen.findByLabelText('色标集预设（xmp:Label）');
    await user.selectOptions(presetSelect, 'lightroom_zh_cn');
    expect(screen.getByLabelText('红色标文字')).toHaveValue('红色');
    expect(screen.getByLabelText('紫色标文字')).toHaveValue('紫色');

    // 输入重复色标名时阻止保存并提示内联错误
    const yellowInput = screen.getByLabelText('黄色标文字');
    await user.clear(yellowInput);
    await user.type(yellowInput, '红色');
    expect(screen.getByText(/重复/)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    // 恢复为合法不重复值
    await user.clear(yellowInput);
    await user.type(yellowInput, '黄色');
    expect(saveButton()).not.toBeDisabled();

    // 开启 photoshop:Urgency 双向同步并切换留用交接为 XMP 关键词
    await user.click(screen.getByLabelText(/同步写入 photoshop:Urgency/));
    await user.selectOptions(screen.getByLabelText('保留旗标（Pick）XMP 交接方式'), 'xmp_keyword');

    await user.click(saveButton());
    await waitFor(() => expect(onSettingsSaved).toHaveBeenCalled());
    const saved = onSettingsSaved.mock.calls[0][0] as AppSettings;
    expect(saved.xmpInterop).toMatchObject({
      labelSetPreset: 'custom',
      colorLabels: {
        red: '红色',
        yellow: '黄色',
        green: '绿色',
        blue: '蓝色',
        purple: '紫色',
      },
      urgencyDualSync: true,
      pickHandoffMode: 'xmp_keyword',
    });
  });
});
