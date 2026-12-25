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
  });
});

describe('SettingsModal —— 单键快捷键模式（WCAG 2.2 SC 2.1.4）', () => {
  it('使用语义化 fieldset/legend 渲染三个单选模式，默认选中「开启」', async () => {
    setup();

    const group = await screen.findByRole('group', { name: '单键快捷键' });
    expect(group.tagName).toBe('FIELDSET');

    const enabledRadio = screen.getByRole('radio', { name: /开启单键快捷键/ });
    const altRadio = screen.getByRole('radio', { name: /需按住 Alt 键/ });
    const disabledRadio = screen.getByRole('radio', { name: /关闭单键快捷键/ });

    expect(enabledRadio).toBeChecked();
    expect(altRadio).not.toBeChecked();
    expect(disabledRadio).not.toBeChecked();
  });

  it('切换为「关闭单键快捷键」并保存时写入 singleKeyShortcutMode="disabled"', async () => {
    const { user, onSettingsSaved } = setup();

    const disabledRadio = await screen.findByRole('radio', { name: /关闭单键快捷键/ });
    await user.click(disabledRadio);
    expect(disabledRadio).toBeChecked();

    await user.click(saveButton());

    await waitFor(() => expect(onSettingsSaved).toHaveBeenCalled());
    expect(onSettingsSaved.mock.calls[0][0]).toMatchObject({
      singleKeyShortcutMode: 'disabled',
    });
  });

  it('切换为「需按住 Alt 键」并保存时写入 singleKeyShortcutMode="require_alt"', async () => {
    const { user, onSettingsSaved } = setup();

    const altRadio = await screen.findByRole('radio', { name: /需按住 Alt 键/ });
    await user.click(altRadio);
    await user.click(saveButton());

    await waitFor(() => expect(onSettingsSaved).toHaveBeenCalled());
    expect(onSettingsSaved.mock.calls[0][0]).toMatchObject({
      singleKeyShortcutMode: 'require_alt',
    });
  });
});
