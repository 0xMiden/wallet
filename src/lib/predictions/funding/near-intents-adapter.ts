import type { IPredictionsTransfer } from 'lib/miden/db/types';
import { fetchOneClickStatus, requestOneClickQuote } from 'lib/one-click/client';
import { getPredictionsNearIntentsConfig } from 'lib/one-click/config';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import { wakePerpsMidenTransactionProcessor } from 'lib/perps/funding/adapter';
import { buildNearIntentsAdapterCore } from 'lib/perps/funding/near-intents-core';
import { PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD, PREDICTIONS_WITHDRAW3_MIN_USD } from 'lib/predictions/config';
import { formatPredictionsDecimal } from 'lib/predictions/precision';
import type { PredictionVenueClient } from 'lib/predictions/venue';

import {
  buildDexiePredictionsTransferStore,
  isAmbiguousHyperliquidError,
  markPredictionsTransferFailedBestEffort,
  sumAvailableFundingUsd,
  type PredictionsFundingAdapter,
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
  return buildNearIntentsAdapterCore<IPredictionsTransfer>({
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
      spotSend: (network, acct, idx, addr, dest, token, amount, cred, signal) =>
        deps.venueClient.spotSend(network, acct, idx, addr, dest, token, amount, cred, signal),
      sumAvailableFundingUsd: (addr, signal) => sumAvailableFundingUsd(deps.venueClient, addr, signal)
    }
  });
}
