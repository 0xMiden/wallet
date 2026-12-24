import {
  fetchKrakenKlineData,
  fetchKrakenPrices,
  findKrakenUsdMarket,
  krakenCandleMs,
  krakenMarketCatalogVersion
} from './kraken';
import { asMarketQuotes, type MarketVerdict, type PriceSource } from './source';

const markets = new Map<string, string | null>();
const pendingMarkets = new Map<string, Promise<string | null>>();
let marketsVersion = krakenMarketCatalogVersion();

function syncMarketsVersion(): void {
  const version = krakenMarketCatalogVersion();
  if (version === marketsVersion) return;
  marketsVersion = version;
  markets.clear();
  pendingMarkets.clear();
}

async function resolveMarket(symbol: string): Promise<string | null> {
  syncMarketsVersion();
  if (markets.has(symbol)) return markets.get(symbol) ?? null;
  const pending = pendingMarkets.get(symbol);
  if (pending) return pending;
  const version = marketsVersion;
  const request = findKrakenUsdMarket(symbol).then(pair => {
    syncMarketsVersion();
    if (version === marketsVersion) markets.set(symbol, pair);
    return pair;
  });
  pendingMarkets.set(symbol, request);
  try {
    return await request;
  } finally {
    if (pendingMarkets.get(symbol) === request) pendingMarkets.delete(symbol);
  }
}

export const krakenSource: PriceSource = {
  id: 'kraken',
  kind: 'market',
  serves: symbol => /^[A-Z0-9]{1,30}$/.test(symbol),

  async resolve(symbols) {
    // All symbols share one AssetPairs request, including when that request fails.
    await Promise.allSettled(symbols.map(resolveMarket));
  },

  verdictOf(symbol): MarketVerdict | undefined {
    syncMarketsVersion();
    const pair = markets.get(symbol);
    return pair === undefined ? undefined : { state: pair === null ? 'unlisted' : 'listed' };
  },

  async fetchQuotes(symbols) {
    syncMarketsVersion();
    const pairs = new Map<string, string>();
    for (const symbol of symbols) {
      const pair = markets.get(symbol);
      if (pair) pairs.set(symbol, pair);
    }
    if (pairs.size === 0) return {};
    try {
      return asMarketQuotes(await fetchKrakenPrices(pairs));
    } catch {
      return {};
    }
  },

  async fetchHistory(symbol, timeframe) {
    const stepMs = krakenCandleMs(timeframe);
    try {
      const pair = await resolveMarket(symbol);
      return { points: pair ? await fetchKrakenKlineData(pair, timeframe) : [], stepMs };
    } catch {
      return { points: [], stepMs };
    }
  }
};
