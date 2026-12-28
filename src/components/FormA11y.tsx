import React, { useId } from 'react';

export interface UseFieldA11yOptions {
  /** Whether a static helper/hint element is currently mounted in the DOM. */
  hasHint?: boolean;
  /** Whether a secondary status/range/clamping element is currently mounted in the DOM. */
  hasStatus?: boolean;
  /** Whether an error alert element is currently mounted in the DOM. */
  hasError?: boolean;
  /** Additional external element IDs to include in aria-describedby. */
  extraDescribedBy?: Array<string | null | undefined | false>;
}

export interface FieldA11y {
  hintId: string;
  statusId: string;
  errorId: string;
  /** Space-separated ID list of only mounted description elements, or undefined. */
  describedBy: string | undefined;
  /** `true` only when `hasError` is true; omitted otherwise. */
  ariaInvalid: true | undefined;
  /** Spreadable ARIA attributes for form controls. */
  inputProps: {
    'aria-describedby'?: string;
    'aria-invalid'?: true;
  };
}

/**
 * Lightweight accessibility helper for form controls (WCAG 2.2 SC 1.3.1 / 3.3.1).
 *
 * Generates stable IDs via `useId` and omits `aria-describedby` whenever no
 * referenced hint/status/error element is mounted in the DOM, avoiding dangling
 * IDREFS across NVDA, JAWS, and VoiceOver.
 */
export function useFieldA11y({
  hasHint = false,
  hasStatus = false,
  hasError = false,
  extraDescribedBy = [],
}: UseFieldA11yOptions = {}): FieldA11y {
  const baseId = useId();
  const hintId = `${baseId}-hint`;
  const statusId = `${baseId}-status`;
  const errorId = `${baseId}-error`;

  const ids: string[] = [];
  if (hasError) ids.push(errorId);
  if (hasStatus) ids.push(statusId);
  if (hasHint) ids.push(hintId);
  for (const extra of extraDescribedBy) {
    if (extra) ids.push(extra);
  }

  const describedBy = ids.length > 0 ? ids.join(' ') : undefined;
  const ariaInvalid = hasError ? true : undefined;

  return {
    hintId,
    statusId,
    errorId,
    describedBy,
    ariaInvalid,
    inputProps: {
      ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      ...(ariaInvalid ? { 'aria-invalid': ariaInvalid } : {}),
    },
  };
}

export interface RadioFieldsetProps {
  legend: React.ReactNode;
  children: React.ReactNode;
  disabled?: boolean;
  className?: string;
  legendClassName?: string;
}

/**
 * Native `<fieldset>` + `<legend>` primitive for radio button groups
 * (WCAG 2.2 SC 1.3.1 / SC 3.3.2, Technique H71).
 */
export const RadioFieldset: React.FC<RadioFieldsetProps> = ({
  legend,
  children,
  disabled,
  className,
  legendClassName = 'text-white/80 font-medium mb-1.5',
}) => (
  <fieldset disabled={disabled} className={className}>
    <legend className={legendClassName}>{legend}</legend>
    {children}
  </fieldset>
);
