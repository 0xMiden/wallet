import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import * as Repo from 'lib/miden/repo';
import { PERPS_DUST_EXPOSURE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PerpsFundingAdapter } from './adapter';
import {
  buildDexieTransferReconcileStore,
  DEFAULT_RECONCILE_MUTEX_TIMEOUT_MS,
  reconcileTransfersCore,
  TERMINAL_TRANSFER_STATUSES,
  type TransferReconcileStore
} from './reconciler-core';

export type ReconcileStore = TransferReconcileStore<IPerpsTransfer>;
export const PERPS_RECONCILE_MUTEX_TIMEOUT_MS = DEFAULT_RECONCILE_MUTEX_TIMEOUT_MS;

export function buildDexieReconcileStore(): ReconcileStore {
  return buildDexieTransferReconcileStore(Repo.perpsTransfers);
}

export function reconcilePerpsTransfers(deps: {
  accountId?: string;
  network: HyperliquidNetwork;
  closeOnly: boolean;
  adapters: readonly PerpsFundingAdapter[];
  infoClient: PerpsInfoClient;
  exchangeClient: PerpsExchangeClient;
  snapshot?: BridgeConfigSnapshot;
  store?: ReconcileStore;
  getNow?: () => number;
}): Promise<{ checked: number; updated: number }> {
  return reconcileTransfersCore({
    mutexPrefix: 'perps-reconcile',
    accountId: deps.accountId,
    closeOnly: deps.closeOnly,
    adapters: deps.adapters,
    snapshot: deps.snapshot,
    store: deps.store ?? buildDexieReconcileStore(),
    mutexTimeoutMs: PERPS_RECONCILE_MUTEX_TIMEOUT_MS,
    getNow: deps.getNow,
    applyPollResult: async ({ row, isRestored, poll, signal, store, now }) => {
      let rowUpdated = false;
      const needsNearIntentsSweep =
        !isRestored &&
        !deps.closeOnly &&
        row.direction === 'deposit' &&
        row.rail === 'near-intents' &&
        poll.status === 'completed';

      const nextStatus = needsNearIntentsSweep ? 'settling' : poll.status;

      const nextExternalId = poll.externalId || undefined;
      const nextTxHash = poll.txHash || undefined;
      const nextErrorMessage = poll.errorMessage || undefined;
      const clearErrorMessageOnTerminal = TERMINAL_TRANSFER_STATUSES.has(nextStatus) && nextErrorMessage === undefined;

      if (
        nextStatus !== row.status ||
        (nextTxHash !== undefined && nextTxHash !== row.txHash) ||
        (nextErrorMessage !== undefined && nextErrorMessage !== row.errorMessage) ||
        (clearErrorMessageOnTerminal && row.errorMessage !== undefined) ||
        (nextExternalId !== undefined && nextExternalId !== row.externalId)
      ) {
        throwIfAborted(signal);
        await store.update(row.id, {
          status: nextStatus,
          ...(nextExternalId ? { externalId: nextExternalId } : {}),
          ...(nextTxHash ? { txHash: nextTxHash } : {}),
          ...(nextErrorMessage ? { errorMessage: nextErrorMessage } : {}),
          ...(clearErrorMessageOnTerminal ? { errorMessage: undefined } : {}),
          updatedAt: now
        });
        rowUpdated = true;
      }

      // Active NEAR Intents deposits move landed HyperCore Spot USDC -> Perp margin automatically.
      if (needsNearIntentsSweep) {
        try {
          throwIfAborted(signal);
          await withPerpsMutex(`perps-spot:${row.burnerAddress.toLowerCase()}`, innerSignal =>
            withLinkedSignal(signal, innerSignal, async spotSignal => {
              throwIfAborted(spotSignal);
              const spotState = await deps.infoClient.fetchSpotClearinghouseState(
                row.burnerAddress as Address,
                spotSignal
              );
              const usdcBal = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
              const usdcSpot = BigNumber.max(0, new BigNumber(usdcBal?.total ?? '0').minus(usdcBal?.hold ?? '0'));
              if (usdcSpot.gt(PERPS_DUST_EXPOSURE_USD)) {
                throwIfAborted(spotSignal);
                await deps.exchangeClient.usdClassTransfer(
                  deps.network,
                  row.accountId,
                  row.burnerIndex,
                  row.burnerAddress as Address,
                  formatPerpsDecimal(usdcSpot),
                  true,
                  spotSignal
                );
              }
            })
          );
          throwIfAborted(signal);
          await store.update(row.id, {
            status: 'completed',
            updatedAt: now
          });
          rowUpdated = true;
        } catch (error) {
          // Keep non-terminal 'settling' persisted so the next pass retries the sweep.
          console.warn('[perps-reconcile] spot sweep failed; keeping settling for retry', row.id, error);
        }
      }

      return rowUpdated;
    }
  });
}
