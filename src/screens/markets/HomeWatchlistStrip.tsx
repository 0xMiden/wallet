import React, { FC, useEffect, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { usePageActive } from 'app/layouts/page-active';
import { TokenLogo } from 'components/TokenLogo';
import { CardButton } from 'components/ui';
import { hasSidebarCachedHome } from 'lib/extension/sidebar-home-strips';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { useEnsurePublicMarketQuotes, useMarketsCatalog } from 'lib/markets/hooks';
import { resolveWatchlistEntries } from 'lib/markets/selectors';
import { deltaTextToneClass, formatSignedDeltaPct, venueDotClass } from 'lib/markets/sparkline';
import { useHydrateMarketsWatchlist } from 'lib/markets/use-hydrate-watchlist';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

const HomeWatchlistStripContent: FC<{ className?: string; reveal?: boolean }> = ({ className, reveal }) => {
  const { t } = useTranslation();
  const pageActive = usePageActive();
  const { spotRows, perpsMarkets, predictionMarkets, perpsAvailable, predictionsAvailable } = useMarketsCatalog();
  const items = useMarketsWatchlistStore(s => s.items);
  const updateSnapshots = useMarketsWatchlistStore(s => s.updateSnapshots);

  const needsPerpsQuotes = pageActive && items.some(item => item.kind === 'perps');
  const needsPredictionsQuotes = pageActive && items.some(item => item.kind === 'predictions');
  useEnsurePublicMarketQuotes({ needsPerps: needsPerpsQuotes, needsPredictions: needsPredictionsQuotes });

  const { entries: cards, liveSnapshots } = useMemo(
    () =>
      resolveWatchlistEntries({
        items,
        spotRows,
        perpsMarkets,
        predictionMarkets,
        perpsAvailable,
        predictionsAvailable,
        venueLabels: {
          spot: t('marketsVenueSpot'),
          perps: t('marketsVenuePerp'),
          predictions: t('marketsVenuePredict')
        },
        formatPerpTitle: coin => t('marketsPerpTicker', { coin }),
        formatPerpLeverage: leverage => t('marketsMaxLeverageBadge', { leverage }),
        spotTitleMode: 'symbol',
        formatSpotHeldSubtitle: s =>
          typeof s.balanceUsd === 'number' && s.balanceUsd > 0 ? formatUsdDisplay(s.balanceUsd) : undefined,
        includePerpsVenueInSubtitle: true,
        limit: 4
      }),
    [items, perpsAvailable, perpsMarkets, predictionMarkets, predictionsAvailable, spotRows, t]
  );

  useEffect(() => {
    if (pageActive && Object.keys(liveSnapshots).length > 0) {
      void updateSnapshots(liveSnapshots);
    }
  }, [liveSnapshots, pageActive, updateSnapshots]);

  if (cards.length === 0) return null;

  return (
    <section
      aria-label={t('marketsWatchlistTitle')}
      data-testid="home-watchlist-strip"
      data-home-reveal={reveal ? '' : undefined}
      className={cn('space-y-2', className)}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate font-heading text-2xl font-extrabold text-text-primary-token">
          {t('marketsWatchlistTitle')}
        </h2>
        <button
          type="button"
          onClick={() => navigate('/markets')}
          className="inline-flex h-11 items-center rounded-lg px-2 text-pill font-semibold text-accent-tint-ink dark:text-accent-primary hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
        >
          {t('marketsSeeAll')}
        </button>
      </div>
      <div
        className={cn(
          'flex gap-2.5 overflow-x-auto no-scrollbar sm:grid',
          cards.length === 1
            ? 'sm:grid-cols-1'
            : cards.length === 2
              ? 'sm:grid-cols-2'
              : cards.length === 3
                ? 'sm:grid-cols-3'
                : 'sm:grid-cols-4'
        )}
      >
        {cards.map(c => {
          const deltaValid = typeof c.deltaPct === 'number' && Number.isFinite(c.deltaPct);
          const dotClass = venueDotClass(c.kind);
          const deltaText = deltaValid ? formatSignedDeltaPct(c.deltaPct, 1) : '';
          return (
            <CardButton
              key={c.key}
              surface="fill"
              padding="none"
              data-testid={`home-watchlist-card-${c.key}`}
              onClick={() => navigate(c.route)}
              className="flex min-h-11 min-w-[152px] shrink-0 flex-col gap-1.5 p-3 sm:min-w-0"
            >
              <div className="flex min-w-0 items-center gap-2">
                {c.kind === 'spot' ? (
                  <TokenLogo faucetId={c.tokenId} size="sm" />
                ) : (
                  <span className={cn('size-2 shrink-0 rounded-full', dotClass)} />
                )}
                <span className="truncate text-row-title font-semibold text-ink">{c.title}</span>
              </div>
              <div className="flex items-baseline justify-between gap-2 tabular-nums">
                <span className="text-value font-semibold text-ink">{c.priceLabel}</span>
                {deltaValid && (
                  <span className={cn('text-caption font-semibold', deltaTextToneClass(c.deltaPct))}>{deltaText}</span>
                )}
              </div>
              <div className="truncate text-caption text-muted tabular-nums">{c.subtitle}</div>
            </CardButton>
          );
        })}
      </div>
    </section>
  );
};

export const HomeWatchlistStrip: FC<{ className?: string; reveal?: boolean }> = ({ className, reveal }) => {
  const { ready: watchlistReady } = useHydrateMarketsWatchlist();
  const items = useMarketsWatchlistStore(s => s.items);
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const configReady = bridgeSnapshot.hydrated === true || bridgeSnapshot.status === 'ready';
  const sidebarPending = hasSidebarCachedHome() && (!watchlistReady || (items.length > 0 && !configReady));

  if (items.length === 0) {
    return sidebarPending ? <span hidden data-sidebar-home-card-pending="watchlist" /> : null;
  }

  return (
    <>
      {sidebarPending && <span hidden data-sidebar-home-card-pending="watchlist" />}
      <HomeWatchlistStripContent className={className} reveal={reveal} />
    </>
  );
};
