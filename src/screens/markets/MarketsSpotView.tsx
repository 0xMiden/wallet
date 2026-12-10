import React, { FC, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant, Card, Pill, Sparkline } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount } from 'lib/markets/hooks';
import { useCachedSpotSparklines } from 'lib/markets/kline-cache-read';
import { buildCanonicalWatchlistSnapshot } from 'lib/markets/selectors';
import {
  EMPTY_METRIC_DASH,
  compareFiniteValues,
  formatPriceOrDash,
  formatSignedDeltaPct,
  parseFiniteNumber,
  resolveSparklineSeries
} from 'lib/markets/sparkline';
import { filterSpotCatalog } from 'lib/markets/spot-catalog';
import type { SpotFilter, SpotMarketRow } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import type { TokenPrices } from 'lib/prices/binance';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { WatchlistStarButton } from './WatchlistStarButton';

export interface MarketsSpotViewProps {
  rows: readonly SpotMarketRow[];
  displayPrices?: TokenPrices;
  hideBalances?: boolean;
}

type SpotSortColumn = 'default' | 'asset' | 'price' | 'change24h' | 'balance';

function getSpotBalanceSortEntry(row: SpotMarketRow): { tier: 0 | 1 | 2; value: number | null } {
  if (row.scaleKnown === false) return { tier: 2, value: null };
  const usd = parseFiniteNumber(row.balanceUsd);
  if (usd !== null) return { tier: 0, value: usd };
  const raw = parseFiniteNumber(row.balance);
  if (raw !== null) return { tier: 1, value: raw };
  return { tier: 2, value: null };
}

function compareSpotBalances(a: SpotMarketRow, b: SpotMarketRow, direction: 'asc' | 'desc'): number {
  const entryA = getSpotBalanceSortEntry(a);
  const entryB = getSpotBalanceSortEntry(b);
  if (entryA.tier !== entryB.tier) return entryA.tier - entryB.tier;
  if (entryA.tier === 2) return 0;
  return compareFiniteValues(entryA.value, entryB.value, direction);
}

const COMPACT_HELD_FORMATTER = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 2
});

const SPOT_TAB_ACTIVE_CLASS = 'bg-accent-tint text-accent-tint-ink';
const SPOT_TAB_IDLE_CLASS =
  'bg-transparent text-muted [@media(hover:hover)]:hover:bg-fill [@media(hover:hover)]:hover:text-ink';

function renderSortArrow(active: boolean, sortAsc: boolean) {
  const iconName = active ? (sortAsc ? IconName.ArrowUp : IconName.ArrowDown) : IconName.ArrowUpDown;
  return <Icon name={iconName} size="xs" fill="currentColor" className={active ? 'text-ink' : 'opacity-50'} />;
}

function formatCompactHeld(balance: number): string {
  return balance >= 1000
    ? COMPACT_HELD_FORMATTER.format(balance)
    : balance.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

export const MarketsSpotView: FC<MarketsSpotViewProps> = ({ rows, displayPrices, hideBalances = false }) => {
  const { t } = useTranslation();
  const isCommand = useFlowPresentation() === 'command';
  const [filter, setFilter] = useState<SpotFilter>('all');
  const [sortColumn, setSortColumn] = useState<SpotSortColumn>('default');
  const [sortAsc, setSortAsc] = useState(false);
  const watchlistItems = useMarketsWatchlistStore(s => s.items);

  const watchlistedIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of watchlistItems) {
      if (item.kind === 'spot') {
        set.add(item.id);
        set.add(normalizedFaucetId(item.id));
      }
    }
    return set;
  }, [watchlistItems]);

  const filtered = useMemo(() => {
    const base = filterSpotCatalog(
      rows,
      filter,
      id => watchlistedIds.has(id) || watchlistedIds.has(normalizedFaucetId(id))
    );
    if (sortColumn === 'default') return base;
    const direction = sortAsc ? 'asc' : 'desc';
    const sorted = [...base].sort((a, b) => {
      if (sortColumn === 'asset') {
        return sortAsc ? a.title.localeCompare(b.title) : b.title.localeCompare(a.title);
      }
      if (sortColumn === 'price') {
        return compareFiniteValues(parseFiniteNumber(a.priceUsd), parseFiniteNumber(b.priceUsd), direction);
      }
      if (sortColumn === 'change24h') {
        return compareFiniteValues(parseFiniteNumber(a.change24hPct), parseFiniteNumber(b.change24hPct), direction);
      }
      return compareSpotBalances(a, b, direction);
    });
    return sorted;
  }, [filter, rows, sortAsc, sortColumn, watchlistedIds]);

  const toggleSort = (col: Exclude<SpotSortColumn, 'default'>) => {
    if (sortColumn === col) {
      setSortAsc(prev => !prev);
      return;
    }
    setSortColumn(col);
    setSortAsc(col === 'asset');
  };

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

  const containerPadding = isCommand ? 'px-0 pt-0 pb-4' : 'px-4 pt-1 pb-28';
  const emptyText =
    filter === 'watchlist'
      ? t('marketsSpotEmptyWatchlist')
      : filter === 'held'
        ? t('marketsSpotEmptyHeld')
        : t('marketsSpotEmptyFilter');
  const navBadgeLabel = t('marketsSpotNavBadge');
  const unverifiedLabel = t('unverifiedToken');
  const spotVenueLabel = t('marketsVenueSpot');
  const quickSwapLabel = t('marketsQuickSwap');
  const hasAnySparkline = filtered.some(row => {
    const pts = row.priceSymbol ? sparklines?.get(row.priceSymbol)?.points.map(p => p.value) : undefined;
    return resolveSparklineSeries(pts, row.change24hPct).hasRealPoints;
  });

  const selectFilter = (nextFilter: SpotFilter) => {
    setFilter(nextFilter);
    setSortColumn('default');
  };

  return (
    <div data-testid="markets-spot-view" className={cn('space-y-3', containerPadding)}>
      <div
        role="tablist"
        aria-label={t('marketsSpotFiltersAria')}
        className="-mx-1 flex items-center gap-0.5 overflow-x-auto px-1 no-scrollbar"
      >
        {filters.map(chip => {
          const active = chip.id === filter;
          const chipLabelClass = active ? SPOT_TAB_ACTIVE_CLASS : SPOT_TAB_IDLE_CLASS;
          return (
            <button
              key={chip.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`markets-spot-filter-${chip.id}`}
              onClick={() => selectFilter(chip.id)}
              className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
            >
              <span
                className={cn(
                  'inline-flex h-7 items-center rounded-full px-2.5 min-[390px]:px-3 text-pill font-semibold motion-safe:transition-colors',
                  chipLabelClass
                )}
              >
                {chip.label}
              </span>
            </button>
          );
        })}
      </div>

      {filtered.length === 0 ? (
        <Card surface="fill" className="space-y-3 p-5 text-center">
          <p className="text-body-sm text-muted">{emptyText}</p>
          {filter !== 'all' && (
            <div className="flex justify-center">
              <Button
                variant={ButtonVariant.Secondary}
                className="w-auto border border-hairline bg-page px-4 text-ink hover:bg-fill-pressed"
                onClick={() => selectFilter('all')}
              >
                {t('marketsShowAllTokens')}
              </Button>
            </div>
          )}
        </Card>
      ) : (
        <div className="divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
          <div
            role="row"
            className="hidden md:grid md:grid-cols-[minmax(0,2.2fr)_104px_88px_72px_minmax(0,1fr)_104px] md:items-center md:gap-3 md:px-3 md:text-badge md:font-semibold md:text-muted"
          >
            <div
              role="columnheader"
              aria-sort={sortColumn === 'asset' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
            >
              <button
                type="button"
                data-testid="markets-spot-sort-asset"
                onClick={() => toggleSort('asset')}
                className="flex min-h-11 w-full items-center gap-1 text-left hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
              >
                <span>{t('marketsColMarket')}</span>
                {renderSortArrow(sortColumn === 'asset', sortAsc)}
              </button>
            </div>
            <div
              role="columnheader"
              aria-sort={sortColumn === 'price' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
            >
              <button
                type="button"
                data-testid="markets-spot-sort-price"
                onClick={() => toggleSort('price')}
                className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
              >
                <span>{t('marketsColPrice')}</span>
                {renderSortArrow(sortColumn === 'price', sortAsc)}
              </button>
            </div>
            <div
              role="columnheader"
              aria-sort={sortColumn === 'change24h' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
            >
              <button
                type="button"
                data-testid="markets-spot-sort-change"
                onClick={() => toggleSort('change24h')}
                className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
              >
                <span>{t('marketsColChange24h')}</span>
                {renderSortArrow(sortColumn === 'change24h', sortAsc)}
              </button>
            </div>
            <span role="columnheader" className="text-right">
              {t('marketsColTrend')}
            </span>
            <div
              role="columnheader"
              aria-sort={sortColumn === 'balance' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
            >
              <button
                type="button"
                data-testid="markets-spot-sort-balance"
                onClick={() => toggleSort('balance')}
                className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40"
              >
                <span>{t('marketsColBalance')}</span>
                {renderSortArrow(sortColumn === 'balance', sortAsc)}
              </button>
            </div>
            <span aria-hidden="true" />
          </div>

          {filtered.map(row => {
            const pts = row.priceSymbol ? sparklines?.get(row.priceSymbol)?.points.map(p => p.value) : undefined;
            const spark = resolveSparklineSeries(pts, row.change24hPct);
            const deltaText = formatSignedDeltaPct(row.change24hPct, 2);
            const priceText = formatPriceOrDash(row.priceUsd);
            const duplicateSymbol = row.title.trim().toUpperCase() === row.symbol.trim().toUpperCase();
            const hasHeld = row.scaleKnown !== false && typeof row.balance === 'number' && row.balance > 0;
            const heldDesktopText =
              row.scaleKnown === false
                ? EMPTY_METRIC_DASH
                : hasHeld
                  ? formatPrivateAmount(
                      typeof row.balanceUsd === 'number' && row.balanceUsd > 0
                        ? formatUsdDisplay(row.balanceUsd)
                        : `${formatCompactHeld(row.balance!)} ${row.symbol}`,
                      hideBalances
                    )
                  : EMPTY_METRIC_DASH;
            const mobileSubtitle =
              row.scaleKnown === false
                ? row.symbol
                : hasHeld
                  ? duplicateSymbol
                    ? heldDesktopText
                    : `${row.symbol} • ${formatPrivateAmount(formatCompactHeld(row.balance!), hideBalances)}`
                  : duplicateSymbol
                    ? spotVenueLabel
                    : row.symbol;

            return (
              <div
                key={row.canonicalTokenId}
                className="group flex items-center gap-1.5 px-3 py-1 transition-colors [@media(hover:hover)]:hover:bg-fill-pressed/60 md:gap-3"
              >
                <button
                  type="button"
                  data-testid={`markets-spot-row-${row.symbol}`}
                  onClick={() => navigate(`/token-detail/${encodeURIComponent(row.tokenId)}?from=markets`)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 min-[390px]:gap-3 rounded-xl py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 md:grid md:grid-cols-[minmax(0,2.2fr)_104px_88px_72px_minmax(0,1fr)] md:items-center md:gap-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2 min-[390px]:gap-3">
                    <TokenLogo faucetId={row.tokenId} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-row-title font-semibold text-ink">{row.title}</span>
                        {row.isBasket && (
                          <Pill size="tag" tone="neutral">
                            {navBadgeLabel}
                          </Pill>
                        )}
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
                      <div className="flex min-w-0 items-center gap-1.5 text-caption text-muted md:hidden">
                        <span className="truncate tabular-nums">{mobileSubtitle}</span>
                        {!row.verified && (
                          <Pill size="tag" tone="page" className="shrink-0 border-hairline text-muted">
                            {unverifiedLabel}
                          </Pill>
                        )}
                      </div>
                      <div className="hidden min-w-0 items-center gap-1.5 text-caption text-muted md:flex">
                        <span className="truncate">{duplicateSymbol ? spotVenueLabel : row.symbol}</span>
                        {!row.verified && (
                          <Pill size="tag" tone="page" className="shrink-0 border-hairline text-muted">
                            {unverifiedLabel}
                          </Pill>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Mobile Sparkline (collapsed when no visible row has points) + Stacked Price/Delta */}
                  {hasAnySparkline && (
                    <div className="hidden min-[360px]:block shrink-0 md:hidden" aria-hidden="true">
                      {spark.hasRealPoints ? (
                        <Sparkline
                          points={spark.points}
                          minRange={spark.minRange}
                          width={44}
                          height={24}
                          strokeWidth={1.6}
                          areaOpacity={spark.direction === 'neutral' ? 0 : 0.1}
                          smooth
                          color={spark.color}
                        />
                      ) : (
                        <span className="inline-block h-6 w-11" />
                      )}
                    </div>
                  )}
                  <div className="min-w-[74px] shrink-0 text-right tabular-nums md:hidden">
                    <div className="text-value font-semibold text-ink">{priceText}</div>
                    <div className={cn('text-caption font-semibold', spark.deltaTone)}>{deltaText}</div>
                  </div>

                  {/* Desktop Aligned Table Columns */}
                  <div className="hidden text-right text-value font-semibold text-ink tabular-nums md:block">
                    {priceText}
                  </div>
                  <div
                    className={cn(
                      'hidden text-right text-caption font-semibold tabular-nums md:block',
                      spark.deltaTone
                    )}
                  >
                    {deltaText}
                  </div>
                  <div className="hidden justify-end md:flex" aria-hidden="true">
                    {spark.hasRealPoints ? (
                      <Sparkline
                        points={spark.points}
                        minRange={spark.minRange}
                        width={56}
                        height={22}
                        strokeWidth={1.6}
                        areaOpacity={spark.direction === 'neutral' ? 0 : 0.1}
                        smooth
                        color={spark.color}
                      />
                    ) : (
                      <span className="inline-block h-[22px] w-14" />
                    )}
                  </div>
                  <div className="hidden truncate text-right text-caption font-medium text-muted tabular-nums md:block">
                    {heldDesktopText}
                  </div>
                </button>

                <div className="flex shrink-0 items-center justify-end gap-1 md:w-[104px]">
                  {row.swappable && (
                    <button
                      type="button"
                      data-testid={`markets-spot-swap-${row.symbol}`}
                      onClick={() => navigate(`/swap?to=${encodeURIComponent(row.tokenId)}`)}
                      className="hidden h-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 md:inline-flex md:opacity-0 md:transition-opacity md:group-hover:opacity-100 md:group-focus-within:opacity-100"
                    >
                      <span className="inline-flex h-7 items-center rounded-full bg-accent-tint px-3 text-pill font-semibold text-accent-tint-ink hover:opacity-90">
                        {quickSwapLabel}
                      </span>
                    </button>
                  )}
                  <WatchlistStarButton
                    kind="spot"
                    id={row.tokenId}
                    label={row.title}
                    snapshot={buildCanonicalWatchlistSnapshot({ kind: 'spot', row, venueLabel: spotVenueLabel })}
                    data-testid={`markets-spot-star-${row.symbol}`}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
