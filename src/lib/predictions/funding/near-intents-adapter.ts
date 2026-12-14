import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPredictionsTransfer } from 'lib/miden/db/types';
import { fetchOneClickStatus, requestOneClickQuote } from 'lib/one-click/client';
import { getPredictionsNearIntentsConfig } from 'lib/one-click/config';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import { wakePerpsMidenTransactionProcessor } from 'lib/perps/funding/adapter';
import {
  hasMatchingHyperCoreDepositLedgerUpdate,
  resolveHyperCoreLedgerStartMs
} from 'lib/perps/funding/hypercore-ledger';
import { buildNearIntentsAdapterCore } from 'lib/perps/funding/near-intents-core';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import {
  PREDICTIONS_DUST_EXPOSURE_USD,
  PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD,
  PREDICTIONS_WITHDRAW3_MIN_USD
} from 'lib/predictions/config';
import { formatPredictionsDecimal } from 'lib/predictions/precision';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  buildDexiePredictionsTransferStore,
  isAmbiguousHyperliquidError,
  markPredictionsTransferFailedBestEffort,
  sumAvailableFundingUsd,
  type PredictionsFundingAdapter,
  type PredictionsFundingPollOptions,
  type PredictionsFundingPollResult,
  type PredictionsTransferStore
} from './adapter';

export interface NearIntentsPredictionsAdapterDeps {
  getConfig?: typeof getPredictionsNearIntentsConfig;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  venueClient: Pick<
    PredictionVenueClient,
    'fetchSpotClearinghouseState' | 'fetchClearinghouseState' | 'usdClassTransfer' | 'spotSend'
  > &
    Partial<Pick<PredictionVenueClient, 'fetchUserRole' | 'fetchUserNonFundingLedgerUpdates'>>;
  transferStore?: PredictionsTransferStore;
  wakeTransactionProcessor?: () => void | Promise<void>;
  getNow?: () => number;
}

export function buildNearIntentsPredictionsFundingAdapter(
  deps: NearIntentsPredictionsAdapterDeps
): PredictionsFundingAdapter {
  const transferStore = deps.transferStore ?? buildDexiePredictionsTransferStore();
  const getNow = deps.getNow ?? (() => Date.now());
  const core = buildNearIntentsAdapterCore<IPredictionsTransfer>({
    label: 'Predictions',
    idPrefix: 'pred-ni',
    mutexPrefix: 'predictions-spot',
    activationFeeUsd: PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD,
    minWithdrawUsd: PREDICTIONS_WITHDRAW3_MIN_USD,
    withdrawStrategy: 'spot-first',
    getConfig: deps.getConfig ?? getPredictionsNearIntentsConfig,
    requestQuote: deps.requestQuote,
    fetchStatus: deps.fetchStatus,
    initiateMidenDeposit: deps.initiateMidenDeposit,
    wakeTransactionProcessor: deps.wakeTransactionProcessor ?? wakePerpsMidenTransactionProcessor,
    transferStore,
    markFailedBestEffort: (id, err, updatedAt) =>
      markPredictionsTransferFailedBestEffort(transferStore, id, err, updatedAt),
    getNow,
    formatDecimal: formatPredictionsDecimal,
    getNetwork: snapshot => (snapshot.config?.predictions?.isTestnet ? 'testnet' : 'mainnet'),
    isAmbiguousWithdrawError: isAmbiguousHyperliquidError,
    venue: {
      fetchSpotClearinghouseState: (user, signal) => deps.venueClient.fetchSpotClearinghouseState(user, signal),
      fetchUserRole:
        typeof deps.venueClient.fetchUserRole === 'function'
          ? (user, signal) => deps.venueClient.fetchUserRole!(user, signal)
          : undefined,
      fetchUserNonFundingLedgerUpdates:
        typeof deps.venueClient.fetchUserNonFundingLedgerUpdates === 'function'
          ? (user, startTime, endTime, signal) =>
              deps.venueClient.fetchUserNonFundingLedgerUpdates!(user, startTime, endTime, signal)
          : undefined,
      usdClassTransfer: (network, acct, idx, addr, amount, toPerp, signal) =>
        deps.venueClient.usdClassTransfer(network, acct, idx, addr, amount, toPerp, signal),
      spotSend: (network, acct, idx, addr, dest, token, amount, cred, signal, platformCredential) =>
        platformCredential !== undefined
          ? deps.venueClient.spotSend(network, acct, idx, addr, dest, token, amount, cred, signal, platformCredential)
          : deps.venueClient.spotSend(network, acct, idx, addr, dest, token, amount, cred, signal),
      sumAvailableFundingUsd: (addr, signal) => sumAvailableFundingUsd(deps.venueClient, addr, signal)
    }
  });

  async function trySweepLandedPerpToSpot(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PredictionsFundingPollOptions,
    checkSpotArrival = false
  ): Promise<boolean> {
    const outerSignal = opts?.signal;
    throwIfAborted(outerSignal);
    const network = snapshot.config?.predictions?.isTestnet ? 'testnet' : 'mainnet';
    const burnerAddr = row.burnerAddress.toLowerCase() as Address;
    const sweepSince = row.sweepPendingSince ?? getNow();
    try {
      let creditPending = false;
      await withPerpsMutex(
        `predictions-spot:${burnerAddr}`,
        lockSignal =>
          withLinkedSignal(outerSignal, lockSignal, async signal => {
            throwIfAborted(signal);
            const ch = await deps.venueClient.fetchClearinghouseState(burnerAddr, signal);
            const perpWithdrawable = BigNumber.max(0, new BigNumber(ch?.withdrawable ?? '0'));
            if (perpWithdrawable.gt(PREDICTIONS_DUST_EXPOSURE_USD)) {
              throwIfAborted(signal);
              await deps.venueClient.usdClassTransfer(
                network,
                row.accountId,
                row.burnerIndex,
                burnerAddr,
                formatPredictionsDecimal(perpWithdrawable),
                false,
                signal
              );
              return;
            }

            if (checkSpotArrival && typeof deps.venueClient.fetchUserNonFundingLedgerUpdates === 'function') {
              const startMs = resolveHyperCoreLedgerStartMs(row);
              const updates = await deps.venueClient.fetchUserNonFundingLedgerUpdates(
                burnerAddr,
                startMs,
                undefined,
                signal
              );
              throwIfAborted(signal);
              const arrived = hasMatchingHyperCoreDepositLedgerUpdate(updates, row, {
                mode: 'spot-arrival',
                dustUsd: PREDICTIONS_DUST_EXPOSURE_USD
              });
              if (!arrived && getNow() - sweepSince < 90_000) {
                creditPending = true;
              }
            }
          }),
        90_000
      );
      return !creditPending;
    } catch (err) {
      throwIfAborted(outerSignal);
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      return false;
    }
  }

  async function sweepLandedPerpToSpot(
    row: IPredictionsTransfer,
    snapshot: BridgeConfigSnapshot,
    opts?: PredictionsFundingPollOptions
  ): Promise<PredictionsFundingPollResult> {
    if (await trySweepLandedPerpToSpot(row, snapshot, opts, true)) {
      return { status: 'completed', clearSubstage: true };
    }
    return {
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: row.sweepPendingSince ?? getNow()
    };
  }

  return {
    ...core,
    async pollTransferStatus(row, snapshot, opts) {
      const shouldSweepDeposit =
        row.direction === 'deposit' &&
        row.restoredFromBackup !== true &&
        row.status !== 'restored' &&
        opts?.closeOnly !== true;

      if (shouldSweepDeposit && row.status === 'settling' && row.substage === 'awaiting-hypercore-sweep') {
        return sweepLandedPerpToSpot(row, snapshot, opts);
      }

      const poll = await core.pollTransferStatus(row, snapshot, opts);
      if (shouldSweepDeposit && poll.status === 'settling') {
        await trySweepLandedPerpToSpot(row, snapshot, opts);
        return poll;
      }
      if (shouldSweepDeposit && poll.status === 'completed') {
        const swept = await sweepLandedPerpToSpot(row, snapshot, opts);
        return { ...poll, ...swept };
      }
      return poll;
    }
  };
}
