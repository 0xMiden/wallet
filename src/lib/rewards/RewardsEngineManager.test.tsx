import React from 'react';

import { render, waitFor } from '@testing-library/react';
import { liveQuery } from 'dexie';

import { useMidenContext } from 'lib/miden/front/client';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { onStorageCleared } from 'lib/storage-cleared';

import { rewardsEngine } from './engine';
import { RewardsEngineManager } from './RewardsEngineManager';
import * as rewardsStore from './store';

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
});
