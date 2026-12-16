// The RPC endpoint sheet: set the endpoint of a served chain, reset it to the deploy endpoint, remove a chain that only
// the dashboard serves, or add a chain. The rules and the sentences are in rpc-model.ts.
//
// The URL is a secret: it usually holds an API key.
// - The field hides the text by default; a button shows it. No autocomplete, no spell check.
// - The field is uncontrolled: React never writes the URL into an attribute of the page. The URL lives only in the
//   field and in the state of this sheet, and both go when the sheet closes. No toast, error text, log, hash or storage
//   holds it (an error text from the Worker goes through redactSecret).
// - An edit starts from an empty field: the page knows only the host of the endpoint in effect.
// The write, the time limit, the session rule and the read after an unknown outcome are those of the targets sheet.
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';

import { motion } from 'framer-motion';
import { CircleAlertIcon, EyeIcon, EyeOffIcon, Trash2Icon, RotateCcwIcon, TriangleAlertIcon } from 'lucide-react';

import { ConfirmDialog } from '@/components/confirm-dialog';
import { DialogMessage } from '@/components/dialog-message';
import { InlineError } from '@/components/inline-error';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { postRpc } from '@/lib/api';
import type { RpcView } from '@/lib/api';
import { outcomeUnknown, writeWithTimeout } from '@/lib/control-model';
import { useDialogSlot } from '@/lib/dialogs';
import { SESSION_TEXT, SIGN_IN_LABEL, SIGN_IN_PATH, isSessionError } from '@/lib/errors';
import { useChain, useNow, useOverview, useOverviewActions } from '@/lib/overview-store';
import { cn } from '@/lib/utils';
import { writeDone } from '@/lib/write-toast';

import { CHAINS_CARD_ID } from './chains-config-card';
import {
  RPC_ADD_TEXT,
  RPC_BUSY_LABEL,
  RPC_SECRET_TEXT,
  RPC_TRUST_TEXT,
  checkChainId,
  checkRpcUrl,
  redactSecret,
  rpcChangeText,
  rpcDoneText,
  rpcErrorText,
  rpcOutcome,
  rpcRemoveView,
  rpcSheetTitle,
  rpcSourceText,
  rpcWhatText,
  type RpcRemoveView
} from './rpc-model';

/** `edit`: the operator types. `saving`: the write is out. `failed`: it failed. `session`: the session ended. */
type Phase = 'edit' | 'saving' | 'failed' | 'session';
/** The confirm of a reset or a removal. */
type RemovePhase = 'closed' | 'confirm' | 'sending' | 'failed' | 'session';

interface SheetState {
  phase: Phase;
  /** The sentence of the last failure. It never holds the URL. */
  failureText: string;
  /** The URL that the operator typed. Cleared when the sheet closes. */
  url: string;
  chainIdText: string;
  /** The operator tried to save, or left a field: the field checks show. */
  touchedUrl: boolean;
  touchedChain: boolean;
  /** The field shows the URL as text. */
  shown: boolean;
  removePhase: RemovePhase;
  removeText: string;
  /** A new value makes a new, empty URL field. */
  fieldKey: number;
}

const INITIAL: SheetState = {
  phase: 'edit',
  failureText: '',
  url: '',
  chainIdText: '',
  touchedUrl: false,
  touchedChain: false,
  shown: false,
  removePhase: 'closed',
  removeText: '',
  fieldKey: 0
};

const ids = { chain: 'rpc-chain-id', url: 'rpc-url', urlHint: 'rpc-url-hint', urlError: 'rpc-url-error' };

function visibleElement(selector: string): HTMLElement | null {
  const found = [...document.querySelectorAll(selector)].find(
    (node): node is HTMLElement => node instanceof HTMLElement && node.getClientRects().length > 0
  );
  return found ?? null;
}

/** The row of a chain in the chains card (table or list, the one on screen), else the card. */
function rowOrCard(chainId: number | null): HTMLElement | null {
  const row = chainId === null ? null : visibleElement(`[data-chain-target="${chainId}"]`);
  return row ?? document.getElementById(CHAINS_CARD_ID);
}

/** A short fade in of the content. With reduced motion only the fade stays. */
function FadeIn({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15, ease: 'easeOut' }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export function RpcSheet() {
  const [state, setState] = useState<SheetState>(INITIAL);
  const [opened, setOpened] = useState<object | null>(null);
  // The phases for canClose, which runs outside a render: it must see a change at once.
  const busyRef = useRef(false);
  const chainInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  /** Where the focus goes when the sheet closes after a write. Null: back to the opener. */
  const focusAfter = useRef<(() => HTMLElement | null) | null>(null);
  /** A chain that the page added: its row gets the focus when the overview read shows it. */
  const [focusNewChain, setFocusNewChain] = useState<number | null>(null);

  const slot = useDialogSlot('rpc', {
    canClose: () => !busyRef.current,
    fallbackFocus: () => document.getElementById(CHAINS_CARD_ID),
    onOpenAutoFocus: event => {
      event.preventDefault();
      (chainInputRef.current ?? urlInputRef.current)?.focus();
    }
  });
  const request = slot.shown;
  const adding = request !== null && request.chainId === null;
  const chain = useChain(request?.chainId ?? null);
  const overview = useOverview();
  const served = overview?.chains.map(item => item.chainId) ?? [];
  const { applyRpc, endSession, refresh } = useOverviewActions();
  const now = useNow(15_000);
  const urlHintId = useId();

  // A new open: an empty form. The URL of an earlier open is gone.
  if (slot.request !== null && opened !== slot.request) {
    setOpened(slot.request);
    busyRef.current = false;
    setState(current => ({ ...INITIAL, fieldKey: current.fieldKey + 1 }));
  }

  // The row of an added chain shows after the overview read: move the focus there if it is still on the card.
  useEffect(() => {
    if (focusNewChain === null) return undefined;
    const row = visibleElement(`[data-chain-target="${focusNewChain}"]`);
    const active = document.activeElement;
    if (row !== null) {
      if (active === document.body || active === document.getElementById(CHAINS_CARD_ID)) row.focus();
      setFocusNewChain(null);
      return undefined;
    }
    const timer = window.setTimeout(() => setFocusNewChain(null), 15_000);
    return () => window.clearTimeout(timer);
  }, [focusNewChain, overview]);

  const patch = (next: Partial<SheetState>) => setState(current => ({ ...current, ...next }));

  const rpc: RpcView | null = chain?.rpc ?? null;
  const chainName = chain?.name ?? null;
  const missing = !adding && request !== null && chain === null;
  const remove: RpcRemoveView | null = adding || chainName === null ? null : rpcRemoveView(rpc, chainName);

  const urlProblem = checkRpcUrl(state.url);
  const chainCheck = checkChainId(state.chainIdText, served);
  const urlError = state.touchedUrl ? urlProblem : null;
  const chainError = adding && state.touchedChain ? chainCheck.error : null;
  const saving = state.phase === 'saving';
  const locked = saving || state.phase === 'session' || state.removePhase === 'sending';

  const close = () => {
    if (busyRef.current) return;
    // The URL goes with the sheet.
    setState(current => ({ ...INITIAL, fieldKey: current.fieldKey + 1 }));
    slot.close();
  };

  const rootProps = {
    open: slot.rootProps.open,
    onOpenChange: (open: boolean) => {
      if (!open) close();
    }
  };

  const contentProps = {
    ...slot.contentProps,
    onCloseAutoFocus: (event: Event) => {
      const pick = focusAfter.current;
      focusAfter.current = null;
      const target = pick === null ? null : pick();
      if (target === null) {
        slot.contentProps.onCloseAutoFocus(event);
        return;
      }
      event.preventDefault();
      target.focus();
    }
  };

  /** A write succeeded: apply it, say it, and close with the focus on the row of the chain. */
  const finish = (
    chainId: number,
    name: string,
    url: string | null,
    answer: RpcView | null,
    logged: boolean | null
  ) => {
    const outcome = rpcOutcome(adding, url, answer);
    applyRpc(chainId, answer);
    writeDone(rpcDoneText(outcome, name, chainId, answer), logged);
    busyRef.current = false;
    focusAfter.current = () => rowOrCard(outcome === 'removed' ? null : chainId);
    if (outcome === 'added') setFocusNewChain(chainId);
    setState(current => ({ ...INITIAL, fieldKey: current.fieldKey + 1 }));
    slot.close();
  };

  const fail = (error: unknown, secret: string, removing: boolean) => {
    busyRef.current = false;
    const session = isSessionError(error);
    if (session) endSession();
    if (outcomeUnknown(error)) refresh().catch(() => {});
    const text = redactSecret(rpcErrorText(error), secret);
    if (removing) patch({ removePhase: session ? 'session' : 'failed', removeText: session ? SESSION_TEXT : text });
    else patch({ phase: session ? 'session' : 'failed', failureText: session ? SESSION_TEXT : text });
  };

  const save = async () => {
    if (request === null || locked) return;
    const url = state.url.trim();
    const chainId = adding ? chainCheck.chainId : request.chainId;
    if (checkRpcUrl(url) !== null || chainId === null) {
      patch({ touchedUrl: true, touchedChain: true });
      (adding && chainCheck.error !== null ? chainInputRef.current : urlInputRef.current)?.focus();
      return;
    }
    const name = chainName ?? `chain ${chainId}`;
    busyRef.current = true;
    patch({ phase: 'saving', failureText: '' });
    try {
      const answer = await writeWithTimeout(signal => postRpc({ chainId, url }, signal));
      if (answer.chainId !== chainId) throw new Error('The answer names another chain.');
      finish(chainId, name, url, answer.rpc, answer.logged);
    } catch (error) {
      fail(error, url, false);
    }
  };

  const sendRemove = async () => {
    if (request === null || request.chainId === null || chainName === null) return;
    const chainId = request.chainId;
    busyRef.current = true;
    patch({ removePhase: 'sending', removeText: '' });
    try {
      const answer = await writeWithTimeout(signal => postRpc({ chainId, url: null }, signal));
      if (answer.chainId !== chainId) throw new Error('The answer names another chain.');
      patch({ removePhase: 'closed' });
      finish(chainId, chainName, null, answer.rpc, answer.logged);
    } catch (error) {
      fail(error, '', true);
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    // form-action 'none' blocks a real submit: the sheet sends the request itself.
    event.preventDefault();
    if (state.phase === 'session') {
      window.location.assign(SIGN_IN_PATH);
      return;
    }
    save().catch(() => {});
  };

  const primaryLabel = (() => {
    switch (state.phase) {
      case 'saving':
        return RPC_BUSY_LABEL;
      case 'session':
        return SIGN_IN_LABEL;
      case 'failed':
        return 'Try again';
      default:
        return 'Check and save';
    }
  })();

  return (
    <Sheet {...rootProps}>
      <SheetContent {...contentProps} className="w-full gap-0 p-0 sm:max-w-lg" aria-busy={saving || undefined}>
        <SheetHeader className="shrink-0 gap-1 border-b px-4 pt-4 pb-3 pr-12 sm:px-6">
          <SheetTitle>{rpcSheetTitle(adding ? null : (chainName ?? 'this chain'))}</SheetTitle>
          <SheetDescription>
            {adding ? 'Serve a new chain through an RPC endpoint.' : `Chain ID ${request?.chainId ?? ''}`}
          </SheetDescription>
        </SheetHeader>

        <form
          noValidate
          onSubmit={onSubmit}
          className="flex min-h-0 flex-1 flex-col"
          aria-label={rpcSheetTitle(adding ? null : chainName)}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
            {missing ? (
              <DialogMessage tone="low" text="The Worker no longer serves this chain. Close the sheet." />
            ) : (
              <FadeIn className="flex flex-col gap-5">
                {adding ? null : <PresentEndpoint rpc={rpc} now={now} />}

                {adding ? (
                  <div className="flex flex-col gap-2">
                    <Label htmlFor={ids.chain}>Chain ID</Label>
                    <Input
                      ref={chainInputRef}
                      id={ids.chain}
                      className="numeric max-w-48"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="59144"
                      value={state.chainIdText}
                      disabled={locked}
                      aria-invalid={chainError !== null || undefined}
                      aria-describedby={chainError === null ? undefined : 'rpc-chain-error'}
                      onChange={event => patch({ chainIdText: event.target.value })}
                      onBlur={() => {
                        if (state.chainIdText.trim() !== '') patch({ touchedChain: true });
                      }}
                    />
                    <InlineError id="rpc-chain-error" className="text-xs">
                      {chainError}
                    </InlineError>
                  </div>
                ) : null}

                <div className="flex flex-col gap-2">
                  <Label htmlFor={ids.url}>{adding ? 'Endpoint URL' : 'New endpoint URL'}</Label>
                  <div className="relative">
                    <Input
                      key={state.fieldKey}
                      ref={urlInputRef}
                      id={ids.url}
                      type={state.shown ? 'text' : 'password'}
                      className="pr-10 font-mono text-[0.8125rem] tracking-tight"
                      autoComplete="off"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      data-1p-ignore=""
                      data-lpignore="true"
                      data-bwignore=""
                      data-form-type="other"
                      placeholder="https://"
                      maxLength={4096}
                      disabled={locked}
                      aria-invalid={urlError !== null || undefined}
                      aria-describedby={cn(urlHintId, urlError !== null && ids.urlError)}
                      onChange={event => patch({ url: event.target.value })}
                      onBlur={() => {
                        if (state.url.trim() !== '') patch({ touchedUrl: true });
                      }}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground absolute top-0.5 right-0.5 size-8"
                      aria-label={state.shown ? 'Hide the URL' : 'Show the URL'}
                      aria-pressed={state.shown}
                      aria-controls={ids.url}
                      onClick={() => patch({ shown: !state.shown })}
                    >
                      {state.shown ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                    </Button>
                  </div>
                  <InlineError id={ids.urlError} className="text-xs">
                    {urlError}
                  </InlineError>
                  <p id={urlHintId} className="text-muted-foreground text-xs">
                    {RPC_SECRET_TEXT}
                  </p>
                </div>

                <div className="flex flex-col gap-2 text-sm">
                  <p>{rpcWhatText(adding ? chainCheck.chainId : (request?.chainId ?? null))}</p>
                  {adding ? <p>{RPC_ADD_TEXT}</p> : null}
                </div>

                <Alert variant="warning" role="presentation">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription className="text-foreground">{RPC_TRUST_TEXT}</AlertDescription>
                </Alert>

                {remove === null ? null : (
                  <RemoveSection
                    view={remove}
                    locked={locked}
                    onPress={() => patch({ removePhase: 'confirm', removeText: '' })}
                  />
                )}
              </FadeIn>
            )}
          </div>

          <div className="bg-background flex shrink-0 flex-col gap-3 border-t px-4 py-3 sm:px-6">
            <div aria-live="polite" className="empty:hidden">
              {state.phase === 'failed' || state.phase === 'session' ? (
                <p className="text-destructive flex items-start gap-1.5 text-sm">
                  <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{state.failureText}</span>
                </p>
              ) : null}
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="outline" aria-disabled={busyRef.current || undefined} onClick={close}>
                Close
              </Button>
              <Button type="submit" aria-disabled={saving || missing || undefined} aria-busy={saving || undefined}>
                {saving ? <Spinner aria-hidden="true" className="motion-reduce:animate-none" /> : null}
                {primaryLabel}
              </Button>
            </div>
          </div>
        </form>

        {remove === null ? null : (
          <ConfirmDialog
            open={state.removePhase !== 'closed'}
            onOpenChange={open => {
              if (!open && state.removePhase !== 'sending') patch({ removePhase: 'closed' });
            }}
            title={remove.title}
            description={
              <ul className="text-foreground marker:text-muted-foreground flex list-disc flex-col gap-1.5 pl-5">
                {remove.points.map(point => (
                  <li key={point}>{point}</li>
                ))}
              </ul>
            }
            confirmLabel={removeConfirmLabel(state.removePhase, remove)}
            busyLabel={remove.kind === 'remove' ? 'Removing' : 'Resetting'}
            tone="destructive"
            busy={state.removePhase === 'sending'}
            onConfirm={() => {
              if (state.removePhase === 'session') {
                window.location.assign(SIGN_IN_PATH);
                return;
              }
              sendRemove().catch(() => {});
            }}
          >
            <div aria-live="polite" className="empty:hidden">
              {state.removeText === '' ? null : <DialogMessage tone="critical" text={state.removeText} />}
            </div>
          </ConfirmDialog>
        )}
      </SheetContent>
    </Sheet>
  );
}

function removeConfirmLabel(phase: RemovePhase, view: RpcRemoveView): string {
  switch (phase) {
    case 'failed':
      return 'Try again';
    case 'session':
      return SIGN_IN_LABEL;
    default:
      return view.confirmLabel;
  }
}

/** The endpoint in effect: its host, where it comes from, and who set it. */
function PresentEndpoint({ rpc, now }: { rpc: RpcView | null; now: number }) {
  if (rpc === null) return null;
  const detail = rpcChangeText(rpc, now);
  return (
    <section aria-labelledby="rpc-present-title" className="bg-muted/30 flex flex-col gap-1.5 rounded-lg border p-3">
      <h3 id="rpc-present-title" className="text-muted-foreground text-xs font-medium">
        Endpoint in effect
      </h3>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 font-mono text-[0.8125rem] break-all">{rpc.host}</span>
        <Badge variant="outline" className={cn('font-normal', rpc.source === 'deploy' && 'text-muted-foreground')}>
          {rpcSourceText(rpc)}
        </Badge>
      </div>
      {detail === null ? null : <p className="text-muted-foreground text-xs">{detail}</p>}
      <p className="text-muted-foreground text-xs">
        {rpc.hasDeploy
          ? 'The deploy config has an endpoint for this chain.'
          : 'The deploy config has no endpoint for this chain.'}
      </p>
    </section>
  );
}

function RemoveSection({ view, locked, onPress }: { view: RpcRemoveView; locked: boolean; onPress: () => void }) {
  const IconOf = view.kind === 'remove' ? Trash2Icon : RotateCcwIcon;
  return (
    <section aria-labelledby="rpc-remove-title" className="flex flex-col gap-2 border-t pt-4">
      <h3 id="rpc-remove-title" className="text-sm font-semibold">
        {view.kind === 'remove' ? 'Stop serving this chain' : 'Go back to the deploy endpoint'}
      </h3>
      <p className="text-muted-foreground text-sm">{view.points[0]}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive self-start"
        aria-disabled={locked || undefined}
        onClick={() => {
          if (!locked) onPress();
        }}
      >
        <IconOf aria-hidden="true" />
        {view.label}
      </Button>
    </section>
  );
}
