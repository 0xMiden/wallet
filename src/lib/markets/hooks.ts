import { useMemo } from 'react';

import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { useNonSuspendingStorage } from 'lib/miden/front/storage';
import { useSwapTokens } from 'lib/miden/swap/use-swap-tokens';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePerpsStore } from 'lib/perps/store';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { usePredictionsStore } from 'lib/predictions/store';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { useCachedDisplayQuotes } from 'lib/prices/display-cache';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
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
 */
export function useHideBalances(): boolean {
  return useNonSuspendingStorage<boolean>(HIDE_BALANCES_STORAGE_KEY, false);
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
  const needsPerpsPublic = perpsAvailable && (activeLens === 'pulse' || searchOpen) && activeLens !== 'perps';
  const needsPredictionsPublic =
    predictionsAvailable && (activeLens === 'pulse' || searchOpen) && activeLens !== 'predictions';

  usePerpsRuntime({ active: needsPerpsPublic, skipTransferReconcile: true });
  usePredictionsRuntime({ active: needsPredictionsPublic, skipAlerts: true });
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

  const { canOpenPerps } = usePerpsAvailability();
  const { canOpenPredictions } = usePredictionsAvailability({ load: false });
  const perpsMarkets = usePerpsStore(s => s.markets);
  const perpsMids = usePerpsStore(s => s.mids);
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
    perpsMids,
    predictionMarkets,
    perpsAvailable: canOpenPerps,
    predictionsAvailable: canOpenPredictions,
    hideBalances
  };
}
