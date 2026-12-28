/**
 * SH-01（issue #32）：色标的鼠标入口。
 *
 * 色标此前只有 6/7/8/9 与 Shift+6 两条键盘路径（issue #61 后只剩左手
 * `Shift+1…5`），组件层 `git grep "onLabel:"` 无任何命中
 * （mouse-only 用户无法设置色标）。本用例锁住共享色点组件：
 * 点击色点 = 把该色标交给宿主（切换/取消的语义由宿主实现），且当前色标
 * 必须通过 `aria-pressed` 可感知。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LabelDots } from './LabelDots';
import { ShortcutPresetProvider } from '../contexts/ShortcutPresetContext';

describe('LabelDots —— 色点鼠标入口（SH-01）', () => {
  it('渲染五个色点，点击红点把 Red 交给宿主', () => {
    const onSelect = vi.fn();
    render(<LabelDots label="" onSelect={onSelect} />);

    // 五个色点一个都不能少（紫色同样要有鼠标入口，不能只靠 Shift+5）。
    expect(screen.getAllByRole('button')).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: '红色标（快捷 Shift+1）' }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('Red');
  });

  it('当前色标通过 aria-pressed 暴露，其余为 false', () => {
    render(<LabelDots label="Green" onSelect={vi.fn()} />);

    expect(screen.getByRole('button', { name: '绿色标（快捷 Shift+3）' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: '红色标（快捷 Shift+1）' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('紫色色点的提示带上 Shift+5，避免「有紫色但不知道怎么按」', () => {
    render(<LabelDots label="" onSelect={vi.fn()} />);

    const purple = screen.getByRole('button', { name: '紫色标（快捷 Shift+5）' });
    expect(purple.getAttribute('title')).toBe('紫色标（快捷 Shift+5）');
  });

  it('多窗格场景用 scopeName 区分按钮的可访问名（双图左右各有一组）', () => {
    const onSelect = vi.fn();
    render(<LabelDots label="" onSelect={onSelect} scopeName="g1" />);

    fireEvent.click(screen.getByRole('button', { name: 'g1：蓝色标（快捷 Shift+4）' }));

    expect(onSelect).toHaveBeenCalledWith('Blue');
  });

  it('当前色标为空或后端未知值时，没有任何色点处于按下态', () => {
    render(<LabelDots label="None" onSelect={vi.fn()} />);

    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAttribute('aria-pressed', 'false');
    }
  });

  /**
   * 防 issue #100 复发：选中白环（ring-*）按按钮盒绘制，按钮是 tap-target
   * 24px，内部色点只有 12px。若按钮没有 flex 双向居中，`min-width/height`
   * 多出的 4px 全落在内容一侧，色点中心相对环中心偏 2px（截图里红点偏左上）。
   * jsdom 无真实布局，这里锁住「按钮带居中契约」的类名，而不是用
   * getBoundingClientRect 做脆弱断言。
   */
  it('色点按钮带 flex 居中契约，选中白环与色点同心（issue #100）', () => {
    render(<LabelDots label="Red" onSelect={vi.fn()} />);

    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(5);
    for (const button of buttons) {
      expect(button.className).toContain('inline-flex');
      expect(button.className).toContain('items-center');
      expect(button.className).toContain('justify-center');
    }

    // 选中态白环仍挂在按钮盒子上（修复不得改点击 / aria 契约，也不得删环）。
    expect(screen.getByRole('button', { name: '红色标（快捷 Shift+1）' }).className).toContain(
      'ring-2 ring-white/80',
    );
  });

  it('Lightroom Classic 预设下色点提示切换为 6/7/8/9 与紫色 Shift+5', () => {
    render(
      <ShortcutPresetProvider preset="lightroom_classic">
        <LabelDots label="" onSelect={vi.fn()} />
      </ShortcutPresetProvider>,
    );

    expect(screen.getByRole('button', { name: '红色标（快捷 6）' })).toHaveAttribute(
      'title',
      '红色标（快捷 6）',
    );
    expect(screen.getByRole('button', { name: '黄色标（快捷 7）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '绿色标（快捷 8）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '蓝色标（快捷 9）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '紫色标（快捷 Shift+5）' })).toBeInTheDocument();
  });
});
