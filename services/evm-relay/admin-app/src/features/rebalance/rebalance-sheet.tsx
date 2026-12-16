// The rebalance sheet: sell a stablecoin of the relayer for the native gas token. Amount, live quote with its timer,
// the review of the exact amounts, the transaction steps (reset, approve, swap) and the result. The flow lives in
// rebalance-controller.ts, outside the sheet: the operator can close the sheet while a transaction is pending, and
// the flow bar on the page shows the flow and opens the sheet again.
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
import { fetchQuote, fetchSwapStatus, postSwap } from '@/lib/api';
import type { Chain, ChainOk, Overview, TokenBalance } from '@/lib/api';
import { useDialogs, useDialogSlot } from '@/lib/dialogs';
import { SIGN_IN_PATH } from '@/lib/errors';
import { formatCount, toBigInt } from '@/lib/format';
import { useChain, useNow, useOverviewActions, useOverviewState } from '@/lib/overview-store';
import type { FlowPhase } from '@/lib/rebalance-machine';
import { writeDone } from '@/lib/write-toast';

import { AmountField } from './amount-field';
import { FlowBar } from './flow-bar';
import { QuoteCard } from './quote-card';
import { rebalanceController } from './rebalance-controller';
import type { RebalanceSnapshot } from './rebalance-controller';
import {
  DASH,
  RUNNING_TEXT,
  amountNote,
  countdown,
  editNotice,
  effectView,
  findToken,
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
  stepRows,
  tokenOptions
} from './rebalance-model';
import type { ResultView } from './rebalance-model';
import { StepList } from './step-list';
import { useRebalanceSnapshot } from './use-rebalance';

interface FocusRefs {
  input: RefObject<HTMLInputElement>;
  primary: RefObject<HTMLButtonElement>;
  heading: RefObject<HTMLHeadingElement>;
}

/** Focus the part that fits the phase: the field to edit, the action while it runs, the result at the end. */
function focusForPhase(refs: FocusRefs): void {
  const snapshot = rebalanceController.getSnapshot();
  const phase = shownPhase(snapshot.flow, snapshot.sessionOver);
  switch (phase) {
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
 * The Rebalance action of a chain card, when the opener left the page. A rebalance changes the balance, so the chain
 * card can draw its action again (for example as "In progress", or as an unavailable action): the focus goes to the
 * new element. The card marks the button with `data-action="rebalance"`. Null on a tab with no chain cards.
 */
function chainRebalanceButton(chainId: number | null): HTMLElement | null {
  if (chainId === null) return null;
  const button = document.querySelector(`[data-chain-id="${chainId}"] [data-action="rebalance"]`);
  return button instanceof HTMLElement ? button : null;
}

export function RebalanceSheet() {
  const snapshot = useRebalanceSnapshot();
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
  const slot = useDialogSlot('rebalance', {
    fallbackFocus: () =>
      barButton.current ?? chainRebalanceButton(rebalanceController.getSnapshot().target?.chainId ?? null),
    onOpenAutoFocus: event => {
      event.preventDefault();
      window.requestAnimationFrame(() => focusForPhase(refs));
    }
  });

  useEffect(() => {
    rebalanceController.setDeps({
      fetchQuote,
      postSwap,
      fetchSwapStatus,
      getOverview: () => overviewRef.current,
      onSessionEnd: actions.endSession,
      onActivity: () => {
        actions.refresh().catch(() => {});
      },
      // The flow shows its own progress: no success toast, only the warning when the change log missed the step.
      onWrite: logged => writeDone(null, logged),
      now: () => Date.now()
    });
  }, [actions]);

  // Open and close the flow with the sheet. A layout effect: the sheet never paints the state of another flow.
  const request = slot.request;
  useLayoutEffect(() => {
    if (request === null) rebalanceController.close();
    else rebalanceController.open(request.chainId, request.token);
  }, [request]);

  // No request runs after the session ended.
  useEffect(() => {
    if (overviewState.sessionEnded) rebalanceController.sessionEnded();
  }, [overviewState.sessionEnded]);

  // While the sheet is open, a quote whose time is over is read again.
  useEffect(() => {
    if (!snapshot.sheetOpen) return undefined;
    const id = window.setInterval(() => rebalanceController.tick(), 1000);
    return () => window.clearInterval(id);
  }, [snapshot.sheetOpen]);

  // A new quote with the focus on no control (for example after a retry, whose button goes away): the focus goes to
  // the primary action. The focus trap of the sheet puts a lost focus on the sheet itself.
  useEffect(() => {
    if (!rebalanceController.getSnapshot().sheetOpen || snapshot.quote === null) return;
    const active = document.activeElement;
    const lost = active === null || active === document.body || active.getAttribute('data-slot') === 'sheet-content';
    if (lost) refs.primary.current?.focus();
  }, [snapshot.quote, refs]);

  // The flow reached its result while the sheet is open: the focus goes to the result heading.
  const phase = shownPhase(snapshot.flow, snapshot.sessionOver);
  const lastPhase = useRef<FlowPhase>(phase);
  useEffect(() => {
    const previous = lastPhase.current;
    lastPhase.current = phase;
    if (previous === phase || !rebalanceController.getSnapshot().sheetOpen) return;
    const ended = phase === 'done' || phase === 'session' || (phase === 'failed' && previous === 'running');
    if (ended) window.requestAnimationFrame(() => refs.heading.current?.focus());
  }, [phase, refs]);

  const chain = useChain(snapshot.target?.chainId ?? null);
  const barView = flowBar(snapshot, chain, slot.request !== null);

  return (
    <>
      <Sheet {...slot.rootProps}>
        <SheetContent {...slot.contentProps} className="w-full gap-0 p-0 sm:max-w-lg">
          <SheetBody
            snapshot={snapshot}
            chain={chain}
            overview={overviewState.overview}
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
          const target = rebalanceController.getSnapshot().target;
          if (target !== null) dialogs.openRebalance(target.chainId, { token: target.token, opener });
        }}
      />
    </>
  );
}

function flowBar(snapshot: RebalanceSnapshot, chain: Chain | null, sheetOpen: boolean) {
  if (sheetOpen || !flowActive(snapshot.flow, snapshot.dismissed)) return null;
  if (chain === null || chain.status !== 'ok') return null;
  const token = findToken(chain, snapshot.target?.token ?? null);
  if (token === null) return null;
  return flowBarView(snapshot.flow, chain.name, token.symbol, chain.native.symbol);
}

interface SheetBodyProps {
  snapshot: RebalanceSnapshot;
  chain: Chain | null;
  overview: Overview | null;
  receivedAt: number;
  refs: FocusRefs;
  onClose: () => void;
}

function SheetBody({ snapshot, chain, overview, receivedAt, refs, onClose }: SheetBodyProps) {
  const view = sheetState(chain, snapshot.target?.token ?? null, overview?.limits ?? null);
  const title = chain === null ? 'Rebalance' : `Rebalance on ${chain.name}`;
  let description = 'Sell a stablecoin of the relayer for gas.';
  if (view.kind === 'ready') {
    description = `Sell ${view.token.symbol} for ${view.chain.native.symbol} on ${view.chain.name}`;
  }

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
          chain={view.chain}
          token={view.token}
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
      <Skeleton className="h-4 w-28" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-64 w-full rounded-xl" />
    </div>
  );
}

interface ReadyBodyProps {
  snapshot: RebalanceSnapshot;
  chain: ChainOk;
  token: TokenBalance;
  overview: Overview;
  receivedAt: number;
  refs: FocusRefs;
  onClose: () => void;
}

function ReadyBody({ snapshot, chain, token, overview, receivedAt, refs, onClose }: ReadyBodyProps) {
  const now = useNow(1000);
  const limits = overview.limits;
  const { flow, quote } = snapshot;
  const phase = shownPhase(flow, snapshot.sessionOver);
  const editable = phase === 'edit' || phase === 'failed';
  const amount = readAmount(snapshot.amountText, token, limits);
  const usable = quoteUsable(quote, amount, now);
  const panel = quotePanel({
    quote,
    loading: snapshot.quoteLoading,
    error: snapshot.quoteError,
    amount,
    editable,
    limits
  });
  const timer = countdown(quote, now, limits.quoteSeconds, snapshot.quoteLoading, phase);
  // After the confirm, a fresh overview already holds the new balance: the "now" side keeps the balance at the confirm.
  const afterConfirm = flow.phase === 'running' || flow.phase === 'done' || flow.phase === 'failed';
  const balanceNow = (afterConfirm ? snapshot.balanceAtConfirm : null) ?? toBigInt(chain.native.balance) ?? 0n;
  const result = resultView(flow, phase, chain, limits);
  const notice = editNotice(flow, phase, limits);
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
  const review = reviewView(quote, usable, chain, flow);
  const steps = stepRows(flow, token.symbol, chain.native.symbol, phase);
  const progress = progressText(flow, token.symbol, chain.native.symbol);
  const freshBalance = snapshot.finishedAt !== null && receivedAt >= snapshot.finishedAt;
  const sentFirst = flow.request !== null && flow.phase !== 'edit';
  const stepList = <StepList chain={chain} rows={steps} progress={progress} trouble={flow.pollTrouble} />;

  const onPrimary = () => {
    switch (footer.action) {
      case 'confirm':
        if (!footer.disabled) rebalanceController.confirm();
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
            chain={chain}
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
        {/* After a confirm, the transactions come first: they are what the operator follows. */}
        {sentFirst ? stepList : null}
        <AmountField
          ref={refs.input}
          token={token}
          options={tokenOptions(chain, limits)}
          value={snapshot.amountText}
          note={amountNote(token, limits)}
          error={editable && !amount.ok ? amount.text : ''}
          editable={editable}
          onChange={text => rebalanceController.setAmount(text)}
          onToken={next => rebalanceController.selectToken(next)}
          onMax={() => {
            rebalanceController.setMax();
            refs.input.current?.focus();
          }}
          onEnter={onPrimary}
        />
        <QuoteCard
          chain={chain}
          limits={limits}
          relayer={overview.relayer}
          quote={quote}
          panel={panel}
          countdown={timer}
          effect={effectView(chain, quote, balanceNow)}
          confirmed={phase === 'running' || phase === 'done'}
          onRetry={editable ? () => rebalanceController.retryQuote() : null}
        />
        {sentFirst ? null : stepList}
      </div>
      <SheetFooter className="bg-background mt-0 gap-3 border-t px-6 py-4">
        {editable ? <ReviewLines review={review} /> : null}
        {phase === 'running' ? <p className="text-muted-foreground text-sm">{RUNNING_TEXT}</p> : null}
        <PrimaryAction footer={footer} primaryRef={refs.primary} onClick={onPrimary} />
        {editable ? (
          <p id="rb-confirm-note" className="text-muted-foreground min-h-4 text-xs">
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
        <dt className="text-muted-foreground">You sell</dt>
        <dd className="numeric font-medium">{review?.pay ?? DASH}</dd>
      </div>
      <div className="flex items-baseline justify-between gap-4">
        <dt className="text-muted-foreground">You receive at least</dt>
        <dd className="numeric font-medium">{review?.minimum ?? DASH}</dd>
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
      aria-describedby={footer.action === 'confirm' ? 'rb-confirm-note' : undefined}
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
  chain,
  headingRef,
  balance
}: {
  result: ResultView;
  chain: ChainOk;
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
        {balance === 'fresh' ? <GasNow chain={chain} /> : null}
        {balance === 'reading' ? (
          <p className="text-muted-foreground flex items-center gap-1.5">
            <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
            Reading the new gas balance
          </p>
        ) : null}
        {result.txHash !== null ? (
          <>
            <Separator className="my-1" />
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="text-muted-foreground">Transaction</span>
              <AddressText value={result.txHash} explorerBase={chain.explorerTxUrl} copy />
            </span>
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function GasNow({ chain }: { chain: ChainOk }) {
  const balance = toBigInt(chain.native.balance);
  const left = chain.gas.relaysLeft;
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <span className="text-muted-foreground">Gas balance now</span>
      <span className="numeric font-medium">
        {balance === null ? 'Unknown' : nativeText(balance, chain.native.decimals)}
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
