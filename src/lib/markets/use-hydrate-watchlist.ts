import { useEffect, useSyncExternalStore } from 'react';

import { buildWatchlistStorageKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

/**
 * Keeps the scoped markets watchlist hydrated when the wallet is Ready with an account
 * and re-hydrates automatically when the account or effective network changes.
 */
export function useHydrateMarketsWatchlist(explicitAccountPublicKey?: string | null): void {
  const walletStatus = useWalletStore(s => s.status);
  const storeAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const accountPublicKey = explicitAccountPublicKey ?? storeAccountPublicKey;
  const networkScope = useSyncExternalStore(subscribeEffectiveEndpoints, getEffectiveNetworkName);
  const hydrated = useMarketsWatchlistStore(s => s.hydrated);
  const legacyMigrationPending = useMarketsWatchlistStore(s => s.legacyMigrationPending);
  const storageListenerPending = useMarketsWatchlistStore(s => s.storageListenerPending);
  const storageKey = useMarketsWatchlistStore(s => s.storageKey);
  const hydrate = useMarketsWatchlistStore(s => s.hydrate);

  useEffect(() => {
    if (walletStatus !== WalletStatus.Ready || !accountPublicKey) return;
    const expectedKey = buildWatchlistStorageKey(accountPublicKey, networkScope);
    if (!hydrated || legacyMigrationPending || storageListenerPending || storageKey !== expectedKey) {
      void hydrate({ accountPublicKey, networkScope });
    }
  }, [
    accountPublicKey,
    hydrate,
    hydrated,
    legacyMigrationPending,
    networkScope,
    storageKey,
    storageListenerPending,
    walletStatus
  ]);
}
