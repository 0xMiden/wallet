import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant, Card, SectionHeader } from 'components/ui';
import {
  buildCanonicalWatchlistSnapshot,
  resolvePerpsChange24hPct,
  resolvePerpsDisplayPrice
} from 'lib/markets/selectors';
import {
  compareFiniteValues,
  deltaTextToneClass,
  formatCentsOrDash,
  formatPriceOrDash,
  formatSignedDeltaPct,
  parseFiniteNumber
} from 'lib/markets/sparkline';
import type { MarketSearchResult, MarketLensId } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { WatchlistStarButton } from './WatchlistStarButton';

export function hasForegroundDialog(ownEl: HTMLElement | null): boolean {
  return Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(
    dialog => !ownEl || !dialog.contains(ownEl)
  );
}

export interface MarketsSearchOverlayProps {
  query: string;
  activeLens: MarketLensId;
  results: readonly MarketSearchResult[];
  onPickRecent: (query: string) => void;
  onClearSearch: () => void;
  onShowAllVenues?: () => void;
}

function deriveTrendingTerms(results: readonly MarketSearchResult[]): string[] {
  const seen = new Set<string>();
  const picks: string[] = [];
  const add = (raw?: string) => {
    const clean = raw?.trim().toUpperCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    picks.push(clean);
  };

  for (const r of results) {
    if (r.kind === 'spot' && r.spot.verified && typeof r.spot.priceUsd === 'number' && r.spot.priceUsd > 0) {
      add(r.spot.symbol);
      if (picks.length >= 4) return picks;
    }
  }
  const perpsSorted = results
    .filter((r): r is Extract<MarketSearchResult, { kind: 'perps' }> => r.kind === 'perps')
    .sort((a, b) =>
      compareFiniteValues(parseFiniteNumber(a.perp.dayNtlVlm), parseFiniteNumber(b.perp.dayNtlVlm), 'desc')
    );
  for (const r of perpsSorted) {
    add(r.perp.coin);
    if (picks.length >= 4) return picks;
  }
  for (const r of results) {
    if (r.kind === 'spot' && r.spot.verified) {
      add(r.spot.symbol);
      if (picks.length >= 4) return picks;
    }
  }
  return picks;
}

export const MarketsSearchOverlay: FC<MarketsSearchOverlayProps> = ({
  query,
  activeLens,
  results,
  onPickRecent,
  onClearSearch,
  onShowAllVenues
}) => {
  const { t } = useTranslation();
  const isCommand = useFlowPresentation() === 'command';
  const pageActive = usePageActive();
  const recentSearches = useMarketsWatchlistStore(s => s.recentSearches);
  const addRecentSearch = useMarketsWatchlistStore(s => s.addRecentSearch);
  const clearRecentSearches = useMarketsWatchlistStore(s => s.clearRecentSearches);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const overlayRef = useRef<HTMLDivElement>(null);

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

  // Maintain flat keyboard order matching visual grouped sections
  const flatItems = useMemo(() => {
    const list: Array<{ key: string; route: string }> = [];
    for (const r of spotGroup) {
      list.push({ key: r.key, route: `/token-detail/${encodeURIComponent(r.spot.tokenId)}?from=markets` });
    }
    for (const r of perpsGroup) {
      list.push({ key: r.key, route: `/perps/market/${encodeURIComponent(r.perp.coin)}` });
    }
    for (const r of predGroup) {
      list.push({ key: r.key, route: `/predictions/event/${r.prediction.outcomeId}` });
    }
    return list;
  }, [perpsGroup, predGroup, spotGroup]);

  const openRoute = useCallback(
    (route: string) => {
      if (query.trim()) void addRecentSearch(query);
      navigate(route);
    },
    [addRecentSearch, query]
  );

  useEffect(() => {
    setSelectedKey(null);
  }, [activeLens, query]);

  useEffect(() => {
    if (!pageActive || flatItems.length === 0) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (hasForegroundDialog(overlayRef.current)) return;
      const targetNode = e.target as Node | null;
      const targetEl = targetNode instanceof HTMLElement ? targetNode : null;
      const isSearchInput = targetEl?.dataset?.testid === 'markets-search-input';
      const insideOverlay = targetNode instanceof Node && Boolean(overlayRef.current?.contains(targetNode));
      const isGlobalTarget =
        e.target === window || targetNode === null || targetNode === document || targetNode === document.body;
      if (!isSearchInput && !insideOverlay && !isGlobalTarget) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedKey(prev => {
          const index = flatItems.findIndex(item => item.key === prev);
          return flatItems[(index + 1) % flatItems.length]!.key;
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedKey(prev => {
          const index = flatItems.findIndex(item => item.key === prev);
          return flatItems[index <= 0 ? flatItems.length - 1 : index - 1]!.key;
        });
      } else if (e.key === 'Enter') {
        if (targetEl?.closest('button, a, [role="button"]')) return;
        const chosen = selectedKey === null ? flatItems[0] : flatItems.find(item => item.key === selectedKey);
        if (!chosen) return;
        if (targetEl?.tagName === 'INPUT' || selectedKey !== null) {
          e.preventDefault();
          openRoute(chosen.route);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [flatItems, openRoute, pageActive, selectedKey]);

  useEffect(() => {
    if (selectedKey === null) return;
    itemRefs.current.get(selectedKey)?.scrollIntoView?.({ block: 'nearest' });
  }, [flatItems, selectedKey]);
  const outerPadding = isCommand ? 'px-0 pt-0 pb-6' : 'px-4 pt-2 pb-28';
  const trendingTerms = useMemo(() => deriveTrendingTerms(results), [results]);
  const showEmptyTips = !query.trim();
  const canSearchAllVenues = activeLens !== 'pulse' && results.length > 0 && Boolean(onShowAllVenues);
  const searchAllLabel = canSearchAllVenues ? t('marketsSearchAllVenues', { count: results.length }) : '';
  const spotVenueLabel = t('marketsVenueSpot');
  const predVenueLabel = t('marketsVenuePredict');

  return (
    <div
      ref={overlayRef}
      data-testid="markets-search-overlay"
      className={cn('flex-1 min-h-0 space-y-4 overflow-y-auto', outerPadding)}
    >
      {showEmptyTips && recentSearches.length > 0 && (
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <SectionHeader size="md">{t('marketsRecentSearches')}</SectionHeader>
            <button
              type="button"
              onClick={() => void clearRecentSearches()}
              className="inline-flex h-11 items-center rounded-lg px-2 text-pill font-semibold text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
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
                className="inline-flex h-11 items-center rounded-full px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
              >
                <span className="inline-flex h-8 items-center rounded-full bg-fill px-3.5 text-pill font-semibold text-ink hover:bg-fill-pressed">
                  {term}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {showEmptyTips && trendingTerms.length > 0 && (
        <section aria-label={t('marketsTrendingHeading')} className="space-y-2">
          <SectionHeader size="md">{t('marketsTrendingHeading')}</SectionHeader>
          <div className="flex flex-wrap gap-1.5">
            {trendingTerms.map(term => (
              <button
                key={term}
                type="button"
                data-testid={`markets-trending-chip-${term}`}
                onClick={() => onPickRecent(term)}
                className="inline-flex h-11 items-center rounded-full px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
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
        <Card surface="fill" className="space-y-3 p-6 text-center" data-testid="markets-search-empty">
          <p className="text-row-title font-semibold text-ink">{t('marketsSearchNoResultsTitle')}</p>
          <p className="text-body-sm text-muted">{t('marketsSearchNoResultsSubtitle')}</p>
          <div className="flex flex-wrap justify-center gap-2">
            {canSearchAllVenues && onShowAllVenues && (
              <Button
                variant={ButtonVariant.Primary}
                data-testid="markets-search-all-venues"
                className="w-auto px-4"
                onClick={onShowAllVenues}
              >
                {searchAllLabel}
              </Button>
            )}
            <Button
              variant={ButtonVariant.Secondary}
              className="w-auto border border-hairline bg-page px-4 text-ink hover:bg-fill-pressed"
              onClick={onClearSearch}
            >
              {t('marketsClearSearch')}
            </Button>
          </div>
        </Card>
      ) : (
        <div className="space-y-4">
          {spotGroup.length > 0 && (
            <section className="space-y-1.5">
              <SectionHeader size="md">{t('marketsVenueSpot')}</SectionHeader>
              <div className="divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
                {spotGroup.map(({ key, spot }) => {
                  const subText =
                    spot.title.trim().toUpperCase() === spot.symbol.trim().toUpperCase()
                      ? t('marketsVenueSpot')
                      : spot.symbol;
                  const priceText = formatPriceOrDash(spot.priceUsd);
                  const deltaText = formatSignedDeltaPct(spot.change24hPct, 2);
                  const deltaClass = deltaTextToneClass(spot.change24hPct);
                  const isHighlighted = selectedKey === key;

                  return (
                    <div
                      key={spot.canonicalTokenId}
                      className={cn('flex items-center gap-1.5 px-3 py-1', isHighlighted && 'bg-fill-pressed/70')}
                    >
                      <button
                        ref={el => {
                          if (el) itemRefs.current.set(key, el);
                          else itemRefs.current.delete(key);
                        }}
                        type="button"
                        data-highlighted={isHighlighted ? 'true' : undefined}
                        data-testid={`search-result-spot-${spot.symbol}`}
                        onClick={() => openRoute(`/token-detail/${encodeURIComponent(spot.tokenId)}?from=markets`)}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                      >
                        <TokenLogo faucetId={spot.tokenId} size="md" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-row-title font-semibold text-ink">{spot.title}</div>
                          <div className="flex items-center gap-1.5 text-caption text-muted">
                            <span className="size-1.5 shrink-0 rounded-full bg-accent-primary" />
                            <span>{subText}</span>
                          </div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-value font-semibold text-ink">{priceText}</div>
                          {typeof spot.change24hPct === 'number' && (
                            <div className={cn('text-caption font-semibold', deltaClass)}>{deltaText}</div>
                          )}
                        </div>
                      </button>
                      <WatchlistStarButton
                        kind="spot"
                        id={spot.tokenId}
                        label={spot.title}
                        snapshot={buildCanonicalWatchlistSnapshot({
                          kind: 'spot',
                          row: spot,
                          venueLabel: spotVenueLabel
                        })}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {perpsGroup.length > 0 && (
            <section className="space-y-1.5">
              <SectionHeader size="md">{t('perps')}</SectionHeader>
              <div className="divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
                {perpsGroup.map(({ key, perp }) => {
                  const ticker = t('marketsPerpTicker', { coin: perp.coin });
                  const leverageLabel = t('marketsMaxLeverageBadge', { leverage: perp.maxLeverage });
                  const priceText = formatPriceOrDash(resolvePerpsDisplayPrice(perp));
                  const changePct = resolvePerpsChange24hPct(perp);
                  const deltaText = formatSignedDeltaPct(changePct, 2);
                  const deltaClass = deltaTextToneClass(changePct);
                  const isHighlighted = selectedKey === key;

                  return (
                    <div
                      key={perp.coin}
                      className={cn('flex items-center gap-1.5 px-3 py-1', isHighlighted && 'bg-fill-pressed/70')}
                    >
                      <button
                        ref={el => {
                          if (el) itemRefs.current.set(key, el);
                          else itemRefs.current.delete(key);
                        }}
                        type="button"
                        data-highlighted={isHighlighted ? 'true' : undefined}
                        data-testid={`search-result-perps-${perp.coin}`}
                        onClick={() => openRoute(`/perps/market/${encodeURIComponent(perp.coin)}`)}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                      >
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-perps-tint text-tag font-semibold text-accent-perps-ink">
                          {perp.coin.slice(0, 4)}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-row-title font-semibold text-ink">{ticker}</div>
                          <div className="flex items-center gap-1.5 text-caption text-muted">
                            <span className="size-1.5 rounded-full bg-accent-perps" />
                            <span>{leverageLabel}</span>
                          </div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-value font-semibold text-ink">{priceText}</div>
                          {changePct !== undefined && (
                            <div className={cn('text-caption font-semibold', deltaClass)}>{deltaText}</div>
                          )}
                        </div>
                      </button>
                      <WatchlistStarButton
                        kind="perps"
                        id={perp.coin}
                        label={ticker}
                        snapshot={buildCanonicalWatchlistSnapshot({
                          kind: 'perps',
                          market: perp,
                          title: ticker,
                          subtitle: leverageLabel
                        })}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {predGroup.length > 0 && (
            <section className="space-y-1.5">
              <SectionHeader size="md">{t('marketsVenuePredict')}</SectionHeader>
              <div className="divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
                {predGroup.map(({ key, prediction }) => {
                  const centsText = formatCentsOrDash(prediction.yesPx);
                  const hasDelta = Number.isFinite(prediction.change24hPct);
                  const predDeltaText = hasDelta ? formatSignedDeltaPct(prediction.change24hPct, 2) : null;
                  const predDeltaClass = deltaTextToneClass(prediction.change24hPct);
                  const isHighlighted = selectedKey === key;

                  return (
                    <div
                      key={prediction.outcomeId}
                      className={cn('flex items-center gap-1.5 px-3 py-1', isHighlighted && 'bg-fill-pressed/70')}
                    >
                      <button
                        ref={el => {
                          if (el) itemRefs.current.set(key, el);
                          else itemRefs.current.delete(key);
                        }}
                        type="button"
                        data-highlighted={isHighlighted ? 'true' : undefined}
                        data-testid={`search-result-predictions-${prediction.outcomeId}`}
                        onClick={() => openRoute(`/predictions/event/${prediction.outcomeId}`)}
                        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                      >
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-predictions-tint text-accent-predictions-ink">
                          <Icon name={IconName.Predictions} size="xs" fill="currentColor" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-row-title font-semibold text-ink">{prediction.title}</div>
                          <div className="text-caption text-muted">{prediction.shortLabel}</div>
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-value font-semibold text-ink">{centsText}</div>
                          {predDeltaText && (
                            <div className={cn('text-caption font-semibold', predDeltaClass)}>{predDeltaText}</div>
                          )}
                        </div>
                      </button>
                      <WatchlistStarButton
                        kind="predictions"
                        id={String(prediction.outcomeId)}
                        label={prediction.shortLabel || prediction.title}
                        snapshot={buildCanonicalWatchlistSnapshot({
                          kind: 'predictions',
                          market: prediction,
                          venueLabel: predVenueLabel
                        })}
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
