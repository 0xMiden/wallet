// The dialogs that one feature opens for another: a chain card (chains), an attention line (attention) or a row of the
// configuration (configuration) opens the rebalance sheet (rebalance), the gas bridge sheet (bridge), the targets sheet or the pause dialog
// (controls), the gas mode dialog or the RPC endpoint sheet (configuration). One dialog is open at a time. The dialogs are mounted once in
// App.tsx, so they open from every tab.
//
// The rules:
// - When the dialog closes, the focus goes back to the element that opened it, or to a fallback when that element is
//   not on the page now.
// - A key that the operator holds down repeats; a repeat of Enter or Space does not press a button of the dialog.
// - While `canClose()` is false (a write is out), Escape, a click outside and the close button do nothing.
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import type { GasMode } from './api';

export type DialogRequest =
  | { kind: 'rebalance'; chainId: number; token: string | null }
  /** `toChainId`: the chain that receives gas. The sheet picks the chain that pays. */
  | { kind: 'bridge'; toChainId: number }
  | { kind: 'targets'; chainId: number }
  | { kind: 'pause'; chainId: number }
  /** `mode: null`: remove the value set on the dashboard, so the deploy config applies again. */
  | { kind: 'gas-mode'; mode: GasMode | null }
  /** `chainId: null`: add a chain that the Worker does not serve yet. */
  | { kind: 'rpc'; chainId: number | null };

export type DialogKind = DialogRequest['kind'];

/** The request of one kind. */
export type DialogRequestOf<K extends DialogKind> = Extract<DialogRequest, { kind: K }>;

export interface DialogsApi {
  /** Open the rebalance sheet of a chain. `token`: the stable token to sell first (the attention shortcut gives it). */
  openRebalance: (chainId: number, options?: { token?: string | null; opener?: HTMLElement | null }) => void;
  /** Open the gas bridge sheet: move native coin from another served chain to the relayer on `toChainId`. */
  openBridge: (toChainId: number, options?: { opener?: HTMLElement | null }) => void;
  openTargets: (chainId: number, options?: { opener?: HTMLElement | null }) => void;
  openPause: (chainId: number, options?: { opener?: HTMLElement | null }) => void;
  /** Open the confirm of a gas mode change. `mode: null` resets the gas mode to the deploy config. */
  openGasMode: (mode: GasMode | null, options?: { opener?: HTMLElement | null }) => void;
  /** Open the RPC endpoint sheet of a chain, or with `chainId: null` the sheet that adds a chain. */
  openRpc: (chainId: number | null, options?: { opener?: HTMLElement | null }) => void;
  /** Close the open dialog. It does not check canClose: the dialog checks that itself. */
  close: () => void;
  /** The open dialog, or null. */
  current: DialogRequest | null;
}

interface DialogsContextValue extends DialogsApi {
  /** The element that had the focus when the current dialog opened. */
  opener: { current: HTMLElement | null };
}

const DialogsContext = createContext<DialogsContextValue | null>(null);

function activeElement(): HTMLElement | null {
  const element = document.activeElement;
  return element instanceof HTMLElement && element !== document.body ? element : null;
}

export function DialogsProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<DialogRequest | null>(null);
  const opener = useRef<HTMLElement | null>(null);

  const open = useCallback((request: DialogRequest, from: HTMLElement | null | undefined) => {
    opener.current = from ?? activeElement();
    setCurrent(request);
  }, []);

  const value = useMemo<DialogsContextValue>(
    () => ({
      current,
      opener,
      openRebalance: (chainId, options = {}) =>
        open({ kind: 'rebalance', chainId, token: options.token ?? null }, options.opener),
      openBridge: (toChainId, options = {}) => open({ kind: 'bridge', toChainId }, options.opener),
      openTargets: (chainId, options = {}) => open({ kind: 'targets', chainId }, options.opener),
      openPause: (chainId, options = {}) => open({ kind: 'pause', chainId }, options.opener),
      openGasMode: (mode, options = {}) => open({ kind: 'gas-mode', mode }, options.opener),
      openRpc: (chainId, options = {}) => open({ kind: 'rpc', chainId }, options.opener),
      close: () => setCurrent(null)
    }),
    [current, open]
  );

  return <DialogsContext.Provider value={value}>{children}</DialogsContext.Provider>;
}

function useDialogsContext(): DialogsContextValue {
  const value = useContext(DialogsContext);
  if (value === null) throw new Error('The dialog hooks need a DialogsProvider above them.');
  return value;
}

/** Open and close the dialogs of other features. */
export function useDialogs(): DialogsApi {
  return useDialogsContext();
}

function isKind<K extends DialogKind>(request: DialogRequest | null, kind: K): request is DialogRequestOf<K> {
  return request !== null && request.kind === kind;
}

export interface DialogSlotOptions {
  /** False while the dialog must stay open (a write is out). Default: always true. */
  canClose?: () => boolean;
  /** The focus target when the opener is not on the page now. Default: the main content (#main). */
  fallbackFocus?: () => HTMLElement | null;
  /**
   * The first focus when the dialog opens. Call `event.preventDefault()` and focus an element. Without it, Radix puts
   * the focus on the first focusable element (an AlertDialog: on Cancel).
   */
  onOpenAutoFocus?: (event: Event) => void;
}

/** The props of the content of a dialog: spread them on <DialogContent>, <AlertDialogContent> or <SheetContent>. */
export interface DialogContentProps {
  onOpenAutoFocus: (event: Event) => void;
  onCloseAutoFocus: (event: Event) => void;
  onEscapeKeyDown: (event: Event) => void;
  onPointerDownOutside: (event: Event) => void;
  onInteractOutside: (event: Event) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

export interface DialogSlot<K extends DialogKind> {
  /** The open request of this kind, or null when this dialog is closed. */
  request: DialogRequestOf<K> | null;
  /** The last request of this kind: render the content from it, so the close animation still has its data. */
  shown: DialogRequestOf<K> | null;
  /** Close the dialog (it checks canClose). */
  close: () => void;
  /** Spread on <Dialog>, <AlertDialog> or <Sheet>. */
  rootProps: { open: boolean; onOpenChange: (open: boolean) => void };
  /** Spread on <DialogContent>, <AlertDialogContent> or <SheetContent>. */
  contentProps: DialogContentProps;
}

/** The state and the props of the dialog of one kind. The feature that owns the dialog calls it. */
export function useDialogSlot<K extends DialogKind>(kind: K, options: DialogSlotOptions = {}): DialogSlot<K> {
  const dialogs = useDialogsContext();
  const request = isKind(dialogs.current, kind) ? dialogs.current : null;
  const last = useRef<DialogRequestOf<K> | null>(null);
  if (request !== null) last.current = request;

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const canClose = () => (optionsRef.current.canClose ? optionsRef.current.canClose() : true);
  const guard = (event: Event) => {
    if (!canClose()) event.preventDefault();
  };
  const close = () => {
    if (canClose() && isKind(dialogs.current, kind)) dialogs.close();
  };

  return {
    request,
    shown: last.current,
    close,
    rootProps: {
      open: request !== null,
      onOpenChange: open => {
        if (!open) close();
      }
    },
    contentProps: {
      onOpenAutoFocus: event => optionsRef.current.onOpenAutoFocus?.(event),
      onCloseAutoFocus: event => {
        event.preventDefault();
        const from = dialogs.opener.current;
        const fallback = optionsRef.current.fallbackFocus?.() ?? document.getElementById('main');
        const target = from !== null && from.isConnected ? from : fallback;
        target?.focus();
      },
      onEscapeKeyDown: guard,
      onPointerDownOutside: guard,
      onInteractOutside: guard,
      onKeyDown: event => {
        // A key that the operator holds down repeats. A repeat must not press a button of the dialog.
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
      }
    }
  };
}
