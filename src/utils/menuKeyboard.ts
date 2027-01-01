import type React from 'react';

export interface ContextMenuPoint {
  x: number;
  y: number;
}

/** Selector for all enabled ARIA menuitem roles inside a menu container. */
export const MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not([disabled]):not([aria-disabled="true"]), ' +
  '[role="menuitemradio"]:not([disabled]):not([aria-disabled="true"]), ' +
  '[role="menuitemcheckbox"]:not([disabled]):not([aria-disabled="true"])';

/** Returns all enabled ARIA menuitem elements inside a container in DOM order. */
export function getMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
}

/**
 * Shared WAI-ARIA menu vertical navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`)
 * with wrap-around across all enabled `menuitem`, `menuitemradio`, and `menuitemcheckbox` items.
 *
 * Returns `true` when the key was handled.
 */
export function handleMenuNavigationKey(
  event: Pick<KeyboardEvent, 'key' | 'preventDefault'>,
  container: HTMLElement | null,
): boolean {
  if (
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'Home' &&
    event.key !== 'End'
  ) {
    return false;
  }

  const items = getMenuItems(container);
  if (items.length === 0) return false;

  event.preventDefault();
  const currentIndex = items.indexOf(document.activeElement as HTMLElement);
  let nextIndex = 0;
  if (event.key === 'ArrowDown') {
    nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
  } else if (event.key === 'ArrowUp') {
    nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
  } else if (event.key === 'Home') {
    nextIndex = 0;
  } else if (event.key === 'End') {
    nextIndex = items.length - 1;
  }
  items[nextIndex]?.focus();
  return true;
}

/** Returns true for standard keyboard context-menu triggers (`Shift+F10` or `ContextMenu`). */
export function isContextMenuKey(
  event: Pick<React.KeyboardEvent | KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>,
): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

/** Computes a viewport anchor point at the center of an element for keyboard-triggered menus. */
export function getElementAnchorPoint(el: HTMLElement | null): ContextMenuPoint {
  if (!el) return { x: 16, y: 16 };
  const rect = el.getBoundingClientRect();
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2),
  };
}
