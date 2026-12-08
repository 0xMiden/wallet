import { act, renderHook, waitFor } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';

import { usePredictionsRuntime } from '../usePredictionsRuntime';

const mockShowNotification = jest.fn();
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'mid1acct' })
}));
jest.mock('lib/mobile/native-notifications', () => ({
  showPredictionsAlertNotification: (...args: unknown[]) => mockShowNotification(...args)
}));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({
    closeOnly: false,
    tradeAvailable: true,
    canOpenPredictions: true,
    snapshot: {
      status: 'ready',
      network: 'testnet',
      config: {
        network: 'testnet',
        version: 1,
        features: { predictions: true },
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api.example',
          wsBaseUrl: 'wss://ws.example',
          isTestnet: true,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          minOrderNotionalUsd: 1,
          termsVersion: '1'
        }
      },
      derived: null,
      lastFetch: null
    }
  })
}));
jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: () => ({
    predictionsListBurners: jest
      .fn()
      .mockResolvedValue([{ index: 0, address: '0x1111111111111111111111111111111111111111' }])
  })
}));

const mockResetWs = jest.fn();
let mockDispose: jest.Mock | undefined;
const mockFetchMarkets = jest.fn().mockResolvedValue({
  outcomes: [
    {
      venue: 'hyperliquid-hip4',
      outcomeId: 101,
      title: 'Test Market',
      shortLabel: 'Test',
      description: '',
      category: 'crypto',
      sideSpecs: [
        {
          side: 0,
          label: 'Yes',
          shortLabel: 'Yes',
          encoding: 1010,
          coin: '#1010',
          balanceCoin: '+1010',
          assetId: 100_001_010
        },
        {
          side: 1,
          label: 'No',
          shortLabel: 'No',
          encoding: 1011,
          coin: '#1011',
          balanceCoin: '+1011',
          assetId: 100_001_011
        }
      ],
      yesPx: '0.5',
      noPx: '0.5',
      prevYesPx: '0.5',
      change24hPct: 0,
      dayNtlVlm: '100',
      midPx: '0.5',
      markPx: '0.5',
      settled: false
    }
  ],
  groups: []
});
const mockFetchSpot = jest.fn().mockResolvedValue({
  balances: [{ coin: 'USDC', total: '20', hold: '0' }]
});
const mockFetchCh = jest.fn().mockResolvedValue({
  marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
  withdrawable: '0',
  assetPositions: []
});
const mockFetchOpenOrders = jest.fn().mockResolvedValue([]);

const mockCreateVenueClient = jest.fn();
jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: (...args: unknown[]) => {
    mockCreateVenueClient(...args);
    return {
      venueId: 'hyperliquid-hip4',
      fetchMarkets: mockFetchMarkets,
      fetchSpotClearinghouseState: mockFetchSpot,
      fetchClearinghouseState: mockFetchCh,
      fetchFrontendOpenOrders: mockFetchOpenOrders,
      fetchUserRole: jest.fn().mockResolvedValue('user'),
      fetchSettledOutcomesForHoldings: jest.fn().mockResolvedValue({}),
      fetchUserFillsByTime: jest.fn().mockResolvedValue([]),
      getWsConnection: () => ({ reset: mockResetWs }),
      ...(mockDispose ? { dispose: mockDispose } : {})
    };
  }
}));

describe('usePredictionsRuntime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDispose = undefined;
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        burners: [],
        burnerSnapshots: {},
        markets: [],
        questionGroups: []
      });
    });
  });

  it('hydrates burners, fetches markets & snapshot, and resets WS on unmount', async () => {
    const { result, unmount } = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));

    expect(result.current.canOpenPredictions).toBe(true);
    unmount();
    expect(mockResetWs).toHaveBeenCalled();
  });

  it('prefers client.dispose() on unmount when provided', async () => {
    mockDispose = jest.fn();
    const { unmount } = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
    unmount();
    expect(mockDispose).toHaveBeenCalled();
    expect(mockResetWs).not.toHaveBeenCalled();
  });

  it('shares one client and poller across stacked screens and keeps WS alive on child unmount', async () => {
    mockDispose = jest.fn();
    const first = renderHook(() => usePredictionsRuntime());
    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));

    const second = renderHook(() => usePredictionsRuntime());
    expect(mockCreateVenueClient).toHaveBeenCalledTimes(1);
    expect(mockFetchMarkets).toHaveBeenCalledTimes(1);
    expect(second.result.current.venueClient).toBe(first.result.current.venueClient);

    second.unmount();
    expect(mockDispose).not.toHaveBeenCalled();

    first.unmount();
    expect(mockDispose).toHaveBeenCalledTimes(1);
  });
});
