import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant, Card, SectionHeader } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import type { MarketSearchResult, MarketLensId } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { WatchlistStarButton } from './WatchlistStarButton';

export interface MarketsSearchOverlayProps {
  query: string;
  activeLens: MarketLensId;
  results: readonly MarketSearchResult[];
  onPickRecent: (query: string) => void;
  onClearSearch: () => void;
}

export const MarketsSearchOverlay: FC<MarketsSearchOverlayProps> = ({
  query,
  activeLens,
  results,
  onPickRecent,
  onClearSearch
}) => {
  const { t } = useTranslation();
  const isCommand = useFlowPresentation() === 'command';
  const recentSearches = useMarketsWatchlistStore(s => s.recentSearches);
  const addRecentSearch = useMarketsWatchlistStore(s => s.addRecentSearch);
  const clearRecentSearches = useMarketsWatchlistStore(s => s.clearRecentSearches);

  const visibleResults = useMemo(() => {
    if (activeLens === 'pulse') return results;
    return results.filter(r => r.kind === activeLens);
  }, [activeLens, results]);

  const spotGroup = visibleResults.filter((r): r is Extract<MarketSearchResult, { kind: 'spot' }> => r.kind === 'spot');
  const perpsGroup = visibleResults.filter(
    (r): r is Extract<MarketSearchResult, { kind: 'perps' }> => r.kind === 'perps'
  );
  const predGroup = visibleResults.filter(
    (r): r is Extract<MarketSearchResult, { kind: 'predictions' }> => r.kind === 'predictions'
  );

  const openRoute = (route: string) => {
    if (query.trim()) void addRecentSearch(query);
    navigate(route);
  };

  return (
    <div
      data-testid="markets-search-overlay"
      className={cn('space-y-4 overflow-y-auto flex-1 min-h-0', isCommand ? 'px-6 py-4' : 'px-4 pt-2 pb-28')}
    >
      {!query.trim() && recentSearches.length > 0 && (
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <SectionHeader size="md">{t('marketsRecentSearches')}</SectionHeader>
            <button
              type="button"
              onClick={() => void clearRecentSearches()}
              className="inline-flex h-11 items-center px-2 text-pill font-semibold text-muted hover:text-ink rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
            >
              {t('clear')}
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {recentSearches.map(term => (
              <button
                key={term}
                type="button"
                data-testid={`markets-recent-chip-${term}`}
                onClick={() => onPickRecent(term)}
                className="inline-flex h-11 items-center px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 rounded-full"
              >
                <span className="inline-flex h-8 items-center rounded-full bg-fill px-3.5 text-pill font-semibold text-ink hover:bg-fill-pressed">
                  {term}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {visibleResults.length === 0 ? (
        <Card surface="fill" className="p-6 text-center space-y-3" data-testid="markets-search-empty">
          <p className="text-row-title font-semibold text-ink">{t('marketsSearchNoResultsTitle')}</p>
          <p className="text-body-sm text-muted">{t('marketsSearchNoResultsSubtitle')}</p>
          <div className="flex justify-center">
            <Button variant={ButtonVariant.Secondary} className="w-auto px-4" onClick={onClearSearch}>
              {t('marketsClearSearch')}
            </Button>
          </div>
        </Card>
      ) : (
        <div className="space-y-4">
          {spotGroup.length > 0 && (
            <section className="space-y-1.5">
              <SectionHeader size="md">{t('marketsVenueSpot')}</SectionHeader>
              <div className="overflow-hidden rounded-2xl bg-fill divide-y divide-hairline">
                {spotGroup.map(({ spot }) => (
                  <div key={spot.canonicalTokenId} className="flex items-center gap-1.5 px-3 py-1">
                    <button
                      type="button"
                      data-testid={`search-result-spot-${spot.symbol}`}
                      onClick={() => openRoute(`/token-detail/${encodeURIComponent(spot.tokenId)}?from=markets`)}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                    >
                      <TokenLogo faucetId={spot.tokenId} size="md" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-row-title font-semibold text-ink">{spot.title}</div>
                        <div className="flex items-center gap-1.5 text-caption text-muted">
                          <span className="size-1.5 shrink-0 rounded-full bg-accent-primary" />
                          <span>
                            {spot.title.trim().toUpperCase() === spot.symbol.trim().toUpperCase()
                              ? t('marketsVenueSpot')
                              : spot.symbol}
                          </span>
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums text-value font-semibold text-ink">
                        {spot.priceUsd !== undefined ? formatUsdDisplay(spot.priceUsd) : '—'}
                      </div>
                    </button>
                    <WatchlistStarButton kind="spot" id={spot.tokenId} label={spot.title} />
                  </div>
                ))}
              </div>
            </section>
          )}

          {perpsGroup.length > 0 && (
            <section className="space-y-1.5">
              <SectionHeader size="md">{t('perps')}</SectionHeader>
              <div className="overflow-hidden rounded-2xl bg-fill divide-y divide-hairline">
                {perpsGroup.map(({ perp }) => (
                  <div key={perp.coin} className="flex items-center gap-1.5 px-3 py-1">
                    <button
                      type="button"
                      data-testid={`search-result-perps-${perp.coin}`}
                      onClick={() => openRoute(`/perps/market/${encodeURIComponent(perp.coin)}`)}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill-pressed text-badge font-semibold text-ink">
                        {perp.coin.slice(0, 3)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-row-title font-semibold text-ink">{perp.coin}-PERP</div>
                        <div className="flex items-center gap-1.5 text-caption text-muted">
                          <span className="size-1.5 rounded-full bg-accent-perps" />
                          <span>{perp.maxLeverage}x</span>
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums text-value font-semibold text-ink">
                        {formatUsdDisplay(perp.markPx)}
                      </div>
                    </button>
                    <WatchlistStarButton kind="perps" id={perp.coin} label={`${perp.coin}-PERP`} />
                  </div>
                ))}
              </div>
            </section>
          )}

          {predGroup.length > 0 && (
            <section className="space-y-1.5">
              <SectionHeader size="md">{t('marketsVenuePredict')}</SectionHeader>
              <div className="overflow-hidden rounded-2xl bg-fill divide-y divide-hairline">
                {predGroup.map(({ prediction }) => {
                  const yesCents = Math.round(Number(prediction.yesPx) * 100);
                  return (
                    <div key={prediction.outcomeId} className="flex items-center gap-1.5 px-3 py-1">
                      <button
                        type="button"
                        data-testid={`search-result-predictions-${prediction.outcomeId}`}
                        onClick={() => openRoute(`/predictions/event/${prediction.outcomeId}`)}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                      >
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill-pressed">
                          <span className="size-2.5 rounded-full bg-accent-predictions" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-row-title font-semibold text-ink">{prediction.title}</div>
                          <div className="text-caption text-muted">{prediction.shortLabel}</div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums text-value font-semibold text-positive-ink">
                          {Number.isFinite(yesCents) ? `${yesCents}¢` : '—'}
                        </div>
                      </button>
                      <WatchlistStarButton
                        kind="predictions"
                        id={String(prediction.outcomeId)}
                        label={prediction.shortLabel || prediction.title}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};
