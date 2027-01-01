import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import { emitMockEvent, invokeCalls, mockInvokeCommand } from './test/setup';
import { makeSettings } from './test/settingsFactory';
import { LUMEN_ENGINE_STATUS_EVENT } from './hooks/useLumenEngine';
import type { LumenEngineStatus, LumenStatus } from './types';

const READY_LUMEN_STATUS: LumenStatus = {
  available: true,
  enabled: true,
  pinnedVersion: '1.6.0',
  foundVersion: '1.6.0',
  detail: '就绪',
};

function setupAppMocks(initialEngineStatus: LumenEngineStatus) {
  mockInvokeCommand('get_settings_cmd', makeSettings({ lumenEnabled: true }));
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('lumen_status_cmd', READY_LUMEN_STATUS);
  mockInvokeCommand('lumen_capabilities_cmd', {
    lumenCliVersion: '1.6.0',
    supportedFormats: [],
    aiSupported: false,
  });
  mockInvokeCommand('lumen_engine_status_cmd', initialEngineStatus);
}

describe('App — LUMEN 引擎状态恢复与横幅设置入口', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('引擎从 downloading 变为 ready 后，会重新探测 lumen_status_cmd', async () => {
    vi.useFakeTimers();
    setupAppMocks({
      phase: 'downloading',
      version: 'v0.1.0',
      detail: '下载中',
      downloadedBytes: 50,
      totalBytes: 100,
    });

    render(<App />);

    // 先让初始 get_settings_cmd / lumen_engine_status_cmd / listen 落地并排上 1500ms 探测计时器
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(invokeCalls('lumen_status_cmd').length).toBe(1);

    // 引擎下载完成转为 ready → 应触发新一轮探测
    await act(async () => {
      emitMockEvent<LumenEngineStatus>(LUMEN_ENGINE_STATUS_EVENT, {
        phase: 'ready',
        version: 'v0.1.0',
        detail: '就绪',
        downloadedBytes: 100,
        totalBytes: 100,
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    expect(invokeCalls('lumen_status_cmd').length).toBe(2);
  });

  it('应用启动时引擎已为 ready，不会触发重复的 lumen_status_cmd 探测', async () => {
    vi.useFakeTimers();
    setupAppMocks({
      phase: 'ready',
      version: 'v0.1.0',
      detail: '就绪',
      downloadedBytes: 100,
      totalBytes: 100,
    });

    render(<App />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(invokeCalls('lumen_status_cmd').length).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(invokeCalls('lumen_status_cmd').length).toBe(1);
  });

  it('引擎下载失败横幅点击「打开设置」会打开设置弹窗', async () => {
    setupAppMocks({
      phase: 'failed',
      version: 'v0.1.0',
      detail: '网络连接超时',
      downloadedBytes: 0,
      totalBytes: 0,
    });

    render(<App />);

    const settingsBtn = await screen.findByRole('button', { name: '打开设置' });
    fireEvent.click(settingsBtn);

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByText('设置')).toBeInTheDocument();
    });
  });
});
