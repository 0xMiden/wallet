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
  reconcileTransfersCore,
  type TransferReconcileStore
} from './reconciler-core';

export type ReconcileStore = TransferReconcileStore<IPerpsTransfer>;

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
    getNow: deps.getNow,
    applyPollResult: async ({ row, isRestored, poll, signal, store, now }) => {
      let rowUpdated = false;
      const needsNearIntentsSweep =
        !isRestored &&
        !deps.closeOnly &&
        row.direction === 'deposit' &&
        row.rail === 'near-intents' &&
        poll.status === 'completed';

      const nextStatus = needsNearIntentsSweep ? 'settling' : (poll.status as IPerpsTransfer['status']);

      if (
        nextStatus !== row.status ||
        poll.txHash !== row.txHash ||
        poll.errorMessage !== row.errorMessage ||
        (poll.externalId !== undefined && poll.externalId !== row.externalId)
      ) {
        throwIfAborted(signal);
        await store.update(row.id, {
          status: nextStatus,
          ...(poll.externalId ? { externalId: poll.externalId } : {}),
          ...(poll.txHash ? { txHash: poll.txHash } : {}),
          ...(poll.errorMessage ? { errorMessage: poll.errorMessage } : {}),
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
        } catch {
          // Keep non-terminal 'settling' persisted so the next pass retries the sweep.
        }
      }

      return rowUpdated;
    }
  });
}
