/**
 * H-03 —— 批量镜头元数据同步的默认范围与二次确认。
 *
 * 四条契约：
 *  1. 默认范围必须是「仅当前照片」（爆炸半径 = 1）；
 *  2. 目标 > 1 张时，首次点击确认只弹二次确认、**不写盘**；
 *  3. 二次确认通过后才调用 batch_update_metadata_cmd，且 filePaths 数 == 目标数；
 *  4. 目标 == 1 张时无需二次确认，直接写盘。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MetadataEditorModal } from './MetadataEditorModal';
import { TaskMutexProvider, useActivity } from '../hooks/useTaskMutex';
import { blockReason, type TaskActivity } from '../utils/taskMutex';
import {
  emitMockEvent,
  invokeCalls,
  invokeCount,
  lastInvokeArgs,
  mockInvokeCommand,
} from '../test/setup';
import { makeGroup, makeFile } from '../test/factories';
import type { BatchMetadataResult } from '../types';

const BATCH_CMD = 'batch_update_metadata_cmd';
const CANCEL_CMD = 'cancel_metadata_batch_cmd';

function makeEditorGroup(id: string) {
  return makeGroup(id, {
    status: 'COMPLETE',
    raw: makeFile(`D:/shoot/RAW/${id}.RW2`, { extension: 'RW2', size: 1 }),
    jpg: makeFile(`D:/shoot/JPG/${id}.JPG`, { extension: 'JPG', size: 1 }),
    // 预填 EXIF：打开模态后校验即可通过（模拟当前照片本身带镜头信息）。
    exif: { lensModel: 'Voigtlander APO-LANTHAR 50mm F2', focalLength: '50mm', aperture: 'f/2.0' },
  });
}

const GROUP_1 = makeEditorGroup('IMG_0001');
const GROUP_2 = makeEditorGroup('IMG_0002');
const GROUP_3 = makeEditorGroup('IMG_0003');
const ALL_GROUPS = [GROUP_1, GROUP_2, GROUP_3];

function ActiveBlocker({ activity }: { activity?: TaskActivity }) {
  useActivity(activity ?? 'scan', Boolean(activity));
  return null;
}

function setup(options?: {
  batchResult?:
    | BatchMetadataResult
    | ((args: Record<string, unknown> | undefined) => BatchMetadataResult | Promise<BatchMetadataResult>);
  activeBlocker?: TaskActivity;
}) {
  const defaultHandler = (args: Record<string, unknown> | undefined): BatchMetadataResult => ({
    succeeded: ((args?.filePaths as string[]) ?? []),
    failed: [],
    cancelled: false,
  });

  if (typeof options?.batchResult === 'function') {
    mockInvokeCommand(BATCH_CMD, options.batchResult);
  } else if (options?.batchResult) {
    mockInvokeCommand(BATCH_CMD, options.batchResult);
  } else {
    mockInvokeCommand(BATCH_CMD, defaultHandler);
  }
  mockInvokeCommand(CANCEL_CMD, null);
  // 镜头预设是另一条独立命令（ADR-013）。本文件只关心同步范围，
  // 显式声明成空列表 —— 否则未注册命令的告警会淹掉真实失败。
  mockInvokeCommand('get_lens_presets_cmd', []);

  const onClose = vi.fn();
  const onError = vi.fn();
  const onMetadataUpdated = vi.fn();
  const user = userEvent.setup();

  render(
    <TaskMutexProvider>
      <ActiveBlocker activity={options?.activeBlocker} />
      <MetadataEditorModal
        isOpen
        onClose={onClose}
        currentGroup={GROUP_1}
        filteredGroups={ALL_GROUPS}
        allGroups={ALL_GROUPS}
        onMetadataUpdated={onMetadataUpdated}
        onError={onError}
      />
    </TaskMutexProvider>,
  );

  return { user, onClose, onError, onMetadataUpdated };
}

const currentRadio = () => screen.getByRole('radio', { name: /仅当前选中照片/ });
const allRadio = () => screen.getByRole('radio', { name: /全部扫描照片/ });
const primaryButton = () => screen.getByRole('button', { name: /确认并同步/ });

async function submitAllScope(user: ReturnType<typeof userEvent.setup>) {
  await user.click(allRadio());
  await user.click(primaryButton());
  await user.click(
    screen.getByRole('button', { name: new RegExp(`仍然覆盖 ${ALL_GROUPS.length} 张`) }),
  );
}

describe('MetadataEditorModal —— 批量同步范围（H-03）', () => {
  it('默认同步范围是「仅当前照片」', () => {
    setup();

    expect(currentRadio()).toBeChecked();
    expect(allRadio()).not.toBeChecked();
    // footer 必须把范围名写出来，而不是只显示数字。
    expect(screen.getByText('「仅当前照片」')).toBeInTheDocument();
    expect(primaryButton()).toHaveTextContent('仅当前照片');
  });

  it('选择「全部扫描照片」后首次点击不写盘，只弹二次确认', async () => {
    const { user } = setup();

    await user.click(allRadio());
    expect(allRadio()).toBeChecked();

    await user.click(primaryButton());

    // 关键断言：二次确认之前，磁盘写操作一次都不能发生。
    expect(invokeCount(BATCH_CMD)).toBe(0);
    expect(
      screen.getByText(`将覆盖 ${ALL_GROUPS.length} 张照片的镜头信息`),
    ).toBeInTheDocument();
  });

  it('二次确认通过后才调用 batchUpdateMetadata，且 filePaths 数 == 全部照片数', async () => {
    const { user, onMetadataUpdated } = setup();

    await submitAllScope(user);

    await waitFor(() => expect(invokeCount(BATCH_CMD)).toBe(1));

    const args = lastInvokeArgs(BATCH_CMD) as { filePaths: string[] } | undefined;
    expect(args?.filePaths).toHaveLength(ALL_GROUPS.length);

    // 全部成功：更新全部目标分组并显示绿色 status 横幅。
    await waitFor(() =>
      expect(onMetadataUpdated).toHaveBeenCalledWith(
        ['IMG_0001', 'IMG_0002', 'IMG_0003'],
        'Voigtlander APO-LANTHAR 50mm F2',
        '50mm',
        'f/2.0',
      ),
    );
    const statusBanner = await screen.findByRole('status');
    expect(statusBanner).toHaveTextContent('已写入「全部扫描照片」的 3 张照片的 XMP 侧边栏。');
    expect(statusBanner.className).toContain('emerald');
  });

  it('张数为 1 时不需要二次确认，直接提交', async () => {
    const { user } = setup();

    // 默认范围 = 仅当前照片（1 张）
    await user.click(primaryButton());

    await waitFor(() => expect(invokeCount(BATCH_CMD)).toBe(1));
    expect(screen.queryByText(/将覆盖 \d+ 张照片的镜头信息/)).toBeNull();

    const args = lastInvokeArgs(BATCH_CMD) as { filePaths: string[] } | undefined;
    expect(args?.filePaths).toHaveLength(1);
  });
});

describe('MetadataEditorModal —— 结构化失败反馈、重试、取消与互斥', () => {
  it('部分失败时只回写成功分组、显示琥珀色 alert，并允许仅重试失败项', async () => {
    let attempt = 0;
    const { user, onMetadataUpdated } = setup({
      batchResult: (args) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            succeeded: [GROUP_1.raw!.path],
            failed: [
              { path: GROUP_2.raw!.path, reason: '权限被拒绝' },
              { path: GROUP_3.raw!.path, reason: '文件不存在' },
            ],
            cancelled: false,
          };
        }
        return {
          succeeded: (args?.filePaths as string[]) ?? [],
          failed: [],
          cancelled: false,
        };
      },
    });

    await submitAllScope(user);

    const alertBanner = await screen.findByRole('alert');
    expect(alertBanner.className).toContain('amber');
    expect(alertBanner).toHaveTextContent('部分失败：已写入 1 张，2 张失败。');
    expect(alertBanner).toHaveTextContent('权限被拒绝');
    expect(alertBanner).toHaveTextContent('文件不存在');

    // 只更新了成功的那 1 张，不得污染失败的 2 张内存 EXIF。
    expect(onMetadataUpdated).toHaveBeenCalledTimes(1);
    expect(onMetadataUpdated).toHaveBeenCalledWith(
      ['IMG_0001'],
      'Voigtlander APO-LANTHAR 50mm F2',
      '50mm',
      'f/2.0',
    );

    // 点击「重试失败的 2 张」只传失败路径。
    await user.click(screen.getByRole('button', { name: /重试失败的 2 张/ }));

    await waitFor(() => expect(invokeCount(BATCH_CMD)).toBe(2));
    const retryArgs = invokeCalls(BATCH_CMD)[1]?.args as { filePaths: string[] } | undefined;
    expect(retryArgs?.filePaths).toEqual([GROUP_2.raw!.path, GROUP_3.raw!.path]);

    // 重试成功后只回写新成功的 2 张，并切回绿色 status 横幅。
    await waitFor(() => expect(onMetadataUpdated).toHaveBeenCalledTimes(2));
    expect(onMetadataUpdated).toHaveBeenLastCalledWith(
      ['IMG_0002', 'IMG_0003'],
      'Voigtlander APO-LANTHAR 50mm F2',
      '50mm',
      'f/2.0',
    );
    const statusBanner = await screen.findByRole('status');
    expect(statusBanner.className).toContain('emerald');
  });

  it('全部失败时不调用 onMetadataUpdated 且不显示绿色成功横幅', async () => {
    const { user, onMetadataUpdated } = setup({
      batchResult: {
        succeeded: [],
        failed: [{ path: GROUP_1.raw!.path, reason: '只读文件系统' }],
        cancelled: false,
      },
    });

    await user.click(primaryButton());

    const alertBanner = await screen.findByRole('alert');
    expect(alertBanner).toHaveTextContent('写入失败：共 1 张照片未能写入 XMP。');
    expect(alertBanner).toHaveTextContent('只读文件系统');
    expect(onMetadataUpdated).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('写入过程中展示实时进度与取消按钮，取消后仅回写已写完的文件并展示中性状态', async () => {
    let resolveBatch!: (value: BatchMetadataResult) => void;
    const { user, onMetadataUpdated } = setup({
      batchResult: () =>
        new Promise<BatchMetadataResult>((resolve) => {
          resolveBatch = resolve;
        }),
    });

    await submitAllScope(user);

    await waitFor(() => expect(invokeCount(BATCH_CMD)).toBe(1));
    expect(screen.getByRole('progressbar')).toBeInTheDocument();

    act(() => {
      emitMockEvent('metadata-batch-progress', {
        processed: 1,
        total: 3,
        current: 'IMG_0001.RW2',
      });
    });

    await waitFor(() => {
      expect(screen.getByText('1 / 3（33%）')).toBeInTheDocument();
    });

    // 点击进度条里的取消按钮触发 cancel_metadata_batch_cmd
    const cancelButtons = screen.getAllByRole('button', { name: '取消' });
    const activeCancel = cancelButtons.find((btn) => !(btn as HTMLButtonElement).disabled);
    expect(activeCancel).toBeDefined();
    await user.click(activeCancel!);
    await waitFor(() => expect(invokeCount(CANCEL_CMD)).toBe(1));

    // 后端在文件边界停止并返回部分成功 + cancelled=true
    await act(async () => {
      resolveBatch({
        succeeded: [GROUP_1.raw!.path],
        failed: [],
        cancelled: true,
      });
    });

    const statusBanner = await screen.findByRole('status');
    expect(statusBanner).toHaveTextContent('已取消：取消前已写入 1 张，其余照片未修改。');
    expect(statusBanner.className).not.toContain('emerald');
    expect(onMetadataUpdated).toHaveBeenCalledWith(
      ['IMG_0001'],
      'Voigtlander APO-LANTHAR 50mm F2',
      '50mm',
      'f/2.0',
    );
  });

  it.each<TaskActivity>([
    'scan',
    'export',
    'render',
    'ai',
    'apply-tone',
    'refresh',
    'album',
  ])('当 %s 活动正在运行时禁用提交并展示互斥原因', async (blocker) => {
    setup({ activeBlocker: blocker });

    const expectedReason = blockReason('batch-write', [blocker])!;
    expect(await screen.findByText(expectedReason)).toBeInTheDocument();
    expect(primaryButton()).toBeDisabled();
    expect(invokeCount(BATCH_CMD)).toBe(0);
  });

  it('onMetadataUpdated 替换 currentGroup 对象引用（同 id）后保留 lastOutcome，不抹掉结果与重试面板', async () => {
    mockInvokeCommand(BATCH_CMD, {
      succeeded: [GROUP_1.raw!.path],
      failed: [{ path: GROUP_2.raw!.path, reason: '权限被拒绝' }],
      cancelled: false,
    });
    mockInvokeCommand(CANCEL_CMD, null);
    mockInvokeCommand('get_lens_presets_cmd', []);

    const user = userEvent.setup();
    const { rerender } = render(
      <TaskMutexProvider>
        <MetadataEditorModal
          isOpen
          onClose={vi.fn()}
          currentGroup={GROUP_1}
          filteredGroups={ALL_GROUPS}
          allGroups={ALL_GROUPS}
          onMetadataUpdated={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    await submitAllScope(user);
    const alertBanner = await screen.findByRole('alert');
    expect(alertBanner).toHaveTextContent('部分失败：已写入 1 张，1 张失败。');

    // 模拟 App.tsx handleMetadataUpdated 生成的新对象引用（id 仍为 IMG_0001）
    const updatedGroup1 = {
      ...GROUP_1,
      exif: { ...GROUP_1.exif, lensModel: 'Updated Lens 50mm' },
    };
    rerender(
      <TaskMutexProvider>
        <MetadataEditorModal
          isOpen
          onClose={vi.fn()}
          currentGroup={updatedGroup1}
          filteredGroups={[updatedGroup1, GROUP_2, GROUP_3]}
          allGroups={[updatedGroup1, GROUP_2, GROUP_3]}
          onMetadataUpdated={vi.fn()}
        />
      </TaskMutexProvider>,
    );

    // lastOutcome 与重试按钮仍然存在
    expect(screen.getByRole('alert')).toHaveTextContent('部分失败：已写入 1 张，1 张失败。');
    expect(screen.getByRole('button', { name: /重试失败的 1 张/ })).toBeInTheDocument();
  });

  it('写入进行中 footer 文案与 disableClose 一致，提示使用进度条取消按钮', async () => {
    let resolveBatch!: (value: BatchMetadataResult) => void;
    const { user } = setup({
      batchResult: () =>
        new Promise<BatchMetadataResult>((resolve) => {
          resolveBatch = resolve;
        }),
    });

    await user.click(primaryButton());
    await waitFor(() => expect(invokeCount(BATCH_CMD)).toBe(1));

    expect(screen.queryByText(/关闭不会停止任务/)).toBeNull();
    expect(screen.getByText(/暂不可关闭.*进度条.*取消/)).toBeInTheDocument();

    await act(async () => {
      resolveBatch({ succeeded: [GROUP_1.raw!.path], failed: [], cancelled: false });
    });
  });
});

describe('MetadataEditorModal —— IPTC 元数据标签页、模板与关键词合并', () => {
  it('切换到 IPTC 标签页后支持关键词芯片、追加/覆盖模式与字段勾选提交', async () => {
    mockInvokeCommand('get_iptc_templates_cmd', [
      {
        id: 'tpl-1',
        name: '商拍模板',
        keywords: ['商业', '人像'],
        caption: '外景商拍',
        headline: '春季系列',
        creator: '摄影师A',
        copyright: '© 2026 Studio',
      },
    ]);
    mockInvokeCommand('save_iptc_templates_cmd', null);

    const { user, onMetadataUpdated } = setup();

    // 默认在手动镜头 EXIF 标签页
    expect(screen.getByRole('tab', { name: /手动镜头 EXIF/ })).toHaveAttribute('aria-selected', 'true');

    // 切换到 IPTC 元数据标签页
    await user.click(screen.getByRole('tab', { name: /IPTC 元数据/ }));
    expect(screen.getByRole('tab', { name: /IPTC 元数据/ })).toHaveAttribute('aria-selected', 'true');

    // 一键应用预设模板
    const tplButton = await screen.findByRole('button', { name: '商拍模板' });
    await user.click(tplButton);

    // 关键词芯片与字段均已填入并勾选
    expect(screen.getByText('商业')).toBeInTheDocument();
    expect(screen.getByText('人像')).toBeInTheDocument();

    // 切换合并模式为覆盖替换
    await user.click(screen.getByRole('button', { name: /覆盖替换/ }));

    // 提交当前照片
    await user.click(primaryButton());

    await waitFor(() => expect(invokeCount(BATCH_CMD)).toBe(1));
    expect(onMetadataUpdated).toHaveBeenCalledWith(
      [GROUP_1.id],
      '',
      '',
      '',
      expect.objectContaining({
        keywords: ['商业', '人像'],
        keywordMergeMode: 'replace',
        caption: '外景商拍',
        headline: '春季系列',
        creator: '摄影师A',
        copyright: '© 2026 Studio',
      }),
    );
  });
});
