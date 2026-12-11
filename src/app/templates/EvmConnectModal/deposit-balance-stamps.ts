import type { Dispatch, SetStateAction } from 'react';

import { formatUnits } from 'viem';

import { formatAmountDisplay } from 'lib/i18n/amount-display';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

export interface BridgeBalance {
  value: bigint | null;
  formatted: string;
  loading: boolean;
  error: string | null;
  errorId?: UserErrorId;
  errorDiagnostics?: UiEvidenceInput;
}

export const EMPTY_BALANCE: BridgeBalance = { value: null, formatted: '0', loading: true, error: null };

export const HELD_BALANCE_REREAD_MS = 10_000;

/** The ERC-20 row balances read at once. */
export const ERC20_BALANCE_READS = 4;

export function formatBalance(value: bigint, decimals: number): string {
  return formatAmountDisplay(value, { decimals, minimumFractionDigits: 4, rounding: 'down' });
}

/** The amount step receives a value only when the balance read settled successfully. */
export function shownBalance({ value, loading }: BridgeBalance, decimals: number): number | null {
  if (loading || value === null) return null;
  return Number(formatUnits(value, decimals));
}

/** Epoch balance map: the account and the complete source-chain token set that was read. */
export interface EpochBalancesIdentity {
  evmAddress: string;
  tokensKey: string;
}

/** Circle USDC read: the account, Arc's USDC, and whether xReserve could be used. */
export interface CircleBalanceIdentity {
  evmAddress: string;
  chainId: number | undefined;
  usdc: string | undefined;
  usdcxAvailable: boolean;
  usdcxPending: boolean;
}

/** Native ETH read: the account and the AggLayer chain the balance was asked on. */
export interface EthBalanceIdentity {
  evmAddress: string;
  agglayerChainId: number | undefined;
  agglayerPending: boolean;
}

/** ERC-20 map read: the account, the AggLayer chain, and the offered set those rows were read for. */
export interface Erc20BalanceIdentity {
  evmAddress: string;
  agglayerChainId: number | undefined;
  offeredKey: string;
}

export interface StampedBalance<Identity> {
  identity: Identity;
  balance: BridgeBalance;
}

export interface StampedBalanceMap<Identity> {
  identity: Identity;
  balances: Record<string, BridgeBalance>;
}

function sameHexAddress(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.toLowerCase() === right.toLowerCase();
}

export function epochBalancesIdentity(evmAddress: string, tokensKey: string): EpochBalancesIdentity {
  return { evmAddress, tokensKey };
}

export function sameEpochBalancesIdentity(left: EpochBalancesIdentity, right: EpochBalancesIdentity): boolean {
  return sameHexAddress(left.evmAddress, right.evmAddress) && left.tokensKey === right.tokensKey;
}

export function circleBalanceIdentity(
  evmAddress: string,
  chainId: number | undefined,
  usdc: string | undefined,
  usdcxAvailable: boolean,
  usdcxPending: boolean
): CircleBalanceIdentity {
  return { evmAddress, chainId, usdc, usdcxAvailable, usdcxPending };
}

export function sameCircleBalanceIdentity(left: CircleBalanceIdentity, right: CircleBalanceIdentity): boolean {
  return (
    sameHexAddress(left.evmAddress, right.evmAddress) &&
    left.chainId === right.chainId &&
    sameHexAddress(left.usdc, right.usdc) &&
    left.usdcxAvailable === right.usdcxAvailable &&
    left.usdcxPending === right.usdcxPending
  );
}

export function ethBalanceIdentity(
  evmAddress: string,
  agglayerChainId: number | undefined,
  agglayerPending: boolean
): EthBalanceIdentity {
  return { evmAddress, agglayerChainId, agglayerPending };
}

export function sameEthBalanceIdentity(left: EthBalanceIdentity, right: EthBalanceIdentity): boolean {
  return (
    sameHexAddress(left.evmAddress, right.evmAddress) &&
    left.agglayerChainId === right.agglayerChainId &&
    left.agglayerPending === right.agglayerPending
  );
}

export function erc20BalanceIdentity(
  evmAddress: string,
  agglayerChainId: number | undefined,
  offeredKey: string
): Erc20BalanceIdentity {
  return { evmAddress, agglayerChainId, offeredKey };
}

export function sameErc20BalanceIdentity(left: Erc20BalanceIdentity, right: Erc20BalanceIdentity): boolean {
  return (
    sameHexAddress(left.evmAddress, right.evmAddress) &&
    left.agglayerChainId === right.agglayerChainId &&
    left.offeredKey === right.offeredKey
  );
}

function sameBridgeBalance(left: BridgeBalance, right: BridgeBalance): boolean {
  return (
    left.value === right.value &&
    left.formatted === right.formatted &&
    left.loading === right.loading &&
    left.error === right.error &&
    left.errorId === right.errorId &&
    left.errorDiagnostics === right.errorDiagnostics
  );
}

function sameBalanceMap(left: Record<string, BridgeBalance>, right: Record<string, BridgeBalance>): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every(key => {
    const balance = left[key];
    const other = right[key];
    return balance !== undefined && other !== undefined && sameBridgeBalance(balance, other);
  });
}

/**
 * Stores `balance` only while the slot is still the identity captured when the read started. A completion that
 * lost that race keeps the newer stamp. The render installs a new identity before the effect resets it.
 */
export function commitStampedBalance<Identity>(
  setSlot: Dispatch<SetStateAction<StampedBalance<Identity> | null>>,
  identity: Identity,
  balance: BridgeBalance,
  same: (left: Identity, right: Identity) => boolean
) {
  setSlot(current => {
    if (current === null || !same(current.identity, identity)) return current;
    if (sameBridgeBalance(current.balance, balance)) return current;
    return { identity: current.identity, balance };
  });
}

/** One entry of a token map, addressed by its stable key and guarded by the map's read identity. */
export function commitStampedBalanceMap<Identity>(
  setSlot: Dispatch<SetStateAction<StampedBalanceMap<Identity> | null>>,
  identity: Identity,
  update: (balances: Record<string, BridgeBalance>) => Record<string, BridgeBalance>,
  same: (left: Identity, right: Identity) => boolean
) {
  setSlot(current => {
    if (current === null || !same(current.identity, identity)) return current;
    const balances = update(current.balances);
    if (sameBalanceMap(current.balances, balances)) return current;
    return { identity: current.identity, balances };
  });
}

/** The stored balance when this render's identity produced it; otherwise unread, before any effect runs. */
export function visibleStampedBalance<Identity>(
  slot: StampedBalance<Identity> | null,
  identity: Identity,
  setSlot: Dispatch<SetStateAction<StampedBalance<Identity> | null>>,
  same: (left: Identity, right: Identity) => boolean
): BridgeBalance {
  if (slot !== null && same(slot.identity, identity)) return slot.balance;
  setSlot({ identity, balance: EMPTY_BALANCE });
  return EMPTY_BALANCE;
}

export function visibleStampedBalanceMap<Identity>(
  slot: StampedBalanceMap<Identity> | null,
  identity: Identity,
  setSlot: Dispatch<SetStateAction<StampedBalanceMap<Identity> | null>>,
  same: (left: Identity, right: Identity) => boolean
): Record<string, BridgeBalance> {
  if (slot !== null && same(slot.identity, identity)) return slot.balances;
  setSlot({ identity, balances: {} });
  return {};
}
