import BigNumber from 'bignumber.js';
import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import * as Repo from 'lib/miden/repo';
import { PERPS_DUST_EXPOSURE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { formatPerpsDecimal } from 'lib/perps/precision';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PerpsFundingAdapter } from './adapter';

export interface ReconcileStore {
  listNonTerminal: () => Promise<IPerpsTransfer[]>;
  update: (id: string, patch: Partial<IPerpsTransfer>) => Promise<void>;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'refunded']);

export function buildDexieReconcileStore(): ReconcileStore {
  return {
    listNonTerminal() {
      return Repo.perpsTransfers.filter(row => !TERMINAL_STATUSES.has(row.status)).toArray();
    },
    async update(id, patch) {
      await Repo.perpsTransfers.update(id, patch);
    }
  };
}

export async function reconcilePerpsTransfers(deps: {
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

  const rows = await store.listNonTerminal();
  let updated = 0;

  for (const row of rows) {
    const adapter = deps.adapters.find(a => a.rail === row.rail);
    if (!adapter) continue;
    try {
      const poll = await adapter.pollTransferStatus(row, snapshot);
      const isRestored = row.restoredFromBackup === true || row.status === 'restored';

      // Active NEAR Intents deposits move landed HyperCore Spot USDC -> Perp margin automatically.
      if (
        !isRestored &&
        !deps.closeOnly &&
        row.direction === 'deposit' &&
        row.rail === 'near-intents' &&
        poll.status === 'completed'
      ) {
        const spotState = await deps.infoClient.fetchSpotClearinghouseState(row.burnerAddress as Address);
        const usdcSpot = new BigNumber(spotState.balances.find(b => b.coin === 'USDC')?.total ?? '0');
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

      if (
        poll.status !== row.status ||
        poll.txHash !== row.txHash ||
        poll.errorMessage !== row.errorMessage ||
        (poll.externalId !== undefined && poll.externalId !== row.externalId)
      ) {
        await store.update(row.id, {
          status: poll.status,
          ...(poll.externalId ? { externalId: poll.externalId } : {}),
          ...(poll.txHash ? { txHash: poll.txHash } : {}),
          ...(poll.errorMessage ? { errorMessage: poll.errorMessage } : {}),
          updatedAt: getNow()
        });
        updated += 1;
      }
    } catch {
      // Transient polling errors keep row non-terminal for next pass
    }
  }

  return { checked: rows.length, updated };
}
