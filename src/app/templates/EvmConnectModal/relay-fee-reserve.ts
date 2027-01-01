/**
 * The relay fee of a relay deposit in `deduct` gas mode. The typed amount is what the user sends; every fee comes out
 * of it, and the relay fee is one more fee. A quote that the wallet can sign needs the funds at the deposit address,
 * so the review keeps a reserve for each relay of the route, in the source token:
 * - the relay estimate of the route times `RELAY_ESTIMATE_MARGIN`, when the relay gives an estimate
 *   (`relay-fee-estimate.ts`), but never above the fee limit;
 * - else the fee limit: the highest fee that the wallet accepts for one relay (`relayMaxFeeUnits`).
 * Each route bridges the typed amount less the reserve. At the send, each relay asks for its quote and refuses a fee
 * above the reserve of one relay (`relayFeeHooks`). In `sponsor` mode the reserve is 0 and nothing changes.
 *
 * The reserve is the highest fee that the user reviewed, not what the deposit pays. When the funds are at the address,
 * the wallet gets the exact fees (`RelayArrivalFees`, `relay-arrival-fee.ts`), and they take the place of the reserve:
 * the route then bridges the typed amount less the exact fees, and nothing stays at the deposit address.
 *
 * These are module functions, not code in the screen: each branch in the screen's body counts against the hooks lint
 * rule (see `EvmBridgeDepositScreen.tsx`).
 */
import { formatUnits, parseUnits } from 'viem';

import { RelayApiError, RelayRefusedError } from 'lib/evm-relay/errors';
import type { RelayReviewedFee } from 'lib/evm-relay/guards';
import { lowerAddress } from 'lib/evm-relay/parse';
import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import type { RelaySendFee } from 'lib/evm-relay/provider';
import { quoteRelayFee, type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode } from 'lib/evm-relay/types';
import type { BridgeDepositReserveCause } from 'lib/telemetry/ui-producer-diagnostics';
import type { ExecutorBurnPlan } from 'lib/usdcx/executor';

import type { RelayRoute } from './relay-deposit-record';

/**
 * Where the reserve is: `off` in `sponsor` mode (no fee), `loading` while the wallet reads its price of the token,
 * `ready` with a value, `unavailable` when the wallet has no price of the token or no relay config for the chain.
 */
export type RelayFeeReserveStatus = 'off' | 'loading' | 'ready' | 'unavailable';

/** The fee limit of the chain in the source token, as the wallet's price read gives it. */
export interface RelayFeeLimit {
  status: RelayFeeReserveStatus;
  /** The highest fee of ONE relay in base units of the source token. It is 0 unless the status is `ready`. */
  unitsPerRelay: bigint;
  /** Closed diagnostic cause when `status` is `unavailable`. */
  reserveCause?: BridgeDepositReserveCause;
}

/**
 * Why the relay cannot run a deposit now, as the wallet learns before the user sends funds (the fee estimate in
 * `deduct` mode, the account read in `sponsor` mode):
 * - `relayer-unfunded`: the relayer cannot pay the gas on the chain (`relayer_unfunded`, or `relayerFunded: false`);
 * - `config-mismatch`: the answer of the service does not agree with the wallet config (`RelayMismatchError`), for
 *   example another fee recipient.
 */
export type RelayBlockCause = 'relayer-unfunded' | 'config-mismatch';

/** The reserve of ONE relay of each route, in base units of the source token. */
export interface RelayFeeReserve {
  status: RelayFeeReserveStatus;
  /** Set with `unavailable` when the relay cannot run a deposit now. */
  blocked?: RelayBlockCause;
  /** Set with `unavailable` (when `blocked` is undefined) for closed telemetry diagnostics. */
  reserveCause?: BridgeDepositReserveCause;
  /** `sponsor` mode: true while the first check of the relayer is in flight. The amount step waits for it. */
  checking?: boolean;
  /** 0 unless the status is `ready`. Null while the first estimate of the route is in flight. */
  perRelay: Readonly<Record<RelayRoute, bigint | null>>;
  /** The Circle relay estimate before the wallet adds its reserve margin. */
  circleEstimate?: bigint;
  /** The Agglayer relay estimate before the wallet adds its reserve margin. */
  agglayerEstimate?: bigint;
}

const ZERO_PER_RELAY: RelayFeeReserve['perRelay'] = { agglayer: 0n, epoch: 0n, usdcx: 0n };

export const RELAY_FEE_RESERVE_OFF: RelayFeeReserve = { status: 'off', perRelay: ZERO_PER_RELAY };

const RELAY_FEE_RESERVE_CHECKING: RelayFeeReserve = { status: 'off', perRelay: ZERO_PER_RELAY, checking: true };

/** The answer of one `sponsor` mode check of the relayer: the cause that blocks a deposit, or undefined for none. */
export interface RelaySponsorCheck {
  cause: RelayBlockCause | undefined;
}

/**
 * The reserve in `sponsor` mode. The relayer pays the gas, so the reserve is 0 (`off`), but the relay must be able to
 * run the deposit:
 * - no answer yet, and a check is wanted: `off` with `checking`, so the amount step waits;
 * - a cause: `unavailable` with the cause, so the amount step refuses the deposit before the user sends funds;
 * - else `off`.
 */
export function relaySponsorReserveOf(check: RelaySponsorCheck | undefined, wanted: boolean): RelayFeeReserve {
  if (check === undefined) return wanted ? RELAY_FEE_RESERVE_CHECKING : RELAY_FEE_RESERVE_OFF;
  if (check.cause === undefined) return RELAY_FEE_RESERVE_OFF;
  return { status: 'unavailable', perRelay: ZERO_PER_RELAY, blocked: check.cause };
}

/**
 * The margin over the estimate: the gas price can move between the review and the arrival of the funds, and the
 * quote at the arrival must still fit the reserve of the review. The fee limit caps the result.
 */
export const RELAY_ESTIMATE_MARGIN = 2n;

/**
 * The estimate of one route:
 * - `none`: the route has no estimate. It keeps the fee limit;
 * - `pending`: its first estimate is in flight, or its calls are not known yet;
 * - `fee`: the estimated fee of one relay;
 * - `failed`: the estimate failed for a reason other than the price: the route keeps the fee limit;
 * - `no-price`: the wallet has no price of the token (`fee-price-unavailable`);
 * - `blocked`: the estimate shows that the relay cannot run a deposit now (`RelayBlockCause`).
 */
export type RelayEstimateState =
  | { kind: 'none' }
  | { kind: 'pending' }
  | { kind: 'fee'; fee: bigint }
  | { kind: 'failed' }
  | { kind: 'no-price' }
  | { kind: 'blocked'; cause: RelayBlockCause };

/** The reserve of one relay from an estimated fee: the fee times the margin, never above the fee limit. */
export function estimatedReservePerRelay(limitUnits: bigint, estimateFee: bigint): bigint {
  const withMargin = estimateFee * RELAY_ESTIMATE_MARGIN;
  return withMargin < limitUnits ? withMargin : limitUnits;
}

function perRelayOf(limitUnits: bigint, state: RelayEstimateState): bigint | null {
  switch (state.kind) {
    case 'fee':
      return estimatedReservePerRelay(limitUnits, state.fee);
    case 'pending':
      return null;
    case 'none':
    case 'failed':
    case 'no-price':
    case 'blocked':
      return limitUnits;
  }
}

/** The cause of the first route whose estimate is `blocked`. The causes apply to the chain, not to one route. */
function blockCauseOf(estimates: readonly RelayEstimateState[]): RelayBlockCause | undefined {
  for (const estimate of estimates) {
    if (estimate.kind === 'blocked') return estimate.cause;
  }
  return undefined;
}

/**
 * The reserve of one relay of each route, from the fee limit and the estimate of each route. A route whose estimate
 * found no price of the token makes the reserve `unavailable`, as the price read does. A `blocked` estimate makes it
 * `unavailable` with its cause, so the amount step refuses the deposit before the user sends funds.
 */
export function relayFeeReserveOf(
  limit: RelayFeeLimit,
  estimates: Readonly<Record<RelayRoute, RelayEstimateState>>
): RelayFeeReserve {
  if (limit.status !== 'ready') {
    if (limit.status === 'unavailable') {
      return {
        status: 'unavailable',
        perRelay: ZERO_PER_RELAY,
        ...(limit.reserveCause === undefined ? {} : { reserveCause: limit.reserveCause })
      };
    }
    return { status: limit.status, perRelay: ZERO_PER_RELAY };
  }
  const routes: readonly RelayRoute[] = ['agglayer', 'epoch', 'usdcx'];
  const blocked = blockCauseOf(routes.map(route => estimates[route]));
  if (blocked !== undefined) return { status: 'unavailable', perRelay: ZERO_PER_RELAY, blocked };
  if (routes.some(route => estimates[route].kind === 'no-price')) {
    return { status: 'unavailable', perRelay: ZERO_PER_RELAY, reserveCause: 'estimate_no_price' };
  }
  return {
    status: 'ready',
    perRelay: {
      agglayer: perRelayOf(limit.unitsPerRelay, estimates.agglayer),
      epoch: perRelayOf(limit.unitsPerRelay, estimates.epoch),
      usdcx: perRelayOf(limit.unitsPerRelay, estimates.usdcx)
    }
  };
}

/**
 * The gas mode of the deposit: the arrival read's mode when it is known (the address step), else the mode that the
 * flow read from the service (`GET /v1/chains`), else `sponsor`. An external wallet pays its own gas: `sponsor`.
 */
export function relayGasModeOf(
  relay: boolean,
  arrivalMode: RelayGasMode | null,
  flowMode: RelayGasMode | undefined
): RelayGasMode {
  if (!relay) return 'sponsor';
  return arrivalMode ?? flowMode ?? 'sponsor';
}

/**
 * The number of relayed batches of a route: ONE for each route. Agglayer and Circle send the approval and the deposit
 * (or the burn) in one batch (`sendCalls`). The Epoch SDK sends `approve` and `depositERC20AndRegister` as one
 * EIP-5792 batch, which the relay provider answers (`wallet_sendCalls`), and one `depositNativeAndRegister` for the
 * native coin. The route and the token stay parameters: a route that needs more than one relay gets its number here.
 */
export function relayCountOf(_route: RelayRoute, _tokenAddress: string | undefined): number {
  return 1;
}

/** The reserve that a pending deposit recorded at its review: 0 for a record without one. */
export function recordedFeeReserveOf(deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'>): bigint {
  return BigInt(deposit.feeReserveBaseUnits ?? '0');
}

/** The reserve of each route in base units of the source token: 0 with no fee, null while it is not known. */
export type RelayReserves = Readonly<Record<RelayRoute, bigint | null>>;

const NO_RESERVES: RelayReserves = { agglayer: 0n, epoch: 0n, usdcx: 0n };
const UNKNOWN_RESERVES: RelayReserves = { agglayer: null, epoch: null, usdcx: null };

/**
 * The exact relay fees of a pending deposit, known when its funds are at the address (`relay-arrival-fee.ts`). They
 * take the place of the reserve of the review, so the route bridges all of the rest of the typed amount.
 */
export interface RelayArrivalFees {
  /** The pending deposit that the fees are for. */
  depositId: string;
  route: RelayRoute;
  /**
   * The part of the typed amount that the address no longer holds, in base units of the source token: what an earlier
   * try of this deposit paid already. 0 when the address holds all of the typed amount.
   */
  paidUnits: bigint;
  /** The signed fee of the one relay that is still to send. */
  fee: RelayReviewedFee;
  /** The final Circle burn and its signed forwarding fee. */
  circleBurn?: ExecutorBurnPlan;
}

/** A pending deposit as the reserve reads it. The id is not necessary for a record that has no exact fees. */
export type ReservedDeposit = Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> & { id?: string };

/** The exact fees of `deposit`, when `arrival` holds the fees of that deposit. Else undefined. */
export function arrivalFeesFor(
  deposit: ReservedDeposit | null,
  arrival: RelayArrivalFees | null | undefined
): RelayArrivalFees | undefined {
  if (deposit === null || arrival === null || arrival === undefined) return undefined;
  return deposit.id === arrival.depositId ? arrival : undefined;
}

/** Every relay fee that the exact fees take out of the typed amount: the fee paid already and the fee to pay. */
export function arrivalFeeUnits(arrival: Pick<RelayArrivalFees, 'paidUnits' | 'fee'>): bigint {
  return arrival.paidUnits + arrival.fee.amount;
}

/**
 * The reserve of each route. A pending deposit (the address step and the start) uses the reserve of its record, not a
 * new price; when `arrival` holds the exact fees of that deposit, its route uses those fees in the place of the
 * reserve. Else each route keeps the reserve of one relay of the route for each of its relays.
 */
export function relayReservesOf(
  reserve: RelayFeeReserve,
  tokenAddress: string | undefined,
  deposit: ReservedDeposit | null,
  arrival: RelayArrivalFees | null = null
): RelayReserves {
  if (deposit !== null) {
    const recorded = recordedFeeReserveOf(deposit);
    const exact = arrivalFeesFor(deposit, arrival);
    const of = (route: RelayRoute) =>
      exact !== undefined && exact.route === route ? arrivalFeeUnits(exact) : recorded;
    return { agglayer: of('agglayer'), epoch: of('epoch'), usdcx: of('usdcx') };
  }
  switch (reserve.status) {
    case 'off':
      return NO_RESERVES;
    case 'ready': {
      const of = (route: RelayRoute) => {
        const perRelay = reserve.perRelay[route];
        return perRelay === null ? null : perRelay * BigInt(relayCountOf(route, tokenAddress));
      };
      return { agglayer: of('agglayer'), epoch: of('epoch'), usdcx: of('usdcx') };
    }
    case 'loading':
    case 'unavailable':
      return UNKNOWN_RESERVES;
  }
}

/**
 * What a route bridges of the typed units: the typed units less the reserve. Null when a reserve above 0 is not below
 * the typed units: nothing is left to bridge.
 */
export function relayBridgeUnitsOf(typedUnits: bigint, reserve: bigint): bigint | null {
  if (reserve === 0n) return typedUnits;
  return reserve < typedUnits ? typedUnits - reserve : null;
}

/**
 * The amount that a route bridges, as decimal text: the typed text itself when the reserve is 0 (so `sponsor` mode is
 * the same as before), else the typed amount less the reserve. Empty text while the reserve is not known, for an
 * amount that does not parse, and when the reserve takes all of the amount.
 */
export function relayBridgeAmountText(amount: string, decimals: number, reserve: bigint | null): string {
  if (reserve === 0n) return amount;
  if (reserve === null) return '';
  let typedUnits: bigint;
  try {
    typedUnits = parseUnits(amount.trim(), decimals);
  } catch {
    return '';
  }
  const bridged = relayBridgeUnitsOf(typedUnits, reserve);
  return bridged === null ? '' : formatUnits(bridged, decimals);
}

/** The amount that each route bridges, as decimal text (`relayBridgeAmountText`). */
export function relayBridgeAmountsOf(
  amount: string,
  decimals: number,
  reserves: RelayReserves
): Readonly<Record<RelayRoute, string>> {
  return {
    agglayer: relayBridgeAmountText(amount, decimals, reserves.agglayer),
    epoch: relayBridgeAmountText(amount, decimals, reserves.epoch),
    usdcx: relayBridgeAmountText(amount, decimals, reserves.usdcx)
  };
}

/** `relayBridgeUnitsOf` for values that are not known yet: null when either one is null. */
export function relayBridgeUnitsOrNull(typedUnits: bigint | null, reserve: bigint | null): bigint | null {
  return typedUnits === null || reserve === null ? null : relayBridgeUnitsOf(typedUnits, reserve);
}

/** True when the amount step has no reserve and cannot get one now: no pending deposit, and no price of the token. */
export function relayReserveUnavailableOf(
  reserve: RelayFeeReserve,
  deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> | null
): boolean {
  return deposit === null && reserve.status === 'unavailable';
}

/**
 * True while the amount step waits for the first `sponsor` mode check of the relayer. A pending deposit does not
 * wait: its funds are at the address already.
 */
export function relayCheckPendingOf(
  reserve: RelayFeeReserve,
  deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> | null
): boolean {
  return deposit === null && reserve.checking === true;
}

/**
 * Why the amount step refuses a new deposit: the cause of a `blocked` estimate, or of the `sponsor` mode check.
 * Undefined for a pending deposit (its funds are at the address already, and the submit reports its own failure) and
 * for a reserve that is not blocked.
 */
export function relayBlockCauseOf(
  reserve: RelayFeeReserve,
  deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> | null
): RelayBlockCause | undefined {
  return deposit === null && reserve.status === 'unavailable' ? reserve.blocked : undefined;
}

/** Closed diagnostic cause when the amount step shows an unblocked `reserve_unavailable` notice. */
export function relayReserveCauseOf(
  reserve: RelayFeeReserve,
  deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> | null
): BridgeDepositReserveCause {
  return deposit === null && reserve.status === 'unavailable' && reserve.blocked === undefined
    ? (reserve.reserveCause ?? 'unknown')
    : 'unknown';
}

/** The record field of a reviewed reserve: none for a reserve of 0 (`sponsor` mode), so that record does not change. */
export function feeReserveFieldOf(reserve: bigint | null): Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> {
  return reserve === null || reserve === 0n ? {} : { feeReserveBaseUnits: reserve.toString() };
}

/**
 * Why the wallet did not pay a relay fee: the quoted fee is above the reserve of the review (or above the USD fee
 * limit of the chain), the wallet has no price of the token, or the relay takes no fee in the token.
 */
export type RelayFeeRefusal = 'above-reserve' | 'price-unavailable' | 'token-not-accepted';

/** The user text of each refusal. */
export type RelayFeeTexts = Readonly<Record<RelayFeeRefusal, string>>;

/**
 * A relay fee that the wallet refused before it signed anything. The message is the user text, because the Epoch SDK
 * gives a send error back as its text only. The relay error, when there is one, is the `cause`.
 */
export class RelayFeeRefusedError extends Error {
  readonly refusal: RelayFeeRefusal;

  constructor(refusal: RelayFeeRefusal, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RelayFeeRefusedError';
    this.refusal = refusal;
  }
}

/** The fee refusal of a relay error, or undefined for an error that is not about the fee. */
export function relayFeeRefusalOf(err: unknown): RelayFeeRefusal | undefined {
  if (err instanceof RelayFeeRefusedError) return err.refusal;
  if (err instanceof RelayApiError) return err.code === 'fee_token_not_accepted' ? 'token-not-accepted' : undefined;
  if (!(err instanceof RelayRefusedError)) return undefined;
  switch (err.reason) {
    case 'fee-not-accepted':
      return 'above-reserve';
    case 'fee-price-unavailable':
      return 'price-unavailable';
    case 'no-fee':
      return 'token-not-accepted';
    default:
      return undefined;
  }
}

export interface RelayFeeHooksInput {
  gasMode: RelayGasMode;
  source: RelaySource;
  chainId: number;
  /** The fee token: the source token (the zero address is the native coin), with its decimals. */
  feeToken: { address: string | undefined; decimals: number };
  /** The reserve of the deposit (every relay of the route), in base units of the fee token. Null: not known. */
  reserveUnits: bigint | null;
  /** The number of relays of the route (`relayCountOf`). */
  relays: number;
  texts: RelayFeeTexts;
  /**
   * The signed fee of the one relay that is still to send, when the exact fees of the deposit are known
   * (`RelayArrivalFees.fee`). The route amount was made from this fee, so the send must pay exactly this fee or less.
   */
  prepared?: RelayReviewedFee;
  /** Tests replace the quote and the clock (ms). */
  quote?: typeof quoteRelayFee;
  now?: () => number;
}

/**
 * A prepared fee is used only while its quote is valid for at least this many seconds more. Else the send asks for a
 * new quote: the submitter refuses a quote that is past its time.
 */
export const PREPARED_FEE_MIN_SECONDS = 10;

/** The checked quote of the calls of one send. A fee refusal of the relay becomes a `RelayFeeRefusedError`. */
async function checkedQuoteOf(
  input: RelayFeeHooksInput,
  address: `0x${string}`,
  calls: Parameters<RelaySendFee>[0]
): Promise<RelayCheckedQuote> {
  const quote = input.quote ?? quoteRelayFee;
  try {
    return await quote(input.source, input.chainId, calls, { address, decimals: input.feeToken.decimals });
  } catch (err) {
    const refusal = relayFeeRefusalOf(err);
    if (refusal === undefined) throw err;
    throw new RelayFeeRefusedError(refusal, input.texts[refusal], { cause: err });
  }
}

/**
 * The fee hook of a deposit whose exact fees are known. The route amount is the typed amount less these fees, so the
 * address holds exactly the calls and the prepared fee:
 * - the ONE send that is still to come pays the prepared fee, with its signed quote;
 * - when that quote is almost past its time, the send asks for a new quote and takes it only when its fee is not
 *   above the prepared fee (a lower fee leaves the difference at the address);
 * - a second send is refused: the deposit has no funds for one more fee. A send whose new quote failed got no fee,
 *   so it does not count;
 * - a renewal of the fee of the same send (`replaces`, before a retry of the submitter) always asks for a new quote,
 *   with the same rules. The relay refused the batch of the earlier fee, so that fee is not paid.
 */
function preparedFeeFor(input: RelayFeeHooksInput, address: `0x${string}`, prepared: RelayReviewedFee): RelaySendFee {
  const now = input.now ?? (() => Date.now());
  const refused = () => new RelayFeeRefusedError('above-reserve', input.texts['above-reserve']);
  let used = false;
  return async (calls, replaces) => {
    if (used && replaces === undefined) throw refused();
    if (replaces === undefined && prepared.quote.validUntil - PREPARED_FEE_MIN_SECONDS > now() / 1000) {
      used = true;
      return prepared;
    }
    const checked = await checkedQuoteOf(input, address, calls);
    if (checked.fee > prepared.amount) throw refused();
    used = true;
    return relayQuoteFee(checked);
  };
}

/**
 * The fee hook of every relay send of a deposit: `{ feeFor }` in `deduct` mode, nothing in `sponsor` mode. `feeFor`
 * asks the relay for the quote of the calls of ONE send and gives its reviewed fee. It refuses, before anything is
 * signed, a fee above the reserve of one relay (the reserve over the relays of the route), and a fee that would take
 * the sum of the fees of this deposit above the reserve.
 *
 * With `prepared` (the exact fees of the deposit are known), the hook is `preparedFeeFor`: the send pays the prepared
 * fee, and nothing stays at the deposit address.
 *
 * Without `prepared`, the route amounts exclude the whole reserve, so the address holds the calls and the real fee.
 * The part of the reserve that the real fees do not use then stays at the deposit address. A renewal of the fee of
 * one send (`replaces`) takes the place of that fee in the sum: the relay refused its batch, so it is not paid.
 */
export function relayFeeHooks(input: RelayFeeHooksInput): { feeFor?: RelaySendFee } {
  if (input.gasMode !== 'deduct') return {};
  const { feeToken, texts, prepared } = input;
  const reserve = input.reserveUnits ?? 0n;
  const perRelay = input.relays > 0 ? reserve / BigInt(input.relays) : 0n;
  const address = lowerAddress(feeToken.address);
  if (address !== null && prepared !== undefined) return { feeFor: preparedFeeFor(input, address, prepared) };
  let spent = 0n;
  const feeFor: RelaySendFee = async (calls, replaces) => {
    if (address === null) throw new RelayFeeRefusedError('token-not-accepted', texts['token-not-accepted']);
    const checked = await checkedQuoteOf(input, address, calls);
    const counted = replaces === undefined ? spent : spent - replaces.amount;
    if (checked.fee > perRelay || counted + checked.fee > reserve) {
      throw new RelayFeeRefusedError('above-reserve', texts['above-reserve']);
    }
    spent = counted + checked.fee;
    return relayQuoteFee(checked);
  };
  return { feeFor };
}
