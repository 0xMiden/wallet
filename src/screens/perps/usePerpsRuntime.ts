import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useAccount } from 'lib/miden/front';
import { PERPS_DEFAULT_MAINNET_API_URL, PERPS_DEFAULT_MAINNET_WS_URL } from 'lib/perps/config';
import { buildPerpsExchangeClient, type PerpsExchangeClient } from 'lib/perps/exchange-client';
import { buildPerpsInfoClient, type PerpsInfoClient } from 'lib/perps/info-client';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { registerPerpsWsResetHook, usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { buildPerpsWsManager } from 'lib/perps/ws-manager';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsConfig } from 'lib/remote-config/schema';
import { selectPerpsConfig } from 'lib/remote-config/values';

export interface PerpsRuntimeState {
  closeOnly: boolean;
  snapshot: BridgeConfigSnapshot;
  perpsConfig: PerpsConfig | null;
  accountPublicKey: string;
  infoClient: PerpsInfoClient | null;
  exchangeClient: PerpsExchangeClient | null;
  refreshSnapshot: (burnerIndex?: number) => Promise<void>;
}

/**
 * Coordinates the Perps info/exchange clients, live WebSocket mids subscription,
 * and periodic burner account snapshots for the active Miden account.
 */
export function usePerpsRuntime(): PerpsRuntimeState {
  const account = useAccount();
  const accountPublicKey = account.publicKey;
  const { snapshot, closeOnly } = usePerpsAvailability();
  const perpsConfig = selectPerpsConfig(snapshot);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnersKey = useMemo(() => burners.map(b => b.index).join(','), [burners]);

  const apiUrl = perpsConfig?.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL;
  const wsUrl = perpsConfig?.wsBaseUrl ?? PERPS_DEFAULT_MAINNET_WS_URL;

  const infoClient = useMemo(() => (perpsConfig ? buildPerpsInfoClient({ apiUrl }) : null), [apiUrl, perpsConfig]);

  const exchangeClient = useMemo(
    () =>
      infoClient
        ? buildPerpsExchangeClient({
            apiUrl,
            infoClient,
            signer: buildWalletPerpsSigner()
          })
        : null,
    [apiUrl, infoClient]
  );

  useEffect(() => {
    usePerpsStore.getState().setCloseOnly(closeOnly);
  }, [closeOnly]);

  const refreshSnapshot = useCallback(
    async (burnerIndex?: number) => {
      if (!infoClient || !accountPublicKey) return;
      const store = usePerpsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const [chResult, spotResult, ordersResult, roleResult] = await Promise.allSettled([
        infoClient.fetchClearinghouseState(burner.address),
        infoClient.fetchSpotClearinghouseState(burner.address),
        infoClient.fetchFrontendOpenOrders(burner.address),
        infoClient.fetchUserRole(burner.address)
      ]);

      const clearinghouse = chResult.status === 'fulfilled' ? chResult.value : null;
      const spot = spotResult.status === 'fulfilled' ? spotResult.value : null;
      const openOrders = ordersResult.status === 'fulfilled' ? ordersResult.value : [];
      const userRole = roleResult.status === 'fulfilled' ? roleResult.value : 'missing';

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

      store.applyBurnerSnapshot(snap);
    },
    [accountPublicKey, infoClient]
  );

  useEffect(() => {
    let cancelled = false;
    const store = usePerpsStore.getState();
    void store.hydratePrefs();

    if (!accountPublicKey) return undefined;

    const signer = buildWalletPerpsSigner();
    void signer
      .perpsListBurners(accountPublicKey)
      .then(list => {
        if (cancelled) return;
        store.hydrateBurners(list);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  useEffect(() => {
    if (!infoClient || !accountPublicKey) return undefined;
    let cancelled = false;

    void infoClient
      .fetchMetaAndAssetCtxs()
      .then(({ markets }) => {
        if (!cancelled) {
          usePerpsStore.getState().applyMarkets(markets);
        }
      })
      .catch(() => undefined);

    const ws = buildPerpsWsManager({
      wsUrl,
      onStatusChange: status => {
        if (!cancelled) usePerpsStore.getState().setWsStatus(status);
      },
      onStaleChange: stale => {
        if (!cancelled) usePerpsStore.getState().setFeedStale(stale);
      }
    });

    const unsubWs = ws.subscribe({ type: 'allMids' }, payload => {
      if (cancelled || !payload || typeof payload !== 'object') return;
      const mids = (payload as { mids?: Record<string, string> }).mids;
      if (mids && typeof mids === 'object') {
        usePerpsStore.getState().applyMids(mids);
      }
    });

    const unregisterReset = registerPerpsWsResetHook(() => ws.reset());

    return () => {
      cancelled = true;
      unsubWs();
      unregisterReset();
      ws.reset();
    };
  }, [accountPublicKey, infoClient, wsUrl]);

  // Hydrate snapshots for all listed burners once Vault returns the burner list or a new burner is added.
  useEffect(() => {
    if (!infoClient || !accountPublicKey || !burnersKey) return;
    const indices = burnersKey.split(',').map(Number);
    void Promise.allSettled(indices.map(idx => refreshSnapshot(idx)));
  }, [accountPublicKey, burnersKey, infoClient, refreshSnapshot]);

  // Refresh the active burner snapshot whenever the user switches to a different trading address.
  const prevActiveBurnerRef = useRef<number>(activeBurnerIndex);
  useEffect(() => {
    if (prevActiveBurnerRef.current === activeBurnerIndex) return;
    prevActiveBurnerRef.current = activeBurnerIndex;
    if (!infoClient || !accountPublicKey || burners.length === 0) return;
    void refreshSnapshot(activeBurnerIndex);
  }, [accountPublicKey, activeBurnerIndex, burners.length, infoClient, refreshSnapshot]);

  return {
    closeOnly,
    snapshot,
    perpsConfig,
    accountPublicKey,
    infoClient,
    exchangeClient,
    refreshSnapshot
  };
}
