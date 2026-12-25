/**
 * 视口键盘平移、方向按钮与窗格焦点无障碍护栏（WCAG 2.2 SC 2.1.1 / SC 2.5.7）。
 *
 * 覆盖：
 *  1. `useZoomPan` 与 `useDualZoomPan` 的 `panBy` 夹紧与 `canPan` 派生；
 *  2. 三视口容器可聚焦（`tabIndex={0}`、`role="region"`、`aria-label`、`focus-ring`）；
 *  3. 方向键（80px）、Shift+方向键（240px）、Home 居中（含停惯性）在三视口的行为；
 *  4. 适应态下 `canPan === false`：方向按钮禁用/隐藏，方向键不越界移动图像；
 *  5. 独立模式下通过窗格 `focus` 或 `ViewportZoomBar` 按钮切换 `activePane` 并更新 `aria-pressed`；
 *  6. 降级动效 `prefers-reduced-motion` 下 `panBy` 走 `GESTURE`（无过渡）；
 *  7. 快捷键隔离（子按钮事件不拦截，非平移键不阻止冒泡）与礼貌 `aria-live="polite"` 播报。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { PreviewViewport } from './PreviewViewport';
import { SplitCompareViewport } from './SplitCompareViewport';
import { BeforeAfterViewport } from './BeforeAfterViewport';
import { GESTURE, SETTLE } from '../utils/viewportMotion';
import { PAN_STEP, PAN_STEP_COARSE, canPanPane, canPanPanePair } from '../utils/viewportZoom';
import { jpgFile, makeGroup } from '../test/factories';

function stubPointerCapture() {
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.setPointerCapture = vi.fn();
  proto.releasePointerCapture = vi.fn();
  proto.hasPointerCapture = vi.fn(() => true);
}

function readTransform(el: HTMLElement): { scale: number; x: number; y: number } {
  const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(([\d.]+)\)/.exec(
    el.style.transform || '',
  );
  if (!m) return { scale: 1, x: 0, y: 0 };
  return { x: parseFloat(m[1]), y: parseFloat(m[2]), scale: parseFloat(m[3]) };
}

function setReducedMotion(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
}

const GROUP_A = makeGroup('a', { jpg: jpgFile('a', 'D:/shoot') });
const GROUP_B = makeGroup('b', { jpg: jpgFile('b', 'D:/shoot') });

beforeEach(() => {
  stubPointerCapture();
  setReducedMotion(false);
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
    configurable: true,
    get: () => 0,
  });
});

describe('viewportZoom —— canPanPane / canPanPanePair', () => {
  const makeBox = (w: number, h: number) =>
    ({ clientWidth: w, clientHeight: h, offsetWidth: w, offsetHeight: h }) as unknown as HTMLElement;

  it('适应态或缩小时恒为 false；放大超出容器时为 true，未超出时为 false', () => {
    const pane = makeBox(1000, 800);
    const img = makeBox(1000, 800);
    const smallImg = makeBox(400, 300);

    expect(canPanPane(pane, img, 1)).toBe(false);
    expect(canPanPane(pane, img, 0.8)).toBe(false);
    expect(canPanPane(pane, img, 1.0004)).toBe(false);
    expect(canPanPane(pane, img, 2)).toBe(true);
    // 400*2 = 800 <= 1000 且 300*2 = 600 <= 800，未超出容器不可平移
    expect(canPanPane(pane, smallImg, 2)).toBe(false);
  });

  it('双栏公共边界：任一栏未超出时为 false，两栏均超出时为 true', () => {
    const pane = makeBox(1000, 800);
    const img = makeBox(1000, 800);
    const smallImg = makeBox(400, 300);

    expect(canPanPanePair(pane, img, 1, pane, img, 2)).toBe(false);
    expect(canPanPanePair(pane, img, 2, pane, smallImg, 2)).toBe(false);
    expect(canPanPanePair(pane, img, 2, pane, img, 2)).toBe(true);
  });
});

describe('PreviewViewport —— 键盘平移、方向按钮与焦点无障碍', () => {
  function renderPreview(oneToOneRef?: { current: () => void }) {
    const { container } = render(
      <PreviewViewport
        group={GROUP_A}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        oneToOneRef={oneToOneRef}
      />,
    );
    const img = screen.getByAltText(GROUP_A.baseName) as HTMLImageElement;
    const host = img.parentElement as HTMLElement;
    return { container, img, host };
  }

  it('视口容器可聚焦且带 region 角色、描述性 aria-label 与 focus-ring；适应态隐藏方向按钮且方向键不移动图像', () => {
    const { host, img } = renderPreview();

    expect(host).toHaveAttribute('tabindex', '0');
    expect(host).toHaveAttribute('role', 'region');
    expect(host.getAttribute('aria-label')).toContain(GROUP_A.baseName);
    expect(host.className).toContain('focus-ring');

    expect(screen.queryByRole('group', { name: '平移照片' })).toBeNull();

    fireEvent.keyDown(host, { key: 'ArrowRight' });
    fireEvent.keyDown(host, { key: 'ArrowDown', shiftKey: true });
    expect(readTransform(img)).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it('放大后方向键 80px、Shift+方向键 240px、严格夹紧，Home 居中且礼貌播报而不播报方向键', () => {
    const { container, host, img } = renderPreview();
    const live = container.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live.textContent).toBe('');

    fireEvent.doubleClick(host); // scale 2.5 → maxPan ±1500 / ±1000
    expect(readTransform(img).scale).toBe(2.5);

    fireEvent.keyDown(host, { key: 'ArrowRight' });
    expect(readTransform(img)).toEqual({ scale: 2.5, x: -PAN_STEP, y: 0 });
    expect(img.style.transition).toBe(SETTLE);
    expect(live.textContent).toBe('');

    fireEvent.keyDown(host, { key: 'ArrowDown', shiftKey: true });
    expect(readTransform(img)).toEqual({ scale: 2.5, x: -PAN_STEP, y: -PAN_STEP_COARSE });
    expect(live.textContent).toBe('');

    // 连续大步向右应严格夹紧在 -1500
    for (let i = 0; i < 10; i++) {
      fireEvent.keyDown(host, { key: 'ArrowRight', shiftKey: true });
    }
    expect(readTransform(img).x).toBe(-1500);

    // Home 居中，保留缩放比例，触发礼貌播报
    fireEvent.keyDown(host, { key: 'Home' });
    expect(readTransform(img)).toEqual({ scale: 2.5, x: 0, y: 0 });
    expect(live.textContent).toBe('已居中照片');
  });

  it('放大后渲染角落方向按钮，单点平移且双击按钮不会触发视口双击复位', () => {
    const { host, img } = renderPreview();
    fireEvent.doubleClick(host);

    const rightBtn = screen.getByRole('button', { name: '向右平移' });
    const upBtn = screen.getByRole('button', { name: '向上平移' });
    fireEvent.click(rightBtn);
    fireEvent.click(upBtn);
    expect(readTransform(img)).toEqual({ scale: 2.5, x: -PAN_STEP, y: PAN_STEP });

    // 连续快速点击触发 doubleClick 不应复位缩放
    fireEvent.doubleClick(rightBtn);
    expect(readTransform(img).scale).toBe(2.5);
  });

  it('prefers-reduced-motion 开启时 panBy 走 GESTURE 无过渡', () => {
    setReducedMotion(true);
    const { host, img } = renderPreview();
    fireEvent.doubleClick(host);

    fireEvent.keyDown(host, { key: 'ArrowLeft' });
    expect(readTransform(img)).toEqual({ scale: 2.5, x: PAN_STEP, y: 0 });
    expect(img.style.transition).toBe(GESTURE);
  });

  it('1:1 模式下键盘平移后通知 leaveOneToOne，再按 Z 重新进 1:1 而非复位', () => {
    const oneToOneRef = { current: () => {} };
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
      configurable: true,
      get: () => 2400,
    });
    const { host, img } = renderPreview(oneToOneRef);

    act(() => oneToOneRef.current()); // 2400 / 1200 = 2x
    expect(readTransform(img).scale).toBe(2);

    fireEvent.keyDown(host, { key: 'ArrowRight' });
    expect(readTransform(img)).toEqual({ scale: 2, x: -PAN_STEP, y: 0 });

    // 已经离开 1:1 模式：再按 Z 应重新进 1:1（归中到 2x），而不是退回适应（1x）
    act(() => oneToOneRef.current());
    expect(readTransform(img)).toEqual({ scale: 2, x: 0, y: 0 });
  });

  it('子按钮上的方向键与非平移快捷键不被视口拦截', () => {
    const { host, img } = renderPreview();
    fireEvent.doubleClick(host);

    const prevBtn = screen.getByRole('button', { name: '上一张照片（快捷键 A）' });
    const childEvent = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    prevBtn.dispatchEvent(childEvent);
    expect(childEvent.defaultPrevented).toBe(false);
    expect(readTransform(img).x).toBe(0);

    const otherKeyEvent = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    host.dispatchEvent(otherKeyEvent);
    expect(otherKeyEvent.defaultPrevented).toBe(false);
  });
});

describe('PreviewViewport —— Home 与 panBy 取消在飞惯性', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('甩动滑行中按 Home 立即居中并停止惯性', () => {
    render(<PreviewViewport group={GROUP_A} onPrev={vi.fn()} onNext={vi.fn()} />);
    const img = screen.getByAltText(GROUP_A.baseName) as HTMLImageElement;
    const host = img.parentElement as HTMLElement;

    fireEvent.doubleClick(host);
    fireEvent.pointerDown(host, { button: 0, clientX: 100, clientY: 400, pointerId: 1 });
    vi.advanceTimersByTime(16);
    fireEvent.pointerMove(host, { clientX: 200, clientY: 400, pointerId: 1 });
    vi.advanceTimersByTime(16);
    fireEvent.pointerMove(host, { clientX: 300, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 300, clientY: 400, pointerId: 1 });

    fireEvent.keyDown(host, { key: 'Home' });
    expect(readTransform(img)).toEqual({ scale: 2.5, x: 0, y: 0 });

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(readTransform(img)).toEqual({ scale: 2.5, x: 0, y: 0 });
  });
});

describe('SplitCompareViewport —— 键盘平移、方向按钮与独立窗格焦点切换', () => {
  function renderSplit() {
    const { container } = render(
      <SplitCompareViewport
        leftGroup={GROUP_A}
        rightGroup={GROUP_B}
        isLeftPinned={false}
        isRightPinned={false}
        onTogglePinLeft={vi.fn()}
        onTogglePinRight={vi.fn()}
        onSwap={vi.fn()}
      />,
    );
    const imgs = Array.from(container.querySelectorAll('img')) as HTMLImageElement[];
    return {
      container,
      imgs,
      leftHost: imgs[0].parentElement as HTMLElement,
      rightHost: imgs[1].parentElement as HTMLElement,
    };
  }

  it('联动模式下方向键与工具栏方向按钮同步平移两栏，Home 同步居中', () => {
    const { imgs, leftHost } = renderSplit();
    expect(leftHost).toHaveAttribute('tabindex', '0');
    expect(leftHost).toHaveAttribute('role', 'region');
    expect(screen.getByRole('button', { name: '向右平移' })).toBeDisabled();

    fireEvent.doubleClick(leftHost);
    expect(screen.getByRole('button', { name: '向右平移' })).not.toBeDisabled();

    fireEvent.keyDown(leftHost, { key: 'ArrowRight' });
    expect(readTransform(imgs[0])).toEqual({ scale: 2.5, x: -PAN_STEP, y: 0 });
    expect(readTransform(imgs[1])).toEqual({ scale: 2.5, x: -PAN_STEP, y: 0 });

    fireEvent.click(screen.getByRole('button', { name: '向下平移' }));
    expect(readTransform(imgs[0])).toEqual({ scale: 2.5, x: -PAN_STEP, y: -PAN_STEP });
    expect(readTransform(imgs[1])).toEqual({ scale: 2.5, x: -PAN_STEP, y: -PAN_STEP });

    fireEvent.keyDown(leftHost, { key: 'Home' });
    expect(readTransform(imgs[0])).toEqual({ scale: 2.5, x: 0, y: 0 });
    expect(readTransform(imgs[1])).toEqual({ scale: 2.5, x: 0, y: 0 });
  });

  it('独立模式下通过窗格 focus 或顶部窗格按钮切换 activePane，且仅平移当前窗格', () => {
    const { imgs, leftHost, rightHost } = renderSplit();
    fireEvent.click(screen.getByLabelText('切换双图联动同步缩放'));

    // Tab 聚焦右栏 → activePane 切到 right，R 按钮 aria-pressed=true
    fireEvent.focus(rightHost);
    expect(screen.getByRole('button', { name: 'R 适应' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'L 适应' })).toHaveAttribute('aria-pressed', 'false');

    // 放大右栏并平移：仅右栏变化
    fireEvent.doubleClick(rightHost);
    fireEvent.keyDown(rightHost, { key: 'ArrowLeft', shiftKey: true });
    expect(readTransform(imgs[1])).toEqual({ scale: 2.5, x: PAN_STEP_COARSE, y: 0 });
    expect(readTransform(imgs[0])).toEqual({ scale: 1, x: 0, y: 0 });

    // 点击顶部 L 按钮切回左栏（左栏处于适应态 → 方向按钮立即禁用）
    fireEvent.click(screen.getByRole('button', { name: 'L 适应' }));
    expect(screen.getByRole('button', { name: 'L 适应' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '向右平移' })).toBeDisabled();
    expect(leftHost).toHaveAttribute('role', 'region');
  });
});

describe('BeforeAfterViewport —— 键盘平移、方向按钮与独立窗格切换', () => {
  function renderBA() {
    const { container } = render(<BeforeAfterViewport group={GROUP_A} />);
    const imgs = Array.from(container.querySelectorAll('img')) as HTMLImageElement[];
    return {
      container,
      imgs,
      beforeHost: imgs[0].parentElement as HTMLElement,
      afterHost: imgs[1].parentElement as HTMLElement,
    };
  }

  it('前后两栏可聚焦且独立模式下可通过按钮或焦点切换 activePane 并独立键盘平移', () => {
    const { imgs, beforeHost, afterHost } = renderBA();
    expect(beforeHost).toHaveAttribute('tabindex', '0');
    expect(afterHost).toHaveAttribute('tabindex', '0');
    expect(beforeHost).toHaveAttribute('role', 'region');
    expect(afterHost).toHaveAttribute('role', 'region');

    fireEvent.click(screen.getByLabelText('切换前后两图联动缩放'));

    // 默认聚焦 after
    expect(screen.getByRole('button', { name: '后 适应' })).toHaveAttribute('aria-pressed', 'true');

    // 点击「前 适应」按钮切到 before，放大后用方向键与按钮平移
    fireEvent.click(screen.getByRole('button', { name: '前 适应' }));
    expect(screen.getByRole('button', { name: '前 适应' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.doubleClick(beforeHost);
    fireEvent.keyDown(beforeHost, { key: 'ArrowUp' });
    fireEvent.click(screen.getByRole('button', { name: '向右平移' }));
    expect(readTransform(imgs[0])).toEqual({ scale: 2.5, x: -PAN_STEP, y: PAN_STEP });
    expect(readTransform(imgs[1])).toEqual({ scale: 1, x: 0, y: 0 });

    fireEvent.keyDown(beforeHost, { key: 'Home' });
    expect(readTransform(imgs[0])).toEqual({ scale: 2.5, x: 0, y: 0 });
  });
});
