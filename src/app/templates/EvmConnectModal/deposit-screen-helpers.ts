import { formatUnits, parseUnits } from 'viem';

import { ReceiveStep } from 'app/pages/Receive/steps';
import { AGGLAYER_BRIDGE_NOTE_SOURCE_SYMBOL } from 'lib/agglayer';
import { evmToMidenMinTokenOut, MIDEN_DESTINATION_CHAIN_ID, type useEpochStore } from 'lib/epoch';
import type { IBridgeProvider } from 'lib/miden/db/types';
import type { MidenUsdc } from 'lib/remote-config/e2e-overrides';
import type { EpochDepositToken } from 'lib/remote-config/values';
import type { TelemetryStep } from 'lib/telemetry';
import { CIRCLE_USDC_DECIMALS, type UsdcxSourceChain, USDCX_SYMBOL } from 'lib/usdcx/constant';
import { type ExecutorBurnPlan, usdcxExecutorFeeShortfall, type UsdcxExecutorFeeShortfall } from 'lib/usdcx/executor';
import type { DepositFee } from 'screens/deposit-flow/types';
import { BridgeRoute } from 'screens/send-flow/types';

import type { RelayOpeningForm } from './deposit-handover';
import { type DepositToken, epochTokenKey, type OfferedErc20 } from './deposit-token';
import type { EpochSendQuote } from './relay-amounts';
import { ARRIVAL_PRICING_MAX_AGE_MS } from './relay-arrival-fee';
import type { RelayRoute } from './relay-deposit-record';
import type { RelayFeeReserve } from './relay-fee-reserve';

/** Native-ETH source token symbol/decimals (the non-USDC deposit option). */
// Also the symbol the AggLayer bridge-in matcher requires on a native deposit's tracker.
export const ETH_SYMBOL = AGGLAYER_BRIDGE_NOTE_SOURCE_SYMBOL;
export const ETH_DECIMALS = 18;
// The address a chain's native coin is deposited at, on AggLayer and on an Epoch route alike.
export const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';
// Circle's USDC and AggLayer's native coin share an Epoch token only when both name the same contract.
export const sameTokenContract = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

export const ALLOWANCE_READ_FAILED = 'Could not check the USDC allowance the bridge has on Sepolia.';

// The helpers below keep the conditions of the deposit screen out of its body: each branch there multiplies the code
// paths that the hooks lint rule counts, and past its limit it reports every hook as conditional.

/** The connected wallet's Circle USDC balance holds the Circle route; a relay source's funds arrive after the review. */
export function holdsCircleBalance(relay: boolean, route: BridgeRoute, token: DepositToken): boolean {
  return !relay && route === 'usdcx' && token === 'CIRCLE_USDC';
}

/** The typed amount that a quote asks for, trimmed, or empty text for an amount that is not valid. */
export function quotedAmountOf(amount: string): string {
  return isValidAmount(amount) ? amount.trim() : '';
}

/**
 * What an executor-route burn needs past the connected wallet's Circle USDC balance (the amount plus the fee on screen),
 * or undefined while that balance does not hold the route, or a value is not known.
 */
export function circleFeeShortfall(
  holds: boolean,
  typedUnits: bigint | null,
  heldUnits: bigint | null,
  feeUnits: bigint | undefined
): UsdcxExecutorFeeShortfall | undefined {
  if (!holds || typedUnits === null || heldUnits === null || feeUnits === undefined) return undefined;
  return usdcxExecutorFeeShortfall(typedUnits, feeUnits, heldUnits);
}

/** The Circle balance holds Confirm: the fee takes the amount past it, or the amount alone is past it. */
export function circleBalanceHeld(
  shortfall: UsdcxExecutorFeeShortfall | undefined,
  holds: boolean,
  amountExceedsBalance: boolean
): boolean {
  return shortfall !== undefined || (holds && amountExceedsBalance);
}

/** True for Circle's executor route: a CCTP burn that Circle executes on Arc, with Circle's fee on top. */
export function isExecutorSource(source: UsdcxSourceChain | undefined): boolean {
  return source !== undefined && source.route === 'cctp-executor';
}

/** True when Circle refused the display quote of the typed amount on the executor route. */
export function quoteFailedFor(executor: boolean, failedFor: string | null, amount: string): boolean {
  return executor && failedFor !== null && failedFor === amount.trim();
}

/** The route is ready and what the user sends is known. */
export function sendReady(canConfirm: boolean, sendUnits: bigint | null): boolean {
  return canConfirm && sendUnits !== null;
}

/**
 * True when the Epoch quote in the store is the one for the amount on screen. A relay source types what it sends: the
 * quote must be the forward quote of that amount (`epochSend`). An external wallet types what it receives: the quote
 * must ask for that amount out.
 */
export function fastQuoteMatches(
  relay: boolean,
  send: EpochSendQuote | null,
  amount: string,
  minTokenOut: string,
  decimals: number
): boolean {
  if (!relay) return minTokenOut === evmToMidenMinTokenOut(amount, decimals);
  return send !== null && send.send === amount.trim() && minTokenOut === send.receiveUnits.toString();
}

/** Circle's display quote of the executor route, with the source, sender, recipient and amount it was asked for. */
export interface UsdcxDisplayQuote {
  source: UsdcxSourceChain;
  sender: string;
  recipient: string;
  amount: string;
  fee?: bigint | 'unavailable';
  expiresAt?: number;
}

/** The display quote when it was asked for this source, sender, recipient and amount on screen, else undefined. */
export function currentUsdcxQuoteOf(
  canQuote: boolean,
  quote: UsdcxDisplayQuote | undefined,
  scope: { source: UsdcxSourceChain | undefined; sender: string; recipient: string; amount: string }
): UsdcxDisplayQuote | undefined {
  if (!canQuote || quote === undefined) return undefined;
  const same =
    quote.source === scope.source &&
    quote.sender === scope.sender &&
    quote.recipient === scope.recipient &&
    quote.amount === scope.amount.trim();
  return same ? quote : undefined;
}

/**
 * The relay's estimate of its fee that the screen shows for the route, or undefined when there is none or it is not
 * strictly below the route reserve (matching `relayReviewReceive`). The Epoch route shows none: its receive amount is a
 * quote for the amount less the reserve, so an estimate has no receive amount of its own.
 */
export function shownRelayEstimateOf(
  route: RelayRoute,
  reserve: Pick<RelayFeeReserve, 'circleEstimate' | 'agglayerEstimate'>,
  routeReserve: bigint | null
): bigint | undefined {
  if (routeReserve === null) return undefined;
  let estimate: bigint | undefined;
  switch (route) {
    case 'usdcx':
      estimate = reserve.circleEstimate;
      break;
    case 'agglayer':
      estimate = reserve.agglayerEstimate;
      break;
    case 'epoch':
      return undefined;
  }
  return estimate !== undefined && estimate < routeReserve ? estimate : undefined;
}

/** The label of the relay fee row where the row shows the limit of the fee: on Circle, and beside an estimate. */
export function relayFeeLimitLabelOf(
  route: RelayRoute,
  estimate: bigint | undefined,
  label: string
): string | undefined {
  return route === 'usdcx' || estimate !== undefined ? label : undefined;
}

/** The relay's estimate of its fee as a fee row, or undefined with no estimate. */
export function relayFeeEstimateOf(estimate: bigint | undefined, decimals: number): DepositFee | undefined {
  return estimate === undefined ? undefined : { kind: 'amount', value: { amount: estimate, decimals } };
}

/** The routes whose estimate calls are not known yet: those given, and Circle's while its calls are pending. */
export function pendingEstimateRoutesOf(circlePending: boolean, routes: readonly RelayRoute[]): readonly RelayRoute[] {
  return circlePending ? [...routes, 'usdcx'] : routes;
}

/** Circle's executor route gives a display quote for Circle's USDC while Circle's route is available. */
export function canQuoteUsdcxFor(
  token: DepositToken,
  available: boolean,
  source: UsdcxSourceChain | undefined
): boolean {
  return token === 'CIRCLE_USDC' && available && source?.route === 'cctp-executor';
}

/** The time in ms at which the display quote ends, or undefined for a quote that names no end. */
export function usdcxDeadlineOf(quote: UsdcxDisplayQuote | undefined): number | undefined {
  return quote?.expiresAt === undefined ? undefined : quote.expiresAt * 1000;
}

/** What the screen reads from the display quote at `nowMs`: its fee, and whether it is pending or cannot be shown. */
export function usdcxQuoteStateOf(
  canQuote: boolean,
  quote: UsdcxDisplayQuote | undefined,
  deadline: number | undefined,
  nowMs: number
): { feeUnits: bigint | undefined; pending: boolean; unavailable: boolean } {
  const expired = deadline !== undefined && deadline <= nowMs;
  return {
    feeUnits: !expired && typeof quote?.fee === 'bigint' ? quote.fee : undefined,
    pending: canQuote && quote?.fee === undefined,
    unavailable: expired || quote?.fee === 'unavailable'
  };
}

export type EpochStoreQuote = NonNullable<ReturnType<typeof useEpochStore.getState>['quote']>;

/**
 * The Epoch quote in the store when it is the quote of the Fast token, source wallet, Miden account and amount on screen
 * (`fastQuoteMatches`), else undefined.
 */
export function currentFastQuoteOf(args: {
  canQuote: boolean;
  flow: ReturnType<typeof useEpochStore.getState>['flow'];
  status: ReturnType<typeof useEpochStore.getState>['status'];
  quote: EpochStoreQuote | null;
  token: EpochDepositToken | undefined;
  evmAddress: string;
  midenAccountId: string;
  relay: boolean;
  send: EpochSendQuote | null;
  amount: string;
}): EpochStoreQuote | undefined {
  const { quote, token } = args;
  if (!args.canQuote || args.flow !== 'evm-to-miden' || args.status !== 'quoted') return undefined;
  if (quote === null || token === undefined || !token.midenFaucetId) return undefined;
  const params = quote.params;
  if (!('sourceChainId' in params)) return undefined;
  if (!evmToMidenMinTokenOut(args.amount, token.midenDecimals)) return undefined;
  const same =
    params.sourceChainId === token.chainId &&
    params.destinationChainId === MIDEN_DESTINATION_CHAIN_ID &&
    params.evmSourceAddress.toLowerCase() === args.evmAddress.toLowerCase() &&
    params.evmTokenAddress.toLowerCase() === token.address.toLowerCase() &&
    params.midenRecipientId === args.midenAccountId &&
    params.midenFaucetId === token.midenFaucetId &&
    fastQuoteMatches(args.relay, args.send, args.amount, params.minTokenOut, token.midenDecimals);
  return same ? quote : undefined;
}

/**
 * True when the Fast quote of a Circle or ETH pick on the route step delivers something and its deposit is covered by
 * the balance of the matched Epoch token, so the route step can preselect Fast.
 */
export function fastComparisonReadyOf(
  canPreselect: boolean,
  quote: EpochStoreQuote | undefined,
  quotedTokenIn: bigint | null,
  balance: bigint | null | undefined
): boolean {
  if (!canPreselect || quote === undefined || quotedTokenIn === null || balance == null) return false;
  if (!/^[1-9]\d*$/.test(String(quote.quoteResult.tokenOut ?? ''))) return false;
  return quotedTokenIn > 0n && quotedTokenIn <= balance;
}

export const RECEIVE_STEP_TELEMETRY: Readonly<Partial<Record<ReceiveStep, TelemetryStep>>> = {
  [ReceiveStep.ShowBridgePageTakeAmount]: 'select_amount',
  [ReceiveStep.ShowBridgePageRoute]: 'select_route',
  [ReceiveStep.ShowBridgePageReview]: 'review',
  [ReceiveStep.ShowBridgePageStatus]: 'status'
};

export function stepForReceiveRoute(routeName: unknown): TelemetryStep | undefined {
  return RECEIVE_STEP_TELEMETRY[routeName as ReceiveStep];
}

/** The decimals of the picked source token, the same as `setupToken` gives them. */
export function sourceTokenDecimalsOf(
  fastKey: string | null,
  fastDecimals: number,
  token: DepositToken,
  erc20: OfferedErc20 | null
): number {
  if (fastKey !== null) return fastDecimals;
  if (typeof token !== 'string' && token.kind === 'erc20') return erc20?.decimals ?? 0;
  switch (token) {
    case 'ETH':
      return ETH_DECIMALS;
    case 'CIRCLE_USDC':
    default:
      return CIRCLE_USDC_DECIMALS;
  }
}

/** The decimals of the Miden token of the Fast route, or undefined while there is none. */
export function midenUsdcDecimalsOf(midenUsdc: MidenUsdc | null): number | undefined {
  return midenUsdc === null ? undefined : midenUsdc.decimals;
}

/**
 * The burn of a pending relay deposit on Circle's executor route in `sponsor` mode: the plan that Circle quoted for
 * the amount at the address when the funds arrived (`quoteExecutorBurnForBudget`), with the time of its answer on this
 * device. The send signs this plan, so the burn and Circle's fee are the ones that the arrival check accepted.
 */
export interface ArrivalBurn {
  /** The id of the pending deposit that the plan is for. */
  id: string;
  plan: ExecutorBurnPlan;
  quotedAt: number;
}

/**
 * The Circle amount that the deposit sends: for a relay source on Circle's executor route, once Circle quoted the burn
 * at arrival, the burn of that plan, which leaves Circle's fee inside the amount sent; else the typed amount (a direct
 * xReserve deposit is 1:1, and an external wallet pays the fee on top).
 */
export function usdcxDepositAmountOf(
  amount: string,
  route: BridgeRoute,
  relay: boolean,
  executor: boolean,
  arrivalBurn: ArrivalBurn | null
): string {
  if (route !== 'usdcx' || !relay || !executor || arrivalBurn === null) return amount;
  return formatUnits(arrivalBurn.plan.intent.value, CIRCLE_USDC_DECIMALS);
}

/**
 * True when the plan is too old for a start. Circle's quote lives about two minutes and the send refuses one with
 * less than 30 s left, so a plan of `ARRIVAL_PRICING_MAX_AGE_MS` or more is asked again, as the exact relay fees are.
 */
export function arrivalBurnStale(arrivalBurn: ArrivalBurn, nowMs: number): boolean {
  return nowMs - arrivalBurn.quotedAt >= ARRIVAL_PRICING_MAX_AGE_MS;
}

/** The prepared burn of the send: the plan of the exact relay fees (`deduct` mode), else the plan of the arrival. */
export function preparedCircleBurnOf(
  priced: ExecutorBurnPlan | undefined,
  arrivalBurn: ArrivalBurn | null
): ExecutorBurnPlan | undefined {
  return priced ?? arrivalBurn?.plan;
}

export function lowerHexAddress(address: `0x${string}`): `0x${string}` {
  return `0x${address.slice(2).toLowerCase()}`;
}

/**
 * The symbol the recipient gets on Miden. xReserve mints USDCx; Epoch delivers its token's Miden faucet
 * (`deliveredSymbol`); AggLayer keeps the source symbol.
 */
export function outputSymbolFor(route: IBridgeProvider, sourceSymbol: string, deliveredSymbol: string): string {
  switch (route) {
    case 'usdcx':
      return USDCX_SYMBOL;
    case 'epoch':
      return deliveredSymbol || sourceSymbol;
    case 'agglayer':
    default:
      return sourceSymbol;
  }
}

/**
 * The one route a token bridges through. Circle's USDC bridges only through xReserve, a token of the chain's Epoch
 * route only through Epoch, and ETH and a registered ERC-20 only through AggLayer.
 */
export function routeForToken(token: DepositToken): BridgeRoute {
  if (token === 'CIRCLE_USDC') return 'usdcx';
  return epochTokenKey(token) === null ? 'agglayer' : 'epoch';
}

/**
 * The state the screen opens on: the hand-over's form, else Circle USDC on the default chain with no amount. A route
 * that the form does not name is the token's own route (`openingRouteOf`).
 */
export function openingFormOf(form: RelayOpeningForm | undefined): {
  token: DepositToken;
  chainId: number | undefined;
  route: BridgeRoute | undefined;
  amount: string;
} {
  if (form === undefined) return { token: 'CIRCLE_USDC', chainId: undefined, route: undefined, amount: '' };
  return { token: form.token, chainId: form.chainId, route: form.route, amount: form.amount };
}

/** The route the screen opens on: the hand-over's route, else the route of the opening token. */
export function openingRouteOf(route: BridgeRoute | undefined, token: DepositToken): BridgeRoute {
  return route ?? routeForToken(token);
}

export function isValidAmount(amount: string): boolean {
  const parsed = Number(amount);
  return Number.isFinite(parsed) && parsed > 0;
}

/** `amount` in base units at `decimals`, or null when parseUnits cannot read it. */
export function toBaseUnits(amount: string, decimals: number): bigint | null {
  try {
    return parseUnits(amount.trim(), decimals);
  } catch {
    return null;
  }
}
