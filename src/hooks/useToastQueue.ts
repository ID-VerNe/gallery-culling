import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DISMISS_MS, DEDUPE_WINDOW_MS, NOTICE_CAP, ERROR_CAP } from '../components/Toast';
import type { Toast, ToastApi, ToastVariant } from '../components/Toast';

/**
 * 队列逻辑（FE-04）：toast 的状态、去重、截断、自动消失定时器。
 *
 * 从 ToastProvider 里抽出来单独成 hook 的理由不是"行数好看"，而是
 * **可测**：这套规则（DEDUPE_WINDOW_MS 去重合并、NOTICE_CAP/ERROR_CAP 分区间
 * 截断、错误不自动消失、错误永不被通知挤掉）是最容易在改动中悄悄坏掉的
 * 一组不变量，而它们此前只能通过渲染整个 App 来间接验证。
 *
 * `toastsRef` 影子 state 也因此合理了：它是**这个 hook 的私事**，
 * 不会泄漏到组件的 props/state 形状上。
 */

export const TOAST_AUTO_DISMISS_DISABLED_KEY = 'gallery-culling:toast-auto-dismiss-disabled';

interface TimerMeta {
  remainingMs: number;
  startedAt: number | null;
  paused: boolean;
}

function readAutoDismissDisabled(): boolean {
  try {
    return window.localStorage.getItem(TOAST_AUTO_DISMISS_DISABLED_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeAutoDismissDisabled(disabled: boolean): void {
  try {
    window.localStorage.setItem(TOAST_AUTO_DISMISS_DISABLED_KEY, String(disabled));
  } catch {
    // 忽略隐私模式或禁用存储环境下的写入异常。
  }
}

export const useToastQueue = () => {
    const [toasts, setToasts] = useState<Toast[]>([]);
    const [autoDismissDisabled, setAutoDismissDisabledState] = useState<boolean>(() =>
      readAutoDismissDisabled(),
    );
    const autoDismissDisabledRef = useRef<boolean>(autoDismissDisabled);
    const nextId = useRef(1);
    const timers = useRef(new Map<number, number>());
    /** 每条通知的剩余倒计时元数据，放 ref 里以免暂停/恢复触发 DOM 变更导致 aria-live 重播。 */
    const timerMeta = useRef(new Map<number, TimerMeta>());
    /**
     * 与 `toasts` 同步的真值副本。`push` 需要在**同一个 tick** 内读到最新列表来
     * 做去重与截断；只读 state 会拿到陈旧闭包，把它写进 setState updater 又会
     * 因 React 可能重复调用 updater 而产生副作用（重复调度定时器）。
     */
    const toastsRef = useRef<Toast[]>([]);

    /** 提交一份新列表到 ref + state（两者始终一致）。 */
    const commit = useCallback((next: Toast[]) => {
      toastsRef.current = next;
      setToasts(next);
    }, []);

    const clearTimer = useCallback((id: number) => {
      const timer = timers.current.get(id);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timers.current.delete(id);
      }
    }, []);

    /** 为通知级条目安排自动消失；错误（ms = 0）不安排。 */
    const schedule = useCallback(
      (toast: Toast, overrideMs?: number) => {
        clearTimer(toast.id);
        const baseMs = DISMISS_MS[toast.variant];
        if (baseMs <= 0) {
          timerMeta.current.delete(toast.id);
          return;
        }
        const ms = overrideMs ?? baseMs;
        if (autoDismissDisabledRef.current) {
          timerMeta.current.set(toast.id, {
            remainingMs: ms,
            startedAt: null,
            paused: true,
          });
          return;
        }
        if (ms <= 0) {
          commit(toastsRef.current.filter((t) => t.id !== toast.id));
          timerMeta.current.delete(toast.id);
          return;
        }
        timerMeta.current.set(toast.id, {
          remainingMs: ms,
          startedAt: Date.now(),
          paused: false,
        });
        timers.current.set(
          toast.id,
          window.setTimeout(() => {
            commit(toastsRef.current.filter((t) => t.id !== toast.id));
            timers.current.delete(toast.id);
            timerMeta.current.delete(toast.id);
          }, ms),
        );
      },
      [clearTimer, commit],
    );

    const pause = useCallback(
      (id: number) => {
        const meta = timerMeta.current.get(id);
        if (!meta || meta.paused) return;
        clearTimer(id);
        const elapsed = meta.startedAt !== null ? Date.now() - meta.startedAt : 0;
        const remainingMs = Math.max(0, meta.remainingMs - elapsed);
        timerMeta.current.set(id, {
          remainingMs,
          startedAt: null,
          paused: true,
        });
      },
      [clearTimer],
    );

    const resume = useCallback(
      (id: number) => {
        if (autoDismissDisabledRef.current) return;
        const meta = timerMeta.current.get(id);
        if (!meta || !meta.paused) return;
        const toast = toastsRef.current.find((t) => t.id === id);
        if (!toast) {
          timerMeta.current.delete(id);
          return;
        }
        schedule(toast, meta.remainingMs);
      },
      [schedule],
    );

    const setAutoDismissDisabled = useCallback(
      (disabled: boolean) => {
        autoDismissDisabledRef.current = disabled;
        writeAutoDismissDisabled(disabled);
        setAutoDismissDisabledState(disabled);
        if (disabled) {
          toastsRef.current.forEach((t) => {
            if (DISMISS_MS[t.variant] > 0) {
              pause(t.id);
            }
          });
        } else {
          toastsRef.current.forEach((t) => {
            if (DISMISS_MS[t.variant] > 0) {
              const meta = timerMeta.current.get(t.id);
              if (meta?.paused) {
                schedule(t, meta.remainingMs);
              } else if (!timers.current.has(t.id)) {
                schedule(t);
              }
            }
          });
        }
      },
      [pause, schedule],
    );

    const toggleAutoDismissDisabled = useCallback(() => {
      setAutoDismissDisabled(!autoDismissDisabledRef.current);
    }, [setAutoDismissDisabled]);

    const dismiss = useCallback(
      (id: number) => {
        commit(toastsRef.current.filter((t) => t.id !== id));
        clearTimer(id);
        timerMeta.current.delete(id);
      },
      [clearTimer, commit],
    );

    const push = useCallback(
      (message: string, variant: ToastVariant) => {
        const now = Date.now();
        const key = `${variant}::${message}`;
        const prev = toastsRef.current;

        // 1) 去重：窗口内同 key → 合并计数、刷新时间与定时器，不新增条目。
        const existingIdx = prev.findIndex(
          (t) => `${t.variant}::${t.message}` === key && now - t.at < DEDUPE_WINDOW_MS,
        );
        if (existingIdx >= 0) {
          const merged: Toast = {
            ...prev[existingIdx],
            count: prev[existingIdx].count + 1,
            at: now,
          };
          const next = [...prev];
          next[existingIdx] = merged;
          commit(next);
          const wasPaused = timerMeta.current.get(merged.id)?.paused;
          if (wasPaused && DISMISS_MS[merged.variant] > 0) {
            clearTimer(merged.id);
            timerMeta.current.set(merged.id, {
              remainingMs: DISMISS_MS[merged.variant],
              startedAt: null,
              paused: true,
            });
          } else {
            schedule(merged);
          }
          return;
        }

        // 2) 新增条目 + 分区间截断。
        const id = nextId.current++;
        const toast: Toast = { id, message, variant, count: 1, at: now };
        const notices = prev.filter((t) => t.variant !== 'error');
        const errors = prev.filter((t) => t.variant === 'error');

        if (variant === 'error') {
          const nextErrors = [...errors, toast];
          const dropped =
            nextErrors.length > ERROR_CAP
              ? nextErrors.slice(0, nextErrors.length - ERROR_CAP)
              : [];
          dropped.forEach((d) => {
            clearTimer(d.id);
            timerMeta.current.delete(d.id);
          });
          commit([...notices, ...nextErrors.slice(-ERROR_CAP)]);
        } else {
          const nextNotices = [...notices, toast];
          const dropped =
            nextNotices.length > NOTICE_CAP
              ? nextNotices.slice(0, nextNotices.length - NOTICE_CAP)
              : [];
          dropped.forEach((d) => {
            clearTimer(d.id);
            timerMeta.current.delete(d.id);
          });
          // 错误永远保留（分属不同 live region，顺序只影响视觉堆叠）。
          commit([...nextNotices.slice(-NOTICE_CAP), ...errors]);
        }
        schedule(toast);
      },
      [clearTimer, commit, schedule],
    );

    const api = useMemo<ToastApi>(
      () => ({
        success: (message: string) => push(message, 'success'),
        error: (message: string) => push(message, 'error'),
        info: (message: string) => push(message, 'info'),
      }),
      [push],
    );

    useEffect(
      () => () => {
        timers.current.forEach((t) => window.clearTimeout(t));
        timers.current.clear();
        timerMeta.current.clear();
      },
      [],
    );

  return {
    toasts,
    dismiss,
    push,
    api,
    pause,
    resume,
    autoDismissDisabled,
    setAutoDismissDisabled,
    toggleAutoDismissDisabled,
  };
};
