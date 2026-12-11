import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { clearEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { getPerpsLockEpoch, usePerpsStore } from 'lib/perps/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  fetchBurnerAccountSnapshot,
  isMissingEvmKeyError,
  refreshPerpsBurnerSnapshots,
  resetFetchUserRoleRateLimiterForTests,
  runTrackedPerpsTransfer,
  syncActivePerpsTransfers,
  usePerpsExposureBootstrap
} from './use-perps-exposure-bootstrap';

const B0 = '0x1111111111111111111111111111111111111111' as Address;
const B2_ADDR = '0x2222222222222222222222222222222222222222' as Address;

const mockPerpsListBurners = jest.fn();
const mockFetchClearinghouseState = jest.fn();
const mockFetchSpotClearinghouseState = jest.fn();
const mockFetchFrontendOpenOrders = jest.fn();
const mockFetchUserRole = jest.fn();
const mockStorageGet = jest.fn();
let mockDexieTransfers: Array<Record<string, unknown>> = [];
let dexieToArrayDelay: (() => Promise<void>) | null = null;

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    filter: (fn: (row: Record<string, unknown>) => boolean) => ({
      toArray: async () => {
        if (dexieToArrayDelay) {
          await dexieToArrayDelay();
        }
        return mockDexieTransfers.filter(fn);
      }
    })
  }
}));

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({
    perpsListBurners: (...args: unknown[]) => mockPerpsListBurners(...args)
  })
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: () => ({
    fetchClearinghouseState: (...args: unknown[]) => mockFetchClearinghouseState(...args),
    fetchSpotClearinghouseState: (...args: unknown[]) => mockFetchSpotClearinghouseState(...args),
    fetchFrontendOpenOrders: (...args: unknown[]) => mockFetchFrontendOpenOrders(...args),
    fetchUserRole: (...args: unknown[]) => mockFetchUserRole(...args)
  })
}));

jest.mock('lib/miden/back/safe-storage', () => ({
  ...jest.requireActual<typeof import('lib/miden/back/safe-storage')>('lib/miden/back/safe-storage'),
  readVaultMarkerFingerprint: jest.fn().mockResolvedValue('synthetic-exposure-vault-fingerprint')
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (...args: unknown[]) => mockStorageGet(...args),
    set: jest.fn(),
    remove: jest.fn()
  })
}));

const readySnapshot = (withPerps = true): BridgeConfigSnapshot => ({
  status: 'ready',
  network: 'testnet',
  config: (withPerps
    ? {
        perps: {
          apiUrl: 'https://api.hyperliquid-testnet.xyz',
          wsBaseUrl: 'wss://api.hyperliquid-testnet.xyz/ws'
        }
      }
    : {}) as BridgeConfigSnapshot['config'],
  derived: null,
  lastFetch: null
});

describe('usePerpsExposureBootstrap', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDexieTransfers = [];
    dexieToArrayDelay = null;
    resetFetchUserRoleRateLimiterForTests();
    mockPerpsListBurners.mockReset();
    mockFetchClearinghouseState.mockReset();
    mockFetchSpotClearinghouseState.mockReset();
    mockFetchFrontendOpenOrders.mockReset();
    mockFetchUserRole.mockReset();
    mockStorageGet.mockReset();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-1' } as never });
    usePerpsStore.getState().resetPrefs();
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.setState({
      loaded: false,
      exposureHydrated: false,
      hydratedAccountPublicKey: null,
      hydratedApiUrl: null,
      burners: [],
      burnerSnapshots: {},
      hasActiveTransfers: false,
      hasAnyExposure: false,
      totalExposureUsd: 0,
      acceptedTermsVersion: undefined,
      hasRestoredBurners: false,
      exposureChecking: true
    });
  });

  it('skips Vault and HyperCore calls when acceptedTermsVersion is unset', async () => {
    mockStorageGet.mockResolvedValue({});
    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));

    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockFetchClearinghouseState).not.toHaveBeenCalled();
  });

  it('rechecks exposure after an endpoint reset with the same wallet and Perps configuration', async () => {
    mockStorageGet.mockResolvedValue({});
    const snapshot = readySnapshot(true);
    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', snapshot));

    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    const previousLockEpoch = getPerpsLockEpoch();
    await act(async () => {
      await clearEndpointOverride();
    });

    expect(getPerpsLockEpoch()).toBeGreaterThan(previousLockEpoch);
    await waitFor(() => {
      expect(usePerpsStore.getState()).toMatchObject({
        exposureChecking: false,
        hydratedAccountPublicKey: 'miden-acc-1'
      });
    });
  });

  it('hydrates burners and sets hasAnyExposure when acceptedTermsVersion is set', async () => {
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    mockPerpsListBurners.mockResolvedValue([{ index: 0, address: B0, alias: 'Trading 1', createdAt: 1 }]);
    mockFetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '250.0', totalNtlPos: '100', totalRawUsd: '250', totalMarginUsed: '25' },
      crossMarginSummary: { accountValue: '250.0', totalNtlPos: '100', totalRawUsd: '250', totalMarginUsed: '25' },
      crossMaintenanceMarginUsed: '5',
      withdrawable: '225.0',
      assetPositions: [],
      time: 1_700_000_000_000
    });
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('user');

    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));

    await waitFor(() => {
      expect(usePerpsStore.getState().loaded).toBe(true);
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    expect(mockPerpsListBurners).toHaveBeenCalledWith('miden-acc-1');
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    expect(usePerpsStore.getState().totalExposureUsd).toBe(250);
  });

  it('recovers opted-in Perps exposure after the first preferences read fails', async () => {
    mockStorageGet.mockRejectedValueOnce(new Error('preferences temporarily unavailable')).mockResolvedValue({
      perps_prefs_v1: { acceptedTermsVersion: '1' }
    });
    mockPerpsListBurners.mockResolvedValue([{ index: 0, address: B0, alias: 'Trading 1', createdAt: 1 }]);
    mockFetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '250', totalNtlPos: '100', totalRawUsd: '250', totalMarginUsed: '25' },
      crossMarginSummary: { accountValue: '250', totalNtlPos: '100', totalRawUsd: '250', totalMarginUsed: '25' },
      crossMaintenanceMarginUsed: '5',
      withdrawable: '225',
      assetPositions: [],
      time: 1_700_000_000_000
    });
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);

    jest.useFakeTimers();
    try {
      renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockStorageGet).toHaveBeenCalledTimes(1);
      expect(mockPerpsListBurners).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(2000);
      });

      expect(usePerpsStore.getState()).toMatchObject({ exposureHydrated: true, hasAnyExposure: true });
      expect(mockPerpsListBurners).toHaveBeenCalledWith('miden-acc-1');
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears exposureChecking immediately when perpsConfig is absent', () => {
    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(false)));
    expect(usePerpsStore.getState().exposureChecking).toBe(false);
    expect(mockStorageGet).not.toHaveBeenCalled();
  });

  it('re-hydrates without leaking exposure when accountPublicKey switches while store.loaded is true', async () => {
    const B1 = '0x2222222222222222222222222222222222222222' as Address;
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    let releaseAcc2Burners!: (
      list: Array<{ index: number; address: Address; alias: string; createdAt: number }>
    ) => void;
    mockPerpsListBurners.mockImplementation(async (acc: string) => {
      if (acc === 'miden-acc-1') {
        return [{ index: 0, address: B0, alias: 'A', createdAt: 1 }];
      }
      return new Promise(resolve => {
        releaseAcc2Burners = resolve;
      });
    });
    mockFetchClearinghouseState.mockImplementation(async (addr: Address) => ({
      marginSummary: {
        accountValue: addr === B0 ? '250.0' : '0',
        totalNtlPos: '0',
        totalRawUsd: '0',
        totalMarginUsed: '0'
      },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1_700_000_000_000
    }));
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('user');

    const snap = readySnapshot(true);
    const { rerender } = renderHook(({ acc }) => usePerpsExposureBootstrap(true, acc, snap), {
      initialProps: { acc: 'miden-acc-1' }
    });

    await waitFor(() => {
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    });

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-2' } as never });
    rerender({ acc: 'miden-acc-2' });

    // Previous account state resets immediately before Account B finishes loading.
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    await waitFor(() => {
      expect(typeof releaseAcc2Burners).toBe('function');
    });
    releaseAcc2Burners([{ index: 0, address: B1, alias: 'B', createdAt: 2 }]);

    await waitFor(() => {
      expect(mockPerpsListBurners).toHaveBeenCalledWith('miden-acc-2');
      expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('miden-acc-2');
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B1);
      expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
    });
  });

  it('discards stale mid-flight hydration responses when accountPublicKey switches before completion', async () => {
    const B1 = '0x2222222222222222222222222222222222222222' as Address;
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    mockPerpsListBurners.mockImplementation(async (acc: string) =>
      acc === 'miden-acc-1'
        ? [{ index: 0, address: B0, alias: 'A', createdAt: 1 }]
        : [{ index: 0, address: B1, alias: 'B', createdAt: 2 }]
    );

    let resolveAcc1Clearinghouse!: (value: unknown) => void;
    mockFetchClearinghouseState.mockImplementation(
      (addr: Address) =>
        new Promise(resolve => {
          if (addr === B0) {
            resolveAcc1Clearinghouse = resolve;
            return;
          }
          resolve({
            marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
            crossMaintenanceMarginUsed: '0',
            withdrawable: '0',
            assetPositions: [],
            time: 1_700_000_000_000
          });
        })
    );
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('user');

    const snap = readySnapshot(true);
    const { rerender } = renderHook(({ acc }) => usePerpsExposureBootstrap(true, acc, snap), {
      initialProps: { acc: 'miden-acc-1' }
    });

    await waitFor(() => {
      expect(typeof resolveAcc1Clearinghouse).toBe('function');
    });

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-2' } as never });
    rerender({ acc: 'miden-acc-2' });

    await waitFor(() => {
      expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('miden-acc-2');
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B1);
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });

    resolveAcc1Clearinghouse({
      marginSummary: { accountValue: '250.0', totalNtlPos: '100', totalRawUsd: '250', totalMarginUsed: '25' },
      crossMarginSummary: { accountValue: '250.0', totalNtlPos: '100', totalRawUsd: '250', totalMarginUsed: '25' },
      crossMaintenanceMarginUsed: '5',
      withdrawable: '225.0',
      assetPositions: [],
      time: 1_700_000_000_000
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B1);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    // Covers concurrent store loaded for another account during hydratePrefs and store-level account flip without unmount.
    let resolveDelayedCh!: (v: unknown) => void;
    mockStorageGet.mockImplementationOnce(async () => {
      usePerpsStore.setState({ loaded: true, hydratedAccountPublicKey: 'other-acc' });
      return {
        perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
      };
    });
    mockPerpsListBurners.mockResolvedValueOnce([{ index: 0, address: B0, alias: 'A', createdAt: 1 }]);
    mockFetchClearinghouseState.mockImplementationOnce(
      () =>
        new Promise(r => {
          resolveDelayedCh = r;
        })
    );

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-3' } as never });
    rerender({ acc: 'miden-acc-3' });
    await waitFor(() => {
      expect(typeof resolveDelayedCh).toBe('function');
    });
    usePerpsStore.getState().setHydratedAccountPublicKey('miden-acc-other');
    resolveDelayedCh({
      marginSummary: { accountValue: '500.0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1_700_000_000_000
    });
    await new Promise(r => setTimeout(r, 20));
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).not.toBe('500.0');
  });

  it('re-hydrates on apiUrl change for the same account, skips synthetic $0 on /info failure with bounded retry, and limits fetchUserRole', async () => {
    const B1 = '0x2222222222222222222222222222222222222222' as Address;
    const B2 = '0x3333333333333333333333333333333333333333' as Address;
    const B3 = '0x4444444444444444444444444444444444444444' as Address;
    const B4 = '0x5555555555555555555555555555555555555555' as Address;

    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    mockPerpsListBurners.mockResolvedValue([
      { index: 0, address: B0, alias: 'PerpFunded', createdAt: 1 },
      { index: 1, address: B1, alias: 'SpotFunded', createdAt: 2 },
      { index: 2, address: B2, alias: 'Empty1', createdAt: 3 },
      { index: 3, address: B3, alias: 'Empty2', createdAt: 4 },
      { index: 4, address: B4, alias: 'Empty3', createdAt: 5 }
    ]);

    jest.useFakeTimers();
    let failAllInfo = true;
    let isMainnet = false;

    mockFetchClearinghouseState.mockImplementation(async (addr: Address) => {
      if (failAllInfo) throw new Error('upstream 503');
      return {
        marginSummary: {
          accountValue: !isMainnet && addr === B0 ? '250.0' : '0',
          totalNtlPos: '0',
          totalRawUsd: '0',
          totalMarginUsed: '0'
        },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: !isMainnet && addr === B0 ? '250.0' : '0',
        assetPositions: [],
        time: 1_700_000_000_000
      };
    });
    mockFetchSpotClearinghouseState.mockImplementation(async (addr: Address) => {
      if (failAllInfo) throw new Error('upstream 503');
      return {
        balances: !isMainnet && addr === B1 ? [{ coin: 'USDC', token: 0, total: '12.5', hold: '0' }] : []
      };
    });
    mockFetchFrontendOpenOrders.mockImplementation(async () => {
      if (failAllInfo) throw new Error('upstream 503');
      return [];
    });
    mockFetchUserRole.mockResolvedValue('missing');

    try {
      const { rerender } = renderHook(({ snap }) => usePerpsExposureBootstrap(true, 'miden-acc-1', snap), {
        initialProps: { snap: readySnapshot(true) }
      });

      // Transient outage pass must NOT commit synthetic $0 snapshots and must keep exposureChecking=true during pending backoff.
      await waitFor(() => {
        expect(mockFetchClearinghouseState).toHaveBeenCalledTimes(5);
      });
      expect(usePerpsStore.getState().exposureChecking).toBe(true);
      expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
      expect(usePerpsStore.getState().exposureHydrated).toBe(false);
      expect(mockFetchUserRole).not.toHaveBeenCalled();

      // Bounded backoff retry recovers once /info responds; Weight-4 funded B0 & B1 bypass fetchUserRole,
      // and empty B2..B4 trigger at most 2 fetchUserRole calls within 15s.
      failAllInfo = false;
      jest.advanceTimersByTime(10_000);

      await waitFor(() => {
        expect(usePerpsStore.getState().exposureHydrated).toBe(true);
        expect(usePerpsStore.getState().exposureChecking).toBe(false);
        expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
      });
      expect(usePerpsStore.getState().burnerSnapshots[0]?.activated).toBe(true);
      expect(usePerpsStore.getState().burnerSnapshots[1]?.activated).toBe(true);
      expect(mockFetchUserRole).not.toHaveBeenCalledWith(B0);
      expect(mockFetchUserRole).not.toHaveBeenCalledWith(B1);
      expect(mockFetchUserRole.mock.calls.length).toBeLessThanOrEqual(2);

      // Switching apiUrl on the SAME accountPublicKey must reset stale testnet exposure and re-hydrate mainnet.
      isMainnet = true;
      mockFetchClearinghouseState.mockClear();
      const mainnetSnap: BridgeConfigSnapshot = {
        ...readySnapshot(true),
        network: 'mainnet',
        config: {
          perps: {
            apiUrl: 'https://api.hyperliquid.xyz',
            wsBaseUrl: 'wss://api.hyperliquid.xyz/ws'
          }
        } as BridgeConfigSnapshot['config']
      };
      rerender({ snap: mainnetSnap });

      await waitFor(() => {
        expect(mockFetchClearinghouseState).toHaveBeenCalled();
        expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
        expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('0');
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('caps bootstrap retries at 3 exponential-backoff attempts, cancels on unmount, and skips re-hydration when already hydrated for same apiUrl', async () => {
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    mockPerpsListBurners.mockRejectedValue(new Error('vault busy'));

    jest.useFakeTimers();
    try {
      const { unmount, rerender } = renderHook(({ acc }) => usePerpsExposureBootstrap(true, acc, readySnapshot(true)), {
        initialProps: { acc: 'miden-acc-1' }
      });

      // Initial attempt (1): exposureChecking stays true while retries remain pending.
      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
      });
      expect(usePerpsStore.getState().exposureChecking).toBe(true);

      // Retry 1 (2s), Retry 2 (4s), Retry 3 (8s) -> 4 total attempts, then bounded and exposureChecking drops to false.
      for (const delay of [2_000, 4_000, 8_000]) {
        await act(async () => {
          jest.advanceTimersByTime(delay);
          await Promise.resolve();
        });
      }
      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(4);
        expect(usePerpsStore.getState().exposureChecking).toBe(false);
      });

      await act(async () => {
        jest.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(4);

      // Unmount cancels pending retry timer cleanly.
      mockPerpsListBurners.mockClear();
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-2' } as never });
      rerender({ acc: 'miden-acc-2' });
      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
      });
      unmount();
      expect(jest.getTimerCount()).toBe(0);
      await act(async () => {
        jest.advanceTimersByTime(20_000);
        await Promise.resolve();
      });
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);

      // Early return when exposureHydrated matches (accountPublicKey, apiUrl).
      mockPerpsListBurners.mockClear();
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-3' } as never });
      usePerpsStore.getState().setHydratedAccountPublicKey('miden-acc-3', 'https://api.hyperliquid-testnet.xyz');
      usePerpsStore.getState().setExposureHydrated(true);
      const preferenceReads = mockStorageGet.mock.calls.length;
      renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-3', readySnapshot(true)));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(mockStorageGet).toHaveBeenCalledTimes(preferenceReads);
      expect(mockPerpsListBurners).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves prevSnapshot on partial /info rejection, skips synthetic $0 on unknown partial rejection, and enforces 15s fetchUserRole sliding window', async () => {
    const infoClient = {
      fetchClearinghouseState: mockFetchClearinghouseState,
      fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
      fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
      fetchUserRole: mockFetchUserRole
    } as unknown as Parameters<typeof fetchBurnerAccountSnapshot>[0];
    const burner = { index: 0, address: B0 };

    // Unknown burner + partial rejection must not commit synthetic $0.
    mockFetchClearinghouseState.mockResolvedValueOnce({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1
    });
    mockFetchSpotClearinghouseState.mockRejectedValueOnce(new Error('spot 503'));
    mockFetchFrontendOpenOrders.mockResolvedValueOnce([]);
    const unknownPartial = await fetchBurnerAccountSnapshot(infoClient, burner);
    expect(unknownPartial).toEqual({ snapshot: null, ok: false });

    // Existing prevSnapshot + partial rejection preserves rejected fields while updating fulfilled fields.
    const prior = {
      burnerIndex: 0,
      address: B0,
      userRole: 'user' as const,
      activated: true,
      accountValueUsd: '250.0',
      withdrawableUsd: '200.0',
      spotUsdcUsd: '10.0',
      clearinghouse: null,
      openOrders: [],
      updatedAt: 100
    };
    mockFetchClearinghouseState.mockRejectedValueOnce(new Error('ch 503'));
    mockFetchSpotClearinghouseState.mockResolvedValueOnce({
      balances: [{ coin: 'USDC', token: 0, total: '45.0', hold: '0' }]
    });
    mockFetchFrontendOpenOrders.mockResolvedValueOnce([]);
    const partialWithPrev = await fetchBurnerAccountSnapshot(infoClient, burner, prior);
    expect(partialWithPrev.ok).toBe(false);
    expect(partialWithPrev.snapshot?.accountValueUsd).toBe('250.0');
    expect(partialWithPrev.snapshot?.spotUsdcUsd).toBe('45.0');
    expect(partialWithPrev.snapshot?.activated).toBe(true);
    expect(mockFetchUserRole).not.toHaveBeenCalled();

    // Sliding window allows 2 $0 fetchUserRole calls per 15s and preserves prev userRole when throttled.
    jest.useFakeTimers();
    try {
      const zeroCh = {
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      };
      mockFetchClearinghouseState.mockResolvedValue(zeroCh);
      mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
      mockFetchFrontendOpenOrders.mockResolvedValue([]);
      mockFetchUserRole.mockResolvedValue('user');

      const r1 = await fetchBurnerAccountSnapshot(infoClient, burner);
      const r2 = await fetchBurnerAccountSnapshot(infoClient, burner);
      const r3 = await fetchBurnerAccountSnapshot(infoClient, burner);
      expect(r1.snapshot?.activated).toBe(true);
      expect(r2.snapshot?.activated).toBe(true);
      expect(r3.snapshot?.userRole).toBe('missing');
      expect(mockFetchUserRole).toHaveBeenCalledTimes(2);

      // After 15s window expires, fetchUserRole slot opens again.
      jest.advanceTimersByTime(15_000);
      mockFetchUserRole.mockRejectedValueOnce(new Error('role timeout'));
      const r4 = await fetchBurnerAccountSnapshot(infoClient, burner);
      expect(mockFetchUserRole).toHaveBeenCalledTimes(3);
      expect(r4.snapshot?.userRole).toBe('missing');
    } finally {
      jest.useRealTimers();
    }
  });

  it('recognizes spot exposure without inventing a USDC balance or looking up the user role', async () => {
    const infoClient = {
      fetchClearinghouseState: mockFetchClearinghouseState,
      fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
      fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
      fetchUserRole: mockFetchUserRole
    } as unknown as Parameters<typeof fetchBurnerAccountSnapshot>[0];
    mockFetchClearinghouseState.mockResolvedValueOnce(null);
    mockFetchSpotClearinghouseState.mockResolvedValueOnce({
      balances: [{ coin: 'ETH', token: 1, total: '1', hold: '0' }]
    });
    mockFetchFrontendOpenOrders.mockResolvedValueOnce([]);

    const result = await fetchBurnerAccountSnapshot(infoClient, { index: 0, address: B0 });
    expect(result).toMatchObject({
      ok: true,
      snapshot: { activated: true, userRole: 'user', spotUsdcUsd: '0', withdrawableUsd: '0' }
    });
    expect(mockFetchUserRole).not.toHaveBeenCalled();
  });

  it('preserves active-transfer state when the local transfer lookup fails', async () => {
    usePerpsStore.getState().setHasActiveTransfers(true);
    dexieToArrayDelay = async () => {
      throw new Error('Database unavailable');
    };

    await expect(syncActivePerpsTransfers('miden-acc-1')).resolves.toBeUndefined();
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
  });

  it('classifies a missing key only when the error actually describes one', () => {
    expect(isMissingEvmKeyError('EVM key not found')).toBe(true);
    expect(isMissingEvmKeyError({})).toBe(false);
  });

  it('retains previous spot funds and orders when their queries fail', async () => {
    const infoClient = {
      fetchClearinghouseState: mockFetchClearinghouseState,
      fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
      fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
      fetchUserRole: mockFetchUserRole
    } as unknown as Parameters<typeof fetchBurnerAccountSnapshot>[0];
    const prior = {
      burnerIndex: 0,
      address: B0,
      userRole: 'user' as const,
      activated: true,
      accountValueUsd: '0',
      withdrawableUsd: '0',
      spotUsdcUsd: '8',
      clearinghouse: null,
      openOrders: [{ coin: 'BTC', side: 'B' as const, limitPx: '100', sz: '1', oid: 1, timestamp: 1, origSz: '1' }],
      updatedAt: 100
    };
    mockFetchClearinghouseState.mockResolvedValueOnce(null);
    mockFetchSpotClearinghouseState.mockRejectedValueOnce(new Error('Spot unavailable'));
    mockFetchFrontendOpenOrders.mockRejectedValueOnce(new Error('Orders unavailable'));

    const result = await fetchBurnerAccountSnapshot(infoClient, { index: 0, address: B0 }, prior);
    expect(result).toMatchObject({
      ok: false,
      snapshot: { activated: true, spotUsdcUsd: '8', openOrders: prior.openOrders }
    });
    expect(mockFetchUserRole).not.toHaveBeenCalled();
  });

  it('marks hasActiveTransfers and hasAnyExposure true when non-terminal non-restored perpsTransfers exist despite $0 HyperCore balance', async () => {
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    mockPerpsListBurners.mockResolvedValue([{ index: 0, address: B0, alias: 'Trading 1', createdAt: 1 }]);
    mockFetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1
    });
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('missing');

    // Completed / restored / other-account rows do NOT count as active transfers.
    mockDexieTransfers = [
      { id: 't-done', accountId: 'miden-acc-1', status: 'completed', restoredFromBackup: false },
      { id: 't-restored', accountId: 'miden-acc-1', status: 'submitted', restoredFromBackup: true },
      { id: 't-other', accountId: 'miden-acc-other', status: 'pending', restoredFromBackup: false },
      { id: 't-active', accountId: 'miden-acc-1', status: 'submitted', restoredFromBackup: false }
    ];

    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));

    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
  });

  it.each([false, true])(
    'still reconciles and hydrates exposure with active transfers when the preference read rejects: %s',
    async readRejected => {
      usePerpsStore.getState().resetOnLock();
      if (readRejected) {
        mockStorageGet.mockRejectedValueOnce(new Error('preferences temporarily unavailable'));
      } else {
        mockStorageGet.mockResolvedValue({});
      }
      mockPerpsListBurners.mockResolvedValueOnce([{ index: 0, address: B0, alias: 'Trading 1', createdAt: 1 }]);
      mockFetchClearinghouseState.mockResolvedValue({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      });
      mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
      mockFetchFrontendOpenOrders.mockResolvedValue([]);
      mockFetchUserRole.mockResolvedValue('missing');
      mockDexieTransfers = [
        { id: 't-active', accountId: 'miden-acc-1', status: 'submitted', restoredFromBackup: false }
      ];

      renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));
      await waitFor(() => {
        expect(usePerpsStore.getState().exposureChecking).toBe(false);
      });
      expect(mockPerpsListBurners).toHaveBeenCalledWith('miden-acc-1');
      expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
      expect(usePerpsStore.getState().exposureHydrated).toBe(true);
    }
  );

  it('runTrackedPerpsTransfer syncs hasActiveTransfers on active submission and ambiguous pending errors', async () => {
    usePerpsStore.setState({ hydratedAccountPublicKey: 'miden-acc-1', hasActiveTransfers: false, burnerSnapshots: {} });
    mockDexieTransfers = [];

    await runTrackedPerpsTransfer('miden-acc-1', async () => ({ transfer: { status: 'submitted' as const } }));
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

    // Terminal result clears active transfers immediately.
    await runTrackedPerpsTransfer('miden-acc-1', async () => ({ transfer: { status: 'completed' as const } }));
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    // Ambiguous failure preserving a pending row in Dexie keeps hasActiveTransfers & hasAnyExposure true.
    mockDexieTransfers = [{ id: 'ambig-1', accountId: 'miden-acc-1', status: 'pending', restoredFromBackup: false }];
    await expect(
      runTrackedPerpsTransfer('miden-acc-1', async () => {
        throw new Error('network error');
      })
    ).rejects.toThrow('network error');
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

    // Definite failure without any non-terminal rows keeps hasActiveTransfers false.
    mockDexieTransfers = [{ id: 'fail-1', accountId: 'miden-acc-1', status: 'failed', restoredFromBackup: false }];
    await expect(
      runTrackedPerpsTransfer('miden-acc-1', async () => {
        throw new Error('rejected');
      })
    ).rejects.toThrow('rejected');
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
  });

  it('skips retry backoff immediately and sets burnerLoadError no-evm-key on permanent missing EVM key errors', async () => {
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    mockDexieTransfers = [{ id: 't-stale', accountId: 'miden-acc-1', status: 'submitted', restoredFromBackup: false }];
    mockPerpsListBurners.mockRejectedValue(new Error('Account has no EVM key'));

    jest.useFakeTimers();
    try {
      const { rerender } = renderHook(({ acc }) => usePerpsExposureBootstrap(true, acc, readySnapshot(true)), {
        initialProps: { acc: 'miden-acc-1' }
      });

      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
        expect(usePerpsStore.getState().exposureChecking).toBe(false);
      });
      expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');
      expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
      expect(jest.getTimerCount()).toBe(0);

      await act(async () => {
        jest.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);

      // 'EVM key not found' also bypasses backoff retries immediately.
      mockPerpsListBurners.mockClear();
      mockPerpsListBurners.mockRejectedValueOnce(new Error('EVM key not found'));
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-2' } as never });
      rerender({ acc: 'miden-acc-2' });

      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
        expect(usePerpsStore.getState().exposureChecking).toBe(false);
      });
      expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');
      expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('miden-acc-2');
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('hydrates restored Close-Only burners across locks/reloads when acceptedTermsVersion is unset and hasRestoredBurners is persisted', async () => {
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, hasRestoredBurners: true }
    });
    mockPerpsListBurners.mockResolvedValueOnce([
      { index: 0, address: B0, alias: 'Main', createdAt: 1 },
      { index: 2, address: B2_ADDR, alias: 'Trading 3', createdAt: 2 }
    ]);
    mockFetchClearinghouseState.mockImplementation(async (addr: Address) => ({
      marginSummary: {
        accountValue: addr === B2_ADDR ? '125.0' : '0',
        totalNtlPos: '0',
        totalRawUsd: '0',
        totalMarginUsed: '0'
      },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: addr === B2_ADDR ? '125.0' : '0',
      assetPositions: [],
      time: 1
    }));
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('missing');

    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));

    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    expect(mockPerpsListBurners).toHaveBeenCalledWith('miden-acc-1');
    expect(usePerpsStore.getState().hasRestoredBurners).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    expect(usePerpsStore.getState().burnerSnapshots[2]?.accountValueUsd).toBe('125.0');
  });

  it('keeps exposureChecking true while locked across unlock transitions, clears when unlocked with no account, and records skipped scope', async () => {
    usePerpsStore.getState().setExposureChecking(false);

    const { rerender, unmount } = renderHook(
      ({ ready, acc }: { ready: boolean; acc: string | undefined }) =>
        usePerpsExposureBootstrap(ready, acc, readySnapshot(true)),
      { initialProps: { ready: false, acc: 'miden-acc-1' as string | undefined } }
    );
    expect(usePerpsStore.getState().exposureChecking).toBe(true);

    // Flipping ready false -> true must preserve exposureChecking: true while bootstrap runs.
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    let releaseList!: () => void;
    mockPerpsListBurners.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseList = () => resolve([]);
        })
    );
    rerender({ ready: true, acc: 'miden-acc-1' });
    expect(usePerpsStore.getState().exposureChecking).toBe(true);
    await waitFor(() => {
      expect(typeof releaseList).toBe('function');
    });
    releaseList();
    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });

    // Unlocked with no active account clears exposureChecking to false cleanly.
    usePerpsStore.getState().setExposureChecking(true);
    rerender({ ready: true, acc: undefined });
    expect(usePerpsStore.getState().exposureChecking).toBe(false);

    // Unlocked account skipping bootstrap records (accountPublicKey, apiUrl) while leaving exposureHydrated false.
    mockStorageGet.mockResolvedValue({});
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-skip' } as never });
    usePerpsStore.setState({ acceptedTermsVersion: undefined, hasRestoredBurners: false });
    rerender({ ready: true, acc: 'miden-acc-skip' });
    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('miden-acc-skip');
    expect(usePerpsStore.getState().hydratedApiUrl).toBe('https://api.hyperliquid-testnet.xyz');
    expect(usePerpsStore.getState().exposureHydrated).toBe(false);
    unmount();
  });

  it('drops runTrackedPerpsTransfer and stale bootstrap writes after wallet lock or account switch (C-68)', async () => {
    // 1) runTrackedPerpsTransfer when wallet locks while execute() is in flight
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-1' } as never
    });
    let releaseTransfer!: (val: { transfer: { status: 'submitted' } }) => void;
    const lockRun = runTrackedPerpsTransfer(
      'miden-acc-1',
      () =>
        new Promise<{ transfer: { status: 'submitted' } }>(resolve => {
          releaseTransfer = resolve;
        })
    );
    await waitFor(() => {
      expect(typeof releaseTransfer).toBe('function');
    });
    useWalletStore.setState({ status: WalletStatus.Locked });
    releaseTransfer({ transfer: { status: 'submitted' } });
    await lockRun;
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    // 2) runTrackedPerpsTransfer error path after switching to miden-acc-2 (even before miden-acc-2 hydrates)
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-1' } as never
    });
    mockDexieTransfers = [{ id: 'tx-active', accountId: 'miden-acc-1', status: 'pending', restoredFromBackup: false }];
    let rejectTransfer!: (err: Error) => void;
    const switchErrRun = runTrackedPerpsTransfer(
      'miden-acc-1',
      () =>
        new Promise<{ transfer: { status: 'submitted' } }>((_, reject) => {
          rejectTransfer = reject;
        })
    );
    await waitFor(() => {
      expect(typeof rejectTransfer).toBe('function');
    });
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-2' } as never
    });
    rejectTransfer(new Error('network ambiguous'));
    await expect(switchErrRun).rejects.toThrow('network ambiguous');
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    // 3) In-flight bootstrap for miden-acc-1 resolves late after switching to no-evm-key miden-acc-2
    mockStorageGet.mockResolvedValue({
      perps_prefs_v1: { proMode: false, slippageBps: 50, builderFeeConsentedBps: 0, acceptedTermsVersion: '1' }
    });
    let releaseBurners1!: (val: Array<{ index: number; address: Address; alias: string; createdAt: number }>) => void;
    mockPerpsListBurners.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseBurners1 = resolve;
        })
    );
    mockPerpsListBurners.mockRejectedValueOnce(new Error('EVM key not found'));
    mockFetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '50.0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '50.0',
      assetPositions: [],
      time: 1
    });
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('missing');

    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-1' } as never
    });
    const { rerender, unmount } = renderHook(
      ({ acc }: { acc: string }) => usePerpsExposureBootstrap(true, acc, readySnapshot(true)),
      { initialProps: { acc: 'miden-acc-1' } }
    );
    await waitFor(() => {
      expect(typeof releaseBurners1).toBe('function');
    });

    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-2' } as never
    });
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-2' } as never });
    rerender({ acc: 'miden-acc-2' });
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');
    });
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('miden-acc-2');

    // Late resolution of miden-acc-1 must not clobber miden-acc-2's scope or burnerLoadError.
    releaseBurners1([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('miden-acc-2');
    expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');
    expect(usePerpsStore.getState().burners).toEqual([]);
    unmount();
  });

  it('drops stale lock-epoch callbacks even after unlocking back into the same account (C-68)', async () => {
    const chOk = {
      marginSummary: { accountValue: '75.0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '75.0',
      assetPositions: [],
      time: 1
    };
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-1' } as never
    });

    // 1) runTrackedPerpsTransfer: lock -> unlock back to same account across submitted, else-sync, and error branches.
    let releaseSubmitted!: (v: { transfer: { status: 'submitted' } }) => void;
    const pSubmitted = runTrackedPerpsTransfer(
      'miden-acc-1',
      () =>
        new Promise<{ transfer: { status: 'submitted' } }>(r => {
          releaseSubmitted = r;
        })
    );
    await waitFor(() => expect(typeof releaseSubmitted).toBe('function'));
    useWalletStore.setState({ status: WalletStatus.Locked });
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'miden-acc-1' } as never
    });
    releaseSubmitted({ transfer: { status: 'submitted' } });
    await pSubmitted;
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    mockDexieTransfers = [{ id: 'tx-c', accountId: 'miden-acc-1', status: 'pending', restoredFromBackup: false }];
    let releaseElse!: (v: { transfer: { status: 'completed' } }) => void;
    const pElse = runTrackedPerpsTransfer(
      'miden-acc-1',
      () =>
        new Promise<{ transfer: { status: 'completed' } }>(r => {
          releaseElse = r;
        })
    );
    await waitFor(() => expect(typeof releaseElse).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releaseElse({ transfer: { status: 'completed' } });
    await pElse;
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    let rejectErr!: (e: Error) => void;
    const pErr = runTrackedPerpsTransfer(
      'miden-acc-1',
      () =>
        new Promise<{ transfer: { status: 'completed' } }>((_, rej) => {
          rejectErr = rej;
        })
    );
    await waitFor(() => expect(typeof rejectErr).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    rejectErr(new Error('ambig same account'));
    await expect(pErr).rejects.toThrow('ambig same account');
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    // 2) refreshPerpsBurnerSnapshots guards pre-entry stale epoch and mid-await lock-epoch bump.
    const staleRes = await refreshPerpsBurnerSnapshots({
      accountPublicKey: 'miden-acc-1',
      infoClient: {
        fetchClearinghouseState: mockFetchClearinghouseState,
        fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
        fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
        fetchUserRole: mockFetchUserRole
      } as never,
      burners: [{ index: 0, address: B0, alias: 'Main', createdAt: 1 }],
      apiUrl: 'https://api.hyperliquid-testnet.xyz',
      expectedLockEpoch: getPerpsLockEpoch() - 1
    });
    expect(staleRes).toBe(false);
    expect(mockFetchClearinghouseState).not.toHaveBeenCalled();

    let releaseSnap!: (v: unknown) => void;
    mockFetchClearinghouseState.mockImplementationOnce(
      () =>
        new Promise(r => {
          releaseSnap = r;
        })
    );
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockResolvedValue('missing');

    const snapPromise = refreshPerpsBurnerSnapshots({
      accountPublicKey: 'miden-acc-1',
      infoClient: {
        fetchClearinghouseState: mockFetchClearinghouseState,
        fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
        fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
        fetchUserRole: mockFetchUserRole
      } as never,
      burners: [{ index: 0, address: B0, alias: 'Main', createdAt: 1 }],
      apiUrl: 'https://api.hyperliquid-testnet.xyz',
      expectedLockEpoch: getPerpsLockEpoch()
    });
    await waitFor(() => expect(typeof releaseSnap).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releaseSnap(chOk);
    expect(await snapPromise).toBe(false);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});

    // 3) usePerpsExposureBootstrap mid-hydratePrefs lock abort skips Dexie & burners & leaves exposureChecking=true.
    mockDexieTransfers = [
      { id: 'tx-after-prefs', accountId: 'miden-acc-1', status: 'pending', restoredFromBackup: false }
    ];
    let releasePrefs!: (v: unknown) => void;
    mockStorageGet.mockImplementationOnce(
      () =>
        new Promise(r => {
          releasePrefs = r;
        })
    );
    const { rerender, unmount } = renderHook(
      ({ acc, snap }: { acc: string; snap: BridgeConfigSnapshot }) => usePerpsExposureBootstrap(true, acc, snap),
      { initialProps: { acc: 'miden-acc-1', snap: readySnapshot(true) } }
    );
    await waitFor(() => expect(typeof releasePrefs).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releasePrefs({ perps_prefs_v1: { acceptedTermsVersion: '1' } });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
    expect(usePerpsStore.getState().exposureChecking).toBe(true);

    // 4) usePerpsExposureBootstrap mid-Dexie sync abort stops before burners and keeps hasActiveTransfers=false.
    mockStorageGet.mockResolvedValue({ perps_prefs_v1: { acceptedTermsVersion: '1' } });
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-2' } as never });
    let releaseDexie!: () => void;
    dexieToArrayDelay = () =>
      new Promise<void>(r => {
        releaseDexie = r;
      });
    rerender({ acc: 'miden-acc-2', snap: readySnapshot(true) });
    await waitFor(() => expect(typeof releaseDexie).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releaseDexie();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    dexieToArrayDelay = null;
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    // 5) no-evm-key rejection arriving AFTER resetOnLock() does not write burnerLoadError or hydratedAccountPublicKey.
    mockDexieTransfers = [];
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-3' } as never });
    let rejectNoKey!: (e: Error) => void;
    mockPerpsListBurners.mockImplementationOnce(
      () =>
        new Promise((_, rej) => {
          rejectNoKey = rej;
        })
    );
    rerender({ acc: 'miden-acc-3', snap: readySnapshot(true) });
    await waitFor(() => expect(typeof rejectNoKey).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    rejectNoKey(new Error('EVM key not found'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().burnerLoadError).toBeNull();
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePerpsStore.getState().exposureChecking).toBe(true);

    // 6) perpsListBurners fulfillment AFTER resetOnLock() skips hydrateBurners & snapshots.
    mockFetchClearinghouseState.mockClear();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-4' } as never });
    let releaseListLate!: (v: Array<{ index: number; address: Address; alias: string; createdAt: number }>) => void;
    mockPerpsListBurners.mockImplementationOnce(
      () =>
        new Promise(r => {
          releaseListLate = r;
        })
    );
    rerender({ acc: 'miden-acc-4', snap: readySnapshot(true) });
    await waitFor(() => expect(typeof releaseListLate).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releaseListLate([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    await act(async () => {
      await new Promise(r => setTimeout(r, 0));
    });
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(mockFetchClearinghouseState).not.toHaveBeenCalled();

    // 7) resetOnLock() + re-hydration of same account mid-snapshot inside bootstrap drops exposureHydrated & skips retry/exposureChecking=false.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-5' } as never });
    mockPerpsListBurners.mockResolvedValueOnce([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    let releaseSnapLate!: (v: unknown) => void;
    mockFetchClearinghouseState.mockImplementationOnce(
      () =>
        new Promise(r => {
          releaseSnapLate = r;
        })
    );
    rerender({ acc: 'miden-acc-5', snap: readySnapshot(true) });
    await waitFor(() => expect(typeof releaseSnapLate).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.getState().setHydratedAccountPublicKey('miden-acc-5', 'https://api.hyperliquid-testnet.xyz');
    releaseSnapLate(chOk);
    await act(async () => {
      await new Promise(r => setTimeout(r, 0));
    });
    expect(usePerpsStore.getState().exposureHydrated).toBe(false);
    expect(usePerpsStore.getState().exposureChecking).toBe(true);
    unmount();

    // 8) Pending retry timer aborts cleanly before calling hydratePrefs if resetOnLock() fires before backoff expires.
    jest.useFakeTimers();
    try {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'miden-acc-6' } as never });
      mockPerpsListBurners.mockClear();
      mockPerpsListBurners.mockRejectedValue(new Error('transient vault error'));
      const retryHook = renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-6', readySnapshot(true)));
      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(jest.getTimerCount()).toBe(1);
      mockStorageGet.mockClear();
      usePerpsStore.getState().resetOnLock();
      await act(async () => {
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(mockStorageGet).not.toHaveBeenCalled();
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
      retryHook.unmount();
    } finally {
      jest.useRealTimers();
    }
  });
});
