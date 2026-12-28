import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SourceRow, type SourceRowProps } from './SourceRow';
import type { RecentFolderEntry } from '../types';

const makeRecent = (idx: number): RecentFolderEntry => ({
  jpgFolder: `D:/Shoots/Set_${idx}`,
  rawFolder: `D:/Shoots/Set_${idx}`,
  label: `Set_${idx}`,
  lastOpenedAt: 1700000000 + idx,
});

const baseProps = (over: Partial<SourceRowProps> = {}): SourceRowProps => ({
  jpgFolder: 'D:/Shoots/2026-Wedding',
  rawFolder: 'D:/Shoots/2026-Wedding',
  onJpgFolderChange: vi.fn(),
  onRawFolderChange: vi.fn(),
  onBrowseJpg: vi.fn(),
  onBrowseRaw: vi.fn(),
  onBrowseAuto: vi.fn(),
  onScan: vi.fn(),
  isLoading: false,
  onOpenSettingsModal: vi.fn(),
  ...over,
});

describe('SourceRow —— 包含子目录开关', () => {
  it('默认渲染为未开启（aria-pressed=false），点击触发回调', () => {
    const onToggle = vi.fn();
    render(<SourceRow {...baseProps({ onToggleIncludeSubfolders: onToggle })} />);

    const btn = screen.getByRole('button', { name: '包含子目录' });
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.className).toContain('focus-ring');

    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('开启态设置 aria-pressed=true 与高亮边框样式', () => {
    render(<SourceRow {...baseProps({ includeSubfolders: true })} />);

    const btn = screen.getByRole('button', { name: '包含子目录' });
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.className).toContain('border-white/50');
  });
});

describe('SourceRow —— 最近文件夹展开列表与无障碍焦点管理', () => {
  it('空状态使用 role="region"（不含 role="menu"），打开时聚焦面板并支持 Escape 归还焦点', () => {
    render(<SourceRow {...baseProps({ recentFolders: [] })} />);

    const trigger = screen.getByRole('button', { name: '最近文件夹' });
    expect(trigger).not.toHaveAttribute('aria-haspopup');
    expect(trigger).toHaveAttribute('aria-controls', 'recent-folders-panel');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);

    const popover = screen.getByTestId('recent-folders-popover');
    expect(popover).toHaveAttribute('role', 'region');
    expect(popover).toHaveAttribute('aria-label', '最近打开的项目');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(popover).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('recent-folders-popover')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('有条目时打开聚焦首项、支持方向键/Home/End 导航、focus-ring-inset 与 >=24px 移除目标', () => {
    const entries = [makeRecent(1), makeRecent(2), makeRecent(3)];
    render(
      <SourceRow
        {...baseProps({
          recentFolders: entries,
          onSelectRecentFolder: vi.fn(),
          onRemoveRecentFolder: vi.fn(),
          onClearRecentFolders: vi.fn(),
        })}
      />,
    );

    const trigger = screen.getByRole('button', { name: '最近文件夹' });
    fireEvent.click(trigger);

    const popover = screen.getByTestId('recent-folders-popover');
    const list = within(popover).getByRole('list');
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);

    const folderBtns = items.map((li) => within(li).getAllByRole('button')[0]);
    const removeBtns = items.map((li) => within(li).getByRole('button', { name: /从最近文件夹移除/ }));

    expect(folderBtns[0]).toHaveFocus();
    for (const btn of folderBtns) {
      expect(btn.className).toContain('focus-ring-inset');
    }
    for (const btn of removeBtns) {
      expect(btn.className).toContain('min-w-6');
      expect(btn.className).toContain('min-h-6');
    }

    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(folderBtns[1]).toHaveFocus();

    fireEvent.keyDown(list, { key: 'End' });
    expect(folderBtns[2]).toHaveFocus();

    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(folderBtns[1]).toHaveFocus();

    fireEvent.keyDown(list, { key: 'Home' });
    expect(folderBtns[0]).toHaveFocus();
  });

  it('焦点移出容器（focusout 到外部控件）时自动关闭面板', () => {
    const entries = [makeRecent(1)];
    render(<SourceRow {...baseProps({ recentFolders: entries })} />);

    const trigger = screen.getByRole('button', { name: '最近文件夹' });
    fireEvent.click(trigger);
    const popover = screen.getByTestId('recent-folders-popover');
    const firstBtn = within(popover).getAllByRole('button')[0];
    const outsideBtn = screen.getByRole('button', { name: '设置' });

    fireEvent.focusOut(firstBtn, { relatedTarget: outsideBtn });
    expect(screen.queryByTestId('recent-folders-popover')).toBeNull();
  });

  it('移除条目后焦点交接给下一项、末项交接给上一项、清空后归还触发按钮', () => {
    function StatefulRow() {
      const [items, setItems] = useState([makeRecent(1), makeRecent(2), makeRecent(3)]);
      return (
        <SourceRow
          {...baseProps({
            recentFolders: items,
            onRemoveRecentFolder: (target) =>
              setItems((prev) => prev.filter((x) => x.jpgFolder !== target.jpgFolder)),
            onClearRecentFolders: () => setItems([]),
          })}
        />
      );
    }

    render(<StatefulRow />);
    const trigger = screen.getByRole('button', { name: '最近文件夹' });
    fireEvent.click(trigger);

    // 移除第 1 项 -> 焦点落到原第 2 项（现第 1 项 Set_2）
    fireEvent.click(screen.getByRole('button', { name: '从最近文件夹移除 Set_1' }));
    let listItems = within(screen.getByTestId('recent-folders-popover')).getAllByRole('listitem');
    expect(within(listItems[0]).getAllByRole('button')[0]).toHaveFocus();
    expect(listItems[0]).toHaveTextContent('Set_2');

    // 移除最后一项 Set_3 -> 焦点落到前一项 Set_2
    fireEvent.click(screen.getByRole('button', { name: '从最近文件夹移除 Set_3' }));
    listItems = within(screen.getByTestId('recent-folders-popover')).getAllByRole('listitem');
    expect(listItems).toHaveLength(1);
    expect(within(listItems[0]).getAllByRole('button')[0]).toHaveFocus();

    // 移除唯一剩余项 Set_2 -> 焦点归还触发按钮
    fireEvent.click(screen.getByRole('button', { name: '从最近文件夹移除 Set_2' }));
    expect(trigger).toHaveFocus();
  });

  it('点击「清空记录」后关闭面板并把焦点归还触发按钮', () => {
    const onClear = vi.fn();
    render(
      <SourceRow
        {...baseProps({
          recentFolders: [makeRecent(1)],
          onClearRecentFolders: onClear,
        })}
      />,
    );

    const trigger = screen.getByRole('button', { name: '最近文件夹' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '清空记录' }));

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('recent-folders-popover')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
