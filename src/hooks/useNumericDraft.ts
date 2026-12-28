import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseNumericDraftOptions {
  /** Committed numeric value from parent state. */
  value: number;
  min: number;
  max: number;
  /** Value used when the input is empty or non-numeric on commit. */
  fallback: number;
  /** Optional custom formatter when the committed value differs from raw input. */
  formatNotice?: (clamped: number, rawTrimmed: string) => string;
  /** Called whenever a valid in-range integer is typed or when commit() resolves a value. */
  onChange?: (next: number) => void;
}

export interface NumericDraft {
  /** Raw string value bound to the input (allows empty / intermediate states). */
  text: string;
  /** Updates raw text, clears any adjustment notice, and syncs valid integers. */
  setText: (next: string) => void;
  /** Derived clamped numeric value for the current raw text. */
  numericValue: number;
  /** Normalizes text to the clamped value, invokes onChange, sets notice if adjusted, and returns the clamped number. */
  commit: () => number;
  /** Inline status notice when commit() adjusted or defaulted the raw input. */
  notice: string | null;
  clearNotice: () => void;
}

function resolveNumeric(raw: string, min: number, max: number, fallback: number): number {
  const trimmed = raw.trim();
  if (trimmed === '') return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/**
 * Reusable string-controlled numeric draft hook.
 *
 * Prevents number-input snap-back when clearing or typing intermediate digits
 * (e.g. clearing `200` to type `350`, or typing `9` on the way to `92`).
 * Clamping and fallback resolution happen on blur or explicit `commit()`.
 */
export function useNumericDraft({
  value,
  min,
  max,
  fallback,
  formatNotice,
  onChange,
}: UseNumericDraftOptions): NumericDraft {
  const [text, setTextState] = useState(() => String(value));
  const [notice, setNotice] = useState<string | null>(null);

  const textRef = useRef(text);
  textRef.current = text;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const formatNoticeRef = useRef(formatNotice);
  formatNoticeRef.current = formatNotice;
  const lastSyncedValueRef = useRef(value);

  // Sync text when the external value changes (e.g. settings loaded/reopened).
  useEffect(() => {
    if (value !== lastSyncedValueRef.current) {
      lastSyncedValueRef.current = value;
      const nextText = String(value);
      textRef.current = nextText;
      setTextState(nextText);
      setNotice(null);
    }
  }, [value]);

  const setText = useCallback(
    (next: string) => {
      textRef.current = next;
      setTextState(next);
      setNotice(null);

      const trimmed = next.trim();
      if (trimmed !== '' && /^-?\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          lastSyncedValueRef.current = parsed;
          onChangeRef.current?.(parsed);
        }
      }
    },
    [min, max],
  );

  const numericValue = resolveNumeric(text, min, max, fallback);

  const commit = useCallback((): number => {
    const rawTrimmed = textRef.current.trim();
    const clamped = resolveNumeric(rawTrimmed, min, max, fallback);
    const normalized = String(clamped);

    textRef.current = normalized;
    setTextState(normalized);
    lastSyncedValueRef.current = clamped;
    onChangeRef.current?.(clamped);

    const unchanged = rawTrimmed !== '' && normalized === rawTrimmed;
    if (unchanged) {
      setNotice(null);
    } else if (formatNoticeRef.current) {
      setNotice(formatNoticeRef.current(clamped, rawTrimmed));
    } else {
      setNotice(`已调整为 ${clamped}（允许 ${min}–${max}）`);
    }

    return clamped;
  }, [min, max, fallback]);

  const clearNotice = useCallback(() => setNotice(null), []);

  return {
    text,
    setText,
    numericValue,
    commit,
    notice,
    clearNotice,
  };
}
