// A CSP-safe stand-in for the package `react-style-singleton` (vite.config.ts aliases the package to this file).
//
// Radix modals (Dialog, AlertDialog, Sheet, DropdownMenu) lock the page scroll with react-remove-scroll. Its
// RemoveScrollBar measures the scroll bar and writes the result into a new <style> element. The page CSP has no
// 'unsafe-inline' in style-src, so the browser refuses that element and reports a violation.
//
// This module keeps the API and adds no element. The scroll lock still works: react-remove-scroll-bar sets the
// attribute `data-scroll-locked` on <body>, and the static rule `body[data-scroll-locked]` of src/index.css hides the
// overflow. `scrollbar-gutter: stable` on <html> keeps the width of the page, so the content does not move.
import type { FC } from 'react';

interface StyleProps {
  styles: string;
  dynamic?: boolean;
}

/** The component that would add `styles`. It renders nothing. */
export function styleSingleton(): FC<StyleProps> {
  return function NoStyle() {
    return null;
  };
}

/** The hook that would add `styles`. It does nothing. */
export function styleHookSingleton(): (styles: string, isDynamic?: boolean) => void {
  return () => {};
}

/** The sheet that would hold `styles`. It holds nothing. */
export function stylesheetSingleton(): { add: (style: string) => void; remove: () => void } {
  return { add: () => {}, remove: () => {} };
}
