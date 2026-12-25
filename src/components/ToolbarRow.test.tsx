/**
 * issue #32 / SH-13：导出键位必须有持久提示。
 *
 * 此前 `Ctrl+E` 只写在帮助弹窗里，工具栏导出按钮的 `title` 是纯文案，
 * 鼠标用户无从得知；`aria-keyshortcuts` 让读屏在聚焦时直接播报。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToolbarRow } from './ToolbarRow';

function renderToolbar(
  extra?: Partial<React.ComponentProps<typeof ToolbarRow>>,
) {
  render(
    <ToolbarRow
      filterMode="all"
      onFilterChange={vi.fn()}
      sortOrder="time_filename"
      onSortChange={vi.fn()}
      viewMode="single"
      onViewModeChange={vi.fn()}
      onOpenExportModal={vi.fn()}
      tonalPanelVisible={false}
      {...extra}
    />,
  );
}

describe('issue #32 / SH-13 —— 导出按钮的键位可达性', () => {
  it('导出按钮同时给出 aria-keyshortcuts 与 title 键位', () => {
    renderToolbar();

    const button = screen.getByRole('button', { name: '批量挑选导出照片' });
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Control+E');
    expect(button.getAttribute('title')).toContain('Ctrl+E');
  });
});

describe('清理淘汰工具栏按钮', () => {
  it('淘汰数为 0 时按钮禁用并显示 0 计数徽章', () => {
    renderToolbar({ rejectedCount: 0, onOpenCleanupModal: vi.fn() });

    const button = screen.getByRole('button', { name: /清理淘汰/ });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Control+Backspace');
    expect(button).toHaveTextContent('清理淘汰');
    expect(button).toHaveTextContent('0');
  });

  it('淘汰数大于 0 时启用按钮、显示实时徽章并在点击时触发回调', async () => {
    const user = userEvent.setup();
    const onOpenCleanupModal = vi.fn();
    renderToolbar({ rejectedCount: 18, onOpenCleanupModal });

    const button = screen.getByRole('button', { name: /清理淘汰/ });
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent('18');
    await user.click(button);
    expect(onOpenCleanupModal).toHaveBeenCalledTimes(1);
  });
});
