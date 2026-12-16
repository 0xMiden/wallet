// The runner of the rebalance flow: the quote reads, the confirm, and the loop that sends and follows the transactions.
// The flow lives here, not in the sheet: the operator can close the sheet while a transaction is pending, and the
// flow bar on the page shows the flow and opens the sheet again. The state machine is lib/rebalance-machine.ts. React
// reads the state through subscribe and getSnapshot.
import {
  QUOTE_DEBOUNCE_MS,
  findToken,
  maxAmountText,
  pollDelay,
  quoteUsable,
  readAmount,
  resolveToken,
  swapRequestOf
} from './rebalance-model';
import type { AmountCheck } from './rebalance-model';
import type { ChainOk, Overview, Quote, SwapQuoteRequest, SwapRequest, SwapResult, SwapStatus } from '../../lib/api';
import { ApiError, isSessionError } from '../../lib/errors';
import { toBigInt } from '../../lib/format';
import { initialFlow, nextAction, reduce } from '../../lib/rebalance-machine';
import type { FlowEvent, FlowState } from '../../lib/rebalance-machine';

export interface RebalanceDeps {
  fetchQuote: (request: SwapQuoteRequest, signal?: AbortSignal) => Promise<Quote>;
  postSwap: (request: SwapRequest) => Promise<SwapResult>;
  fetchSwapStatus: (chainId: number, id: string) => Promise<SwapStatus>;
  getOverview: () => Overview | null;
  /** A request of the flow failed with a session error. */
  onSessionEnd: () => void;
  /** A transaction was sent or became final: read the overview and the list again. */
  onActivity: () => void;
  /** A POST /swap succeeded: a write that the change log records. `logged`: `logged` of the answer. */
  onWrite: (logged: boolean | null) => void;
  now: () => number;
}

export interface RebalanceTarget {
  chainId: number;
  /** The token to sell, lower case. Null when the chain has no stablecoin to sell. */
  token: string | null;
}

export interface RebalanceSnapshot {
  target: RebalanceTarget | null;
  flow: FlowState;
  quote: Quote | null;
  quoteError: unknown;
  quoteLoading: boolean;
  amountText: string;
  sheetOpen: boolean;
  /** True after the operator closed the sheet of a finished flow: the flow bar then hides. */
  dismissed: boolean;
  /** The native balance when the operator confirmed, for the "before" side of the effect. */
  balanceAtConfirm: bigint | null;
  /** When the flow became done or failed (ms), or null. An overview read after it holds the new balance. */
  finishedAt: number | null;
  /** True after a session error anywhere: no request runs after it. */
  sessionOver: boolean;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function okChain(overview: Overview | null, chainId: number): ChainOk | null {
  const chain = overview?.chains.find(item => item.chainId === chainId);
  return chain !== undefined && chain.status === 'ok' ? chain : null;
}

const NO_DEPS: RebalanceDeps = {
  fetchQuote: () => Promise.reject(new ApiError({ kind: 'network' })),
  postSwap: () => Promise.reject(new ApiError({ kind: 'network' })),
  fetchSwapStatus: () => Promise.reject(new ApiError({ kind: 'network' })),
  getOverview: () => null,
  onSessionEnd: () => {},
  onActivity: () => {},
  onWrite: () => {},
  now: () => Date.now()
};

export class RebalanceController {
  private deps: RebalanceDeps;
  private state: RebalanceSnapshot = {
    target: null,
    flow: initialFlow(),
    quote: null,
    quoteError: null,
    quoteLoading: false,
    amountText: '',
    sheetOpen: false,
    dismissed: false,
    balanceAtConfirm: null,
    finishedAt: null,
    sessionOver: false
  };
  private readonly listeners = new Set<() => void>();
  private quoteAbort: AbortController | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(deps: RebalanceDeps = NO_DEPS) {
    this.deps = deps;
  }

  /** The sheet gives the requests and the hooks of the page. */
  setDeps(deps: RebalanceDeps): void {
    this.deps = deps;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): RebalanceSnapshot => this.state;

  private set(patch: Partial<RebalanceSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private dispatch(event: FlowEvent): void {
    const before = this.state.flow;
    const flow = reduce(before, event);
    if (flow === before) return;
    const ended = flow.phase !== before.phase && (flow.phase === 'done' || flow.phase === 'failed');
    this.set(ended ? { flow, finishedAt: this.deps.now() } : { flow });
  }

  /** The chain and the token of the flow, from the latest overview. */
  private context() {
    const target = this.state.target;
    if (target === null) return null;
    const overview = this.deps.getOverview();
    const chain = okChain(overview, target.chainId);
    if (overview === null || chain === null) return null;
    const token = findToken(chain, target.token);
    if (token === null) return null;
    return { overview, chain, token };
  }

  private amount(): AmountCheck {
    const info = this.context();
    if (info === null) return { ok: false, text: '' };
    return readAmount(this.state.amountText, info.token, info.overview.limits);
  }

  private startText(chainId: number, token: string | null): string {
    const chain = okChain(this.deps.getOverview(), chainId);
    const found = chain === null ? null : findToken(chain, token);
    return found === null ? '' : maxAmountText(found);
  }

  /** Open the sheet for a chain and a token. While a flow runs, the sheet always shows that flow. */
  open(chainId: number, requested: string | null): void {
    const { target, flow } = this.state;
    const chain = okChain(this.deps.getOverview(), chainId);
    const kept = requested === null && target !== null && target.chainId === chainId ? target.token : null;
    const token = chain === null ? null : resolveToken(chain, requested ?? kept);
    const same = target !== null && target.chainId === chainId && target.token === token;
    if (!same && flow.phase !== 'running') {
      this.set({
        target: { chainId, token },
        flow: initialFlow(),
        quote: null,
        quoteError: null,
        dismissed: false,
        finishedAt: null,
        amountText: this.startText(chainId, token),
        sheetOpen: true
      });
    } else if (same && this.state.dismissed && (flow.phase === 'done' || flow.phase === 'session')) {
      // The operator saw the result of a finished flow: a new flow starts for a new amount.
      this.set({
        flow: initialFlow(),
        quote: null,
        quoteError: null,
        dismissed: false,
        finishedAt: null,
        amountText: this.startText(chainId, token),
        sheetOpen: true
      });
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

  /** Choose another stablecoin of the same chain. Not while a flow runs. */
  selectToken(token: string): void {
    const target = this.state.target;
    if (target === null || this.state.flow.phase === 'running') return;
    const key = token.toLowerCase();
    if (target.token === key) return;
    this.set({
      target: { chainId: target.chainId, token: key },
      flow: initialFlow(),
      quote: null,
      quoteError: null,
      dismissed: false,
      finishedAt: null,
      amountText: this.startText(target.chainId, key)
    });
    this.requestQuote(true);
  }

  setAmount(text: string): void {
    const phase = this.state.flow.phase;
    if (phase !== 'edit' && phase !== 'failed') return;
    this.set({ amountText: text });
    this.requestQuote(false);
  }

  /** The whole balance of the token. */
  setMax(): void {
    const info = this.context();
    if (info === null) return;
    this.setAmount(maxAmountText(info.token));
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
    if (editing && quote && !quoteLoading && quote.validUntil * 1000 <= this.deps.now()) {
      this.requestQuote(true);
    }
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
      const answer = await this.deps.fetchQuote(
        { chainId: info.chain.chainId, token: info.token.token, amountIn: amount.value.toString() },
        controller.signal
      );
      if (this.quoteAbort !== controller) return;
      if (answer.chainId !== info.chain.chainId || answer.token.toLowerCase() !== info.token.token.toLowerCase()) {
        throw new ApiError({ kind: 'shape' });
      }
      this.set({ quote: answer, quoteError: null });
      this.dispatch({ type: 'quote', steps: answer.steps });
    } catch (error) {
      if (isAbort(error)) return;
      if (isSessionError(error)) {
        this.dispatch({ type: 'error', error });
        this.deps.onSessionEnd();
      }
      this.set({ quoteError: error, quote: null });
    } finally {
      if (this.quoteAbort === controller) {
        this.quoteAbort = null;
        this.set({ quoteLoading: false });
      }
    }
  }

  /** The confirm of the operator. It does nothing unless the quote matches the field and is still valid. */
  confirm(): void {
    const { flow, quote, target } = this.state;
    if (flow.phase !== 'edit' && flow.phase !== 'failed') return;
    if (this.state.sessionOver) return;
    if (!quoteUsable(quote, this.amount(), this.deps.now()) || quote === null || target === null || flow.needsQuote) {
      return;
    }
    const info = this.context();
    this.set({ balanceAtConfirm: info ? toBigInt(info.chain.native.balance) : null, finishedAt: null });
    this.dispatch({ type: 'confirm', request: swapRequestOf(quote) });
    this.run().catch(() => {});
  }

  /** Send and follow the transactions of the flow until it ends or stops. */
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
        if (action.type === 'post') {
          try {
            const answer = await this.deps.postSwap(request);
            this.dispatch({ type: 'posted', step: answer.step, job: answer.job });
            this.deps.onWrite(answer.logged);
            this.deps.onActivity();
          } catch (error) {
            if (error instanceof ApiError && error.code === 'busy' && error.id) {
              this.dispatch({ type: 'busy', id: error.id });
            } else {
              this.dispatch({ type: 'error', error });
              if (isSessionError(error)) this.deps.onSessionEnd();
            }
          }
          continue;
        }
        // Read the status after a pause. After failed reads, wait longer, up to 30 s.
        await new Promise(resolve => setTimeout(resolve, pollDelay(pollFailures)));
        if (this.state.sessionOver) break;
        try {
          const answer = await this.deps.fetchSwapStatus(request.chainId, action.id);
          pollFailures = 0;
          const before = this.state.flow;
          this.dispatch({ type: 'status', job: answer.job });
          if (answer.job.state !== 'pending' && before !== this.state.flow) this.deps.onActivity();
        } catch (error) {
          if (isSessionError(error)) {
            this.dispatch({ type: 'error', error });
            this.deps.onSessionEnd();
            break;
          }
          pollFailures += 1;
          this.dispatch({ type: 'poll_failed' });
        }
      }
    } finally {
      this.running = false;
    }
    const phase = this.state.flow.phase;
    if (this.state.flow.needsQuote) this.requestQuote(true);
    if (phase === 'done' || phase === 'failed') this.deps.onActivity();
    // A flow that ends while the sheet is closed shows its result in the flow bar until the operator opens it.
    this.set({ dismissed: false });
  }
}

/** The one flow of the page. */
export const rebalanceController = new RebalanceController();
