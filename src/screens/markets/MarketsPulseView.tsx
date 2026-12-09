import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant, Card, CardButton, Pill, SectionHeader, Sparkline } from 'components/ui';
import { useCachedSpotSparklines } from 'lib/markets/kline-cache-read';
import {
  buildCanonicalWatchlistSnapshot,
  buildStarterWatchlistItems,
  resolvePerpsChange24hPct,
  selectPulseMovers
} from 'lib/markets/selectors';
import {
  EMPTY_METRIC_DASH,
  formatCentsOrDash,
  formatPriceOrDash,
  formatSignedDeltaPct,
  resolveSparklineSeries,
  venueDotClass
} from 'lib/markets/sparkline';
import type { MarketKind, MarketLensId, SpotMarketRow, WatchlistSnapshot } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import type { TokenPrices } from 'lib/prices/binance';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { WatchlistStarButton } from './WatchlistStarButton';

export interface MarketsPulseViewProps {
  spotRows: readonly SpotMarketRow[];
  perpsMarkets: readonly PerpsMarket[];
  predictionMarkets: readonly PredictionOutcomeMarket[];
  displayPrices?: TokenPrices;
  perpsAvailable: boolean;
  predictionsAvailable: boolean;
  onSelectLens: (lens: MarketLensId) => void;
}

interface ResolvedWatchlistEntry {
  kind: MarketKind;
  key: string;
  id: string;
  title: string;
  subtitle: string;
  priceLabel: string;
  deltaPct?: number;
  route: string;
  tokenId?: string;
}

const DEFAULT_WATCHLIST_PREVIEW_COUNT = 4;

export const MarketsPulseView: FC<MarketsPulseViewProps> = ({
  spotRows,
  perpsMarkets,
  predictionMarkets,
  displayPrices,
  perpsAvailable,
  predictionsAvailable,
  onSelectLens
}) => {
  const { t } = useTranslation();
  const isCommand = useFlowPresentation() === 'command';
  const [showAllWatchlist, setShowAllWatchlist] = useState(false);
  const watchlistItems = useMarketsWatchlistStore(s => s.items);
  const seedStarterWatchlist = useMarketsWatchlistStore(s => s.seedStarterWatchlist);
  const updateSnapshots = useMarketsWatchlistStore(s => s.updateSnapshots);
  const predictionsCloseOnly = usePredictionsAvailability({ load: false }).closeOnly;

  const { resolvedWatchlist, liveSnapshots } = useMemo(() => {
    const spotMap = new Map(spotRows.map(r => [r.canonicalTokenId, r] as const));
    const spotRawMap = new Map(spotRows.map(r => [r.tokenId, r] as const));
    const perpsMap = new Map(perpsMarkets.map(m => [m.coin, m] as const));
    const predMap = new Map(predictionMarkets.map(m => [String(m.outcomeId), m] as const));

    const out: ResolvedWatchlistEntry[] = [];
    const snapUpdates: Record<string, WatchlistSnapshot> = {};
    for (const item of watchlistItems) {
      if (item.kind === 'spot') {
        const s = spotRawMap.get(item.id) ?? spotMap.get(item.id);
        if (s) {
          const subtitle =
            s.title.trim().toUpperCase() === s.symbol.trim().toUpperCase() ? t('marketsVenueSpot') : s.symbol;
          const priceLabel = formatPriceOrDash(s.priceUsd);
          snapUpdates[item.key] = buildCanonicalWatchlistSnapshot({
            kind: 'spot',
            row: s,
            venueLabel: t('marketsVenueSpot')
          });
          out.push({
            kind: 'spot',
            key: item.key,
            id: item.id,
            title: s.title,
            subtitle,
            priceLabel,
            deltaPct: s.change24hPct,
            route: `/token-detail/${encodeURIComponent(s.tokenId)}?from=markets`,
            tokenId: s.tokenId
          });
        } else if (item.snapshot) {
          out.push({
            kind: 'spot',
            key: item.key,
            id: item.id,
            title: item.snapshot.title,
            subtitle: item.snapshot.subtitle ?? t('marketsVenueSpot'),
            priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: item.snapshot.changePct,
            route: `/token-detail/${encodeURIComponent(item.id)}?from=markets`,
            tokenId: item.id
          });
        }
      } else if (item.kind === 'perps' && perpsAvailable) {
        const p = perpsMap.get(item.id);
        if (p) {
          const title = t('marketsPerpTicker', { coin: p.coin });
          const subtitle = t('marketsMaxLeverageBadge', { leverage: p.maxLeverage });
          const canonicalSubtitle = `${subtitle} ${t('marketsVenuePerp')}`;
          const priceLabel = formatPriceOrDash(p.markPx);
          const deltaPct = resolvePerpsChange24hPct(p);
          snapUpdates[item.key] = buildCanonicalWatchlistSnapshot({
            kind: 'perps',
            market: p,
            title,
            subtitle: canonicalSubtitle
          });
          out.push({
            kind: 'perps',
            key: item.key,
            id: item.id,
            title,
            subtitle,
            priceLabel,
            deltaPct,
            route: `/perps/market/${encodeURIComponent(p.coin)}`
          });
        } else if (item.snapshot) {
          out.push({
            kind: 'perps',
            key: item.key,
            id: item.id,
            title: item.snapshot.title,
            subtitle: item.snapshot.subtitle ?? t('marketsVenuePerp'),
            priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: item.snapshot.changePct,
            route: `/perps/market/${encodeURIComponent(item.id)}`
          });
        }
      } else if (item.kind === 'predictions' && predictionsAvailable) {
        const pr = predMap.get(item.id);
        if (pr) {
          const title = pr.shortLabel || pr.title;
          const subtitle = t('marketsVenuePredict');
          const priceLabel = formatCentsOrDash(pr.yesPx);
          const deltaPct = Number.isFinite(pr.change24hPct) ? pr.change24hPct : undefined;
          snapUpdates[item.key] = buildCanonicalWatchlistSnapshot({
            kind: 'predictions',
            market: pr,
            venueLabel: subtitle
          });
          out.push({
            kind: 'predictions',
            key: item.key,
            id: item.id,
            title,
            subtitle,
            priceLabel,
            deltaPct,
            route: `/predictions/event/${pr.outcomeId}`
          });
        } else if (item.snapshot) {
          out.push({
            kind: 'predictions',
            key: item.key,
            id: item.id,
            title: item.snapshot.title,
            subtitle: item.snapshot.subtitle ?? t('marketsVenuePredict'),
            priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: item.snapshot.changePct,
            route: `/predictions/event/${encodeURIComponent(item.id)}`
          });
        }
      }
    }
    return { resolvedWatchlist: out, liveSnapshots: snapUpdates };
  }, [perpsAvailable, perpsMarkets, predictionMarkets, predictionsAvailable, spotRows, t, watchlistItems]);

  useEffect(() => {
    if (Object.keys(liveSnapshots).length > 0) {
      void updateSnapshots(liveSnapshots);
    }
  }, [liveSnapshots, updateSnapshots]);

  const allMovers = useMemo(
    () => selectPulseMovers(spotRows, perpsMarkets, { perpsAvailable, limit: 12 }),
    [perpsAvailable, perpsMarkets, spotRows]
  );

  // Deduplicate Top Movers against visible Watchlist rows when enough distinct movers exist
  const movers = useMemo(() => {
    const watchedKeys = new Set(resolvedWatchlist.map(w => w.key));
    const distinct = allMovers.filter(m => !watchedKeys.has(m.key));
    return (distinct.length >= 3 ? distinct : allMovers).slice(0, 6);
  }, [allMovers, resolvedWatchlist]);

  const sparklineSymbols = useMemo(
    () => movers.map(m => m.sparklineSymbol).filter((s): s is string => Boolean(s)),
    [movers]
  );
  const sparklines = useCachedSpotSparklines(sparklineSymbols, displayPrices);

  const featuredPrediction = useMemo(() => {
    if (!predictionsAvailable) return undefined;
    return [...predictionMarkets].filter(m => !m.settled).sort((a, b) => Number(b.dayNtlVlm) - Number(a.dayNtlVlm))[0];
  }, [predictionMarkets, predictionsAvailable]);

  const starterItems = useMemo(
    () =>
      buildStarterWatchlistItems({
        spot: spotRows,
        perps: perpsMarkets,
        predictions: predictionMarkets,
        perpsAvailable,
        predictionsAvailable
      }),
    [perpsAvailable, perpsMarkets, predictionMarkets, predictionsAvailable, spotRows]
  );

  const outerPadding = isCommand ? 'px-0 pt-0 pb-6' : 'px-4 pt-1 pb-28';
  const visibleWatchlist = showAllWatchlist
    ? resolvedWatchlist
    : resolvedWatchlist.slice(0, DEFAULT_WATCHLIST_PREVIEW_COUNT);
  const canToggleWatchlist = resolvedWatchlist.length > DEFAULT_WATCHLIST_PREVIEW_COUNT;
  const watchlistToggleLabel = showAllWatchlist
    ? t('marketsShowLess')
    : t('marketsShowAll', { count: resolvedWatchlist.length });
  const liveLabel = t('marketsLiveStatus');

  const featuredDeltaPct = featuredPrediction?.change24hPct ?? 0;
  const featuredPillTone = featuredDeltaPct >= 0 ? 'positive' : 'negative';
  const featuredDeltaText = formatSignedDeltaPct(featuredDeltaPct, 1);
  const featuredYesLabel = featuredPrediction?.sideSpecs[0]?.shortLabel || t('predictionsYes');
  const featuredNoLabel = featuredPrediction?.sideSpecs[1]?.shortLabel || t('predictionsNo');
  const featuredYesCents = featuredPrediction ? Math.round(Number(featuredPrediction.yesPx) * 100) : 50;
  const featuredNoCents = featuredPrediction ? Math.round(Number(featuredPrediction.noPx) * 100) : 50;
  const featuredYesText = t('predictionsYesCents', { label: featuredYesLabel, cents: featuredYesCents });
  const featuredNoText = t('predictionsNoCents', { label: featuredNoLabel, cents: featuredNoCents });

  return (
    <div data-testid="markets-pulse-view" className={cn(outerPadding, 'grid grid-cols-1 gap-4 lg:grid-cols-12')}>
      <div className="space-y-4 lg:col-span-8">
        <section aria-label={t('marketsWatchlistTitle')} className="space-y-2">
          <div className="flex min-h-11 items-center justify-between gap-2">
            <SectionHeader size="md" className="pb-0">
              {t('marketsWatchlistTitle')}
            </SectionHeader>
            {canToggleWatchlist ? (
              <button
                type="button"
                data-testid="pulse-watchlist-show-all"
                onClick={() => setShowAllWatchlist(prev => !prev)}
                className="inline-flex h-11 items-center rounded-lg px-2 text-pill font-semibold text-accent-tint-ink hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 dark:text-accent-primary"
              >
                {watchlistToggleLabel}
              </button>
            ) : (
              resolvedWatchlist.length > 0 && (
                <span className="text-badge font-medium text-muted tabular-nums">{resolvedWatchlist.length}</span>
              )
            )}
          </div>

          {resolvedWatchlist.length === 0 ? (
            <Card surface="fill" className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-row-title font-semibold text-ink">{t('marketsWatchlistEmptyTitle')}</p>
                <p className="text-body-sm text-muted">{t('marketsWatchlistEmptySubtitle')}</p>
              </div>
              <Button
                variant={ButtonVariant.Secondary}
                data-testid="markets-build-starter-watchlist"
                className="w-full shrink-0 border border-hairline bg-page text-ink hover:bg-fill-pressed sm:w-auto sm:px-4"
                onClick={() => void seedStarterWatchlist(starterItems)}
              >
                {t('marketsBuildStarterWatchlist')}
              </Button>
            </Card>
          ) : (
            <div className="divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
              {visibleWatchlist.map(entry => {
                const spark = resolveSparklineSeries(undefined, entry.deltaPct);
                const deltaText = formatSignedDeltaPct(entry.deltaPct, 2);
                const dotClass = venueDotClass(entry.kind);
                return (
                  <div
                    key={entry.key}
                    className="flex items-center gap-1.5 px-2.5 min-[360px]:px-3 py-1 transition-colors [@media(hover:hover)]:hover:bg-fill-pressed/60"
                  >
                    <button
                      type="button"
                      data-testid={`pulse-watchlist-row-${entry.key}`}
                      onClick={() => navigate(entry.route)}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 min-[360px]:gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                    >
                      {entry.kind === 'spot' ? (
                        <TokenLogo faucetId={entry.tokenId} size="md" />
                      ) : entry.kind === 'perps' ? (
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-perps-tint text-tag font-semibold text-accent-perps-ink">
                          {entry.id.slice(0, 4)}
                        </span>
                      ) : (
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-predictions-tint text-accent-predictions-ink">
                          <Icon name={IconName.Predictions} size="xs" />
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-row-title font-semibold text-ink">{entry.title}</div>
                        <div className="flex items-center gap-1.5 text-caption text-muted">
                          <span className={cn('size-1.5 shrink-0 rounded-full', dotClass)} />
                          <span className="truncate">{entry.subtitle}</span>
                        </div>
                      </div>
                      <div className="min-w-[82px] shrink-0 text-right tabular-nums">
                        <div className="text-value font-semibold text-ink">{entry.priceLabel}</div>
                        <div className={cn('text-caption font-semibold', spark.deltaTone)}>{deltaText}</div>
                      </div>
                    </button>
                    <WatchlistStarButton kind={entry.kind} id={entry.id} label={entry.title} />
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section aria-label={t('marketsTopMoversTitle')} className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <SectionHeader size="md" className="pb-0">
              {t('marketsTopMoversTitle')}
            </SectionHeader>
            <button
              type="button"
              data-testid="pulse-see-all-spot"
              onClick={() => onSelectLens('spot')}
              className="inline-flex h-11 items-center rounded-lg px-2 text-pill font-semibold text-accent-tint-ink hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 dark:text-accent-primary"
            >
              {t('marketsSeeAll')}
            </button>
          </div>

          {movers.length === 0 ? (
            <Card surface="fill" className="p-4 text-body-sm text-muted">
              {t('marketsNoMoversYet')}
            </Card>
          ) : (
            (() => {
              const hasAnyMoverSparkline = movers.some(mover => {
                const pts = mover.sparklineSymbol
                  ? sparklines?.get(mover.sparklineSymbol)?.points.map(p => p.value)
                  : undefined;
                return resolveSparklineSeries(pts, mover.change24hPct).hasRealPoints;
              });
              return (
                <div className="divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
                  {movers.map(mover => {
                    const rawPts = mover.sparklineSymbol
                      ? sparklines?.get(mover.sparklineSymbol)?.points.map(p => p.value)
                      : undefined;
                    const spark = resolveSparklineSeries(rawPts, mover.change24hPct);
                    const dotClass = venueDotClass(mover.kind);
                    const venueLabel = mover.kind === 'perps' ? t('marketsVenuePerp') : t('marketsVenueSpot');
                    const leverageSuffix = mover.maxLeverage
                      ? ` · ${t('marketsMaxLeverageBadge', { leverage: mover.maxLeverage })}`
                      : '';
                    const subtitleText = `${venueLabel}${leverageSuffix}`;
                    const priceText = formatPriceOrDash(mover.priceUsd);
                    const deltaText = formatSignedDeltaPct(mover.change24hPct, 2);
                    const titleText = mover.kind === 'perps' ? mover.symbol : mover.title;
                    const starLabel =
                      mover.kind === 'perps' ? t('marketsPerpTicker', { coin: mover.symbol }) : mover.title;
                    const moverSnapshot: WatchlistSnapshot = {
                      title: starLabel,
                      subtitle: subtitleText,
                      priceText,
                      changePct: mover.change24hPct
                    };

                    return (
                      <div
                        key={mover.key}
                        className="flex items-center gap-1.5 px-3 py-1 transition-colors [@media(hover:hover)]:hover:bg-fill-pressed/60"
                      >
                        <button
                          type="button"
                          data-testid={`pulse-mover-${mover.key}`}
                          onClick={() => navigate(mover.route)}
                          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 min-[390px]:gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                        >
                          {mover.kind === 'spot' ? (
                            <TokenLogo faucetId={mover.tokenId} size="md" />
                          ) : (
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-perps-tint text-tag font-semibold text-accent-perps-ink">
                              {mover.symbol.slice(0, 4)}
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-row-title font-semibold text-ink">{titleText}</div>
                            <div className="flex items-center gap-1.5 whitespace-nowrap text-caption text-muted">
                              <span className={cn('size-1.5 shrink-0 rounded-full', dotClass)} />
                              <span className="whitespace-nowrap">{subtitleText}</span>
                            </div>
                          </div>
                          {hasAnyMoverSparkline && (
                            <div className="hidden min-[360px]:block shrink-0" aria-hidden="true">
                              {spark.hasRealPoints ? (
                                <Sparkline
                                  points={spark.points}
                                  minRange={spark.minRange}
                                  width={44}
                                  height={22}
                                  strokeWidth={1.6}
                                  areaOpacity={spark.direction === 'neutral' ? 0 : 0.1}
                                  smooth
                                  color={spark.color}
                                />
                              ) : (
                                <span className="inline-block h-[22px] w-11" />
                              )}
                            </div>
                          )}
                          <div className="min-w-[74px] shrink-0 text-right tabular-nums">
                            <div className="text-value font-semibold text-ink">{priceText}</div>
                            <div className={cn('text-caption font-semibold', spark.deltaTone)}>{deltaText}</div>
                          </div>
                        </button>
                        <WatchlistStarButton
                          kind={mover.kind}
                          id={mover.id}
                          label={starLabel}
                          snapshot={moverSnapshot}
                        />
                      </div>
                    );
                  })}
                </div>
              );
            })()
          )}
        </section>
      </div>

      <div className="space-y-4 lg:col-span-4">
        {featuredPrediction && (
          <section aria-label={t('marketsFeaturedPredictionTitle')} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <SectionHeader size="md" className="pb-0">
                {t('marketsFeaturedPredictionTitle')}
              </SectionHeader>
              <button
                type="button"
                onClick={() => onSelectLens('predictions')}
                className="inline-flex h-11 items-center rounded-lg px-2 text-pill font-semibold text-accent-tint-ink hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 dark:text-accent-primary"
              >
                {t('marketsSeeAll')}
              </button>
            </div>
            <Card
              surface="fill"
              padding="none"
              data-testid="pulse-featured-prediction"
              className="w-full space-y-2.5 p-3.5"
            >
              <button
                type="button"
                data-testid="pulse-featured-prediction-open"
                onClick={() => navigate(`/predictions/event/${featuredPrediction.outcomeId}`)}
                className="w-full space-y-1.5 text-left rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-muted">
                    <span className="size-1.5 rounded-full bg-accent-predictions" />
                    {t('marketsVenuePredict')}
                  </span>
                  <Pill size="sm" tone={featuredPillTone} className="tabular-nums">
                    {featuredDeltaText}
                  </Pill>
                </div>
                <p className="line-clamp-2 text-row-title font-semibold text-ink">{featuredPrediction.title}</p>
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="pulse-featured-quick-yes"
                  onClick={() =>
                    predictionsCloseOnly
                      ? navigate(`/predictions/event/${featuredPrediction.outcomeId}`)
                      : navigate(`/predictions/trade/${featuredPrediction.outcomeId}?side=0&action=buy`)
                  }
                  className={cn(
                    'flex min-h-11 items-center justify-center rounded-xl px-3 text-body-sm font-semibold tabular-nums transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
                    predictionsCloseOnly
                      ? 'border border-hairline bg-page text-ink'
                      : 'bg-predictions-yes-bg text-predictions-yes-on'
                  )}
                >
                  {featuredYesText}
                </button>
                <button
                  type="button"
                  data-testid="pulse-featured-quick-no"
                  onClick={() =>
                    predictionsCloseOnly
                      ? navigate(`/predictions/event/${featuredPrediction.outcomeId}`)
                      : navigate(`/predictions/trade/${featuredPrediction.outcomeId}?side=1&action=buy`)
                  }
                  className={cn(
                    'flex min-h-11 items-center justify-center rounded-xl px-3 text-body-sm font-semibold tabular-nums transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
                    predictionsCloseOnly
                      ? 'border border-hairline bg-page text-ink'
                      : 'bg-predictions-no-bg text-predictions-no-on'
                  )}
                >
                  {featuredNoText}
                </button>
              </div>
            </Card>
          </section>
        )}

        <section aria-label={t('marketsVenuesTitle')} className="space-y-2">
          <SectionHeader size="md">{t('marketsVenuesTitle')}</SectionHeader>
          <div className="flex flex-col gap-2">
            <CardButton
              surface="fill"
              padding="none"
              data-testid="pulse-jump-spot"
              onClick={() => onSelectLens('spot')}
              className="flex min-h-11 w-full items-center justify-between gap-3 p-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 text-caption font-semibold text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-accent-primary" />
                    {t('marketsVenueSpot')}
                  </span>
                  <span className="tabular-nums">{t('marketsTelemetryCount', { count: spotRows.length })}</span>
                </div>
                <div className="truncate text-row-title font-semibold text-ink">{t('marketsJumpSpotSubtitle')}</div>
              </div>
              <Icon name={IconName.ChevronRight} size="xs" className="shrink-0 text-muted" />
            </CardButton>

            {perpsAvailable && (
              <CardButton
                surface="fill"
                padding="none"
                data-testid="pulse-jump-perps"
                onClick={() => onSelectLens('perps')}
                className="flex min-h-11 w-full items-center justify-between gap-3 p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 text-caption font-semibold text-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-1.5 shrink-0 rounded-full bg-accent-perps" />
                      {t('perps')}
                    </span>
                    <span className="tabular-nums">
                      {perpsMarkets.length > 0 ? t('marketsTelemetryCount', { count: perpsMarkets.length }) : liveLabel}
                    </span>
                  </div>
                  <div className="truncate text-row-title font-semibold text-ink">{t('marketsJumpPerpsSubtitle')}</div>
                </div>
                <Icon name={IconName.ChevronRight} size="xs" className="shrink-0 text-muted" />
              </CardButton>
            )}

            {predictionsAvailable && (
              <CardButton
                surface="fill"
                padding="none"
                data-testid="pulse-jump-predictions"
                onClick={() => onSelectLens('predictions')}
                className="flex min-h-11 w-full items-center justify-between gap-3 p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 text-caption font-semibold text-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-1.5 shrink-0 rounded-full bg-accent-predictions" />
                      {t('marketsVenuePredict')}
                    </span>
                    <span className="tabular-nums">
                      {predictionMarkets.length > 0
                        ? t('marketsTelemetryCount', { count: predictionMarkets.length })
                        : liveLabel}
                    </span>
                  </div>
                  <div className="truncate text-row-title font-semibold text-ink">
                    {t('marketsJumpPredictionsSubtitle')}
                  </div>
                </div>
                <Icon name={IconName.ChevronRight} size="xs" className="shrink-0 text-muted" />
              </CardButton>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
