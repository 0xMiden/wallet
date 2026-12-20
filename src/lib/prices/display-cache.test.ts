import { createElement, type ReactNode } from 'react';

import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { fetchFromStorage, putToStorage, rereadStorageCache } from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';

import type { TokenPriceInfo } from './binance';
import {
  primeCachedDisplayQuotes,
  readCachedDisplayQuotes,
  selectDisplayQuotes,
  useCachedDisplayQuotes
} from './display-cache';
import { _resetDisplayFeedForTest, peekPriceListKey, writeDisplayFeed } from './display-feed';

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  inStorageTurn: jest.requireActual('lib/miden/front/storage').inStorageTurn,
  putToStorage: jest.fn(),
  registerStorageReread: jest.requireActual('lib/miden/front/storage').registerStorageReread,
  rereadStorageCache: jest.requireActual('lib/miden/front/storage').rereadStorageCache
}));
// The network and list revision a mounted reader subscribes to.
let mockNetwork = 'mainnet';
let mockListKey: string | undefined = '';
const mockBridgeListeners = new Set<() => void>();
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => mockNetwork }));
jest.mock('lib/remote-config/runtime', () => ({
  subscribeBridgeConfig: (listener: () => void) => {
    mockBridgeListeners.add(listener);
    return () => mockBridgeListeners.delete(listener);
  }
}));
jest.mock('lib/token-list/useLoadedList', () => ({ useLoadedList: () => mockListKey }));
const mockPriceAssets = new Map([['mtst1blue', 'BLUEDW']]);
jest.mock('lib/token-list/runtime', () => ({
  peekTokenPriceAssets: () => mockPriceAssets,
  peekTokenBaskets: () => null,
  peekTokenDecimals: () => null,
  peekTokenSymbols: () => null,
  loadTokenPriceAssets: async () => mockPriceAssets
}));

beforeEach(() => {
  mockNetwork = 'mainnet';
  mockListKey = '';
  _resetDisplayFeedForTest();
  jest.mocked(putToStorage).mockReset().mockResolvedValue(undefined);
});

it('returns cached market prices up to a day old without inventing a daily change', async () => {
  const now = 1_000_000;
  jest.mocked(fetchFromStorage).mockResolvedValue({
    ETH: { priceMicro: '2501000000', fetchedAt: now - 10 },
    // Past the spend cache's 10 minutes, still a last-known price to show.
    SOL: { priceMicro: '190000000', fetchedAt: now - 3_600 },
    OLD: { priceMicro: '1000000', fetchedAt: now - 86_401 },
    BTC: { priceMicro: '90000000000', fetchedAt: now + 1 },
    BAD: { priceMicro: '-2', fetchedAt: now - 10 }
  });
  expect(await readCachedDisplayQuotes(now)).toEqual({
    ETH: { price: 2501, observedAt: (now - 10) * 1000, kind: 'market', change24h: NaN, percentageChange24h: NaN },
    SOL: { price: 190, observedAt: (now - 3_600) * 1000, kind: 'market', change24h: NaN, percentageChange24h: NaN }
  });
});

const quote = (price: number, observedAt: number, kind: TokenPriceInfo['kind'], change24h = 1): TokenPriceInfo => ({
  price,
  observedAt,
  kind,
  change24h,
  percentageChange24h: change24h
});

it('keeps the winning quote object, including a cached NaN change', () => {
  const now = 1_700_000_000_000;
  const stale = quote(2, now - 16 * 60_000, 'market', 4);
  const cached = quote(9, now - 1_000, 'market', Number.NaN);
  cached.percentageChange24h = Number.NaN;
  const fresh = quote(3, now, 'market', 1);
  const liveMap = { ETH: stale, BTC: fresh };
  expect(selectDisplayQuotes(liveMap, undefined, now)).toBe(liveMap);

  const selected = selectDisplayQuotes(liveMap, { ETH: cached }, now);
  expect(selected.ETH).toBe(cached);
  expect(selected.ETH?.change24h).toBeNaN();
  expect(selected.ETH?.percentageChange24h).toBeNaN();
  expect(selected.BTC).toBe(fresh);

  const tied = quote(8, cached.observedAt ?? now, 'basket', 2);
  expect(selectDisplayQuotes({ ETH: tied }, { ETH: cached }, now).ETH).toBe(tied);

  const nominal = quote(1, now, 'nominal', 0);
  expect(selectDisplayQuotes({ ETH: nominal }, { ETH: cached }, now).ETH).toBe(cached);
  const unusableCache = quote(8, now - 25 * 60 * 60_000, 'market', 3);
  const unchanged = { ETH: nominal, BTC: fresh };
  expect(selectDisplayQuotes(unchanged, { ETH: unusableCache }, now)).toBe(unchanged);
  expect(selectDisplayQuotes({ BTC: fresh }, { ETH: quote(8, now - 25 * 60 * 60_000, 'market', 3) }, now)).toEqual({
    BTC: fresh
  });
  expect(selectDisplayQuotes({ SOL: quote(4, now + 60_000, 'market', 1) }, { SOL: cached }, now).SOL).toBe(cached);
});

it('shows a cached quote an hour old when nothing live replaces it', () => {
  const now = 1_700_000_000_000;
  const hourOld = quote(5, now - 60 * 60_000, 'market', Number.NaN);
  expect(selectDisplayQuotes({}, { ETH: hourOld }, now).ETH).toBe(hourOld);
});

it('keeps the newer of a stored basket quote and a market-cache entry', async () => {
  const now = 1_000_000;
  const feedKey = `display_feed_v1:${getEffectiveNetworkName()}`;
  const read = (market: Record<string, { priceMicro: string; fetchedAt: number }>, basketAt: number) => {
    _resetDisplayFeedForTest();
    jest
      .mocked(fetchFromStorage)
      .mockImplementation(async key =>
        key === feedKey ? { fetchedAt: basketAt * 1000, baskets: { ETH: 2.5 }, unquoted: [], listKey: '' } : market
      );
    return readCachedDisplayQuotes(now);
  };
  const hourOld = { priceMicro: '100000000', fetchedAt: now - 3_600 };
  const sol = { priceMicro: '190000000', fetchedAt: now - 10 };
  const quotes = await read({ ETH: hourOld, SOL: sol }, now - 30);
  expect(quotes.ETH).toMatchObject({ price: 2.5, kind: 'basket', observedAt: (now - 30) * 1000 });
  expect(quotes.SOL).toMatchObject({ price: 190, kind: 'market' });
  expect((await read({ ETH: { ...hourOld, fetchedAt: now - 10 } }, now - 3_600)).ETH).toMatchObject({
    price: 100,
    kind: 'market'
  });
});

it('prefers persisted display movement to an equally recent spend-cache price', async () => {
  const seconds = 1_000_000;
  const observedAt = seconds * 1000;
  const eth = quote(100, observedAt, 'market', -5);
  const stored = new Map<string, unknown>([
    ['usd_price_cache', { ETH: { priceMicro: '100000000', fetchedAt: seconds } }]
  ]);
  jest.mocked(fetchFromStorage).mockImplementation(async key => stored.get(key) ?? null);
  jest.mocked(putToStorage).mockImplementation(async (key, value) => {
    stored.set(key, value);
  });
  await writeDisplayFeed('mainnet', { ETH: eth }, [], 'list-a', observedAt);

  _resetDisplayFeedForTest();
  expect((await readCachedDisplayQuotes(seconds, MIDEN_NETWORK_NAME.MAINNET, 'list-a')).ETH).toEqual(eth);
});

it('serves the basket stored for the subscribed network and list', async () => {
  const fetchedAt = Date.now() - 5_000;
  const feeds: Record<string, unknown> = {
    'display_feed_v1:mainnet': { fetchedAt, baskets: { BLUEDW: 2 }, unquoted: [], listKey: 'list-a' },
    'display_feed_v1:testnet': { fetchedAt, baskets: { BLUEDW: 9 }, unquoted: [], listKey: 'list-a' }
  };
  jest.mocked(fetchFromStorage).mockImplementation(async key => feeds[key]);
  mockListKey = 'list-a';
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children);
  const { result, rerender } = renderHook(() => useCachedDisplayQuotes(), { wrapper });
  await waitFor(() => expect(result.current?.BLUEDW?.price).toBe(2));

  mockNetwork = 'testnet';
  act(() => mockBridgeListeners.forEach(listener => listener()));
  await waitFor(() => expect(result.current?.BLUEDW?.price).toBe(9));

  mockListKey = 'list-b';
  rerender();
  await waitFor(() => expect(result.current?.BLUEDW).toBeUndefined());
});

// A map read for another network or list revision while the new key loads (or after its read failed).
async function switchedAway(switchKey: () => void) {
  const fetchedAt = Date.now() - 5_000;
  const stored: Record<string, unknown> = {
    usd_price_cache: { ETH: { priceMicro: '2500000000', fetchedAt: Math.floor(fetchedAt / 1000) } },
    'display_feed_v1:mainnet': { fetchedAt, baskets: { BLUEDW: 2 }, unquoted: [], listKey: 'list-a' }
  };
  jest.mocked(fetchFromStorage).mockImplementation(async key => stored[key]);
  mockListKey = 'list-a';
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children);
  const { result, rerender } = renderHook(() => useCachedDisplayQuotes(), { wrapper });
  await waitFor(() => expect(result.current?.BLUEDW?.price).toBe(2));
  expect(result.current?.ETH?.kind).toBe('market');

  jest.mocked(fetchFromStorage).mockRejectedValue(new Error('storage unavailable'));
  act(() => switchKey());
  rerender();
  await act(async () => {});
  return result.current;
}

it('drops a basket from another network and keeps its market quote', async () => {
  const quotes = await switchedAway(() => {
    mockNetwork = 'testnet';
    mockBridgeListeners.forEach(listener => listener());
  });
  expect(quotes?.BLUEDW).toBeUndefined();
  expect(quotes?.ETH).toMatchObject({ price: 2500, kind: 'market' });
});

it('drops a basket from another list revision and keeps its market quote', async () => {
  const quotes = await switchedAway(() => {
    mockListKey = 'list-b';
  });
  expect(quotes?.BLUEDW).toBeUndefined();
  expect(quotes?.ETH).toMatchObject({ price: 2500, kind: 'market' });
});

it('primes the key a mounted reader reads, so its first frame has the stored quotes', async () => {
  const listKey = peekPriceListKey('mainnet') ?? '';
  mockListKey = listKey;
  const fetchedAt = Date.now() - 5_000;
  jest
    .mocked(fetchFromStorage)
    .mockImplementation(async key =>
      key === 'display_feed_v1:mainnet' ? { fetchedAt, baskets: { BLUEDW: 3 }, unquoted: [], listKey } : undefined
    );
  await primeCachedDisplayQuotes(() => true);
  jest.mocked(fetchFromStorage).mockImplementation(() => new Promise(() => {}));
  const { result } = renderHook(() => useCachedDisplayQuotes());
  expect(result.current?.BLUEDW?.price).toBe(3);
});

it('refreshes mounted market quotes immediately after a storage clear', async () => {
  const listKey = 'wallet-cache-clear';
  mockListKey = listKey;
  const storage = new Map<string, unknown>();
  jest.mocked(fetchFromStorage).mockImplementation(async key => storage.get(key) ?? null);
  jest.mocked(putToStorage).mockImplementation(async (key, value) => {
    storage.set(key, value);
  });
  const now = Date.now();
  await writeDisplayFeed('mainnet', { ETH: quote(20, now, 'market') }, [], listKey, now);
  const { result } = renderHook(() => useCachedDisplayQuotes());
  await waitFor(() => expect(result.current?.ETH?.price).toBe(20));

  storage.clear();
  await act(async () => {
    await rereadStorageCache();
  });

  expect(result.current).toEqual({});
});

it('refreshes an already mounted empty cache as soon as its first display feed succeeds', async () => {
  const listKey = 'startup-feed-write-through';
  mockListKey = listKey;
  const stored = new Map<string, unknown>();
  jest.mocked(fetchFromStorage).mockImplementation(async key => stored.get(key) ?? null);
  jest.mocked(putToStorage).mockImplementation(async (key, value) => {
    stored.set(key, value);
  });
  const { result } = renderHook(() => useCachedDisplayQuotes());
  await waitFor(() => expect(result.current).toEqual({}));

  const now = Date.now();
  const current = quote(2, now, 'basket', -0.25);
  await act(async () => {
    await writeDisplayFeed('testnet', { BLUEDW: quote(9, now, 'basket') }, [], listKey, now);
  });
  expect(result.current).toEqual({});
  await act(async () => {
    await writeDisplayFeed('mainnet', { BLUEDW: quote(7, now, 'basket') }, [], 'another-list', now);
  });
  expect(result.current).toEqual({});

  await act(async () => {
    await writeDisplayFeed('mainnet', { BLUEDW: current }, [], listKey, now);
  });
  expect(result.current?.BLUEDW).toEqual(current);
});
