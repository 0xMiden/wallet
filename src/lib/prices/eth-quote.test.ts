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
  jest.useFakeTimers().setSystemTime(now);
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
  const prices = await feed.fetchTokenPrices(['ETH', 'SOL', 'ETH']);
  expect(prices.ETH).toEqual({
    kind: 'market',
    provider: 'kraken',
    observedAt: now,
    price: 2100,
    change24h: 100,
    percentageChange24h: 5
  });
  expect(prices.USDT?.provider).toBe('binance');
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
  const prices = await feed.fetchTokenPrices(['ETH']);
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
