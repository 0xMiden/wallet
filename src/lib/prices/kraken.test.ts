import axios from 'axios';

import type { Timeframe } from './binance';

jest.mock('axios');

let engine: typeof import('./kraken');
let http = jest.mocked(axios);
const now = Math.floor(new Date('2026-10-20T12:02:00Z').getTime() / 1000);
const referenceTime = Math.floor((now - 86400) / 300) * 300 - 300;

function candle(time: number, close: string): [number, string, string, string, string, string, string, number] {
  return [time, close, close, close, close, close, '1', 1];
}

function history(pair: string, close = '1') {
  return { data: { error: [], result: { [pair]: [candle(referenceTime, close)], last: now } } };
}

beforeEach(async () => {
  jest.resetModules();
  http = jest.mocked((await import('axios')).default);
  engine = await import('./kraken');
  http.get.mockReset();
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }).setSystemTime(now * 1000);
});

afterEach(() => {
  jest.useRealTimers();
});

it('validates the active direct USD market for PYUSD', async () => {
  http.get.mockResolvedValueOnce({
    data: {
      error: [],
      result: { PYUSDUSD: { wsname: 'PYUSD/USD', quote: 'ZUSD', status: 'online' } }
    }
  });
  expect(await engine.findKrakenUsdMarket('PYUSD')).toBe('PYUSDUSD');
  expect(http.get).toHaveBeenCalledWith('https://api.kraken.com/0/public/AssetPairs', {
    params: {},
    timeout: 10_000
  });
});

it.each([
  { wsname: 'PYUSD/USD', quote: 'ZUSD', status: 'cancel_only' },
  { wsname: 'OTHER/USD', quote: 'ZUSD', status: 'online' },
  { wsname: 'PYUSD/EUR', quote: 'ZEUR', status: 'online' }
])('rejects metadata that is not an active matching USD market', async market => {
  http.get.mockResolvedValueOnce({ data: { error: [], result: { PYUSDUSD: market } } });
  expect(await engine.findKrakenUsdMarket('PYUSD')).toBeNull();
});

it('finds no market from successful bulk metadata without a missing-pair request', async () => {
  http.get.mockResolvedValueOnce({
    data: { error: [], result: { PYUSDUSD: { wsname: 'PYUSD/USD', quote: 'ZUSD', status: 'online' } } }
  });
  expect(await engine.findKrakenUsdMarket('MISSING')).toBeNull();
  expect(await engine.findKrakenUsdMarket('bad/input')).toBeNull();
  expect(http.get).toHaveBeenCalledTimes(1);
});

it('throws request and API failures instead of treating them as absent markets', async () => {
  http.get.mockRejectedValueOnce(new Error('offline'));
  await expect(engine.findKrakenUsdMarket('PYUSD')).rejects.toThrow('offline');
  await jest.advanceTimersByTimeAsync(1000);
  http.get.mockResolvedValueOnce({ data: { error: ['EAPI:Rate limit exceeded'], result: {} } });
  await expect(engine.findKrakenUsdMarket('PYUSD')).rejects.toThrow('Rate limit exceeded');
});

it('uses a completed five-minute close for rolling 24-hour movement, not the ticker midnight open', async () => {
  http.get
    .mockResolvedValueOnce({ data: { error: [], result: { PYUSDUSD: { c: ['1.02'], o: '99' } } } })
    .mockResolvedValueOnce(history('PYUSDUSD'));
  const prices = await engine.fetchKrakenPrices(new Map([['PYUSD', 'PYUSDUSD']]));
  expect(prices.PYUSD?.price).toBe(1.02);
  expect(prices.PYUSD?.change24h).toBeCloseTo(0.02);
  expect(prices.PYUSD?.percentageChange24h).toBeCloseTo(2);
  expect(http.get).toHaveBeenLastCalledWith('https://api.kraken.com/0/public/OHLC', {
    params: { pair: 'PYUSDUSD', interval: 5, since: referenceTime },
    timeout: 10_000
  });
});

it('omits a quote when the rolling 24-hour reference is missing or stale', async () => {
  http.get.mockResolvedValueOnce({ data: { error: [], result: { PYUSDUSD: { c: ['1'] } } } }).mockResolvedValueOnce({
    data: {
      error: [],
      result: { PYUSDUSD: [candle(referenceTime - 300, '1'), candle(now, '1')], last: now }
    }
  });
  expect(await engine.fetchKrakenPrices(new Map([['PYUSD', 'PYUSDUSD']]))).toEqual({});
});

it('isolates a removed market from the other ticker and history results', async () => {
  http.get
    .mockResolvedValueOnce({ data: { error: ['EQuery:Unknown asset pair'], result: {} } })
    .mockResolvedValueOnce({ data: { error: [], result: { PYUSDUSD: { c: ['1.01'] } } } })
    .mockResolvedValueOnce(history('PYUSDUSD'));
  const beforeVersion = engine.krakenMarketCatalogVersion();
  const pending = engine.fetchKrakenPrices(
    new Map([
      ['MISSING', 'MISSINGUSD'],
      ['PYUSD', 'PYUSDUSD']
    ])
  );
  await jest.advanceTimersByTimeAsync(1000);
  const prices = await pending;
  expect(http.get.mock.calls[1]?.[1]?.params).toEqual({});
  expect(http.get).toHaveBeenCalledTimes(3);
  expect(prices.MISSING).toBeUndefined();
  expect(prices.PYUSD?.price).toBe(1.01);
  expect(engine.krakenMarketCatalogVersion()).toBeGreaterThan(beforeVersion);
});

it('invalidates cached AssetPairs metadata on single-pair unknown market and refreshes on next lookup', async () => {
  http.get
    .mockResolvedValueOnce({
      data: { error: [], result: { OLDUSD: { wsname: 'OLD/USD', quote: 'ZUSD', status: 'online' } } }
    })
    .mockResolvedValueOnce({ data: { error: ['EQuery:Unknown asset pair'], result: {} } })
    .mockResolvedValueOnce({
      data: { error: [], result: { NEWUSD: { wsname: 'NEW/USD', quote: 'ZUSD', status: 'online' } } }
    });

  const beforeVersion = engine.krakenMarketCatalogVersion();
  expect(await engine.findKrakenUsdMarket('OLD')).toBe('OLDUSD');
  await jest.advanceTimersByTimeAsync(1000);
  expect(await engine.fetchKrakenPrices(new Map([['OLD', 'OLDUSD']]))).toEqual({});
  expect(engine.krakenMarketCatalogVersion()).toBeGreaterThan(beforeVersion);
  await jest.advanceTimersByTimeAsync(1000);
  expect(await engine.findKrakenUsdMarket('NEW')).toBe('NEWUSD');
  expect(http.get.mock.calls.filter(([url]) => url.endsWith('/AssetPairs'))).toHaveLength(2);
});

it('does not return a quote when current price or reference is invalid', async () => {
  http.get.mockResolvedValueOnce({ data: { error: [], result: { PYUSDUSD: { c: ['Infinity'] } } } });
  expect(await engine.fetchKrakenPrices(new Map([['PYUSD', 'PYUSDUSD']]))).toEqual({});
  await jest.advanceTimersByTimeAsync(1000);
  http.get
    .mockResolvedValueOnce({ data: { error: [], result: { PYUSDUSD: { c: ['1'] } } } })
    .mockResolvedValueOnce(history('PYUSDUSD', 'NaN'));
  expect(await engine.fetchKrakenPrices(new Map([['PYUSD', 'PYUSDUSD']]))).toEqual({});
});

it('returns partial prices when one history request fails', async () => {
  http.get
    .mockResolvedValueOnce({
      data: { error: [], result: { PYUSDUSD: { c: ['1.01'] }, OTHERUSD: { c: ['2'] } } }
    })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(history('OTHERUSD'));
  const pending = engine.fetchKrakenPrices(
    new Map([
      ['PYUSD', 'PYUSDUSD'],
      ['OTHER', 'OTHERUSD']
    ])
  );
  await jest.advanceTimersByTimeAsync(250);
  const prices = await pending;
  expect(prices.PYUSD).toBeUndefined();
  expect(prices.OTHER?.price).toBe(2);
});

it('makes no request for an empty market map and does not repeat a failed ticker batch', async () => {
  expect(await engine.fetchKrakenPrices(new Map())).toEqual({});
  expect(http.get).not.toHaveBeenCalled();
  http.get.mockRejectedValueOnce(new Error('offline'));
  expect(await engine.fetchKrakenPrices(new Map([['PYUSD', 'PYUSDUSD']]))).toEqual({});
  expect(http.get).toHaveBeenCalledTimes(1);
});

it('shares overlapping quotes and reuses the rolling window for the 1D chart', async () => {
  const pair = 'SOLUSD';
  const markets = new Map([['SOL', pair]]);
  http.get.mockResolvedValueOnce({ data: { error: [], result: { [pair]: { c: ['3'] } } } }).mockResolvedValueOnce({
    data: { error: [], result: { [pair]: [candle(referenceTime, '2'), candle(now - 60, '3')] } }
  });
  const [first, second] = await Promise.all([engine.fetchKrakenPrices(markets), engine.fetchKrakenPrices(markets)]);
  expect(first.SOL?.price).toBe(3);
  expect(second).toEqual(first);
  expect(await engine.fetchKrakenKlineData(pair, '1D')).toEqual([{ time: (now - 60) * 1000, value: 3 }]);
  expect(http.get).toHaveBeenCalledTimes(2);

  await jest.advanceTimersByTimeAsync(300_000);
  http.get.mockResolvedValueOnce({ data: { error: [], result: { [pair]: [candle(now + 240, '4')] } } });
  expect(await engine.fetchKrakenKlineData(pair, '1D')).toEqual([{ time: (now + 240) * 1000, value: 4 }]);
  expect(http.get).toHaveBeenCalledTimes(3);
});

it('settles finished and omitted pairs without waiting for slower pairs in the same batch', async () => {
  let releaseSlow: (() => void) | undefined;
  const pairOf = (config: { params?: unknown } | undefined) =>
    typeof config?.params === 'object' && config.params !== null && 'pair' in config.params
      ? config.params.pair
      : undefined;
  http.get.mockImplementation(async (url, config) => {
    if (url.endsWith('/Ticker')) {
      return { data: { error: [], result: { FASTUSD: { c: ['2'] }, SLOWUSD: { c: ['5'] } } } };
    }
    if (pairOf(config) === 'SLOWUSD') {
      await new Promise<void>(resolve => {
        releaseSlow = resolve;
      });
      return history('SLOWUSD');
    }
    return history('FASTUSD');
  });

  const batch = engine.fetchKrakenPrices(
    new Map([
      ['MISSING', 'MISSINGUSD'],
      ['FAST', 'FASTUSD'],
      ['SLOW', 'SLOWUSD']
    ])
  );
  let missingResult: Record<string, unknown> | undefined;
  let fastResult: Record<string, { price: number }> | undefined;
  let slowSettled = false;
  const missingOnly = engine.fetchKrakenPrices(new Map([['MISSING', 'MISSINGUSD']])).then(result => {
    missingResult = result;
  });
  const fastOnly = engine.fetchKrakenPrices(new Map([['FAST', 'FASTUSD']])).then(result => {
    fastResult = result;
  });
  const trackedBatch = batch.then(result => {
    slowSettled = true;
    return result;
  });
  await jest.advanceTimersByTimeAsync(250);
  expect(missingResult).toEqual({});
  expect(fastResult?.FAST?.price).toBe(2);
  expect(slowSettled).toBe(false);
  releaseSlow?.();
  await Promise.all([missingOnly, fastOnly]);
  expect((await trackedBatch).SLOW?.price).toBe(5);
});

it('does not clear a newer 1D history window when an older queued quote finishes across a boundary', async () => {
  const nextWindowNow = Math.floor(now / 300) * 300 + 301;
  const nextReference = Math.floor((nextWindowNow - 86400) / 300) * 300 - 300;
  const pairOf = (config: { params?: unknown } | undefined) =>
    typeof config?.params === 'object' && config.params !== null && 'pair' in config.params
      ? config.params.pair
      : undefined;
  let releaseFirstHistory: (() => void) | undefined;
  let releaseSecondHistory: (() => void) | undefined;
  http.get.mockImplementation(async (url, config) => {
    if (url.endsWith('/Ticker')) {
      return { data: { error: [], result: { AUSD: { c: ['2'] }, BUSD: { c: ['3'] }, DUSD: { c: ['4'] } } } };
    }
    const pair = pairOf(config);
    if (pair === 'AUSD') {
      await new Promise<void>(resolve => {
        releaseFirstHistory = resolve;
      });
      return history('AUSD');
    }
    if (pair === 'BUSD') {
      await new Promise<void>(resolve => {
        releaseSecondHistory = resolve;
      });
      return history('BUSD');
    }
    if (pair === 'CUSD') {
      return { data: { error: [], result: { CUSD: [candle(nextReference, '5'), candle(nextWindowNow - 60, '6')] } } };
    }
    return history('DUSD');
  });

  const prices = engine.fetchKrakenPrices(
    new Map([
      ['A', 'AUSD'],
      ['B', 'BUSD'],
      ['D', 'DUSD']
    ])
  );
  await jest.advanceTimersByTimeAsync(250);
  // Move across the 5-minute window boundary while DUSD has not yet been pulled with the old observedAt.
  jest.setSystemTime(nextWindowNow * 1000);
  const firstChart = engine.fetchKrakenKlineData('CUSD', '1D');
  releaseFirstHistory?.();
  releaseSecondHistory?.();
  await jest.advanceTimersByTimeAsync(1000);
  expect((await prices).D?.price).toBe(4);
  expect(await firstChart).toEqual([{ time: (nextWindowNow - 60) * 1000, value: 6 }]);
  expect(await engine.fetchKrakenKlineData('CUSD', '1D')).toEqual([{ time: (nextWindowNow - 60) * 1000, value: 6 }]);
  expect(http.get.mock.calls.filter(([, config]) => pairOf(config) === 'CUSD')).toHaveLength(1);
  // DUSD's old-window read must not have poisoned the new window's dailyHistory cache.
  http.get.mockResolvedValueOnce({
    data: { error: [], result: { DUSD: [candle(nextReference, '7'), candle(nextWindowNow - 60, '8')] } }
  });
  await jest.advanceTimersByTimeAsync(1000);
  expect(await engine.fetchKrakenKlineData('DUSD', '1D')).toEqual([{ time: (nextWindowNow - 60) * 1000, value: 8 }]);
  const dusdCalls = http.get.mock.calls.filter(([, config]) => pairOf(config) === 'DUSD');
  expect(dusdCalls).toHaveLength(2);
  expect(dusdCalls[0]?.[1]?.params).toMatchObject({ since: referenceTime });
  expect(dusdCalls[1]?.[1]?.params).toMatchObject({ since: nextReference });
});

it.each([
  ['empty array', { result: { SOLUSD: [] } }],
  ['unrecognized shape', { result: {} }]
])('does not cache %s 1D OHLC responses within the same window', async (_label, body) => {
  http.get
    .mockResolvedValueOnce({ data: { error: [], ...body } })
    .mockResolvedValueOnce({ data: { error: [], result: { SOLUSD: [candle(now - 60, '3')] } } });
  expect(await engine.fetchKrakenKlineData('SOLUSD', '1D')).toEqual([]);
  await jest.advanceTimersByTimeAsync(1000);
  expect(await engine.fetchKrakenKlineData('SOLUSD', '1D')).toEqual([{ time: (now - 60) * 1000, value: 3 }]);
  expect(http.get).toHaveBeenCalledTimes(2);
});

it('uses one bulk ticker for large lists and prices only the requested pairs', async () => {
  const markets = new Map(Array.from({ length: 60 }, (_, i) => [`A${i}`, `A${i}USD`]));
  const beforeVersion = engine.krakenMarketCatalogVersion();
  // An empty bulk response while no cooldown is active must not invalidate the catalog.
  http.get.mockResolvedValueOnce({ data: { error: [], result: {} } });
  await engine.fetchKrakenPrices(markets);
  expect(engine.krakenMarketCatalogVersion()).toBe(beforeVersion);

  await jest.advanceTimersByTimeAsync(1000);
  http.get
    .mockResolvedValueOnce({ data: { error: [], result: { A59USD: { c: ['2'] }, EXTRAUSD: { c: ['8'] } } } })
    .mockResolvedValueOnce(history('A59USD'));
  const prices = await engine.fetchKrakenPrices(markets);
  expect(Object.keys(prices)).toEqual(['A59']);
  expect(http.get.mock.calls[1]?.[1]?.params).toEqual({});
  expect(http.get).toHaveBeenCalledTimes(3);
  // First non-empty bulk omission invalidates once; repeated omissions within 5 minutes do not.
  const firstInvalidated = engine.krakenMarketCatalogVersion();
  expect(firstInvalidated).toBeGreaterThan(beforeVersion);

  await jest.advanceTimersByTimeAsync(1000);
  http.get.mockResolvedValueOnce({ data: { error: [], result: { A59USD: { c: ['2'] } } } });
  await engine.fetchKrakenPrices(markets);
  expect(engine.krakenMarketCatalogVersion()).toBe(firstInvalidated);

  // Explicit EQuery:Unknown asset pair still invalidates immediately during cooldown.
  await jest.advanceTimersByTimeAsync(1000);
  http.get.mockResolvedValueOnce({ data: { error: ['EQuery:Unknown asset pair'], result: {} } });
  await engine.fetchKrakenPrices(new Map([['DEAD', 'DEADUSD']]));
  const afterExplicit = engine.krakenMarketCatalogVersion();
  expect(afterExplicit).toBeGreaterThan(firstInvalidated);

  // After the 5-minute cooldown expires, bulk omission invalidates again.
  await jest.advanceTimersByTimeAsync(5 * 60_000);
  http.get
    .mockResolvedValueOnce({ data: { error: [], result: { A59USD: { c: ['2'] } } } })
    .mockResolvedValueOnce(history('A59USD'));
  await engine.fetchKrakenPrices(markets);
  expect(engine.krakenMarketCatalogVersion()).toBeGreaterThan(afterExplicit);
});

it('limits history reads across overlapping refreshes and charts, including the same pair on different ranges', async () => {
  const starts: number[] = [];
  let active = 0;
  let peak = 0;
  http.get.mockImplementation(async url => {
    if (url.endsWith('/Ticker')) return { data: { error: [], result: { AUSD: { c: ['2'] }, BUSD: { c: ['2'] } } } };
    starts.push(Date.now() - now * 1000);
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 750));
    active--;
    return history('CANONICAL');
  });
  const quotes = engine.fetchKrakenPrices(
    new Map([
      ['A', 'AUSD'],
      ['B', 'BUSD']
    ])
  );
  await jest.advanceTimersByTimeAsync(0);
  const first = engine.fetchKrakenKlineData('CUSD', '1H');
  const second = engine.fetchKrakenKlineData('CUSD', '1W');
  await jest.advanceTimersByTimeAsync(3000);
  await Promise.all([quotes, first, second]);
  expect(peak).toBe(2);
  expect(http.get.mock.calls.slice(1).map(([, config]) => config?.params)).toEqual(
    ['AUSD', 'BUSD', 'CUSD', 'CUSD'].map(pair => expect.objectContaining({ pair }))
  );
  expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(250);
  expect(starts[3]! - starts[2]!).toBeGreaterThanOrEqual(1000);
  expect((await quotes).B?.observedAt).toBe(now * 1000);
});

it('does not block unrelated pairs or break global spacing during same-pair OHLC cooldowns', async () => {
  const starts: Array<{ pair: unknown; at: number }> = [];
  const startTime = Date.now();
  const pairOf = (config: { params?: unknown } | undefined) =>
    typeof config?.params === 'object' && config.params !== null && 'pair' in config.params
      ? config.params.pair
      : undefined;
  http.get.mockImplementation(async (_url, config) => {
    const pair = pairOf(config);
    starts.push({ pair, at: Date.now() - startTime });
    return history(typeof pair === 'string' ? pair : 'CUSD');
  });

  const c1 = engine.fetchKrakenKlineData('CUSD', '1H');
  const c2 = engine.fetchKrakenKlineData('CUSD', '1W');
  const c3 = engine.fetchKrakenKlineData('CUSD', '1M');
  const c4 = engine.fetchKrakenKlineData('CUSD', '1Y');
  const d1 = engine.fetchKrakenKlineData('DUSD', '1H');
  await jest.advanceTimersByTimeAsync(3500);
  await Promise.all([c1, c2, c3, c4, d1]);

  const dStart = starts.find(entry => entry.pair === 'DUSD')!.at;
  const cStarts = starts.filter(entry => entry.pair === 'CUSD').map(entry => entry.at);
  expect(dStart).toBe(250);
  expect(cStarts[1]! - cStarts[0]!).toBeGreaterThanOrEqual(1000);
  expect(cStarts[2]! - cStarts[1]!).toBeGreaterThanOrEqual(1000);
  expect(cStarts[3]! - cStarts[2]!).toBeGreaterThanOrEqual(1000);
  for (let i = 1; i < starts.length; i++) {
    expect(starts[i]!.at - starts[i - 1]!.at).toBeGreaterThanOrEqual(250);
  }
});

it('does not stall marketQueue or historyQueue after a backward wall-clock jump', async () => {
  const shiftedRef = Math.floor((now - 3600 - 86400) / 300) * 300 - 300;
  http.get
    .mockResolvedValueOnce({
      data: { error: [], result: { SOLUSD: { wsname: 'SOL/USD', quote: 'ZUSD', status: 'online' } } }
    })
    .mockResolvedValueOnce(history('SOLUSD'))
    .mockResolvedValueOnce({ data: { error: [], result: { SOLUSD: { c: ['2'] } } } })
    .mockResolvedValueOnce({ data: { error: [], result: { SOLUSD: [candle(shiftedRef, '1')], last: now } } })
    .mockResolvedValueOnce(history('SOLUSD'));

  expect(await engine.findKrakenUsdMarket('SOL')).toBe('SOLUSD');
  await engine.fetchKrakenKlineData('SOLUSD', '1H');
  jest.setSystemTime((now - 3600) * 1000);
  await jest.advanceTimersByTimeAsync(1000);
  expect((await engine.fetchKrakenPrices(new Map([['SOL', 'SOLUSD']]))).SOL?.price).toBe(2);
  expect(http.get).toHaveBeenCalledTimes(4);
  await jest.advanceTimersByTimeAsync(1000);
  await engine.fetchKrakenKlineData('SOLUSD', '1W');
  expect(http.get).toHaveBeenCalledTimes(5);
});

it('pauses queued and new calls after a Kraken rate limit and resumes on a later refresh', async () => {
  http.get
    .mockResolvedValueOnce({ data: { error: [], result: { AUSD: { c: ['3'] }, BUSD: { c: ['2'] } } } })
    .mockResolvedValueOnce({ data: { error: ['EAPI:Rate limit exceeded'] } });
  const prices = engine.fetchKrakenPrices(
    new Map([
      ['A', 'AUSD'],
      ['B', 'BUSD']
    ])
  );
  await jest.advanceTimersByTimeAsync(250);
  expect(await prices).toEqual({});
  expect(await engine.fetchKrakenPrices(new Map([['C', 'CUSD']]))).toEqual({});
  expect(http.get).toHaveBeenCalledTimes(2);

  await jest.advanceTimersByTimeAsync(30_000);
  http.get
    .mockResolvedValueOnce({ data: { error: [], result: { AUSD: { c: ['3'] } } } })
    .mockResolvedValueOnce(history('AUSD'));
  expect((await engine.fetchKrakenPrices(new Map([['A', 'AUSD']]))).A?.price).toBe(3);
});

it.each([
  ['seconds', '60', 60_000],
  ['short seconds floored', '1', 30_000],
  ['HTTP date', new Date((now + 60) * 1000).toUTCString(), 60_000],
  ['past HTTP date floored', new Date((now - 60) * 1000).toUTCString(), 30_000],
  ['oversized seconds capped', '86400', 300_000],
  ['overflowing seconds capped', '9'.repeat(400), 300_000],
  ['far-future HTTP date capped', 'Wed, 01 Jan 2099 00:00:00 GMT', 300_000],
  ['scientific notation rejected', '1e9', 30_000],
  ['negative seconds rejected', '-5', 30_000],
  ['non-GMT date rejected', '2099-01-01', 30_000],
  ['empty header', '', 30_000],
  ['missing header', undefined, 30_000]
])('pauses both market discovery and history on HTTP 429 with Retry-After in %s', async (_format, header, pause) => {
  http.isAxiosError.mockReturnValueOnce(true);
  http.get.mockRejectedValueOnce({ response: { status: 429, headers: { 'retry-after': header } } });
  await expect(engine.findKrakenUsdMarket('SOL')).rejects.toMatchObject({ response: { status: 429 } });
  // A backward wall-clock jump must not extend the active pause.
  jest.setSystemTime((now - 3600) * 1000);
  await jest.advanceTimersByTimeAsync(Number(pause) - 1);
  expect(await engine.fetchKrakenKlineData('SOLUSD', '1H')).toEqual([]);
  expect(http.get).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  http.get.mockResolvedValueOnce(history('SOLUSD'));
  await engine.fetchKrakenKlineData('SOLUSD', '1H');
  expect(http.get).toHaveBeenCalledTimes(2);
});

it.each<[Timeframe, number, number]>([
  ['1H', 1, 3600],
  ['1D', 5, 86400],
  ['1W', 60, 7 * 86400],
  ['1M', 240, 30 * 86400],
  ['1Y', 1440, 365 * 86400]
])('uses the %s interval and filters points outside the requested range', async (frame, interval, seconds) => {
  http.get.mockResolvedValueOnce({
    data: {
      error: [],
      result: {
        PYUSDUSD: [candle(now - seconds - 1, '1'), candle(now - 60, '1.01'), candle(now + 1, '1')],
        last: now
      }
    }
  });
  expect(await engine.fetchKrakenKlineData('PYUSDUSD', frame)).toEqual([{ time: (now - 60) * 1000, value: 1.01 }]);
  expect(http.get).toHaveBeenLastCalledWith('https://api.kraken.com/0/public/OHLC', {
    params: { pair: 'PYUSDUSD', interval, since: frame === '1D' ? referenceTime : now - seconds },
    timeout: 10_000
  });
});

it('uses daily OHLC points for YTD and accepts a canonical response pair', async () => {
  const start = Math.floor(new Date(2026, 0, 1).getTime() / 1000);
  http.get.mockResolvedValueOnce({
    data: { error: [], result: { CANONICAL: [candle(start, '1.01')], last: now } }
  });
  expect(await engine.fetchKrakenKlineData('ALIAS', 'YTD')).toEqual([{ time: start * 1000, value: 1.01 }]);
  expect(http.get).toHaveBeenLastCalledWith('https://api.kraken.com/0/public/OHLC', {
    params: { pair: 'ALIAS', interval: 1440, since: start },
    timeout: 10_000
  });
});

it('returns no chart points on a request failure', async () => {
  http.get.mockRejectedValueOnce(new Error('offline'));
  expect(await engine.fetchKrakenKlineData('PYUSDUSD', '1D')).toEqual([]);
});

it('shares bulk discovery across callers and accepts unrelated listings without a display name', async () => {
  http.get.mockResolvedValueOnce({
    data: {
      error: [],
      result: {
        PYUSDUSD: { wsname: 'PYUSD/USD', quote: 'ZUSD', status: 'online' },
        EXTRA: { quote: 'SPECIAL', status: 'online' }
      }
    }
  });
  expect(await Promise.all([engine.findKrakenUsdMarket('PYUSD'), engine.findKrakenUsdMarket('IETH')])).toEqual([
    'PYUSDUSD',
    null
  ]);
  expect(await engine.findKrakenUsdMarket('MISSING')).toBeNull();
  expect(http.get).toHaveBeenCalledTimes(1);
});

it.each([{}, null, { BROKEN: { wsname: 'PYUSD/USD' } }])(
  'does not cache malformed market metadata as absence',
  async result => {
    http.get.mockResolvedValueOnce({ data: { error: [], result } });
    await expect(engine.findKrakenUsdMarket('PYUSD')).rejects.toThrow('metadata is invalid');
    await jest.advanceTimersByTimeAsync(1000);
    http.get.mockResolvedValueOnce({
      data: { error: [], result: { PYUSDUSD: { wsname: 'PYUSD/USD', quote: 'ZUSD', status: 'online' } } }
    });
    expect(await engine.findKrakenUsdMarket('PYUSD')).toBe('PYUSDUSD');
    expect(http.get).toHaveBeenCalledTimes(2);
  }
);
