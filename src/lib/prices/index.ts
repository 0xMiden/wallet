import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { useMidenContext } from 'lib/miden/front';
import { getPriceAssets } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getBridgeConfigSnapshot, subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { useWalletStore } from 'lib/store';
import { useRetryableSWR } from 'lib/swr';
import { peekTokenBaskets, peekTokenDecimals, peekTokenSymbols } from 'lib/token-list/runtime';
import { useLoadedList } from 'lib/token-list/useLoadedList';

import { usdQuoteStatus } from './amount';
import { basketKlines } from './basket';
import { basketPriceSources, fetchBasketPrices } from './basket-nav';
import type { KlineSeries, Timeframe, TokenPriceInfo, TokenPrices } from './binance';
import { loadPriceListKey, peekPriceListKey, writeDisplayFeed } from './display-feed';
import { useDisplayKlines } from './display-klines';
import { fetchTokenPrices, hasNoUsdMarket } from './feed';
import { writeUsdPriceCache } from './usd';

export { listedFiatValue, listedPrice, pricesLoaded, quotedPrice } from './binance';
export { fetchKlineData } from './feed';
export type { BasketComponent, KlinePoint, Timeframe, TokenPriceInfo, TokenPrices } from './binance';

/**
 * useTokenSparkline — close prices over the given timeframe for a single symbol.
 * Deduped across rows and backed by the last successful display history.
 */
export function useTokenSparkline(
  symbol: string | undefined,
  timeframe: Timeframe = '1D',
  quote?: TokenPriceInfo
): number[] {
  const candles = useDisplayKlines(
    symbol ? [symbol] : undefined,
    timeframe,
    symbol && quote ? { [symbol]: quote } : undefined
  );
  const data = symbol ? candles?.get(symbol)?.points : undefined;

  return useMemo(() => (data ?? []).map(p => p.value), [data]);
}

/**
 * useBasketSparkline - a basket's 1D close prices: its tokens' candles weighted by the vault's mix and anchored at
 * its net asset value, as its token page draws it. The candles are fetched per unique sorted symbol set (deduped
 * across rows); a new net asset value or quote re-anchors the line locally, without another fetch. Empty while
 * loading, or when `quote` is not a basket quote with a valid composition.
 */
export function useBasketSparkline(quote: TokenPriceInfo | undefined, prices: TokenPrices): number[] {
  const composition = quote?.kind === 'basket' ? quote.composition : undefined;
  const price = quote?.price;
  const symbols = useMemo(
    () =>
      composition && composition.length > 0 && composition.every(c => c.priceSymbol)
        ? [...new Set(composition.map(c => c.priceSymbol))].sort()
        : undefined,
    [composition]
  );
  const candlesBySymbol = useDisplayKlines(symbols, '1D', prices);

  return useMemo(() => {
    if (!composition || !candlesBySymbol || price === undefined) return [];
    const candles: KlineSeries[] = [];
    for (const component of composition) {
      const series = candlesBySymbol.get(component.priceSymbol);
      if (!series) return [];
      candles.push(series);
    }
    return basketKlines(composition, candles, price, prices).map(p => p.value);
  }, [composition, candlesBySymbol, price, prices]);
}

const sameKey = (a: string | undefined, b: string | undefined): boolean => a === b;

/**
 * PriceProvider - Fetches token prices from the market feed and syncs to the Zustand store.
 * Mount it once, outside the wallet-ready gate: prices are public, so the fetch can start before unlock. It reads
 * nothing until a wallet exists, so onboarding makes no price request.
 */
export function PriceProvider() {
  const setTokenPrices = useWalletStore(s => s.setTokenPrices);
  const { locked, ready } = useMidenContext();

  const network = getEffectiveNetworkName();
  const enabled = locked || ready;
  useSyncExternalStore(subscribeBridgeConfig, getBridgeConfigSnapshot);
  const listKey = useLoadedList(network, enabled ? loadPriceListKey : null, peekPriceListKey, sameKey) ?? '';
  const assets = getPriceAssets();
  const symbols = [...new Set(assets.values())].filter(symbol => symbol !== 'USDCX').sort();
  const assetKey = JSON.stringify(Array.from(assets).sort(([a], [b]) => a.localeCompare(b)));
  const {
    data: prices,
    error: priceError,
    isLoading: pricesLoading
  } = useRetryableSWR(
    enabled ? ['token-prices', network, assetKey, listKey] : null,
    async () => {
      const prices = await fetchTokenPrices(symbols);
      // After the feed, which is what rules a market out and prices the constituents: a basket's value never stands
      // in for an exchange's price.
      const sources = basketPriceSources(
        peekTokenBaskets(network),
        assets,
        peekTokenDecimals(network),
        hasNoUsdMarket,
        peekTokenSymbols(network)
      );
      const basketPrices = sources.length > 0 ? await fetchBasketPrices(sources, prices) : {};
      // Ruled out by every market and no basket: a total need not wait for it in the next document either.
      const baskets = new Set(sources.map(source => source.priceSymbol));
      const unquoted = symbols.filter(symbol => hasNoUsdMarket(symbol) && !baskets.has(symbol));
      return { network, assetKey, listKey, prices, basketPrices, unquoted };
    },
    { refreshInterval: 5 * 60_000, dedupingInterval: 30_000, keepPreviousData: false }
  );

  const previous = useRef<TokenPrices>({});
  // A list change that only moves a basket or its decimals clears its old value too, not only a price asset change.
  useEffect(() => {
    previous.current = {};
    setTokenPrices({});
  }, [network, assetKey, listKey, setTokenPrices]);

  useEffect(() => {
    if (enabled && prices?.network === network && prices.assetKey === assetKey && prices.listKey === listKey) {
      const current = { ...prices.basketPrices, ...prices.prices };
      // Bridge a missed refresh only until each market quote's original expiry. Keeping the
      // carried quotes out of both storage writes prevents extending their lifetime.
      const available = { ...current };
      for (const [symbol, quote] of Object.entries(previous.current)) {
        if (
          !current[symbol] &&
          quote.kind === 'market' &&
          usdQuoteStatus(quote) === 'ready' &&
          !hasNoUsdMarket(symbol)
        ) {
          available[symbol] = quote;
        }
      }
      previous.current = available;
      setTokenPrices(available);
      // The enforcement path runs in the backend realm and cannot see this store. Writing through
      // is what keeps the cache warm enough that the backend rarely fetches on the send path.
      // The cache keeps `market` quotes only: a basket's value is for display and never values a spend.
      writeUsdPriceCache(prices.prices).catch(() => undefined);
      writeDisplayFeed(network, current, prices.unquoted ?? [], listKey).catch(() => undefined);
    }
  }, [enabled, network, assetKey, listKey, prices, setTokenPrices]);

  // After the prices land, so 'ready' never shows an empty map; and not 'ready' before the feed has run.
  useEffect(() => {
    useWalletStore.setState({
      tokenPricesStatus: !enabled || pricesLoading ? 'loading' : priceError ? 'error' : 'ready'
    });
  }, [enabled, pricesLoading, priceError]);

  return null;
}
