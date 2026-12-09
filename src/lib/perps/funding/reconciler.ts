import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import { ITransactionStatus, type IPerpsTransfer } from 'lib/miden/db/types';
import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import * as Repo from 'lib/miden/repo';
import { PERPS_DUST_EXPOSURE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PerpsFundingAdapter } from './adapter';

export interface ReconcileStore {
  listNonTerminal: (accountId?: string) => Promise<IPerpsTransfer[]>;
  getById?: (id: string) => Promise<IPerpsTransfer | undefined>;
  getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
  update: (id: string, patch: Partial<IPerpsTransfer>) => Promise<void>;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'refunded']);
export const PERPS_RECONCILE_MUTEX_TIMEOUT_MS = 65_000;

export function buildDexieReconcileStore(): ReconcileStore {
  return {
    listNonTerminal(accountId) {
      return Repo.perpsTransfers
        .filter(row => !TERMINAL_STATUSES.has(row.status) && (!accountId || row.accountId === accountId))
        .toArray();
    },
    getById(id) {
      return Repo.perpsTransfers.get(id);
    },
    async getTransactionStatus(id) {
      return (await Repo.transactions?.get(id))?.status;
    },
    async update(id, patch) {
      await Repo.perpsTransfers.update(id, patch);
    }
  };
}

export async function reconcilePerpsTransfers(deps: {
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
  const store = deps.store ?? buildDexieReconcileStore();
  const snapshot = deps.snapshot ?? getBridgeConfigSnapshot();
  const getNow = deps.getNow ?? (() => Date.now());

  const rows = (await store.listNonTerminal(deps.accountId)).filter(
    row => !deps.accountId || row.accountId === deps.accountId
  );
  let updated = 0;

  for (const staleRow of rows) {
    const adapter = deps.adapters.find(a => a.rail === staleRow.rail);
    if (!adapter) continue;
    try {
      const didUpdate = await withPerpsMutex(
        `perps-reconcile:${staleRow.id}`,
        async signal => {
          const row = (await store.getById?.(staleRow.id)) ?? staleRow;
          const wasTerminal = TERMINAL_STATUSES.has(row.status);
          if (wasTerminal) return false;

          const isRestored = row.restoredFromBackup === true || row.status === 'restored';
          if (
            !isRestored &&
            row.direction === 'deposit' &&
            row.midenTxId &&
            (row.status === 'pending' || row.status === 'submitted') &&
            !row.txHash
          ) {
            const txStatus = await store.getTransactionStatus?.(row.midenTxId);
            if (txStatus === ITransactionStatus.Failed) {
              throwIfAborted(signal);
              await store.update(row.id, {
                status: 'failed',
                errorMessage: 'Miden funding transaction failed',
                updatedAt: getNow()
              });
              return true;
            }
          }

          throwIfAborted(signal);
          const poll = await adapter.pollTransferStatus(row, snapshot, { closeOnly: deps.closeOnly, signal });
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
          const clearErrorMessageOnTerminal =
            (nextStatus === 'completed' || nextStatus === 'refunded' || nextStatus === 'failed') &&
            nextErrorMessage === undefined;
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
              updatedAt: getNow()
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
                updatedAt: getNow()
              });
              rowUpdated = true;
            } catch (error) {
              // Keep non-terminal 'settling' persisted so the next pass retries the sweep.
              console.warn('[perps-reconcile] spot sweep failed; keeping settling for retry', row.id, error);
            }
          }

          return rowUpdated;
        },
        PERPS_RECONCILE_MUTEX_TIMEOUT_MS
      );
      if (didUpdate) {
        updated += 1;
      }
    } catch (error) {
      // Transient polling errors keep row non-terminal for next pass
      console.warn('[perps-reconcile] transfer reconcile failed', staleRow.id, staleRow.rail, error);
    }
  }

  return { checked: rows.length, updated };
}
