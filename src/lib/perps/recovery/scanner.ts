import type { Address } from 'viem';

import { MAX_PERPS_BURNER_INDEX } from 'lib/miden/perps-key/derive';
import { PERPS_DUST_EXPOSURE_USD, PERPS_GAP_LIMIT, PERPS_RECOVERY_BATCH_SIZE } from 'lib/perps/config';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import type { PerpsSignerPort } from 'lib/perps/signing';
import type { ClearinghouseState, SpotClearinghouseState } from 'lib/perps/types';
import { createUserRoleRateLimiter, defaultSleep, throwIfScanAborted } from 'lib/perps/user-role-rate-limiter';
import type { PerpsDiscoveredBurnerInput } from 'lib/shared/types';

export interface DiscoveredBurnerDetail {
  index: number;
  address: Address;
  activatedOnHyperCore: boolean;
  accountValueUsd: string;
  spotUsdcUsd: string;
  hasOpenPositionsOrOrders: boolean;
}

export interface ScanBurnersResult {
  discovered: DiscoveredBurnerDetail[];
  highestScannedIndex: number;
  stoppedByGapLimit: boolean;
}

function hasClearinghouseActivity(ch: ClearinghouseState): boolean {
  if (Math.abs(Number(ch.marginSummary.accountValue)) > PERPS_DUST_EXPOSURE_USD) return true;
  if (Math.abs(Number(ch.withdrawable)) > PERPS_DUST_EXPOSURE_USD) return true;
  return ch.assetPositions.some(p => Math.abs(Number(p.position.szi)) > 0);
}

function spotUsdcOf(spot: SpotClearinghouseState): string {
  return spot.balances.find(b => b.coin === 'USDC')?.total ?? '0';
}

async function inspectBurnerIndex(
  index: number,
  deriveAddress: (index: number) => Address | Promise<Address>,
  infoClient: PerpsInfoClient,
  throttleUserRole: () => Promise<void>,
  signal?: AbortSignal
): Promise<DiscoveredBurnerDetail> {
  const address = await deriveAddress(index);
  throwIfScanAborted(signal);
  const [ch, spot, openOrders] = await Promise.all([
    infoClient.fetchClearinghouseState(address, signal),
    infoClient.fetchSpotClearinghouseState(address, signal),
    infoClient.fetchFrontendOpenOrders(address, signal)
  ]);

  const spotUsd = spotUsdcOf(spot);
  const chActive = hasClearinghouseActivity(ch);
  const hasFundsOrOrders = chActive || Number(spotUsd) > PERPS_DUST_EXPOSURE_USD || openOrders.length > 0;

  if (hasFundsOrOrders) {
    return {
      index,
      address,
      activatedOnHyperCore: true,
      accountValueUsd: ch.marginSummary.accountValue,
      spotUsdcUsd: spotUsd,
      hasOpenPositionsOrOrders: ch.assetPositions.length > 0 || openOrders.length > 0
    };
  }

  // Only inspect throttled userRole (<= 2 calls / 15s) when zero Weight-4 funds/orders exist
  await throttleUserRole();
  const role = await infoClient.fetchUserRole(address, signal);
  return {
    index,
    address,
    activatedOnHyperCore: role !== 'missing',
    accountValueUsd: '0',
    spotUsdcUsd: '0',
    hasOpenPositionsOrOrders: false
  };
}

function toPersistInputs(items: DiscoveredBurnerDetail[]): PerpsDiscoveredBurnerInput[] {
  return items.map(item => ({
    index: item.index,
    activatedOnHyperCore: item.activatedOnHyperCore
  }));
}

async function runBurnerScan(opts: {
  accountPublicKey: string;
  startIndex: number;
  endIndex: number;
  gapLimit?: number;
  deriveAddress: (index: number) => Address | Promise<Address>;
  infoClient: PerpsInfoClient;
  signer?: Pick<PerpsSignerPort, 'perpsRestoreBurners'>;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ScanBurnersResult> {
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? (ms => defaultSleep(ms, opts.signal));
  const throttle = createUserRoleRateLimiter(now, sleep, opts.signal);

  const discovered: DiscoveredBurnerDetail[] = [];
  let consecutiveEmpty = 0;
  let highestScannedIndex = opts.startIndex - 1;
  let stoppedByGapLimit = false;

  for (let idx = opts.startIndex; idx <= opts.endIndex; idx += 1) {
    throwIfScanAborted(opts.signal);
    highestScannedIndex = idx;
    const detail = await inspectBurnerIndex(idx, opts.deriveAddress, opts.infoClient, throttle, opts.signal);
    if (detail.activatedOnHyperCore) {
      discovered.push(detail);
      consecutiveEmpty = 0;
    } else if (opts.gapLimit !== undefined) {
      consecutiveEmpty += 1;
      if (consecutiveEmpty >= opts.gapLimit) {
        stoppedByGapLimit = true;
        break;
      }
    }
  }

  throwIfScanAborted(opts.signal);
  if (opts.signer && discovered.length > 0) {
    await opts.signer.perpsRestoreBurners(opts.accountPublicKey, toPersistInputs(discovered));
  }

  return { discovered, highestScannedIndex, stoppedByGapLimit };
}

export async function scanPerpsBurners(opts: {
  accountPublicKey: string;
  deriveAddress: (index: number) => Address | Promise<Address>;
  infoClient: PerpsInfoClient;
  signer?: Pick<PerpsSignerPort, 'perpsRestoreBurners'>;
  startIndex?: number;
  gapLimit?: number;
  maxIndex?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ScanBurnersResult> {
  const startIndex = opts.startIndex ?? 0;
  const maxIndex = Math.min(opts.maxIndex ?? MAX_PERPS_BURNER_INDEX, MAX_PERPS_BURNER_INDEX);
  return runBurnerScan({
    accountPublicKey: opts.accountPublicKey,
    startIndex,
    endIndex: maxIndex,
    gapLimit: opts.gapLimit ?? PERPS_GAP_LIMIT,
    deriveAddress: opts.deriveAddress,
    infoClient: opts.infoClient,
    signer: opts.signer,
    signal: opts.signal,
    now: opts.now,
    sleep: opts.sleep
  });
}

export async function scanNextPerpsBurnerBatch(opts: {
  accountPublicKey: string;
  startIndex: number;
  batchSize?: number;
  deriveAddress: (index: number) => Address | Promise<Address>;
  infoClient: PerpsInfoClient;
  signer?: Pick<PerpsSignerPort, 'perpsRestoreBurners'>;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ScanBurnersResult> {
  const batchSize = opts.batchSize ?? PERPS_RECOVERY_BATCH_SIZE;
  const endIndex = Math.min(opts.startIndex + batchSize - 1, MAX_PERPS_BURNER_INDEX);
  return runBurnerScan({
    accountPublicKey: opts.accountPublicKey,
    startIndex: opts.startIndex,
    endIndex,
    deriveAddress: opts.deriveAddress,
    infoClient: opts.infoClient,
    signer: opts.signer,
    signal: opts.signal,
    now: opts.now,
    sleep: opts.sleep
  });
}
