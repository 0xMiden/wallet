import type { KlinePoint, KlineSeries, Timeframe, TokenPriceInfo, TokenPrices } from './binance';
import { binanceSource } from './binance-source';
import { fixedQuote } from './fixed';
import { krakenSource } from './kraken-source';
import type { PriceProvider, PriceSource } from './source';

/** Sources in priority order. The first usable quote for each asset wins. */
const SOURCES: readonly PriceSource[] = [binanceSource, krakenSource];

const MARKETS = SOURCES.filter(source => source.kind === 'market');

const ruledOut = (source: PriceSource, symbol: string): boolean => source.verdictOf(symbol)?.state === 'unlisted';

/** True only after every market source answered and none lists the asset; a failed lookup proves nothing. */
export function hasNoUsdMarket(symbol: string): boolean {
  return MARKETS.every(source => ruledOut(source, symbol));
}

/**
 * True while a USD quote for `symbol` may still come: until every market source that can be asked about it has ruled
 * its market out. A symbol the feed never sends to Kraken waits on Binance's verdict alone, and no symbol waits on
 * nothing.
 */
export function usdMarketPending(symbol: string | undefined): boolean {
  if (symbol === undefined) return false;
  return !MARKETS.filter(source => source.serves(symbol)).every(source => ruledOut(source, symbol));
}

/** Ask each source for the markets still missing a quote, including after a transient failure. */
export async function fetchTokenPrices(symbols: readonly string[] = []): Promise<TokenPrices> {
  const prices = new Map<string, TokenPriceInfo>();
  const open = [...new Set(symbols)].filter(symbol => !fixedQuote(symbol));
  for (const source of SOURCES) {
    const candidates = open.filter(symbol => !prices.has(symbol) && source.serves(symbol));
    await source.resolve(candidates);
    const quotes = await source.fetchQuotes(candidates);
    const observedAt = Date.now();
    for (const [symbol, quote] of Object.entries(quotes)) {
      if (!prices.has(symbol)) prices.set(symbol, { observedAt, ...quote, provider: source.id });
    }
  }
  return Object.fromEntries(prices);
}

/** Read history from the quoted exchange, or use the ordered market lookup when no quote identifies it. */
export async function fetchSourcedKlineSeries(
  symbol: string,
  timeframe: Timeframe,
  provider?: PriceProvider
): Promise<{ series: KlineSeries; provider?: PriceProvider }> {
  const quotedSource = SOURCES.find(source => source.id === provider);
  if (quotedSource) return { series: await quotedSource.fetchHistory(symbol, timeframe), provider: quotedSource.id };

  let history: { series: KlineSeries; provider?: PriceProvider } = { series: { points: [], stepMs: Number.NaN } };
  for (const source of SOURCES) {
    history = { series: await source.fetchHistory(symbol, timeframe), provider: source.id };
    if (!ruledOut(source, symbol)) break;
  }
  return history;
}

/** Use the same provider selection for chart history and current prices, with the candle length of that provider. */
export async function fetchKlineSeries(symbol: string, timeframe: Timeframe): Promise<KlineSeries> {
  return (await fetchSourcedKlineSeries(symbol, timeframe)).series;
}

/** Use the same provider selection for chart history and current prices. */
export async function fetchKlineData(symbol: string, timeframe: Timeframe): Promise<KlinePoint[]> {
  return (await fetchKlineSeries(symbol, timeframe)).points;
}
