import React, { FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { IconName } from 'app/icons/v2';
import { usePageActive, useTabActive } from 'app/layouts/page-active';
import { useFlowPresentation, useCommandWorkbenchHeaderSlots } from 'components/flow/FlowPresentation';
import {
  HeaderRule,
  MarketsLensRail,
  type MarketLensOption,
  SearchInput,
  TabHeader,
  TabHeaderAction
} from 'components/ui';
import { useMarketsCatalog, useMarketsPublicFeeds } from 'lib/markets/hooks';
import { selectUnifiedSearchResults } from 'lib/markets/selectors';
import type { MarketLensId } from 'lib/markets/types';
import { useHydrateMarketsWatchlist } from 'lib/markets/use-hydrate-watchlist';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { useCloseOnBack } from 'lib/mobile/useCloseOnBack';
import { useEdgeSwipePageBack } from 'lib/mobile/useEdgeSwipeBack';
import { selectDisplayQuotes } from 'lib/prices/display-cache';
import { cn } from 'lib/ui/util';
import { PerpsRoot } from 'screens/perps/PerpsRoot';
import { PredictionsRoot } from 'screens/predictions/PredictionsRoot';

import { type MarketLensPaneDescriptor, MarketLensPanes } from './MarketLensPanes';
import { MarketsPulseView } from './MarketsPulseView';
import { hasForegroundDialog, MarketsSearchOverlay } from './MarketsSearchOverlay';
import { MarketsSpotView } from './MarketsSpotView';

export const MARKETS_TAB_RESET_EVENT = 'markets-tab-reset';

export interface MarketsRootProps {
  initialLens?: MarketLensId;
  routePath?: string;
}

export const MarketsRoot: FC<MarketsRootProps> = ({ initialLens, routePath }) => {
  const { t } = useTranslation();
  const isCommand = useFlowPresentation() === 'command';
  const catalog = useMarketsCatalog();
  const {
    account,
    balancesLoading,
    spotRows,
    tokenPrices,
    cachedQuotes,
    perpsMarkets,
    predictionMarkets,
    perpsAvailable,
    predictionsAvailable
  } = catalog;

  const hydrated = useMarketsWatchlistStore(s => s.hydrated);
  const storedLens = useMarketsWatchlistStore(s => s.activeLens);
  const setStoredLens = useMarketsWatchlistStore(s => s.setActiveLens);
  const routeLensOverride = useMarketsWatchlistStore(s => s.routeLensOverride);
  const setRouteLensOverride = useMarketsWatchlistStore(s => s.setRouteLensOverride);

  useHydrateMarketsWatchlist(account.publicKey);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [scrollResetCount, setScrollResetCount] = useState(0);
  const searchActive = searchOpen || searchQuery.trim().length > 0;
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const availableIds = useMemo<MarketLensId[]>(() => {
    if (!perpsAvailable && !predictionsAvailable) return ['spot'];
    const ids: MarketLensId[] = ['pulse', 'spot'];
    if (perpsAvailable) ids.push('perps');
    if (predictionsAvailable) ids.push('predictions');
    return ids;
  }, [perpsAvailable, predictionsAvailable]);

  const tabActive = useTabActive();
  const pageActive = usePageActive();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [localLens, setLocalLens] = useState<MarketLensId>(() => initialLens ?? storedLens);
  const lastInitialLensRef = useRef<MarketLensId | undefined>(undefined);

  const activeLens = useMemo<MarketLensId>(() => {
    if (availableIds.includes(localLens)) return localLens;
    return availableIds[0] ?? 'spot';
  }, [availableIds, localLens]);

  const publishRouteLens = useCallback(
    (lens: MarketLensId, searching: boolean, activeTab = tabActive) => {
      if (!routePath) return;
      if (!activeTab) {
        const current = useMarketsWatchlistStore.getState().routeLensOverride;
        if (current?.pathname === routePath) {
          setRouteLensOverride(null);
        }
        return;
      }
      const searchOverrideLens: MarketLensId = availableIds.includes('pulse') ? 'pulse' : 'spot';
      setRouteLensOverride({ pathname: routePath, lens: searching ? searchOverrideLens : lens });
    },
    [availableIds, routePath, setRouteLensOverride, tabActive]
  );

  const selectLens = useCallback(
    (next: MarketLensId) => {
      if (!availableIds.includes(next)) return;
      setLocalLens(next);
      setStoredLens(next);
      publishRouteLens(next, searchActive);
    },
    [availableIds, publishRouteLens, searchActive, setStoredLens]
  );

  const updateSearch = useCallback(
    (nextOpen: boolean, nextQuery: string) => {
      setSearchOpen(nextOpen);
      setSearchQuery(nextQuery);
      publishRouteLens(activeLens, nextOpen || nextQuery.trim().length > 0);
    },
    [activeLens, publishRouteLens]
  );

  useCloseOnBack(searchActive, () => updateSearch(false, ''));
  // Markets is pushed from the Home top bar, so it carries a back button and the edge swipe.
  const handleBack = useBackWithFallback('/');
  useEdgeSwipePageBack(handleBack, { enabled: !searchActive && !isCommand });

  // Sync explicit route lenses on mount/revisit and publish active route lens override for PageRouter PerpsRuntimeProvider
  const routeLensOverrideCleared = routeLensOverride === null;
  useLayoutEffect(() => {
    if (!tabActive || initialLens === undefined) {
      lastInitialLensRef.current = undefined;
    }
    let publishedLens = activeLens;
    if (
      tabActive &&
      initialLens !== undefined &&
      initialLens !== lastInitialLensRef.current &&
      availableIds.includes(initialLens)
    ) {
      lastInitialLensRef.current = initialLens;
      setLocalLens(initialLens);
      setStoredLens(initialLens);
      publishedLens = initialLens;
    }
    publishRouteLens(publishedLens, searchActive, tabActive);
  }, [
    activeLens,
    availableIds,
    initialLens,
    publishRouteLens,
    routeLensOverrideCleared,
    searchActive,
    setStoredLens,
    tabActive
  ]);

  useEffect(() => {
    if (!routePath) return undefined;
    return () => {
      const current = useMarketsWatchlistStore.getState().routeLensOverride;
      if (current?.pathname === routePath) {
        setRouteLensOverride(null);
      }
    };
  }, [routePath, setRouteLensOverride]);

  // Tab reset listener (re-tapping active Markets BottomNav tab resets search, scroll, and the default lens)
  useEffect(() => {
    const onReset = () => {
      const defaultLens = availableIds.includes('pulse') ? 'pulse' : 'spot';
      setSearchOpen(false);
      setSearchQuery('');
      setLocalLens(defaultLens);
      setStoredLens(defaultLens);
      publishRouteLens(defaultLens, false);
      setScrollResetCount(count => count + 1);
    };
    window.addEventListener(MARKETS_TAB_RESET_EVENT, onReset);
    return () => window.removeEventListener(MARKETS_TAB_RESET_EVENT, onReset);
  }, [availableIds, publishRouteLens, setStoredLens]);

  useMarketsPublicFeeds({
    activeLens,
    searchOpen: searchActive,
    perpsAvailable,
    predictionsAvailable
  });

  const displayPrices = useMemo(() => selectDisplayQuotes(tokenPrices, cachedQuotes), [cachedQuotes, tokenPrices]);

  const emptySearchOutput = useMemo(() => ({ results: [], counts: { all: 0, spot: 0, perps: 0, predictions: 0 } }), []);

  const searchOutput = useMemo(
    () =>
      searchActive
        ? selectUnifiedSearchResults(searchQuery, {
            spot: spotRows,
            perps: perpsMarkets,
            predictions: predictionMarkets,
            perpsAvailable,
            predictionsAvailable
          })
        : emptySearchOutput,
    [
      emptySearchOutput,
      perpsAvailable,
      perpsMarkets,
      predictionMarkets,
      predictionsAvailable,
      searchActive,
      searchQuery,
      spotRows
    ]
  );

  const multiLens = availableIds.length > 1;

  const lensOptions = useMemo<MarketLensOption[]>(() => {
    const labelMap: Record<MarketLensId, string> = {
      pulse: searchActive ? t('marketsFilterAll') : t('marketsLensPulse'),
      spot: t('marketsVenueSpot'),
      perps: t('perps'),
      predictions: t('marketsVenuePredict')
    };
    const iconMap: Record<MarketLensId, IconName> = {
      pulse: IconName.Activity,
      spot: IconName.Convert,
      perps: IconName.Perps,
      predictions: IconName.Predictions
    };
    const badgeMap: Record<MarketLensId, number> = {
      pulse: searchOutput.counts.all,
      spot: searchOutput.counts.spot,
      perps: searchOutput.counts.perps,
      predictions: searchOutput.counts.predictions
    };
    return availableIds.map(id => ({
      id,
      label: labelMap[id],
      icon: iconMap[id],
      ...(searchActive ? { badge: badgeMap[id] } : {})
    }));
  }, [availableIds, searchActive, searchOutput.counts, t]);

  const handleSearchEscape = useCallback(() => {
    if (searchQuery.trim().length > 0) {
      updateSearch(searchOpen, '');
      return;
    }
    updateSearch(false, searchQuery);
    searchInputRef.current?.blur();
  }, [searchOpen, searchQuery, updateSearch]);

  // Desktop keyboard shortcuts: 1-4 switch available lenses, / focuses search, Escape clears search in 2 steps
  useEffect(() => {
    if (!isCommand || !tabActive || !pageActive) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (hasForegroundDialog(rootRef.current)) return;
      const target = e.target as HTMLElement | null;
      const inInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable === true;

      if (e.key === 'Escape' && searchActive) {
        e.preventDefault();
        handleSearchEscape();
        return;
      }
      if (inInput) return;
      if (e.key === '/') {
        e.preventDefault();
        updateSearch(true, searchQuery);
        searchInputRef.current?.focus();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const index = Number(e.key) - 1;
      if (Number.isInteger(index) && index >= 0 && index < availableIds.length) {
        e.preventDefault();
        selectLens(availableIds[index]!);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    availableIds,
    handleSearchEscape,
    isCommand,
    pageActive,
    searchActive,
    searchQuery,
    selectLens,
    tabActive,
    updateSearch
  ]);

  const awaitingPerpsProviderSync =
    Boolean(routePath) &&
    tabActive &&
    !searchActive &&
    activeLens === 'perps' &&
    (routeLensOverride !== null && routeLensOverride.pathname === routePath
      ? routeLensOverride.lens !== 'perps'
      : routePath !== '/markets/perps' && routePath !== '/perps');

  const hasMountedPerpsPaneRef = useRef(false);
  useLayoutEffect(() => {
    if (!perpsAvailable) {
      hasMountedPerpsPaneRef.current = false;
    } else if (activeLens === 'perps' && !searchActive && !awaitingPerpsProviderSync) {
      hasMountedPerpsPaneRef.current = true;
    }
  }, [activeLens, awaitingPerpsProviderSync, perpsAvailable, searchActive]);

  const perpsPane = useMemo(() => <PerpsRoot />, []);
  const predictionsPane = useMemo(() => <PredictionsRoot />, []);

  const panes = useMemo<MarketLensPaneDescriptor[]>(() => {
    const list: MarketLensPaneDescriptor[] = [
      {
        id: 'pulse',
        render: () => (
          <MarketsPulseView
            spotRows={spotRows}
            perpsMarkets={perpsMarkets}
            predictionMarkets={predictionMarkets}
            displayPrices={displayPrices}
            perpsAvailable={perpsAvailable}
            predictionsAvailable={predictionsAvailable}
            onSelectLens={selectLens}
          />
        )
      },
      {
        id: 'spot',
        render: () => <MarketsSpotView rows={spotRows} displayPrices={displayPrices} />
      }
    ];
    if (perpsAvailable) {
      list.push({
        id: 'perps',
        active: !awaitingPerpsProviderSync,
        render: () => (hasMountedPerpsPaneRef.current || !awaitingPerpsProviderSync ? perpsPane : null)
      });
    }
    if (predictionsAvailable) {
      list.push({ id: 'predictions', render: () => predictionsPane });
    }
    return list;
  }, [
    awaitingPerpsProviderSync,
    displayPrices,
    perpsAvailable,
    perpsMarkets,
    perpsPane,
    predictionMarkets,
    predictionsAvailable,
    predictionsPane,
    selectLens,
    spotRows
  ]);

  const commandHeaderSlots = useCommandWorkbenchHeaderSlots(
    isCommand && multiLens ? (
      <MarketsLensRail
        options={lensOptions}
        value={activeLens}
        onChange={selectLens}
        variant="command"
        searchMode={searchActive}
        ariaLabel={t('marketsLensSwitcherAria')}
      />
    ) : null,
    isCommand ? (
      <div className="flex items-center gap-2">
        <SearchInput
          inputRef={searchInputRef}
          size="sm"
          className="w-44 lg:w-56"
          value={searchQuery}
          onChange={v => updateSearch(v.trim().length > 0, v)}
          onEscape={handleSearchEscape}
          placeholder={t('marketsSearchPlaceholder')}
          data-testid="markets-search-input"
        />
      </div>
    ) : null
  );

  const hydratedFlag = hydrated && !balancesLoading ? 'true' : undefined;

  return (
    <div
      ref={rootRef}
      data-testid="markets-root"
      data-markets-hydrated={hydratedFlag}
      data-active-lens={activeLens}
      data-markets-search-active={searchActive ? 'true' : undefined}
      className={cn('flex min-h-0 flex-1 flex-col', !isCommand && 'h-full bg-app-bg')}
    >
      {isCommand ? (
        commandHeaderSlots.node
      ) : (
        <div className="shrink-0 bg-app-bg">
          <TabHeader
            title={t('markets')}
            onBack={handleBack}
            focusTitleOnMount
            actions={
              <TabHeaderAction
                icon={IconName.Search}
                label={t('marketsSearchPlaceholder')}
                active={searchOpen}
                data-testid="markets-search-toggle"
                onClick={() => {
                  if (searchOpen) {
                    updateSearch(false, '');
                  } else {
                    updateSearch(true, searchQuery);
                  }
                }}
              />
            }
            search={{
              open: searchOpen,
              value: searchQuery,
              onChange: v => updateSearch(searchOpen, v),
              onEscape: handleSearchEscape,
              placeholder: t('marketsSearchPlaceholder'),
              'data-testid': 'markets-search-input'
            }}
          />
          <HeaderRule className="mx-4 mb-2" />
          {multiLens && (
            <div className="px-4 pb-2">
              <MarketsLensRail
                options={lensOptions}
                value={activeLens}
                onChange={selectLens}
                variant="compact"
                searchMode={searchActive}
                ariaLabel={t('marketsLensSwitcherAria')}
              />
            </div>
          )}
        </div>
      )}

      {searchActive && (
        <MarketsSearchOverlay
          query={searchQuery}
          activeLens={activeLens}
          results={searchOutput.results}
          onPickRecent={term => {
            updateSearch(true, term);
          }}
          onClearSearch={() => {
            updateSearch(false, '');
          }}
          onShowAllVenues={multiLens ? () => selectLens('pulse') : undefined}
        />
      )}
      <MarketLensPanes
        panes={panes}
        activeLens={activeLens}
        searchActive={searchActive}
        scrollResetCount={scrollResetCount}
      />
    </div>
  );
};
