// The gas bridge sheet: send ETH of the relayer on Ethereum to NEAR Intents, which delivers the native coin of another
// served chain to the relayer there. Amount, live quote with its timer, the review of the exact amounts, the two steps
// (the transfer, the delivery) and the result. The flow lives in bridge-controller.ts, outside the sheet: the operator
// can close the sheet while the bridge runs, and the flow bar on the page shows the flow and opens the sheet again.
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';

import { BanIcon, CircleAlertIcon, CircleCheckIcon, CircleXIcon, LogInIcon, TriangleAlertIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Separator } from '@/components/ui/separator';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { BRIDGE_SOURCE_CHAIN_ID, fetchBridgeQuote, fetchBridgeStatus, fetchSwapStatus, postBridge } from '@/lib/api';
import type { Chain, ChainOk, Overview } from '@/lib/api';
import { nativeBalance } from '@/lib/bridge-sources';
import { useDialogs, useDialogSlot } from '@/lib/dialogs';
import { SIGN_IN_PATH } from '@/lib/errors';
import { formatCount, toBigInt } from '@/lib/format';
import { useNow, useOverviewActions, useOverviewState } from '@/lib/overview-store';
import { writeDone } from '@/lib/write-toast';

import { AmountField } from './amount-field';
import { bridgeController } from './bridge-controller';
import type { BridgeSnapshot } from './bridge-controller';
import type { BridgePhase } from './bridge-machine';
import {
  DASH,
  RUNNING_TEXT,
  amountNote,
  countdown,
  editNotice,
  effectView,
  exactText,
  flowActive,
  flowBarView,
  footerView,
  nativeText,
  progressText,
  quotePanel,
  quoteUsable,
  readAmount,
  resultView,
  reviewView,
  sheetState,
  shownPhase,
  stepRows
} from './bridge-model';
import type { BridgeTextContext, ResultView } from './bridge-model';
import { FlowBar } from './flow-bar';
import { QuoteCard } from './quote-card';
import { StepList } from './step-list';
import { useBridgeSnapshot } from './use-bridge';

interface FocusRefs {
  input: RefObject<HTMLInputElement>;
  primary: RefObject<HTMLButtonElement>;
  heading: RefObject<HTMLHeadingElement>;
}

/** Focus the part that fits the phase: the field to edit, the action while it runs, the result at the end. */
function focusForPhase(refs: FocusRefs): void {
  const snapshot = bridgeController.getSnapshot();
  switch (shownPhase(snapshot.flow, snapshot.sessionOver)) {
    case 'edit':
    case 'failed': {
      const input = refs.input.current;
      if (input !== null && !input.disabled) {
        input.focus();
        input.select();
        return;
      }
      break;
    }
    case 'running':
      refs.primary.current?.focus();
      return;
    default:
      break;
  }
  const target = refs.heading.current ?? refs.primary.current;
  target?.focus();
}

/**
 * The Bridge gas action of a chain card, when the opener left the page. The card marks the button with
 * `data-action="bridge"`. Null on a tab with no chain cards.
 */
function chainBridgeButton(chainId: number | null): HTMLElement | null {
  if (chainId === null) return null;
  const button = document.querySelector(`[data-chain-id="${chainId}"] [data-action="bridge"]`);
  return button instanceof HTMLElement ? button : null;
}

function chainOf(overview: Overview | null, chainId: number | null): Chain | null {
  if (overview === null || chainId === null) return null;
  return overview.chains.find(chain => chain.chainId === chainId) ?? null;
}

export function BridgeSheet() {
  const snapshot = useBridgeSnapshot();
  const overviewState = useOverviewState();
  const actions = useOverviewActions();
  const dialogs = useDialogs();
  const overviewRef = useRef<Overview | null>(overviewState.overview);
  overviewRef.current = overviewState.overview;
  const barButton = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const refs = useMemo<FocusRefs>(
    () => ({ input: inputRef, primary: primaryRef, heading: headingRef }),
    [inputRef, primaryRef, headingRef]
  );
  const slot = useDialogSlot('bridge', {
    fallbackFocus: () => barButton.current ?? chainBridgeButton(bridgeController.getSnapshot().toChainId),
    onOpenAutoFocus: event => {
      event.preventDefault();
      window.requestAnimationFrame(() => focusForPhase(refs));
    }
  });

  useEffect(() => {
    bridgeController.setDeps({
      fetchBridgeQuote,
      postBridge,
      fetchSwapStatus,
      fetchBridgeStatus: depositAddress => fetchBridgeStatus(depositAddress),
      getOverview: () => overviewRef.current,
      onSessionEnd: actions.endSession,
      onActivity: () => {
        actions.refresh().catch(() => {});
      },
      // The flow shows its own progress: no success toast, only the warning when the change log missed the bridge.
      onWrite: logged => writeDone(null, logged),
      now: () => Date.now()
    });
  }, [actions]);

  // Open and close the flow with the sheet. A layout effect: the sheet never paints the state of another flow.
  const request = slot.request;
  useLayoutEffect(() => {
    if (request === null) bridgeController.close();
    else bridgeController.open(request.toChainId);
  }, [request]);

  // No request runs after the session ended.
  useEffect(() => {
    if (overviewState.sessionEnded) bridgeController.sessionEnded();
  }, [overviewState.sessionEnded]);

  // While the sheet is open, a quote whose time is over is read again.
  useEffect(() => {
    if (!snapshot.sheetOpen) return undefined;
    const id = window.setInterval(() => bridgeController.tick(), 1000);
    return () => window.clearInterval(id);
  }, [snapshot.sheetOpen]);

  // A new quote with the focus on no control: the focus goes to the primary action.
  useEffect(() => {
    if (!bridgeController.getSnapshot().sheetOpen || snapshot.quote === null) return;
    const active = document.activeElement;
    const lost = active === null || active === document.body || active.getAttribute('data-slot') === 'sheet-content';
    if (lost) refs.primary.current?.focus();
  }, [snapshot.quote, refs]);

  // The flow reached its result while the sheet is open: the focus goes to the result heading.
  const phase = shownPhase(snapshot.flow, snapshot.sessionOver);
  const lastPhase = useRef<BridgePhase>(phase);
  useEffect(() => {
    const previous = lastPhase.current;
    lastPhase.current = phase;
    if (previous === phase || !bridgeController.getSnapshot().sheetOpen) return;
    const ended = phase === 'done' || phase === 'session' || (phase === 'failed' && previous === 'running');
    if (ended) window.requestAnimationFrame(() => refs.heading.current?.focus());
  }, [phase, refs]);

  const overview = overviewState.overview;
  const to = chainOf(overview, snapshot.toChainId);
  const from = chainOf(overview, BRIDGE_SOURCE_CHAIN_ID);
  const barView =
    slot.request !== null || !flowActive(snapshot.flow, snapshot.dismissed) || to === null || from === null
      ? null
      : flowBarView(snapshot.flow, from, to);

  return (
    <>
      <Sheet {...slot.rootProps}>
        <SheetContent {...slot.contentProps} className="w-full gap-0 p-0 sm:max-w-lg">
          <SheetBody
            snapshot={snapshot}
            overview={overview}
            receivedAt={overviewState.receivedAt}
            refs={refs}
            onClose={slot.close}
          />
        </SheetContent>
      </Sheet>
      <FlowBar
        ref={barButton}
        view={barView}
        onShow={opener => {
          const target = bridgeController.getSnapshot().toChainId;
          if (target !== null) dialogs.openBridge(target, { opener });
        }}
      />
    </>
  );
}

interface SheetBodyProps {
  snapshot: BridgeSnapshot;
  overview: Overview | null;
  receivedAt: number;
  refs: FocusRefs;
  onClose: () => void;
}

function SheetBody({ snapshot, overview, receivedAt, refs, onClose }: SheetBodyProps) {
  const view = sheetState(
    overview?.chains ?? null,
    snapshot.toChainId,
    overview?.limits ?? null,
    snapshot.flow.request !== null
  );
  const to = chainOf(overview, snapshot.toChainId);
  const title = to === null ? 'Bridge gas' : `Bridge gas to ${to.name}`;
  const description =
    view.kind === 'ready'
      ? `Send ${view.from.native.symbol} on ${view.from.name}. NEAR Intents delivers ${view.to.native.symbol} to the relayer on ${view.to.name}.`
      : 'Move ETH of the relayer on Ethereum to the gas of another chain.';

  return (
    <>
      <SheetHeader className="border-b px-6 py-4 pr-12">
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription>{description}</SheetDescription>
      </SheetHeader>
      {view.kind === 'loading' ? <LoadingBody /> : null}
      {view.kind === 'blocked' ? (
        <div className="flex flex-1 flex-col overflow-y-auto px-6 py-5">
          <Empty className="border md:p-8">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BanIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle className="text-base">
                <h3 ref={refs.heading} tabIndex={-1} className="outline-none">
                  {view.title}
                </h3>
              </EmptyTitle>
              <EmptyDescription>{view.text}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : null}
      {view.kind === 'ready' && overview !== null ? (
        <ReadyBody
          snapshot={snapshot}
          from={view.from}
          to={view.to}
          overview={overview}
          receivedAt={receivedAt}
          refs={refs}
          onClose={onClose}
        />
      ) : null}
    </>
  );
}

function LoadingBody() {
  return (
    <div className="flex flex-1 flex-col gap-5 px-6 py-5" aria-hidden="true">
      <Skeleton className="h-16 w-full rounded-lg" />
      <Skeleton className="h-4 w-28" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-64 w-full rounded-xl" />
    </div>
  );
}

interface ReadyBodyProps {
  snapshot: BridgeSnapshot;
  from: ChainOk;
  to: ChainOk;
  overview: Overview;
  receivedAt: number;
  refs: FocusRefs;
  onClose: () => void;
}

function ReadyBody({ snapshot, from, to, overview, receivedAt, refs, onClose }: ReadyBodyProps) {
  const now = useNow(1000);
  const maxBridgeUsd = overview.limits.maxBridgeUsd;
  const context: BridgeTextContext = { maxBridgeUsd, fromName: from.name };
  const { flow, quote } = snapshot;
  const phase = shownPhase(flow, snapshot.sessionOver);
  const editable = phase === 'edit' || phase === 'failed';
  const amount = readAmount(snapshot.amountText, from, maxBridgeUsd);
  const usable = quoteUsable(quote, amount, to.chainId, now);
  const panel = quotePanel({
    quote,
    loading: snapshot.quoteLoading,
    error: snapshot.quoteError,
    amount,
    editable,
    context
  });
  const timer = countdown(quote, snapshot.quoteAt, now, snapshot.quoteLoading, phase);
  // After the confirm, a fresh overview already holds the new balances: the "now" side keeps the balances at the confirm.
  const afterConfirm = flow.phase === 'running' || flow.phase === 'done' || flow.phase === 'failed';
  const atConfirm = afterConfirm ? snapshot.balancesAtConfirm : null;
  const fromNow = atConfirm?.from ?? nativeBalance(from);
  const toNow = atConfirm?.to ?? nativeBalance(to);
  const result = resultView(flow, phase, from, to, context);
  const notice = editNotice(flow, phase, context);
  const footer = footerView({
    phase,
    needsQuote: flow.needsQuote,
    usable,
    quote,
    quoteLoading: snapshot.quoteLoading,
    expired: timer.expired,
    amount,
    quoteFailed: panel.mode === 'error'
  });
  const review = reviewView(quote, usable, from, to);
  const amountIn = toBigInt(flow.request?.amountIn ?? null) ?? (amount.ok ? amount.value : null);
  const steps = stepRows(flow, phase, from, to, amountIn);
  const progress = phase === 'running' ? progressText(flow, from, to) : '';
  const freshBalance = snapshot.finishedAt !== null && receivedAt >= snapshot.finishedAt;
  const sentFirst = flow.request !== null && flow.phase !== 'edit';
  const stepList = <StepList rows={steps} progress={progress} trouble={flow.pollTrouble} />;

  const onPrimary = () => {
    switch (footer.action) {
      case 'confirm':
        if (!footer.disabled) bridgeController.confirm();
        return;
      case 'close':
        onClose();
        return;
      default:
        return;
    }
  };

  return (
    <>
      <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
        {result !== null ? (
          <ResultNotice
            result={result}
            from={from}
            to={to}
            headingRef={refs.heading}
            balance={phase === 'done' ? (freshBalance ? 'fresh' : 'reading') : 'none'}
          />
        ) : null}
        {notice !== '' ? (
          <Alert variant="warning">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription className="text-foreground">{notice}</AlertDescription>
          </Alert>
        ) : null}
        {/* After a confirm, the steps come first: they are what the operator follows. */}
        {sentFirst ? stepList : null}
        <AmountField
          ref={refs.input}
          from={from}
          to={to}
          balance={exactText(fromNow, from.native.decimals)}
          value={snapshot.amountText}
          note={amountNote(from, maxBridgeUsd)}
          error={editable && !amount.ok ? amount.text : ''}
          editable={editable}
          onChange={text => bridgeController.setAmount(text)}
          onEnter={onPrimary}
        />
        <QuoteCard
          from={from}
          to={to}
          relayer={overview.relayer}
          quote={quote}
          panel={panel}
          countdown={timer}
          effect={effectView(from, to, quote, fromNow, toNow)}
          confirmed={phase === 'running' || phase === 'done'}
          onRetry={editable ? () => bridgeController.retryQuote() : null}
        />
        {sentFirst ? null : stepList}
      </div>
      <SheetFooter className="bg-background mt-0 gap-3 border-t px-6 py-4">
        {editable ? <ReviewLines review={review} /> : null}
        {phase === 'running' ? <p className="text-muted-foreground text-sm">{RUNNING_TEXT}</p> : null}
        <PrimaryAction footer={footer} primaryRef={refs.primary} onClick={onPrimary} />
        {editable ? (
          <p id="br-confirm-note" className="text-muted-foreground min-h-4 text-xs">
            {footer.disabled ? footer.reason : (review?.sends ?? '')}
          </p>
        ) : null}
      </SheetFooter>
    </>
  );
}

function ReviewLines({ review }: { review: ReturnType<typeof reviewView> }) {
  return (
    <dl className="flex flex-col gap-1 text-sm" aria-label="Review">
      <div className="flex items-baseline justify-between gap-4">
        <dt className="text-muted-foreground">You send</dt>
        <dd className="numeric text-right font-medium">{review?.send ?? DASH}</dd>
      </div>
      <div className="flex items-baseline justify-between gap-4">
        <dt className="text-muted-foreground">You receive at least</dt>
        <dd className="numeric text-right font-medium">{review?.minimum ?? DASH}</dd>
      </div>
    </dl>
  );
}

function PrimaryAction({
  footer,
  primaryRef,
  onClick
}: {
  footer: ReturnType<typeof footerView>;
  primaryRef: RefObject<HTMLButtonElement>;
  onClick: () => void;
}) {
  if (footer.action === 'sign-in') {
    // A link, not a button: it takes no button ref. After a session end the focus goes to the result heading.
    return (
      <Button asChild size="lg" className="w-full">
        <a href={SIGN_IN_PATH}>
          <LogInIcon aria-hidden="true" />
          {footer.label}
        </a>
      </Button>
    );
  }
  return (
    <Button
      ref={primaryRef}
      type="button"
      size="lg"
      className="w-full"
      aria-disabled={footer.disabled || undefined}
      aria-describedby={footer.action === 'confirm' ? 'br-confirm-note' : undefined}
      aria-busy={footer.busy || undefined}
      onClick={onClick}
    >
      {footer.busy ? <Spinner aria-hidden="true" className="motion-reduce:animate-none" /> : null}
      {footer.label}
    </Button>
  );
}

function ResultIcon({ tone }: { tone: ResultView['tone'] }) {
  switch (tone) {
    case 'success':
      return <CircleCheckIcon aria-hidden="true" />;
    case 'critical':
      return <CircleXIcon aria-hidden="true" />;
    default:
      return <CircleAlertIcon aria-hidden="true" />;
  }
}

function alertVariant(tone: ResultView['tone']): 'success' | 'destructive' | 'warning' {
  switch (tone) {
    case 'success':
      return 'success';
    case 'critical':
      return 'destructive';
    default:
      return 'warning';
  }
}

function ResultNotice({
  result,
  from,
  to,
  headingRef,
  balance
}: {
  result: ResultView;
  from: ChainOk;
  to: ChainOk;
  headingRef: RefObject<HTMLHeadingElement>;
  /** The gas balance after a done flow: `fresh` from an overview read after it, `reading` before that. */
  balance: 'fresh' | 'reading' | 'none';
}) {
  return (
    <Alert variant={alertVariant(result.tone)} role="status">
      <ResultIcon tone={result.tone} />
      <h3 ref={headingRef} tabIndex={-1} className="col-start-2 font-medium outline-none">
        {result.title}
      </h3>
      <AlertDescription className="text-foreground gap-2">
        {result.text === '' ? null : <p>{result.text}</p>}
        {balance === 'fresh' ? <GasNow chain={to} /> : null}
        {balance === 'reading' ? (
          <p className="text-muted-foreground flex items-center gap-1.5">
            <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
            Reading the new gas balance
          </p>
        ) : null}
        {result.depositAddress !== null ? (
          <>
            <Separator className="my-1" />
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="text-muted-foreground">Deposit address</span>
              <AddressText value={result.depositAddress} explorerBase={from.explorerAddressUrl} copy />
            </span>
          </>
        ) : null}
        {result.txHash !== null ? (
          <>
            <Separator className="my-1" />
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="text-muted-foreground">Transaction</span>
              <AddressText value={result.txHash} explorerBase={result.explorerTxUrl} copy />
            </span>
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function GasNow({ chain }: { chain: ChainOk }) {
  const left = chain.gas.relaysLeft;
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <span className="text-muted-foreground">Gas balance on {chain.name} now</span>
      <span className="numeric font-medium">
        {nativeText(nativeBalance(chain), chain.native.decimals)}
        <span className="text-muted-foreground ml-1 font-sans text-[0.85em]">{chain.native.symbol}</span>
      </span>
      {left === null ? null : (
        <span className="text-muted-foreground">
          <span className="numeric text-foreground">{formatCount(left)}</span> relays left
        </span>
      )}
    </p>
  );
}
