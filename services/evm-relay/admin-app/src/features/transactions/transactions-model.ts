// The view model of the transaction list: the chain choice, the paged list of each chain, and the view of each row.
// Pure functions: no DOM access, no React. The section reads only what these functions give.
// The rules:
// - Pending rows first, then the final rows newest first. Rows are keyed by job id.
// - Cursor paging with PAGE_SIZE rows a page ("Load more"). A refresh reads the first page again and keeps the older
//   pages that the operator loaded, and their cursor.
// - The chosen chain is stored under STORAGE_KEY. A stored chain that the Worker does not serve now falls back to the
//   first chain.
// - In `deduct` mode the list also shows the fee terms of each relay: estimated, taken, used, and the net.
import type { Chain, ChainOk, HistoryRow, JobKind, JobState, TransactionsPage } from '../../lib/api';
import { rowCharge } from '../../lib/charges';
import {
  absoluteTime,
  formatAmount,
  formatCount,
  formatFixed,
  formatUsd,
  relativeTime,
  shortHex,
  toBigInt,
  usdCents
} from '../../lib/format';

/** The rows of one page. */
export const PAGE_SIZE = 25;
/** The localStorage key of the chosen chain. */
export const STORAGE_KEY = 'relay-admin-chain';

export const STATE_TEXT: Record<JobState, string> = {
  pending: 'Pending',
  succeeded: 'Succeeded',
  reverted: 'Reverted',
  expired: 'Expired'
};

export const KIND_TEXT: Record<JobKind, string> = {
  relay: 'Relay',
  approve: 'Approve',
  swap: 'Swap',
  bridge: 'Bridge'
};

/** The note under a list that shows the fee terms. */
export const CHARGE_NOTE =
  'Net is the fee taken less the gas used, in USD at the current price of the native coin. ' +
  'A relay that did not run paid gas but no fee.';

/** Why a relay that did not run took no fee. */
export const NOT_TAKEN_TEXT = 'The batch did not run, so its fee call did not run either.';

// ---------------------------------------------------------------------------------------------------------------
// The chain choice.
// ---------------------------------------------------------------------------------------------------------------

/** The chain id of a stored value. Null when the value is not a chain id. */
export function storedChainId(text: string | null): number | null {
  if (text === null || !/^\d{1,15}$/.test(text)) return null;
  return Number(text);
}

/**
 * The chain that the list shows: the chosen chain while the Worker serves it, else the stored chain while the Worker
 * serves it, else the first chain. Null when the Worker serves no chain (or no overview is there yet).
 */
export function pickChain(
  chains: readonly Pick<Chain, 'chainId'>[],
  chosen: number | null,
  stored: number | null
): number | null {
  const served = (chainId: number | null) => chainId !== null && chains.some(chain => chain.chainId === chainId);
  if (served(chosen)) return chosen;
  if (served(stored)) return stored;
  return chains[0]?.chainId ?? null;
}

export interface ChainOption {
  chainId: number;
  name: string;
  /** The count of final relays of the chain, grouped. Null for a chain that the Worker could not check. */
  countText: string | null;
  /** The accessible name of the tab, and the text of the option of the select. */
  label: string;
}

/** The choices of the chain selector, in the order of the overview. */
export function chainOptions(chains: readonly Chain[]): ChainOption[] {
  return chains.map(chain => {
    if (chain.status !== 'ok') {
      return { chainId: chain.chainId, name: chain.name, countText: null, label: `${chain.name}, not checked` };
    }
    const relays = chain.stats.relays;
    const countText = formatCount(relays.succeeded + relays.reverted + relays.expired);
    return { chainId: chain.chainId, name: chain.name, countText, label: `${chain.name}, ${countText} relays` };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The paged list of each chain.
// ---------------------------------------------------------------------------------------------------------------

export interface ChainList {
  pending: HistoryRow[];
  rows: HistoryRow[];
  /** The cursor of the next page, or null on the last page. */
  nextBefore: number | null;
  /** The count of pages read: 1 after the first read, 1 more for each "Load more". */
  pages: number;
  /** True after the first successful read. */
  loaded: boolean;
  /** The token of the refresh that is out, or 0. A refresh that the next one replaced does not clear it. */
  refreshToken: number;
  /** The errorText of the last failed refresh. Null after a success. */
  refreshError: string | null;
  loadingMore: boolean;
  /** The sentence of the last failed "Load more". */
  moreError: string | null;
}

/** The list of each chain, by chain id. */
export type Lists = ReadonlyMap<number, ChainList>;

export const EMPTY_LIST: ChainList = {
  pending: [],
  rows: [],
  nextBefore: null,
  pages: 0,
  loaded: false,
  refreshToken: 0,
  refreshError: null,
  loadingMore: false,
  moreError: null
};

export type ListAction =
  | { type: 'refresh-start'; chainId: number; token: number }
  | { type: 'refresh-done'; chainId: number; token: number; page: TransactionsPage }
  | { type: 'refresh-failed'; chainId: number; token: number; text: string }
  | { type: 'refresh-aborted'; chainId: number; token: number }
  | { type: 'more-start'; chainId: number }
  | { type: 'more-done'; chainId: number; page: TransactionsPage }
  | { type: 'more-failed'; chainId: number; text: string };

/** True when "Load more" can start: the first page is there, a next page exists, and no "Load more" is out. */
export function canLoadMore(list: ChainList | undefined): boolean {
  return list !== undefined && list.loaded && list.nextBefore !== null && !list.loadingMore;
}

function endRefresh(list: ChainList, token: number): number {
  return list.refreshToken === token ? 0 : list.refreshToken;
}

/** The first page of a refresh, merged with the rows on screen. */
function mergeFirstPage(list: ChainList, page: TransactionsPage): ChainList {
  if (!list.loaded || list.pages <= 1) {
    return { ...list, pending: page.pending, rows: page.rows, nextBefore: page.nextBefore, pages: 1, loaded: true };
  }
  // Keep the older pages that the operator loaded, and their cursor.
  const fresh = new Set([...page.pending, ...page.rows].map(row => row.id));
  const older = list.rows.filter(row => !fresh.has(row.id));
  return { ...list, pending: page.pending, rows: [...page.rows, ...older], loaded: true };
}

/** The next page of a "Load more", added after the rows on screen. A row that is on screen already is not added. */
function appendPage(list: ChainList, page: TransactionsPage): ChainList {
  const known = new Set([...list.pending, ...list.rows].map(row => row.id));
  return {
    ...list,
    rows: [...list.rows, ...page.rows.filter(row => !known.has(row.id))],
    nextBefore: page.nextBefore,
    pages: list.pages + 1
  };
}

function nextList(list: ChainList, action: ListAction): ChainList {
  switch (action.type) {
    case 'refresh-start':
      return { ...list, refreshToken: action.token };
    case 'refresh-done': {
      const refreshToken = endRefresh(list, action.token);
      // An answer for another chain is not used.
      if (action.page.chainId !== action.chainId) return { ...list, refreshToken };
      return { ...mergeFirstPage(list, action.page), refreshToken, refreshError: null, moreError: null };
    }
    case 'refresh-failed':
      return { ...list, refreshToken: endRefresh(list, action.token), refreshError: action.text };
    case 'refresh-aborted':
      return { ...list, refreshToken: endRefresh(list, action.token) };
    case 'more-start':
      if (!canLoadMore(list)) return list;
      return { ...list, loadingMore: true, moreError: null };
    case 'more-done':
      if (action.page.chainId !== action.chainId) return { ...list, loadingMore: false };
      return { ...appendPage(list, action.page), loadingMore: false };
    case 'more-failed':
      return { ...list, loadingMore: false, moreError: `Could not load more transactions. ${action.text}` };
    default:
      return list;
  }
}

/** The lists after an action. The same object when nothing changed. */
export function listsReducer(lists: Lists, action: ListAction): Lists {
  const list = lists.get(action.chainId) ?? EMPTY_LIST;
  const next = nextList(list, action);
  if (next === list) return lists;
  const copy = new Map(lists);
  copy.set(action.chainId, next);
  return copy;
}

// ---------------------------------------------------------------------------------------------------------------
// The view of a row.
// ---------------------------------------------------------------------------------------------------------------

/** The tone of a state. StatusTone of the StatusBadge building block takes each value. */
export type RowTone = 'success' | 'critical' | 'warning' | 'info';

export function stateTone(state: JobState): RowTone {
  switch (state) {
    case 'succeeded':
      return 'success';
    case 'reverted':
      return 'critical';
    case 'expired':
      return 'warning';
    default:
      return 'info';
  }
}

/** An amount for display: the number, and its unit in a quieter weight. */
export interface AmountView {
  value: string;
  unit: string;
}

/** One step of the charge comparison of a relay. */
export interface ChargeStep extends AmountView {
  /** A second line: the gas units, or the quoted fee of a fee that the relay did not take. Null for none. */
  second: string | null;
  /** The USD value at the current price, as `≈ $0.41`. Null when no price is known. */
  usd: string | null;
  /** The USD value in cents, for the bars. Null when no price is known. */
  cents: bigint | null;
}

export interface ChargeView {
  /** The gas cost that the route estimated. */
  estimated: ChargeStep;
  /** The fee that the user paid. `None` for a relay that did not run. */
  taken: ChargeStep;
  wasTaken: boolean;
  /** NOT_TAKEN_TEXT for a relay that did not run, else null. */
  takenNote: string | null;
  /** The gas cost that the relayer paid. Null while the relay is pending. */
  used: ChargeStep | null;
  /** Taken less used, signed, as `+$0.12`. Null while the relay is pending or when a price is not known. */
  net: string | null;
  netNegative: boolean;
  /**
   * The length of each bar, 0 to 100, against the largest of the three USD values. Null when a USD value is not
   * known (or the relay is pending): the page then shows no bars, never a partial comparison.
   */
  bars: { estimated: number; taken: number; used: number } | null;
}

export interface RowView {
  id: string;
  state: JobState;
  stateText: string;
  tone: RowTone;
  /** `2 attempts` when the Sender sent the job more than once, else null. */
  attemptsText: string | null;
  kind: JobKind;
  kindText: string;
  /** What a rebalance step sold: `150.00 USDC for at least 0.0412 ETH`. Null for a relay. */
  detailText: string | null;
  /** The operator who started a rebalance step or a gas bridge. Null for a relay. */
  operator: string | null;
  /** What a gas bridge sent and where. Null for every other kind. */
  bridge: BridgeView | null;
  /** The address that the transaction went to. */
  to: string;
  hash: string;
  explorerAddressUrl: string | null;
  explorerTxUrl: string | null;
  /** The gas units, grouped: `182,331`. Null while the relay is pending. */
  gasText: string | null;
  /** The gas cost in the native coin, with its USD value at the current price. Null while pending or not known. */
  cost: (AmountView & { usd: string | null }) | null;
  /** The time of the row: the final time, else the send time. */
  at: number;
  /** `4 min ago`. */
  timeText: string;
  /** `Sent 15 Dec 2026, 14:02:11, final 15 Dec 2026, 14:02:30`. */
  timeTitle: string;
  pending: boolean;
  /** The fee terms in `deduct` mode. Null in another mode, or for a row with no charge. */
  charge: ChargeView | null;
}

/**
 * The fraction digits of the gas costs of a chain: three significant digits of its cost per relay. One count for the
 * whole column keeps the decimal points in line.
 */
export function costDigits(chain: Chain | null): number {
  if (chain === null || chain.status !== 'ok') return 6;
  const cost = toBigInt(chain.gas.costPerRelayWei);
  const decimals = chain.native.decimals;
  if (cost === null || cost === 0n) return Math.min(6, decimals);
  const scale = 10n ** BigInt(decimals);
  if (cost >= scale) return Math.min(4, decimals);
  const zeros = decimals - cost.toString().length;
  return Math.min(zeros + 3, 10, decimals);
}

/** What a rebalance step sold, and for a swap the least native coin that it takes. Null for a relay. */
export function detailText(row: Pick<HistoryRow, 'kind' | 'detail'>, chain: Chain | null): string | null {
  if (row.detail === null || chain === null || chain.status !== 'ok') return null;
  const detail = row.detail;
  const token = chain.tokens.find(item => item.token.toLowerCase() === detail.token.toLowerCase());
  const amountIn = toBigInt(detail.amountIn) ?? 0n;
  const sold = token
    ? `${formatAmount(amountIn, token.decimals, { significant: 6, maxFraction: 2, minFraction: 2 })} ${token.symbol}`
    : `${detail.amountIn} units of ${shortHex(detail.token)}`;
  if (row.kind === 'approve') return sold;
  const minOut = toBigInt(detail.minAmountOut);
  if (minOut === null) return sold;
  const native = chain.native;
  const received = formatAmount(minOut, native.decimals, { significant: 4, maxFraction: 6 });
  return `${sold} for at least ${received} ${native.symbol}`;
}

export interface BridgeView {
  /** `0.05 ETH to Polygon`: the amount that the relayer sent, and the chain that gets the gas. */
  text: string;
  /** `At least 780.4 POL`, or null when the destination chain is not known now. */
  minimum: string | null;
  /** The deposit address of NEAR Intents that got the transfer. */
  depositAddress: string;
}

/**
 * What a gas bridge sent and where. Null for every other kind. The amount is in the native coin of the chain of the
 * list; the minimum is in the native coin of the destination chain, read from `chains`.
 */
export function bridgeView(
  row: Pick<HistoryRow, 'kind' | 'bridge'>,
  chain: Chain | null,
  chains: readonly Chain[]
): BridgeView | null {
  if (row.kind !== 'bridge' || row.bridge === null) return null;
  const detail = row.bridge;
  const to = chains.find(item => item.chainId === detail.toChainId);
  const toName = to?.name ?? `chain ${detail.toChainId}`;
  const amountIn = toBigInt(detail.amountIn);
  const sent =
    chain !== null && chain.status === 'ok' && amountIn !== null
      ? `${formatAmount(amountIn, chain.native.decimals, { significant: 6, maxFraction: 8 })} ${chain.native.symbol}`
      : `${detail.amountIn} wei`;
  const minOut = toBigInt(detail.minAmountOut);
  const minimum =
    to !== undefined && to.status === 'ok' && minOut !== null
      ? `At least ${formatAmount(minOut, to.native.decimals, { significant: 5, maxFraction: 8 })} ${to.native.symbol}`
      : null;
  return { text: `${sent} to ${toName}`, minimum, depositAddress: detail.depositAddress };
}

/** The tooltip of the time of a row. */
export function timeTitle(row: Pick<HistoryRow, 'createdAt' | 'finishedAt'>): string {
  const sent = `Sent ${absoluteTime(row.createdAt)}`;
  return row.finishedAt === null ? sent : `${sent}, final ${absoluteTime(row.finishedAt)}`;
}

function usdText(cents: bigint | null): string | null {
  return cents === null ? null : formatUsd(cents, { approximate: true });
}

function share(cents: bigint, max: bigint): number {
  if (max <= 0n || cents <= 0n) return 0;
  return Number((cents * 1000n) / max) / 10;
}

/** The charge view of a relay row of an available chain. Null for a row with no charge. */
export function chargeView(row: HistoryRow, chain: ChainOk): ChargeView | null {
  const charge = rowCharge(row, chain.native, chain.tokens);
  if (charge === null) return null;
  const native = chain.native;
  const digits = costDigits(chain);
  const nativeText = (wei: bigint) => formatFixed(wei, native.decimals, digits);

  const estimatedCents = usdCents(charge.estimatedCostWei, native.decimals, native.priceUsd);
  const estimated: ChargeStep = {
    value: nativeText(charge.estimatedCostWei),
    unit: native.symbol,
    second: `${formatCount(BigInt(charge.estimatedGas))} gas`,
    usd: usdText(estimatedCents),
    cents: estimatedCents
  };

  const taken: ChargeStep = charge.wasTaken
    ? {
        value: charge.taken.value,
        unit: charge.taken.unit,
        second: null,
        usd: usdText(charge.taken.cents),
        cents: charge.taken.cents
      }
    : {
        value: 'None',
        unit: '',
        second: `quoted ${charge.taken.value} ${charge.taken.unit}`,
        usd: null,
        cents: 0n
      };

  const usedWei = toBigInt(row.feeWei);
  const usedGas = toBigInt(row.gasUsed);
  const usedCents = usedWei === null ? null : usdCents(usedWei, native.decimals, native.priceUsd);
  const used: ChargeStep | null =
    usedWei === null
      ? null
      : {
          value: nativeText(usedWei),
          unit: native.symbol,
          second: usedGas === null ? null : `${formatCount(usedGas)} gas`,
          usd: usdText(usedCents),
          cents: usedCents
        };

  let bars: ChargeView['bars'] = null;
  if (estimated.cents !== null && taken.cents !== null && used !== null && used.cents !== null) {
    const values = [estimated.cents, taken.cents, used.cents];
    const max = values.reduce((a, b) => (b > a ? b : a), 0n);
    if (max > 0n) {
      bars = {
        estimated: share(estimated.cents, max),
        taken: share(taken.cents, max),
        used: share(used.cents, max)
      };
    }
  }

  return {
    estimated,
    taken,
    wasTaken: charge.wasTaken,
    takenNote: charge.wasTaken ? null : NOT_TAKEN_TEXT,
    used,
    net: charge.net === null ? null : formatUsd(charge.net, { signed: true }),
    netNegative: charge.net !== null && charge.net < 0n,
    bars
  };
}

/** True in `deduct` mode, when the chain has a charged relay or a row on screen has a charge. */
export function showsCharges(mode: string, chain: Chain | null, rows: readonly Pick<HistoryRow, 'charge'>[]): boolean {
  if (mode !== 'deduct' || chain === null) return false;
  const charged = chain.status === 'ok' && (chain.stats.charges?.relays ?? 0) > 0;
  return charged || rows.some(row => row.charge !== null);
}

/**
 * The view of one row. `charges`: the list shows the fee terms (showsCharges). `chains`: every chain of the overview,
 * for the destination of a gas bridge.
 */
export function rowView(
  row: HistoryRow,
  chain: Chain | null,
  charges: boolean,
  now: number,
  chains: readonly Chain[] = []
): RowView {
  const at = row.finishedAt ?? row.createdAt;
  const ok = chain !== null && chain.status === 'ok' ? chain : null;
  const usedWei = toBigInt(row.feeWei);
  const usedGas = toBigInt(row.gasUsed);
  let cost: RowView['cost'] = null;
  if (ok !== null && usedWei !== null) {
    const native = ok.native;
    cost = {
      value: formatFixed(usedWei, native.decimals, costDigits(ok)),
      unit: native.symbol,
      usd: usdText(usdCents(usedWei, native.decimals, native.priceUsd))
    };
  }
  return {
    id: row.id,
    state: row.state,
    stateText: STATE_TEXT[row.state],
    tone: stateTone(row.state),
    attemptsText: row.attempts > 1 ? `${row.attempts} attempts` : null,
    kind: row.kind,
    kindText: KIND_TEXT[row.kind],
    detailText: detailText(row, chain),
    operator: row.operator,
    bridge: bridgeView(row, chain, chains),
    to: row.evmAddress,
    hash: row.txHash,
    explorerAddressUrl: chain?.explorerAddressUrl ?? null,
    explorerTxUrl: chain?.explorerTxUrl ?? null,
    gasText: usedGas === null ? null : formatCount(usedGas),
    cost,
    at,
    timeText: relativeTime(at, now),
    timeTitle: timeTitle(row),
    pending: row.state === 'pending',
    charge: charges && ok !== null ? chargeView(row, ok) : null
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The view of the list.
// ---------------------------------------------------------------------------------------------------------------

/**
 * `loading`: no read succeeded yet (skeleton rows). `failed`: no read succeeded and the last one failed.
 * `empty`: the chain has no transaction. `rows`: rows are on screen.
 */
export type ListPhase = 'loading' | 'failed' | 'empty' | 'rows';

export interface ListView {
  phase: ListPhase;
  rows: RowView[];
  /** True when the list shows the fee terms of each relay (`deduct` mode). */
  charges: boolean;
  /** CHARGE_NOTE when the list shows the fee terms and has rows, else null. */
  note: string | null;
  /** `Showing 27 transactions`. Null when no row is on screen. */
  showingText: string | null;
  /** A next page exists. */
  hasMore: boolean;
  loadingMore: boolean;
  /** A refresh of this chain is out. */
  refreshing: boolean;
  /**
   * The sentence of a failed refresh: the errorText alone in the `failed` phase, with `Could not refresh the
   * transactions.` before it while rows are on screen. Null after a success.
   */
  errorText: string | null;
  moreError: string | null;
  /** `No transactions on Base yet.` */
  emptyText: string;
  /** The table caption, for a screen reader: `Transactions on Base`. */
  caption: string;
}

export function showingText(count: number): string {
  return `Showing ${formatCount(count)} ${count === 1 ? 'transaction' : 'transactions'}`;
}

function phaseOf(list: ChainList | undefined, count: number): ListPhase {
  if (list === undefined || !list.loaded) return list?.refreshError ? 'failed' : 'loading';
  return count === 0 ? 'empty' : 'rows';
}

/** The view of the list of one chain. `chains`: every chain of the overview, for the destination of a gas bridge. */
export function listView(
  list: ChainList | undefined,
  chain: Chain | null,
  mode: string,
  now: number,
  chains: readonly Chain[] = []
): ListView {
  const all = list === undefined ? [] : [...list.pending, ...list.rows];
  const phase = phaseOf(list, all.length);
  const charges = showsCharges(mode, chain, all);
  const name = chain?.name ?? 'this chain';
  let errorText: string | null = null;
  if (list?.refreshError) {
    errorText = phase === 'failed' ? list.refreshError : `Could not refresh the transactions. ${list.refreshError}`;
  }
  return {
    phase,
    rows: all.map(row => rowView(row, chain, charges, now, chains)),
    charges,
    note: charges && all.length > 0 ? CHARGE_NOTE : null,
    showingText: all.length > 0 ? showingText(all.length) : null,
    hasMore: list !== undefined && list.loaded && list.nextBefore !== null,
    loadingMore: list?.loadingMore ?? false,
    refreshing: (list?.refreshToken ?? 0) !== 0,
    errorText,
    moreError: list?.moreError ?? null,
    emptyText: `No transactions on ${name} yet.`,
    caption: `Transactions on ${name}`
  };
}
