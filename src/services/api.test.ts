/**
 * api 层的**IPC 载荷契约**测试。
 *
 * 为什么不放在组件测试里：这些键的有无是后端契约的一部分（`longEdge: 0`
 * 要被翻成 `null`、水印没勾就整个省掉 `watermark` 键），而组件测试只能
 * 覆盖「当前 UI 会怎么传」。api 是公开函数，别的调用方（未来的脚本入口、
 * 重构后的新弹窗）直接用它时，翻译规则必须仍然成立。
 *
 * 断言只看 `invoke` 收到的载荷，不看返回值形状 —— 那是 Rust 侧的事。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { api } from './api';
import {
  invokeCount,
  lastInvokeArgs,
  mockInvokeCommand,
  resetInvokeMocks,
} from '../test/setup';
import { DEFAULT_THUMBNAIL_WIDTH } from '../types';
import type { ExportItem, WatermarkOptions } from '../types';

const items: ExportItem[] = [{ baseName: 'IMG_0001', jpgPath: 'D:/s/IMG_0001.jpg' }];
const ok = { exported: 1, skipped: 0, failed: [] };

const call = (watermark?: WatermarkOptions | null, longEdge = 0) =>
  api.batchRenderExport(items, 'D:/out', 'jpg', longEdge, 92, false, watermark);

describe('batchRenderExport 载荷', () => {
  beforeEach(() => {
    resetInvokeMocks();
    mockInvokeCommand('batch_render_export_cmd', ok);
  });

  it('长边 0 翻成 null（0 会被渲染器当成长边 0 像素）', async () => {
    await call(null, 0);
    expect(lastInvokeArgs('batch_render_export_cmd')).toMatchObject({ longEdge: null });
  });

  it('长边非 0 原样传数字', async () => {
    await call(null, 2560);
    expect(lastInvokeArgs('batch_render_export_cmd')).toMatchObject({ longEdge: 2560 });
  });

  it('没要水印：null → 整个 watermark 键都不出现', async () => {
    await call(null);
    const args = lastInvokeArgs('batch_render_export_cmd') as Record<string, unknown>;
    // 键不存在 ≠ enabled:false。后端清单只给「要求过水印」的批次记字段，
    // 这里少一个键，导出的 .gallery-export.json 就少两个字段。
    expect(Object.keys(args)).not.toContain('watermark');
  });

  it('传了 enabled:false 同样不出现（api 不替调用方猜意图）', async () => {
    await call({ enabled: false, preset: 'gallery', size: 14 });
    const args = lastInvokeArgs('batch_render_export_cmd') as Record<string, unknown>;
    expect(Object.keys(args)).not.toContain('watermark');
  });

  it('enabled:true 才带上完整对象', async () => {
    await call({ enabled: true, preset: 'noir', size: 28 });
    expect(lastInvokeArgs('batch_render_export_cmd')).toMatchObject({
      watermark: { enabled: true, preset: 'noir', size: 28 },
    });
  });

  it('返回后端的 outcome（不含水印计数 —— 那在清单文件里）', async () => {
    await expect(call(null)).resolves.toEqual(ok);
    expect(invokeCount('batch_render_export_cmd')).toBe(1);
  });
});

describe('getThumbnail 宽度回落（issue #133 墓碑）', () => {
  beforeEach(() => {
    resetInvokeMocks();
    mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  });

  it('前端默认宽度常量值就是 200，与后端 Default 同口径', () => {
    expect(DEFAULT_THUMBNAIL_WIDTH).toBe(200);
  });

  it('未传宽时 IPC 按默认宽度 200 请求', async () => {
    await api.getThumbnail('D:/s/a.jpg');
    expect(lastInvokeArgs('get_thumbnail_cmd')).toMatchObject({ width: 200 });
  });

  it('传宽时原样透传，不被回落覆盖', async () => {
    await api.getThumbnail('D:/s/a.jpg', 300);
    expect(lastInvokeArgs('get_thumbnail_cmd')).toMatchObject({ width: 300 });
  });
});

describe('updateRatingFlag 配对 JPG 路径（issue #206）', () => {
  beforeEach(() => {
    resetInvokeMocks();
    mockInvokeCommand('update_rating_flag_cmd', true);
  });

  it('传了配对 JPG 路径时原样透传 jpgPath', async () => {
    await api.updateRatingFlag({
      filePath: 'D:/r/a.ARW',
      rating: 4,
      flag: 'pick',
      syncXmp: true,
      coalesce: true,
      label: undefined,
      jpgPath: 'D:/r/a.jpg',
    });
    expect(lastInvokeArgs('update_rating_flag_cmd')).toMatchObject({
      filePath: 'D:/r/a.ARW',
      rating: 4,
      flag: 'pick',
      syncXmp: true,
      coalesce: true,
      jpgPath: 'D:/r/a.jpg',
    });
  });

  it('未传配对 JPG 路径时显式传 undefined（退化为只看主路径，默认值 syncXmp/coalesce 为 true）', async () => {
    await api.updateRatingFlag({
      filePath: 'D:/r/a.ARW',
      rating: 4,
      flag: 'pick',
      jpgPath: undefined,
    });
    const args = lastInvokeArgs('update_rating_flag_cmd') as Record<string, unknown>;
    expect(args).toMatchObject({
      filePath: 'D:/r/a.ARW',
      rating: 4,
      flag: 'pick',
      syncXmp: true,
      coalesce: true,
    });
    expect(args.jpgPath).toBeUndefined();
  });
});

describe('batchUpdateRatingFlag 与 cancelBatchCull 载荷', () => {
  beforeEach(() => {
    resetInvokeMocks();
    mockInvokeCommand('batch_update_rating_flag_cmd', {
      succeeded: [0, 1],
      failed: [],
      processed: 2,
      cancelled: false,
    });
    mockInvokeCommand('cancel_batch_cull_cmd', undefined);
  });

  it('batchUpdateRatingFlag 一次 IPC 传入完整 items 数组', async () => {
    const batch = [
      { filePath: 'D:/r/a.ARW', rating: 4, flag: 'pick', label: 'Red', syncXmp: true, jpgPath: 'D:/r/a.jpg' },
      { filePath: 'D:/r/b.ARW', rating: 0, flag: 'reject', label: '', syncXmp: true },
    ];
    const report = await api.batchUpdateRatingFlag(batch);
    expect(invokeCount('batch_update_rating_flag_cmd')).toBe(1);
    expect(lastInvokeArgs('batch_update_rating_flag_cmd')).toEqual({ items: batch });
    expect(report).toEqual({ succeeded: [0, 1], failed: [], processed: 2, cancelled: false });
  });

  it('cancelBatchCull 调用 cancel_batch_cull_cmd', async () => {
    await api.cancelBatchCull();
    expect(invokeCount('cancel_batch_cull_cmd')).toBe(1);
  });
});

describe('probeFolder / scanFolders 递归参数透传', () => {
  beforeEach(() => {
    resetInvokeMocks();
    mockInvokeCommand('probe_folder_cmd', {
      mode: 'mixed',
      jpgCount: 2,
      rawCount: 2,
      subdirCount: 1,
    });
    mockInvokeCommand('scan_folders_cmd', {
      groups: [],
      totalCount: 0,
      jpgFolder: 'D:/shoot',
      rawFolder: '',
      isViewerMode: true,
    });
  });

  it('probeFolder 在传 recursive 时透传该参数，未传时省略', async () => {
    await api.probeFolder('D:/shoot');
    expect(Object.keys(lastInvokeArgs('probe_folder_cmd') as Record<string, unknown>)).not.toContain(
      'recursive',
    );

    await api.probeFolder('D:/shoot', true);
    expect(lastInvokeArgs('probe_folder_cmd')).toMatchObject({
      folder: 'D:/shoot',
      recursive: true,
    });
  });

  it('scanFolders 在传 recursive 时透传该参数，未传时省略', async () => {
    await api.scanFolders('D:/shoot', '', 'filename');
    expect(Object.keys(lastInvokeArgs('scan_folders_cmd') as Record<string, unknown>)).not.toContain(
      'recursive',
    );

    await api.scanFolders('D:/shoot', 'D:/shoot', 'filename', true);
    expect(lastInvokeArgs('scan_folders_cmd')).toMatchObject({
      jpgFolder: 'D:/shoot',
      rawFolder: 'D:/shoot',
      sortOrder: 'filename',
      recursive: true,
    });
  });
});
