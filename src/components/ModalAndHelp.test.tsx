/**
 * UX-17 模态滚动锁 / UX-18 快捷键帮助搜索。
 */
import { useRef } from 'react';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { Modal, MODAL_EXIT_MS } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { UpdateDialog } from './UpdateDialog';
import { ShortcutHelpModal, matchesShortcut } from './ShortcutHelpModal';
import { MOUSE_SHORTCUTS, SHORTCUT_GROUPS } from '../utils/shortcutCatalog';

describe('UX-17 —— 模态打开时锁滚动', () => {
  it('打开后 documentElement.overflow 为 hidden，关闭后恢复原值', () => {
    const { rerender } = render(
      <Modal isOpen={false} onClose={() => {}} title="t">
        body
      </Modal>,
    );
    const before = document.documentElement.style.overflow;

    rerender(
      <Modal isOpen onClose={() => {}} title="t">
        body
      </Modal>,
    );
    expect(document.documentElement.style.overflow).toBe('hidden');

    rerender(
      <Modal isOpen={false} onClose={() => {}} title="t">
        body
      </Modal>,
    );
    expect(document.documentElement.style.overflow).toBe(before);
  });

  it('嵌套模态：内层关闭后外层仍保持锁定', () => {
    function Two({ outer, inner }: { outer: boolean; inner: boolean }) {
      return (
        <>
          <Modal isOpen={outer} onClose={() => {}} title="outer">
            <Modal isOpen={inner} onClose={() => {}} title="inner">
              x
            </Modal>
          </Modal>
        </>
      );
    }
    const { rerender } = render(<Two outer inner />);
    expect(document.documentElement.style.overflow).toBe('hidden');

    rerender(<Two outer inner={false} />);
    expect(document.documentElement.style.overflow).toBe('hidden');

    rerender(<Two outer={false} inner={false} />);
    expect(document.documentElement.style.overflow).not.toBe('hidden');
  });
});

describe('UX-18 —— 快捷键帮助可搜索', () => {
  it('matchesShortcut：中文按 label、键位按 keys，大小写与空格不敏感', () => {
    expect(matchesShortcut('星级', { keys: '1 ~ 5', label: '打 1-5 星' })).toBe(false);
    expect(matchesShortcut('打', { keys: '1 ~ 5', label: '打 1-5 星' })).toBe(true);
    expect(matchesShortcut('ctrl', { keys: 'Ctrl/⌘ + Z', label: '撤销' })).toBe(true);
    expect(matchesShortcut('', { keys: 'X', label: '淘汰' })).toBe(true);
  });

  it('输入「撤销」后只显示相关条目', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索快捷键'), { target: { value: '撤销' } });
    expect(screen.getByText(/撤销上一步/)).toBeTruthy();
    expect(screen.queryByText('在 Photoshop / 默认程序中打开')).toBeNull();
  });

  it('无匹配时给出明确空状态，而不是一片空白', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索快捷键'), {
      target: { value: 'zzzz-not-a-key' },
    });
    expect(screen.getByText(/没有匹配/)).toBeTruthy();
  });

  it('匹配数量被播报（role=status）', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);
    const live = screen
      .getAllByRole('status')
      .find((el) => /共 \d+ 项|匹配 \d+ 项/.test(el.textContent ?? ''));
    expect(live).toBeTruthy();
  });

  it('关闭再重新打开时清空上次的搜索词', () => {
    const { rerender } = render(<ShortcutHelpModal isOpen onClose={() => {}} />);
    const input = screen.getByLabelText('搜索快捷键') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '撤销' } });
    expect(input.value).toBe('撤销');

    rerender(<ShortcutHelpModal isOpen={false} onClose={() => {}} />);
    rerender(<ShortcutHelpModal isOpen onClose={() => {}} />);

    expect((screen.getByLabelText('搜索快捷键') as HTMLInputElement).value).toBe('');
  });

  it('仅命中键盘条目时隐藏空的「鼠标」分组标题', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);
    expect(screen.getByRole('heading', { name: '鼠标' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('搜索快捷键'), { target: { value: '撤销' } });
    expect(screen.getByText(/撤销上一步/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '鼠标' })).toBeNull();
  });
});

/**
 * issue #61：帮助清单必须与「只保留左手键」的 catalog 同源。
 *
 * 锁两件事：条目总数（从 catalog 计算，防止增删后忘改文案）与关键键位文案
 * （防止再出现「帮助写 P、实际按 F」或右手旧键回流）。
 */
describe('issue #61 —— 帮助弹窗锁住左手键文案', () => {
  it('条目总数与 catalog 一致，且只列左手路径', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);

    const total =
      SHORTCUT_GROUPS.reduce((sum, group) => sum + group.items.length, 0) +
      MOUSE_SHORTCUTS.length;
    expect(screen.getByText(`共 ${total} 项`)).toBeTruthy();

    for (const keys of [
      'F', // 保留
      'R', // 清除
      'Shift + 1 ~ 5', // 色标
      'T', // 前后对照
      'V（按住）', // 按住看原片
      'W', // 外部打开
      'G', // 镜头元数据
      'Q', // 钉左图（issue #89：与 B 拆条）
      'Shift + Q', // 钉右图
      'B', // 切换基准（有基准则取消，否则钉左）
      'F1', // 帮助
    ]) {
      expect(screen.getByText(keys)).toBeTruthy();
    }

    for (const legacy of [
      'F / P',
      'R / 0 / U',
      'T / Y',
      'V / \\（按住）',
      '6 / 7 / 8 / 9',
      'Shift + 6',
      '[ 或 B',
      '] 或 空格',
      'Q / B', // issue #89：钉左与切换基准不得再并成一条
    ]) {
      expect(screen.queryByText(legacy)).toBeNull();
    }
  });
});

/**
 * issue #32 / SH-10：帮助必须覆盖「已实现但此前没写进文档」的三类入口。
 *
 * 判定历史：Home/End/PgUp/PgDn 的实现已随 #61 删除，故不再属于缺口；
 * 真正的缺口是宫格 `Ctrl+A`、`Esc` 与 `Ctrl/Shift+点击` 多选，以及
 * 宫格内 `↑ / ↓` 跨行。缺一条就说明帮助又落后于实现了。
 */
describe('issue #32 / SH-10 —— 帮助补齐宫格与 Esc 键位', () => {
  it('宫格全选 / Esc / 跨行 / 鼠标多选都能在帮助里查到', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);

    for (const keys of [
      'Ctrl/⌘ + A', // 宫格全选
      'Esc', // 关弹窗 / 面板 / 清空宫格搜索
      '↑ / ↓', // 宫格跨行
      'Shift + ↑ / ↓', // issue #79：宫格按行连选
      'Shift + A / D', // issue #79：宫格逐张连选
      'Ctrl / Shift + 点击', // 宫格多选 / 范围选
    ]) {
      expect(screen.getByText(keys)).toBeTruthy();
    }
  });
});

/**
 * issue #80 / SH-07 + SH-08：同字母双语义必须在帮助里并列可查。
 *
 * 不重排键位的代价是文案必须自己把边界讲清楚：裸 `Z` 不是撤销、裸 `E`
 * 不是导出、重做的三键 chord 有状态栏按钮兜底。少一条指向，用户就只能
 * 靠试错来分辨同字母的两种语义。
 */
describe('issue #80 —— 帮助里显式并列 Z / E 的修饰键边界', () => {
  it('裸 Z / 裸 E / 重做兜底都能在帮助里查到', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} />);

    // `undo` 与 `zoom-1to1` 两条都要点到「裸 Z」，保证是互指而不是单向解释。
    expect(screen.getAllByText(/裸 Z/).length).toBeGreaterThanOrEqual(2);
    // `tone` 与 `batch-export` 两条都要点到「批量导出」，同样互指。
    expect(screen.getAllByText(/批量导出/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/裸 E 是调色面板/)).toBeTruthy();
    // SH-07：重做三键 chord 的鼠标兜底写进帮助。
    expect(screen.getByText(/状态栏「重做」/)).toBeTruthy();
  });

  it('Lightroom Classic 预设下帮助弹窗显示对应键位与方案徽章', () => {
    render(<ShortcutHelpModal isOpen onClose={() => {}} shortcutPreset="lightroom_classic" />);

    expect(screen.getByText('Lightroom Classic 兼容')).toBeTruthy();
    for (const keys of ['← / A', '→ / D', 'P', 'U / 0 / R', '6 ~ 9', '\\（按住）', '/ 或 Ctrl/⌘ + F', '?']) {
      expect(screen.getByText(keys)).toBeTruthy();
    }
  });
});

describe('ShortcutHelpModal —— F1/? 关闭、方案切换器与双标签页', () => {
  it('F1 在焦点位于搜索输入框内时也能关闭帮助弹窗', () => {
    const onClose = vi.fn();
    render(<ShortcutHelpModal isOpen onClose={onClose} shortcutPreset="left_hand" />);

    const input = screen.getByLabelText('搜索快捷键');
    input.focus();
    expect(input).toHaveFocus();

    fireEvent.keyDown(input, { key: 'F1' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lightroom_classic 预设下 ? 在搜索框外关闭帮助弹窗，在搜索框内不阻断输入；left_hand 预设下 ? 不关闭', () => {
    const onCloseLr = vi.fn();
    const { unmount } = render(
      <ShortcutHelpModal isOpen onClose={onCloseLr} shortcutPreset="lightroom_classic" />,
    );

    const input = screen.getByLabelText('搜索快捷键');
    input.focus();
    fireEvent.keyDown(input, { key: '?' });
    expect(onCloseLr).not.toHaveBeenCalled();

    const okBtn = screen.getByRole('button', { name: '知道了' });
    okBtn.focus();
    fireEvent.keyDown(okBtn, { key: '?' });
    expect(onCloseLr).toHaveBeenCalledTimes(1);
    unmount();

    const onCloseLeft = vi.fn();
    render(<ShortcutHelpModal isOpen onClose={onCloseLeft} shortcutPreset="left_hand" />);
    const okBtnLeft = screen.getByRole('button', { name: '知道了' });
    okBtnLeft.focus();
    fireEvent.keyDown(okBtnLeft, { key: '?' });
    expect(onCloseLeft).not.toHaveBeenCalled();
  });

  it('当上方叠加了其他模态框时，F1 与 ? 不会关闭下层的帮助弹窗', () => {
    const onCloseHelp = vi.fn();
    render(
      <>
        <ShortcutHelpModal isOpen onClose={onCloseHelp} shortcutPreset="lightroom_classic" />
        <Modal isOpen onClose={vi.fn()} title="顶层确认">
          <button type="button">顶层按钮</button>
        </Modal>
      </>,
    );

    const topBtn = screen.getByRole('button', { name: '顶层按钮' });
    topBtn.focus();
    fireEvent.keyDown(topBtn, { key: 'F1' });
    fireEvent.keyDown(topBtn, { key: '?' });
    expect(onCloseHelp).not.toHaveBeenCalled();
  });

  it('方案分段切换器展示当前选中态并在点击时回调 onShortcutPresetChange', () => {
    const onPresetChange = vi.fn();
    render(
      <ShortcutHelpModal
        isOpen
        onClose={vi.fn()}
        shortcutPreset="left_hand"
        onShortcutPresetChange={onPresetChange}
      />,
    );

    const leftBtn = screen.getByRole('button', { name: '左手单手方案' });
    const lrBtn = screen.getByRole('button', { name: 'Lightroom Classic 兼容' });
    expect(leftBtn).toHaveAttribute('aria-pressed', 'true');
    expect(lrBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(lrBtn);
    expect(onPresetChange).toHaveBeenCalledWith('lightroom_classic');
  });

  it('默认展示「快捷键」标签页，支持鼠标与方向键切换到含 15 项的「筛选语法」标签页，并显示搜索匹配计数', () => {
    render(<ShortcutHelpModal isOpen onClose={vi.fn()} />);

    const shortcutsTab = screen.getByRole('tab', { name: /快捷键/ });
    const syntaxTab = screen.getByRole('tab', { name: /筛选语法/ });
    expect(shortcutsTab).toHaveAttribute('aria-selected', 'true');
    expect(syntaxTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText('rating>=3')).toBeNull();

    // Keyboard ArrowRight switches to 筛选语法
    shortcutsTab.focus();
    fireEvent.keyDown(shortcutsTab, { key: 'ArrowRight' });
    expect(syntaxTab).toHaveAttribute('aria-selected', 'true');
    expect(syntaxTab).toHaveFocus();
    expect(screen.getByText('共 15 项')).toBeTruthy();
    expect(screen.getByText('rating>=3')).toBeTruthy();

    // Search shows per-tab match counts
    fireEvent.change(screen.getByLabelText('搜索快捷键'), { target: { value: 'rating>=3' } });
    expect(shortcutsTab).toHaveTextContent('0');
    expect(syntaxTab).toHaveTextContent('1');
    expect(screen.getByText('匹配 1 项')).toBeTruthy();

    // ArrowLeft switches back to 快捷键 and shows cross-tab hint
    syntaxTab.focus();
    fireEvent.keyDown(syntaxTab, { key: 'ArrowLeft' });
    expect(shortcutsTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/筛选语法标签页有 1 项匹配/)).toBeTruthy();
  });
});

/**
 * issue #18 · PB-12（本 issue #41 落地）：模态进场 / 退场 presence。
 *
 * 三态时序：`关 → 面板标 data-exiting 仍挂载 → 推进 MODAL_EXIT_MS 后卸载`。
 * 硬约束：退场窗口有界（定时器卸载、卸载即清理），且不能阻塞 Esc/关闭 ——
 * 退场期间再按 Esc 或再点 X 都不得重复触发 onClose。
 *
 * jsdom 不跑 CSS 过渡，这里只钉结构与时序；scrim + scale 的顺滑度与 Esc 体感
 * 由真机回签。
 */
describe('issue #41 —— 模态 presence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 退场时 role/aria-modal 已摘掉（否则全局快捷键守卫会继续认为模态开着），
  // 所以稳定锚点是 data-modal-panel 而不是 role。
  const panel = () => document.querySelector('[data-modal-panel="true"]') as HTMLElement | null;
  /** 全局快捷键守卫的判定口径（`useKeyboardShortcuts.ts:135` 同款选择器）。 */
  const openModalGuard = () => document.querySelector('[role="dialog"][aria-modal="true"]');

  /**
   * 临时把 `prefers-reduced-motion` 置为真。
   * `setup.ts:307` 用 `writable: true` 但没有 `configurable`，所以这里**只能赋值**
   * （`defineProperty` 会抛 Cannot redefine property），也不能用 `vi.spyOn`。
   * 赋值后再读一次确认真的生效，避免「没覆盖上还假装绿」。
   */
  const withReducedMotion = (fn: () => void) => {
    const prev = window.matchMedia;
    const stub = (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
    (window as unknown as Record<string, unknown>).matchMedia = stub;
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      throw new Error('本环境无法覆盖 matchMedia，reduced-motion 用例不能假装通过');
    }
    try {
      fn();
    } finally {
      (window as unknown as Record<string, unknown>).matchMedia = prev;
    }
  };

  const renderModal = (isOpen: boolean, onClose: () => void = () => {}) => {
    const view = render(
      <Modal isOpen={isOpen} onClose={onClose} title="t">
        body
      </Modal>,
    );
    const rerenderModal = (next: boolean) =>
      view.rerender(
        <Modal isOpen={next} onClose={onClose} title="t">
          body
        </Modal>,
      );
    return { ...view, rerenderModal };
  };

  it('关闭后面板仍挂载并标 data-exiting，推进 MODAL_EXIT_MS 才卸载', () => {
    const { rerenderModal } = renderModal(true);
    expect(panel()).not.toBeNull();
    expect(panel()!.getAttribute('data-exiting')).toBeNull();
    expect(openModalGuard()).not.toBeNull();

    rerenderModal(false);

    // 同一个 tick：面板必须还在，并进入退场态
    expect(panel()).not.toBeNull();
    expect(panel()!.getAttribute('data-exiting')).toBe('true');

    // 关键：退场窗口内不能还被当成「模态开着」—— 否则关窗后 150ms 内
    // 单键快捷键会被 useKeyboardShortcuts 吞掉（App.undo / App.album 回归用例盯着）
    expect(openModalGuard()).toBeNull();

    act(() => {
      vi.advanceTimersByTime(MODAL_EXIT_MS - 1);
    });
    expect(panel()).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(panel()).toBeNull();
  });

  it('退场窗口内再按 Esc 不会重复触发 onClose（不叠加）', () => {
    const onClose = vi.fn();
    const { rerenderModal } = renderModal(true, onClose);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerenderModal(false);
    expect(panel()!.getAttribute('data-exiting')).toBe('true');

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(MODAL_EXIT_MS);
    });
    expect(panel()).toBeNull();
  });

  it('退场窗口内连点关闭按钮只关一次', () => {
    const onClose = vi.fn();
    const { rerenderModal } = renderModal(true, onClose);

    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerenderModal(false);
    // 退场期间按钮仍在 DOM（用户手快会点到第二下）
    const closeBtn = document.querySelector('[data-modal-close="true"]') as HTMLElement;
    expect(closeBtn).not.toBeNull();
    fireEvent.click(closeBtn);
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('退场中快速重开：取消退场，面板留在 DOM 且回到在场态', () => {
    const { rerenderModal } = renderModal(true);
    rerenderModal(false);
    expect(panel()!.getAttribute('data-exiting')).toBe('true');

    rerenderModal(true);
    expect(panel()!.getAttribute('data-exiting')).toBeNull();
    // 重开重新走进场帧：一格之后回到 opacity-100
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect((panel()!.parentElement as HTMLElement).className).toContain('opacity-100');

    act(() => {
      vi.advanceTimersByTime(MODAL_EXIT_MS * 2);
    });
    expect(panel()).not.toBeNull();
  });

  it('卸载时清理退场计时器：推进计时器不再有副作用', () => {
    const { rerenderModal, unmount } = renderModal(true);
    rerenderModal(false);
    // 卸载前至少挂着这一个退场计时器（跑在不同 pool 下可能另有环境自带占用，
    // 所以用「相对减少」而不是绝对值 0 来断言）
    const pendingBefore = vi.getTimerCount();
    expect(pendingBefore).toBeGreaterThan(0);
    unmount();

    expect(vi.getTimerCount()).toBe(pendingBefore - 1);
    expect(() =>
      act(() => {
        vi.advanceTimersByTime(MODAL_EXIT_MS * 5);
      }),
    ).not.toThrow();
  });

  it('进场有过渡：首帧 opacity-0 / scale-95，下一拍切到 opacity-100 / scale-100', () => {
    renderModal(true);
    const root = panel()!.parentElement as HTMLElement;
    expect(root.className).toContain('transition-opacity');
    expect(root.className).toContain('opacity-0');
    expect(panel()!.className).toContain('scale-95');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(root.className).toContain('opacity-100');
    expect(panel()!.className).toContain('scale-100');
  });

  it('prefers-reduced-motion 下跳过进场/退场，关闭立即卸载', () => {
    withReducedMotion(() => {
      const { rerenderModal } = renderModal(true);
      rerenderModal(false);
      expect(panel()).toBeNull();
    });
  });
});

describe('Modal —— 初始焦点、Tab 陷阱与焦点还原', () => {
  const originalOffsetParent = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetParent',
  );

  beforeEach(() => {
    // jsdom 无布局引擎，offsetParent 默认恒为 null；按非 display:none 返回可见锚点，
    // 让 Tab 陷阱的可见性过滤与真实浏览器一致。
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get() {
        return (this as HTMLElement).style.display === 'none' ? null : document.body;
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalOffsetParent) {
      Object.defineProperty(HTMLElement.prototype, 'offsetParent', originalOffsetParent);
    } else {
      delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent;
    }
  });

  it('从 isOpen=false 切到 true 时聚焦 body 内首个可聚焦控件（跳过右上角关闭按钮）', () => {
    const view = render(
      <>
        <button type="button">触发按钮</button>
        <Modal
          isOpen={false}
          onClose={() => {}}
          title="测试弹窗"
          footer={<button type="button">确定</button>}
        >
          <input aria-label="首个输入" />
          <button type="button">正文按钮</button>
        </Modal>
      </>,
    );

    const trigger = screen.getByRole('button', { name: '触发按钮' });
    trigger.focus();
    expect(trigger).toHaveFocus();

    view.rerender(
      <>
        <button type="button">触发按钮</button>
        <Modal
          isOpen
          onClose={() => {}}
          title="测试弹窗"
          footer={<button type="button">确定</button>}
        >
          <input aria-label="首个输入" />
          <button type="button">正文按钮</button>
        </Modal>
      </>,
    );

    expect(screen.getByLabelText('首个输入')).toHaveFocus();
    expect(screen.getByRole('button', { name: '关闭弹窗' })).not.toHaveFocus();
  });

  it('从 isOpen=false 切到 true 时优先聚焦 initialFocusRef（含 UpdateDialog 的 laterRef）', () => {
    function CustomModal({ isOpen }: { isOpen: boolean }) {
      const targetRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button type="button">打开自定义</button>
          <Modal
            isOpen={isOpen}
            onClose={() => {}}
            title="自定义焦点"
            initialFocusRef={targetRef}
            footer={
              <button ref={targetRef} type="button">
                指定焦点按钮
              </button>
            }
          >
            <input aria-label="正文输入" />
          </Modal>
        </>
      );
    }

    const customView = render(<CustomModal isOpen={false} />);
    screen.getByRole('button', { name: '打开自定义' }).focus();
    customView.rerender(<CustomModal isOpen />);
    expect(screen.getByRole('button', { name: '指定焦点按钮' })).toHaveFocus();
    customView.unmount();

    const updateProps = {
      version: '2.0.21',
      body: '更新日志',
      phase: 'idle' as const,
      progressText: '',
      error: null,
      skipChecked: false,
      onSkipCheckedChange: vi.fn(),
      onInstall: vi.fn(),
      onLater: vi.fn(),
      onClose: vi.fn(),
      onRetry: vi.fn(),
      onOpenReleasePage: vi.fn(),
    };
    const updateView = render(
      <>
        <button type="button">检查更新</button>
        <UpdateDialog isOpen={false} {...updateProps} />
      </>,
    );
    const updateTrigger = screen.getByRole('button', { name: '检查更新' });
    updateTrigger.focus();

    updateView.rerender(
      <>
        <button type="button">检查更新</button>
        <UpdateDialog isOpen {...updateProps} />
      </>,
    );

    expect(screen.getByRole('button', { name: '本次暂不更新' })).toHaveFocus();
    expect(screen.getByRole('checkbox')).not.toHaveFocus();
    expect(updateTrigger).not.toHaveFocus();
  });

  it('退场窗口内快速重开时重新把焦点移入弹窗', () => {
    vi.useFakeTimers();
    const renderTree = (isOpen: boolean) => (
      <>
        <button type="button">触发按钮</button>
        <Modal isOpen={isOpen} onClose={() => {}} title="重开测试">
          <input aria-label="弹窗输入" />
        </Modal>
      </>
    );

    const view = render(renderTree(false));
    const trigger = screen.getByRole('button', { name: '触发按钮' });
    trigger.focus();

    view.rerender(renderTree(true));
    expect(screen.getByLabelText('弹窗输入')).toHaveFocus();

    // 关闭后焦点立即还给触发按钮，同时面板处于 150ms 退场窗口内
    view.rerender(renderTree(false));
    expect(trigger).toHaveFocus();

    // 在退场定时器到期前重开，焦点应再次进入弹窗
    view.rerender(renderTree(true));
    expect(screen.getByLabelText('弹窗输入')).toHaveFocus();
  });

  it('正向 Tab 与反向 Shift+Tab 在弹窗内循环，且能从面板外把焦点拉回弹窗', () => {
    render(
      <>
        <button type="button">背景按钮</button>
        <Modal
          isOpen
          onClose={() => {}}
          title="Tab 陷阱"
          footer={<button type="button">尾按钮</button>}
        >
          <input aria-label="中间输入" />
        </Modal>
      </>,
    );

    const outside = screen.getByRole('button', { name: '背景按钮' });
    const closeBtn = screen.getByRole('button', { name: '关闭弹窗' });
    const lastBtn = screen.getByRole('button', { name: '尾按钮' });
    const panel = document.querySelector('[data-modal-panel="true"]') as HTMLElement;

    // 末尾正向 Tab -> 绕回首个可聚焦控件（关闭按钮）
    lastBtn.focus();
    const wrapForward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    window.dispatchEvent(wrapForward);
    expect(wrapForward.defaultPrevented).toBe(true);
    expect(closeBtn).toHaveFocus();

    // 首位反向 Shift+Tab -> 绕回末尾按钮
    const wrapBackward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(wrapBackward);
    expect(wrapBackward.defaultPrevented).toBe(true);
    expect(lastBtn).toHaveFocus();

    // 焦点落在面板自身时，反向 Shift+Tab -> 拉到末尾按钮而非逃出面板
    panel.focus();
    const fromPanelBackward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(fromPanelBackward);
    expect(fromPanelBackward.defaultPrevented).toBe(true);
    expect(lastBtn).toHaveFocus();

    // 焦点在面板外时，正向 Tab -> 拉回首个控件
    outside.focus();
    expect(outside).toHaveFocus();
    const recaptureForward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(recaptureForward);
    expect(recaptureForward.defaultPrevented).toBe(true);
    expect(closeBtn).toHaveFocus();

    // 焦点在面板外时，反向 Shift+Tab -> 拉回末尾控件
    outside.focus();
    const recaptureBackward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(recaptureBackward);
    expect(recaptureBackward.defaultPrevented).toBe(true);
    expect(lastBtn).toHaveFocus();
  });

  it('忙碌态无可用控件时（ConfirmDialog / UpdateDialog），Tab 与 Shift+Tab 阻止默认并停留在面板上', () => {
    const confirmView = render(
      <>
        <button type="button">背景触发</button>
        <ConfirmDialog
          isOpen={false}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          title="执行中"
          message="请稍候"
          busy
          busyLabel="处理中…"
        />
      </>,
    );

    const trigger = screen.getByRole('button', { name: '背景触发' });
    trigger.focus();

    confirmView.rerender(
      <>
        <button type="button">背景触发</button>
        <ConfirmDialog
          isOpen
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          title="执行中"
          message="请稍候"
          busy
          busyLabel="处理中…"
        />
      </>,
    );

    const confirmPanel = document.querySelector('[data-modal-panel="true"]') as HTMLElement;
    expect(confirmPanel).toHaveFocus();

    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    window.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(confirmPanel).toHaveFocus();

    const shiftTabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(confirmPanel).toHaveFocus();

    confirmView.unmount();

    const updateView = render(
      <>
        <button type="button">背景更新</button>
        <UpdateDialog
          isOpen
          version="2.0.21"
          body="更新说明"
          phase="downloading"
          progressText="正在下载 50%"
          progressPercent={50}
          error={null}
          skipChecked={false}
          onSkipCheckedChange={vi.fn()}
          onInstall={vi.fn()}
          onLater={vi.fn()}
          onClose={vi.fn()}
          onRetry={vi.fn()}
          onOpenReleasePage={vi.fn()}
        />
      </>,
    );

    const updatePanel = document.querySelector('[data-modal-panel="true"]') as HTMLElement;
    expect(updatePanel).toHaveFocus();

    const updateTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    window.dispatchEvent(updateTab);
    expect(updateTab.defaultPrevented).toBe(true);
    expect(updatePanel).toHaveFocus();
    updateView.unmount();
  });

  it('Esc 或关闭后立即恢复触发元素焦点，并撤销全局快捷键守卫', () => {
    const onClose = vi.fn();
    const renderTree = (isOpen: boolean) => (
      <>
        <button type="button">打开设置</button>
        <Modal isOpen={isOpen} onClose={onClose} title="设置">
          <input aria-label="设置项" />
        </Modal>
      </>
    );

    const view = render(renderTree(false));
    const trigger = screen.getByRole('button', { name: '打开设置' });
    trigger.focus();

    view.rerender(renderTree(true));
    expect(screen.getByLabelText('设置项')).toHaveFocus();
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    view.rerender(renderTree(false));
    expect(trigger).toHaveFocus();
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
  });
});
