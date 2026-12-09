import React, { FC, useEffect, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { TokenLogo } from 'components/TokenLogo';
import { CardButton, SectionHeader } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useEnsurePublicMarketQuotes, useMarketsCatalog } from 'lib/markets/hooks';
import { buildCanonicalWatchlistSnapshot } from 'lib/markets/selectors';
import { deltaTextToneClass, EMPTY_METRIC_DASH, formatSignedDeltaPct, venueDotClass } from 'lib/markets/sparkline';
import type { WatchlistSnapshot } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

interface HomeWatchlistCard {
  key: string;
  title: string;
  subtitle: string;
  tokenId?: string;
  kind: 'spot' | 'perps' | 'predictions';
  priceLabel: string;
  deltaPct?: number;
  route: string;
}

const HomeWatchlistStripContent: FC<{ className?: string; reveal?: boolean }> = ({ className, reveal }) => {
  const { t } = useTranslation();
  const { spotRows, perpsMarkets, predictionMarkets, perpsAvailable, predictionsAvailable, hideBalances } =
    useMarketsCatalog();
  const items = useMarketsWatchlistStore(s => s.items);
  const updateSnapshots = useMarketsWatchlistStore(s => s.updateSnapshots);

  const needsPerpsQuotes = items.some(item => item.kind === 'perps');
  const needsPredictionsQuotes = items.some(item => item.kind === 'predictions');
  useEnsurePublicMarketQuotes({ needsPerps: needsPerpsQuotes, needsPredictions: needsPredictionsQuotes });

  const { cards, liveSnapshots } = useMemo(() => {
    const spotMap = new Map(spotRows.map(s => [s.canonicalTokenId, s] as const));
    const spotRawMap = new Map(spotRows.map(s => [s.tokenId, s] as const));
    const perpsMap = new Map(perpsMarkets.map(m => [m.coin, m] as const));
    const predMap = new Map(predictionMarkets.map(m => [String(m.outcomeId), m] as const));

    const list: HomeWatchlistCard[] = [];
    const snapUpdates: Record<string, WatchlistSnapshot> = {};
    for (const item of items) {
      if (item.kind === 'spot') {
        const s = spotRawMap.get(item.id) ?? spotMap.get(item.id);
        if (s) {
          const heldLabel =
            typeof s.balanceUsd === 'number' && s.balanceUsd > 0
              ? formatPrivateAmount(formatUsdDisplay(s.balanceUsd), hideBalances)
              : undefined;
          const canonicalSnap = buildCanonicalWatchlistSnapshot({
            kind: 'spot',
            row: s,
            venueLabel: t('marketsVenueSpot')
          });
          snapUpdates[item.key] = canonicalSnap;
          list.push({
            key: item.key,
            title: s.symbol,
            subtitle: heldLabel ?? canonicalSnap.subtitle!,
            tokenId: s.tokenId,
            kind: 'spot',
            priceLabel: canonicalSnap.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: s.change24hPct,
            route: `/token-detail/${encodeURIComponent(s.tokenId)}?from=markets`
          });
        } else if (item.snapshot) {
          list.push({
            key: item.key,
            title: item.snapshot.title,
            subtitle: item.snapshot.subtitle ?? t('marketsVenueSpot'),
            tokenId: item.id,
            kind: 'spot',
            priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: item.snapshot.changePct,
            route: `/token-detail/${encodeURIComponent(item.id)}?from=markets`
          });
        }
      } else if (item.kind === 'perps' && perpsAvailable) {
        const p = perpsMap.get(item.id);
        if (p) {
          const title = t('marketsPerpTicker', { coin: p.coin });
          const subtitle = `${t('marketsMaxLeverageBadge', { leverage: p.maxLeverage })} ${t('marketsVenuePerp')}`;
          const canonicalSnap = buildCanonicalWatchlistSnapshot({ kind: 'perps', market: p, title, subtitle });
          snapUpdates[item.key] = canonicalSnap;
          list.push({
            key: item.key,
            title,
            subtitle,
            kind: 'perps',
            priceLabel: canonicalSnap.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: canonicalSnap.changePct,
            route: `/perps/market/${encodeURIComponent(p.coin)}`
          });
        } else if (item.snapshot) {
          list.push({
            key: item.key,
            title: item.snapshot.title,
            subtitle: item.snapshot.subtitle ?? t('marketsVenuePerp'),
            kind: 'perps',
            priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: item.snapshot.changePct,
            route: `/perps/market/${encodeURIComponent(item.id)}`
          });
        }
      } else if (item.kind === 'predictions' && predictionsAvailable) {
        const pr = predMap.get(item.id);
        if (pr) {
          const canonicalSnap = buildCanonicalWatchlistSnapshot({
            kind: 'predictions',
            market: pr,
            venueLabel: t('marketsVenuePredict')
          });
          snapUpdates[item.key] = canonicalSnap;
          list.push({
            key: item.key,
            title: canonicalSnap.title,
            subtitle: canonicalSnap.subtitle!,
            kind: 'predictions',
            priceLabel: canonicalSnap.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: canonicalSnap.changePct,
            route: `/predictions/event/${pr.outcomeId}`
          });
        } else if (item.snapshot) {
          list.push({
            key: item.key,
            title: item.snapshot.title,
            subtitle: item.snapshot.subtitle ?? t('marketsVenuePredict'),
            kind: 'predictions',
            priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
            deltaPct: item.snapshot.changePct,
            route: `/predictions/event/${encodeURIComponent(item.id)}`
          });
        }
      }
      if (list.length >= 4) break;
    }
    return { cards: list, liveSnapshots: snapUpdates };
  }, [hideBalances, items, perpsAvailable, perpsMarkets, predictionMarkets, predictionsAvailable, spotRows, t]);

  useEffect(() => {
    if (Object.keys(liveSnapshots).length > 0) {
      void updateSnapshots(liveSnapshots);
    }
  }, [liveSnapshots, updateSnapshots]);

  if (cards.length === 0) return null;

  return (
    <section
      aria-label={t('marketsWatchlistTitle')}
      data-testid="home-watchlist-strip"
      data-home-reveal={reveal ? '' : undefined}
      className={cn('space-y-2', className)}
    >
      <div className="flex items-center justify-between gap-2">
        <SectionHeader size="md" className="pb-0">
          {t('marketsWatchlistTitle')}
        </SectionHeader>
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
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey);
  const items = useMarketsWatchlistStore(s => s.items);
  const hydrate = useMarketsWatchlistStore(s => s.hydrate);

  useEffect(() => {
    if (accountPublicKey) {
      void hydrate({ accountPublicKey });
    }
  }, [accountPublicKey, hydrate]);

  if (items.length === 0) return null;

  return <HomeWatchlistStripContent className={className} reveal={reveal} />;
};
