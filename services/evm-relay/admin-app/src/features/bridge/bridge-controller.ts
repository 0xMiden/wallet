// The runner of the gas bridge flow: the quote reads, the confirm, and the loop that sends the bridge request and
// follows the transfer and the delivery. The flow lives here, not in the sheet: the operator can close the sheet while
// the bridge runs, and the flow bar on the page shows the flow and opens the sheet again. The state machine is
// bridge-machine.ts. React reads the state through subscribe and getSnapshot.
import { initialFlow, nextAction, reduce } from './bridge-machine';
import type { BridgeEvent, BridgeFlow } from './bridge-machine';
import { QUOTE_DEBOUNCE_MS, balanceOf, pollDelay, quoteUsable, readAmount, sheetState } from './bridge-model';
import type { AmountCheck } from './bridge-model';
import type {
  BridgeQuote,
  BridgeQuoteRequest,
  BridgeRequest,
  BridgeResult,
  BridgeStatus,
  ChainOk,
  Overview,
  SwapStatus
} from '../../lib/api';
import { BRIDGE_SOURCE_CHAIN_ID } from '../../lib/api';
import { ApiError, isSessionError } from '../../lib/errors';

export interface BridgeDeps {
  fetchBridgeQuote: (request: BridgeQuoteRequest, signal?: AbortSignal) => Promise<BridgeQuote>;
  postBridge: (request: BridgeRequest) => Promise<BridgeResult>;
  fetchSwapStatus: (chainId: number, id: string) => Promise<SwapStatus>;
  fetchBridgeStatus: (depositAddress: string) => Promise<BridgeStatus>;
  getOverview: () => Overview | null;
  /** A request of the flow failed with a session error. */
  onSessionEnd: () => void;
  /** A transaction was sent or became final, or a delivery ended: read the overview and the list again. */
  onActivity: () => void;
  /** A POST /bridge succeeded: a write that the change log records. `logged`: `logged` of the answer. */
  onWrite: (logged: boolean | null) => void;
  now: () => number;
}

/** The balances when the operator confirmed, for the "now" side of the effect. */
export interface ConfirmBalances {
  from: bigint | null;
  to: bigint | null;
}

export interface BridgeSnapshot {
  /** The chain that receives gas. Null before the first open. */
  toChainId: number | null;
  flow: BridgeFlow;
  quote: BridgeQuote | null;
  /** When the quote arrived (ms): the start of its timer. */
  quoteAt: number | null;
  quoteError: unknown;
  quoteLoading: boolean;
  amountText: string;
  sheetOpen: boolean;
  /** True after the operator closed the sheet of a finished flow: the flow bar then hides. */
  dismissed: boolean;
  balancesAtConfirm: ConfirmBalances | null;
  /** When the flow became done or failed (ms), or null. An overview read after it holds the new balances. */
  finishedAt: number | null;
  /** True after a session error anywhere: no request runs after it. */
  sessionOver: boolean;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

const NO_DEPS: BridgeDeps = {
  fetchBridgeQuote: () => Promise.reject(new ApiError({ kind: 'network' })),
  postBridge: () => Promise.reject(new ApiError({ kind: 'network' })),
  fetchSwapStatus: () => Promise.reject(new ApiError({ kind: 'network' })),
  fetchBridgeStatus: () => Promise.reject(new ApiError({ kind: 'network' })),
  getOverview: () => null,
  onSessionEnd: () => {},
  onActivity: () => {},
  onWrite: () => {},
  now: () => Date.now()
};

const FRESH = {
  flow: initialFlow(),
  quote: null,
  quoteAt: null,
  quoteError: null,
  amountText: '',
  dismissed: false,
  balancesAtConfirm: null,
  finishedAt: null
};

export class BridgeController {
  private deps: BridgeDeps;
  private state: BridgeSnapshot = {
    ...FRESH,
    toChainId: null,
    quoteLoading: false,
    sheetOpen: false,
    sessionOver: false
  };
  private readonly listeners = new Set<() => void>();
  private quoteAbort: AbortController | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(deps: BridgeDeps = NO_DEPS) {
    this.deps = deps;
  }

  /** The sheet gives the requests and the hooks of the page. */
  setDeps(deps: BridgeDeps): void {
    this.deps = deps;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): BridgeSnapshot => this.state;

  private set(patch: Partial<BridgeSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private dispatch(event: BridgeEvent): void {
    const before = this.state.flow;
    const flow = reduce(before, event);
    if (flow === before) return;
    const ended = flow.phase !== before.phase && (flow.phase === 'done' || flow.phase === 'failed');
    this.set(ended ? { flow, finishedAt: this.deps.now() } : { flow });
  }

  /** The source and the destination of the flow, from the latest overview. Null when the sheet cannot quote. */
  private context(): { overview: Overview; from: ChainOk; to: ChainOk } | null {
    const overview = this.deps.getOverview();
    if (overview === null) return null;
    const view = sheetState(overview.chains, this.state.toChainId, overview.limits, this.state.flow.request !== null);
    return view.kind === 'ready' ? { overview, from: view.from, to: view.to } : null;
  }

  private amount(): AmountCheck {
    const info = this.context();
    if (info === null) return { ok: false, text: '' };
    return readAmount(this.state.amountText, info.from, info.overview.limits.maxBridgeUsd);
  }

  /** Open the sheet for a destination. While a flow runs, the sheet always shows that flow. */
  open(toChainId: number): void {
    const { flow } = this.state;
    const same = this.state.toChainId === toChainId;
    if (!same && flow.phase !== 'running') {
      this.set({ ...FRESH, flow: initialFlow(), toChainId, sheetOpen: true });
    } else if (same && this.state.dismissed && (flow.phase === 'done' || flow.phase === 'session')) {
      // The operator saw the result of a finished flow: a new flow starts for a new amount.
      this.set({ ...FRESH, flow: initialFlow(), sheetOpen: true });
    } else {
      this.set({ sheetOpen: true });
    }
    const phase = this.state.flow.phase;
    if (phase === 'edit' || phase === 'failed') {
      const quote = this.state.quote;
      const expired = quote !== null && quote.validUntil * 1000 <= this.deps.now();
      if (quote === null || expired) this.requestQuote(true);
    }
  }

  /** The sheet closed. */
  close(): void {
    this.quoteAbort?.abort();
    this.quoteAbort = null;
    if (this.debounce !== null) clearTimeout(this.debounce);
    this.debounce = null;
    const phase = this.state.flow.phase;
    // The operator saw the result: the flow bar has nothing more to show.
    const seen = phase === 'done' || phase === 'failed' || phase === 'session';
    this.set({ sheetOpen: false, quoteLoading: false, dismissed: seen ? true : this.state.dismissed });
  }

  setAmount(text: string): void {
    const phase = this.state.flow.phase;
    if (phase !== 'edit' && phase !== 'failed') return;
    this.set({ amountText: text });
    this.requestQuote(false);
  }

  /** Ask for a quote now (the retry of a failed quote). */
  retryQuote(): void {
    const phase = this.state.flow.phase;
    if (phase !== 'edit' && phase !== 'failed') return;
    this.requestQuote(true);
  }

  /** Every second while the sheet is open: a quote whose time is over is read again. */
  tick(): void {
    if (!this.state.sheetOpen) return;
    const { flow, quote, quoteLoading } = this.state;
    const editing = flow.phase === 'edit' || flow.phase === 'failed';
    if (editing && quote && !quoteLoading && quote.validUntil * 1000 <= this.deps.now()) this.requestQuote(true);
  }

  /** The session ended (this flow or another read saw it): stop every request. */
  sessionEnded(): void {
    if (this.state.sessionOver) return;
    this.quoteAbort?.abort();
    this.quoteAbort = null;
    if (this.debounce !== null) clearTimeout(this.debounce);
    this.debounce = null;
    this.set({ sessionOver: true, quoteLoading: false });
    this.dispatch({ type: 'error', error: new ApiError({ kind: 'session' }) });
  }

  private requestQuote(now: boolean): void {
    if (this.state.sessionOver) return;
    if (this.debounce !== null) clearTimeout(this.debounce);
    this.debounce = setTimeout(
      () => {
        this.loadQuote().catch(() => {});
      },
      now ? 0 : QUOTE_DEBOUNCE_MS
    );
  }

  private async loadQuote(): Promise<void> {
    this.debounce = null;
    const info = this.context();
    const amount = this.amount();
    this.quoteAbort?.abort();
    if (info === null || !amount.ok || !this.state.sheetOpen || this.state.sessionOver) {
      this.set(amount.ok ? { quoteLoading: false } : { quoteLoading: false, quote: null, quoteError: null });
      return;
    }
    const controller = new AbortController();
    this.quoteAbort = controller;
    this.set({ quoteLoading: true });
    try {
      const request = { fromChainId: info.from.chainId, toChainId: info.to.chainId, amountIn: amount.value.toString() };
      const answer = await this.deps.fetchBridgeQuote(request, controller.signal);
      if (this.quoteAbort !== controller) return;
      if (answer.fromChainId !== request.fromChainId || answer.toChainId !== request.toChainId) {
        throw new ApiError({ kind: 'shape' });
      }
      this.set({ quote: answer, quoteAt: this.deps.now(), quoteError: null });
      this.dispatch({ type: 'quote' });
    } catch (error) {
      if (isAbort(error)) return;
      if (isSessionError(error)) {
        this.dispatch({ type: 'error', error });
        this.deps.onSessionEnd();
      }
      this.set({ quoteError: error, quote: null, quoteAt: null });
    } finally {
      if (this.quoteAbort === controller) {
        this.quoteAbort = null;
        this.set({ quoteLoading: false });
      }
    }
  }

  /** The confirm of the operator. It does nothing unless the quote matches the field and is still valid. */
  confirm(): void {
    const { flow, quote, toChainId } = this.state;
    if (flow.phase !== 'edit' && flow.phase !== 'failed') return;
    if (this.state.sessionOver || flow.needsQuote || quote === null || toChainId === null) return;
    if (!quoteUsable(quote, this.amount(), toChainId, this.deps.now())) {
      // An old quote is never sent: read a new one, and the operator confirms that one.
      if (quote.validUntil * 1000 <= this.deps.now() && !this.state.quoteLoading) this.requestQuote(true);
      return;
    }
    const chains = this.deps.getOverview()?.chains ?? [];
    this.set({
      balancesAtConfirm: {
        from: balanceOf(chains.find(chain => chain.chainId === BRIDGE_SOURCE_CHAIN_ID)),
        to: balanceOf(chains.find(chain => chain.chainId === toChainId))
      },
      finishedAt: null
    });
    this.dispatch({
      type: 'confirm',
      request: {
        fromChainId: BRIDGE_SOURCE_CHAIN_ID,
        toChainId,
        amountIn: quote.amountIn,
        minAmountOut: quote.minAmountOut
      }
    });
    this.run().catch(() => {});
  }

  /** One status read of the transfer or the delivery. True when the read answered. */
  private async poll(read: () => Promise<BridgeEvent>, failures: number): Promise<boolean> {
    await new Promise(resolve => setTimeout(resolve, pollDelay(failures)));
    if (this.state.sessionOver) return true;
    try {
      const event = await read();
      const before = this.state.flow;
      this.dispatch(event);
      const after = this.state.flow;
      // A transfer that became final, or a delivery that ended: the balances changed.
      const final = after.transfer.status !== before.transfer.status && after.transfer.status !== 'pending';
      if (final || after.phase !== before.phase) this.deps.onActivity();
      return true;
    } catch (error) {
      if (isSessionError(error)) {
        this.dispatch({ type: 'error', error });
        this.deps.onSessionEnd();
        return true;
      }
      this.dispatch({ type: 'poll_failed' });
      return false;
    }
  }

  /** Send the bridge request, then follow the transfer and the delivery until the flow ends or stops. */
  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let pollFailures = 0;
    try {
      for (;;) {
        const flow = this.state.flow;
        const action = nextAction(flow);
        if (action === null || flow.request === null || this.state.sessionOver) break;
        const request = flow.request;
        switch (action.type) {
          case 'post':
            try {
              const answer = await this.deps.postBridge(request);
              this.dispatch({ type: 'posted', result: answer });
              this.deps.onWrite(answer.logged);
              this.deps.onActivity();
            } catch (error) {
              this.dispatch({ type: 'error', error });
              if (isSessionError(error)) this.deps.onSessionEnd();
            }
            break;
          case 'poll-transfer': {
            const read = async (): Promise<BridgeEvent> => {
              const answer = await this.deps.fetchSwapStatus(action.chainId, action.id);
              return { type: 'transfer', job: answer.job };
            };
            pollFailures = (await this.poll(read, pollFailures)) ? 0 : pollFailures + 1;
            break;
          }
          case 'poll-delivery': {
            const read = async (): Promise<BridgeEvent> => {
              const answer = await this.deps.fetchBridgeStatus(action.depositAddress);
              return { type: 'delivery', status: answer };
            };
            pollFailures = (await this.poll(read, pollFailures)) ? 0 : pollFailures + 1;
            break;
          }
          default:
            break;
        }
      }
    } finally {
      this.running = false;
    }
    if (this.state.flow.needsQuote) this.requestQuote(true);
    // A flow that ends while the sheet is closed shows its result in the flow bar until the operator opens it.
    this.set({ dismissed: false });
  }
}

/** The one gas bridge flow of the page. */
export const bridgeController = new BridgeController();
