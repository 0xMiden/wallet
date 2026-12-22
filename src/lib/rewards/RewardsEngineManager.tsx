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
import { invalidateRewardsLifecycle, useRewardsStore } from './store';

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

    const bootstrap = async () => {
      const eligible = isMainnetEnvironment();
      const hydratePromise = eligible ? useRewardsStore.getState().hydrate() : null;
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
      if (hydratePromise) {
        await hydratePromise;
        if (!cancelled) await rewardsEngine.refresh();
      } else {
        useRewardsStore.getState().resetMemory();
      }
    };
    void bootstrap();

    const txSub = liveQuery(() => rewardsEvidenceQuery().primaryKeys()).subscribe({
      next: () => void rewardsEngine.refresh(),
      error: err => console.warn('[rewards] transaction subscription error', err)
    });

    const unsubConfig = subscribeBridgeConfig(() => {
      invalidateRewardsLifecycle();
      void rewardsEngine.refresh();
    });

    // On clear/import while still mounted, clear RAM caches without permanently stopping the engine.
    const unsubClear = onStorageCleared(() => {
      rewardsEngine.resetMemory();
      useRewardsStore.getState().resetMemory();
    });

    const pollInterval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void rewardsEngine.refresh({ forceSecondaryPoll: true });
      }
    }, 60_000);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void rewardsEngine.refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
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
