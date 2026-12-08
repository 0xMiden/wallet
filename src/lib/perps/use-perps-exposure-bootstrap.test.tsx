import { renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { usePerpsStore } from 'lib/perps/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { usePerpsExposureBootstrap } from './use-perps-exposure-bootstrap';

const B0 = '0x1111111111111111111111111111111111111111' as Address;

const mockPerpsListBurners = jest.fn();
const mockFetchClearinghouseState = jest.fn();
const mockFetchSpotClearinghouseState = jest.fn();
const mockFetchFrontendOpenOrders = jest.fn();
const mockFetchUserRole = jest.fn();
const mockStorageGet = jest.fn();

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
    usePerpsStore.setState({
      loaded: false,
      hydratedAccountPublicKey: null,
      burners: [],
      burnerSnapshots: {},
      hasAnyExposure: false,
      totalExposureUsd: 0,
      acceptedTermsVersion: undefined,
      exposureChecking: false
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
});
