// The pure view model of the rebalance sheet: the token choice, the amount check, the quote rows, the countdown, the
// step list, the result, the footer and the flow bar. No DOM access and no React.
import type { Chain, ChainOk, Limits, Quote, SwapRequest, SwapUnavailableReason, TokenBalance } from '../../lib/api';
import { SESSION_TEXT, SIGN_IN_LABEL, errorText } from '../../lib/errors';
import {
  HASH_RE,
  formatAmount,
  formatBps,
  formatCount,
  formatExact,
  formatFixed,
  formatPoolFee,
  formatUsd,
  nativePriceText,
  parseAmount,
  relaysFor,
  toBigInt,
  usdCents
} from '../../lib/format';
import { activeStep } from '../../lib/rebalance-machine';
import type { FlowPhase, FlowState, Step, StepEntry, StepStatus } from '../../lib/rebalance-machine';
import { rebalanceToken } from '../../lib/rebalance-token';

/** The wait after a key press before the sheet asks for a quote. */
export const QUOTE_DEBOUNCE_MS = 400;
/** The wait before each status read of a pending transaction. */
export const POLL_MS = 3000;
/** The longest wait between status reads after failed reads. */
export const POLL_MAX_MS = 30_000;
/** A quote that pays less than the reference price by more than this is marked, before the Worker's own limit. */
export const DEVIATION_MARK_BPS = -100;
/** The text of a row that has no value yet. */
export const DASH = '–';
/** The sentence of the footer while a flow runs. */
export const RUNNING_TEXT = 'You can close this sheet. The rebalance continues, and the page shows its progress.';
/** The sentence of the progress while the last status read failed. */
export const POLL_TROUBLE_TEXT = 'Could not read the status; trying again.';

/** The wait before the next status read: 3 s, then longer after failed reads, up to 30 s. */
export function pollDelay(failures: number): number {
  return Math.min(POLL_MS * 2 ** failures, POLL_MAX_MS);
}

// ---------------------------------------------------------------------------------------------------------------
// Amounts.
// ---------------------------------------------------------------------------------------------------------------

/** The exact amount, grouped, with at least two fraction digits: the operator sees what is sent. */
export function exactText(value: bigint, decimals: number): string {
  const text = formatFixed(value, decimals, decimals, { trim: true });
  const [head = '', tail = ''] = text.split('.');
  return decimals >= 2 ? `${head}.${tail.padEnd(2, '0')}` : text;
}

/** A native amount: five significant digits, at most eight fraction digits. */
export function nativeText(value: bigint, decimals: number): string {
  return formatAmount(value, decimals, { significant: 5, maxFraction: 8 });
}

/** The balance of a token, in base units. An unreadable balance is zero. */
export function tokenBalance(token: TokenBalance): bigint {
  return toBigInt(token.balance) ?? 0n;
}

/** The text that the amount field takes for the whole balance (the Max action and the first value). */
export function maxAmountText(token: TokenBalance): string {
  return formatExact(tokenBalance(token), token.decimals);
}

export type AmountCheck = { ok: true; value: bigint } | { ok: false; text: string };

/** Check the typed amount. `text` is empty when the field is empty: no sentence, but no quote either. */
export function readAmount(input: string, token: TokenBalance, limits: Limits): AmountCheck {
  const parsed = parseAmount(input, token.decimals);
  if (!parsed.ok) {
    switch (parsed.reason) {
      case 'empty':
        return { ok: false, text: '' };
      case 'precision':
        return { ok: false, text: `${token.symbol} has ${token.decimals} decimals. Use fewer digits after the dot.` };
      default:
        return { ok: false, text: 'Enter a number, such as 25.50.' };
    }
  }
  const minimum = BigInt(limits.minSwapUsd) * 10n ** BigInt(token.decimals);
  const balance = tokenBalance(token);
  if (parsed.value < minimum) {
    return { ok: false, text: `The minimum is ${limits.minSwapUsd} ${token.symbol}.` };
  }
  if (parsed.value > balance) {
    return { ok: false, text: `The relayer holds ${exactText(balance, token.decimals)} ${token.symbol}.` };
  }
  return parsed;
}

/** The note under the amount field. */
export function amountNote(token: TokenBalance, limits: Limits): string {
  const held = exactText(tokenBalance(token), token.decimals);
  return `Available ${held} ${token.symbol}. Minimum ${limits.minSwapUsd} ${token.symbol}.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The chain and the token.
// ---------------------------------------------------------------------------------------------------------------

/** The stablecoins of the relayer on a chain: the tokens that a rebalance can sell. */
export function sellableTokens(chain: ChainOk): TokenBalance[] {
  return chain.tokens.filter(token => token.stable);
}

/**
 * The token to show: the requested stablecoin, else the largest swappable one (rebalanceToken of lib, the rule of the
 * attention shortcut and of the chain card). Lower case, or null.
 */
export function resolveToken(chain: ChainOk, requested: string | null): string | null {
  if (requested !== null) {
    const key = requested.toLowerCase();
    const hit = sellableTokens(chain).find(token => token.token.toLowerCase() === key);
    if (hit) return key;
  }
  return rebalanceToken(chain)?.token.toLowerCase() ?? null;
}

/** The token of a chain by its address, case blind. */
export function findToken(chain: ChainOk, token: string | null): TokenBalance | null {
  if (token === null) return null;
  const key = token.toLowerCase();
  return chain.tokens.find(item => item.token.toLowerCase() === key) ?? null;
}

const REASON_TEXT: Record<SwapUnavailableReason, string> = {
  native_is_stable: 'Gas is paid in USDC here',
  no_uniswap: 'No Uniswap deployment',
  no_stable_token: 'No stablecoin to sell'
};

/** What the sheet can show for a chain and a token. */
export type SheetState =
  | { kind: 'loading' }
  | { kind: 'blocked'; title: string; text: string }
  | { kind: 'ready'; chain: ChainOk; token: TokenBalance };

export function sheetState(chain: Chain | null, token: string | null, limits: Limits | null): SheetState {
  if (chain === null || limits === null) return { kind: 'loading' };
  if (chain.status !== 'ok') {
    return {
      kind: 'blocked',
      title: 'Could not read this chain',
      text: `The Worker could not read ${chain.name} now. The page tries again every 30 s.`
    };
  }
  if (!chain.swap.available) {
    const reason = chain.swap.reason === null ? 'Rebalance is not available' : REASON_TEXT[chain.swap.reason];
    return { kind: 'blocked', title: 'Rebalance is not available', text: `${reason}. Top up the relayer by hand.` };
  }
  const found = findToken(chain, token);
  if (found === null) {
    return {
      kind: 'blocked',
      title: 'Nothing to sell',
      text: `The relayer holds no stablecoin above the minimum of ${limits.minSwapUsd} USD on ${chain.name}.`
    };
  }
  return { kind: 'ready', chain, token: found };
}

/** One option of the token choice. An option under the minimum shows why it cannot be sold. */
export interface TokenOption {
  token: string;
  label: string;
  disabled: boolean;
}

export function tokenOptions(chain: ChainOk, limits: Limits): TokenOption[] {
  return sellableTokens(chain).map(token => {
    const held = exactText(tokenBalance(token), token.decimals);
    const label = token.swappable
      ? `${token.symbol} · ${held}`
      : `${token.symbol} · ${held} · under ${limits.minSwapUsd} USD`;
    return { token: token.token.toLowerCase(), label, disabled: !token.swappable };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The quote.
// ---------------------------------------------------------------------------------------------------------------

/** The quote matches the amount in the field and is still valid. */
export function quoteUsable(quote: Quote | null, amount: AmountCheck, nowMs: number): boolean {
  if (!quote || !amount.ok || quote.amountIn !== amount.value.toString()) return false;
  return quote.validUntil * 1000 > nowMs;
}

/** The request of a confirmed quote. The output always goes to the relayer: the request names no recipient. */
export function swapRequestOf(quote: Quote): SwapRequest {
  return { chainId: quote.chainId, token: quote.token, amountIn: quote.amountIn, minAmountOut: quote.minAmountOut };
}

export type QuoteMode = 'shown' | 'loading' | 'error' | 'empty';

export interface QuotePanel {
  mode: QuoteMode;
  /** The sentence in place of the amounts, or an empty string. */
  text: string;
  /** A new quote is on the way while the old one shows. */
  updating: boolean;
}

export function quotePanel(input: {
  quote: Quote | null;
  loading: boolean;
  error: unknown;
  amount: AmountCheck;
  editable: boolean;
  limits: Limits;
}): QuotePanel {
  const { quote, loading, error, amount, editable, limits } = input;
  if (quote) return { mode: 'shown', text: '', updating: loading };
  if (loading) return { mode: 'loading', text: 'Getting a quote', updating: false };
  if (error !== null && error !== undefined) {
    const context = { minSwapUsd: limits.minSwapUsd, maxDeviationBps: limits.maxPriceDeviationBps };
    return { mode: 'error', text: errorText(error, context), updating: false };
  }
  return { mode: 'empty', text: amount.ok || !editable ? '' : 'Enter an amount to get a quote.', updating: false };
}

export interface QuoteRows {
  pay: string;
  paySymbol: string;
  receive: string;
  receiveSymbol: string;
  /** `≈ $412.07`, or an empty string with no price. */
  receiveUsd: string;
  minimum: string;
  /** `1 ETH = 3,412.55 USDC`, or an empty string. */
  rate: string;
  deviation: string;
  /** The pool pays less than the reference price by more than 1 %. */
  deviationWorse: boolean;
  /** `Reference price gives 0.1208 ETH`. */
  deviationTitle: string;
  poolFee: string;
  /** Null: the gas of the swap is not known yet. */
  gas: { amount: string; usd: string } | null;
}

export function quoteRows(quote: Quote, chain: ChainOk): QuoteRows {
  const native = chain.native;
  const amountIn = toBigInt(quote.amountIn) ?? 0n;
  const amountOut = toBigInt(quote.amountOut) ?? 0n;
  const minOut = toBigInt(quote.minAmountOut) ?? 0n;
  const reference = toBigInt(quote.referenceOut) ?? 0n;
  const price = nativePriceText(amountIn, quote.tokenDecimals, amountOut, native.decimals);
  const gasFee = quote.gas === null ? null : toBigInt(quote.gas.feeWei);
  return {
    pay: exactText(amountIn, quote.tokenDecimals),
    paySymbol: quote.tokenSymbol,
    receive: nativeText(amountOut, native.decimals),
    receiveSymbol: quote.nativeSymbol,
    receiveUsd: formatUsd(usdCents(amountOut, native.decimals, native.priceUsd), { approximate: true }),
    minimum: nativeText(minOut, native.decimals),
    rate: price === null ? '' : `1 ${quote.nativeSymbol} = ${price} ${quote.tokenSymbol}`,
    deviation: formatBps(quote.deviationBps),
    deviationWorse: quote.deviationBps < DEVIATION_MARK_BPS,
    deviationTitle: `Reference price gives ${nativeText(reference, native.decimals)} ${quote.nativeSymbol}`,
    poolFee: formatPoolFee(quote.poolFee),
    gas:
      gasFee === null
        ? null
        : {
            amount: formatAmount(gasFee, native.decimals, { significant: 3, maxFraction: 8 }),
            usd: formatUsd(usdCents(gasFee, native.decimals, native.priceUsd), { approximate: true })
          }
  };
}

/** `after 0.5% slippage`: the rule of the minimum. */
export function slippageText(limits: Limits): string {
  return `After ${formatPoolFee(limits.slippageBps * 100)} slippage`;
}

export interface EffectView {
  symbol: string;
  balanceBefore: string;
  /** Null with no quote: the row shows a dash. */
  balanceAfter: string | null;
  leftBefore: string;
  leftAfter: string | null;
}

/**
 * The effect on the gas runway: the quoted output less the gas of the swap. `balanceNow` is the balance at the confirm
 * after a confirm, else the balance of the overview.
 */
export function effectView(chain: ChainOk, quote: Quote | null, balanceNow: bigint): EffectView {
  const native = chain.native;
  const cost = toBigInt(chain.gas.costPerRelayWei);
  const leftBefore = relaysFor(balanceNow, cost);
  const view: EffectView = {
    symbol: native.symbol,
    balanceBefore: nativeText(balanceNow, native.decimals),
    balanceAfter: null,
    leftBefore: leftBefore === null ? 'Unknown' : formatCount(leftBefore),
    leftAfter: null
  };
  if (quote === null) return view;
  const amountOut = toBigInt(quote.amountOut) ?? 0n;
  const gasFee = quote.gas === null ? null : toBigInt(quote.gas.feeWei);
  const after = balanceNow + amountOut - (gasFee ?? 0n);
  const leftAfter = relaysFor(after > 0n ? after : 0n, cost);
  return {
    ...view,
    balanceAfter: nativeText(after, native.decimals),
    leftAfter: leftAfter === null ? 'Unknown' : formatCount(leftAfter)
  };
}

export interface Countdown {
  /** `Refreshes in 23 s`, `Updating`, `Confirmed quote`, or an empty string. */
  text: string;
  /** The part of the quote time that is left, 0 to 1. */
  fraction: number;
  /** The quote time is over: the quote cannot be confirmed. */
  expired: boolean;
  /** Ten seconds or less are left. */
  low: boolean;
}

/** The seconds left at which the timer shows the warning tone. */
export const LOW_QUOTE_SECONDS = 10;

export function countdown(
  quote: Quote | null,
  nowMs: number,
  totalSeconds: number,
  loading: boolean,
  phase: FlowPhase
): Countdown {
  const confirmed = phase === 'running' || phase === 'done';
  // After the session ended, the page asks for no new quote: no timer.
  if (!quote || confirmed || phase === 'session') {
    return { text: confirmed ? 'Confirmed quote' : '', fraction: 0, expired: false, low: false };
  }
  const seconds = Math.max(0, Math.ceil(quote.validUntil - nowMs / 1000));
  const total = totalSeconds > 0 ? totalSeconds : 30;
  return {
    text: loading ? 'Updating' : `Refreshes in ${seconds} s`,
    fraction: Math.min(1, seconds / total),
    expired: seconds === 0,
    low: seconds <= LOW_QUOTE_SECONDS
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The steps and the progress.
// ---------------------------------------------------------------------------------------------------------------

export function stepLabel(step: Step, symbol: string, native: string): string {
  switch (step) {
    case 'reset':
      return `Reset the ${symbol} allowance`;
    case 'approve':
      return `Approve ${symbol} for Uniswap`;
    default:
      return `Swap ${symbol} for ${native}`;
  }
}

export function stepStatusText(entry: StepEntry, flow: FlowState): string {
  switch (entry.status) {
    case 'sending':
      return flow.waitingFor ? 'Waiting' : 'Sending';
    case 'pending':
      return 'Pending';
    case 'done':
      return 'Done';
    case 'skipped':
      return 'Not needed';
    case 'failed':
      return flow.failedJob?.state === 'expired' ? 'Expired' : 'Reverted';
    default:
      return '';
  }
}

export type StepTone = 'neutral' | 'success' | 'critical' | 'info';

function stepTone(status: StepStatus): StepTone | null {
  switch (status) {
    case 'sending':
    case 'pending':
      return 'info';
    case 'done':
      return 'success';
    case 'skipped':
      return 'neutral';
    case 'failed':
      return 'critical';
    default:
      return null;
  }
}

export interface StepRow {
  step: Step;
  label: string;
  status: StepStatus;
  /** The step is sending or pending, and the flow runs: the marker turns. */
  live: boolean;
  /** The status in words, or an empty string for a step to do. */
  statusText: string;
  tone: StepTone | null;
  /** A valid transaction hash, or null. */
  txHash: string | null;
}

/**
 * The rows of the step list. `phase` is the phase that the sheet shows: when the flow stopped (the session ended, or
 * a step failed), a step that was still sending or pending is not live. It shows no spinner, and its state is
 * 'Stopped' (the page sent no transaction for it) or 'Not known' (a transaction was sent; the page did not read
 * its result).
 */
export function stepRows(flow: FlowState, symbol: string, native: string, phase: FlowPhase = flow.phase): StepRow[] {
  const running = phase === 'running';
  return flow.steps.map(entry => {
    const open = entry.status === 'sending' || entry.status === 'pending';
    const stopped = open && !running;
    return {
      step: entry.step,
      label: stepLabel(entry.step, symbol, native),
      status: entry.status,
      live: open && running,
      statusText: stopped ? stoppedText(entry.status) : stepStatusText(entry, flow),
      tone: stopped ? 'neutral' : stepTone(entry.status),
      txHash: entry.txHash !== null && HASH_RE.test(entry.txHash) ? entry.txHash : null
    };
  });
}

function stoppedText(status: StepStatus): string {
  switch (status) {
    case 'pending':
      return 'Not known';
    default:
      return 'Stopped';
  }
}

/** The one sentence that the live region reads while the flow runs. */
export function progressText(flow: FlowState, symbol: string, native: string): string {
  if (flow.phase !== 'running') return '';
  if (flow.waitingFor) return 'An earlier transaction of this token is pending. The flow continues when it is final.';
  const step = activeStep(flow);
  if (!step) return '';
  const label = stepLabel(step.step, symbol, native);
  const trouble = flow.pollTrouble ? ` ${POLL_TROUBLE_TEXT}` : '';
  if (step.status === 'sending') return `${label}: sending.${trouble}`;
  return `${label}: waiting for the transaction to be mined.${trouble}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The result, the review, the footer and the flow bar.
// ---------------------------------------------------------------------------------------------------------------

export type ResultTone = 'success' | 'critical' | 'warning';

export interface ResultView {
  tone: ResultTone;
  title: string;
  text: string;
  /** The transaction of the result, or null. */
  txHash: string | null;
}

/** The phase that the sheet shows: a session that ended anywhere on the page ends the flow view too. */
export function shownPhase(flow: FlowState, sessionOver: boolean): FlowPhase {
  return sessionOver ? 'session' : flow.phase;
}

/** The result block at the top of the sheet. Null while there is no result to show. */
export function resultView(flow: FlowState, phase: FlowPhase, chain: ChainOk, limits: Limits): ResultView | null {
  switch (phase) {
    case 'done': {
      const minOut = flow.request ? toBigInt(flow.request.minAmountOut) : null;
      const received =
        minOut === null
          ? ''
          : `The relayer received at least ${nativeText(minOut, chain.native.decimals)} ${chain.native.symbol}.`;
      return { tone: 'success', title: 'Rebalance done', text: received, txHash: flow.finalJob?.txHash ?? null };
    }
    case 'failed': {
      if (flow.failedJob) {
        const what = flow.failedJob.state === 'expired' ? 'expired before it was mined' : 'reverted';
        return {
          tone: 'critical',
          title: 'Rebalance stopped',
          text: `The transaction ${what}. Nothing else was sent. Check the quote and try again.`,
          txHash: flow.failedJob.txHash
        };
      }
      const context = { minSwapUsd: limits.minSwapUsd, maxDeviationBps: limits.maxPriceDeviationBps };
      return { tone: 'critical', title: 'Rebalance stopped', text: errorText(flow.error, context), txHash: null };
    }
    case 'session':
      return { tone: 'warning', title: 'Session ended', text: SESSION_TEXT, txHash: null };
    default:
      return null;
  }
}

/** The warning of the edit phase (for example `quote_changed`), or an empty string. */
export function editNotice(flow: FlowState, phase: FlowPhase, limits: Limits): string {
  if (phase !== 'edit' || flow.error === null) return '';
  return errorText(flow.error, { minSwapUsd: limits.minSwapUsd });
}

export interface ReviewView {
  /** `412.18 USDC`: the exact amount that the relayer sells. */
  pay: string;
  /** `0.12011 ETH`: the least that the relayer receives. */
  minimum: string;
  /** `This sends 2 transactions from the relayer.` */
  sends: string;
}

/** The exact amounts right above the confirm action. Null when no quote can be confirmed. */
export function reviewView(quote: Quote | null, usable: boolean, chain: ChainOk, flow: FlowState): ReviewView | null {
  if (quote === null || !usable) return null;
  const amountIn = toBigInt(quote.amountIn) ?? 0n;
  const minOut = toBigInt(quote.minAmountOut) ?? 0n;
  const count = flow.steps.filter(entry => entry.status !== 'done' && entry.status !== 'skipped').length;
  const sends =
    count <= 1 ? 'This sends 1 transaction from the relayer.' : `This sends ${count} transactions from the relayer.`;
  return {
    pay: `${exactText(amountIn, quote.tokenDecimals)} ${quote.tokenSymbol}`,
    minimum: `${nativeText(minOut, chain.native.decimals)} ${quote.nativeSymbol}`,
    sends
  };
}

export type FooterAction = 'confirm' | 'close' | 'sign-in' | 'none';

export interface FooterView {
  label: string;
  action: FooterAction;
  /** The action shows as disabled but keeps the focus (aria-disabled). */
  disabled: boolean;
  /** A transaction is out: the action shows a spinner. */
  busy: boolean;
  /** Why the action is disabled, for the helper text. Empty when it is enabled. */
  reason: string;
}

export function footerView(input: {
  phase: FlowPhase;
  needsQuote: boolean;
  usable: boolean;
  quote: Quote | null;
  quoteLoading: boolean;
  expired: boolean;
  amount: AmountCheck;
  /** The last quote read failed. */
  quoteFailed: boolean;
}): FooterView {
  const { phase, needsQuote, usable, quote, quoteLoading, expired, amount, quoteFailed } = input;
  switch (phase) {
    case 'running':
      return { label: 'Rebalancing', action: 'none', disabled: true, busy: true, reason: '' };
    case 'done':
      return { label: 'Done', action: 'close', disabled: false, busy: false, reason: '' };
    case 'session':
      return { label: SIGN_IN_LABEL, action: 'sign-in', disabled: false, busy: false, reason: '' };
    default:
      break;
  }
  const disabled = phase === 'failed' ? !usable : !usable || needsQuote;
  let label = phase === 'failed' ? 'Try again' : 'Rebalance';
  if (phase === 'edit' && quote && quoteLoading) label = 'Updating quote';
  const reason = disabled ? blockedReason(amount, quote, expired, needsQuote, quoteFailed && !quoteLoading) : '';
  return { label, action: 'confirm', disabled, busy: false, reason };
}

/** Why the confirm waits. Short: the full sentence of an error shows next to the field or in the quote. */
function blockedReason(
  amount: AmountCheck,
  quote: Quote | null,
  expired: boolean,
  needsQuote: boolean,
  quoteFailed: boolean
): string {
  if (!amount.ok) return 'Enter a valid amount to get a quote.';
  if (quote === null && quoteFailed) return 'There is no quote. Get a new quote to continue.';
  if (quote === null) return 'Wait for the quote.';
  if (expired) return 'The quote expired. A new quote is on the way.';
  if (needsQuote) return 'Wait for the new quote.';
  return 'Wait for the quote of this amount.';
}

/** True while a flow holds the sheet: a transaction is out, or a result waits for the operator. */
export function flowActive(flow: FlowState, dismissed: boolean): boolean {
  switch (flow.phase) {
    case 'running':
      return true;
    case 'done':
    case 'failed':
      return !dismissed && flow.request !== null;
    default:
      return false;
  }
}

export interface FlowBarView {
  tone: 'info' | 'success' | 'critical';
  text: string;
}

export function flowBarView(flow: FlowState, chainName: string, symbol: string, native: string): FlowBarView {
  switch (flow.phase) {
    case 'running': {
      const step = activeStep(flow);
      // Only the first letter of the label goes to lower case, so the token symbols keep their case ("approve USDC").
      const label = step ? stepLabel(step.step, symbol, native) : '';
      const what = step ? `${label.charAt(0).toLowerCase()}${label.slice(1)}` : 'a transaction';
      const state = flow.waitingFor ? 'waiting for an earlier transaction' : `${what}, pending`;
      return { tone: 'info', text: `Rebalance on ${chainName}: ${state}` };
    }
    case 'done':
      return { tone: 'success', text: `Rebalance on ${chainName} done` };
    default:
      return { tone: 'critical', text: `Rebalance on ${chainName} stopped` };
  }
}
