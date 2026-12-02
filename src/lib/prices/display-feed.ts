import { mutate } from 'swr';

import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import {
  loadTokenPriceAssets,
  peekTokenBaskets,
  peekTokenDecimals,
  peekTokenPriceAssets,
  peekTokenSymbols
} from 'lib/token-list/runtime';
import { isRecord } from 'lib/update/guards';

import type { BasketComponent, TokenPriceInfo, TokenPrices } from './binance';

/**
 * How old a remembered feed answer may be and still show a last-known balance while the live feed loads or is
 * unreachable. Display only: a spend reads the 10-minute `usd_price_cache` rule, and the portfolio history records
 * live quotes alone.
 */
export const DISPLAY_QUOTE_MAX_AGE_MS = 24 * 60 * 60_000;

function entries<T>(map: Map<string, T> | null | undefined): [string, T][] | null | undefined {
  return map ? Array.from(map) : map;
}

/**
 * Everything the price fetch reads from the loaded list (price assets, baskets, decimals and token symbols), as one
 * string, or undefined before the first load. A refresh that changes any of them changes this key, so the fetch runs
 * again.
 */
export function peekPriceListKey(network: string): string | undefined {
  const assets = peekTokenPriceAssets(network);
  if (assets === undefined) return undefined;
  return JSON.stringify([
    entries(assets),
    entries(peekTokenBaskets(network)),
    entries(peekTokenDecimals(network)),
    entries(peekTokenSymbols(network))
  ]);
}

export async function loadPriceListKey(network: string): Promise<string | undefined> {
  await loadTokenPriceAssets(network);
  return peekPriceListKey(network);
}

type DisplayQuote = TokenPriceInfo & { observedAt: number; kind: 'market' | 'basket' };

/** Display data and market verdicts. Basket quotes belong to the list revision that valued them. */
interface DisplayFeed {
  fetchedAt: number;
  quotes: Record<string, DisplayQuote>;
  unquoted: string[];
  listKey?: string;
}

const displayFeedKey = (network: string) => `display_feed_v1:${network}`;
export const displayCacheKey = (network: string, listKey: string) => ['cached-display-market-quotes', network, listKey];
const remembered = new Map<string, DisplayFeed>();

const assetSymbol = /^[A-Z0-9]{1,30}$/;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const freshAt = (at: number, now: number): boolean => at <= now && now - at <= DISPLAY_QUOTE_MAX_AGE_MS;

function parseComposition(value: unknown): BasketComponent[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const components: BasketComponent[] = [];
  for (const component of value) {
    if (!isRecord(component)) return undefined;
    const { faucetId, symbol, priceSymbol, weight } = component;
    if (
      typeof faucetId !== 'string' ||
      !faucetId ||
      typeof symbol !== 'string' ||
      !symbol ||
      typeof priceSymbol !== 'string' ||
      !assetSymbol.test(priceSymbol) ||
      !finite(weight) ||
      weight < 0 ||
      weight > 1
    )
      return undefined;
    components.push({ faucetId, symbol, priceSymbol, weight });
  }
  return components;
}

function parseQuote(value: unknown, fallbackTime?: number): DisplayQuote | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, price, provider, change24h, percentageChange24h } = value;
  const observedAt = value.observedAt === undefined ? fallbackTime : value.observedAt;
  if ((kind !== 'market' && kind !== 'basket') || !finite(price) || price <= 0 || !timestamp(observedAt)) {
    return undefined;
  }
  const composition = kind === 'basket' ? parseComposition(value.composition) : undefined;
  return {
    kind,
    price,
    observedAt,
    change24h: finite(change24h) ? change24h : NaN,
    percentageChange24h: finite(percentageChange24h) ? percentageChange24h : NaN,
    ...(kind === 'market' && (provider === 'binance' || provider === 'kraken') ? { provider } : {}),
    ...(composition ? { composition } : {})
  };
}

function parseDisplayFeed(value: unknown): DisplayFeed | undefined {
  if (!isRecord(value) || !Array.isArray(value.unquoted)) return undefined;
  const { fetchedAt } = value;
  if (!timestamp(fetchedAt)) return undefined;
  const quotes: Record<string, DisplayQuote> = {};
  if (isRecord(value.quotes)) {
    for (const [symbol, raw] of Object.entries(value.quotes)) {
      const quote = parseQuote(raw);
      if (assetSymbol.test(symbol) && quote) quotes[symbol] = quote;
    }
  } else if (isRecord(value.baskets)) {
    for (const [symbol, price] of Object.entries(value.baskets)) {
      if (assetSymbol.test(symbol) && finite(price) && price > 0) {
        quotes[symbol] = { price, observedAt: fetchedAt, kind: 'basket', change24h: NaN, percentageChange24h: NaN };
      }
    }
  } else {
    return undefined;
  }
  return {
    fetchedAt,
    quotes,
    unquoted: value.unquoted.filter((symbol): symbol is string => typeof symbol === 'string'),
    ...(typeof value.listKey === 'string' ? { listKey: value.listKey } : {})
  };
}

async function readStoredFeed(network: string): Promise<DisplayFeed | undefined> {
  return parseDisplayFeed(await fetchFromStorage<unknown>(displayFeedKey(network)));
}

function rememberLatestFeed(network: string, stored: DisplayFeed | undefined): DisplayFeed | undefined {
  const now = Date.now();
  const cached = remembered.get(network);
  const current = cached && cached.fetchedAt <= now ? cached : undefined;
  if (!stored || stored.fetchedAt > now || (current && current.fetchedAt > stored.fetchedAt)) return current;
  remembered.set(network, stored);
  return stored;
}

export async function readDisplayFeed(network: string, now: number, listKey: string): Promise<TokenPrices> {
  const stored = await readStoredFeed(network).catch(() => undefined);
  const feed = rememberLatestFeed(network, stored);
  if (!feed) return {};
  return Object.fromEntries(
    Object.entries(feed.quotes).filter(
      ([, quote]) => freshAt(quote.observedAt, now) && (quote.kind === 'market' || feed.listKey === listKey)
    )
  );
}

/** Records a finished feed run: `prices` is what it returned, `unquoted` what every market source ruled out. */
export async function writeDisplayFeed(
  network: string,
  prices: TokenPrices,
  unquoted: readonly string[],
  listKey?: string,
  fetchedAt = Date.now()
): Promise<void> {
  const key = displayFeedKey(network);
  const updated = await inStorageTurn(key, async () => {
    // A failed read does not establish that it is safe to replace the stored feed.
    const stored = await readStoredFeed(network).catch(() => null);
    if (stored === null) return false;
    const previous = rememberLatestFeed(network, stored);
    if (previous && previous.fetchedAt > fetchedAt) return false;

    const notQuoted = new Set(unquoted.filter(symbol => !(symbol in prices)));
    const quotes = Object.fromEntries(
      Object.entries(previous?.quotes ?? {}).filter(
        ([symbol, quote]) =>
          !notQuoted.has(symbol) &&
          freshAt(quote.observedAt, fetchedAt) &&
          (quote.kind === 'market' || previous?.listKey === listKey)
      )
    );
    for (const [symbol, raw] of Object.entries(prices)) {
      const quote = parseQuote(raw, fetchedAt);
      if (
        assetSymbol.test(symbol) &&
        quote &&
        freshAt(quote.observedAt, fetchedAt) &&
        quote.observedAt >= (quotes[symbol]?.observedAt ?? -1)
      )
        quotes[symbol] = quote;
    }

    const feed = { fetchedAt, quotes, unquoted: [...notQuoted], ...(listKey !== undefined ? { listKey } : {}) };
    try {
      await putToStorage(key, feed);
    } catch {
      return false;
    }
    remembered.set(network, feed);
    return true;
  });
  if (updated) await mutate(displayCacheKey(network, listKey ?? ''));
}

/** True when this network's last feed run, within the display window, found no market for `symbol` anywhere. */
export function feedFoundNoQuote(network: string, symbol: string, now = Date.now()): boolean {
  const feed = remembered.get(network);
  return !!feed && freshAt(feed.fetchedAt, now) && feed.unquoted.includes(symbol);
}

export function _resetDisplayFeedForTest(): void {
  remembered.clear();
}
