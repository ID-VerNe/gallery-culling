import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { resetThumbnailLoaderForTest, ThumbnailGrid } from './ThumbnailGrid';
import {
  mockInvokeCommand,
  mockInvokeError,
  setInvokeHandler,
} from '../test/setup';
import { makeGroup, rawFile } from '../test/factories';
import type { PhotoGroupInfo } from '../types';

const makeGroups = (count: number): PhotoGroupInfo[] =>
  Array.from({ length: count }, (_, i) =>
    makeGroup(`photo_${String(i).padStart(3, '0')}`, {
      status: 'RAW_ONLY',
      raw: rawFile(`photo_${String(i).padStart(3, '0')}`, 'CR3', 'D:/shoot'),
      jpg: undefined,
    }),
  );

beforeEach(() => {
  resetThumbnailLoaderForTest();
  // jsdom 未实现 Element.prototype.scrollTo 与 scrollHeight/clientHeight 布局计算；
  // @tanstack/react-virtual 的 scrollToIndex 依赖三者计算 maxScrollOffset 并驱动滚动。
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      const child = this.firstElementChild as HTMLElement | null;
      const h = child?.style?.height ? parseFloat(child.style.height) : 0;
      return Number.isFinite(h) && h > 0 ? h : 800;
    },
  });
  HTMLElement.prototype.scrollTo = function (
    optionsOrX?: ScrollToOptions | number,
    y?: number,
  ) {
    const top =
      typeof optionsOrX === 'object' && optionsOrX !== null
        ? optionsOrX.top
        : y;
    if (typeof top === 'number') {
      this.scrollTop = top;
      this.dispatchEvent(new Event('scroll'));
    }
  };
});

describe('ThumbnailGrid —— 列数受控与本地回落', () => {
  it('未传 columns 时走内部状态，切换 4 列生效', () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    render(
      <ThumbnailGrid
        groups={makeGroups(8)}
        selectedIndex={0}
        onSelect={() => {}}
      />,
    );

    const btn3 = screen.getByRole('button', { name: '切换为一行 3 张缩略图' });
    const btn4 = screen.getByRole('button', { name: '切换为一行 4 张缩略图' });
    expect(btn3).toHaveAttribute('aria-pressed', 'true');
    expect(btn4).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(btn4);
    expect(btn4).toHaveAttribute('aria-pressed', 'true');
  });

  it('传入受控 columns 与 onColumnsChange 时由宿主驱动列数', () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const onColumnsChange = vi.fn();
    const view = render(
      <ThumbnailGrid
        groups={makeGroups(8)}
        selectedIndex={0}
        onSelect={() => {}}
        columns={4}
        onColumnsChange={onColumnsChange}
      />,
    );

    const btn3 = screen.getByRole('button', { name: '切换为一行 3 张缩略图' });
    const btn4 = screen.getByRole('button', { name: '切换为一行 4 张缩略图' });
    expect(btn4).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(btn3);
    expect(onColumnsChange).toHaveBeenCalledWith(3);
    // 受控模式在宿主更新 props 前保持 4 列
    expect(btn4).toHaveAttribute('aria-pressed', 'true');

    view.rerender(
      <ThumbnailGrid
        groups={makeGroups(8)}
        selectedIndex={0}
        onSelect={() => {}}
        columns={3}
        onColumnsChange={onColumnsChange}
      />,
    );
    expect(btn3).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('ThumbnailGrid —— 滚动偏移记录与重挂恢复', () => {
  it('滚动时通过 onScrollOffsetChange 上报偏移，重挂传 initialScrollOffset 时恢复且不跳回 selectedIndex', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const groups = makeGroups(90); // 30 行 × 138px = 4140px
    const onScrollOffsetChange = vi.fn();

    const first = render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={() => {}}
        onScrollOffsetChange={onScrollOffsetChange}
      />,
    );

    const list = await screen.findByRole('listbox');
    list.scrollTop = 900;
    fireEvent.scroll(list);

    await waitFor(() => {
      expect(onScrollOffsetChange).toHaveBeenCalledWith(900);
    });

    first.unmount();

    // 重挂：selectedIndex 仍为 0，但传入上次保存的 initialScrollOffset=900
    render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={() => {}}
        initialScrollOffset={900}
      />,
    );

    const remountedList = await screen.findByRole('listbox');
    expect(remountedList.scrollTop).toBe(900);
    // 虚拟化器按 900px 渲染中段行，而不是跳回第 0 行
    const renderedIndices = Array.from(
      remountedList.querySelectorAll('[data-index]'),
    ).map((el) => Number(el.getAttribute('data-index')));
    expect(renderedIndices.length).toBeGreaterThan(0);
    expect(Math.min(...renderedIndices)).toBeGreaterThan(0);
  });

  it('重挂恢复偏移后，后续 selectedIndex 变化仍会滚动到新选中项', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const groups = makeGroups(90);

    const view = render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={0}
        onSelect={() => {}}
        initialScrollOffset={1200}
      />,
    );

    const list = await screen.findByRole('listbox');
    expect(list.scrollTop).toBe(1200);

    // 之后用户切到第 85 张（末尾附近），scrollToIndex 必须介入
    view.rerender(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={85}
        onSelect={() => {}}
        initialScrollOffset={1200}
      />,
    );

    await waitFor(() => {
      expect(list.scrollTop).toBeGreaterThan(1200);
    });
  });

  it('未传 initialScrollOffset（如离场期间选中项已变）时挂载即滚动到 selectedIndex', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const groups = makeGroups(90);

    render(
      <ThumbnailGrid
        groups={groups}
        selectedIndex={75}
        onSelect={() => {}}
      />,
    );

    const list = await screen.findByRole('listbox');
    await waitFor(() => {
      expect(list.scrollTop).toBeGreaterThan(0);
    });
  });
});

describe('GridPhotoCell —— 加载骨架屏与失败回落', () => {
  it('缩略图 pending 时渲染带 animate-pulse 的低对比骨架块且无「加载中」文案', async () => {
    const neverResolving = new Promise<string>(() => {});
    setInvokeHandler((command) => {
      if (command === 'get_thumbnail_cmd') return neverResolving;
      throw new Error(`unexpected command: ${command}`);
    });

    render(
      <ThumbnailGrid
        groups={makeGroups(2)}
        selectedIndex={0}
        onSelect={() => {}}
      />,
    );

    const skeletons = await screen.findAllByRole('status', { name: '缩略图加载中' });
    expect(skeletons).toHaveLength(2);
    for (const sk of skeletons) {
      expect(sk.className).toContain('animate-pulse');
      expect(sk.textContent).toBe('');
    }
    expect(screen.queryByText('加载中')).toBeNull();
  });

  it('缩略图加载失败时仍显示「无预览」且骨架消失', async () => {
    mockInvokeError('get_thumbnail_cmd', new Error('io error'));

    render(
      <ThumbnailGrid
        groups={makeGroups(1)}
        selectedIndex={0}
        onSelect={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByRole('status', { name: '缩略图加载中' })).toBeNull();
    });
    expect(screen.getByText('无预览')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '缩略图不可用' })).toBeInTheDocument();
  });
});
