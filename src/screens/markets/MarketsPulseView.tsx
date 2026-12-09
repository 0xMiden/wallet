import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant, Card, CardButton, Pill, SectionHeader, Sparkline } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { useCachedSpotSparklines } from 'lib/markets/kline-cache-read';
import { buildStarterWatchlistItems, resolvePerpsChange24hPct, selectPulseMovers } from 'lib/markets/selectors';
import type { MarketKind, MarketLensId, SpotMarketRow } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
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
  const watchlistItems = useMarketsWatchlistStore(s => s.items);
  const seedStarterWatchlist = useMarketsWatchlistStore(s => s.seedStarterWatchlist);

  const movers = useMemo(
    () => selectPulseMovers(spotRows, perpsMarkets, { perpsAvailable, limit: 6 }),
    [perpsAvailable, perpsMarkets, spotRows]
  );

  const sparklineSymbols = useMemo(
    () => movers.map(m => m.sparklineSymbol).filter((s): s is string => Boolean(s)),
    [movers]
  );
  const sparklines = useCachedSpotSparklines(sparklineSymbols, displayPrices);

  const resolvedWatchlist = useMemo(() => {
    const spotMap = new Map(spotRows.map(r => [r.canonicalTokenId, r] as const));
    const spotRawMap = new Map(spotRows.map(r => [r.tokenId, r] as const));
    const perpsMap = new Map(perpsMarkets.map(m => [m.coin, m] as const));
    const predMap = new Map(predictionMarkets.map(m => [String(m.outcomeId), m] as const));

    const out: ResolvedWatchlistEntry[] = [];
    for (const item of watchlistItems) {
      if (item.kind === 'spot') {
        const s = spotRawMap.get(item.id) ?? spotMap.get(item.id);
        if (!s) continue;
        out.push({
          kind: 'spot',
          key: item.key,
          id: item.id,
          title: s.title,
          subtitle: s.title.trim().toUpperCase() === s.symbol.trim().toUpperCase() ? t('marketsVenueSpot') : s.symbol,
          priceLabel: s.priceUsd !== undefined ? formatUsdDisplay(s.priceUsd) : '—',
          deltaPct: s.change24hPct,
          route: `/token-detail/${encodeURIComponent(s.tokenId)}?from=markets`,
          tokenId: s.tokenId
        });
      } else if (item.kind === 'perps' && perpsAvailable) {
        const p = perpsMap.get(item.id);
        if (!p) continue;
        out.push({
          kind: 'perps',
          key: item.key,
          id: item.id,
          title: `${p.coin}-PERP`,
          subtitle: `${p.maxLeverage}x`,
          priceLabel: formatUsdDisplay(p.markPx),
          deltaPct: resolvePerpsChange24hPct(p),
          route: `/perps/market/${encodeURIComponent(p.coin)}`
        });
      } else if (item.kind === 'predictions' && predictionsAvailable) {
        const pr = predMap.get(item.id);
        if (!pr) continue;
        const yesCents = Math.round(Number(pr.yesPx) * 100);
        out.push({
          kind: 'predictions',
          key: item.key,
          id: item.id,
          title: pr.shortLabel || pr.title,
          subtitle: t('marketsVenuePredict'),
          priceLabel: Number.isFinite(yesCents) ? `${yesCents}¢` : '—',
          deltaPct: Number.isFinite(pr.change24hPct) ? pr.change24hPct : undefined,
          route: `/predictions/event/${pr.outcomeId}`
        });
      }
    }
    return out;
  }, [perpsAvailable, perpsMarkets, predictionMarkets, predictionsAvailable, spotRows, t, watchlistItems]);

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

  const venueDotClass = (kind: MarketKind) =>
    kind === 'spot' ? 'bg-accent-primary' : kind === 'perps' ? 'bg-accent-perps' : 'bg-accent-predictions';

  return (
    <div
      data-testid="markets-pulse-view"
      className={cn(isCommand ? 'px-6 py-4' : 'px-4 pt-1 pb-28', 'grid grid-cols-1 gap-4 lg:grid-cols-12')}
    >
      <div className="space-y-4 lg:col-span-8">
        <section aria-label={t('marketsWatchlistTitle')} className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <SectionHeader size="md">{t('marketsWatchlistTitle')}</SectionHeader>
            {resolvedWatchlist.length > 0 && (
              <span className="text-badge font-medium text-muted tabular-nums">{resolvedWatchlist.length}</span>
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
                className="w-full shrink-0 sm:w-auto sm:px-4"
                onClick={() => void seedStarterWatchlist(starterItems)}
              >
                {t('marketsBuildStarterWatchlist')}
              </Button>
            </Card>
          ) : (
            <div className="overflow-hidden rounded-2xl bg-fill divide-y divide-hairline">
              {resolvedWatchlist.slice(0, 5).map(entry => {
                const deltaValid = typeof entry.deltaPct === 'number' && Number.isFinite(entry.deltaPct);
                const deltaTone = !deltaValid
                  ? 'text-muted'
                  : entry.deltaPct! > 0
                    ? 'text-positive-ink'
                    : entry.deltaPct! < 0
                      ? 'text-negative-ink'
                      : 'text-muted';
                return (
                  <div
                    key={entry.key}
                    className="flex items-center gap-1.5 px-2.5 min-[360px]:px-3 py-1 transition-colors hover:bg-fill-pressed/60"
                  >
                    <button
                      type="button"
                      data-testid={`pulse-watchlist-row-${entry.key}`}
                      onClick={() => navigate(entry.route)}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 min-[360px]:gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                    >
                      {entry.kind === 'spot' ? (
                        <TokenLogo faucetId={entry.tokenId} size="md" />
                      ) : (
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill-pressed">
                          <span className={cn('size-2.5 rounded-full', venueDotClass(entry.kind))} />
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-row-title font-semibold text-ink">{entry.title}</div>
                        <div className="flex items-center gap-1.5 text-caption text-muted">
                          <span className={cn('size-1.5 shrink-0 rounded-full', venueDotClass(entry.kind))} />
                          <span className="truncate">{entry.subtitle}</span>
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums">
                        <div className="text-value font-semibold text-ink">{entry.priceLabel}</div>
                        <div className={cn('text-caption font-semibold', deltaTone)}>
                          {deltaValid ? `${entry.deltaPct! > 0 ? '+' : ''}${entry.deltaPct!.toFixed(2)}%` : '—'}
                        </div>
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
            <SectionHeader size="md">{t('marketsTopMoversTitle')}</SectionHeader>
            <button
              type="button"
              data-testid="pulse-see-all-spot"
              onClick={() => onSelectLens('spot')}
              className="inline-flex h-11 items-center px-2 text-pill font-semibold text-accent-tint-ink dark:text-accent-primary hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 rounded-lg"
            >
              {t('marketsSeeAll')}
            </button>
          </div>

          {movers.length === 0 ? (
            <Card surface="fill" className="p-4 text-body-sm text-muted">
              {t('marketsNoMoversYet')}
            </Card>
          ) : (
            <div className="overflow-hidden rounded-2xl bg-fill divide-y divide-hairline">
              {movers.map(mover => {
                const pts = mover.sparklineSymbol
                  ? sparklines?.get(mover.sparklineSymbol)?.points.map(p => p.value)
                  : undefined;
                const up = mover.change24hPct >= 0;
                const strokeVar = up ? 'var(--ds-positive-ink)' : 'var(--ds-negative-ink)';
                return (
                  <div
                    key={mover.key}
                    className="flex items-center gap-1.5 px-3 py-1 transition-colors hover:bg-fill-pressed/60"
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
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill-pressed text-badge font-semibold text-ink">
                          {mover.symbol.slice(0, 3)}
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-row-title font-semibold text-ink">{mover.title}</div>
                        <div className="flex items-center gap-1.5 whitespace-nowrap text-caption text-muted">
                          <span className={cn('size-1.5 shrink-0 rounded-full', venueDotClass(mover.kind))} />
                          <span className="whitespace-nowrap">
                            {mover.kind === 'perps' ? t('marketsVenuePerp') : t('marketsVenueSpot')}
                            {mover.maxLeverage ? ` • ${mover.maxLeverage}x` : ''}
                          </span>
                        </div>
                      </div>
                      {pts && pts.length >= 2 && (
                        <div className="hidden min-[360px]:block shrink-0" aria-hidden="true">
                          <Sparkline
                            points={pts}
                            width={46}
                            height={22}
                            strokeWidth={1.6}
                            areaOpacity={0.1}
                            smooth
                            color={strokeVar}
                          />
                        </div>
                      )}
                      <div className="shrink-0 text-right tabular-nums">
                        <div className="text-value font-semibold text-ink">{formatUsdDisplay(mover.priceUsd)}</div>
                        <div
                          className={cn('text-caption font-semibold', up ? 'text-positive-ink' : 'text-negative-ink')}
                        >
                          {`${up ? '+' : ''}${mover.change24hPct.toFixed(2)}%`}
                        </div>
                      </div>
                    </button>
                    <WatchlistStarButton kind={mover.kind} id={mover.id} label={mover.title} />
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <div className="space-y-4 lg:col-span-4">
        {featuredPrediction && (
          <section aria-label={t('marketsFeaturedPredictionTitle')} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <SectionHeader size="md">{t('marketsFeaturedPredictionTitle')}</SectionHeader>
              <button
                type="button"
                onClick={() => onSelectLens('predictions')}
                className="inline-flex h-11 items-center px-2 text-pill font-semibold text-accent-tint-ink dark:text-accent-primary hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 rounded-lg"
              >
                {t('marketsSeeAll')}
              </button>
            </div>
            <CardButton
              surface="fill"
              padding="none"
              onClick={() => navigate(`/predictions/event/${featuredPrediction.outcomeId}`)}
              data-testid="pulse-featured-prediction"
              className="w-full p-3.5 space-y-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-muted">
                  <span className="size-1.5 rounded-full bg-accent-predictions" />
                  {t('marketsVenuePredict')}
                </span>
                <Pill
                  size="sm"
                  tone={featuredPrediction.change24hPct >= 0 ? 'positive' : 'negative'}
                  className="tabular-nums"
                >
                  {`${featuredPrediction.change24hPct >= 0 ? '+' : ''}${featuredPrediction.change24hPct.toFixed(1)}%`}
                </Pill>
              </div>
              <p className="text-row-title font-semibold text-ink line-clamp-2">{featuredPrediction.title}</p>
              <div className="flex items-center justify-between gap-2 tabular-nums text-value font-semibold">
                <span className="text-positive-ink">
                  {t('predictionsYes')} {Math.round(Number(featuredPrediction.yesPx) * 100)}¢
                </span>
                <span className="text-negative-ink">
                  {t('predictionsNo')} {Math.round(Number(featuredPrediction.noPx) * 100)}¢
                </span>
              </div>
            </CardButton>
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
              <div className="min-w-0">
                <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-muted">
                  <span className="size-1.5 shrink-0 rounded-full bg-accent-primary" />
                  {t('marketsVenueSpot')}
                </span>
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
                <div className="min-w-0">
                  <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-muted">
                    <span className="size-1.5 shrink-0 rounded-full bg-accent-perps" />
                    {t('perps')}
                  </span>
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
                <div className="min-w-0">
                  <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-muted">
                    <span className="size-1.5 shrink-0 rounded-full bg-accent-predictions" />
                    {t('marketsVenuePredict')}
                  </span>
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
