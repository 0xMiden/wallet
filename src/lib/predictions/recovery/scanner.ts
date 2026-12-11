import type { Address } from 'viem';

import { MAX_PREDICTIONS_BURNER_INDEX } from 'lib/miden/predictions-key/derive';
import { createUserRoleRateLimiter } from 'lib/perps/user-role-rate-limiter';
import {
  PREDICTIONS_DUST_EXPOSURE_USD,
  PREDICTIONS_GAP_LIMIT,
  PREDICTIONS_RECOVERY_BATCH_SIZE
} from 'lib/predictions/config';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import type { ClearinghouseState, SpotClearinghouseState } from 'lib/predictions/types';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import { parseOutcomeBalanceCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import type { PredictionsDiscoveredBurnerInput } from 'lib/shared/types';

export interface DiscoveredPredictionBurnerDetail {
  index: number;
  address: Address;
  activatedOnHyperCore: boolean;
  spotUsdcUsd: string;
  perpWithdrawableUsd: string;
  outcomeSharesCount: number;
  hasOpenOrdersOrPositions: boolean;
}

export interface ScanPredictionBurnersResult {
  discovered: DiscoveredPredictionBurnerDetail[];
  highestScannedIndex: number;
  stoppedByGapLimit: boolean;
}

function hasClearinghouseActivity(ch: ClearinghouseState): boolean {
  if (Math.abs(Number(ch.marginSummary.accountValue)) > PREDICTIONS_DUST_EXPOSURE_USD) return true;
  if (Math.abs(Number(ch.withdrawable)) > PREDICTIONS_DUST_EXPOSURE_USD) return true;
  return ch.assetPositions.some(p => Math.abs(Number(p.position.szi)) > 0);
}

function summarizeSpotBalances(spot: SpotClearinghouseState): { spotUsdcUsd: string; shareCount: number } {
  let spotUsdcUsd = '0';
  let shareCount = 0;
  for (const bal of spot.balances ?? []) {
    if (bal.coin.toUpperCase() === 'USDC') {
      spotUsdcUsd = bal.total;
    } else if (parseOutcomeBalanceCoin(bal.coin) && Math.abs(Number(bal.total)) > 0) {
      shareCount += 1;
    }
  }
  return { spotUsdcUsd, shareCount };
}

async function inspectBurnerIndex(
  index: number,
  deriveAddress: (index: number) => Address | Promise<Address>,
  venueClient: Pick<
    PredictionVenueClient,
    'fetchClearinghouseState' | 'fetchSpotClearinghouseState' | 'fetchFrontendOpenOrders' | 'fetchUserRole'
  >,
  throttleUserRole: () => Promise<void>,
  signal?: AbortSignal
): Promise<DiscoveredPredictionBurnerDetail | null> {
  try {
    const address = await deriveAddress(index);
    const [ch, spot, openOrders] = await Promise.all([
      venueClient.fetchClearinghouseState(address, signal),
      venueClient.fetchSpotClearinghouseState(address, signal),
      venueClient.fetchFrontendOpenOrders(address, signal)
    ]);
    if (signal?.aborted) return null;

    const { spotUsdcUsd, shareCount } = summarizeSpotBalances(spot);
    const chActive = hasClearinghouseActivity(ch);
    const hasFundsOrOrders =
      chActive || Number(spotUsdcUsd) > PREDICTIONS_DUST_EXPOSURE_USD || shareCount > 0 || openOrders.length > 0;

    if (hasFundsOrOrders) {
      return {
        index,
        address,
        activatedOnHyperCore: true,
        spotUsdcUsd,
        perpWithdrawableUsd: ch.withdrawable,
        outcomeSharesCount: shareCount,
        hasOpenOrdersOrPositions: ch.assetPositions.length > 0 || openOrders.length > 0 || shareCount > 0
      };
    }

    await throttleUserRole();
    if (signal?.aborted) return null;

    const role = await venueClient.fetchUserRole(address, signal);
    if (signal?.aborted) return null;

    return {
      index,
      address,
      activatedOnHyperCore: role !== 'missing',
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '0',
      outcomeSharesCount: 0,
      hasOpenOrdersOrPositions: false
    };
  } catch (err) {
    if (signal?.aborted) return null;
    throw err;
  }
}

function toPersistInputs(items: DiscoveredPredictionBurnerDetail[]): PredictionsDiscoveredBurnerInput[] {
  return items.map(item => ({
    index: item.index,
    activatedOnHyperCore: item.activatedOnHyperCore
  }));
}

export async function scanPredictionsBurners(opts: {
  accountPublicKey: string;
  deriveAddress: (index: number) => Address | Promise<Address>;
  venueClient: Pick<
    PredictionVenueClient,
    'fetchClearinghouseState' | 'fetchSpotClearinghouseState' | 'fetchFrontendOpenOrders' | 'fetchUserRole'
  >;
  signer?: Pick<PredictionsSignerPort, 'predictionsRestoreBurners'>;
  startIndex?: number;
  gapLimit?: number;
  maxIndex?: number;
  signal?: AbortSignal;
  onDiscovered?: (detail: DiscoveredPredictionBurnerDetail) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ScanPredictionBurnersResult> {
  const startIndex = opts.startIndex ?? 0;
  const gapLimit = opts.gapLimit ?? PREDICTIONS_GAP_LIMIT;
  const maxIndex = Math.min(opts.maxIndex ?? MAX_PREDICTIONS_BURNER_INDEX, MAX_PREDICTIONS_BURNER_INDEX);
  const throttle = createUserRoleRateLimiter(opts.now, opts.sleep);

  const discovered: DiscoveredPredictionBurnerDetail[] = [];
  let consecutiveEmpty = 0;
  let highestScannedIndex = startIndex - 1;
  let stoppedByGapLimit = false;

  for (let idx = startIndex; idx <= maxIndex; idx += 1) {
    if (opts.signal?.aborted) break;
    const detail = await inspectBurnerIndex(idx, opts.deriveAddress, opts.venueClient, throttle, opts.signal);
    if (opts.signal?.aborted || !detail) break;
    highestScannedIndex = idx;
    if (detail.activatedOnHyperCore) {
      discovered.push(detail);
      opts.onDiscovered?.(detail);
      consecutiveEmpty = 0;
    } else {
      consecutiveEmpty += 1;
      if (consecutiveEmpty >= gapLimit) {
        stoppedByGapLimit = true;
        break;
      }
    }
  }

  if (!opts.signal?.aborted && opts.signer && discovered.length > 0) {
    await opts.signer.predictionsRestoreBurners(opts.accountPublicKey, toPersistInputs(discovered));
  }

  return { discovered, highestScannedIndex, stoppedByGapLimit };
}

export async function scanNextPredictionsBurnerBatch(opts: {
  accountPublicKey: string;
  startIndex: number;
  batchSize?: number;
  deriveAddress: (index: number) => Address | Promise<Address>;
  venueClient: Pick<
    PredictionVenueClient,
    'fetchClearinghouseState' | 'fetchSpotClearinghouseState' | 'fetchFrontendOpenOrders' | 'fetchUserRole'
  >;
  signer?: Pick<PredictionsSignerPort, 'predictionsRestoreBurners'>;
  signal?: AbortSignal;
  onDiscovered?: (detail: DiscoveredPredictionBurnerDetail) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ScanPredictionBurnersResult> {
  const batchSize = opts.batchSize ?? PREDICTIONS_RECOVERY_BATCH_SIZE;
  const endIndex = Math.min(opts.startIndex + batchSize - 1, MAX_PREDICTIONS_BURNER_INDEX);
  const throttle = createUserRoleRateLimiter(opts.now, opts.sleep);

  const discovered: DiscoveredPredictionBurnerDetail[] = [];
  let highestScannedIndex = opts.startIndex - 1;

  for (let idx = opts.startIndex; idx <= endIndex; idx += 1) {
    if (opts.signal?.aborted) break;
    const detail = await inspectBurnerIndex(idx, opts.deriveAddress, opts.venueClient, throttle, opts.signal);
    if (opts.signal?.aborted || !detail) break;
    highestScannedIndex = idx;
    if (detail.activatedOnHyperCore) {
      discovered.push(detail);
      opts.onDiscovered?.(detail);
    }
  }

  if (!opts.signal?.aborted && opts.signer && discovered.length > 0) {
    await opts.signer.predictionsRestoreBurners(opts.accountPublicKey, toPersistInputs(discovered));
  }

  return { discovered, highestScannedIndex, stoppedByGapLimit: false };
}
