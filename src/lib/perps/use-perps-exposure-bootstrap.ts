import { useEffect } from 'react';

import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPerpsConfig } from 'lib/remote-config/values';

import { buildPerpsInfoClient } from './info-client';
import { buildWalletPerpsSigner } from './signing';
import { usePerpsStore } from './store';
import type { PerpsBurnerAccountSnapshot } from './types';

/**
 * Hydrates Perps burner exposure at router root once the wallet is unlocked so
 * Close-Only Safe Mode and Home position strips survive full browser reloads
 * without issuing Vault or HyperCore traffic for users who never opted in.
 */
export function usePerpsExposureBootstrap(
  ready: boolean,
  accountPublicKey: string | undefined,
  snapshot: BridgeConfigSnapshot
): void {
  const perpsConfig = selectPerpsConfig(snapshot);
  const apiUrl = perpsConfig?.apiUrl;

  useEffect(() => {
    let cancelled = false;
    const store = usePerpsStore.getState();

    if (!ready || !accountPublicKey) {
      store.setExposureChecking(false);
      return undefined;
    }
    if (store.loaded && store.hydratedAccountPublicKey === accountPublicKey) {
      store.setExposureChecking(false);
      return undefined;
    }
    if (store.hydratedAccountPublicKey && store.hydratedAccountPublicKey !== accountPublicKey) {
      store.resetOnLock();
    }
    if (snapshot.status !== 'ready') {
      store.setExposureChecking(true);
      return undefined;
    }
    if (!apiUrl) {
      store.setExposureChecking(false);
      return undefined;
    }

    store.setExposureChecking(true);

    void (async () => {
      try {
        await usePerpsStore.getState().hydratePrefs();
        const { acceptedTermsVersion, loaded, hydratedAccountPublicKey } = usePerpsStore.getState();
        if (cancelled || !acceptedTermsVersion || (loaded && hydratedAccountPublicKey === accountPublicKey)) return;

        const signer = buildWalletPerpsSigner();
        const list = await signer.perpsListBurners(accountPublicKey);
        if (cancelled) return;
        const perpsStore = usePerpsStore.getState();
        perpsStore.setHydratedAccountPublicKey(accountPublicKey);
        perpsStore.hydrateBurners(list);

        const infoClient = buildPerpsInfoClient({ apiUrl });
        await Promise.allSettled(
          list.map(async burner => {
            const [chRes, spotRes, ordersRes, roleRes] = await Promise.allSettled([
              infoClient.fetchClearinghouseState(burner.address),
              infoClient.fetchSpotClearinghouseState(burner.address),
              infoClient.fetchFrontendOpenOrders(burner.address),
              infoClient.fetchUserRole(burner.address)
            ]);
            if (cancelled || usePerpsStore.getState().hydratedAccountPublicKey !== accountPublicKey) return;

            const clearinghouse = chRes.status === 'fulfilled' ? chRes.value : null;
            const spot = spotRes.status === 'fulfilled' ? spotRes.value : null;
            const openOrders = ordersRes.status === 'fulfilled' ? ordersRes.value : [];
            const userRole = roleRes.status === 'fulfilled' ? roleRes.value : 'missing';
            const usdcSpot = spot?.balances.find(b => b.coin.toUpperCase() === 'USDC')?.total ?? '0';

            const snap: PerpsBurnerAccountSnapshot = {
              burnerIndex: burner.index,
              address: burner.address,
              userRole,
              activated: userRole !== 'missing',
              accountValueUsd: clearinghouse?.marginSummary.accountValue ?? '0',
              withdrawableUsd: clearinghouse?.withdrawable ?? '0',
              spotUsdcUsd: usdcSpot,
              clearinghouse,
              openOrders,
              updatedAt: Date.now()
            };
            usePerpsStore.getState().applyBurnerSnapshot(snap);
          })
        );
      } catch {
        // Fail closed on network/Vault errors
      } finally {
        if (!cancelled) {
          usePerpsStore.getState().setExposureChecking(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, accountPublicKey, snapshot.status, apiUrl]);
}
