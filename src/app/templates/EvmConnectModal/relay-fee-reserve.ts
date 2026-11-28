/**
 * The relay fee of a relay deposit in `deduct` gas mode. The typed amount is what the user sends; every fee comes out
 * of it, and the relay fee is one more fee. A quote that the wallet can sign needs the funds at the deposit address,
 * so the review keeps a reserve for each relay of the route, in the source token:
 * - the relay estimate of the route times `RELAY_ESTIMATE_MARGIN`, when the relay gives an estimate
 *   (`relay-fee-estimate.ts`: Agglayer and a direct Circle xReserve deposit), but never above the fee limit;
 * - else the fee limit: the highest fee that the wallet accepts for one relay (`relayMaxFeeUnits`).
 * Each route bridges the typed amount less the reserve. At the send, each relay asks for its quote and refuses a fee
 * above the reserve of one relay (`relayFeeHooks`). In `sponsor` mode the reserve is 0 and nothing changes.
 *
 * These are module functions, not code in the screen: each branch in the screen's body counts against the hooks lint
 * rule (see `EvmBridgeDepositScreen.tsx`).
 */
import { formatUnits, parseUnits } from 'viem';

import { RelayApiError, RelayRefusedError } from 'lib/evm-relay/errors';
import { lowerAddress } from 'lib/evm-relay/parse';
import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';
import type { RelaySendFee } from 'lib/evm-relay/provider';
import { quoteRelayFee, type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode } from 'lib/evm-relay/types';

import type { RelayRoute } from './relay-deposit-record';

const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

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
}

/** The reserve of ONE relay of each route, in base units of the source token. */
export interface RelayFeeReserve {
  status: RelayFeeReserveStatus;
  /** 0 unless the status is `ready`. Null while the first estimate of the route is in flight. */
  perRelay: Readonly<Record<RelayRoute, bigint | null>>;
}

const ZERO_PER_RELAY: RelayFeeReserve['perRelay'] = { agglayer: 0n, epoch: 0n, usdcx: 0n };

export const RELAY_FEE_RESERVE_OFF: RelayFeeReserve = { status: 'off', perRelay: ZERO_PER_RELAY };

/**
 * The margin over the estimate: the gas price can move between the review and the arrival of the funds, and the
 * quote at the arrival must still fit the reserve of the review. The fee limit caps the result.
 */
export const RELAY_ESTIMATE_MARGIN = 2n;

/**
 * The estimate of one route:
 * - `none`: the route has no estimate (Epoch, the Circle executor route): it keeps the fee limit;
 * - `pending`: its first estimate is in flight;
 * - `fee`: the estimated fee of one relay;
 * - `failed`: the estimate failed for a reason other than the price: the route keeps the fee limit;
 * - `no-price`: the wallet has no price of the token (`fee-price-unavailable`).
 */
export type RelayEstimateState =
  | { kind: 'none' }
  | { kind: 'pending' }
  | { kind: 'fee'; fee: bigint }
  | { kind: 'failed' }
  | { kind: 'no-price' };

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
      return limitUnits;
  }
}

/**
 * The reserve of one relay of each route, from the fee limit and the estimate of each route. A route whose estimate
 * found no price of the token makes the reserve `unavailable`, as the price read does.
 */
export function relayFeeReserveOf(
  limit: RelayFeeLimit,
  estimates: Readonly<Record<RelayRoute, RelayEstimateState>>
): RelayFeeReserve {
  if (limit.status !== 'ready') return { status: limit.status, perRelay: ZERO_PER_RELAY };
  const routes: readonly RelayRoute[] = ['agglayer', 'epoch', 'usdcx'];
  if (routes.some(route => estimates[route].kind === 'no-price')) {
    return { status: 'unavailable', perRelay: ZERO_PER_RELAY };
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
 * The number of relayed batches of a route. Agglayer and Circle send the approval and the deposit (or the burn) in
 * ONE batch (`sendCalls`). The Epoch SDK sends each deposit call as its own transaction: `approve`, then
 * `depositERC20AndRegister` for an ERC-20, one `depositNativeAndRegister` for the native coin (the zero address).
 */
export function relayCountOf(route: RelayRoute, tokenAddress: string | undefined): number {
  switch (route) {
    case 'agglayer':
    case 'usdcx':
      return 1;
    case 'epoch':
      return tokenAddress?.toLowerCase() === NATIVE_TOKEN_ADDRESS ? 1 : 2;
  }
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
 * The reserve of each route. A pending deposit (the address step and the start) uses the reserve of its record, not a
 * new price. Else each route keeps the reserve of one relay of the route for each of its relays.
 */
export function relayReservesOf(
  reserve: RelayFeeReserve,
  tokenAddress: string | undefined,
  deposit: Pick<PendingRelayDeposit, 'feeReserveBaseUnits'> | null
): RelayReserves {
  if (deposit !== null) {
    const recorded = recordedFeeReserveOf(deposit);
    return { agglayer: recorded, epoch: recorded, usdcx: recorded };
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
  /** Tests replace the quote. */
  quote?: typeof quoteRelayFee;
}

/**
 * The fee hook of every relay send of a deposit: `{ feeFor }` in `deduct` mode, nothing in `sponsor` mode. `feeFor`
 * asks the relay for the quote of the calls of ONE send and gives its reviewed fee. It refuses, before anything is
 * signed, a fee above the reserve of one relay (the reserve over the relays of the route), and a fee that would take
 * the sum of the fees of this deposit above the reserve.
 *
 * Known limit: the route amounts exclude the whole reserve, so the address holds the calls and the real fee. The part
 * of the reserve that the real fees do not use stays at the deposit address.
 */
export function relayFeeHooks(input: RelayFeeHooksInput): { feeFor?: RelaySendFee } {
  if (input.gasMode !== 'deduct') return {};
  const { source, chainId, feeToken, texts } = input;
  const quote = input.quote ?? quoteRelayFee;
  const reserve = input.reserveUnits ?? 0n;
  const perRelay = input.relays > 0 ? reserve / BigInt(input.relays) : 0n;
  const address = lowerAddress(feeToken.address);
  let spent = 0n;
  const feeFor: RelaySendFee = async calls => {
    if (address === null) throw new RelayFeeRefusedError('token-not-accepted', texts['token-not-accepted']);
    let checked: RelayCheckedQuote;
    try {
      checked = await quote(source, chainId, calls, { address, decimals: feeToken.decimals });
    } catch (err) {
      const refusal = relayFeeRefusalOf(err);
      if (refusal === undefined) throw err;
      throw new RelayFeeRefusedError(refusal, texts[refusal], { cause: err });
    }
    if (checked.fee > perRelay || spent + checked.fee > reserve) {
      throw new RelayFeeRefusedError('above-reserve', texts['above-reserve']);
    }
    spent += checked.fee;
    return relayQuoteFee(checked);
  };
  return { feeFor };
}
