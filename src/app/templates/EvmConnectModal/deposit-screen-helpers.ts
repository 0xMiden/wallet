import { formatUnits, parseUnits } from 'viem';

import { AGGLAYER_BRIDGE_NOTE_SOURCE_SYMBOL } from 'lib/agglayer';
import { evmToMidenMinTokenOut } from 'lib/epoch';
import type { IBridgeProvider } from 'lib/miden/db/types';
import type { MidenUsdc } from 'lib/remote-config/e2e-overrides';
import { CIRCLE_USDC_DECIMALS, type UsdcxSourceChain, USDCX_SYMBOL } from 'lib/usdcx/constant';
import { usdcxExecutorFeeShortfall, type UsdcxExecutorFeeShortfall } from 'lib/usdcx/executor';
import { executorSendSplit } from 'lib/usdcx/executor-send';
import { BridgeRoute } from 'screens/send-flow/types';

import type { RelayOpeningForm } from './deposit-handover';
import { type DepositToken, epochTokenKey, type OfferedErc20 } from './deposit-token';
import type { EpochSendQuote } from './relay-amounts';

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

/** Circle's fee is quoted on the Circle route, and for a relay source on every route of Circle's USDC. */
export function quotesUsdcxFee(route: BridgeRoute, relay: boolean, token: DepositToken): boolean {
  return route === 'usdcx' || (relay && token === 'CIRCLE_USDC');
}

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
 * quote must be the accepted one of the search for that amount. An external wallet types what it receives: the quote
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
  return (
    send !== null &&
    send.send === amount.trim() &&
    send.receiveUnits !== null &&
    minTokenOut === send.receiveUnits.toString()
  );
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

/** Ends a quote of an Epoch search that a newer search (or a reset of the store) replaced. */
export class EpochSearchSupersededError extends Error {
  constructor() {
    super('The Epoch search was replaced');
    this.name = 'EpochSearchSupersededError';
  }
}

/**
 * The Circle amount that the deposit sends: for a relay source on Circle's executor route, once the fee is quoted again
 * at arrival, the burn that leaves Circle's fee inside the amount sent (`executorSendSplit`); else the typed amount (a
 * direct xReserve deposit is 1:1, and an external wallet pays the fee on top).
 */
export function usdcxDepositAmountOf(
  amount: string,
  route: BridgeRoute,
  relay: boolean,
  executor: boolean,
  arrivalFee: { fee: bigint } | null
): string {
  if (route !== 'usdcx' || !relay || !executor || arrivalFee === null) return amount;
  const units = toBaseUnits(amount, CIRCLE_USDC_DECIMALS);
  const split = units === null ? null : executorSendSplit(units, arrivalFee.fee);
  return split === null ? amount : formatUnits(split.burnUnits, CIRCLE_USDC_DECIMALS);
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
