import { useEffect } from 'react';

import { liveQuery } from 'dexie';

import { ITransactionStatus } from 'lib/miden/db/types';
import { useMidenContext } from 'lib/miden/front/client';
import * as Repo from 'lib/miden/repo';
import {
  getActiveOverride,
  getEffectiveNetworkName,
  hasCustomEndpointOverride
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { onStorageCleared } from 'lib/storage-cleared';

import { rewardsEngine } from './engine';
import { REWARDS_EVIDENCE_ROW_TYPES } from './evidence';
import {
  getRewardsHydrateResetEpoch,
  hasActiveRewardsHydrate,
  hydrateRewardsIfIdle,
  invalidateRewardsLifecycle,
  registerRewardsRefreshCoordinator,
  useRewardsStore
} from './store';

const rewardsEvidenceQuery = () =>
  Repo.transactions
    .where('[badgeNetwork+status+type]')
    .anyOf(
      [
        ITransactionStatus.Queued,
        ITransactionStatus.GeneratingTransaction,
        ITransactionStatus.Completed,
        ITransactionStatus.Unconfirmed
      ].flatMap(status => REWARDS_EVIDENCE_ROW_TYPES.map(type => ['mainnet', status, type]))
    );

function isMainnetEnvironment(): boolean {
  return getEffectiveNetworkName() === MIDEN_NETWORK_NAME.MAINNET && !hasCustomEndpointOverride(getActiveOverride());
}

/**
 * Background lifecycle manager mounted inside MidenProvider when unlocked.
 * Hydrates cached rewards state only on Mainnet without custom RPC overrides, and triggers
 * incremental recomputes on indexed transaction mutations, remote-config changes, and burner catch-up.
 */
export function RewardsEngineManager(): null {
  const { accounts = [] } = useMidenContext();
  const accountKey = accounts
    .map(a => a.publicKey)
    .sort()
    .join('\n');

  useEffect(() => {
    if (!accountKey) {
      rewardsEngine.stop();
      useRewardsStore.getState().resetMemory();
      return;
    }

    rewardsEngine.start();
    let cancelled = false;
    let bootstrapReady = false;
    let clearEpoch = 0;
    let needsHydrate = !isMainnetEnvironment();
    let hydratedResetEpoch: number | null = null;
    let pendingRefresh = false;
    let pendingForceSecondary = false;
    let drainingRefresh = false;

    const needsHydrationCycle = () =>
      needsHydrate || hydratedResetEpoch !== getRewardsHydrateResetEpoch() || hasActiveRewardsHydrate();

    const runHydrateStep = async () => {
      const epoch = clearEpoch;
      const resetEpoch = getRewardsHydrateResetEpoch();
      await hydrateRewardsIfIdle();
      if (!cancelled && clearEpoch === epoch && isMainnetEnvironment()) {
        needsHydrate = false;
        hydratedResetEpoch = resetEpoch;
      }
    };

    const ensureHydrated = async () => {
      while (!cancelled && isMainnetEnvironment() && needsHydrationCycle()) {
        await runHydrateStep();
      }
    };

    const drainPendingRefresh = () => {
      if (drainingRefresh) return;
      drainingRefresh = true;
      void (async () => {
        try {
          while (!cancelled && pendingRefresh) {
            if (!isMainnetEnvironment()) {
              clearEpoch += 1;
              needsHydrate = true;
              pendingRefresh = false;
              pendingForceSecondary = false;
              useRewardsStore.getState().resetMemory();
              if (bootstrapReady) {
                void rewardsEngine.refresh();
              }
              break;
            }
            if (needsHydrationCycle()) {
              await ensureHydrated();
              continue;
            }
            const force = pendingForceSecondary;
            pendingRefresh = false;
            pendingForceSecondary = false;
            void rewardsEngine.refresh(force ? { forceSecondaryPoll: true } : undefined);
          }
        } finally {
          drainingRefresh = false;
        }
      })();
    };

    const requestRefresh = (options?: { forceSecondaryPoll?: boolean }) => {
      if (cancelled) return;
      if (!isMainnetEnvironment()) {
        clearEpoch += 1;
        needsHydrate = true;
        pendingRefresh = false;
        pendingForceSecondary = false;
        useRewardsStore.getState().resetMemory();
        if (bootstrapReady) {
          void rewardsEngine.refresh(options);
        }
        return;
      }
      if (!bootstrapReady) {
        pendingRefresh = true;
        pendingForceSecondary ||= Boolean(options?.forceSecondaryPoll);
        return;
      }
      if (needsHydrationCycle()) {
        pendingRefresh = true;
        pendingForceSecondary ||= Boolean(options?.forceSecondaryPoll);
        drainPendingRefresh();
        return;
      }
      void rewardsEngine.refresh(options);
    };

    const unregisterRefreshCoordinator = registerRewardsRefreshCoordinator(requestRefresh);

    const bootstrap = async () => {
      const initialHydratePromise = !needsHydrate ? runHydrateStep() : null;
      const [{ useWalletStore }, { usePerpsStore }, { usePredictionsStore }] = await Promise.all([
        import('lib/store'),
        import('lib/perps/store'),
        import('lib/predictions/store')
      ]);
      if (cancelled) return;
      rewardsEngine.setRuntimeBridge({
        getWalletAccounts: () => useWalletStore.getState().accounts,
        getPerpsState: () => usePerpsStore.getState(),
        getPredictionsState: () => usePredictionsStore.getState()
      });
      if (initialHydratePromise) {
        await initialHydratePromise;
        if (cancelled) return;
      }
      await ensureHydrated();
      if (cancelled) return;

      if (!isMainnetEnvironment()) {
        clearEpoch += 1;
        needsHydrate = true;
        pendingRefresh = false;
        pendingForceSecondary = false;
        useRewardsStore.getState().resetMemory();
        bootstrapReady = true;
        return;
      }

      bootstrapReady = true;
      const force = pendingForceSecondary;
      pendingRefresh = false;
      pendingForceSecondary = false;
      if (!cancelled) {
        await rewardsEngine.refresh(force ? { forceSecondaryPoll: true } : undefined);
      }
    };
    void bootstrap();

    const txSub = liveQuery(() => rewardsEvidenceQuery().primaryKeys()).subscribe({
      next: () => requestRefresh(),
      error: err => console.warn('[rewards] transaction subscription error', err)
    });

    const unsubConfig = subscribeBridgeConfig(() => {
      invalidateRewardsLifecycle({ preserveHydrate: true });
      requestRefresh();
    });

    // On clear/import while still mounted, clear RAM caches without permanently stopping the engine.
    const unsubClear = onStorageCleared(() => {
      clearEpoch += 1;
      needsHydrate = true;
      rewardsEngine.resetMemory();
      useRewardsStore.getState().resetMemory();
    });

    const pollInterval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        requestRefresh({ forceSecondaryPoll: true });
      }
    }, 60_000);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        requestRefresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      unregisterRefreshCoordinator();
      invalidateRewardsLifecycle();
      clearInterval(pollInterval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubConfig();
      unsubClear();
      txSub.unsubscribe();
      rewardsEngine.stop();
    };
  }, [accountKey]);

  return null;
}
