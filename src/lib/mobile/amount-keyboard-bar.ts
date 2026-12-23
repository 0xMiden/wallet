import { useEffect, useRef, useState, type RefObject } from 'react';

import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

import { hapticLight } from 'lib/mobile/haptics';
import { isIOS } from 'lib/platform';

export interface KeyboardBarItem {
  id: string;
  label: string;
  /** Drawn in the text-action orange (Send's Max). */
  emphasis?: boolean;
  disabled?: boolean;
}

interface AmountKeyboardBarPlugin {
  show(options: { items: KeyboardBarItem[] }): Promise<void>;
  hide(): Promise<void>;
  addListener(event: 'shortcutTap', listener: (data: { id: string }) => void): Promise<PluginListenerHandle>;
}

const AmountKeyboardBar = registerPlugin<AmountKeyboardBarPlugin>('AmountKeyboardBar');

function isTextField(target: EventTarget | null): target is HTMLElement {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

/** True while a text field outside `field` has the keyboard: a sheet's search, or the page's other amount. */
function useAnotherFieldFocused(field: RefObject<HTMLElement | null>): boolean {
  const [another, setAnother] = useState(false);
  useEffect(() => {
    if (!isIOS()) return undefined;
    const onFocusIn = ({ target }: FocusEvent) => setAnother(isTextField(target) && !field.current?.contains(target));
    const onFocusOut = ({ target, relatedTarget }: FocusEvent) => {
      if (isTextField(relatedTarget) && !field.current?.contains(relatedTarget)) return;
      if (isTextField(target)) setAnother(false);
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [field]);
  return another;
}

/**
 * Shows `items` as the iOS keyboard's own accessory row (`AmountKeyboardBarPlugin.swift`) while they
 * are given and no text field outside `field` has the keyboard, and takes the row away when they are not (null) or the caller unmounts. Returns whether
 * the shortcuts belong to the native row, so a caller draws its own controls only where there is none:
 * Android, desktop, the extension, or a native call that failed. It stays true while the row is away
 * (before it shows, and as the page leaves), or the caller's controls would flash in for that moment.
 */
export function useAmountKeyboardBar(
  field: RefObject<HTMLElement | null>,
  given: KeyboardBarItem[] | null,
  onTap: (id: string) => void
): boolean {
  const items = useAnotherFieldFocused(field) ? null : given;
  const [failed, setFailed] = useState(false);
  const tap = useRef(onTap);
  tap.current = onTap;
  const latest = useRef(items);
  latest.current = items;
  const key = items ? JSON.stringify(items) : null;

  const shownRef = useRef(false);
  const active = isIOS() && !failed && key !== null;

  useEffect(() => {
    if (!active) return undefined;
    const handle = AmountKeyboardBar.addListener('shortcutTap', ({ id }) => {
      if (!latest.current) return;
      hapticLight();
      tap.current(id);
    });
    // A build without the native plugin rejects here; the caller then keeps its own controls.
    handle.catch(() => undefined);
    return () => {
      handle.then(h => h.remove()).catch(() => undefined);
    };
  }, [active]);

  useEffect(() => {
    const current = latest.current;
    if (!isIOS() || failed) return;
    if (key === null || !current) {
      if (shownRef.current) {
        shownRef.current = false;
        AmountKeyboardBar.hide().catch(() => undefined);
      }
      return;
    }
    let live = true;
    shownRef.current = true;
    AmountKeyboardBar.show({ items: current })
      .then(() => live && setFailed(false))
      .catch(() => {
        if (!live) return;
        shownRef.current = false;
        setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [failed, key]);

  useEffect(
    () => () => {
      if (shownRef.current) {
        shownRef.current = false;
        AmountKeyboardBar.hide().catch(() => undefined);
      }
    },
    []
  );

  return isIOS() && !failed;
}
