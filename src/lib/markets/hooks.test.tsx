import { act, renderHook, waitFor } from '@testing-library/react';

import { putToStorage, rereadStorageCache } from 'lib/miden/front/storage';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import { usePerpsRuntime } from 'screens/perps/usePerpsRuntime';
import { usePredictionsRuntime } from 'screens/predictions/usePredictionsRuntime';

import {
  HIDE_BALANCES_STORAGE_KEY,
  REDACTED_AMOUNT_TEXT,
  formatPrivateAmount,
  useEnsurePublicMarketQuotes,
  useHideBalances
} from './hooks';

const memStore = new Map<string, unknown>();

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  isDesktop: () => true,
  isMobile: () => false
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (memStore.has(k)) out[k] = memStore.get(k);
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) memStore.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) memStore.delete(k);
    },
    clear: async () => memStore.clear()
  })
}));

const mockFetchPerpsMarkets = jest.fn();
const mockFetchPredMarkets = jest.fn();

jest.mock('screens/perps/usePerpsRuntime', () => ({
  usePerpsRuntime: jest.fn()
}));

jest.mock('screens/predictions/usePredictionsRuntime', () => ({
  usePredictionsRuntime: jest.fn()
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: jest.fn(() => ({
    fetchMetaAndAssetCtxs: mockFetchPerpsMarkets
  }))
}));

jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: jest.fn(() => ({ canOpenPerps: true }))
}));

jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: jest.fn(() => ({ canOpenPredictions: true }))
}));

jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: jest.fn(() => ({}))
}));

jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: jest.fn(() => ({
    fetchMarkets: mockFetchPredMarkets,
    dispose: jest.fn()
  }))
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: jest.fn(() => ({
    network: 'testnet',
    status: 'ready',
    config: null,
    derived: null,
    lastFetch: null
  }))
}));

jest.mock('lib/remote-config/values', () => ({
  selectPerpsConfig: jest.fn(() => ({ apiUrl: 'https://perps.example' })),
  selectPredictionsConfig: jest.fn(() => ({
    venue: 'hyperliquid-hip4',
    apiUrl: 'https://pred.example',
    wsBaseUrl: 'wss://pred.example/ws'
  }))
}));

describe('markets privacy & public quote hooks', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    memStore.clear();
    usePerpsStore.setState({ markets: [] });
    usePredictionsStore.setState({ markets: [] });
    await rereadStorageCache();
  });

  it('reads command_hide_balances without suspending and updates reactively', async () => {
    await putToStorage(HIDE_BALANCES_STORAGE_KEY, true);
    const { result } = renderHook(() => useHideBalances());

    await waitFor(() => expect(result.current).toBe(true));
    expect(formatPrivateAmount('$1,234.56', result.current)).toBe(REDACTED_AMOUNT_TEXT);

    await act(async () => {
      await putToStorage(HIDE_BALANCES_STORAGE_KEY, false);
    });
    await waitFor(() => expect(result.current).toBe(false));
    expect(formatPrivateAmount('$1,234.56', result.current)).toBe('$1,234.56');
  });

  it('refreshes Perps & Predictions public quotes via one-shot REST without opening runtimes', async () => {
    mockFetchPerpsMarkets.mockResolvedValue({
      markets: [
        {
          assetIndex: 0,
          coin: 'BTC',
          szDecimals: 4,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '98420',
          oraclePx: '98420',
          midPx: '98420',
          prevDayPx: '96200',
          change24hPct: 2.31,
          dayNtlVlm: '1000000',
          openInterest: '10',
          fundingRate: '0.0001',
          nextFundingTime: 0
        }
      ]
    });
    mockFetchPredMarkets.mockResolvedValue({
      outcomes: [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 101,
          title: 'Will BTC exceed $100k?',
          shortLabel: 'BTC > $100k',
          description: '',
          category: 'crypto',
          sideSpecs: [
            { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 0, coin: '#101Y', balanceCoin: '#101Y', assetId: 1 },
            { side: 1, label: 'No', shortLabel: 'No', encoding: 1, coin: '#101N', balanceCoin: '#101N', assetId: 2 }
          ],
          yesPx: '0.64',
          noPx: '0.36',
          prevYesPx: '0.58',
          change24hPct: 6.7,
          dayNtlVlm: '500000',
          midPx: '0.64',
          markPx: '0.64',
          settled: false
        }
      ],
      groups: []
    });

    renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));

    await waitFor(() => expect(usePerpsStore.getState().markets).toHaveLength(1));
    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    expect(usePerpsRuntime).not.toHaveBeenCalled();
    expect(usePredictionsRuntime).not.toHaveBeenCalled();
  });
});
