import type { KlineSeries, TokenPrices } from 'lib/prices/binance';
import { readCachedDisplayKlines } from 'lib/prices/display-klines';
import { useRetryableSWR } from 'lib/swr';

/**
 * Cache-only Spot sparkline lookup backed by `display_klines_v1` in local storage.
 * Never initiates live kline network requests from Markets lists, Pulse, Search, or Home Watchlist.
 */
export function useCachedSpotSparklines(
  symbols: readonly string[],
  quotes?: TokenPrices
): Map<string, KlineSeries> | undefined {
  const cleanSymbols = symbols.filter(s => /^[A-Z0-9]{1,30}$/.test(s));
  const swrKey = cleanSymbols.length > 0 ? ['markets-cached-sparklines', ...cleanSymbols] : null;
  const { data } = useRetryableSWR(swrKey, () => readCachedDisplayKlines(cleanSymbols, '1D', quotes), {
    suspense: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
    dedupingInterval: 15_000
  });
  return data;
}
