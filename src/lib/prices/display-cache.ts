import { useSyncExternalStore } from 'react';

import { mutate } from 'swr';

import { fetchFromStorage, registerStorageReread } from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { useRetryableSWR } from 'lib/swr';
import { useLoadedList } from 'lib/token-list/useLoadedList';

import type { TokenPriceInfo, TokenPrices } from './binance';
import {
  displayCacheKey,
  DISPLAY_CACHE_KEY,
  DISPLAY_QUOTE_MAX_AGE_MS,
  loadPriceListKey,
  peekPriceListKey,
  readDisplayFeed
} from './display-feed';
import { PRICE_CACHE_STORAGE_KEY, USD_SCALE } from './usd';

const sameKey = (a: string | undefined, b: string | undefined): boolean => a === b;

function usableObservedAt(quote: TokenPriceInfo, now: number): number | undefined {
  if (quote.kind !== 'market' && quote.kind !== 'basket') return undefined;
  const observedAt = quote.observedAt;
  if (observedAt === undefined || !Number.isFinite(observedAt) || observedAt > now) return undefined;
  if (now - observedAt > DISPLAY_QUOTE_MAX_AGE_MS) return undefined;
  return observedAt;
}

function chooseDisplayQuote(
  liveQuote: TokenPriceInfo | undefined,
  cachedQuote: TokenPriceInfo | undefined,
  now: number
): TokenPriceInfo | undefined {
  if (!cachedQuote) return liveQuote;
  const cachedAt = usableObservedAt(cachedQuote, now);
  if (cachedAt === undefined) return liveQuote;
  if (!liveQuote) return cachedQuote;
  const liveAt = usableObservedAt(liveQuote, now);
  return liveAt === undefined || cachedAt > liveAt ? cachedQuote : liveQuote;
}

/** One existing quote object per symbol. An absent cache returns the live map unchanged. */
export function selectDisplayQuotes(live: TokenPrices, cached: TokenPrices | undefined, now = Date.now()): TokenPrices {
  if (!cached) return live;
  let selected: TokenPrices | undefined;
  for (const symbol of new Set([...Object.keys(live), ...Object.keys(cached)])) {
    const chosen = chooseDisplayQuote(live[symbol], cached[symbol], now);
    if (chosen === undefined || chosen === live[symbol]) continue;
    selected ??= { ...live };
    selected[symbol] = chosen;
  }
  return selected ?? live;
}

/**
 * Complete display-feed quotes with a price-only fallback for legacy market entries.
 */
export async function readCachedDisplayQuotes(
  nowSeconds?: number,
  network = getEffectiveNetworkName(),
  listKey = ''
): Promise<TokenPrices> {
  const now = nowSeconds === undefined ? Date.now() : nowSeconds * 1000;
  const [cache, display] = await Promise.all([
    fetchFromStorage<Record<string, { priceMicro: string; fetchedAt: number }>>(PRICE_CACHE_STORAGE_KEY),
    readDisplayFeed(network, now, listKey)
  ]);
  const quotes: TokenPrices = { ...display };
  for (const [symbol, entry] of Object.entries(cache ?? {})) {
    if (
      !/^[A-Z0-9]{1,30}$/.test(symbol) ||
      typeof entry?.priceMicro !== 'string' ||
      !/^[1-9]\d{0,23}$/.test(entry.priceMicro)
    )
      continue;
    if (
      !Number.isSafeInteger(entry.fetchedAt) ||
      entry.fetchedAt * 1000 > now ||
      now - entry.fetchedAt * 1000 > DISPLAY_QUOTE_MAX_AGE_MS ||
      display[symbol]?.kind === 'market' ||
      (display[symbol]?.observedAt ?? -1) >= entry.fetchedAt * 1000
    )
      continue;
    quotes[symbol] = {
      price: Number(entry.priceMicro) / Number(USD_SCALE),
      observedAt: entry.fetchedAt * 1000,
      kind: 'market',
      change24h: NaN,
      percentageChange24h: NaN
    };
  }
  return quotes;
}

type Network = ReturnType<typeof getEffectiveNetworkName>;

/** A cached read, stamped with the network and list revision it was read for. */
interface StampedQuotes {
  network: Network;
  listKey: string;
  quotes: TokenPrices;
}

async function refreshCachedDisplayQuotes(): Promise<void> {
  await mutate(key => Array.isArray(key) && key[0] === DISPLAY_CACHE_KEY, undefined, { revalidate: true });
}

async function readStamped(network: Network, listKey: string): Promise<StampedQuotes> {
  registerStorageReread(refreshCachedDisplayQuotes);
  return { network, listKey, quotes: await readCachedDisplayQuotes(undefined, network, listKey) };
}

/** Fills the key `useCachedDisplayQuotes` reads for the current network and its loaded list revision. */
export async function primeCachedDisplayQuotes(isCurrent: () => boolean): Promise<void> {
  const network = getEffectiveNetworkName();
  const listKey = (await loadPriceListKey(network)) ?? '';
  if (!isCurrent()) return;
  const stamped = await readStamped(network, listKey);
  if (isCurrent()) await mutate(displayCacheKey(network, listKey), stamped, { revalidate: false });
}

export function useCachedDisplayQuotes(): TokenPrices | undefined {
  const network = useSyncExternalStore(subscribeBridgeConfig, getEffectiveNetworkName);
  const listKey = useLoadedList(network, loadPriceListKey, peekPriceListKey, sameKey) ?? '';
  const stamped = useRetryableSWR(displayCacheKey(network, listKey), () => readStamped(network, listKey), {
    suspense: false,
    shouldRetryOnError: false,
    refreshInterval: 60_000,
    // Preserve market quotes during a network or list change.
    keepPreviousData: true
  }).data;
  if (!stamped || (stamped.network === network && stamped.listKey === listKey)) return stamped?.quotes;
  // The previous key's map, kept while this one loads or after its read failed: a basket value belongs to its own
  // network and list revision, a market price does not.
  return Object.fromEntries(Object.entries(stamped.quotes).filter(([, quote]) => quote.kind === 'market'));
}
