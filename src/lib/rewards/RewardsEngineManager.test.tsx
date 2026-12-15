import React from 'react';

import { render, waitFor } from '@testing-library/react';
import { liveQuery } from 'dexie';

import { useMidenContext } from 'lib/miden/front/client';
import * as frontStorage from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { onStorageCleared } from 'lib/storage-cleared';

import { rewardsEngine } from './engine';
import { RewardsEngineManager } from './RewardsEngineManager';
import * as rewardsStore from './store';
import { REWARDS_PREFS_STORAGE_KEY } from './types';

const { useRewardsStore } = rewardsStore;

jest.mock('dexie', () => {
  const actual = jest.requireActual('dexie');
  return {
    ...actual,
    liveQuery: jest.fn(() => ({
      subscribe: jest.fn((observer: any) => {
        observer?.next?.([]);
        return { unsubscribe: jest.fn() };
      })
    }))
  };
});
jest.mock('lib/miden/front/client', () => ({
  useMidenContext: jest.fn(() => ({ accounts: [{ publicKey: 'acc1' }] }))
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getActiveOverride: jest.fn(() => null),
  getEffectiveNetworkName: jest.fn(() => 'mainnet'),
  hasCustomEndpointOverride: jest.fn(() => false)
}));
jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: jest.fn(() => ({
      anyOf: jest.fn(() => ({
        primaryKeys: jest.fn(async () => [])
      }))
    }))
  }
}));
jest.mock('lib/miden/front/storage', () => {
  const actual = jest.requireActual('lib/miden/front/storage');
  return {
    ...actual,
    fetchFromStorage: jest.fn((...args: unknown[]) => actual.fetchFromStorage(...args))
  };
});
jest.mock('lib/remote-config/runtime', () => ({
  subscribeBridgeConfig: jest.fn(() => jest.fn())
}));
jest.mock('lib/storage-cleared', () => ({
  onStorageCleared: jest.fn(() => jest.fn())
}));
jest.mock('./engine', () => ({
  rewardsEngine: {
    start: jest.fn(),
    stop: jest.fn(),
    setRuntimeBridge: jest.fn(),
    refresh: jest.fn(async () => {}),
    ingestPerpsSnapshot: jest.fn(),
    ingestPredictionsSnapshot: jest.fn(),
    claimQuest: jest.fn(),
    resetMemory: jest.fn()
  }
}));

describe('rewards/RewardsEngineManager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getEffectiveNetworkName).mockReturnValue('mainnet' as any);
    jest.spyOn(useRewardsStore.getState(), 'hydrate').mockResolvedValue(undefined);
    jest.spyOn(useRewardsStore.getState(), 'resetMemory').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('starts engine, hydrates store on Mainnet, subscribes cleanly, and resets RAM on clear without stopping engine', async () => {
    const unsubConfig = jest.fn();
    const clearCbs: Array<() => void> = [];
    jest.mocked(subscribeBridgeConfig).mockReturnValue(unsubConfig);
    jest.mocked(onStorageCleared).mockImplementation(cb => {
      clearCbs.push(cb);
      return jest.fn();
    });

    const { unmount } = render(<RewardsEngineManager />);
    expect(rewardsEngine.start).toHaveBeenCalledTimes(1);
    expect(liveQuery).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalled());

    jest.mocked(rewardsEngine.stop).mockClear();
    clearCbs.forEach(fn => fn());
    expect(rewardsEngine.resetMemory).toHaveBeenCalledTimes(1);
    expect(useRewardsStore.getState().resetMemory).toHaveBeenCalled();
    expect(rewardsEngine.stop).not.toHaveBeenCalled();

    unmount();
    expect(unsubConfig).toHaveBeenCalledTimes(1);
    expect(rewardsEngine.stop).toHaveBeenCalledTimes(1);
  });

  it('resets memory instead of hydrating on non-mainnet', async () => {
    jest.mocked(getEffectiveNetworkName).mockReturnValue('testnet' as any);
    render(<RewardsEngineManager />);
    await waitFor(() => expect(useRewardsStore.getState().resetMemory).toHaveBeenCalled());
    expect(useRewardsStore.getState().hydrate).not.toHaveBeenCalled();
  });

  it('stops engine and resets memory when accounts list is empty', () => {
    jest.mocked(useMidenContext).mockReturnValueOnce({ accounts: [] } as any);
    render(<RewardsEngineManager />);
    expect(rewardsEngine.stop).toHaveBeenCalledTimes(1);
    expect(useRewardsStore.getState().resetMemory).toHaveBeenCalledTimes(1);
  });

  it('forwards runtime bridge getters, handles liveQuery error, bridge config updates, and 60s poll interval', async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const observerError: Array<(err: unknown) => void> = [];
    jest.mocked(liveQuery).mockImplementationOnce(
      (_querier: any) =>
        ({
          subscribe: (observer: any) => {
            observerError.push(observer.error);
            return { unsubscribe: jest.fn() };
          }
        }) as any
    );

    const configCbs: Array<() => void> = [];
    jest.mocked(subscribeBridgeConfig).mockImplementation(cb => {
      configCbs.push(cb);
      return jest.fn();
    });

    const { unmount } = render(<RewardsEngineManager />);
    await waitFor(() => expect(rewardsEngine.setRuntimeBridge).toHaveBeenCalled());

    const bridgeArg = jest.mocked(rewardsEngine.setRuntimeBridge).mock.calls.at(-1)?.[0];
    expect(Array.isArray(bridgeArg?.getWalletAccounts())).toBe(true);
    expect(bridgeArg?.getPerpsState()).not.toBeNull();
    expect(bridgeArg?.getPredictionsState()).not.toBeNull();

    // Execute Dexie liveQuery querier + error handler
    const querierFn = jest.mocked(liveQuery).mock.calls[0]?.[0];
    await querierFn?.();
    observerError.forEach(fn => fn(new Error('dexie transient')));
    expect(warnSpy).toHaveBeenCalled();

    // Config change triggers refresh
    jest.mocked(rewardsEngine.refresh).mockClear();
    configCbs.forEach(cb => cb());
    expect(rewardsEngine.refresh).toHaveBeenCalled();

    // 60s poll interval triggers forceSecondaryPoll: true only while tab is visible
    jest.advanceTimersByTime(60_000);
    expect(rewardsEngine.refresh).toHaveBeenCalledWith({ forceSecondaryPoll: true });

    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      jest.mocked(rewardsEngine.refresh).mockClear();
      jest.advanceTimersByTime(60_000);
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      document.dispatchEvent(new Event('visibilitychange'));
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1);
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as any).visibilityState;
    }

    unmount();
    warnSpy.mockRestore();
    jest.useRealTimers();
  });

  it('advances rewards lifecycle generation on bridge config change and unmount', async () => {
    const getGen = (rewardsStore as { getRewardsLifecycleGeneration?: () => number }).getRewardsLifecycleGeneration;
    expect(typeof getGen).toBe('function');

    let configListener: (() => void) | undefined;
    jest.mocked(subscribeBridgeConfig).mockImplementation(cb => {
      configListener = cb;
      return jest.fn();
    });
    jest.mocked(useMidenContext).mockReturnValue({
      accounts: [{ publicKey: 'acc1', isPublic: false }]
    } as any);
    jest.mocked(getEffectiveNetworkName).mockReturnValue('mainnet' as any);

    const { unmount } = render(<RewardsEngineManager />);
    await waitFor(() => expect(rewardsEngine.start).toHaveBeenCalled());

    const genBeforeConfig = getGen!();
    configListener?.();
    const genAfterConfig = getGen!();
    expect(genAfterConfig).toBeGreaterThan(genBeforeConfig);

    unmount();
    expect(getGen!()).toBeGreaterThan(genAfterConfig);
  });

  it('advances the rewards lifecycle on destructive reset and leaves the engine started', async () => {
    const clearCbs: Array<() => void> = [];
    jest.mocked(onStorageCleared).mockImplementation(cb => {
      clearCbs.push(cb);
      return jest.fn();
    });
    const getGen = (rewardsStore as { getRewardsLifecycleGeneration?: () => number }).getRewardsLifecycleGeneration!;
    const invalidate = (rewardsStore as { invalidateRewardsLifecycle?: () => number }).invalidateRewardsLifecycle!;
    const { unmount } = render(<RewardsEngineManager />);
    await waitFor(() => expect(rewardsEngine.start).toHaveBeenCalled());
    const before = getGen();
    jest.mocked(rewardsEngine.stop).mockClear();
    jest.spyOn(useRewardsStore.getState(), 'resetMemory').mockImplementation(() => {
      invalidate();
    });
    clearCbs.forEach(fn => fn());
    expect(getGen()).toBeGreaterThan(before);
    expect(rewardsEngine.resetMemory).toHaveBeenCalled();
    expect(rewardsEngine.stop).not.toHaveBeenCalled();
    unmount();
    expect(getGen()).toBeGreaterThan(before + 1);
  });

  it('preserves persisted prefs and defers refresh across concurrent bridge config updates during bootstrap', async () => {
    const actualStorage = jest.requireActual<typeof frontStorage>('lib/miden/front/storage');
    jest.mocked(useRewardsStore.getState().hydrate).mockRestore();
    jest.mocked(useRewardsStore.getState().resetMemory).mockRestore();
    useRewardsStore.getState().resetMemory();

    let resolvePrefs!: (val: unknown) => void;
    jest.mocked(frontStorage.fetchFromStorage).mockImplementation((key: string) => {
      if (key === REWARDS_PREFS_STORAGE_KEY) {
        return new Promise(resolve => {
          resolvePrefs = resolve;
        });
      }
      return Promise.resolve(null);
    });

    const prevRefreshImpl = jest.mocked(rewardsEngine.refresh).getMockImplementation();
    jest.mocked(rewardsEngine.refresh).mockImplementation(async () => {
      useRewardsStore.getState().applySnapshot({
        state: {
          version: 1,
          seasonId: 'season-1',
          totalPoints: 100,
          volumePoints: 100,
          questPoints: 0,
          bonusPoints: 0,
          tierId: 'starter',
          feeTierId: 'starter',
          streak: { currentWeeks: 0, longestWeeks: 0, qualifiedWeeks: [] },
          updatedAt: 1,
          highWaterNowMs: 1,
          estimatedFeesSavedUsd: 0,
          claimedQuestKeys: {},
          notifiedKeys: []
        } as never,
        receipts: [],
        quests: [],
        pending: [],
        archives: [],
        eligibility: { isMainnet: true, eligible: true, tier: 'full' } as never
      });
    });

    const getGen = rewardsStore.getRewardsLifecycleGeneration;
    let configListener: (() => void) | undefined;
    jest.mocked(subscribeBridgeConfig).mockImplementation(cb => {
      configListener = cb;
      // Simulate bridge config notification landing during startup imports before setRuntimeBridge runs.
      cb();
      return jest.fn();
    });

    try {
      const { unmount } = render(<RewardsEngineManager />);
      await waitFor(() => expect(resolvePrefs).toBeDefined());
      const genAfterStartupConfig = getGen();
      expect(genAfterStartupConfig).toBeGreaterThan(0);

      // Fire a second bridge config update while hydrate() is still suspended on storage.
      configListener?.();
      expect(getGen()).toBeGreaterThan(genAfterStartupConfig);

      resolvePrefs({ notificationsEnabled: false });
      await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalled());
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);
      unmount();
    } finally {
      jest
        .mocked(frontStorage.fetchFromStorage)
        .mockImplementation((...args: [string]) => actualStorage.fetchFromStorage(...args));
      if (prevRefreshImpl) jest.mocked(rewardsEngine.refresh).mockImplementation(prevRefreshImpl);
      else jest.mocked(rewardsEngine.refresh).mockResolvedValue(undefined);
      useRewardsStore.setState({ ...useRewardsStore.getState(), prefs: { ...rewardsStore.DEFAULT_REWARDS_PREFS } });
    }
  });

  it('resets and re-hydrates across import-time and post-bootstrap Mainnet flips and coalesces post-clear refreshes', async () => {
    const actualStorage = jest.requireActual<typeof frontStorage>('lib/miden/front/storage');
    jest.mocked(useRewardsStore.getState().hydrate).mockRestore();
    jest.mocked(useRewardsStore.getState().resetMemory).mockRestore();
    useRewardsStore.getState().resetMemory();

    let storedNotificationsEnabled = false;
    const pendingPrefResolvers: Array<(val: unknown) => void> = [];
    jest.mocked(frontStorage.fetchFromStorage).mockImplementation((key: string) => {
      if (key === REWARDS_PREFS_STORAGE_KEY) {
        return new Promise(resolve => {
          pendingPrefResolvers.push(resolve);
        });
      }
      return Promise.resolve(null);
    });

    let currentNet = 'mainnet';
    jest.mocked(getEffectiveNetworkName).mockImplementation(() => currentNet as any);

    const txObservers: Array<{ next?: (rows: any[]) => void }> = [];
    jest.mocked(liveQuery).mockImplementation(
      () =>
        ({
          subscribe: (observer: any) => {
            txObservers.push(observer);
            return { unsubscribe: jest.fn() };
          }
        }) as any
    );

    const configCbs: Array<() => void> = [];
    jest.mocked(subscribeBridgeConfig).mockImplementation(cb => {
      configCbs.push(cb);
      return jest.fn();
    });

    const clearCbs: Array<() => void> = [];
    jest.mocked(onStorageCleared).mockImplementation(cb => {
      clearCbs.push(cb);
      return jest.fn();
    });

    const resetSpy = jest.spyOn(useRewardsStore.getState(), 'resetMemory');

    try {
      const { unmount } = render(<RewardsEngineManager />);
      await waitFor(() => expect(pendingPrefResolvers.length).toBeGreaterThanOrEqual(1));

      // Across-import flip: Mainnet -> Testnet -> Mainnet while initial hydrate/imports are pending.
      currentNet = 'testnet';
      configCbs.forEach(cb => cb());
      expect(resetSpy).toHaveBeenCalled();

      storedNotificationsEnabled = true;
      currentNet = 'mainnet';
      configCbs.forEach(cb => cb());

      // Resolve aborted initial hydrate read, then wait for and resolve post-import re-hydration read.
      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      await waitFor(() => expect(pendingPrefResolvers.length).toBeGreaterThanOrEqual(1));
      while (pendingPrefResolvers.length > 0) {
        pendingPrefResolvers.shift()!({ notificationsEnabled: storedNotificationsEnabled });
        await Promise.resolve();
      }
      await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalled());
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(true);

      // Post-bootstrap clear + concurrent listeners must serialize behind one hydrate before refresh.
      jest.mocked(rewardsEngine.refresh).mockClear();
      storedNotificationsEnabled = false;
      clearCbs.forEach(cb => cb());
      txObservers.forEach(obs => obs.next?.([]));
      document.dispatchEvent(new Event('visibilitychange'));
      configCbs.forEach(cb => cb());

      await waitFor(() => expect(pendingPrefResolvers.length).toBe(1));
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      // Firing onStorageCleared again mid-hydrate forces re-hydration before refresh runs.
      storedNotificationsEnabled = true;
      clearCbs.forEach(cb => cb());
      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      await waitFor(() => expect(pendingPrefResolvers.length).toBe(1));
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      pendingPrefResolvers.shift()!({ notificationsEnabled: storedNotificationsEnabled });
      await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1));
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(true);

      // Post-bootstrap Mainnet -> Testnet -> Mainnet flip resets memory and re-hydrates on return.
      jest.mocked(rewardsEngine.refresh).mockClear();
      resetSpy.mockClear();
      currentNet = 'testnet';
      configCbs.forEach(cb => cb());
      expect(resetSpy).toHaveBeenCalledTimes(1);

      storedNotificationsEnabled = false;
      currentNet = 'mainnet';
      configCbs.forEach(cb => cb());
      await waitFor(() => expect(pendingPrefResolvers.length).toBe(1));
      pendingPrefResolvers.shift()!({ notificationsEnabled: storedNotificationsEnabled });
      await waitFor(() => expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false));
      await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalled());

      unmount();
    } finally {
      jest
        .mocked(frontStorage.fetchFromStorage)
        .mockImplementation((...args: [string]) => actualStorage.fetchFromStorage(...args));
      useRewardsStore.setState({ ...useRewardsStore.getState(), prefs: { ...rewardsStore.DEFAULT_REWARDS_PREFS } });
    }
  });

  it('routes pollInterval forceSecondaryPoll through requestRefresh and unregisters coordinator on unmount', async () => {
    const actualStorage = jest.requireActual<typeof frontStorage>('lib/miden/front/storage');
    jest.mocked(useRewardsStore.getState().hydrate).mockRestore();
    jest.mocked(useRewardsStore.getState().resetMemory).mockRestore();
    useRewardsStore.getState().resetMemory();

    const pendingPrefResolvers: Array<(val: unknown) => void> = [];
    jest.mocked(frontStorage.fetchFromStorage).mockImplementation((key: string) => {
      if (key === REWARDS_PREFS_STORAGE_KEY) {
        return new Promise(resolve => {
          pendingPrefResolvers.push(resolve);
        });
      }
      return Promise.resolve(null);
    });

    const clearCbs: Array<() => void> = [];
    jest.mocked(onStorageCleared).mockImplementation(cb => {
      clearCbs.push(cb);
      return jest.fn();
    });

    jest.useFakeTimers();
    try {
      const { unmount } = render(<RewardsEngineManager />);
      for (let i = 0; i < 10 && pendingPrefResolvers.length === 0; i++) {
        await Promise.resolve();
      }
      expect(pendingPrefResolvers).toHaveLength(1);
      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      for (let i = 0; i < 15; i++) {
        await Promise.resolve();
      }
      expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1);

      jest.mocked(rewardsEngine.refresh).mockClear();
      expect(rewardsStore.dispatchRewardsRefresh()).toBe(true);
      expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1);

      jest.mocked(rewardsEngine.refresh).mockClear();
      clearCbs.forEach(cb => cb());
      expect(document.visibilityState).toBe('visible');
      jest.advanceTimersByTime(60_000);
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      for (let i = 0; i < 10 && pendingPrefResolvers.length === 0; i++) {
        await Promise.resolve();
      }
      expect(pendingPrefResolvers).toHaveLength(1);
      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      for (let i = 0; i < 15; i++) {
        await Promise.resolve();
      }
      expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1);
      expect(rewardsEngine.refresh).toHaveBeenCalledWith({ forceSecondaryPoll: true });
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      unmount();
      jest.mocked(rewardsEngine.refresh).mockClear();
      expect(rewardsStore.dispatchRewardsRefresh()).toBe(false);
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      jest
        .mocked(frontStorage.fetchFromStorage)
        .mockImplementation((...args: [string]) => actualStorage.fetchFromStorage(...args));
      useRewardsStore.setState({ ...useRewardsStore.getState(), prefs: { ...rewardsStore.DEFAULT_REWARDS_PREFS } });
    }
  });

  it('re-hydrates before refreshing when non-clear invalidateRewardsLifecycle fires during bootstrap, drain, or idle', async () => {
    const actualStorage = jest.requireActual<typeof frontStorage>('lib/miden/front/storage');
    jest.mocked(useRewardsStore.getState().hydrate).mockRestore();
    jest.mocked(useRewardsStore.getState().resetMemory).mockRestore();
    useRewardsStore.getState().resetMemory();

    const pendingPrefResolvers: Array<(val: unknown) => void> = [];
    jest.mocked(frontStorage.fetchFromStorage).mockImplementation((key: string) => {
      if (key === REWARDS_PREFS_STORAGE_KEY) {
        return new Promise(resolve => {
          pendingPrefResolvers.push(resolve);
        });
      }
      return Promise.resolve(null);
    });

    const txObservers: Array<{ next?: (rows: any[]) => void }> = [];
    jest.mocked(liveQuery).mockImplementation(
      () =>
        ({
          subscribe: (observer: any) => {
            txObservers.push(observer);
            return { unsubscribe: jest.fn() };
          }
        }) as any
    );

    try {
      const { unmount } = render(<RewardsEngineManager />);
      await waitFor(() => expect(pendingPrefResolvers).toHaveLength(1));

      // 1. Mid-bootstrap full invalidation aborts initial hydrate(); bootstrap must re-hydrate before refresh.
      rewardsStore.invalidateRewardsLifecycle();
      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      await waitFor(() => expect(pendingPrefResolvers).toHaveLength(1));
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1));
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      // 2. Post-bootstrap idle invalidation marks hydration stale for the next refresh.
      jest.mocked(rewardsEngine.refresh).mockClear();
      rewardsStore.invalidateRewardsLifecycle();
      txObservers.forEach(obs => obs.next?.([]));
      await waitFor(() => expect(pendingPrefResolvers).toHaveLength(1));
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      // 3. Mid-drain invalidation forces another hydrate pass before drainPendingRefresh calls refresh.
      rewardsStore.invalidateRewardsLifecycle();
      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      await waitFor(() => expect(pendingPrefResolvers).toHaveLength(1));
      expect(rewardsEngine.refresh).not.toHaveBeenCalled();

      pendingPrefResolvers.shift()!({ notificationsEnabled: false });
      await waitFor(() => expect(rewardsEngine.refresh).toHaveBeenCalledTimes(1));
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      unmount();
    } finally {
      jest
        .mocked(frontStorage.fetchFromStorage)
        .mockImplementation((...args: [string]) => actualStorage.fetchFromStorage(...args));
      useRewardsStore.setState({ ...useRewardsStore.getState(), prefs: { ...rewardsStore.DEFAULT_REWARDS_PREFS } });
    }
  });
});
