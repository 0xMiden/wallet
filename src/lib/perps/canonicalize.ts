import { bytesToHex } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';

import type { HyperliquidNetwork, HyperliquidUserActionPayload } from 'lib/miden/perps-key/hyperliquid-digest';

import { formatPerpsDecimal } from './precision';

const CLOID_REGEX = /^0x[0-9a-f]{32}$/;

export function generatePerpsCloid(entropy?: Uint8Array): Hex {
  const bytes = entropy ? new Uint8Array(entropy.slice(0, 16)) : crypto.getRandomValues(new Uint8Array(16));
  if (bytes.length !== 16) {
    throw new RangeError('CLOID requires 16 random bytes');
  }
  return `0x${bytesToHex(bytes).toLowerCase()}` as Hex;
}

export function isValidPerpsCloid(value: string): value is Hex {
  return CLOID_REGEX.test(value);
}

export type HyperliquidWireOrderType =
  | { limit: { tif: 'Gtc' | 'Ioc' | 'Alo' | 'FrontendMarket' } }
  | { trigger: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } };

export interface HyperliquidWireOrder {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: HyperliquidWireOrderType;
  c?: Hex;
}

export type HyperliquidOrderGrouping = 'na' | 'normalTpsl' | 'positionTpsl';

export interface HyperliquidBuilderSpec {
  b: Address;
  f: number;
}

export interface HyperliquidOrderAction {
  type: 'order';
  orders: HyperliquidWireOrder[];
  grouping: HyperliquidOrderGrouping;
  builder?: HyperliquidBuilderSpec;
}

/**
 * Constructs a Hyperliquid wire order preserving exact MessagePack key order:
 * `a`, `b`, `p`, `s`, `r`, `t`, and optional `c`.
 */
export function buildOrderWire(input: {
  asset: number;
  isBuy: boolean;
  price: string;
  size: string;
  reduceOnly: boolean;
  orderType: HyperliquidWireOrderType;
  cloid?: Hex;
}): HyperliquidWireOrder {
  const t: HyperliquidWireOrderType =
    'limit' in input.orderType
      ? { limit: { tif: input.orderType.limit.tif } }
      : {
          trigger: {
            isMarket: input.orderType.trigger.isMarket,
            triggerPx: formatPerpsDecimal(input.orderType.trigger.triggerPx),
            tpsl: input.orderType.trigger.tpsl
          }
        };

  const wire: HyperliquidWireOrder = {
    a: input.asset,
    b: input.isBuy,
    p: formatPerpsDecimal(input.price),
    s: formatPerpsDecimal(input.size),
    r: input.reduceOnly,
    t
  };
  if (input.cloid) {
    wire.c = input.cloid.toLowerCase() as Hex;
  }
  return wire;
}

/**
 * Constructs an L1 `order` action preserving exact key order (`type`, `orders`, `grouping`, optional `builder`).
 * Always omits `builder` when `feeBps <= 0` OR when any order in the batch has `r === true` (`reduceOnly`) so
 * Close-Only unwinds never stall on builder fee consent.
 */
export function buildOrderAction(input: {
  orders: HyperliquidWireOrder[];
  grouping?: HyperliquidOrderGrouping;
  builder?: { address: Address; feeBps: number } | null;
}): HyperliquidOrderAction {
  const hasReduceOnly = input.orders.some(o => o.r === true);
  const includeBuilder =
    !hasReduceOnly && input.builder && Number.isFinite(input.builder.feeBps) && input.builder.feeBps > 0;

  const action: HyperliquidOrderAction = {
    type: 'order',
    orders: input.orders,
    grouping: input.grouping ?? 'na'
  };
  if (includeBuilder && input.builder) {
    action.builder = {
      b: input.builder.address.toLowerCase() as Address,
      f: Math.round(input.builder.feeBps * 10)
    };
  }
  return action;
}

export function buildCancelAction(cancels: Array<{ asset: number; oid: number }>) {
  return {
    type: 'cancel' as const,
    cancels: cancels.map(c => ({ a: c.asset, o: c.oid }))
  };
}

export function buildCancelByCloidAction(cancels: Array<{ asset: number; cloid: Hex }>) {
  return {
    type: 'cancelByCloid' as const,
    cancels: cancels.map(c => ({ asset: c.asset, cloid: c.cloid.toLowerCase() as Hex }))
  };
}

export function buildUpdateLeverageAction(asset: number, isCross: boolean, leverage: number) {
  return {
    type: 'updateLeverage' as const,
    asset,
    isCross,
    leverage
  };
}

export function buildUpdateIsolatedMarginAction(asset: number, isBuy: boolean, ntliMicroUsd: number) {
  return {
    type: 'updateIsolatedMargin' as const,
    asset,
    isBuy,
    ntli: Math.trunc(ntliMicroUsd)
  };
}

export function buildScheduleCancelAction(time?: number) {
  return time !== undefined
    ? { type: 'scheduleCancel' as const, time }
    : { type: 'scheduleCancel' as const };
}

export function formatBuilderFeeRatePct(feeBps: number): string {
  const pct = formatPerpsDecimal(feeBps / 100);
  return `${pct}%`;
}

export function buildUsdClassTransferAction(
  network: HyperliquidNetwork,
  amount: string,
  toPerp: boolean,
  nonce: number
): Extract<HyperliquidUserActionPayload, { type: 'usdClassTransfer' }> {
  return {
    type: 'usdClassTransfer',
    hyperliquidChain: network === 'mainnet' ? 'Mainnet' : 'Testnet',
    signatureChainId: '0x66eee',
    amount: formatPerpsDecimal(amount),
    toPerp,
    nonce
  };
}

export function buildWithdraw3Action(
  network: HyperliquidNetwork,
  destination: Address,
  amount: string,
  time: number
): Extract<HyperliquidUserActionPayload, { type: 'withdraw3' }> {
  return {
    type: 'withdraw3',
    hyperliquidChain: network === 'mainnet' ? 'Mainnet' : 'Testnet',
    signatureChainId: '0x66eee',
    destination: destination.toLowerCase() as Address,
    amount: formatPerpsDecimal(amount),
    time
  };
}

export function buildSpotSendAction(
  network: HyperliquidNetwork,
  destination: Address,
  token: string,
  amount: string,
  time: number
): Extract<HyperliquidUserActionPayload, { type: 'spotSend' }> {
  return {
    type: 'spotSend',
    hyperliquidChain: network === 'mainnet' ? 'Mainnet' : 'Testnet',
    signatureChainId: '0x66eee',
    destination: destination.toLowerCase() as Address,
    token,
    amount: formatPerpsDecimal(amount),
    time
  };
}

export function buildApproveBuilderFeeAction(
  network: HyperliquidNetwork,
  builder: Address,
  feeBps: number,
  nonce: number
): Extract<HyperliquidUserActionPayload, { type: 'approveBuilderFee' }> {
  return {
    type: 'approveBuilderFee',
    hyperliquidChain: network === 'mainnet' ? 'Mainnet' : 'Testnet',
    signatureChainId: '0x66eee',
    maxFeeRate: formatBuilderFeeRatePct(feeBps),
    builder: builder.toLowerCase() as Address,
    nonce
  };
}
