import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { usePerpsStore } from 'lib/perps/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  fetchBurnerAccountSnapshot,
  resetFetchUserRoleRateLimiterForTests,
  runTrackedPerpsTransfer,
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

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    filter: (fn: (row: Record<string, unknown>) => boolean) => ({
      toArray: async () => mockDexieTransfers.filter(fn)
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
    resetFetchUserRoleRateLimiterForTests();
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
      usePerpsStore.getState().setHydratedAccountPublicKey('miden-acc-3', 'https://api.hyperliquid-testnet.xyz');
      usePerpsStore.getState().setExposureHydrated(true);
      renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-3', readySnapshot(true)));
      await Promise.resolve();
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

  it('still reconciles and hydrates exposure when acceptedTermsVersion is unset if active transfers exist', async () => {
    usePerpsStore.getState().resetOnLock();
    mockStorageGet.mockResolvedValue({});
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
    mockDexieTransfers = [{ id: 't-active', accountId: 'miden-acc-1', status: 'submitted', restoredFromBackup: false }];

    renderHook(() => usePerpsExposureBootstrap(true, 'miden-acc-1', readySnapshot(true)));
    await waitFor(() => {
      expect(usePerpsStore.getState().exposureChecking).toBe(false);
    });
    expect(mockPerpsListBurners).toHaveBeenCalledWith('miden-acc-1');
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
  });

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
      rerender({ acc: 'miden-acc-2' });

      await waitFor(() => {
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
        expect(usePerpsStore.getState().exposureChecking).toBe(false);
      });
      expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');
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
});
