import React from 'react';

import { act, render, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';

import { USD_QUOTE_MAX_AGE_MS } from './amount';
import { fetchBasketPrices } from './basket-nav';
import type { KlineSeries, Timeframe, TokenPriceInfo, TokenPrices } from './binance';
import { writeDisplayFeed } from './display-feed';
import { fetchKlineData, fetchKlineSeries, fetchTokenPrices, hasNoUsdMarket } from './feed';
import { PriceProvider, useBasketSparkline, useTokenSparkline } from './index';
import { writeUsdPriceCache } from './usd';

let mockNetwork = 'testnet';
let mockAssets = new Map([
  ['verified', 'ARB'],
  ['bridge', 'ETH']
]);
let mockSnapshot = 0;
const mockListeners = new Set<() => void>();
const mockListListeners = new Set<(network: string) => void>();
let mockLoadedAssets: Map<string, string> | null = null;
let mockBaskets: Map<string, string[]> | null = null;
let mockDecimals: Map<string, number> | null = null;
let mockSymbols: Map<string, string> | null = null;
let mockResolveList: ((value: Map<string, string> | null) => void) | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => mockNetwork }));
jest.mock('lib/token-list/runtime', () => ({
  peekTokenPriceAssets: () => mockLoadedAssets,
  peekTokenBaskets: () => mockBaskets,
  peekTokenDecimals: () => mockDecimals,
  peekTokenSymbols: () => mockSymbols,
  loadTokenPriceAssets: () =>
    new Promise<Map<string, string> | null>(resolve => {
      mockResolveList = resolve;
    }),
  onTokenListUpdated: (listener: (network: string) => void) => {
    mockListListeners.add(listener);
    return () => {
      mockListListeners.delete(listener);
    };
  }
}));
const mockWallet = { locked: false, ready: true };
jest.mock('lib/remote-config/runtime', () => ({
  subscribeBridgeConfig: (listener: () => void) => {
    mockListeners.add(listener);
    return () => {
      mockListeners.delete(listener);
    };
  },
  getBridgeConfigSnapshot: () => mockSnapshot
}));
jest.mock('lib/miden/swap/tokens', () => ({
  getPriceAssets: () => mockAssets,
  normalizedFaucetId: (id: string) => id
}));
jest.mock('lib/miden/front', () => ({ useMidenContext: () => mockWallet }));
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(async () => null),
  putToStorage: jest.fn(async () => undefined),
  inStorageTurn: jest.requireActual('lib/miden/front/storage').inStorageTurn
}));
jest.mock('./feed', () => ({
  fetchTokenPrices: jest.fn(async () => ({})),
  fetchKlineData: jest.fn(),
  fetchKlineSeries: jest.fn(),
  fetchSourcedKlineSeries: async (symbol: string, timeframe: Timeframe) => ({
    series: await fetchKlineSeries(symbol, timeframe),
    provider: 'binance'
  }),
  hasNoUsdMarket: jest.fn(() => false)
}));
jest.mock('./basket-nav', () => ({
  ...jest.requireActual('./basket-nav'),
  fetchBasketPrices: jest.fn(async () => ({}))
}));
jest.mock('./usd', () => ({ writeUsdPriceCache: jest.fn(async () => undefined) }));
jest.mock('./display-feed', () => ({
  ...jest.requireActual('./display-feed'),
  writeDisplayFeed: jest.fn(async () => undefined)
}));

// The list key while no list has loaded (`peekPriceListKey` with every peek null).
const NO_LIST_KEY = JSON.stringify([null, null, null, null]);

const mockUseRetryableSWR = jest.fn();
jest.mock('lib/swr', () => ({
  useRetryableSWR: (...args: any[]) => mockUseRetryableSWR(...args)
}));

const setTokenPrices = jest.fn();
const mockSetPriceState = jest.fn();
jest.mock('lib/store', () => ({
  useWalletStore: Object.assign((selector: any) => selector({ setTokenPrices }), {
    setState: (...args: unknown[]) => mockSetPriceState(...args)
  })
}));

beforeEach(() => {
  mockNetwork = 'testnet';
  mockAssets = new Map([
    ['verified', 'ARB'],
    ['bridge', 'ETH']
  ]);
  mockLoadedAssets = null;
  mockBaskets = null;
  mockDecimals = null;
  mockSymbols = null;
  jest.mocked(hasNoUsdMarket).mockReturnValue(false);
  jest.mocked(fetchKlineData).mockReset();
  jest.mocked(fetchKlineSeries).mockReset();
  jest.mocked(fetchFromStorage).mockReset().mockResolvedValue(null);
  jest.mocked(putToStorage).mockReset().mockResolvedValue(undefined);
  jest.mocked(fetchTokenPrices).mockClear();
  jest.mocked(fetchBasketPrices).mockClear();
  jest.mocked(writeUsdPriceCache).mockClear();
  mockWallet.locked = false;
  mockWallet.ready = true;
  setTokenPrices.mockReset();
  mockSetPriceState.mockReset();
  mockUseRetryableSWR.mockReset();
  mockUseRetryableSWR.mockReturnValue({
    data: {
      network: 'testnet',
      listKey: NO_LIST_KEY,
      assetKey: JSON.stringify([
        ['bridge', 'ETH'],
        ['verified', 'ARB']
      ]),
      prices: { ETH: { price: 3000, change24h: 10, percentageChange24h: 0.1, kind: 'market' as const } }
    }
  });
});

describe('PriceProvider', () => {
  it('exposes loading and failure separately from quote freshness', () => {
    mockUseRetryableSWR.mockReturnValue({ isLoading: true });
    const { rerender } = render(<PriceProvider />);
    expect(mockSetPriceState).toHaveBeenCalledWith({ tokenPricesStatus: 'loading' });
    mockUseRetryableSWR.mockReturnValue({ error: new Error('offline') });
    rerender(<PriceProvider />);
    expect(mockSetPriceState).toHaveBeenCalledWith({ tokenPricesStatus: 'error' });
  });
  it('pushes prices into the wallet store on mount', () => {
    render(<PriceProvider />);
    expect(setTokenPrices).toHaveBeenCalledWith({
      ETH: { price: 3000, change24h: 10, percentageChange24h: 0.1, kind: 'market' as const }
    });
  });

  it('reads no prices while there is no wallet', () => {
    mockWallet.ready = false;
    render(<PriceProvider />);
    expect(mockUseRetryableSWR.mock.calls[0]![0]).toBeNull();
  });

  it('reports prices as loading until a wallet exists, never ready before the feed has run', () => {
    mockWallet.ready = false;
    mockUseRetryableSWR.mockReturnValue({ isLoading: false });
    render(<PriceProvider />);
    expect(mockSetPriceState).toHaveBeenCalledWith({ tokenPricesStatus: 'loading' });
    expect(mockSetPriceState).not.toHaveBeenCalledWith({ tokenPricesStatus: 'ready' });
  });

  it.each([
    ['locked', { locked: true, ready: false }],
    ['ready', { locked: false, ready: true }]
  ])('reads prices once a wallet exists (%s)', async (_state, wallet) => {
    Object.assign(mockWallet, wallet);
    render(<PriceProvider />);
    const [key, fetcher] = mockUseRetryableSWR.mock.calls[0]!;
    expect(key).toEqual([
      'token-prices',
      'testnet',
      JSON.stringify([
        ['bridge', 'ETH'],
        ['verified', 'ARB']
      ]),
      NO_LIST_KEY
    ]);
    await expect(fetcher()).resolves.toEqual({
      network: 'testnet',
      assetKey: key[2],
      listKey: key[3],
      prices: {},
      basketPrices: {},
      unquoted: []
    });
    expect(fetchTokenPrices).toHaveBeenLastCalledWith(['ARB', 'ETH']);
  });

  it('fetches each price asset once and leaves the fixed USDCX quote out', async () => {
    mockAssets = new Map([
      ['verified', 'ARB'],
      ['bridge', 'ETH'],
      ['twin', 'ETH'],
      ['native', 'USDCX']
    ]);
    render(<PriceProvider />);
    await mockUseRetryableSWR.mock.lastCall?.[1]();
    expect(fetchTokenPrices).toHaveBeenLastCalledWith(['ARB', 'ETH']);
  });

  it('requests new assets after the list arrives', async () => {
    render(<PriceProvider />);
    await act(async () => {
      mockAssets = new Map([['new', 'DOGE']]);
      mockLoadedAssets = mockAssets;
      mockResolveList?.(mockAssets);
    });
    expect(mockUseRetryableSWR.mock.lastCall?.[0]).toEqual([
      'token-prices',
      'testnet',
      JSON.stringify([['new', 'DOGE']]),
      JSON.stringify([[['new', 'DOGE']], null, null, null])
    ]);
    await mockUseRetryableSWR.mock.lastCall?.[1]();
    expect(fetchTokenPrices).toHaveBeenLastCalledWith(['DOGE']);
  });

  it('fetches again when a list refresh changes only a basket or its decimals', async () => {
    // Prices for the first loaded list key stay the answer after the list changes, as a stale cache would give them.
    let published: string | undefined;
    const nav = { ARB: { price: 1.5, change24h: 0, percentageChange24h: 0, kind: 'basket' as const } };
    mockUseRetryableSWR.mockImplementation((key: string[] | null) => {
      if (key && key[3] !== NO_LIST_KEY) published ??= key[3];
      const data = { network: key?.[1], assetKey: key?.[2], listKey: published, prices: {}, basketPrices: nav };
      return { data: key && published !== undefined ? data : undefined };
    });
    render(<PriceProvider />);
    await act(async () => {
      mockLoadedAssets = mockAssets;
      mockBaskets = new Map([['verified', ['bridge']]]);
      mockDecimals = new Map([['bridge', 8]]);
      mockResolveList?.(mockAssets);
    });
    const before = mockUseRetryableSWR.mock.lastCall?.[0];
    expect(setTokenPrices).toHaveBeenLastCalledWith(nav);

    await act(async () => {
      mockDecimals = new Map([['bridge', 18]]);
      mockListListeners.forEach(listener => listener('testnet'));
      mockResolveList?.(mockAssets);
    });
    const after = mockUseRetryableSWR.mock.lastCall?.[0];
    expect(after?.[2]).toBe(before?.[2]);
    expect(after?.[3]).not.toBe(before?.[3]);
    expect(after?.[3]).toBe(
      JSON.stringify([Array.from(mockAssets), [['verified', ['bridge']]], [['bridge', 18]], null])
    );
    // The old value is cleared, and prices fetched for the old list are not applied to the new one.
    expect(setTokenPrices).toHaveBeenLastCalledWith({});
  });

  it('symbol-only list change changes the price list key', async () => {
    render(<PriceProvider />);
    await act(async () => {
      mockLoadedAssets = mockAssets;
      mockBaskets = new Map([['verified', ['bridge']]]);
      mockDecimals = new Map([['bridge', 8]]);
      mockSymbols = new Map([['bridge', 'WETH']]);
      mockResolveList?.(mockAssets);
    });
    const before = mockUseRetryableSWR.mock.lastCall?.[0];

    // Only the constituent's symbol changes: its price asset, the basket and the decimals stay the same.
    await act(async () => {
      mockSymbols = new Map([['bridge', 'ETHER']]);
      mockListListeners.forEach(listener => listener('testnet'));
      mockResolveList?.(mockAssets);
    });
    const after = mockUseRetryableSWR.mock.lastCall?.[0];
    expect(after?.[2]).toBe(before?.[2]);
    expect(after?.[3]).not.toBe(before?.[3]);
    expect(after?.[3]).toBe(
      JSON.stringify([Array.from(mockAssets), [['verified', ['bridge']]], [['bridge', 8]], [['bridge', 'ETHER']]])
    );
  });

  it('requests new assets after bridge config arrives', async () => {
    render(<PriceProvider />);
    act(() => {
      mockAssets = new Map([['bridge', 'BTC']]);
      mockSnapshot += 1;
      mockListeners.forEach(listener => listener());
    });
    expect(mockUseRetryableSWR.mock.lastCall?.[0]).toEqual([
      'token-prices',
      'testnet',
      JSON.stringify([['bridge', 'BTC']]),
      NO_LIST_KEY
    ]);
    await mockUseRetryableSWR.mock.lastCall?.[1]();
    expect(fetchTokenPrices).toHaveBeenLastCalledWith(['BTC']);
  });

  it('clears quotes when a faucet is removed even when its symbol remains', () => {
    mockAssets.set('duplicate', 'ARB');
    mockUseRetryableSWR.mockReturnValue({
      data: {
        network: 'testnet',
        listKey: NO_LIST_KEY,
        assetKey: JSON.stringify([
          ['bridge', 'ETH'],
          ['duplicate', 'ARB'],
          ['verified', 'ARB']
        ]),
        prices: { ARB: { price: 1, change24h: 0, percentageChange24h: 0, kind: 'market' as const } }
      }
    });
    const view = render(<PriceProvider />);
    setTokenPrices.mockClear();
    mockSetPriceState.mockClear();
    mockAssets.delete('duplicate');
    view.rerender(<PriceProvider />);
    expect(setTokenPrices).toHaveBeenLastCalledWith({});
  });

  it('rejects a response from a previous network', () => {
    const view = render(<PriceProvider />);
    setTokenPrices.mockClear();
    mockSetPriceState.mockClear();
    mockNetwork = 'devnet';
    view.rerender(<PriceProvider />);
    expect(setTokenPrices).toHaveBeenCalledTimes(1);
    expect(setTokenPrices).toHaveBeenLastCalledWith({});
  });

  it('clears undated quotes when a request returns an empty price object', () => {
    const view = render(<PriceProvider />);
    mockUseRetryableSWR.mockReturnValue({
      data: {
        network: 'testnet',
        listKey: NO_LIST_KEY,
        assetKey: JSON.stringify([
          ['bridge', 'ETH'],
          ['verified', 'ARB']
        ]),
        prices: {}
      }
    });
    view.rerender(<PriceProvider />);
    expect(setTokenPrices).toHaveBeenLastCalledWith({});
  });

  describe('missing market quotes', () => {
    const observedAt = Date.UTC(2026, 11, 23);
    const eth: TokenPriceInfo = {
      kind: 'market',
      provider: 'kraken',
      observedAt,
      price: 2000,
      change24h: 0,
      percentageChange24h: 0
    };
    const arb: TokenPriceInfo = { ...eth, provider: 'binance', price: 2 };
    const publish = (prices: TokenPrices) => {
      mockUseRetryableSWR.mockReturnValue({
        data: {
          network: mockNetwork,
          assetKey: JSON.stringify(Array.from(mockAssets).sort()),
          listKey: NO_LIST_KEY,
          prices,
          basketPrices: {},
          unquoted: []
        }
      });
    };

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(observedAt);
      publish({ ETH: eth });
    });

    it('keeps the original timestamp without refreshing either stored cache and expires at the normal cutoff', () => {
      const view = render(<PriceProvider />);
      jest.setSystemTime(observedAt + USD_QUOTE_MAX_AGE_MS);
      const partial = { ARB: { ...eth, price: 2, observedAt: Date.now() } };
      publish(partial);
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({ ETH: eth, ...partial });
      expect(writeUsdPriceCache).toHaveBeenLastCalledWith(partial);
      expect(writeDisplayFeed).toHaveBeenLastCalledWith(mockNetwork, partial, [], NO_LIST_KEY);

      jest.setSystemTime(observedAt + USD_QUOTE_MAX_AGE_MS + 1);
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith(partial);

      jest.setSystemTime(observedAt + 2 * USD_QUOTE_MAX_AGE_MS + 1);
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({});
    });

    it('retains each fresh market independently and never carries over basket or nominal prices', () => {
      publish({ ETH: eth, ARB: arb, INDEX: { ...arb, kind: 'basket' }, TEST: { ...arb, kind: 'nominal' } });
      const view = render(<PriceProvider />);
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({ ETH: eth, ARB: arb });
      expect(writeUsdPriceCache).toHaveBeenLastCalledWith({});
      expect(writeDisplayFeed).toHaveBeenLastCalledWith(mockNetwork, {}, [], NO_LIST_KEY);

      jest.mocked(hasNoUsdMarket).mockImplementation(symbol => symbol === 'ETH');
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({ ARB: arb });
    });

    it('replaces a retained quote once a new price arrives', () => {
      const view = render(<PriceProvider />);
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({ ETH: eth });
      jest.setSystemTime(observedAt + 60_000);
      const updated: TokenPriceInfo = { ...eth, provider: 'binance', price: 2100, observedAt: Date.now() };
      publish({ ETH: updated });
      view.rerender(<PriceProvider />);
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({ ETH: updated });
    });

    it.each(['network', 'faucet mapping', 'market coverage'])('drops the old quote on a change in %s', change => {
      const view = render(<PriceProvider />);
      if (change === 'network') mockNetwork = 'devnet';
      if (change === 'faucet mapping') mockAssets = new Map([['another-faucet', 'ETH']]);
      if (change === 'market coverage') jest.mocked(hasNoUsdMarket).mockReturnValue(true);
      publish({});
      view.rerender(<PriceProvider />);
      expect(setTokenPrices).toHaveBeenLastCalledWith({});
    });
  });

  it('does not copy cached prices while the SWR key is disabled', () => {
    mockWallet.ready = false;
    render(<PriceProvider />);
    expect(setTokenPrices).toHaveBeenCalledTimes(1);
    expect(setTokenPrices).toHaveBeenCalledWith({});
  });

  it('prices a basket from its vault only once the feed has ruled out its market', async () => {
    mockBaskets = new Map([['verified', ['bridge']]]);
    mockDecimals = new Map([['bridge', 8]]);
    mockSymbols = new Map([['bridge', 'WETH']]);
    render(<PriceProvider />);
    await mockUseRetryableSWR.mock.lastCall?.[1]();
    expect(fetchBasketPrices).not.toHaveBeenCalled();

    jest.mocked(hasNoUsdMarket).mockImplementation(symbol => symbol === 'ARB');
    const exchange = { ETH: { price: 3000, change24h: 10, percentageChange24h: 0.1, kind: 'market' as const } };
    jest.mocked(fetchTokenPrices).mockResolvedValueOnce(exchange);
    const basketPrices = {
      ARB: { price: 1.5, change24h: 0, percentageChange24h: 0, observedAt: 1, kind: 'basket' as const }
    };
    jest.mocked(fetchBasketPrices).mockResolvedValueOnce(basketPrices);
    await expect(mockUseRetryableSWR.mock.lastCall?.[1]()).resolves.toMatchObject({ basketPrices });
    expect(fetchBasketPrices).toHaveBeenCalledWith(
      [
        {
          faucetId: 'verified',
          priceSymbol: 'ARB',
          constituents: [{ faucetId: 'bridge', symbol: 'WETH', priceSymbol: 'ETH', decimals: 8 }]
        }
      ],
      exchange
    );
  });

  it('remembers what every market ruled out for the next document, but never a basket its vault can price', async () => {
    mockAssets = new Map([
      ['verified', 'ARB'],
      ['bridge', 'ETH'],
      ['gamecoin', 'GC']
    ]);
    mockBaskets = new Map([['verified', ['bridge']]]);
    mockDecimals = new Map([['bridge', 8]]);
    jest.mocked(hasNoUsdMarket).mockImplementation(symbol => symbol === 'ARB' || symbol === 'GC');
    render(<PriceProvider />);
    await expect(mockUseRetryableSWR.mock.lastCall?.[1]()).resolves.toMatchObject({ unquoted: ['GC'] });
  });

  it('writes the run for display and lands its prices before it reports ready', () => {
    const order: string[] = [];
    setTokenPrices.mockImplementation(() => order.push('prices'));
    mockSetPriceState.mockImplementation(() => order.push('status'));
    const exchange = { ETH: { price: 3000, change24h: 10, percentageChange24h: 0.1, kind: 'market' as const } };
    mockUseRetryableSWR.mockReturnValue({
      data: {
        network: 'testnet',
        listKey: NO_LIST_KEY,
        assetKey: JSON.stringify([
          ['bridge', 'ETH'],
          ['verified', 'ARB']
        ]),
        prices: exchange,
        basketPrices: {},
        unquoted: ['GC']
      }
    });
    render(<PriceProvider />);
    expect(writeDisplayFeed).toHaveBeenCalledWith('testnet', exchange, ['GC'], NO_LIST_KEY);
    // The first prices write is the key-change clear; the run's prices come before the status.
    expect(order.slice(-2)).toEqual(['prices', 'status']);
  });

  it('shows basket quotes under exchange quotes and never writes them to the spending-limit cache', () => {
    const exchange = { ETH: { price: 3000, change24h: 10, percentageChange24h: 0.1, kind: 'market' as const } };
    mockUseRetryableSWR.mockReturnValue({
      data: {
        network: 'testnet',
        listKey: NO_LIST_KEY,
        assetKey: JSON.stringify([
          ['bridge', 'ETH'],
          ['verified', 'ARB']
        ]),
        prices: exchange,
        basketPrices: {
          ARB: { price: 1.5, change24h: 0, percentageChange24h: 0, kind: 'basket' as const },
          ETH: { price: 1, change24h: 0, percentageChange24h: 0, kind: 'basket' as const }
        }
      }
    });
    render(<PriceProvider />);
    expect(setTokenPrices).toHaveBeenLastCalledWith({
      ...exchange,
      ARB: { price: 1.5, change24h: 0, percentageChange24h: 0, kind: 'basket' as const }
    });
    expect(writeUsdPriceCache).toHaveBeenLastCalledWith(exchange);
  });

  it('renders nothing (returns null)', () => {
    const { container } = render(<PriceProvider />);
    expect(container.firstChild).toBeNull();
  });
});

function openPriceHook<Result>(hook: () => Result) {
  const { useRetryableSWR } = jest.requireActual<typeof import('lib/swr')>('lib/swr');
  mockUseRetryableSWR.mockImplementation(useRetryableSWR);
  const realm = new Map();
  return renderHook(hook, {
    wrapper: ({ children }) => <SWRConfig value={{ provider: () => realm }}>{children}</SWRConfig>
  });
}

function withObservationTimes(candles: Iterable<[string, KlineSeries]>) {
  const now = Date.now();
  return new Map(Array.from(candles, ([symbol, series]) => [symbol, { requestedAt: now, fetchedAt: now, series }]));
}

describe('useTokenSparkline', () => {
  const openSparkline = (symbol: string, timeframe: Timeframe) =>
    openPriceHook(() => useTokenSparkline(symbol, timeframe));
  it('returns close values from fetched kline data', () => {
    mockUseRetryableSWR.mockReturnValue({
      data: withObservationTimes([
        [
          'MIDEN',
          {
            stepMs: 1,
            points: [
              { time: 1, value: 10 },
              { time: 2, value: 12.5 }
            ]
          }
        ]
      ])
    });

    const { result } = renderHook(() => useTokenSparkline('MIDEN', '1W'));

    expect(result.current).toEqual([10, 12.5]);
    expect(mockUseRetryableSWR).toHaveBeenCalledWith(
      ['display-klines', '1W', null, 'MIDEN'],
      expect.any(Function),
      expect.objectContaining({ refreshInterval: 300000, dedupingInterval: 60000 })
    );
  });

  it('uses a null SWR key and returns an empty array when symbol is empty', () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined });

    const { result } = renderHook(() => useTokenSparkline(''));

    expect(result.current).toEqual([]);
    expect(mockUseRetryableSWR).toHaveBeenCalledWith(
      null,
      expect.any(Function),
      expect.objectContaining({ refreshInterval: 300000, dedupingInterval: 60000 })
    );
  });

  it('restores matching candles after reopen while fresh data is still pending', async () => {
    const storage = new Map<string, unknown>();
    jest.mocked(fetchFromStorage).mockImplementation(async key => storage.get(key) ?? null);
    jest.mocked(putToStorage).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    const stepMs = 3_600_000;
    const warm: KlineSeries = {
      stepMs,
      points: [
        { time: Date.now() - stepMs, value: 10 },
        { time: Date.now(), value: 12 }
      ]
    };
    const fresh: KlineSeries = {
      stepMs,
      points: [
        { time: warm.points[0]!.time, value: 15 },
        { time: warm.points[1]!.time, value: 17 }
      ]
    };
    let resolveLive: (value: KlineSeries) => void = () => undefined;
    const delayedLive = new Promise<KlineSeries>(resolve => {
      resolveLive = resolve;
    });
    const readLive = jest.fn().mockResolvedValueOnce(warm).mockReturnValue(delayedLive);
    jest.mocked(fetchKlineSeries).mockImplementation(readLive);
    jest
      .mocked(fetchKlineData)
      .mockImplementation(async (symbol, timeframe) => (await readLive(symbol, timeframe)).points);

    const first = openSparkline('BTC', '1W');
    await waitFor(() => expect(first.result.current).toEqual([10, 12]));
    first.unmount();

    const reopened = openSparkline('BTC', '1W');
    const anotherSymbol = openSparkline('ETH', '1W');
    const anotherRange = openSparkline('BTC', '1D');
    await waitFor(() => expect(readLive).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(reopened.result.current).toEqual([10, 12]));
    expect(anotherSymbol.result.current).toEqual([]);
    expect(anotherRange.result.current).toEqual([]);

    await act(async () => {
      resolveLive(fresh);
    });
    await waitFor(() => expect(reopened.result.current).toEqual([15, 17]));
    reopened.unmount();

    readLive.mockResolvedValue({ points: [], stepMs: NaN });
    const afterFailedRefresh = openSparkline('BTC', '1W');
    await waitFor(() => expect(readLive).toHaveBeenCalledTimes(5));
    await waitFor(() => expect(afterFailedRefresh.result.current).toEqual([15, 17]));
  });

  it.each([
    ['future timestamp', 1_000, { stepMs: 1, points: [{ time: 1, value: 10 }] }],
    ['expired timestamp', -86_400_001, { stepMs: 1, points: [{ time: 1, value: 10 }] }],
    ['invalid step', 0, { stepMs: 0, points: [{ time: 1, value: 10 }] }],
    [
      'duplicate timestamp',
      0,
      {
        stepMs: 1,
        points: [
          { time: 1, value: 10 },
          { time: 1, value: 12 }
        ]
      }
    ],
    ['invalid price', 0, { stepMs: 1, points: [{ time: 1, value: -5 }] }],
    ['oversized series', 0, { stepMs: 1, points: Array.from({ length: 1_001 }, (_, time) => ({ time, value: 10 })) }]
  ])('ignores a persisted candle record with %s', async (_label, age, series) => {
    const read = jest.mocked(fetchFromStorage).mockResolvedValue({ 'BTC:1W': { fetchedAt: Date.now() + age, series } });
    jest.mocked(fetchKlineSeries).mockRejectedValue(new Error('offline'));

    const chart = openSparkline('BTC', '1W');
    await waitFor(() => expect(read).toHaveBeenCalledWith('display_klines_v1'));
    expect(chart.result.current).toEqual([]);
    expect(putToStorage).not.toHaveBeenCalled();
  });

  it('bounds durable candle storage across markets and restores the latest chart offline', async () => {
    const storage = new Map<string, unknown>();
    jest.mocked(fetchFromStorage).mockImplementation(async key => storage.get(key) ?? null);
    jest.mocked(putToStorage).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    const now = Date.now();
    const stepMs = 86_400_000;
    const points = Array.from({ length: 366 }, (_, index) => ({
      time: now - (365 - index) * stepMs,
      value: 100 + index / 100
    }));
    jest.mocked(fetchKlineSeries).mockResolvedValue({ stepMs, points });

    for (let index = 0; index < 48; index += 1) {
      const chart = openSparkline(`MARKET${index}`, '1Y');
      await waitFor(() => expect(chart.result.current).toHaveLength(points.length));
      chart.unmount();
    }

    const storedLength = Array.from(storage).reduce(
      (sum, [key, value]) => sum + key.length + JSON.stringify(value).length,
      0
    );
    expect(storedLength).toBeLessThanOrEqual(512 * 1024);
    jest.mocked(fetchKlineSeries).mockRejectedValue(new Error('offline'));
    const reopened = openSparkline('MARKET47', '1Y');
    await waitFor(() => expect(reopened.result.current).toEqual(points.map(point => point.value)));
  });

  it('keeps earlier candles when the exchange clock is ahead of the device', async () => {
    const storage = new Map<string, unknown>();
    jest.mocked(fetchFromStorage).mockImplementation(async key => storage.get(key) ?? null);
    jest.mocked(putToStorage).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    const now = Date.now();
    const stepMs = 60_000;
    jest.mocked(fetchKlineSeries).mockResolvedValue({
      stepMs,
      points: [
        { time: now - stepMs, value: 10 },
        { time: now, value: 12 },
        { time: now + stepMs, value: 20 }
      ]
    });

    const live = openSparkline('BTC', '1H');
    await waitFor(() => expect(live.result.current).toEqual([10, 12]));
    live.unmount();

    jest.mocked(fetchKlineSeries).mockRejectedValue(new Error('offline'));
    const reopened = openSparkline('BTC', '1H');
    await waitFor(() => expect(reopened.result.current).toEqual([10, 12]));
  });

  it('keeps a delayed chart refresh out of the newly selected range', async () => {
    const stepMs = 300_000;
    const now = Date.now();
    let finish: (series: KlineSeries) => void = () => undefined;
    const pending = new Promise<KlineSeries>(resolve => {
      finish = resolve;
    });
    jest
      .mocked(fetchKlineSeries)
      .mockImplementation((_symbol, timeframe) =>
        timeframe === '1D' ? pending : Promise.reject(new Error('offline'))
      );

    let range: Timeframe = '1D';
    const chart = openPriceHook(() => useTokenSparkline('BTC', range));
    await waitFor(() => expect(fetchKlineSeries).toHaveBeenCalledWith('BTC', '1D'));
    range = '1W';
    chart.rerender();
    await waitFor(() => expect(fetchKlineSeries).toHaveBeenCalledWith('BTC', '1W'));

    await act(async () => {
      finish({
        stepMs,
        points: [
          { time: now - stepMs, value: 10 },
          { time: now, value: 12 }
        ]
      });
    });
    await waitFor(() => expect(putToStorage).toHaveBeenCalledTimes(1));
    expect(chart.result.current).toEqual([]);
  });

  it('expires the open sparkline when refresh keeps failing past the display window', async () => {
    jest.useFakeTimers();
    const now = Date.now();
    jest.mocked(fetchFromStorage).mockResolvedValue({
      'BTC:1W': {
        fetchedAt: now - 86_400_000 + 500,
        series: { stepMs: 1, points: [{ time: 1, value: 10 }] }
      }
    });
    jest.mocked(fetchKlineSeries).mockRejectedValue(new Error('offline'));

    const chart = openSparkline('BTC', '1W');
    try {
      await waitFor(() => expect(chart.result.current).toEqual([10]));
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(chart.result.current).toEqual([]);
    } finally {
      chart.unmount();
      jest.useRealTimers();
    }
  });
});

describe('useBasketSparkline', () => {
  const composition = [
    { faucetId: 'f-btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 0.6 },
    { faucetId: 'f-eth', symbol: 'ETH', priceSymbol: 'ETH', weight: 0.4 }
  ];
  const basketQuote = { price: 2, change24h: 0, percentageChange24h: 0, kind: 'basket' as const, composition };
  const livePrices = {
    BTC: { price: 120, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
    ETH: { price: 50, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
  };
  const btc = {
    stepMs: 10,
    points: [
      { time: 0, value: 100 },
      { time: 10, value: 110 }
    ]
  };
  const eth = {
    stepMs: 10,
    points: [
      { time: 0, value: 50 },
      { time: 10, value: 40 }
    ]
  };

  it('keeps the later terminal candle when overlapping requests start together', async () => {
    const storage = new Map<string, unknown>();
    jest.mocked(fetchFromStorage).mockImplementation(async key => storage.get(key) ?? null);
    jest.mocked(putToStorage).mockImplementation(async (key, value) => {
      storage.set(key, value);
    });
    const laterEth = { ...eth, points: [eth.points[0]!, { time: 20, value: 65 }] };
    let release: (series: KlineSeries) => void = () => undefined;
    const delayed = new Promise<KlineSeries>(resolve => {
      release = resolve;
    });
    let ethCalls = 0;
    jest.mocked(fetchKlineSeries).mockImplementation(async symbol => {
      if (symbol === 'BTC') return btc;
      return ++ethCalls === 1 ? delayed : laterEth;
    });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const basket = openPriceHook(() => useBasketSparkline(basketQuote, livePrices));
      await waitFor(() => expect(fetchKlineSeries).toHaveBeenCalledWith('ETH', '1D'));
      const single = openPriceHook(() => useTokenSparkline('ETH'));
      await waitFor(() => expect(single.result.current).toEqual([50, 65]));

      await act(async () => {
        release(eth);
      });
      await waitFor(() => expect(basket.result.current).not.toEqual([]));
      expect(storage.get('display_klines_v1')).toEqual(
        expect.objectContaining({ 'ETH:1D:binance': expect.objectContaining({ series: laterEth }) })
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['BTC', 'ETH'])(
    'keeps the newer ETH candles when an older basket request was delayed on %s',
    async delayedSymbol => {
      const storage = new Map<string, unknown>();
      jest.mocked(fetchFromStorage).mockImplementation(async key => storage.get(key) ?? null);
      jest.mocked(putToStorage).mockImplementation(async (key, value) => {
        storage.set(key, value);
      });
      const laterEth: KlineSeries = {
        ...eth,
        points: [
          { time: 0, value: 60 },
          { time: 10, value: 65 }
        ]
      };
      let release: (series: KlineSeries) => void = () => undefined;
      const delayed = new Promise<KlineSeries>(resolve => {
        release = resolve;
      });
      let ethCalls = 0;
      jest.mocked(fetchKlineSeries).mockImplementation(async symbol => {
        if (symbol === 'BTC') return delayedSymbol === 'BTC' ? delayed : btc;
        if (++ethCalls === 1) return delayedSymbol === 'ETH' ? delayed : eth;
        return laterEth;
      });
      let now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const basket = openPriceHook(() => useBasketSparkline(basketQuote, livePrices));
        await waitFor(() => expect(fetchKlineSeries).toHaveBeenCalledWith('ETH', '1D'));
        now += 1_000;
        const single = openPriceHook(() => useTokenSparkline('ETH'));
        await waitFor(() => expect(single.result.current).toEqual([60, 65]));
        now += 1_000;
        await act(async () => {
          release(delayedSymbol === 'BTC' ? btc : eth);
        });
        await waitFor(() => expect(basket.result.current).toEqual([expect.closeTo(1.96, 8), expect.closeTo(2.14, 8)]));

        expect(storage.get('display_klines_v1')).toEqual(
          expect.objectContaining({ 'ETH:1D:binance': expect.objectContaining({ series: laterEth }) })
        );
      } finally {
        clock.mockRestore();
      }
    }
  );

  it("draws the basket's line from its tokens' candles, fetched once per mix and re-anchored locally", async () => {
    const candles = new Map([
      ['BTC', btc],
      ['ETH', eth]
    ]);
    mockUseRetryableSWR.mockReturnValue({
      data: withObservationTimes(candles),
      mutate: jest.fn(async () => undefined)
    });

    const { result, rerender } = renderHook(
      ({ quote, prices }: { quote: typeof basketQuote; prices: typeof livePrices }) =>
        useBasketSparkline(quote, prices),
      { initialProps: { quote: basketQuote, prices: livePrices } }
    );

    expect(result.current).toEqual([1.8, 1.74]);
    const [key, fetcher, options] = mockUseRetryableSWR.mock.calls.at(-1)!;
    // The key has no price in it: a new net asset value re-anchors the line without another fetch.
    expect(key).toEqual(['display-klines', '1D', null, 'BTC', 'ETH']);
    expect(options).toEqual(expect.objectContaining({ refreshInterval: 300000, dedupingInterval: 60000 }));
    jest.mocked(fetchKlineSeries).mockResolvedValueOnce(btc).mockResolvedValueOnce(eth);
    const fetched: Map<string, { series: KlineSeries }> = await fetcher();
    expect(Array.from(fetched.values(), record => record.series)).toEqual([...candles.values()]);
    expect(fetchKlineSeries).toHaveBeenCalledTimes(2);
    expect(fetchKlineSeries).toHaveBeenCalledWith('BTC', '1D');
    expect(fetchKlineSeries).toHaveBeenCalledWith('ETH', '1D');

    jest.mocked(fetchKlineSeries).mockClear();
    const updatedQuote = { ...basketQuote, price: 4 };
    rerender({ quote: updatedQuote, prices: livePrices });
    expect(result.current).toEqual([3.6, 3.48]);
    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toEqual(['display-klines', '1D', null, 'BTC', 'ETH']);
    expect(fetchKlineSeries).not.toHaveBeenCalled();

    const updatedPrices = {
      BTC: { price: 150, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
      ETH: { price: 80, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    };
    rerender({ quote: updatedQuote, prices: updatedPrices });
    expect(result.current).toHaveLength(2);
    expect(result.current[0]).toBeCloseTo(2.6, 10);
    expect(result.current[1]).toBeCloseTo(2.56, 10);
    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toEqual(['display-klines', '1D', null, 'BTC', 'ETH']);
    expect(fetchKlineSeries).not.toHaveBeenCalled();
  });

  it('keeps the same SWR key and preserves composition order when weights are reordered', () => {
    const reordered = [
      { faucetId: 'f-eth', symbol: 'ETH', priceSymbol: 'ETH', weight: 0.4 },
      { faucetId: 'f-btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 0.6 }
    ];
    mockUseRetryableSWR.mockReturnValue({
      data: withObservationTimes([
        ['BTC', btc],
        ['ETH', eth]
      ])
    });

    const { result } = renderHook(() => useBasketSparkline({ ...basketQuote, composition: reordered }, livePrices));

    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toEqual(['display-klines', '1D', null, 'BTC', 'ETH']);
    expect(result.current).toEqual([1.8, 1.74]);
  });

  it('fetches each unique priceSymbol once across faucets sharing a priceSymbol', async () => {
    const repeated = [
      { faucetId: 'f-eth', symbol: 'ETH', priceSymbol: 'ETH', weight: 0.3 },
      { faucetId: 'f-btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 0.5 },
      { faucetId: 'f-reth', symbol: 'rETH', priceSymbol: 'ETH', weight: 0.2 }
    ];
    const candles = new Map([
      ['BTC', btc],
      ['ETH', eth]
    ]);
    mockUseRetryableSWR.mockReturnValue({
      data: withObservationTimes(candles),
      mutate: jest.fn(async () => undefined)
    });

    const { result } = renderHook(() => useBasketSparkline({ ...basketQuote, composition: repeated }, livePrices));

    const [key, fetcher] = mockUseRetryableSWR.mock.calls.at(-1)!;
    expect(key).toEqual(['display-klines', '1D', null, 'BTC', 'ETH']);
    jest.mocked(fetchKlineSeries).mockResolvedValueOnce(btc).mockResolvedValueOnce(eth);
    const fetched: Map<string, { series: KlineSeries }> = await fetcher();
    expect(Array.from(fetched.values(), record => record.series)).toEqual([...candles.values()]);
    expect(fetchKlineSeries).toHaveBeenCalledTimes(2);
    expect(fetchKlineSeries).toHaveBeenCalledWith('BTC', '1D');
    expect(fetchKlineSeries).toHaveBeenCalledWith('ETH', '1D');
    // At t=0: 2 * (0.3 * 1 + 0.5 * (100/120) + 0.2 * 1) = 2 * (0.5 + 5/12) = 11/6
    // At t=10: 2 * (0.3 * 0.8 + 0.5 * (110/120) + 0.2 * 0.8) = 2 * (0.4 + 11/24) = 103/60
    expect(result.current).toHaveLength(2);
    expect(result.current[0]).toBeCloseTo(11 / 6, 10);
    expect(result.current[1]).toBeCloseTo(103 / 60, 10);
  });

  it('fetches nothing and returns an empty line for a quote that is not a basket', () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined });

    const { result } = renderHook(() =>
      useBasketSparkline({ kind: 'market' as const, price: 2, change24h: 0, percentageChange24h: 0 }, {})
    );

    expect(result.current).toEqual([]);
    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toBeNull();
  });

  it('fetches nothing and returns an empty line for a market quote carrying a composition', () => {
    mockUseRetryableSWR.mockReturnValue({
      data: withObservationTimes([
        ['BTC', btc],
        ['ETH', eth]
      ])
    });

    const { result } = renderHook(() =>
      useBasketSparkline({ kind: 'market' as const, price: 2, change24h: 0, percentageChange24h: 0, composition }, {})
    );

    expect(result.current).toEqual([]);
    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toBeNull();
  });

  it('fetches nothing and returns an empty line when composition is empty or has an empty priceSymbol', () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined });

    const { result: emptyResult } = renderHook(() => useBasketSparkline({ ...basketQuote, composition: [] }, {}));
    expect(emptyResult.current).toEqual([]);
    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toBeNull();

    const { result: blankSymbolResult } = renderHook(() =>
      useBasketSparkline(
        {
          ...basketQuote,
          composition: [
            { faucetId: 'f-btc', symbol: 'WBTC', priceSymbol: 'BTC', weight: 0.6 },
            { faucetId: 'f-empty', symbol: 'EMPTY', priceSymbol: '', weight: 0.4 }
          ]
        },
        {}
      )
    );

    expect(blankSymbolResult.current).toEqual([]);
    expect(mockUseRetryableSWR.mock.calls.at(-1)![0]).toBeNull();
  });

  it('returns an empty line while the candles load', () => {
    mockUseRetryableSWR.mockReturnValue({ data: undefined });

    const { result } = renderHook(() => useBasketSparkline(basketQuote, {}));

    expect(result.current).toEqual([]);
  });
});
