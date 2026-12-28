/**
 * FR-07 面板入口：按钮只在「有可套用的目标」时出现，且把写盘选项原样交出去。
 *
 * 这里刻意用 props 驱动，不经过 App —— 按钮的显示条件（≥2 张）与选项透传
 * 是组件的契约，App 只负责把选中数量喂进来。
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TonalAdjuster } from './TonalAdjuster';
import { TaskMutexProvider } from '../hooks/useTaskMutex';
import { DEFAULT_TONE } from '../utils/autoTone';

function renderPanel(overrides: {
  toneTargetCount?: number;
  selectedCount?: number;
  onApplyToSelected?: (opts: { writeLumen: boolean }) => void;
  applying?: boolean;
  photoId?: string;
  onSave?: () => Promise<void>;
} = {}) {
  const onApplyToSelected = overrides.onApplyToSelected ?? vi.fn();
  const onSave = overrides.onSave ?? vi.fn(async () => {});
  const view = render(
    <TaskMutexProvider>
      <TonalAdjuster
        tone={{ ...DEFAULT_TONE }}
        onChange={() => {}}
        onSave={onSave}
        onClose={() => {}}
        photoId={overrides.photoId}
        toneTargetCount={overrides.toneTargetCount}
        selectedCount={overrides.selectedCount}
        onApplyToSelected={onApplyToSelected}
        applying={overrides.applying}
      />
    </TaskMutexProvider>,
  );
  return { onApplyToSelected, onSave, view };
}

describe('TonalAdjuster —— 套用到选中', () => {
  it('toneTargetCount 为 0（如仅选中当前照片）时不显示按钮', () => {
    renderPanel({ toneTargetCount: 0 });
    expect(screen.queryByRole('button', { name: /套用到其余/ })).toBeNull();
  });

  it('未传 toneTargetCount 且未传 selectedCount 时同样不显示', () => {
    renderPanel();
    expect(screen.queryByRole('button', { name: /套用到其余/ })).toBeNull();
  });

  it('有可见目标时显示精确目标张数，点按钮先开确认弹窗而不立即写入', async () => {
    const { onApplyToSelected } = renderPanel({ toneTargetCount: 2 });
    const btn = screen.getByRole('button', { name: /套用到其余 2 张选中照片/ });
    expect(btn).toBeInTheDocument();

    fireEvent.click(btn);
    expect(onApplyToSelected).not.toHaveBeenCalled();

    const dlg = await screen.findByRole('dialog');
    expect(dlg).toHaveTextContent('套用调色到 2 张选中照片？');
    expect(dlg).toHaveTextContent(/XMP 文件/);
    expect(dlg).toHaveTextContent(/未保存的调色编辑将被覆盖/);
    expect(dlg).toHaveTextContent(/无法在本应用内撤销/);

    fireEvent.click(within(dlg).getByRole('button', { name: '取消' }));
    expect(onApplyToSelected).not.toHaveBeenCalled();
  });

  it('默认只写 XMP：确认弹窗点击「确认套用」后传 writeLumen=false', async () => {
    const { onApplyToSelected } = renderPanel({ toneTargetCount: 3 });
    fireEvent.click(screen.getByRole('button', { name: /套用到其余 3 张选中照片/ }));
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByRole('button', { name: '确认套用' }));
    expect(onApplyToSelected).toHaveBeenCalledWith({ writeLumen: false });
  });

  it('勾选「同时写入 LUMEN 工程」后弹窗写明 LUMEN 工程，确认后 writeLumen=true', async () => {
    const { onApplyToSelected } = renderPanel({ toneTargetCount: 3 });
    fireEvent.click(screen.getByRole('checkbox', { name: /同时写入 LUMEN 工程/ }));
    fireEvent.click(screen.getByRole('button', { name: /套用到其余 3 张选中照片/ }));
    const dlg = await screen.findByRole('dialog');
    expect(dlg).toHaveTextContent(/XMP 与 LUMEN 工程文件/);
    fireEvent.click(within(dlg).getByRole('button', { name: '确认套用' }));
    expect(onApplyToSelected).toHaveBeenCalledWith({ writeLumen: true });
  });

  it('进行中禁用按钮并改写文案，防止连点开第二批', () => {
    renderPanel({ toneTargetCount: 3, applying: true });
    const btn = screen.getByRole('button', { name: /套用中/ });
    expect(btn).toBeDisabled();
  });

  it('复选框有常驻说明：关闭时 LUMEN 预览可能仍是旧调色', () => {
    renderPanel({ toneTargetCount: 2 });
    expect(screen.getByText(/LUMEN 预览可能仍显示旧调色/)).toBeInTheDocument();
  });

  it('切换 photoId 时清空上一张的 saveError 与 saveFeedback', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const onSave = vi.fn().mockRejectedValueOnce(new Error('磁盘只读'));
      const { view } = renderPanel({ photoId: 'p1', onSave });

      fireEvent.click(screen.getByRole('button', { name: '保存调色' }));
      await screen.findByText(/保存调色失败：磁盘只读/);
      expect(screen.getByRole('button', { name: '保存调色' })).toHaveTextContent('保存失败');

      view.rerender(
        <TaskMutexProvider>
          <TonalAdjuster
            tone={{ ...DEFAULT_TONE }}
            onChange={() => {}}
            onSave={onSave}
            onClose={() => {}}
            photoId="p2"
          />
        </TaskMutexProvider>,
      );

      await waitFor(() => {
        expect(screen.queryByText(/保存调色失败/)).toBeNull();
      });
      expect(screen.getByRole('button', { name: '保存调色' })).toHaveTextContent('保存调色');
    } finally {
      errSpy.mockRestore();
    }
  });
});
