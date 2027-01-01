/**
 * 批量导出的结果呈现（数据安全护栏）。
 *
 * 契约：导出的写入路径是本轮最高危项，**部分失败绝不能伪装成成功**。
 * - `failed.length > 0` → 琥珀色 + AlertTriangle + role="alert"，Toast 走 onError；
 * - `failed.length === 0` → 绿色 + CheckCircle2 + role="status"，**不弹 Toast**
 *   （结果条与用户视线同一屏，再弹一条同义句是噪音）。
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BatchExportModal } from './BatchExportModal';
import { EXPORT_FILTERS } from './export/exportFilters';
import { TaskMutexProvider } from '../hooks/useTaskMutex';
import { parseQuery } from '../utils/queryMatch';
import { api } from '../services/api';
import * as taskApi from '../services/taskApi';
import type { ExportOutcome } from '../types';
import {
  emitMockEvent,
  invokeCount,
  mockInvokeCommand,
  setInvokeHandler,
} from '../test/setup';
import { makeGroup } from '../test/factories';

// 默认导出范围是「已保留或已打星」，pick 保证这张在候选里
const group = makeGroup('g1', { baseName: 'IMG_0001', flag: 'pick' });

function setup() {
  const onError = vi.fn();
  const user = userEvent.setup();
  render(
    <BatchExportModal
      isOpen
      onClose={vi.fn()}
      groups={[group]}
      onError={onError}
    />,
    { wrapper: TaskMutexProvider },
  );
  return { user, onError };
}

async function runExport(user: ReturnType<typeof userEvent.setup>) {
  // 目标目录不能等于源目录（D:/shoot/JPG），否则会被前端护栏拦下
  await user.type(screen.getByLabelText('目标导出目录'), 'D:/out');
  await user.click(screen.getByRole('button', { name: '开始导出' }));
}

describe('BatchExportModal —— 结果呈现', () => {
  it('部分失败：amber + AlertTriangle + role=alert，Toast 走 onError，不出绿色成功态', async () => {
    mockInvokeCommand('batch_export_cmd', {
      exported: 2,
      skipped: 1,
      failed: [{ path: '/x/a.NEF', reason: '拒绝访问' }],
    });
    const { user, onError } = setup();

    await runExport(user);

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    // 结果框：警示态（alert），不是 status
    const alert = screen.getByRole('alert');
    expect(screen.queryByRole('status')).toBeNull();

    // 失败数在最前，三个计数都在
    expect(alert).toHaveTextContent('导出未完全成功：失败 1 个 · 已导出 2 个 · 跳过 1 个');
    // 失败原因如实列出
    expect(alert).toHaveTextContent('/x/a.NEF');
    expect(alert).toHaveTextContent('拒绝访问');
    // 琥珀色（非绿色）
    expect(alert.className).toContain('text-amber-200');
    expect(alert.className).not.toContain('emerald');
    // 图标是 AlertTriangle，不是 CheckCircle2
    const iconClass = alert.querySelector('svg')?.getAttribute('class') ?? '';
    expect(iconClass).toContain('lucide-triangle-alert');
    expect(iconClass).not.toContain('circle-check');
  });

  it('全部成功：绿色 + CheckCircle2 + role=status，且不弹任何 Toast', async () => {
    mockInvokeCommand('batch_export_cmd', { exported: 3, skipped: 0, failed: [] });
    const { user, onError } = setup();

    await runExport(user);

    const status = await screen.findByRole('status');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(status).toHaveTextContent('导出完成：已导出 3 个');
    expect(status.className).toContain('emerald');
    expect(status.className).not.toContain('amber');
    const iconClass = status.querySelector('svg')?.getAttribute('class') ?? '';
    expect(iconClass).toContain('lucide-circle-check');
    // 成功不再重复弹 Toast：结果条已经说全了
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('BatchExportModal —— 导出进度与取消（M-05）', () => {
  it('导出进行中：按钮禁用显示「导出中…」，并展示 aria-live 进度', async () => {
    // 永久挂起的导出：让"进行中"状态稳定，便于断言进度 UI。
    setInvokeHandler((cmd) => {
      if (cmd === 'batch_export_cmd') return new Promise(() => {});
      return null;
    });
    const { user } = setup();

    await user.type(screen.getByLabelText('目标导出目录'), 'D:/out');
    await user.click(screen.getByRole('button', { name: '开始导出' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '导出中…' })).toBeDisabled();
    });

    // 进度条在进行中即出现（尚无非确定性进度则显示"已处理 0 项"）
    expect(screen.getByRole('progressbar')).toBeInTheDocument();

    act(() => {
      emitMockEvent('export-progress', {
        processed: 5,
        total: 20,
        current: 'IMG_0005.NEF',
      });
    });

    // 确定性进度 + aria-live 区域承载"已处理 N / M"
    await waitFor(() => {
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '5');
    });
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '20');
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent('5 / 20');
    expect(screen.getByText('IMG_0005.NEF')).toBeInTheDocument();
  });

  it('取消后不再发起新的导出 invoke（导出永挂起）', async () => {
    setInvokeHandler((cmd) => {
      if (cmd === 'batch_export_cmd') return new Promise(() => {});
      if (cmd === 'cancel_export_cmd') return null;
      return null;
    });
    const { user } = setup();

    await user.type(screen.getByLabelText('目标导出目录'), 'D:/out');
    await user.click(screen.getByRole('button', { name: '开始导出' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '导出中…' })).toBeDisabled();
    });
    expect(invokeCount('batch_export_cmd')).toBe(1);

    await user.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(invokeCount('cancel_export_cmd')).toBe(1));

    // 关键负向断言：取消之后不得再有任何新的 batch_export_cmd（不重复发起）
    expect(invokeCount('batch_export_cmd')).toBe(1);
    // 已请求取消 → 按钮切到「取消中…」并禁用，防止重复下发
    expect(screen.getByRole('button', { name: '取消中…' })).toBeDisabled();
  });

  it('后端返回 cancelled：精确陈述「目标目录未产生任何文件」', async () => {
    mockInvokeCommand('batch_export_cmd', {
      exported: 0,
      skipped: 0,
      failed: [],
      cancelled: true,
    });
    const { user, onError } = setup();

    await runExport(user);

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('已取消导出：目标目录未产生任何文件');
    // 取消 ≠ 失败，也绝不写"已导出 N 个"这类会被误读为已落盘的措辞
    expect(status).not.toHaveTextContent('已导出');
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('BatchExportModal —— 关闭态跳过派生与退场稳定', () => {
  it('isOpen=false 时变更 groups/filterMode/queryParse 不触发 EXPORT_FILTERS 谓词', () => {
    const spies = EXPORT_FILTERS.map((f) => vi.spyOn(f, 'test'));
    try {
      const { rerender } = render(
        <BatchExportModal
          isOpen={false}
          onClose={vi.fn()}
          groups={[group]}
          filterMode="all"
          queryParse={parseQuery('')}
        />,
        { wrapper: TaskMutexProvider },
      );

      const group2 = makeGroup('g2', { baseName: 'IMG_0002', rating: 5 });
      rerender(
        <BatchExportModal
          isOpen={false}
          onClose={vi.fn()}
          groups={[group, group2]}
          filterMode="pick"
          queryParse={parseQuery('rating>=3')}
        />,
      );

      const totalCalls = spies.reduce((sum, s) => sum + s.mock.calls.length, 0);
      expect(totalCalls).toBe(0);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it('关闭后 150ms 退场期间计数不归零，重开后保留表单输入并刷新计数', async () => {
    const user = userEvent.setup();
    const group2 = makeGroup('g2', { baseName: 'IMG_0002', rating: 5 });
    const { rerender } = render(
      <BatchExportModal isOpen onClose={vi.fn()} groups={[group]} />,
      { wrapper: TaskMutexProvider },
    );

    // 打开时填写目标目录并切到成片模式
    await user.type(screen.getByLabelText('目标导出目录'), 'D:/out');
    await user.click(screen.getByLabelText(/调色成片/));
    expect(screen.getByLabelText(/已保留或已打星/).closest('label')).toHaveTextContent('(1)');

    // 关闭弹窗（进入 150ms 退场淡出，面板仍在 DOM 上）
    rerender(<BatchExportModal isOpen={false} onClose={vi.fn()} groups={[group]} />);
    const exitingPanel = document.querySelector('[data-modal-panel="true"]');
    expect(exitingPanel).not.toBeNull();
    expect(exitingPanel).toHaveTextContent('已保留或已打星 (1)');

    // 退场期间集合变化，面板计数依然稳定不跳变也不归零
    rerender(<BatchExportModal isOpen={false} onClose={vi.fn()} groups={[group, group2]} />);
    expect(document.querySelector('[data-modal-panel="true"]')).toHaveTextContent(
      '已保留或已打星 (1)',
    );

    // 重新打开：表单输入保留，且计数立即反映最新集合
    rerender(<BatchExportModal isOpen onClose={vi.fn()} groups={[group, group2]} />);
    expect(screen.getByLabelText('目标导出目录')).toHaveValue('D:/out');
    expect(screen.getByLabelText(/调色成片/)).toBeChecked();
    expect(screen.getByLabelText(/已保留或已打星/).closest('label')).toHaveTextContent('(2)');
  });
});

describe('BatchExportModal —— 子目录保留、异常恢复、移动模式与模板导出', () => {
  it('把 relativeDir 与 EXIF 透传到 ExportItem，并在命令 reject 时同时展示弹窗内 alert', async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    const nestedGroup = makeGroup('g-nested', {
      baseName: 'IMG_0099',
      rating: 5,
      relativeDir: 'Day1/CardA',
      label: 'Red',
      exif: { dateTime: '2026:05:10 10:00:00', cameraModel: 'Nikon Z8' },
    });
    vi.spyOn(api, 'batchExport').mockRejectedValueOnce(new Error('磁盘已满'));

    render(
      <BatchExportModal isOpen onClose={vi.fn()} groups={[nestedGroup]} onError={onError} />,
      { wrapper: TaskMutexProvider },
    );

    await user.type(screen.getByLabelText('目标导出目录'), 'D:/out');
    await user.click(screen.getByRole('button', { name: '开始导出' }));

    expect(api.batchExport).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          baseName: 'IMG_0099',
          relativeDir: 'Day1/CardA',
          dateTime: '2026:05:10 10:00:00',
          cameraModel: 'Nikon Z8',
          rating: 5,
          label: 'Red',
          exif: { dateTime: '2026:05:10 10:00:00', cameraModel: 'Nikon Z8' },
        }),
      ],
      'D:/out',
      true,
      true,
      false,
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('导出出错：Error: 磁盘已满');
    expect(onError).toHaveBeenCalledWith('导出出错：Error: 磁盘已满');
  });

  it('原片移动模式使用破坏性按钮、弹出二次确认（取消不执行），确认后传 moveFiles: true 并触发 onFilesMoved', async () => {
    const user = userEvent.setup();
    const onFilesMoved = vi.fn();
    let resolveMove!: (v: ExportOutcome) => void;
    const spy = vi.spyOn(api, 'batchExport').mockImplementationOnce(
      () =>
        new Promise<ExportOutcome>((r) => {
          resolveMove = r;
        }),
    );

    render(
      <BatchExportModal
        isOpen
        onClose={vi.fn()}
        groups={[group]}
        selectedIds={new Set([group.id])}
        onFilesMoved={onFilesMoved}
      />,
      { wrapper: TaskMutexProvider },
    );

    // 有多选时自动默认「当前多选」
    expect(screen.getByLabelText(/当前多选/)).toBeChecked();

    await user.click(screen.getByLabelText(/原片移动/));
    expect(screen.getByRole('note')).toHaveTextContent('删除源目录中的对应文件');

    await user.type(screen.getByLabelText('目标导出目录'), 'D:/archive');
    const moveSubmitBtn = screen.getByRole('button', { name: '开始移动' });
    expect(moveSubmitBtn.className).toContain('bg-rose-600');

    // 点击「开始移动」先打开确认弹窗，不直接写盘
    await user.click(moveSubmitBtn);
    expect(spy).not.toHaveBeenCalled();
    const confirmHeading = screen.getByRole('heading', { name: '确认永久移动源文件' });
    expect(confirmHeading).toBeInTheDocument();
    expect(screen.getByText('D:/archive')).toBeInTheDocument();
    expect(screen.getByText(/不会进入回收站/)).toBeInTheDocument();

    // 取消确认不触发导出
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(spy).not.toHaveBeenCalled();

    // 再次打开并点击「确认移动」执行移动，同时 footer 显示移动专属进行中文案
    await user.click(moveSubmitBtn);
    await user.click(screen.getByRole('button', { name: '确认移动' }));

    await waitFor(() => {
      expect(screen.getByText('移动进行中，关闭不会停止移动')).toBeInTheDocument();
    });

    await act(async () => {
      resolveMove({
        exported: 2,
        skipped: 0,
        failed: [],
        cancelled: false,
      });
    });

    expect(spy).toHaveBeenCalledWith(
      expect.any(Array),
      'D:/archive',
      true,
      true,
      false,
      { moveFiles: true },
    );
    expect(onFilesMoved).toHaveBeenCalledTimes(1);
    expect(onFilesMoved).toHaveBeenCalledWith(
      expect.objectContaining({
        movedGroups: [group],
        includeRaw: true,
        includeJpg: true,
      }),
    );
  });

  it('关闭并重开 BatchExportModal 后，移动模式自动重置为复制模式', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <BatchExportModal isOpen onClose={vi.fn()} groups={[group]} />,
      { wrapper: TaskMutexProvider },
    );

    await user.click(screen.getByLabelText(/原片移动/));
    expect(screen.getByLabelText(/原片移动/)).toBeChecked();

    rerender(<BatchExportModal isOpen={false} onClose={vi.fn()} groups={[group]} />);
    rerender(<BatchExportModal isOpen onClose={vi.fn()} groups={[group]} />);
    expect(screen.getByLabelText(/原片复制/)).toBeChecked();
  });

  it('目标目录与 CopyOptions 接入 FormA11y：首次空白打开不弹 assertive alert，失焦或取消全选时关联错误', async () => {
    const user = userEvent.setup();
    render(<BatchExportModal isOpen onClose={vi.fn()} groups={[group]} />, {
      wrapper: TaskMutexProvider,
    });

    const folderInput = screen.getByLabelText('目标导出目录');
    // 初始空白打开不弹 role="alert"，但常驻 hint 已挂载
    expect(screen.queryByRole('alert')).toBeNull();
    expect(folderInput).toHaveAttribute('aria-describedby');
    expect(folderInput).not.toHaveAttribute('aria-invalid');

    // 失焦后空目标触发字段级错误并绑定 aria-invalid
    await user.click(folderInput);
    await user.click(screen.getByLabelText(/原片复制/));
    const emptyAlert = screen.getByRole('alert');
    expect(emptyAlert).toHaveTextContent('请先选择导出目标文件夹');
    expect(folderInput).toHaveAttribute('aria-invalid', 'true');
    expect(folderInput.getAttribute('aria-describedby')).toContain(emptyAlert.id);

    // 填有效目录清除目标错误，然后取消勾选 RAW 与 JPG 触发 CopyOptions 错误关联
    await user.type(folderInput, 'D:/out');
    expect(folderInput).not.toHaveAttribute('aria-invalid');

    const rawCb = screen.getByLabelText(/RAW 原片/);
    const jpgCb = screen.getByLabelText(/JPG 预览/);
    await user.click(rawCb);
    await user.click(jpgCb);

    const copyAlert = screen.getByRole('alert');
    expect(copyAlert).toHaveTextContent('请至少勾选一种要复制的文件类型');
    expect(rawCb).toHaveAttribute('aria-invalid', 'true');
    expect(jpgCb).toHaveAttribute('aria-invalid', 'true');
    expect(rawCb).toHaveAttribute('aria-describedby', copyAlert.id);
    expect(jpgCb).toHaveAttribute('aria-describedby', copyAlert.id);
  });

  it('取消无响应超时后展示「强制结束」按钮，点击可解除弹窗关闭锁', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      let resolveExport!: (v: ExportOutcome) => void;
      vi.spyOn(api, 'batchExport').mockImplementationOnce(
        () =>
          new Promise<ExportOutcome>((r) => {
            resolveExport = r;
          }),
      );
      vi.spyOn(taskApi, 'cancelTask').mockResolvedValueOnce(undefined);

      render(<BatchExportModal isOpen onClose={vi.fn()} groups={[group]} />, {
        wrapper: TaskMutexProvider,
      });

      await user.type(screen.getByLabelText('目标导出目录'), 'D:/out');
      await user.click(screen.getByRole('button', { name: '开始导出' }));

      expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled();
      await user.click(screen.getByRole('button', { name: '取消' }));

      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });

      const forceBtn = screen.getByRole('button', { name: '强制结束' });
      await user.click(forceBtn);

      expect(screen.getByRole('button', { name: '关闭' })).not.toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('已强制结束导出等待');

      // 释放挂起的 promise 避免测试泄漏
      await act(async () => {
        resolveExport({ exported: 0, skipped: 0, failed: [], cancelled: true });
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
