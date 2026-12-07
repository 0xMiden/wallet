import { act, renderHook, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';

import { usePerpsRuntime } from '../usePerpsRuntime';

const mockPerpsListBurners = jest.fn();
const mockFetchMetaAndAssetCtxs = jest.fn();
const mockFetchClearinghouseState = jest.fn();
const mockFetchSpotClearinghouseState = jest.fn();
const mockFetchFrontendOpenOrders = jest.fn();
const mockFetchUserRole = jest.fn();
const mockWsReset = jest.fn();

jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'mid1acct' })
}));

jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: () => ({
    closeOnly: false,
    snapshot: {
      network: 'mainnet',
      version: 1,
      perps: {
        apiUrl: 'https://api.hyperliquid.xyz',
        wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
        isTestnet: false,
        platforms: { ios: true, android: true, extension: true, desktop: true },
        maxBuilderFeeBps: 0,
        maxLeverage: 40,
        termsVersion: 'v1'
      }
    }
  })
}));

jest.mock('lib/remote-config/values', () => ({
  selectPerpsConfig: (snap: { perps?: unknown } | null | undefined) => snap?.perps ?? null
}));

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({
    perpsListBurners: mockPerpsListBurners
  })
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: () => ({
    fetchMetaAndAssetCtxs: mockFetchMetaAndAssetCtxs,
    fetchClearinghouseState: mockFetchClearinghouseState,
    fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
    fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
    fetchUserRole: mockFetchUserRole
  })
}));

jest.mock('lib/perps/exchange-client', () => ({
  buildPerpsExchangeClient: () => ({})
}));

jest.mock('lib/perps/ws-manager', () => ({
  buildPerpsWsManager: () => ({
    subscribe: () => jest.fn(),
    reset: mockWsReset
  })
}));

describe('usePerpsRuntime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.setState({
      loaded: false,
      burners: [],
      activeBurnerIndex: 0,
      burnerSnapshots: {},
      hasAnyExposure: false,
      totalExposureUsd: 0,
      markets: [],
      mids: {},
      closeOnly: false
    });

    mockPerpsListBurners.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
      { index: 1, address: '0x2222222222222222222222222222222222222222', createdAt: 2 }
    ]);
    mockFetchMetaAndAssetCtxs.mockResolvedValue({ markets: [] });
    mockFetchClearinghouseState.mockImplementation((address: string) =>
      Promise.resolve({
        marginSummary: {
          accountValue: address.startsWith('0x1111') ? '250.00' : '0',
          totalNtlPos: '0',
          totalRawUsd: '0',
          totalMarginUsed: '0'
        },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: address.startsWith('0x1111') ? '250.00' : '0',
        assetPositions: []
      })
    );
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockImplementation((address: string) =>
      Promise.resolve(address.startsWith('0x1111') ? 'user' : 'missing')
    );
  });

  it('hydrates snapshots for all listed burners after perpsListBurners resolves and refreshes on burner switch', async () => {
    renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      const snaps = usePerpsStore.getState().burnerSnapshots;
      expect(snaps[0]?.activated).toBe(true);
      expect(snaps[0]?.accountValueUsd).toBe('250.00');
      expect(snaps[1]?.activated).toBe(false);
      expect(snaps[1]?.accountValueUsd).toBe('0');
    });

    const initialCalls = mockFetchClearinghouseState.mock.calls.length;

    act(() => {
      usePerpsStore.getState().setActiveBurner(1);
    });

    await waitFor(() => {
      expect(mockFetchClearinghouseState.mock.calls.length).toBeGreaterThan(initialCalls);
    });
    expect(mockFetchClearinghouseState).toHaveBeenLastCalledWith('0x2222222222222222222222222222222222222222');
  });
});
