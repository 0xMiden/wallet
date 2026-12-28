import type { IPerpsTransfer } from 'lib/miden/db/types';
import { fetchOneClickStatus, requestOneClickQuote } from 'lib/one-click/client';
import { getPerpsNearIntentsConfig } from 'lib/one-click/config';
import { initiateOneClickMidenDeposit } from 'lib/one-click/tracking';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { formatPerpsDecimal } from 'lib/perps/precision';

import {
  buildDexiePerpsTransferStore,
  isAmbiguousHyperliquidError,
  markPerpsTransferFailedBestEffort,
  wakePerpsMidenTransactionProcessor,
  type PerpsFundingAdapter,
  type PerpsTransferStore
} from './adapter';
import { buildNearIntentsAdapterCore } from './near-intents-core';

export interface NearIntentsPerpsAdapterDeps {
  getConfig?: typeof getPerpsNearIntentsConfig;
  requestQuote?: typeof requestOneClickQuote;
  fetchStatus?: typeof fetchOneClickStatus;
  initiateMidenDeposit?: typeof initiateOneClickMidenDeposit;
  exchangeClient: PerpsExchangeClient;
  infoClient: PerpsInfoClient;
  transferStore?: PerpsTransferStore;
  wakeTransactionProcessor?: () => void | Promise<void>;
  getNow?: () => number;
}

export function buildNearIntentsPerpsFundingAdapter(deps: NearIntentsPerpsAdapterDeps): PerpsFundingAdapter {
  const transferStore = deps.transferStore ?? buildDexiePerpsTransferStore();
  const getNow = deps.getNow ?? (() => Date.now());
  return buildNearIntentsAdapterCore<IPerpsTransfer>({
    label: 'Perps',
    idPrefix: 'perps-ni',
    mutexPrefix: 'perps-spot',
    activationFeeUsd: PERPS_HYPERCORE_ACTIVATION_FEE_USD,
    minWithdrawUsd: PERPS_WITHDRAW3_MIN_USD,
    withdrawStrategy: 'perp-first',
    getConfig: deps.getConfig ?? getPerpsNearIntentsConfig,
    requestQuote: deps.requestQuote,
    fetchStatus: deps.fetchStatus,
    initiateMidenDeposit: deps.initiateMidenDeposit,
    wakeTransactionProcessor: deps.wakeTransactionProcessor ?? wakePerpsMidenTransactionProcessor,
    transferStore,
    markFailedBestEffort: (id, err, updatedAt) => markPerpsTransferFailedBestEffort(transferStore, id, err, updatedAt),
    getNow,
    formatDecimal: formatPerpsDecimal,
    getNetwork: snapshot => (snapshot.config?.perps?.isTestnet ? 'testnet' : 'mainnet'),
    isAmbiguousWithdrawError: isAmbiguousHyperliquidError,
    venue: {
      fetchSpotClearinghouseState: (user, signal) => deps.infoClient.fetchSpotClearinghouseState(user, signal),
      fetchUserRole:
        typeof deps.infoClient?.fetchUserRole === 'function'
          ? (user, signal) => deps.infoClient.fetchUserRole(user, signal)
          : undefined,
      fetchUserNonFundingLedgerUpdates:
        typeof deps.infoClient?.fetchUserNonFundingLedgerUpdates === 'function'
          ? (user, startTime, endTime, signal) =>
              deps.infoClient.fetchUserNonFundingLedgerUpdates(user, startTime, endTime, signal)
          : undefined,
      usdClassTransfer: (network, acct, idx, addr, amount, toPerp, signal) =>
        signal !== undefined
          ? deps.exchangeClient.usdClassTransfer(network, acct, idx, addr, amount, toPerp, signal)
          : deps.exchangeClient.usdClassTransfer(network, acct, idx, addr, amount, toPerp),
      spotSend: (network, acct, idx, addr, dest, token, amount, cred, signal, platformCredential) =>
        platformCredential !== undefined
          ? deps.exchangeClient.spotSend(
              network,
              acct,
              idx,
              addr,
              dest,
              token,
              amount,
              cred,
              signal,
              platformCredential
            )
          : deps.exchangeClient.spotSend(network, acct, idx, addr, dest, token, amount, cred, signal)
    }
  });
}
