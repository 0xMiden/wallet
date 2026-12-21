import type { PerpsNonFundingLedgerUpdate } from 'lib/perps/types';

const HYPERCORE_LEDGER_TOLERANCE_RATIO = 0.05;
const HYPERCORE_LEDGER_MIN_TOLERANCE_USD = 0.5;
const HYPERCORE_LEDGER_MAX_TOLERANCE_FRACTION = 0.25;

export type HyperCoreDepositLedgerMode = 'perp-credit' | 'perp-arrival' | 'spot-sweep' | 'spot-arrival';

export interface HyperCoreDepositLedgerRow {
  createdAt: number;
  burnerAddress: string;
  amountUsd: string;
  expectedNetUsd?: string;
}

export interface MatchHyperCoreDepositOptions {
  mode: HyperCoreDepositLedgerMode;
  dustUsd: number;
}

function parsePositiveFiniteUsd(raw: string | undefined): number | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Anchors HyperCore ledger queries and entry filtering at `row.createdAt`,
 * never clamping forward to client observation timestamps or looking back earlier.
 */
export function resolveHyperCoreLedgerStartMs(row: Pick<HyperCoreDepositLedgerRow, 'createdAt'>): number {
  return Math.max(0, row.createdAt);
}

/**
 * Derives the minimum acceptable HyperCore ledger delta from `expectedNetUsd ?? amountUsd`
 * minus bridge/slippage tolerance, floored at `dustUsd`.
 */
export function resolveHyperCoreDepositFloorUsd(
  row: Pick<HyperCoreDepositLedgerRow, 'amountUsd' | 'expectedNetUsd'>,
  dustUsd: number
): number {
  const expectedUsd = parsePositiveFiniteUsd(row.expectedNetUsd) ?? parsePositiveFiniteUsd(row.amountUsd);
  if (expectedUsd === null) {
    return dustUsd;
  }
  const toleranceUsd = Math.min(
    expectedUsd * HYPERCORE_LEDGER_MAX_TOLERANCE_FRACTION,
    Math.max(HYPERCORE_LEDGER_MIN_TOLERANCE_USD, expectedUsd * HYPERCORE_LEDGER_TOLERANCE_RATIO)
  );
  return Math.max(dustUsd, expectedUsd - toleranceUsd);
}

function extractDepositLedgerDeltaUsd(
  entry: PerpsNonFundingLedgerUpdate,
  mode: HyperCoreDepositLedgerMode,
  burnerAddrLower: string
): number | null {
  const delta = entry.delta;
  if (!delta) return null;

  switch (mode) {
    case 'perp-credit':
      if (delta.type === 'deposit' || delta.type === 'cDeposit') {
        return parsePositiveFiniteUsd(delta.usdc);
      }
      return null;
    case 'perp-arrival':
      if (
        (delta.type === 'usdClassTransfer' && delta.toPerp === true) ||
        delta.type === 'deposit' ||
        delta.type === 'cDeposit'
      ) {
        return parsePositiveFiniteUsd(delta.usdc);
      }
      return null;
    case 'spot-sweep':
      if (delta.type === 'usdClassTransfer' && delta.toPerp === false) {
        return parsePositiveFiniteUsd(delta.usdc);
      }
      return null;
    case 'spot-arrival':
      if (
        delta.type === 'spotTransfer' &&
        delta.destination?.toLowerCase() === burnerAddrLower &&
        typeof delta.token === 'string' &&
        delta.token.toUpperCase().split(':')[0] === 'USDC'
      ) {
        return parsePositiveFiniteUsd(delta.amount);
      }
      if (delta.type === 'usdClassTransfer' && delta.toPerp === false) {
        return parsePositiveFiniteUsd(delta.usdc);
      }
      return null;
  }
}

/**
 * Returns true when `updates` contains a HyperCore ledger entry stamped at or after
 * `row.createdAt` matching `mode` with a finite positive USD delta above both dust
 * and the expected-amount floor.
 */
export function hasMatchingHyperCoreDepositLedgerUpdate(
  updates: readonly PerpsNonFundingLedgerUpdate[],
  row: HyperCoreDepositLedgerRow,
  options: MatchHyperCoreDepositOptions
): boolean {
  const minTimeMs = resolveHyperCoreLedgerStartMs(row);
  const minAmountUsd = resolveHyperCoreDepositFloorUsd(row, options.dustUsd);
  const burnerAddrLower = row.burnerAddress.toLowerCase();

  return updates.some(entry => {
    if (entry.time < minTimeMs) {
      return false;
    }
    const deltaUsd = extractDepositLedgerDeltaUsd(entry, options.mode, burnerAddrLower);
    return deltaUsd !== null && deltaUsd > options.dustUsd && deltaUsd >= minAmountUsd;
  });
}
