import { useEffect, useMemo } from 'react';

import { usePageActive } from 'app/layouts/page-active';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { useNonSuspendingStorage } from 'lib/miden/front/storage';
import { useSwapTokens } from 'lib/miden/swap/use-swap-tokens';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { PERPS_DEFAULT_MAINNET_API_URL } from 'lib/perps/config';
import { buildPerpsInfoClient } from 'lib/perps/info-client';
import { usePerpsStore } from 'lib/perps/store';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { PREDICTIONS_DEFAULT_MAINNET_API_URL, PREDICTIONS_DEFAULT_MAINNET_WS_URL } from 'lib/predictions/config';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { createPredictionVenueClient } from 'lib/predictions/venues/hyperliquid-hip4/venue-client';
import { useCachedDisplayQuotes } from 'lib/prices/display-cache';
import {
  hasHydratedMarketScopeMismatch,
  resolvePerpsAvailability,
  resolvePredictionsAvailability
} from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPerpsConfig, selectPredictionsConfig } from 'lib/remote-config/values';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { usePerpsRuntime } from 'screens/perps/usePerpsRuntime';
import { usePredictionsRuntime } from 'screens/predictions/usePredictionsRuntime';

import { buildSpotCatalog } from './spot-catalog';
import type { MarketLensId } from './types';

export const HIDE_BALANCES_STORAGE_KEY = 'command_hide_balances';
export const REDACTED_AMOUNT_TEXT = '••••••';

/**
 * Non-suspending privacy toggle reader safe for Mobile, Sidepanel, and Desktop Command screens.
 * Shares the same SWR cache key written by `useCommandPrivacy` (`command_hide_balances`).
 * Fails closed (`true`) while unresolved or on read error until storage settles.
 */
export function useHideBalances(): boolean {
  return useNonSuspendingStorage<boolean>(HIDE_BALANCES_STORAGE_KEY, false, true);
}

export function formatPrivateAmount(displayValue: string, hidden: boolean): string {
  return hidden ? REDACTED_AMOUNT_TEXT : displayValue;
}

/**
 * Activates public catalog feeds for Perps & Predictions when Pulse or global Search needs them,
 * skipping private Vault burner queries while browse-only users haven't opted in.
 */
export function useMarketsPublicFeeds({
  activeLens,
  searchOpen,
  perpsAvailable,
  predictionsAvailable
}: {
  activeLens: MarketLensId;
  searchOpen: boolean;
  perpsAvailable: boolean;
  predictionsAvailable: boolean;
}): void {
  const pageActive = usePageActive();
  const needsPerpsPublic = pageActive && perpsAvailable && (searchOpen || activeLens === 'pulse');
  const needsPredictionsPublic = pageActive && predictionsAvailable && (searchOpen || activeLens === 'pulse');

  usePerpsRuntime({ active: needsPerpsPublic, publicOnly: true, skipTransferReconcile: true });
  usePredictionsRuntime({ active: needsPredictionsPublic, publicOnly: true, skipAlerts: true });
}

const inFlightPublicPerpsKeys = new Set<string>();
const inFlightPublicPredictionsKeys = new Set<string>();

/**
 * Performs lightweight one-shot public REST quotes refresh (without WebSockets or Vault IPC)
 * when lightweight surfaces like Home Watchlist or Related Markets need cold-start Perp/Predict quotes.
 */
export function useEnsurePublicMarketQuotes({
  needsPerps,
  needsPredictions
}: {
  needsPerps: boolean;
  needsPredictions: boolean;
}): void {
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const walletStatus = useWalletStore(s => s.status);
  const { canOpenPerps } = usePerpsAvailability({ load: false });
  const { canOpenPredictions } = usePredictionsAvailability({ load: false });
  const perpsCfg = selectPerpsConfig(bridgeConfig);
  const perpsApiUrl = perpsCfg ? (perpsCfg.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL) : '';
  const predictionsCfg = selectPredictionsConfig(bridgeConfig);
  const predictionsApiUrl = predictionsCfg ? (predictionsCfg.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL) : '';
  const hasPerpsMarkets = usePerpsStore(s => s.markets.length > 0 && s.marketsApiUrl === perpsApiUrl);
  const hasPredictionsMarkets = usePredictionsStore(s => s.markets.length > 0 && s.marketsApiUrl === predictionsApiUrl);

  useEffect(() => {
    if (walletStatus !== WalletStatus.Ready || !needsPerps || !canOpenPerps || hasPerpsMarkets) return undefined;
    const cfg = perpsCfg;
    if (!cfg) return undefined;
    const apiUrl = perpsApiUrl;
    if (inFlightPublicPerpsKeys.has(apiUrl)) return undefined;
    inFlightPublicPerpsKeys.add(apiUrl);
    const infoClient = buildPerpsInfoClient({ apiUrl });
    void infoClient
      .fetchMetaAndAssetCtxs()
      .then(({ markets }) => {
        if (useWalletStore.getState().status !== WalletStatus.Ready) return;
        const currentSnapshot = getBridgeConfigSnapshot();
        const currentCfg = selectPerpsConfig(currentSnapshot);
        const perpsState = usePerpsStore.getState();
        const currentUrl = currentCfg ? (currentCfg.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL) : '';
        const { accountMismatch, apiUrlMismatch } = hasHydratedMarketScopeMismatch({
          currentAccountPublicKey: useWalletStore.getState().currentAccount?.publicKey ?? null,
          hydratedAccountPublicKey: perpsState.hydratedAccountPublicKey,
          expectedApiUrl: currentUrl || null,
          hydratedApiUrl: perpsState.hydratedApiUrl
        });
        const { canOpenPerps: stillCanOpen } = resolvePerpsAvailability(currentSnapshot, {
          hasAnyExposure: perpsState.hasAnyExposure,
          exposureChecking: perpsState.exposureChecking,
          accountMismatch,
          apiUrlMismatch
        });
        if (stillCanOpen && currentUrl === apiUrl && markets.length > 0) {
          usePerpsStore.getState().applyMarkets(markets, apiUrl);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        inFlightPublicPerpsKeys.delete(apiUrl);
      });
    return undefined;
  }, [bridgeConfig, canOpenPerps, hasPerpsMarkets, needsPerps, perpsApiUrl, perpsCfg, walletStatus]);

  useEffect(() => {
    if (walletStatus !== WalletStatus.Ready || !needsPredictions || !canOpenPredictions || hasPredictionsMarkets) {
      return undefined;
    }
    const cfg = predictionsCfg;
    if (!cfg) return undefined;
    const venueId = cfg.venue ?? 'hyperliquid-hip4';
    const apiUrl = predictionsApiUrl;
    const wsUrl = cfg.wsBaseUrl ?? PREDICTIONS_DEFAULT_MAINNET_WS_URL;
    const key = `${venueId}|${apiUrl}`;
    if (inFlightPublicPredictionsKeys.has(key)) return undefined;
    inFlightPublicPredictionsKeys.add(key);
    const venueClient = createPredictionVenueClient(venueId, {
      apiUrl,
      wsUrl,
      signer: buildWalletPredictionsSigner()
    });
    void venueClient
      .fetchMarkets()
      .then(snap => {
        if (useWalletStore.getState().status !== WalletStatus.Ready) return;
        const currentSnapshot = getBridgeConfigSnapshot();
        const currentCfg = selectPredictionsConfig(currentSnapshot);
        const predState = usePredictionsStore.getState();
        const currentAccountPublicKey = useWalletStore.getState().currentAccount?.publicKey ?? null;
        const expectedPredApiUrl = currentCfg ? (currentCfg.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL) : null;
        const { accountMismatch, apiUrlMismatch } = hasHydratedMarketScopeMismatch({
          currentAccountPublicKey,
          hydratedAccountPublicKey: predState.hydratedAccountPublicKey,
          expectedApiUrl: expectedPredApiUrl,
          hydratedApiUrl: predState.hydratedApiUrl
        });
        const { canOpenPredictions: stillCanOpen } = resolvePredictionsAvailability(currentSnapshot, {
          hasAnyExposure: predState.hasAnyExposure,
          exposureChecking: predState.exposureChecking,
          accountMismatch,
          apiUrlMismatch
        });
        const currentKey = currentCfg
          ? `${currentCfg.venue ?? 'hyperliquid-hip4'}|${currentCfg.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL}`
          : '';
        if (stillCanOpen && currentKey === key && snap.outcomes.length > 0) {
          usePredictionsStore.getState().applyMarkets(snap.outcomes, snap.groups, apiUrl);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        venueClient.dispose?.();
        inFlightPublicPredictionsKeys.delete(key);
      });
    return undefined;
  }, [
    bridgeConfig,
    canOpenPredictions,
    hasPredictionsMarkets,
    needsPredictions,
    predictionsApiUrl,
    predictionsCfg,
    walletStatus
  ]);
}

/**
 * Public catalog reader safe for detail surfaces rendered without an active unlocked account.
 */
export function usePublicMarketsCatalog() {
  const allTokensMetadata = useAllTokensBaseMetadata();
  const swapTokens = useSwapTokens();
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const cachedQuotes = useCachedDisplayQuotes();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const network = bridgeConfig.network || getEffectiveNetworkName();

  const { canOpenPerps } = usePerpsAvailability({ load: false });
  const { canOpenPredictions } = usePredictionsAvailability({ load: false });
  const perpsMarkets = usePerpsStore(s => s.markets);
  const predictionMarkets = usePredictionsStore(s => s.markets);

  const spotRows = useMemo(
    () =>
      buildSpotCatalog({
        balances: undefined,
        allTokensMetadata,
        swapTokens,
        tokenPrices,
        cachedQuotes,
        bridgeConfig,
        network
      }),
    [allTokensMetadata, bridgeConfig, cachedQuotes, network, swapTokens, tokenPrices]
  );

  return {
    spotRows,
    perpsMarkets,
    predictionMarkets,
    perpsAvailable: canOpenPerps,
    predictionsAvailable: canOpenPredictions
  };
}

/**
 * Shared read-only catalog state across Pulse, Spot, Search, Home Watchlist, and Related Markets.
 */
export function useMarketsCatalog() {
  const account = useAccount();
  const allTokensMetadata = useAllTokensBaseMetadata();
  const { data: balances, isLoading: balancesLoading } = useAllBalances(account.publicKey, allTokensMetadata);
  const swapTokens = useSwapTokens();
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const cachedQuotes = useCachedDisplayQuotes();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const network = bridgeConfig.network || getEffectiveNetworkName();

  const { canOpenPerps } = usePerpsAvailability({ load: false });
  const { canOpenPredictions } = usePredictionsAvailability({ load: false });
  const perpsMarkets = usePerpsStore(s => s.markets);
  const predictionMarkets = usePredictionsStore(s => s.markets);
  const hideBalances = useHideBalances();

  const spotRows = useMemo(
    () =>
      buildSpotCatalog({
        balances,
        allTokensMetadata,
        swapTokens,
        tokenPrices,
        cachedQuotes,
        bridgeConfig,
        network
      }),
    [allTokensMetadata, balances, bridgeConfig, cachedQuotes, network, swapTokens, tokenPrices]
  );

  return {
    account,
    balancesLoading,
    spotRows,
    tokenPrices,
    cachedQuotes,
    perpsMarkets,
    predictionMarkets,
    perpsAvailable: canOpenPerps,
    predictionsAvailable: canOpenPredictions,
    hideBalances
  };
}
