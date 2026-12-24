import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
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

let cacheWrite: Promise<UsdPriceCache> = Promise.resolve({});

// `requested` are symbols whose coverage the caller already decided, possibly for another network.
const mergeIntoCache = (
  prices: TokenPrices,
  now: number,
  requested: readonly string[] = [],
  writeNow: number = now
): Promise<UsdPriceCache> => {
  const run = () => mergePrices(prices, now, requested, writeNow);
  cacheWrite = cacheWrite.then(run, run);
  return cacheWrite;
};

const mergePrices = async (
  prices: TokenPrices,
  now: number,
  requested: readonly string[],
  writeNow: number = now
): Promise<UsdPriceCache> => {
  const cache = await readCache();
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
  return Object.keys(overrides).length > 0 ? { ...cache, ...overrides } : cache;
};

/** Write-through used by the foreground provider so the backend rarely has to fetch. */
export const writeUsdPriceCache = async (
  prices: TokenPrices,
  now: number = Math.floor(Date.now() / 1000)
): Promise<void> => {
  await mergeIntoCache(prices, now);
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
const inFlightRefresh = new Map<string, Promise<UsdPriceCache>>();

/** One request for the symbols not already in flight; resolves to the caches that hold `symbols`. */
const refresh = (now: number, symbols: readonly string[]): Promise<UsdPriceCache[]> => {
  const missing = [...new Set(symbols)].filter(symbol => !inFlightRefresh.has(symbol));
  if (missing.length > 0) {
    const startedAt = Date.now();
    const pending = (async () => {
      try {
        const fetched = await fetchTokenPrices(missing);
        const writeNow = now + Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        return await mergeIntoCache(fetched, now, missing, writeNow);
      } catch {
        return await readCache();
      } finally {
        for (const symbol of missing) inFlightRefresh.delete(symbol);
      }
    })();
    for (const symbol of missing) inFlightRefresh.set(symbol, pending);
  }
  return Promise.all(new Set(symbols.flatMap(symbol => inFlightRefresh.get(symbol) ?? [])));
};

const refreshedPriceMicro = (caches: readonly UsdPriceCache[], symbol: string, now: number): bigint | undefined => {
  for (const cache of caches) {
    const price = cachedPriceMicro(cache, symbol, now);
    if (price !== undefined) return price;
  }
  return undefined;
};

/** Refresh one valuation's cold symbols in a single feed request, so pricing several assets waits once. */
export const prefetchUsdPrices = async (
  symbols: readonly string[],
  now: number = Math.floor(Date.now() / 1000)
): Promise<void> => {
  const cache = await readCache();
  const cold = symbols.filter(
    symbol =>
      fixedQuote(symbol) === undefined &&
      !isE2eFixtureSymbol(symbol) &&
      cachedPriceMicro(cache, symbol, now) === undefined
  );
  if (cold.length > 0) await refresh(now, cold);
};

/**
 * The price of one whole unit of `symbol` in micro-dollars, or `undefined` when the symbol is
 * covered by the feed but no fresh price can be produced.
 *
 * Callers decide coverage first (the spending cap by its faucet-id allowlist): this function cannot
 * tell "nobody prices this asset" from "the price is missing right now", and those two cases have
 * opposite consequences.
 */
export const getPriceMicro = async (
  symbol: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<bigint | undefined> => {
  const fixed = fixedQuote(symbol);
  if (fixed !== undefined) return toPriceMicro(fixed.price);
  if (isE2eFixtureSymbol(symbol)) return USD_SCALE;
  const cached = cachedPriceMicro(await readCache(), symbol, now);
  if (cached !== undefined) return cached;
  return refreshedPriceMicro(await refresh(now, [symbol]), symbol, now);
};

/** Test seam: the single-flight handle is module state and would leak between cases. */
export const __resetUsdPriceCacheForTests = (): void => {
  inFlightRefresh.clear();
  cacheWrite = Promise.resolve({});
};
