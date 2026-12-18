// The pure view model of the gas bridge sheet: the chain checks, the amount check, the quote rows, the countdown, the
// step list, the result, the footer, the flow bar and the error sentences. No DOM access and no React.
// The source of every bridge is ETH on Ethereum (BRIDGE_SOURCE_CHAIN_ID); the destination is the chain of the card
// that opened the sheet.
import { activeStep } from './bridge-machine';
import type { BridgeFlow, BridgePhase } from './bridge-machine';
import { BRIDGE_SOURCE_CHAIN_ID } from '../../lib/api';
import type { BridgeQuote, Chain, ChainOk, Limits } from '../../lib/api';
import { bridgeSource, bridgeSourceProblem, nativeBalance } from '../../lib/bridge-sources';
import { ApiError, SESSION_TEXT, SIGN_IN_LABEL, errorText, isSessionError } from '../../lib/errors';
import {
  HASH_RE,
  formatAmount,
  formatBps,
  formatCount,
  formatFixed,
  formatUsd,
  parseAmount,
  parsePrice,
  relaysFor,
  toBigInt,
  usdCents
} from '../../lib/format';

/** The wait after a key press before the sheet asks for a quote. */
export const QUOTE_DEBOUNCE_MS = 400;
/** The wait before each status read. The same cadence as the rebalance. */
export const POLL_MS = 3000;
/** The longest wait between status reads after failed reads. */
export const POLL_MAX_MS = 30_000;
/** A quote that pays less than the reference price by more than this is marked. */
export const DEVIATION_MARK_BPS = -100;
/** The quote time that the timer uses when a quote gives no usable time. */
export const DEFAULT_QUOTE_SECONDS = 30;
/** The seconds left at which the timer shows the warning tone. */
export const LOW_QUOTE_SECONDS = 10;
/** The text of a row that has no value yet. */
export const DASH = '–';
/** The sentence of the footer while a flow runs. */
export const RUNNING_TEXT = 'You can close this sheet. The bridge continues, and the page shows its progress.';
/** The sentence of the progress while the last status read failed. */
export const POLL_TROUBLE_TEXT = 'Could not read the status; trying again.';
/** The sentence of a delivery whose state the Worker cannot read now. */
export const UNKNOWN_TEXT = 'The Worker cannot read the status of the bridge now. The page tries again.';

/** The wait before the next status read: 3 s, then longer after failed reads, up to 30 s. */
export function pollDelay(failures: number): number {
  return Math.min(POLL_MS * 2 ** failures, POLL_MAX_MS);
}

// ---------------------------------------------------------------------------------------------------------------
// Amounts.
// ---------------------------------------------------------------------------------------------------------------

/** The exact amount, grouped, with no trailing zeros: the operator sees what is sent. */
export function exactText(value: bigint, decimals: number): string {
  return formatFixed(value, decimals, decimals, { trim: true });
}

/** A native amount: five significant digits, at most eight fraction digits. */
export function nativeText(value: bigint, decimals: number): string {
  return formatAmount(value, decimals, { significant: 5, maxFraction: 8 });
}

/** The amount of the native coin of `chain` that is worth `maxUsd`, rounded down. Null with no limit or no price. */
export function maxAmountWei(chain: ChainOk, maxUsd: number | null): bigint | null {
  if (maxUsd === null) return null;
  const price = parsePrice(chain.native.priceUsd);
  if (price === null || price.units === 0n) return null;
  return (BigInt(maxUsd) * 10n ** BigInt(chain.native.decimals + price.scale)) / price.units;
}

export type AmountCheck = { ok: true; value: bigint } | { ok: false; text: string };

/** Check the typed amount of the source coin. `text` is empty when the field is empty: no sentence, no quote. */
export function readAmount(input: string, from: ChainOk, maxUsd: number | null): AmountCheck {
  const { symbol, decimals } = from.native;
  const parsed = parseAmount(input, decimals);
  if (!parsed.ok) {
    switch (parsed.reason) {
      case 'empty':
        return { ok: false, text: '' };
      case 'precision':
        return { ok: false, text: `${symbol} has ${decimals} decimals. Use fewer digits after the dot.` };
      default:
        return { ok: false, text: 'Enter a number, such as 0.05.' };
    }
  }
  const balance = nativeBalance(from);
  const max = maxAmountWei(from, maxUsd);
  switch (true) {
    case parsed.value === 0n:
      return { ok: false, text: 'Enter an amount above 0.' };
    case parsed.value > balance:
      return { ok: false, text: `The relayer holds ${exactText(balance, decimals)} ${symbol} on ${from.name}.` };
    case max !== null && parsed.value > max:
      return {
        ok: false,
        text: `The limit is ${maxUsd ?? 0} USD a bridge, about ${nativeText(max ?? 0n, decimals)} ${symbol}.`
      };
    default:
      return parsed;
  }
}

/** The note under the amount field: the balance on the source chain and the limit. */
export function amountNote(from: ChainOk, maxUsd: number | null): string {
  const { symbol, decimals } = from.native;
  const held = `Available ${exactText(nativeBalance(from), decimals)} ${symbol} on ${from.name}.`;
  if (maxUsd === null) return held;
  const max = maxAmountWei(from, maxUsd);
  const about = max === null ? '' : ` (about ${nativeText(max, decimals)} ${symbol})`;
  return `${held} Limit ${maxUsd} USD a bridge${about}.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The chains.
// ---------------------------------------------------------------------------------------------------------------

/** What the sheet can show for a destination. */
export type SheetState =
  | { kind: 'loading' }
  | { kind: 'blocked'; title: string; text: string }
  | { kind: 'ready'; from: ChainOk; to: ChainOk };

/**
 * @param started a flow was confirmed: the sheet shows it even when the source has no ETH left or NEAR Intents stopped
 *   taking ETH after the confirm.
 */
export function sheetState(
  chains: readonly Chain[] | null,
  toChainId: number | null,
  limits: Limits | null,
  started: boolean
): SheetState {
  if (chains === null || limits === null || toChainId === null) return { kind: 'loading' };
  const to = chains.find(chain => chain.chainId === toChainId);
  if (to === undefined) {
    return { kind: 'blocked', title: 'Chain not served', text: 'The Worker does not serve this chain now.' };
  }
  if (to.chainId === BRIDGE_SOURCE_CHAIN_ID) {
    return {
      kind: 'blocked',
      title: 'Ethereum pays every bridge',
      text: `The relayer sends ETH from ${to.name} to the other chains. Top up ${to.name} by hand.`
    };
  }
  if (to.status !== 'ok') {
    return {
      kind: 'blocked',
      title: 'Could not read this chain',
      text: `The Worker could not read ${to.name} now. The page tries again every 30 s.`
    };
  }
  if (!to.gasBridge) {
    return {
      kind: 'blocked',
      title: 'Gas bridge is not available',
      text: `NEAR Intents does not take ${to.native.symbol} on ${to.name}, or the Worker has no price of it. Top up the relayer by hand.`
    };
  }
  const source = bridgeSource(chains);
  switch (source.kind) {
    case 'ok':
      return { kind: 'ready', from: source.chain, to };
    case 'closed':
    case 'empty':
      if (started) return { kind: 'ready', from: source.chain, to };
      break;
    default:
      break;
  }
  return { kind: 'blocked', title: 'Nothing to bridge from', text: bridgeSourceProblem(source) ?? '' };
}

// ---------------------------------------------------------------------------------------------------------------
// Errors.
// ---------------------------------------------------------------------------------------------------------------

export interface BridgeTextContext {
  maxBridgeUsd: number | null;
  /** The name of the source chain (Ethereum). */
  fromName: string;
}

/** The sentence of an error of the bridge routes. A code that the bridge does not name gets the page's sentence. */
export function bridgeErrorText(error: unknown, context: BridgeTextContext): string {
  if (!(error instanceof ApiError) || error.kind !== 'api' || isSessionError(error)) return errorText(error);
  switch (error.code) {
    case 'unsupported_chain':
      return 'The Worker cannot bridge gas to this chain now. Reload the page to see the chains that it serves.';
    case 'amount_too_high':
      return context.maxBridgeUsd === null
        ? 'The amount is above the limit of one bridge. Lower the amount.'
        : `The amount is above the limit of ${context.maxBridgeUsd} USD a bridge. Lower the amount.`;
    case 'amount_too_low':
      return 'NEAR Intents does not take an amount this small. Use a larger amount.';
    case 'insufficient_balance':
      return `The relayer does not hold this amount and the gas of the transfer on ${context.fromName}. Lower the amount.`;
    case 'no_liquidity':
      return 'NEAR Intents has no liquidity for this route now. Try a smaller amount, or try again later.';
    case 'bridge_unavailable':
      return 'The Worker cannot bridge gas to this chain: NEAR Intents does not list its gas token, or the Worker has no price of it.';
    case 'no_route':
      return 'NEAR Intents does not quote this route now. Try again later.';
    case 'near_unavailable':
      return 'NEAR Intents did not give a quote now. Try again in a minute.';
    case 'quote_invalid':
      return 'NEAR Intents gave a quote that the Worker does not accept, so the Worker sent nothing. Read a new quote.';
    case 'price_check_failed':
      return 'NEAR Intents pays less than the reference price by more than the limit. Try again later.';
    case 'quote_changed':
      return 'NEAR Intents now gives less than the quote that you saw. Check the new quote, then confirm again.';
    case 'bridge_in_progress':
      return `The Worker already sent this bridge. Check the transactions of ${context.fromName} before you send another.`;
    case 'busy':
      return `An operator transaction of the relayer on ${context.fromName} is still pending. Wait for it, then try again.`;
    case 'simulation_failed':
      return 'The transfer failed in a simulation, so the Worker did not send it. Check the balance of the relayer, then try again.';
    default:
      return errorText(error);
  }
}

/** The sentence of a bridge request that got no answer: the Worker can have sent the transfer. */
export function unknownOutcomeText(fromName: string): string {
  return (
    'The Worker did not answer, so the page cannot tell if the transfer was sent. ' +
    `Check the transactions of ${fromName} before you try again.`
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The quote.
// ---------------------------------------------------------------------------------------------------------------

/** The quote matches the destination and the amount in the field, and is still valid. */
export function quoteUsable(quote: BridgeQuote | null, amount: AmountCheck, toChainId: number, nowMs: number): boolean {
  if (quote === null || !amount.ok) return false;
  if (quote.toChainId !== toChainId || quote.fromChainId !== BRIDGE_SOURCE_CHAIN_ID) return false;
  if (quote.amountIn !== amount.value.toString()) return false;
  return quote.validUntil * 1000 > nowMs;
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
  quote: BridgeQuote | null;
  loading: boolean;
  error: unknown;
  amount: AmountCheck;
  editable: boolean;
  context: BridgeTextContext;
}): QuotePanel {
  const { quote, loading, error, amount, editable, context } = input;
  if (quote) return { mode: 'shown', text: '', updating: loading };
  if (loading) return { mode: 'loading', text: 'Getting a quote', updating: false };
  if (error !== null && error !== undefined)
    return { mode: 'error', text: bridgeErrorText(error, context), updating: false };
  return { mode: 'empty', text: amount.ok || !editable ? '' : 'Enter an amount to get a quote.', updating: false };
}

/** A time estimate in words: `About 45 s`, `About 3 min`, `About 2 h`. */
export function durationText(seconds: number): string {
  if (seconds < 60) return `About ${Math.max(1, Math.ceil(seconds))} s`;
  if (seconds < 3600) return `About ${Math.ceil(seconds / 60)} min`;
  return `About ${Math.ceil(seconds / 3600)} h`;
}

export interface QuoteRows {
  send: string;
  sendSymbol: string;
  /** `≈ $170.62`, or an empty string with no price. */
  sendUsd: string;
  receive: string;
  receiveSymbol: string;
  receiveUsd: string;
  minimum: string;
  /** The cost against the reference price, as a signed percent. */
  deviation: string;
  /** The bridge pays less than the reference price by more than 1 %. */
  deviationWorse: boolean;
  /** `Reference price gives 781.2 POL`. */
  deviationTitle: string;
  time: string;
  /** Null: the gas of the transfer is not known. */
  gas: { amount: string; usd: string } | null;
}

export function quoteRows(quote: BridgeQuote, from: ChainOk, to: ChainOk): QuoteRows {
  const amountIn = toBigInt(quote.amountIn) ?? 0n;
  const amountOut = toBigInt(quote.amountOut) ?? 0n;
  const minOut = toBigInt(quote.minAmountOut) ?? 0n;
  const reference = toBigInt(quote.referenceOut) ?? 0n;
  const gasFee = quote.gas === null ? null : toBigInt(quote.gas.feeWei);
  const src = from.native;
  const dst = to.native;
  return {
    send: exactText(amountIn, src.decimals),
    sendSymbol: quote.fromSymbol,
    sendUsd: formatUsd(usdCents(amountIn, src.decimals, src.priceUsd), { approximate: true }),
    receive: nativeText(amountOut, dst.decimals),
    receiveSymbol: quote.toSymbol,
    receiveUsd: formatUsd(usdCents(amountOut, dst.decimals, dst.priceUsd), { approximate: true }),
    minimum: nativeText(minOut, dst.decimals),
    deviation: formatBps(quote.deviationBps),
    deviationWorse: quote.deviationBps < DEVIATION_MARK_BPS,
    deviationTitle: `Reference price gives ${nativeText(reference, dst.decimals)} ${quote.toSymbol}`,
    time: durationText(quote.timeEstimateSeconds),
    gas:
      gasFee === null
        ? null
        : {
            amount: formatAmount(gasFee, src.decimals, { significant: 3, maxFraction: 8 }),
            usd: formatUsd(usdCents(gasFee, src.decimals, src.priceUsd), { approximate: true })
          }
  };
}

export interface BalanceLine {
  /** `Gas balance on Polygon`. */
  label: string;
  symbol: string;
  before: string;
  /** Null with no quote: the cell shows a dash. */
  after: string | null;
}

export interface EffectView {
  lines: BalanceLine[];
  /** The relays that the destination balance pays for, before and after. */
  leftBefore: string;
  leftAfter: string | null;
  /** `Relays left on Polygon`. */
  leftLabel: string;
}

function relaysText(balance: bigint, cost: bigint | null): string {
  const left = relaysFor(balance > 0n ? balance : 0n, cost);
  return left === null ? 'Unknown' : formatCount(left);
}

/**
 * The effect of the bridge: the destination gets the quoted output, the source pays the amount and the gas of the
 * transfer. `toBalance` and `fromBalance` are the balances at the confirm after a confirm, else of the overview.
 */
export function effectView(
  from: ChainOk,
  to: ChainOk,
  quote: BridgeQuote | null,
  fromBalance: bigint,
  toBalance: bigint
): EffectView {
  const cost = toBigInt(to.gas.costPerRelayWei);
  const amountOut = quote === null ? null : (toBigInt(quote.amountOut) ?? 0n);
  const spent =
    quote === null
      ? null
      : (toBigInt(quote.amountIn) ?? 0n) + (quote.gas === null ? 0n : (toBigInt(quote.gas.feeWei) ?? 0n));
  const toAfter = amountOut === null ? null : toBalance + amountOut;
  const fromAfter = spent === null ? null : fromBalance - spent;
  return {
    lines: [
      {
        label: `Gas balance on ${to.name}`,
        symbol: to.native.symbol,
        before: nativeText(toBalance, to.native.decimals),
        after: toAfter === null ? null : nativeText(toAfter, to.native.decimals)
      },
      {
        label: `${from.native.symbol} on ${from.name}`,
        symbol: from.native.symbol,
        before: nativeText(fromBalance, from.native.decimals),
        after: fromAfter === null ? null : nativeText(fromAfter > 0n ? fromAfter : 0n, from.native.decimals)
      }
    ],
    leftLabel: `Relays left on ${to.name}`,
    leftBefore: relaysText(toBalance, cost),
    leftAfter: toAfter === null ? null : relaysText(toAfter, cost)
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

/**
 * The timer of the quote. `quoteAt`: when the quote arrived (ms); the time from it to `validUntil` is the full bar.
 */
export function countdown(
  quote: BridgeQuote | null,
  quoteAt: number | null,
  nowMs: number,
  loading: boolean,
  phase: BridgePhase
): Countdown {
  const confirmed = phase === 'running' || phase === 'done';
  if (!quote || confirmed || phase === 'session') {
    return { text: confirmed ? 'Confirmed quote' : '', fraction: 0, expired: false, low: false };
  }
  const seconds = Math.max(0, Math.ceil(quote.validUntil - nowMs / 1000));
  const span = quoteAt === null ? 0 : Math.ceil(quote.validUntil - quoteAt / 1000);
  const total = span > 0 ? span : DEFAULT_QUOTE_SECONDS;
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

export type StepKey = 'transfer' | 'delivery';
/** The marker of a step: its number, a spinner, a check, a cross, or a dash for a step that stopped. */
export type StepMarker = 'todo' | 'live' | 'done' | 'failed' | 'stopped';
export type StepTone = 'neutral' | 'success' | 'warning' | 'critical' | 'info';

export interface StepRow {
  key: StepKey;
  label: string;
  marker: StepMarker;
  /** The state in words, or an empty string for a step to do. */
  statusText: string;
  tone: StepTone | null;
  /** A second line under the step, or an empty string. */
  note: string;
  /** A valid transaction hash, or null. */
  txHash: string | null;
  /** The explorer of the chain of the transaction. */
  explorerTxUrl: string | null;
}

export function transferLabel(from: ChainOk, amountIn: bigint | null): string {
  const amount = amountIn === null ? '' : `${exactText(amountIn, from.native.decimals)} `;
  return `Send ${amount}${from.native.symbol} on ${from.name}`;
}

export function deliveryLabel(to: ChainOk): string {
  return `NEAR Intents delivers ${to.native.symbol} on ${to.name}`;
}

function validHash(value: string | null): string | null {
  return value !== null && HASH_RE.test(value) ? value : null;
}

function transferRow(flow: BridgeFlow, running: boolean, from: ChainOk, amountIn: bigint | null): StepRow {
  const { transfer } = flow;
  const base = {
    key: 'transfer' as const,
    label: transferLabel(from, amountIn),
    note: '',
    txHash: validHash(transfer.txHash),
    explorerTxUrl: from.explorerTxUrl
  };
  const open = transfer.status === 'sending' || transfer.status === 'pending';
  if (open && !running) {
    return {
      ...base,
      marker: 'stopped',
      statusText: transfer.status === 'pending' ? 'Not known' : 'Stopped',
      tone: 'neutral'
    };
  }
  switch (transfer.status) {
    case 'sending':
      return { ...base, marker: 'live', statusText: 'Sending', tone: 'info' };
    case 'pending':
      return { ...base, marker: 'live', statusText: 'Pending', tone: 'info' };
    case 'done':
      return { ...base, marker: 'done', statusText: 'Done', tone: 'success' };
    case 'failed':
      return {
        ...base,
        marker: 'failed',
        statusText: flow.failedJob?.state === 'expired' ? 'Expired' : 'Reverted',
        tone: 'critical'
      };
    default:
      if (flow.outcomeUnknown) return { ...base, marker: 'stopped', statusText: 'Not known', tone: 'neutral' };
      return { ...base, marker: 'todo', statusText: '', tone: null };
  }
}

function deliveryRow(flow: BridgeFlow, running: boolean, from: ChainOk, to: ChainOk): StepRow {
  const { delivery } = flow;
  const base = {
    key: 'delivery' as const,
    label: deliveryLabel(to),
    note: '',
    txHash: validHash(delivery.txHash),
    explorerTxUrl: to.explorerTxUrl
  };
  const open = delivery.status === 'waiting' || delivery.status === 'processing';
  if (open && !running) return { ...base, marker: 'stopped', statusText: 'Not known', tone: 'neutral' };
  if (open && delivery.unknown) {
    return { ...base, marker: 'live', statusText: 'Not known now', tone: 'warning', note: UNKNOWN_TEXT };
  }
  switch (delivery.status) {
    case 'waiting':
      return {
        ...base,
        marker: 'live',
        statusText: 'Waiting',
        tone: 'info',
        note: 'NEAR Intents did not see the deposit yet.'
      };
    case 'processing':
      return { ...base, marker: 'live', statusText: 'Processing', tone: 'info', note: 'NEAR Intents saw the deposit.' };
    case 'done':
      return { ...base, marker: 'done', statusText: 'Delivered', tone: 'success' };
    case 'refunded':
      return {
        ...base,
        marker: 'failed',
        statusText: 'Refunded',
        tone: 'warning',
        note: `NEAR Intents sent the deposit back to the relayer on ${from.name}.`
      };
    case 'failed':
      return { ...base, marker: 'failed', statusText: 'Failed', tone: 'critical' };
    default:
      return { ...base, marker: 'todo', statusText: '', tone: null };
  }
}

/**
 * The rows of the step list. `phase` is the phase that the sheet shows: when the flow stopped (the session ended, or
 * a step failed), a step that was still open is not live.
 * @param amountIn the amount of the confirmed request, else of the field, else null
 */
export function stepRows(
  flow: BridgeFlow,
  phase: BridgePhase,
  from: ChainOk,
  to: ChainOk,
  amountIn: bigint | null
): StepRow[] {
  const running = phase === 'running';
  return [transferRow(flow, running, from, amountIn), deliveryRow(flow, running, from, to)];
}

/** The one sentence that the live region reads while the flow runs. */
export function progressText(flow: BridgeFlow, from: ChainOk, to: ChainOk): string {
  const trouble = flow.pollTrouble ? ` ${POLL_TROUBLE_TEXT}` : '';
  switch (activeStep(flow)) {
    case 'transfer': {
      const label = transferLabel(from, toBigInt(flow.request?.amountIn ?? null));
      if (flow.transfer.status === 'sending') return `${label}: sending.${trouble}`;
      return `${label}: waiting for the transaction to be mined.${trouble}`;
    }
    case 'delivery': {
      const label = deliveryLabel(to);
      if (flow.delivery.unknown) return `${label}: ${UNKNOWN_TEXT}${trouble}`;
      if (flow.delivery.status === 'processing') return `${label}: NEAR Intents saw the deposit.${trouble}`;
      return `${label}: waiting for NEAR Intents to see the deposit.${trouble}`;
    }
    default:
      return '';
  }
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
  /** The explorer of the chain of `txHash`. */
  explorerTxUrl: string | null;
  /** The deposit address to check, or null. */
  depositAddress: string | null;
}

/** The phase that the sheet shows: a session that ended anywhere on the page ends the flow view too. */
export function shownPhase(flow: BridgeFlow, sessionOver: boolean): BridgePhase {
  return sessionOver ? 'session' : flow.phase;
}

function failedResult(flow: BridgeFlow, from: ChainOk, to: ChainOk, context: BridgeTextContext): ResultView {
  const none = { txHash: null, explorerTxUrl: null, depositAddress: null };
  if (flow.failedJob) {
    const what = flow.failedJob.state === 'expired' ? 'expired before it was mined' : 'reverted';
    return {
      tone: 'critical',
      title: 'Bridge stopped',
      text: `The transfer ${what}. NEAR Intents got nothing. Check the quote and try again.`,
      txHash: validHash(flow.failedJob.txHash),
      explorerTxUrl: from.explorerTxUrl,
      depositAddress: null
    };
  }
  switch (flow.delivery.status) {
    case 'refunded':
      return {
        tone: 'warning',
        title: 'Bridge refunded',
        text: `NEAR Intents sent the deposit back to the relayer on ${from.name}. No gas went to ${to.name}. Check the quote and try again.`,
        txHash: validHash(flow.delivery.txHash),
        explorerTxUrl: from.explorerTxUrl,
        depositAddress: flow.depositAddress
      };
    case 'failed':
      return {
        tone: 'critical',
        title: 'Bridge failed',
        text: `NEAR Intents reports that the bridge failed. Check the deposit address on ${from.name} before you try again.`,
        ...none,
        depositAddress: flow.depositAddress
      };
    default:
      break;
  }
  if (flow.outcomeUnknown) {
    return { tone: 'warning', title: 'Result not known', text: unknownOutcomeText(from.name), ...none };
  }
  return { tone: 'critical', title: 'Bridge stopped', text: bridgeErrorText(flow.error, context), ...none };
}

/** The result block at the top of the sheet. Null while there is no result to show. */
export function resultView(
  flow: BridgeFlow,
  phase: BridgePhase,
  from: ChainOk,
  to: ChainOk,
  context: BridgeTextContext
): ResultView | null {
  switch (phase) {
    case 'done': {
      const delivered = toBigInt(flow.delivery.amountOut);
      const minOut = toBigInt(flow.minAmountOut ?? flow.request?.minAmountOut ?? null);
      const { symbol, decimals } = to.native;
      let text = '';
      if (delivered !== null) text = `The relayer received ${nativeText(delivered, decimals)} ${symbol} on ${to.name}.`;
      else if (minOut !== null)
        text = `The relayer received at least ${nativeText(minOut, decimals)} ${symbol} on ${to.name}.`;
      return {
        tone: 'success',
        title: 'Bridge done',
        text,
        txHash: validHash(flow.delivery.txHash),
        explorerTxUrl: to.explorerTxUrl,
        depositAddress: null
      };
    }
    case 'failed':
      return failedResult(flow, from, to, context);
    case 'session':
      return {
        tone: 'warning',
        title: 'Session ended',
        text: SESSION_TEXT,
        txHash: null,
        explorerTxUrl: null,
        depositAddress: null
      };
    default:
      return null;
  }
}

/** The warning of the edit phase (for example `quote_changed`), or an empty string. */
export function editNotice(flow: BridgeFlow, phase: BridgePhase, context: BridgeTextContext): string {
  if (phase !== 'edit' || flow.error === null) return '';
  return bridgeErrorText(flow.error, context);
}

export interface ReviewView {
  /** `0.05 ETH on Ethereum`: the exact amount that the relayer sends. */
  send: string;
  /** `780.4 POL on Polygon`: the least that the relayer receives. */
  minimum: string;
  /** `This sends 1 transaction from the relayer on Ethereum.` */
  sends: string;
}

/** The exact amounts right above the confirm action. Null when no quote can be confirmed. */
export function reviewView(quote: BridgeQuote | null, usable: boolean, from: ChainOk, to: ChainOk): ReviewView | null {
  if (quote === null || !usable) return null;
  const amountIn = toBigInt(quote.amountIn) ?? 0n;
  const minOut = toBigInt(quote.minAmountOut) ?? 0n;
  return {
    send: `${exactText(amountIn, from.native.decimals)} ${quote.fromSymbol} on ${from.name}`,
    minimum: `${nativeText(minOut, to.native.decimals)} ${quote.toSymbol} on ${to.name}`,
    sends: `This sends 1 transaction from the relayer on ${from.name}.`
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

/** Why the confirm waits. Short: the full sentence of an error shows next to the field or in the quote. */
function blockedReason(input: {
  amount: AmountCheck;
  quote: BridgeQuote | null;
  expired: boolean;
  needsQuote: boolean;
  quoteFailed: boolean;
}): string {
  switch (true) {
    case !input.amount.ok:
      return 'Enter a valid amount to get a quote.';
    case input.quote === null && input.quoteFailed:
      return 'There is no quote. Get a new quote to continue.';
    case input.quote === null:
      return 'Wait for the quote.';
    case input.expired:
      return 'The quote expired. A new quote is on the way.';
    case input.needsQuote:
      return 'Wait for the new quote.';
    default:
      return 'Wait for the quote of this amount.';
  }
}

export function footerView(input: {
  phase: BridgePhase;
  needsQuote: boolean;
  usable: boolean;
  quote: BridgeQuote | null;
  quoteLoading: boolean;
  expired: boolean;
  amount: AmountCheck;
  /** The last quote read failed. */
  quoteFailed: boolean;
}): FooterView {
  const { phase, needsQuote, usable, quote, quoteLoading } = input;
  switch (phase) {
    case 'running':
      return { label: 'Bridging', action: 'none', disabled: true, busy: true, reason: '' };
    case 'done':
      return { label: 'Done', action: 'close', disabled: false, busy: false, reason: '' };
    case 'session':
      return { label: SIGN_IN_LABEL, action: 'sign-in', disabled: false, busy: false, reason: '' };
    default:
      break;
  }
  const disabled = phase === 'failed' ? !usable : !usable || needsQuote;
  let label = phase === 'failed' ? 'Try again' : 'Bridge';
  if (phase === 'edit' && quote && quoteLoading) label = 'Updating quote';
  const reason = disabled ? blockedReason({ ...input, quoteFailed: input.quoteFailed && !quoteLoading }) : '';
  return { label, action: 'confirm', disabled, busy: false, reason };
}

/** True while a flow holds the sheet: a request or a transfer is out, or a result waits for the operator. */
export function flowActive(flow: BridgeFlow, dismissed: boolean): boolean {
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

export function flowBarView(flow: BridgeFlow, from: Pick<Chain, 'name'>, to: Pick<Chain, 'name'>): FlowBarView {
  const title = `Gas bridge to ${to.name}`;
  switch (flow.phase) {
    case 'running': {
      switch (activeStep(flow)) {
        case 'delivery':
          return { tone: 'info', text: `${title}: NEAR Intents delivers` };
        default:
          return { tone: 'info', text: `${title}: transfer on ${from.name}, pending` };
      }
    }
    case 'done':
      return { tone: 'success', text: `${title} done` };
    default:
      return { tone: 'critical', text: flow.delivery.status === 'refunded' ? `${title} refunded` : `${title} stopped` };
  }
}

/** The balance at the confirm, from the chain of the overview. */
export function balanceOf(chain: Chain | null | undefined): bigint | null {
  return chain !== null && chain !== undefined && chain.status === 'ok' ? nativeBalance(chain) : null;
}
