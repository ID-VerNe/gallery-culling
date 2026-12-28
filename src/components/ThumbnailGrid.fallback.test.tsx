/**
 * 取图失败自身的处理（issue #192 后只剩一条路）。
 *
 * 宫格恒走 `get_thumbnail_cmd`（相机内嵌图）。磁盘只读、权限不足、文件被删时
 * 它会抛错 —— 格子不能永远停在「加载中」，也不能产生未处理的 Promise rejection。
 * 修复前 `thumbnail()` 没有 `.catch`，正好是这个洞。
 */
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThumbnailGrid } from './ThumbnailGrid';
import { invokeCount, mockInvokeCommand, mockInvokeError } from '../test/setup';
import { makeGroup, rawFile } from '../test/factories';
import { resetThumbnailLoaderForTest } from './thumbnailLoader';

const group = (id: string) =>
  makeGroup(id, { status: 'RAW_ONLY', raw: rawFile(id, 'CR3', 'D:/shoot'), jpg: undefined });

function renderGrid(
  groups = [group('g1')],
  onSelect: (index: number) => void = () => undefined,
) {
  // @tanstack/react-virtual 在全 0 尺寸下渲染 0 行 —— 断言会假通过
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({ width: 800, height: 600, top: 0, left: 0, bottom: 600, right: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
  );
  return render(
    <ThumbnailGrid groups={groups} selectedIndex={0} onSelect={onSelect} />,
  );
}

beforeEach(() => {
  resetThumbnailLoaderForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ThumbnailGrid —— 取图失败', () => {
  it('读取失败：格子显示「无预览」，不停在「加载中」，且无未处理 rejection', async () => {
    const unhandled = vi.fn();
    // tsconfig 只配了 DOM lib，不引 node 类型
    const proc = () =>
      (globalThis as unknown as {
        process: {
          on: (e: string, f: (r: unknown) => void) => void;
          off: (e: string, f: (r: unknown) => void) => void;
        };
      }).process;
    proc().on('unhandledRejection', unhandled);

    mockInvokeError('get_thumbnail_cmd', new Error('磁盘只读'));

    const { container } = renderGrid();

    await waitFor(() => {
      expect(screen.queryByText('加载中')).toBeNull();
    });
    expect(screen.getByLabelText('缩略图不可用')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();

    proc().off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('img onError 时驱逐缓存、展示重试按钮，点击重试不触发选中并重新拉取缩略图', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb-v1.jpg');
    const onSelect = vi.fn();
    const { container } = renderGrid([group('g1')], onSelect);

    const img = await waitFor(() => {
      const el = container.querySelector('img');
      expect(el).not.toBeNull();
      return el as HTMLImageElement;
    });
    expect(invokeCount('get_thumbnail_cmd')).toBe(1);

    // 触发 <img> 破图
    fireEvent.error(img);
    expect(screen.getByLabelText('缩略图不可用')).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: '重试加载缩略图' });

    mockInvokeCommand('get_thumbnail_cmd', 'thumb-v2.jpg');
    fireEvent.click(retryBtn);

    // 点击重试按钮不能冒泡选中格子
    expect(onSelect).not.toHaveBeenCalled();
    await waitFor(() => expect(invokeCount('get_thumbnail_cmd')).toBe(2));
    await waitFor(() => {
      const nextImg = container.querySelector('img');
      expect(nextImg?.getAttribute('src')).toBe('asset://localhost/thumb-v2.jpg');
    });
  });

  it('无可用源路径（jpg/raw 均缺失）时不卡在加载中，直接显示不可用态', () => {
    const emptyGroup = makeGroup('empty', { jpg: undefined, raw: undefined });
    renderGrid([emptyGroup]);

    expect(screen.queryByText('加载中')).toBeNull();
    expect(screen.getByLabelText('缩略图不可用')).toBeInTheDocument();
    expect(invokeCount('get_thumbnail_cmd')).toBe(0);
  });
});
