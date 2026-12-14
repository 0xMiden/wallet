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
  const getNow = deps.getNow ?? (() => Date.now());
  return reconcileTransfersCore({
    mutexPrefix: 'perps-reconcile',
    accountId: deps.accountId,
    closeOnly: deps.closeOnly,
    adapters: deps.adapters,
    snapshot: deps.snapshot,
    store: deps.store ?? buildDexieReconcileStore(),
    mutexTimeoutMs: PERPS_RECONCILE_MUTEX_TIMEOUT_MS,
    getNow,
    clearSubstageOnMidenFailure: true,
    applyPollResult: async ({ row, isRestored, poll, signal, store, now }) => {
      let rowUpdated = false;
      const needsNearIntentsSweep =
        !isRestored &&
        !deps.closeOnly &&
        row.direction === 'deposit' &&
        row.rail === 'near-intents' &&
        poll.status === 'completed';

      const nextStatus = needsNearIntentsSweep ? 'settling' : poll.status;
      const clearMeta = poll.clearSubstage || TERMINAL_TRANSFER_STATUSES.has(nextStatus);
      const nextSubstage = clearMeta ? undefined : (poll.substage ?? row.substage);
      const nextSweepPendingSince = clearMeta ? undefined : (poll.sweepPendingSince ?? row.sweepPendingSince);

      const nextExternalId = poll.externalId || undefined;
      const nextTxHash = poll.txHash || undefined;
      const nextErrorMessage = poll.errorMessage || undefined;
      const clearErrorMessageOnTerminal = TERMINAL_TRANSFER_STATUSES.has(nextStatus) && nextErrorMessage === undefined;

      if (
        nextStatus !== row.status ||
        nextSubstage !== row.substage ||
        nextSweepPendingSince !== row.sweepPendingSince ||
        (nextTxHash !== undefined && nextTxHash !== row.txHash) ||
        (nextErrorMessage !== undefined && nextErrorMessage !== row.errorMessage) ||
        (clearErrorMessageOnTerminal && row.errorMessage !== undefined) ||
        (nextExternalId !== undefined && nextExternalId !== row.externalId)
      ) {
        throwIfAborted(signal);
        await store.update(row.id, {
          status: nextStatus,
          ...(nextSubstage !== row.substage ? { substage: nextSubstage } : {}),
          ...(nextSweepPendingSince !== row.sweepPendingSince ? { sweepPendingSince: nextSweepPendingSince } : {}),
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
          let creditPending = false;
          const sweepSince = nextSweepPendingSince ?? now;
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
                return;
              }

              // Wait briefly if HyperCore indexing lags just behind 1Click reporting SUCCESS.
              const hasFullInfoClient =
                typeof deps.infoClient.fetchClearinghouseState === 'function' &&
                typeof deps.infoClient.fetchUserNonFundingLedgerUpdates === 'function';
              if (hasFullInfoClient) {
                const startMs = Math.max(0, row.createdAt - 5_000);
                const updates = await deps.infoClient.fetchUserNonFundingLedgerUpdates(
                  row.burnerAddress as Address,
                  startMs,
                  undefined,
                  spotSignal
                );
                throwIfAborted(spotSignal);
                const arrived = updates.some(
                  entry =>
                    entry.time >= startMs &&
                    ((entry.delta?.type === 'usdClassTransfer' && entry.delta.toPerp === true) ||
                      entry.delta?.type === 'deposit' ||
                      entry.delta?.type === 'cDeposit')
                );
                if (!arrived && getNow() - sweepSince < 90_000) {
                  creditPending = true;
                }
              }
            })
          );
          if (creditPending) {
            if (row.substage !== 'awaiting-hypercore-credit' || row.sweepPendingSince !== sweepSince) {
              throwIfAborted(signal);
              await store.update(row.id, {
                status: 'settling',
                substage: 'awaiting-hypercore-credit',
                sweepPendingSince: sweepSince,
                updatedAt: now
              });
              rowUpdated = true;
            }
          } else {
            throwIfAborted(signal);
            await store.update(row.id, {
              status: 'completed',
              ...(nextSubstage !== undefined || row.substage !== undefined ? { substage: undefined } : {}),
              ...(row.sweepPendingSince !== undefined || nextSweepPendingSince !== undefined
                ? { sweepPendingSince: undefined }
                : {}),
              updatedAt: now
            });
            rowUpdated = true;
          }
        } catch (error) {
          // Keep non-terminal 'settling' persisted so the next pass retries the sweep.
          console.warn('[perps-reconcile] spot sweep failed; keeping settling for retry', row.id, error);
        }
      }

      return rowUpdated;
    }
  });
}
