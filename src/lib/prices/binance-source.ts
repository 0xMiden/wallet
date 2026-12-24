import { fetchKlineSeries, fetchTokenPrices, isListedSymbol } from './binance';
import { asMarketQuotes, type PriceSource } from './source';

/**
 * Binance resolves markets inside its price and history requests. An unresolved symbol still counts as
 * listed so a temporary failure cannot mark an asset as having no market.
 */
export const binanceSource: PriceSource = {
  id: 'binance',
  kind: 'market',
  serves: () => true,
  resolve: async () => undefined,
  verdictOf: symbol => ({ state: isListedSymbol(symbol) ? 'listed' : 'unlisted' }),
  fetchQuotes: async symbols => asMarketQuotes(await fetchTokenPrices(symbols)),
  fetchHistory: (symbol, timeframe) => fetchKlineSeries(symbol, timeframe)
};
