import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';

import type { TokenPrices } from './binance';
import { fetchTokenPrices } from './feed';
import {
  getPriceMicro,
  isCoveredSymbol,
  prefetchUsdPrices,
  readCachedUsdPrice,
  toPriceMicro,
  writeUsdPriceCache,
  __resetUsdPriceCacheForTests
} from './usd';

jest.mock('lib/miden/swap/tokens', () => ({ getPriceSymbols: () => ['ARB'] }));
jest.mock('./feed', () => ({ fetchTokenPrices: jest.fn() }));
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  putToStorage: jest.fn(),
  inStorageTurn: jest.fn((_name: string, operation: () => Promise<unknown>) => operation())
}));

const mockedTurn = jest.mocked(inStorageTurn);

const mockedFetch = jest.mocked(fetchTokenPrices);
const mockedRead = jest.mocked(fetchFromStorage);
const mockedWrite = jest.mocked(putToStorage);

beforeEach(() => {
  jest.clearAllMocks();
  __resetUsdPriceCacheForTests();
  mockedRead.mockResolvedValue(null);
  mockedWrite.mockResolvedValue(undefined);
  mockedFetch.mockResolvedValue({});
});

/**
 * Sets `MIDEN_E2E_TEST` to `'true'` for the duration of `fn`, then restores whatever value the
 * environment actually had before - never unconditionally deletes it. `dotenv/config` runs in
 * jest's `setupFiles`, so a developer whose own `.env` sets this flag would otherwise have it
 * silently stripped for the rest of the worker the first time a test here used `delete`.
 */
const withE2eFlagSet = async (fn: () => void | Promise<void>): Promise<void> => {
  const previous = process.env.MIDEN_E2E_TEST;
  process.env.MIDEN_E2E_TEST = 'true';
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.MIDEN_E2E_TEST;
    else process.env.MIDEN_E2E_TEST = previous;
  }
};

describe('coverage', () => {
  it('covers exactly the feed symbols', () => {
    expect(isCoveredSymbol('ETH')).toBe(true);
    expect(isCoveredSymbol('USDC')).toBe(true);
    expect(isCoveredSymbol('MIDEN')).toBe(false);
  });

  it('does not treat inherited object properties as covered', () => {
    expect(isCoveredSymbol('toString')).toBe(false);
    expect(isCoveredSymbol('constructor')).toBe(false);
  });

  it.each(['TST', 'SWPA', 'SWPB'])('covers fixture %s only inside an E2E build', async symbol => {
    expect(isCoveredSymbol(symbol)).toBe(false);
    await withE2eFlagSet(() => {
      expect(isCoveredSymbol(symbol)).toBe(true);
    });
  });
});

describe('toPriceMicro', () => {
  it('scales a price to micro-dollars', () => {
    expect(toPriceMicro(4321.55)).toBe(4_321_550_000n);
  });

  it('rejects a price that is not a usable number', () => {
    expect(toPriceMicro(0)).toBeUndefined();
    expect(toPriceMicro(-1)).toBeUndefined();
    expect(toPriceMicro(Number.NaN)).toBeUndefined();
    expect(toPriceMicro(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it('rejects a positive price that rounds down to zero micro-dollars', () => {
    // Passes the `price <= 0` guard (0.0000001 is positive) but scales to 0.1 micro-dollars,
    // which rounds to 0 - the ternary's other branch, distinct from the guard above.
    expect(toPriceMicro(0.0000001)).toBeUndefined();
  });
});

describe('getPriceMicro', () => {
  it('returns a fresh cached price without fetching', async () => {
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '4000000000', fetchedAt: 1_000 } });

    await expect(getPriceMicro('ETH', 1_100)).resolves.toBe(4_000_000_000n);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('refetches when the cached entry is older than the freshness bound', async () => {
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '4000000000', fetchedAt: 1_000 } });
    mockedFetch.mockResolvedValue({
      ETH: { price: 4100, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    });

    await expect(getPriceMicro('ETH', 1_000 + 601)).resolves.toBe(4_100_000_000n);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable when the feed answers with nothing', async () => {
    mockedFetch.mockResolvedValue({});

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBeUndefined();
  });

  it('reports unavailable when the feed throws', async () => {
    mockedFetch.mockRejectedValue(new Error('offline'));

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBeUndefined();
  });

  it('fetches each requested asset across concurrent callers', async () => {
    mockedFetch.mockResolvedValue({
      ETH: { price: 4100, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
      BTC: { price: 90000, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    });

    const [eth, btc] = await Promise.all([getPriceMicro('ETH', 1_000), getPriceMicro('BTC', 1_000)]);

    expect(eth).toBe(4_100_000_000n);
    expect(btc).toBe(90_000_000_000n);
    expect(mockedFetch).toHaveBeenCalledWith(['ETH']);
    expect(mockedFetch).toHaveBeenCalledWith(['BTC']);
  });

  it('persists a refreshed price for the other realm to read', async () => {
    mockedFetch.mockResolvedValue({
      ETH: { price: 4100, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    });

    await getPriceMicro('ETH', 1_000);

    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {
      ETH: { priceMicro: '4100000000', fetchedAt: 1_000 }
    });
  });

  it('ignores a malformed cache entry rather than trusting it', async () => {
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '4000.5', fetchedAt: 1_000 } });

    await expect(getPriceMicro('ETH', 1_050)).resolves.toBeUndefined();
  });

  it('ignores a null cache entry rather than crashing', async () => {
    mockedRead.mockResolvedValue({ ETH: null });

    await expect(getPriceMicro('ETH', 1_050)).resolves.toBeUndefined();
  });

  it.each(['TST', 'SWPA', 'SWPB'])('prices fixture %s at one dollar without cache or feed', async symbol => {
    await withE2eFlagSet(async () => {
      await expect(getPriceMicro(symbol, 1_000)).resolves.toBe(1_000_000n);
    });
    expect(mockedRead).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each(['TST', 'SWPA', 'SWPB'])('leaves fixture %s unpriced outside an E2E build', async symbol => {
    await expect(getPriceMicro(symbol, 1_000)).resolves.toBeUndefined();
  });

  it('treats a cache read failure as empty rather than letting it crash the lookup', async () => {
    mockedRead.mockRejectedValue(new Error('storage offline'));
    mockedFetch.mockResolvedValue({
      ETH: { price: 4100, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    });

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBe(4_100_000_000n);
  });

  it('drops a covered symbol whose feed price cannot be converted, rather than caching garbage', async () => {
    mockedFetch.mockResolvedValue({ ETH: { price: 0, change24h: 0, percentageChange24h: 0, kind: 'market' as const } });

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBeUndefined();
    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {});
  });

  it('treats a cache write failure as a slower next read, not a broken refresh', async () => {
    mockedWrite.mockRejectedValue(new Error('storage full'));
    mockedFetch.mockResolvedValue({
      ETH: { price: 4100, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    });

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBe(4_100_000_000n);
  });

  it('rejects a cached entry whose fetchedAt is not a safe integer', async () => {
    // 999.5 is inside the freshness window and not future-dated relative to now=1_000, so only the
    // safe-integer guard - not the staleness or future-dated checks - can be why this is discarded.
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '4000000000', fetchedAt: 999.5 } });

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBeUndefined();
  });

  it('rejects a cached entry with a negative fetchedAt even inside the freshness window', async () => {
    // now=-1 keeps the entry inside the 600s window and not future-dated (fetchedAt < now), so only
    // the explicit `< 0` guard can be why this is discarded.
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '4000000000', fetchedAt: -2 } });

    await expect(getPriceMicro('ETH', -1)).resolves.toBeUndefined();
  });

  it('rejects a cached entry whose price decodes to zero, refreshing instead of trusting it', async () => {
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '0', fetchedAt: 1_000 } });
    mockedFetch.mockResolvedValue({
      ETH: { price: 4100, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    });

    await expect(getPriceMicro('ETH', 1_000)).resolves.toBe(4_100_000_000n);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});

describe('writeUsdPriceCache', () => {
  it('ignores invalid and future timestamps from the foreground feed', async () => {
    const quote = { price: 2, change24h: 0, percentageChange24h: 0 };
    await writeUsdPriceCache(
      {
        ETH: { ...quote, kind: 'market', observedAt: 21_000 },
        BTC: { ...quote, kind: 'market', observedAt: -1 },
        USDC: { ...quote, kind: 'market', observedAt: Number.NaN }
      },
      20
    );
    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {});
  });

  it('keeps the original ticker time and never overwrites a newer price after waiting for history', async () => {
    mockedRead.mockResolvedValue({ BTC: { priceMicro: '4000000', fetchedAt: 19 } });
    const quote = { price: 2, change24h: 0, percentageChange24h: 0, observedAt: 15_900 };
    await writeUsdPriceCache({ ETH: { ...quote, kind: 'market' }, BTC: { ...quote, kind: 'market' } }, 20);
    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {
      BTC: { priceMicro: '4000000', fetchedAt: 19 },
      ETH: { priceMicro: '2000000', fetchedAt: 15 }
    });
  });

  it('merges into the stored cache rather than replacing it', async () => {
    mockedRead.mockResolvedValue({ BTC: { priceMicro: '1', fetchedAt: 10 } });

    await writeUsdPriceCache({ ETH: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' as const } }, 20);

    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {
      BTC: { priceMicro: '1', fetchedAt: 10 },
      ETH: { priceMicro: '2000000', fetchedAt: 20 }
    });
  });

  it('keeps only market quotes: a basket value or a nominal or fixed rate never values a spend', async () => {
    const quote = { price: 2, change24h: 0, percentageChange24h: 0 };
    await writeUsdPriceCache(
      {
        ETH: { ...quote, kind: 'market' },
        BTC: { ...quote, kind: 'basket' },
        ARB: { ...quote, kind: 'nominal' },
        USDC: { ...quote, kind: 'fixed' }
      },
      20
    );

    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', { ETH: { priceMicro: '2000000', fetchedAt: 20 } });
  });

  it('drops an uncovered symbol the feed volunteered', async () => {
    await writeUsdPriceCache({ DOGE: { price: 1, change24h: 0, percentageChange24h: 0, kind: 'market' as const } }, 20);

    expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {});
  });

  it('preserves a newer foreground write during a slow cold refresh while still resolving the caller', async () => {
    jest.useFakeTimers().setSystemTime(1_000_000);
    let stored: Record<string, unknown> = {};
    mockedRead.mockImplementation(async () => ({ ...stored }));
    mockedWrite.mockImplementation(async (_key, value) => {
      stored = typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
    });
    let resolveFetch!: (prices: TokenPrices) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve;
    });
    mockedFetch.mockImplementationOnce(() => {
      markFetchStarted();
      return new Promise<TokenPrices>(resolve => {
        resolveFetch = resolve;
      });
    });

    const pending = getPriceMicro('ETH', 1_000);
    await fetchStarted;
    jest.setSystemTime(1_005_000);
    await writeUsdPriceCache({ ETH: { price: 2100, change24h: 0, percentageChange24h: 0, kind: 'market' } }, 1_005);
    resolveFetch({ ETH: { price: 2000, change24h: 0, percentageChange24h: 0, kind: 'market', observedAt: 1_002_000 } });

    await expect(pending).resolves.toBe(2_000_000_000n);
    expect(stored.ETH).toEqual({ priceMicro: '2100000000', fetchedAt: 1_005 });

    // A genuinely future-dated entry beyond writeNow is still replaced.
    stored = { ETH: { priceMicro: '9999000000', fetchedAt: 9_999 } };
    mockedFetch.mockResolvedValueOnce({
      ETH: { price: 2200, change24h: 0, percentageChange24h: 0, kind: 'market', observedAt: 1_005_000 }
    });
    await expect(getPriceMicro('ETH', 1_005)).resolves.toBe(2_200_000_000n);
    expect(stored.ETH).toEqual({ priceMicro: '2200000000', fetchedAt: 1_005 });
  });

  it('serializes updates through inStorageTurn for the cache key', async () => {
    const actual = jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage');
    mockedTurn.mockImplementationOnce((name, op) => actual.inStorageTurn(name, op));
    mockedTurn.mockImplementationOnce((name, op) => actual.inStorageTurn(name, op));
    let stored: Record<string, unknown> = {};
    let releaseFirstRead!: () => void;
    let firstReadStarted = false;
    mockedRead.mockImplementation(async () => {
      if (!firstReadStarted) {
        firstReadStarted = true;
        await new Promise<void>(resolve => {
          releaseFirstRead = resolve;
        });
      }
      return { ...stored };
    });
    mockedWrite.mockImplementation(async (_key, value) => {
      stored = typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
    });

    const first = writeUsdPriceCache(
      { ETH: { price: 2000, change24h: 0, percentageChange24h: 0, kind: 'market' } },
      20
    );
    const second = writeUsdPriceCache(
      { BTC: { price: 50000, change24h: 0, percentageChange24h: 0, kind: 'market' } },
      21
    );
    await Promise.resolve();
    releaseFirstRead();
    await Promise.all([first, second]);

    expect(mockedTurn).toHaveBeenCalledWith('usd_price_cache', expect.any(Function));
    expect(stored).toEqual({
      ETH: { priceMicro: '2000000000', fetchedAt: 20 },
      BTC: { priceMicro: '50000000000', fetchedAt: 21 }
    });
  });

  it('tracks sub-second boundary crossings inside inStorageTurn and keeps overrides separate for joiners', async () => {
    jest.useFakeTimers().setSystemTime(1_000_900);
    let stored: Record<string, unknown> = {};
    mockedRead.mockImplementation(async () => ({ ...stored }));
    mockedWrite.mockImplementation(async (_key, value) => {
      stored = typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
    });
    let resolveFetch!: (prices: TokenPrices) => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    mockedFetch.mockImplementationOnce(() => {
      markStarted();
      return new Promise<TokenPrices>(resolve => {
        resolveFetch = resolve;
      });
    });

    const firstCaller = getPriceMicro('ETH', 1_000);
    await started;
    const laterCaller = getPriceMicro('ETH', 1_005);
    jest.setSystemTime(1_001_050);
    await writeUsdPriceCache({ ETH: { price: 2100, change24h: 0, percentageChange24h: 0, kind: 'market' } }, 1_001);
    jest.setSystemTime(1_001_200);
    resolveFetch({ ETH: { price: 2000, change24h: 0, percentageChange24h: 0, kind: 'market', observedAt: 1_001_100 } });

    await expect(firstCaller).resolves.toBe(2_000_000_000n);
    await expect(laterCaller).resolves.toBe(2_100_000_000n);
    expect(stored.ETH).toEqual({ priceMicro: '2100000000', fetchedAt: 1_001 });
  });

  it('returns clamped override prices from prefetchUsdPrices without losing newer stored entries', async () => {
    jest.useFakeTimers().setSystemTime(1_000_900);
    let stored: Record<string, unknown> = {};
    mockedRead.mockImplementation(async () => ({ ...stored }));
    mockedWrite.mockImplementation(async (_key, value) => {
      stored = typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
    });
    let resolveFetch!: (prices: TokenPrices) => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    mockedFetch.mockImplementationOnce(() => {
      markStarted();
      return new Promise<TokenPrices>(resolve => {
        resolveFetch = resolve;
      });
    });

    const pending = prefetchUsdPrices(['ETH'], 1_000);
    await started;
    jest.setSystemTime(1_001_050);
    await writeUsdPriceCache({ ETH: { price: 2100, change24h: 0, percentageChange24h: 0, kind: 'market' } }, 1_001);
    jest.setSystemTime(1_001_200);
    resolveFetch({ ETH: { price: 2000, change24h: 0, percentageChange24h: 0, kind: 'market', observedAt: 1_001_100 } });

    const prefetched = await pending;
    expect(prefetched.get('ETH')).toBe(2_000_000_000n);
    expect(stored.ETH).toEqual({ priceMicro: '2100000000', fetchedAt: 1_001 });
  });
});

describe('fixed USDCX micro-dollar price', () => {
  it('returns exactly one million micro-dollars without storage or market access', async () => {
    mockedRead.mockRejectedValue(new Error('storage unavailable'));
    mockedFetch.mockRejectedValue(new Error('feed unavailable'));
    await expect(getPriceMicro('USDCX', 1000)).resolves.toBe(1_000_000n);
    expect(mockedRead).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(isCoveredSymbol('USDCX')).toBe(true);
  });
});

it('fetches and caches a dynamic verified asset without a static feed entry', async () => {
  mockedFetch.mockResolvedValue({
    ARB: { price: 0.75, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
  });
  await expect(getPriceMicro('ARB', 100)).resolves.toBe(750_000n);
  expect(mockedFetch).toHaveBeenCalledWith(['ARB']);
  expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {
    ARB: { priceMicro: '750000', fetchedAt: 100 }
  });
});

it('allows a later cache write after an earlier write fails', async () => {
  await expect(
    writeUsdPriceCache(
      { ETH: { price: Number.MAX_VALUE, change24h: 0, percentageChange24h: 0, kind: 'market' as const } },
      100
    )
  ).rejects.toBeInstanceOf(RangeError);
  await expect(
    writeUsdPriceCache({ ETH: { price: 1000, change24h: 0, percentageChange24h: 0, kind: 'market' as const } }, 101)
  ).resolves.toBeUndefined();
  expect(mockedWrite).toHaveBeenCalledWith('usd_price_cache', {
    ETH: { priceMicro: '1000000000', fetchedAt: 101 }
  });
});

describe('prefetchUsdPrices', () => {
  const quote = (price: number) => ({ price, change24h: 0, percentageChange24h: 0, kind: 'market' as const });

  it('fetches every cold covered symbol in one request and leaves them cached', async () => {
    let stored: unknown = null;
    mockedRead.mockImplementation(async () => stored);
    mockedWrite.mockImplementation(async (_key, value) => {
      stored = value;
    });
    mockedFetch.mockResolvedValue({ ETH: quote(4100), BTC: quote(90000) });

    await prefetchUsdPrices(['ETH', 'USDCX', 'BTC', 'ETH'], 1_000);

    expect(mockedFetch.mock.calls).toEqual([[['ETH', 'BTC']]]);
    await expect(getPriceMicro('ETH', 1_000)).resolves.toBe(4_100_000_000n);
    await expect(getPriceMicro('BTC', 1_000)).resolves.toBe(90_000_000_000n);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('caches a requested symbol that the current network does not cover', async () => {
    let stored: unknown = null;
    mockedRead.mockImplementation(async () => stored);
    mockedWrite.mockImplementation(async (_key, value) => {
      stored = value;
    });
    mockedFetch.mockResolvedValue({ OP: quote(2), USDT: quote(1) });

    await prefetchUsdPrices(['OP'], 1_000);

    await expect(getPriceMicro('OP', 1_000)).resolves.toBe(2_000_000n);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(stored).not.toHaveProperty('USDT');
    stored = null;
    await writeUsdPriceCache({ OP: quote(2) }, 1_000);
    expect(stored).toEqual({});
  });

  it('shares a symbol already in flight with an overlapping call', async () => {
    let release: (prices: TokenPrices) => void = () => undefined;
    mockedFetch.mockImplementationOnce(
      () =>
        new Promise<TokenPrices>(resolve => {
          release = resolve;
        })
    );
    const first = prefetchUsdPrices(['ETH', 'BTC'], 1_000);
    await new Promise(resolve => setTimeout(resolve, 0));
    mockedFetch.mockResolvedValueOnce({ USDC: quote(1) });
    const second = prefetchUsdPrices(['BTC', 'USDC'], 1_000);
    await new Promise(resolve => setTimeout(resolve, 0));
    release({ ETH: quote(4100), BTC: quote(90000) });
    await Promise.all([first, second]);

    expect(mockedFetch.mock.calls).toEqual([[['ETH', 'BTC']], [['USDC']]]);
  });
});

describe('readCachedUsdPrice', () => {
  it('returns the stored price and fetch time whatever their age, and never fetches', async () => {
    mockedRead.mockResolvedValue({ ETH: { priceMicro: '2000000', fetchedAt: 5 } });
    expect(await readCachedUsdPrice('ETH')).toEqual({ priceMicro: 2_000_000n, fetchedAt: 5 });
    expect(await readCachedUsdPrice('BTC')).toBeUndefined();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('refuses a malformed or zero entry', async () => {
    mockedRead.mockResolvedValue({
      A: { priceMicro: '0', fetchedAt: 5 },
      B: { priceMicro: '1.5', fetchedAt: 5 },
      C: { priceMicro: '1', fetchedAt: -1 },
      D: null
    });
    for (const symbol of ['A', 'B', 'C', 'D']) expect(await readCachedUsdPrice(symbol)).toBeUndefined();
  });
});
