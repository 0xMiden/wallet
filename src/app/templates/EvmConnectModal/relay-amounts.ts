/**
 * The numbers of a relay deposit for the amount that the user types. The typed amount is what the user SENDS to the
 * deposit address (the mock-up's `fees()`: `recv = v - fee`): "You send" is that amount, "Bridge fee" is what each
 * route takes out of it, and "You receive" is the rest.
 *
 * - Agglayer and a direct Circle xReserve deposit are 1:1: no fee.
 * - Circle's executor route: the burn is the amount less the fee that Circle quoted for it (`executorSendSplit`).
 * - Epoch: the allocator gives a forward quote of the typed amount as the deposit (`quoteEVMToMidenSend`). Its fee is
 *   the typed amount less what arrives.
 * - In `deduct` gas mode each route first keeps the relay fee reserve out of the typed amount (`relay-fee-reserve.ts`):
 *   it bridges the rest. The receipt and the review show two rows: the fee of the route ("Bridge fee") and the reserve
 *   ("Relay fee"). The list of routes shows what arrives after both.
 *
 * These are module functions, not code in the screen: each branch in the screen's body counts against the hooks lint
 * rule (see `EvmBridgeDepositScreen.tsx`).
 */
import { formatUnits } from 'viem';

import { convertUnits } from 'lib/epoch/send-amount-search';
import { executorSendSplit } from 'lib/usdcx/executor-send';
import type { DepositRouteOption } from 'screens/deposit-flow/DepositRoutePicker';
import type { DepositAmountValue, DepositFee } from 'screens/deposit-flow/types';

import { rankRouteOptions } from './deposit-routes';
import { NO_FEE_YET } from './near-deposit';
import type { RelayRoute } from './relay-deposit-record';
import { relayBridgeUnitsOf, type RelayReserves } from './relay-fee-reserve';

/** The Epoch quote that the screen keeps for one typed amount. */
export interface EpochSendQuote {
  /** The typed send amount, trimmed, that the quote is for. */
  send: string;
  /** What arrives, in the Miden token's base units: the floor (`minTokenOut`) of the quote. */
  receiveUnits: bigint;
}

/** What the screen knows of the routes of the typed amount. */
export interface RelayAmountsInput {
  /** The typed amount in source base units, or null when it is not a valid amount. */
  typedUnits: bigint | null;
  /** The typed amount as text, trimmed. */
  typedText: string;
  sourceDecimals: number;
  /** Circle's route on this chain is the executor route (a burn that Circle executes on Arc). */
  circleExecutor: boolean;
  /** Circle's fee quoted for the typed amount on the executor route, or undefined while there is none. */
  circleFee: bigint | undefined;
  /** Circle refused the quote of the typed amount. */
  circleQuoteFailed: boolean;
  /** The Epoch quote failed (the store is `failed`): its fee has no value, and nothing waits for one. */
  epochQuoteFailed: boolean;
  /** The Epoch quote failed because the allocator takes no deposit of this amount (`isEpochQuoteRefused`). */
  epochQuoteRefused?: boolean;
  /**
   * What the Epoch quote of the typed amount gives, while the Epoch route is chosen and that quote is the one in the
   * store (`epochReceiveOf`), else null.
   */
  epochReceive: { units: bigint; decimals: number } | null;
  /** The text of a fee that a quote is still computing ("Loading"). */
  loadingText: string;
  /**
   * The relay fee reserve of each route in source base units (`relay-fee-reserve.ts`): 0 in `sponsor` mode, null while
   * it is not known. A route bridges the typed amount less its reserve, and its fee is its own fee plus the reserve.
   * The Epoch quote and Circle's fee are for that bridged amount.
   */
  relayReserve: RelayReserves;
  /** The reserve cannot be known now (no price of the token): the fee has no value, and nothing waits for one. */
  relayReserveUnavailable: boolean;
}

/** What one route gives for the typed amount. */
export interface RelayRouteView {
  /** What the user sends (the typed amount) once the route's numbers are known, else null: Review waits. */
  sendUnits: bigint | null;
  /** What arrives, or undefined while it is not known. */
  received: DepositAmountValue | undefined;
  /** Every fee as one number, taken out of the amount sent: the fee of the route plus the relay fee. */
  fee: DepositFee;
  /** The fee of the route alone (Epoch's fee, Circle's fee, or none): `fee` without the relay fee. */
  bridgeFee: DepositFee;
  /**
   * The relay fee alone (the reserve of the route in `deduct` gas mode), for its own row. Undefined in `sponsor` mode:
   * the relayer pays the gas, and the row says so.
   */
  relayFee: DepositFee | undefined;
  /** Every fee as a share of the amount sent, for the review's high-fee notice. */
  feeShare: number | undefined;
  /** No quote fits the typed amount: the fee takes all of it. */
  noFit: boolean;
  /** The numbers of the typed amount are still on their way. */
  waiting: boolean;
}

/**
 * The Epoch receive amount of the typed amount: the quote of the typed amount, while the Epoch route is chosen and its
 * quote is ready (`fastReady`, which holds the store's quote to `send`). Else null.
 */
export function epochReceiveOf(
  route: RelayRoute,
  fastReady: boolean,
  send: EpochSendQuote | null,
  decimals: number | undefined
): { units: bigint; decimals: number } | null {
  if (route !== 'epoch' || !fastReady || send === null || decimals === undefined) {
    return null;
  }
  return { units: send.receiveUnits, decimals };
}

/**
 * What arrives and the fee in source base units, or null while not known. The fee is the route's own fee plus the
 * relay fee reserve: one number.
 */
function receivedAndFee(
  route: RelayRoute,
  input: RelayAmountsInput,
  typedUnits: bigint
): { received: DepositAmountValue; feeUnits: bigint } | null {
  const reserve = input.relayReserve[route];
  if (reserve === null) return null;
  const bridgedUnits = relayBridgeUnitsOf(typedUnits, reserve);
  if (bridgedUnits === null) return null;
  const oneToOne = { received: { amount: bridgedUnits, decimals: input.sourceDecimals }, feeUnits: reserve };
  switch (route) {
    case 'agglayer':
      return oneToOne;
    case 'usdcx': {
      if (!input.circleExecutor) return oneToOne;
      if (input.circleFee === undefined) return null;
      const split = executorSendSplit(bridgedUnits, input.circleFee);
      return split === null
        ? null
        : {
            received: { amount: split.burnUnits, decimals: input.sourceDecimals },
            feeUnits: split.feeUnits + reserve
          };
    }
    case 'epoch': {
      // The quote is for the bridged amount, so what the typed amount loses is the Epoch fee plus the reserve.
      const { epochReceive } = input;
      if (epochReceive === null) return null;
      const inSource = convertUnits(epochReceive.units, epochReceive.decimals, input.sourceDecimals, 'down');
      return {
        received: { amount: epochReceive.units, decimals: epochReceive.decimals },
        feeUnits: inSource < typedUnits ? typedUnits - inSource : 0n
      };
    }
  }
}

/**
 * True for a 1:1 route with no relay fee, which takes no fee: Agglayer, and a direct Circle xReserve deposit, in
 * `sponsor` mode.
 */
function takesNoFee(route: RelayRoute, input: RelayAmountsInput): boolean {
  return isOneToOne(route, input) && input.relayReserve[route] === 0n;
}

/** True for a route that has no fee of its own: Agglayer, and a direct Circle xReserve deposit. */
function isOneToOne(route: RelayRoute, input: RelayAmountsInput): boolean {
  return route === 'agglayer' || (route === 'usdcx' && !input.circleExecutor);
}

/** A fee of `units` source base units, or "None" for 0. */
function feeOfUnits(units: bigint, decimals: number): DepositFee {
  return units > 0n ? { kind: 'amount', value: { amount: units, decimals } } : { kind: 'none' };
}

/**
 * The relay fee of the route for its own row: the reserve in `deduct` gas mode, a text while the reserve is not known,
 * and undefined in `sponsor` mode (a reserve of 0).
 */
function relayFeeOf(route: RelayRoute, input: RelayAmountsInput): DepositFee | undefined {
  const reserve = input.relayReserve[route];
  if (reserve === null) {
    return {
      kind: 'rate',
      text: input.relayReserveUnavailable || input.typedUnits === null ? NO_FEE_YET : input.loadingText
    };
  }
  return reserve === 0n ? undefined : feeOfUnits(reserve, input.sourceDecimals);
}

/** True when the route has an answer for the typed amount that no deposit fits. */
function noFitOf(route: RelayRoute, input: RelayAmountsInput): boolean {
  if (input.typedUnits === null) return false;
  const reserve = input.relayReserve[route];
  // The reserve is known, and it takes all of the typed amount.
  if (reserve !== null && relayBridgeUnitsOf(input.typedUnits, reserve) === null) return true;
  switch (route) {
    case 'agglayer':
      return false;
    case 'usdcx': {
      const bridgedUnits = reserve === null ? null : relayBridgeUnitsOf(input.typedUnits, reserve);
      return (
        input.circleExecutor &&
        input.circleFee !== undefined &&
        bridgedUnits !== null &&
        executorSendSplit(bridgedUnits, input.circleFee) === null
      );
    }
    case 'epoch':
      // A forward quote either gives an amount above 0 or fails with its own error (`epochQuoteFailed`), which the
      // amount step shows.
      return false;
  }
}

/** The numbers of one route for the typed amount. */
export function relayRouteView(route: RelayRoute, input: RelayAmountsInput): RelayRouteView {
  const noFit = noFitOf(route, input);
  const relayFee = relayFeeOf(route, input);
  const known = input.typedUnits === null ? null : receivedAndFee(route, input, input.typedUnits);
  if (known === null || input.typedUnits === null) {
    const quoteFailed =
      (route === 'usdcx' && input.circleQuoteFailed) ||
      (route === 'epoch' && input.epochQuoteFailed) ||
      input.relayReserveUnavailable;
    const waiting = input.typedUnits !== null && !noFit && !quoteFailed;
    // With no amount the receipt shows the route's rate (the mock-up's `quote()`): "None" for a 1:1 route.
    const notKnown: DepositFee = { kind: 'rate', text: waiting ? input.loadingText : NO_FEE_YET };
    const fee: DepositFee = takesNoFee(route, input) ? { kind: 'none' } : notKnown;
    // A 1:1 route has no fee of its own, whatever the relay fee is.
    const bridgeFee: DepositFee = isOneToOne(route, input) ? { kind: 'none' } : notKnown;
    return { sendUnits: null, received: undefined, fee, bridgeFee, relayFee, feeShare: undefined, noFit, waiting };
  }
  const sendUnits = input.typedUnits;
  // The numbers are known, so the reserve is known: the fee of the route is the rest of the one fee.
  const reserve = input.relayReserve[route] ?? 0n;
  const routeFeeUnits = known.feeUnits > reserve ? known.feeUnits - reserve : 0n;
  return {
    sendUnits,
    received: known.received,
    fee: feeOfUnits(known.feeUnits, input.sourceDecimals),
    bridgeFee: feeOfUnits(routeFeeUnits, input.sourceDecimals),
    relayFee,
    feeShare: sendUnits > 0n ? Number(known.feeUnits) / Number(sendUnits) : undefined,
    noFit,
    waiting: false
  };
}

/** What the review shows of the receive amount. For display only. */
export interface RelayReviewReceive {
  /** The amount of the headline: at the estimated relay fee when `minimum` is set, else at the reserve. */
  received: DepositAmountValue | undefined;
  /** The receive amount at the full reserve. Set only when `received` is an estimate. */
  minimum: DepositAmountValue | undefined;
  /** The fees that `received` pays, as a share of the amount sent. */
  feeShare: number | undefined;
}

/**
 * The receive amount of the review. When the funds arrive, the route pays the exact relay fee, which is usually near
 * the estimate. So the headline uses the estimate, and the amount at the full reserve is the minimum. The pending
 * deposit and the arrival checks do not use this value: they keep the amount of `relayRouteView`.
 *
 * With no estimate, or an estimate that is not below the reserve, the headline is the amount at the reserve. The same
 * applies to the Epoch route: its receive amount is a quote for the typed amount less the reserve.
 */
export function relayReviewReceive(
  route: RelayRoute,
  input: RelayAmountsInput,
  estimate: bigint | undefined
): RelayReviewReceive {
  const { received, feeShare } = relayRouteView(route, input);
  const atReserve: RelayReviewReceive = { received, minimum: undefined, feeShare };
  const reserve = input.relayReserve[route];
  if (route === 'epoch' || received === undefined || estimate === undefined) return atReserve;
  if (reserve === null || estimate >= reserve) return atReserve;
  const atEstimate = relayRouteView(route, {
    ...input,
    relayReserve: { ...input.relayReserve, [route]: estimate }
  });
  return { received: atEstimate.received, minimum: received, feeShare: atEstimate.feeShare };
}

/** The exact decimal text of an amount value. */
export function amountValueText(value: DepositAmountValue): string {
  return value.decimals === undefined ? value.amount : formatUnits(value.amount, value.decimals);
}

/** An amount value in USD at `priceUsd`, or undefined with no amount or no price. */
export function amountValueUsd(
  value: DepositAmountValue | undefined,
  priceUsd: number | undefined
): number | undefined {
  if (value === undefined || priceUsd === undefined) return undefined;
  return Number(amountValueText(value)) * priceUsd;
}

/** The allocator's answer for an amount that no solver takes. */
export function isEpochQuoteRefused(error: string | null | undefined): boolean {
  return error != null && /quote (?:isn't|is not) available|gives nothing on Miden/i.test(error);
}

/** Base units with their decimals, or undefined for null units. */
export function unitsValue(units: bigint | null, decimals: number): DepositAmountValue | undefined {
  return units === null ? undefined : { amount: units, decimals };
}

export interface RelayRouteRowsInput {
  /** The routes that the pair can take, in the order of cost (`RELAY_ROUTES_BY_COST`). */
  routes: readonly RelayRoute[];
  selected: RelayRoute;
  chainId: number;
  amounts: RelayAmountsInput;
  /** What is known of the routes that are not chosen (`useRelayRoutePreviews`). Defaults to `amounts`. */
  otherAmounts?: RelayAmountsInput;
  nameOf: (route: RelayRoute) => string;
  arrivesInOf: (route: RelayRoute, chainId: number) => string;
}

/** The relay rows of the list of routes: what each route receives for the typed send amount, most first. */
export function relayRouteRows({
  routes,
  selected,
  chainId,
  amounts,
  otherAmounts = amounts,
  nameOf,
  arrivesInOf
}: RelayRouteRowsInput): DepositRouteOption[] {
  const rows = routes.map((route): DepositRouteOption => {
    const isSelected = route === selected;
    const input = isSelected ? amounts : otherAmounts;
    const view = relayRouteView(route, input);
    return {
      id: route,
      name: nameOf(route),
      arrivesIn: arrivesInOf(route, chainId),
      received: view.received,
      loading: view.waiting,
      unavailable: view.noFit || (route === 'epoch' && input.typedUnits !== null && input.epochQuoteRefused === true),
      selected: isSelected
    };
  });
  return rankRouteOptions(rows);
}
