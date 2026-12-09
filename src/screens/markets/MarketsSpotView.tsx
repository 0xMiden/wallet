import React, { FC, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant, Card, Sparkline } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount } from 'lib/markets/hooks';
import { useCachedSpotSparklines } from 'lib/markets/kline-cache-read';
import { filterSpotCatalog } from 'lib/markets/spot-catalog';
import type { SpotFilter, SpotMarketRow } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import type { TokenPrices } from 'lib/prices/binance';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { WatchlistStarButton } from './WatchlistStarButton';

export interface MarketsSpotViewProps {
  rows: readonly SpotMarketRow[];
  displayPrices?: TokenPrices;
  hideBalances?: boolean;
}

const COMPACT_HELD_FORMATTER = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 2
});

function formatCompactHeld(balance: number): string {
  return balance >= 1000
    ? COMPACT_HELD_FORMATTER.format(balance)
    : balance.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

export const MarketsSpotView: FC<MarketsSpotViewProps> = ({ rows, displayPrices, hideBalances = false }) => {
  const { t } = useTranslation();
  const isCommand = useFlowPresentation() === 'command';
  const [filter, setFilter] = useState<SpotFilter>('all');
  const watchlistItems = useMarketsWatchlistStore(s => s.items);

  const watchlistedIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of watchlistItems) {
      if (item.kind === 'spot') set.add(item.id);
    }
    return set;
  }, [watchlistItems]);

  const filtered = useMemo(
    () => filterSpotCatalog(rows, filter, id => watchlistedIds.has(id)),
    [filter, rows, watchlistedIds]
  );

  const sparklineSymbols = useMemo(
    () => filtered.map(r => r.priceSymbol).filter((s): s is string => Boolean(s)),
    [filtered]
  );
  const sparklines = useCachedSpotSparklines(sparklineSymbols, displayPrices);

  const filters: ReadonlyArray<{ id: SpotFilter; label: string }> = [
    { id: 'all', label: t('marketsFilterAll') },
    { id: 'held', label: t('marketsSpotFilterHeld') },
    { id: 'gainers', label: t('marketsSpotFilterGainers') },
    { id: 'losers', label: t('marketsSpotFilterLosers') },
    { id: 'watchlist', label: t('marketsWatchlistTitle') }
  ];

  return (
    <div data-testid="markets-spot-view" className={cn('space-y-3', isCommand ? 'px-6 py-4' : 'px-4 pt-1 pb-28')}>
      <div
        role="tablist"
        aria-label={t('marketsSpotFiltersAria')}
        className="flex items-center gap-0.5 overflow-x-auto no-scrollbar -mx-1 px-1"
      >
        {filters.map(chip => {
          const active = chip.id === filter;
          return (
            <button
              key={chip.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`markets-spot-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
              className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center px-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 rounded-full"
            >
              <span
                className={cn(
                  'inline-flex h-7 items-center rounded-full px-2.5 min-[390px]:px-3 text-pill font-semibold motion-safe:transition-colors',
                  active
                    ? 'bg-accent-tint text-accent-tint-ink'
                    : 'bg-transparent text-muted hover:bg-fill hover:text-ink'
                )}
              >
                {chip.label}
              </span>
            </button>
          );
        })}
      </div>

      {filtered.length === 0 ? (
        <Card surface="fill" className="p-5 text-center space-y-3">
          <p className="text-body-sm text-muted">
            {filter === 'watchlist'
              ? t('marketsSpotEmptyWatchlist')
              : filter === 'held'
                ? t('marketsSpotEmptyHeld')
                : t('marketsSpotEmptyFilter')}
          </p>
          {filter !== 'all' && (
            <div className="flex justify-center">
              <Button variant={ButtonVariant.Secondary} className="w-auto px-4" onClick={() => setFilter('all')}>
                {t('marketsShowAllTokens')}
              </Button>
            </div>
          )}
        </Card>
      ) : (
        <div className="overflow-hidden rounded-2xl bg-fill divide-y divide-hairline">
          {filtered.map(row => {
            const pts = row.priceSymbol ? sparklines?.get(row.priceSymbol)?.points.map(p => p.value) : undefined;
            const delta = row.change24hPct;
            const deltaValid = typeof delta === 'number' && Number.isFinite(delta);
            const deltaTone = !deltaValid
              ? 'text-muted'
              : delta > 0
                ? 'text-positive-ink'
                : delta < 0
                  ? 'text-negative-ink'
                  : 'text-muted';
            const deltaText = !deltaValid ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(2)}%`;
            const strokeVar = !deltaValid
              ? 'var(--ds-muted)'
              : delta > 0
                ? 'var(--ds-positive-ink)'
                : delta < 0
                  ? 'var(--ds-negative-ink)'
                  : 'var(--ds-muted)';

            return (
              <div
                key={row.canonicalTokenId}
                className="flex items-center gap-1.5 px-3 py-1 transition-colors hover:bg-fill-pressed/60"
              >
                <button
                  type="button"
                  data-testid={`markets-spot-row-${row.symbol}`}
                  onClick={() => navigate(`/token-detail/${encodeURIComponent(row.tokenId)}?from=markets`)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
                >
                  <TokenLogo faucetId={row.tokenId} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-row-title font-semibold text-ink">{row.title}</span>
                      {row.verified && (
                        <Icon
                          name={IconName.ShieldCheck}
                          size="xs"
                          fill="currentColor"
                          aria-hidden="true"
                          className="shrink-0 text-accent-primary"
                        />
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 text-caption text-muted tabular-nums">
                      {(() => {
                        const duplicateSymbol = row.title.trim().toUpperCase() === row.symbol.trim().toUpperCase();
                        const hasHeld = typeof row.balance === 'number' && row.balance > 0;
                        if (hasHeld) {
                          const heldText = formatCompactHeld(row.balance!);
                          if (duplicateSymbol) {
                            return (
                              <span className="truncate">
                                {formatPrivateAmount(
                                  typeof row.balanceUsd === 'number' && row.balanceUsd > 0
                                    ? formatUsdDisplay(row.balanceUsd)
                                    : `${heldText} ${row.symbol}`,
                                  hideBalances
                                )}
                              </span>
                            );
                          }
                          return (
                            <>
                              <span>{row.symbol}</span>
                              <span className="truncate">• {formatPrivateAmount(heldText, hideBalances)}</span>
                            </>
                          );
                        }
                        return <span>{duplicateSymbol ? t('marketsVenueSpot') : row.symbol}</span>;
                      })()}
                    </div>
                  </div>
                  {pts && pts.length >= 2 && (
                    <div className="hidden min-[360px]:block shrink-0" aria-hidden="true">
                      <Sparkline
                        points={pts}
                        width={56}
                        height={24}
                        strokeWidth={1.6}
                        areaOpacity={0.1}
                        smooth
                        color={strokeVar}
                      />
                    </div>
                  )}
                  <div className="shrink-0 text-right tabular-nums">
                    <div className="text-value font-semibold text-ink">
                      {row.priceUsd !== undefined ? formatUsdDisplay(row.priceUsd) : '—'}
                    </div>
                    <div className={cn('text-caption font-semibold', deltaTone)}>{deltaText}</div>
                  </div>
                </button>
                {isCommand && row.swappable && (
                  <button
                    type="button"
                    data-testid={`markets-spot-swap-${row.symbol}`}
                    onClick={() => navigate(`/swap?to=${encodeURIComponent(row.tokenId)}`)}
                    className="hidden sm:inline-flex h-11 shrink-0 items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 rounded-full"
                  >
                    <span className="inline-flex h-7 items-center rounded-full bg-accent-tint px-3 text-pill font-semibold text-accent-tint-ink hover:opacity-90">
                      {t('swap')}
                    </span>
                  </button>
                )}
                <WatchlistStarButton
                  kind="spot"
                  id={row.tokenId}
                  label={row.title}
                  data-testid={`markets-spot-star-${row.symbol}`}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
