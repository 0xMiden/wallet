import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { getPriceSymbols } from 'lib/miden/swap/tokens';

import type { TokenPrices } from './binance';
import { isE2eFixtureSymbol, KNOWN_SYMBOLS } from './constant';
import { fetchTokenPrices } from './feed';
import { fixedQuote } from './fixed';

/** One US dollar in the fixed-point unit every spending limit is denominated in. */
export const USD_SCALE = 1_000_000n;

/**
 * How old a cached price may be and still govern a spend.
 *
 * Twice `PriceProvider`'s five-minute refresh, so an open wallet window keeps the cache warm and
 * the backend only reaches the network when nothing else has.
 */
export const PRICE_MAX_AGE_SECONDS = 600;

export const PRICE_CACHE_STORAGE_KEY = 'usd_price_cache';
const CANONICAL_PRICE = /^(0|[1-9]\d*)$/;

interface CachedUsdPrice {
  priceMicro: string;
  fetchedAt: number;
}

type UsdPriceCache = Record<string, CachedUsdPrice>;

interface MergeResult {
  cache: UsdPriceCache;
  overrides: UsdPriceCache;
}

/** Accept fixed quotes, fixture quotes, existing feed assets, and assets from verified faucet mappings. */
export const isCoveredSymbol = (symbol: string): boolean =>
  typeof KNOWN_SYMBOLS[symbol] === 'string' ||
  fixedQuote(symbol) !== undefined ||
  isE2eFixtureSymbol(symbol) ||
  getPriceSymbols().includes(symbol);

export const toPriceMicro = (price: number): bigint | undefined => {
  if (!Number.isFinite(price) || price <= 0) return undefined;
  const micro = BigInt(Math.round(price * Number(USD_SCALE)));
  return micro > 0n ? micro : undefined;
};

const readCache = async (): Promise<UsdPriceCache> => {
  try {
    return (await fetchFromStorage<UsdPriceCache>(PRICE_CACHE_STORAGE_KEY)) ?? {};
  } catch {
    return {};
  }
};

// `requested` are symbols whose coverage the caller already decided, possibly for another network.
const mergeIntoCache = (
  prices: TokenPrices,
  now: number,
  requested: readonly string[] = [],
  startedAt: number = Date.now()
): Promise<MergeResult> => inStorageTurn(PRICE_CACHE_STORAGE_KEY, () => mergePrices(prices, now, requested, startedAt));

const mergePrices = async (
  prices: TokenPrices,
  now: number,
  requested: readonly string[],
  startedAt: number
): Promise<MergeResult> => {
  const cache = await readCache();
  // Compute the future-clock boundary inside the lock after reading storage, using whole-second
  // ticks so sub-second boundary crossings and lock waits never regress a newer concurrent write.
  const writeNow = now + Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(startedAt / 1000));
  const overrides: UsdPriceCache = {};
  for (const [symbol, info] of Object.entries(prices)) {
    // Only an exchange quote may value a spend: a basket's value or a nominal rate is for display.
    if (info.kind !== 'market') continue;
    if (!requested.includes(symbol) && !isCoveredSymbol(symbol)) continue;
    const priceMicro = toPriceMicro(info.price);
    if (priceMicro === undefined) continue;
    // Queued history reads can finish after the ticker. Keep its original age, and
    // never move the backend's valuation time forward while a cold fetch runs.
    const observed = info.observedAt === undefined ? now : Math.floor(info.observedAt / 1000);
    if (!Number.isSafeInteger(observed) || observed < 0 || (requested.length === 0 && observed > now)) continue;
    const fetchedAt = Math.min(now, observed);
    const previous = cacheEntry(cache, symbol);
    if (previous && previous.fetchedAt <= writeNow && previous.fetchedAt > fetchedAt) {
      // Preserve a valid write that landed while this fetch awaited, while still letting
      // the caller evaluate the fetched quote at its original `now` snapshot.
      if (previous.fetchedAt > now) overrides[symbol] = { priceMicro: priceMicro.toString(), fetchedAt };
      continue;
    }
    cache[symbol] = { priceMicro: priceMicro.toString(), fetchedAt };
  }
  try {
    await putToStorage(PRICE_CACHE_STORAGE_KEY, cache);
  } catch {
    // A cache that cannot be written is a slower next read, never a wrong verdict.
  }
  return { cache, overrides };
};

/** Write-through used by the foreground provider so the backend rarely has to fetch. */
export const writeUsdPriceCache = async (prices: TokenPrices, now?: number): Promise<void> => {
  const startedAt = Date.now();
  await mergeIntoCache(prices, now ?? Math.floor(startedAt / 1000), [], startedAt);
};

const cacheEntry = (cache: UsdPriceCache, symbol: string): { priceMicro: bigint; fetchedAt: number } | undefined => {
  const entry = cache[symbol];
  if (entry === undefined || entry === null || typeof entry !== 'object') return undefined;
  if (typeof entry.priceMicro !== 'string' || !CANONICAL_PRICE.test(entry.priceMicro)) return undefined;
  if (!Number.isSafeInteger(entry.fetchedAt) || entry.fetchedAt < 0) return undefined;
  const priceMicro = BigInt(entry.priceMicro);
  return priceMicro > 0n ? { priceMicro, fetchedAt: entry.fetchedAt } : undefined;
};

const cachedPriceMicro = (cache: UsdPriceCache, symbol: string, now: number): bigint | undefined => {
  const entry = cacheEntry(cache, symbol);
  // A future-dated entry is a skewed clock, not evidence of freshness.
  if (entry === undefined || entry.fetchedAt > now || now - entry.fetchedAt > PRICE_MAX_AGE_SECONDS) return undefined;
  return entry.priceMicro;
};

/**
 * The stored market price of `symbol` and when it was fetched (seconds), with no freshness check and no fetch: a
 * caller stamping an event judges the age against the event's own time.
 */
export const readCachedUsdPrice = async (
  symbol: string
): Promise<{ priceMicro: bigint; fetchedAt: number } | undefined> => cacheEntry(await readCache(), symbol);

// A symbol in flight shares its request with every caller. Cache writes run in order across requests.
const inFlightRefresh = new Map<string, Promise<MergeResult>>();

/** One request for the symbols not already in flight; resolves to the caches that hold `symbols`. */
const refresh = (now: number, symbols: readonly string[], startedAt: number): Promise<MergeResult[]> => {
  const missing = [...new Set(symbols)].filter(symbol => !inFlightRefresh.has(symbol));
  if (missing.length > 0) {
    const pending = (async (): Promise<MergeResult> => {
      try {
        const fetched = await fetchTokenPrices(missing);
        return await mergeIntoCache(fetched, now, missing, startedAt);
      } catch {
        return { cache: await readCache(), overrides: {} };
      } finally {
        for (const symbol of missing) inFlightRefresh.delete(symbol);
      }
    })();
    for (const symbol of missing) inFlightRefresh.set(symbol, pending);
  }
  return Promise.all(new Set(symbols.flatMap(symbol => inFlightRefresh.get(symbol) ?? [])));
};

const refreshedPriceMicro = (results: readonly MergeResult[], symbol: string, now: number): bigint | undefined => {
  for (const result of results) {
    const price = cachedPriceMicro(result.cache, symbol, now) ?? cachedPriceMicro(result.overrides, symbol, now);
    if (price !== undefined) return price;
  }
  return undefined;
};

/** Refresh one valuation's cold symbols in a single feed request, returning resolved prices at `now`. */
export const prefetchUsdPrices = async (symbols: readonly string[], now?: number): Promise<Map<string, bigint>> => {
  const startedAt = Date.now();
  const effectiveNow = now ?? Math.floor(startedAt / 1000);
  const cache = await readCache();
  const resolved = new Map<string, bigint>();
  const cold = symbols.filter(symbol => {
    if (fixedQuote(symbol) !== undefined || isE2eFixtureSymbol(symbol)) return false;
    const cached = cachedPriceMicro(cache, symbol, effectiveNow);
    if (cached !== undefined) {
      resolved.set(symbol, cached);
      return false;
    }
    return true;
  });
  if (cold.length > 0) {
    const results = await refresh(effectiveNow, cold, startedAt);
    for (const symbol of cold) {
      const price = refreshedPriceMicro(results, symbol, effectiveNow);
      if (price !== undefined) resolved.set(symbol, price);
    }
  }
  return resolved;
};

/**
 * The price of one whole unit of `symbol` in micro-dollars, or `undefined` when the symbol is
 * covered by the feed but no fresh price can be produced.
 *
 * Callers decide coverage first (the spending cap by its faucet-id allowlist): this function cannot
 * tell "nobody prices this asset" from "the price is missing right now", and those two cases have
 * opposite consequences.
 */
export const getPriceMicro = async (symbol: string, now?: number): Promise<bigint | undefined> => {
  const startedAt = Date.now();
  const effectiveNow = now ?? Math.floor(startedAt / 1000);
  const fixed = fixedQuote(symbol);
  if (fixed !== undefined) return toPriceMicro(fixed.price);
  if (isE2eFixtureSymbol(symbol)) return USD_SCALE;
  const cached = cachedPriceMicro(await readCache(), symbol, effectiveNow);
  if (cached !== undefined) return cached;
  return refreshedPriceMicro(await refresh(effectiveNow, [symbol], startedAt), symbol, effectiveNow);
};

/** Test seam: the single-flight handle is module state and would leak between cases. */
export const __resetUsdPriceCacheForTests = (): void => {
  inFlightRefresh.clear();
};
