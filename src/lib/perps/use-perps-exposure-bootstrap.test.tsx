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
});
