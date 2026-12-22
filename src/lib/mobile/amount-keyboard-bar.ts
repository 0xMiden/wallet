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
    const onFocusOut = ({ target }: FocusEvent) => {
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

  useEffect(() => {
    if (!isIOS()) return undefined;
    const handle = AmountKeyboardBar.addListener('shortcutTap', ({ id }) => {
      hapticLight();
      tap.current(id);
    });
    // A build without the native plugin rejects here; the caller then keeps its own controls.
    handle.catch(() => undefined);
    return () => {
      handle.then(h => h.remove()).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    const current = latest.current;
    if (!isIOS() || key === null || !current) return undefined;
    let live = true;
    AmountKeyboardBar.show({ items: current })
      .then(() => live && setFailed(false))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      AmountKeyboardBar.hide().catch(() => undefined);
    };
  }, [key]);

  return isIOS() && !failed;
}
