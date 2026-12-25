/**
 * UX-02：宫格 listbox 必须向 AT 声明多选能力。
 *
 * `multiSelectEnabled` 由宿主是否提供 onSelectionChange 决定。SR 默认按单选
 * 播报，不带 aria-multiselectable 时用户完全不知道 Ctrl/Shift 点选与 Ctrl+A
 * 可用 —— 万张宫格的多选模型对 AT 用户隐形。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ThumbnailGrid } from './ThumbnailGrid';
import { mockInvokeCommand } from '../test/setup';
import { makeGroup, rawFile } from '../test/factories';

const group = (id: string) =>
  makeGroup(id, { status: 'RAW_ONLY', raw: rawFile(id, 'CR3', 'D:/s'), jpg: undefined });

const GROUPS = ['a', 'b', 'c'].map(group);

function renderGrid(enabled: boolean) {
  mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
  return render(
    <ThumbnailGrid
      groups={GROUPS}
      selectedIndex={0}
      onSelect={() => {}}
      selectedIds={enabled ? new Set(['a']) : undefined}
      onSelectionChange={enabled ? () => {} : undefined}
    />,
  );
}

const listbox = () => screen.getByRole('listbox');

describe('UX-02 —— aria-multiselectable', () => {
  it('宿主启用多选时声明 aria-multiselectable="true"', () => {
    renderGrid(true);
    expect(listbox().getAttribute('aria-multiselectable')).toBe('true');
  });

  it('宿主未启用多选时不得声明为 true（单选语义要诚实）', () => {
    renderGrid(false);
    expect(listbox().getAttribute('aria-multiselectable')).not.toBe('true');
  });
});

describe('WCAG 4.1.2 / 4.1.3 —— 未同步重试与查询提示', () => {
  it('role="option" 内不嵌套交互式按钮，未同步状态写入 aria-label，重试入口位于 listbox 外部', async () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    const onRetrySync = vi.fn();
    render(
      <ThumbnailGrid
        groups={GROUPS}
        selectedIndex={0}
        onSelect={() => {}}
        unsyncedIds={new Set(['a'])}
        onRetrySync={onRetrySync}
      />,
    );

    const options = await screen.findAllByRole('option');
    expect(options[0].getAttribute('aria-label')).toContain('未同步到 XMP');
    expect(options[0].querySelector('button')).toBeNull();
    expect(within(options[0]).getByText('未同步')).toHaveAttribute('aria-hidden', 'true');

    const retryBtn = screen.getByRole('button', { name: /重试同步.*a/ });
    expect(listbox().contains(retryBtn)).toBe(false);
    fireEvent.click(retryBtn);
    expect(onRetrySync).toHaveBeenCalledWith(GROUPS[0]);
  });

  it('#grid-query-hint 渲染为持久 polite StatusRegion，且把全部查询解析错误暴露为可读文本', () => {
    mockInvokeCommand('get_thumbnail_cmd', 'thumb.jpg');
    render(
      <ThumbnailGrid
        groups={GROUPS}
        selectedIndex={0}
        onSelect={() => {}}
        searchOpen
        searchQuery="rating:abc foo:bar"
        queryParse={{
          terms: [],
          pending: [],
          errors: ['无法识别星级 rating:abc', '未知字段 foo:bar'],
        }}
      />,
    );

    const hint = document.getElementById('grid-query-hint');
    expect(hint).not.toBeNull();
    expect(hint).toHaveAttribute('role', 'status');
    expect(hint).toHaveAttribute('aria-live', 'polite');
    expect(hint).toHaveTextContent('无法识别星级 rating:abc');
    expect(hint).toHaveTextContent('未知字段 foo:bar');
  });
});
