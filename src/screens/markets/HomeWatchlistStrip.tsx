import React, { FC, useEffect, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { TokenLogo } from 'components/TokenLogo';
import { CardButton, SectionHeader } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useMarketsCatalog } from 'lib/markets/hooks';
import { resolvePerpsChange24hPct } from 'lib/markets/selectors';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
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

export const HomeWatchlistStrip: FC<{ className?: string }> = ({ className }) => {
  const { t } = useTranslation();
  const { account, spotRows, perpsMarkets, predictionMarkets, perpsAvailable, predictionsAvailable, hideBalances } =
    useMarketsCatalog();
  const hydrated = useMarketsWatchlistStore(s => s.hydrated);
  const items = useMarketsWatchlistStore(s => s.items);
  const hydrate = useMarketsWatchlistStore(s => s.hydrate);

  useEffect(() => {
    if (!hydrated) {
      void hydrate({ accountPublicKey: account.publicKey });
    }
  }, [account.publicKey, hydrate, hydrated]);

  const cards = useMemo<HomeWatchlistCard[]>(() => {
    const spotMap = new Map(spotRows.map(s => [s.canonicalTokenId, s] as const));
    const spotRawMap = new Map(spotRows.map(s => [s.tokenId, s] as const));
    const perpsMap = new Map(perpsMarkets.map(m => [m.coin, m] as const));
    const predMap = new Map(predictionMarkets.map(m => [String(m.outcomeId), m] as const));

    const list: HomeWatchlistCard[] = [];
    for (const item of items) {
      if (item.kind === 'spot') {
        const s = spotRawMap.get(item.id) ?? spotMap.get(item.id);
        if (!s) continue;
        const heldLabel =
          typeof s.balanceUsd === 'number' && s.balanceUsd > 0
            ? formatPrivateAmount(formatUsdDisplay(s.balanceUsd), hideBalances)
            : undefined;
        list.push({
          key: item.key,
          title: s.symbol,
          subtitle: heldLabel ?? t('marketsVenueSpot'),
          tokenId: s.tokenId,
          kind: 'spot',
          priceLabel: s.priceUsd !== undefined ? formatUsdDisplay(s.priceUsd) : '—',
          deltaPct: s.change24hPct,
          route: `/token-detail/${encodeURIComponent(s.tokenId)}?from=markets`
        });
      } else if (item.kind === 'perps' && perpsAvailable) {
        const p = perpsMap.get(item.id);
        if (!p) continue;
        list.push({
          key: item.key,
          title: `${p.coin}-PERP`,
          subtitle: `${p.maxLeverage}x ${t('marketsVenuePerp')}`,
          kind: 'perps',
          priceLabel: formatUsdDisplay(p.markPx),
          deltaPct: resolvePerpsChange24hPct(p),
          route: `/perps/market/${encodeURIComponent(p.coin)}`
        });
      } else if (item.kind === 'predictions' && predictionsAvailable) {
        const pr = predMap.get(item.id);
        if (!pr) continue;
        const yesCents = Math.round(Number(pr.yesPx) * 100);
        list.push({
          key: item.key,
          title: pr.shortLabel || pr.title,
          subtitle: t('marketsVenuePredict'),
          kind: 'predictions',
          priceLabel: Number.isFinite(yesCents) ? `${yesCents}¢` : '—',
          deltaPct: Number.isFinite(pr.change24hPct) ? pr.change24hPct : undefined,
          route: `/predictions/event/${pr.outcomeId}`
        });
      }
      if (list.length >= 4) break;
    }
    return list;
  }, [hideBalances, items, perpsAvailable, perpsMarkets, predictionMarkets, predictionsAvailable, spotRows, t]);

  if (cards.length === 0) return null;

  return (
    <section
      aria-label={t('marketsWatchlistTitle')}
      data-testid="home-watchlist-strip"
      className={cn('space-y-2', className)}
    >
      <div className="flex items-center justify-between gap-2">
        <SectionHeader size="md">{t('marketsWatchlistTitle')}</SectionHeader>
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
          cards.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-4'
        )}
      >
        {cards.map(c => {
          const deltaValid = typeof c.deltaPct === 'number' && Number.isFinite(c.deltaPct);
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
                  <span
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      c.kind === 'perps' ? 'bg-accent-perps' : 'bg-accent-predictions'
                    )}
                  />
                )}
                <span className="truncate text-row-title font-semibold text-ink">{c.title}</span>
              </div>
              <div className="flex items-baseline justify-between gap-2 tabular-nums">
                <span className="text-value font-semibold text-ink">{c.priceLabel}</span>
                {deltaValid && (
                  <span
                    className={cn(
                      'text-caption font-semibold',
                      c.deltaPct! >= 0 ? 'text-positive-ink' : 'text-negative-ink'
                    )}
                  >
                    {`${c.deltaPct! > 0 ? '+' : ''}${c.deltaPct!.toFixed(1)}%`}
                  </span>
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
