import axios from 'axios';

import { swapMinimumError } from 'lib/miden/swap/minimum';

jest.mock('axios');

let http = jest.mocked(axios);
let feed: typeof import('./feed');
const pair = { symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT', status: 'TRADING' };
const eth = { symbol: 'ETHUSDT', lastPrice: '2000', priceChange: '0' };
const usd = { symbol: 'USDTUSD', lastPrice: '1', priceChange: '0' };
const now = Date.UTC(2026, 11, 23, 12, 0);

beforeEach(async () => {
  jest.resetModules();
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }).setSystemTime(now);
  http = jest.mocked((await import('axios')).default);
  http.get.mockReset();
  feed = await import('./feed');
});

function mockKrakenEthUsd() {
  // The Kraken market identifier differs from the verified price symbol.
  http.get
    .mockResolvedValueOnce({
      data: { error: [], result: { XETHZUSD: { wsname: 'ETH/USD', status: 'online', quote: 'ZUSD' } } }
    })
    .mockResolvedValueOnce({ data: { error: [], result: { XETHZUSD: { c: ['2100'] } } } })
    .mockResolvedValueOnce({
      data: { error: [], result: { XETHZUSD: [[now / 1000 - 86400 - 300, '0', '0', '0', '2000']] } }
    });
}

it('recovers ETH/USD after a Binance outage, then returns to Binance without changing the swap minimum', async () => {
  http.get.mockRejectedValueOnce(new Error('exchangeInfo timeout')).mockResolvedValueOnce({ data: [usd] });
  mockKrakenEthUsd();
  const pending = feed.fetchTokenPrices(['ETH', 'SOL', 'ETH']);
  await jest.advanceTimersByTimeAsync(1000);
  const prices = await pending;
  expect(prices.ETH).toEqual({
    kind: 'market',
    provider: 'kraken',
    observedAt: now + 1000,
    price: 2100,
    change24h: 100,
    percentageChange24h: 5
  });
  expect(prices.USDT?.provider).toBe('binance');
  expect(prices.USDT?.observedAt).toBe(now);
  expect(prices.SOL).toBeUndefined();
  expect(feed.hasNoUsdMarket('ETH')).toBe(false);
  expect(swapMinimumError('0.0071', prices.ETH)).toBeUndefined();
  expect(swapMinimumError('0.0004', prices.ETH)).toBe('swapBelowMinimum');

  http.get.mockResolvedValueOnce({ data: { symbols: [pair] } }).mockResolvedValueOnce({ data: [eth, usd] });
  expect((await feed.fetchTokenPrices(['ETH'])).ETH).toMatchObject({ provider: 'binance', price: 2000 });
  expect(http.get).toHaveBeenCalledTimes(7);
});

it('uses the direct USD quote when Binance has ETH/USDT but no USDT/USD conversion', async () => {
  http.get.mockResolvedValueOnce({ data: { symbols: [pair] } }).mockResolvedValueOnce({ data: [eth] });
  mockKrakenEthUsd();
  const pending = feed.fetchTokenPrices(['ETH']);
  await jest.advanceTimersByTimeAsync(1000);
  const prices = await pending;
  expect(prices.ETH).toMatchObject({ provider: 'kraken', price: 2100 });
  expect(prices.USDT).toBeUndefined();
});

it('keeps the minimum closed when the USD conversion and the direct USD quote both fail', async () => {
  http.get.mockImplementation(async url => {
    if (url.endsWith('/exchangeInfo')) return { data: { symbols: [pair] } };
    if (url.endsWith('/ticker/24hr')) return { data: [eth] };
    throw new Error('Kraken unavailable');
  });
  const prices = await feed.fetchTokenPrices(['ETH']);
  expect(http.get.mock.calls.some(([url]) => url.startsWith('https://api.kraken.com/'))).toBe(true);
  expect(swapMinimumError('0.0071', prices.ETH)).toBe('swapMinimumPriceUnavailable');
  expect(feed.hasNoUsdMarket('ETH')).toBe(false);
});

it('recovers multiple swaps in one batch, matching the Kraken names for BTC and DOGE', async () => {
  const active = { status: 'online', quote: 'ZUSD' };
  http.get
    .mockRejectedValueOnce(new Error('exchangeInfo timeout'))
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({
      data: {
        error: [],
        result: {
          XXBTZUSD: { ...active, wsname: 'XBT/USD' },
          SOLUSD: { ...active, wsname: 'SOL/USD' },
          XXDGZUSD: { ...active, wsname: 'XDG/USD' }
        }
      }
    })
    .mockResolvedValueOnce({
      data: { error: [], result: { XXBTZUSD: { c: ['50000'] }, SOLUSD: { c: ['100'] }, XXDGZUSD: { c: ['0.1'] } } }
    })
    .mockResolvedValue({
      data: { error: [], result: { CANONICAL: [[now / 1000 - 86400 - 300, '0', '0', '0', '1']] } }
    });

  const pending = feed.fetchTokenPrices(['BTC', 'SOL', 'DOGE', 'SOL', 'MISSING']);
  await jest.advanceTimersByTimeAsync(999);
  expect(http.get).toHaveBeenCalledTimes(3);
  await jest.advanceTimersByTimeAsync(501);
  const prices = await pending;
  expect(http.get.mock.calls[3]?.[1]?.params).toEqual({ pair: 'XXBTZUSD,SOLUSD,XXDGZUSD' });
  expect(http.get).toHaveBeenCalledTimes(7);
  expect(prices.BTC?.price).toBe(50000);
  expect(prices.DOGE?.price).toBe(0.1);
  expect(prices.SOL).toMatchObject({ price: 100, observedAt: now + 1000, provider: 'kraken' });
  expect(swapMinimumError('0.01', prices.SOL)).toBeUndefined();
  expect(swapMinimumError('0.009', prices.SOL)).toBe('swapBelowMinimum');
  expect(swapMinimumError('1', prices.MISSING)).toBe('swapMinimumPriceUnavailable');
  const chart = await feed.fetchSourcedKlineSeries('SOL', '1D', prices.SOL?.provider);
  expect(chart.series.stepMs).toBe(300_000);
  expect(http.get).toHaveBeenCalledTimes(7);
});

it('shares a failed Kraken catalog request across the whole list and tries again next time', async () => {
  const symbols = ['BTC', 'SOL', 'ETH', 'ARB', 'DOGE', 'USDT', 'ADA'];
  http.get.mockImplementation(async url => {
    if (url.endsWith('/ticker/24hr')) return { data: [] };
    throw new Error('offline');
  });
  expect(await feed.fetchTokenPrices(symbols)).toEqual({});
  expect(http.get.mock.calls.filter(([url]) => url.endsWith('/AssetPairs'))).toHaveLength(1);
  expect(symbols.some(feed.hasNoUsdMarket)).toBe(false);
  await jest.advanceTimersByTimeAsync(1000);
  await feed.fetchTokenPrices(symbols);
  expect(http.get.mock.calls.filter(([url]) => url.endsWith('/AssetPairs'))).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(1000);
  const chart = await feed.fetchSourcedKlineSeries('BTC', 'YTD', 'kraken');
  expect(chart.series).toEqual({ points: [], stepMs: 86400_000 });
});
