import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal, MODAL_EXIT_MS, ModalFooterButton } from './Modal';
import { ToastProvider, useToast } from './Toast';

function ToastModalHarness({
  disableClose = false,
  initialAlert = null,
}: {
  disableClose?: boolean;
  initialAlert?: string | null;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(true);
  const [alert, setAlert] = useState<string | null>(initialAlert);

  return (
    <div>
      <button type="button" onClick={() => toast.error('后台同步失败')}>
        Trigger Error Toast
      </button>
      <button type="button" onClick={() => toast.info('普通通知')}>
        Trigger Info Toast
      </button>
      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        title="测试弹窗"
        disableClose={disableClose}
        alert={alert}
        onDismissAlert={() => setAlert(null)}
        footer={
          <>
            <ModalFooterButton variant="secondary" onClick={() => setOpen(false)}>
              取消
            </ModalFooterButton>
            <ModalFooterButton variant="primary">确定</ModalFooterButton>
          </>
        }
      >
        <input aria-label="测试输入" />
      </Modal>
    </div>
  );
}

describe('Modal & Toast UX/A11y unification', () => {
  it('renders bottom-left ToastRegion above BottomBar with Esc hint on all toasts and dismisses newest error first then info on Escape when no modal is open', async () => {
    const user = userEvent.setup();
    function TriggerOnly() {
      const toast = useToast();
      return (
        <div>
          <button type="button" onClick={() => toast.error('错误一')}>
            Err1
          </button>
          <button type="button" onClick={() => toast.error('错误二')}>
            Err2
          </button>
          <button type="button" onClick={() => toast.info('通知一')}>
            Info1
          </button>
        </div>
      );
    }

    const { container } = render(
      <ToastProvider>
        <TriggerOnly />
      </ToastProvider>,
    );

    const region = container.querySelector('[data-testid="toast-region"]') as HTMLElement | null;
    expect(region).not.toBeNull();
    expect(region?.className).toContain('fixed');
    expect(region?.className).toContain('bottom-12');
    expect(region?.className).toContain('left-4');
    expect(region?.className).toContain('max-w-sm');
    expect(region?.className).not.toContain('right-4');
    expect(region?.style.top).toBe('');

    await user.click(screen.getByRole('button', { name: 'Err1' }));
    await user.click(screen.getByRole('button', { name: 'Err2' }));
    await user.click(screen.getByRole('button', { name: 'Info1' }));

    expect(screen.getByText('错误一')).toBeInTheDocument();
    expect(screen.getByText('错误二')).toBeInTheDocument();
    expect(screen.getByText('通知一')).toBeInTheDocument();
    expect(screen.getAllByText('Esc').length).toBe(3);

    // Escape dismisses newest error toast first ("错误二")
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('错误二')).toBeNull());
    expect(screen.getByText('错误一')).toBeInTheDocument();
    expect(screen.getByText('通知一')).toBeInTheDocument();

    // Next Escape dismisses remaining error toast ("错误一"), leaving info toast still visible
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('错误一')).toBeNull());
    expect(screen.getByText('通知一')).toBeInTheDocument();

    // 3rd Escape dismisses remaining info toast ("通知一")
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('通知一')).toBeNull());
  });

  it('prioritizes Escape inside Modal: global error toast -> inline alert -> modal close (even when disableClose is true for toasts)', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <ToastModalHarness initialAlert="弹窗内联错误" />
      </ToastProvider>,
    );

    // Trigger global error toast while modal + inline alert are open
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Error Toast' }));
    expect(screen.getByText('后台同步失败')).toBeInTheDocument();
    expect(screen.getByText('弹窗内联错误')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 1st Escape: dismisses global error toast only
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('后台同步失败')).toBeNull());
    expect(screen.getByText('弹窗内联错误')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 2nd Escape: dismisses inline alert only
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('弹窗内联错误')).toBeNull();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 3rd Escape: closes the modal
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Verify dismiss button works directly too
    const onDismiss = vi.fn();
    render(
      <ToastProvider>
        <Modal
          isOpen
          onClose={vi.fn()}
          title="告警测试"
          alert="写入失败"
          onDismissAlert={onDismiss}
        >
          <p>内容</p>
        </Modal>
      </ToastProvider>,
    );
    await user.click(screen.getByRole('button', { name: '关闭错误提示' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('allows Escape to dismiss global error toast even when Modal has disableClose=true', async () => {
    render(
      <ToastProvider>
        <ToastModalHarness disableClose />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Trigger Error Toast' }));
    expect(screen.getByText('后台同步失败')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('后台同步失败')).toBeNull());
    // Modal stays open because disableClose=true
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('ignores Escape during IME composition (isComposing=true or keyCode=229)', () => {
    const onClose = vi.fn();
    render(
      <ToastProvider>
        <Modal isOpen onClose={onClose} title="IME测试">
          <input aria-label="输入框" />
        </Modal>
      </ToastProvider>,
    );

    const composingEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEvt, 'isComposing', { value: true });
    window.dispatchEvent(composingEvt);
    expect(onClose).not.toHaveBeenCalled();

    const keyCode229Evt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCode229Evt, 'keyCode', { value: 229 });
    window.dispatchEvent(keyCode229Evt);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses duration-150 matching MODAL_EXIT_MS, focus-ring on panel, and scroll-pb-4 on body', () => {
    expect(MODAL_EXIT_MS).toBe(150);
    const { container } = render(
      <ToastProvider>
        <Modal isOpen onClose={vi.fn()} title="样式测试">
          <p>正文</p>
        </Modal>
      </ToastProvider>,
    );

    const panel = container.querySelector('[data-modal-panel="true"]') as HTMLElement;
    expect(panel.className).toContain('duration-150');
    expect(panel.className).not.toContain('duration-200');
    expect(panel.className).toContain('focus-ring');
    expect(panel.className).not.toContain('outline-none');

    const backdropWrap = panel.parentElement as HTMLElement;
    expect(backdropWrap.className).toContain('duration-150');
    expect(backdropWrap.className).not.toContain('duration-200');

    const body = container.querySelector('.scroll-pb-4');
    expect(body).not.toBeNull();
  });

  it('defers initial focus until isReady=true and re-focuses on focusKey transition', () => {
    function AsyncModal() {
      const [phase, setPhase] = useState<'loading' | 'ready' | 'done'>('loading');
      const doneBtnRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div>
          <button type="button" onClick={() => setPhase('ready')}>
            Set Ready
          </button>
          <button type="button" onClick={() => setPhase('done')}>
            Set Done
          </button>
          <Modal
            isOpen
            onClose={vi.fn()}
            title="异步弹窗"
            isReady={phase !== 'loading'}
            focusKey={phase}
            initialFocusRef={phase === 'done' ? doneBtnRef : undefined}
          >
            {phase === 'loading' && <p>加载中…</p>}
            {phase === 'ready' && <input aria-label="首个输入" />}
            {phase === 'done' && (
              <button ref={doneBtnRef} type="button">
                完成动作
              </button>
            )}
          </Modal>
        </div>
      );
    }

    render(
      <ToastProvider>
        <AsyncModal />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Set Ready' }));
    expect(document.activeElement).toBe(screen.getByLabelText('首个输入'));

    fireEvent.click(screen.getByRole('button', { name: 'Set Done' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '完成动作' }));
  });

  it('reclaims focus via MutationObserver when the focused element is removed inside the topmost modal', async () => {
    function DynamicFocusModal() {
      const [showFirst, setShowFirst] = useState(true);
      return (
        <Modal isOpen onClose={vi.fn()} title="焦点恢复">
          {showFirst && (
            <button type="button" onClick={() => setShowFirst(false)}>
              消失按钮
            </button>
          )}
          <button type="button">保留按钮</button>
        </Modal>
      );
    }

    render(
      <ToastProvider>
        <DynamicFocusModal />
      </ToastProvider>,
    );

    const first = screen.getByRole('button', { name: '消失按钮' });
    expect(document.activeElement).toBe(first);

    await act(async () => {
      fireEvent.click(first);
    });

    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '保留按钮' }));
    });
  });

  it('includes summary in focusable targets and renders unified ModalFooterButton variants', () => {
    render(
      <ToastProvider>
        <Modal
          isOpen
          onClose={vi.fn()}
          title="Summary与按钮"
          footer={
            <>
              <ModalFooterButton variant="ghost">幽灵</ModalFooterButton>
              <ModalFooterButton variant="secondary">次要</ModalFooterButton>
              <ModalFooterButton variant="destructive">危险</ModalFooterButton>
              <ModalFooterButton variant="primary">主要</ModalFooterButton>
            </>
          }
        >
          <details>
            <summary>展开详情</summary>
            <p>详情内容</p>
          </details>
        </Modal>
      </ToastProvider>,
    );

    // Initial focus lands on <summary> inside body
    expect(document.activeElement?.tagName).toBe('SUMMARY');

    for (const name of ['幽灵', '次要', '危险', '主要']) {
      const btn = screen.getByRole('button', { name });
      expect(btn.className).toContain('rounded-md');
      expect(btn.className).toContain('px-3.5');
      expect(btn.className).toContain('py-1.5');
      expect(btn.className).toContain('text-xs');
      expect(btn.className).toContain('press');
    }
  });
});
