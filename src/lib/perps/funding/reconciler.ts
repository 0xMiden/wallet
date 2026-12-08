import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import * as Repo from 'lib/miden/repo';
import { PERPS_DUST_EXPOSURE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { withPerpsMutex } from 'lib/perps/lock';
import { formatPerpsDecimal } from 'lib/perps/precision';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PerpsFundingAdapter } from './adapter';

export interface ReconcileStore {
  listNonTerminal: (accountId?: string) => Promise<IPerpsTransfer[]>;
  update: (id: string, patch: Partial<IPerpsTransfer>) => Promise<void>;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'refunded']);

export function buildDexieReconcileStore(): ReconcileStore {
  return {
    listNonTerminal(accountId) {
      return Repo.perpsTransfers
        .filter(row => !TERMINAL_STATUSES.has(row.status) && (!accountId || row.accountId === accountId))
        .toArray();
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

  for (const row of rows) {
    const adapter = deps.adapters.find(a => a.rail === row.rail);
    if (!adapter) continue;
    try {
      const didUpdate = await withPerpsMutex(`perps-reconcile:${row.id}`, async () => {
        const poll = await adapter.pollTransferStatus(row, snapshot);
        const isRestored = row.restoredFromBackup === true || row.status === 'restored';
        const wasTerminal = TERMINAL_STATUSES.has(row.status);
        let rowUpdated = false;

        if (
          !wasTerminal &&
          (poll.status !== row.status ||
            poll.txHash !== row.txHash ||
            poll.errorMessage !== row.errorMessage ||
            (poll.externalId !== undefined && poll.externalId !== row.externalId))
        ) {
          await store.update(row.id, {
            status: poll.status,
            ...(poll.externalId ? { externalId: poll.externalId } : {}),
            ...(poll.txHash ? { txHash: poll.txHash } : {}),
            ...(poll.errorMessage ? { errorMessage: poll.errorMessage } : {}),
            updatedAt: getNow()
          });
          rowUpdated = true;
        }

        // Active NEAR Intents deposits move landed HyperCore Spot USDC -> Perp margin automatically.
        if (
          !wasTerminal &&
          !isRestored &&
          !deps.closeOnly &&
          row.direction === 'deposit' &&
          row.rail === 'near-intents' &&
          poll.status === 'completed'
        ) {
          const spotState = await deps.infoClient.fetchSpotClearinghouseState(row.burnerAddress as Address);
          const usdcBal = spotState.balances.find(b => b.coin.toUpperCase() === 'USDC');
          const usdcSpot = BigNumber.max(0, new BigNumber(usdcBal?.total ?? '0').minus(usdcBal?.hold ?? '0'));
          if (usdcSpot.gt(PERPS_DUST_EXPOSURE_USD)) {
            await deps.exchangeClient.usdClassTransfer(
              deps.network,
              row.accountId,
              row.burnerIndex,
              row.burnerAddress as Address,
              formatPerpsDecimal(usdcSpot),
              true
            );
          }
        }

        return rowUpdated;
      });
      if (didUpdate) {
        updated += 1;
      }
    } catch {
      // Transient polling errors keep row non-terminal for next pass
    }
  }

  return { checked: rows.length, updated };
}
