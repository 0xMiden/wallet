import React, { FC, memo, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { Button, ButtonVariant, Card, Notice, Pill, Skeleton, UsdAmount } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import {
  buildCanonicalWatchlistSnapshot,
  computePerpsOpenInterestUsd,
  formatPerpsFundingRate,
  resolvePerpsChange24hPct
} from 'lib/markets/selectors';
import {
  compareFiniteValues,
  deltaTextToneClass,
  EMPTY_METRIC_DASH,
  formatSignedDeltaPct,
  parseFiniteNumber
} from 'lib/markets/sparkline';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { hapticSelection } from 'lib/mobile/haptics';
import { classifyPositionHealth, computeDistanceToLiqPct } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot, PerpsMarket } from 'lib/perps/types';
import { beginFlow, type FlowHandle } from 'lib/telemetry';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';
import { truncateAddress } from 'utils/string';

import { formatCompactUsd, formatGroupedSignedUsd } from './formatters';
import { OpenOrdersDrawer } from './OpenOrdersDrawer';
import { PerpsOnboarding } from './PerpsOnboarding';
import { PerpsSettingsDrawer } from './PerpsSettingsDrawer';
import { TradingAddressSwitcher } from './TradingAddressSwitcher';
import { usePerpsRuntime } from './usePerpsRuntime';

type MarketFilter = 'all' | 'volume' | 'funding' | 'watchlist';
type PerpsSortColumn = 'default' | 'coin' | 'price' | 'change24h' | 'funding' | 'oi';

const PERPS_TAB_ACTIVE_CLASS = 'bg-accent-perps-tint text-accent-perps-ink';
const PERPS_TAB_IDLE_CLASS =
  'bg-transparent text-muted [@media(hover:hover)]:hover:bg-fill [@media(hover:hover)]:hover:text-ink';

function renderPerpsSortArrow(active: boolean, sortAsc: boolean) {
  const iconName = active ? (sortAsc ? IconName.ArrowUp : IconName.ArrowDown) : IconName.ArrowUpDown;
  return <Icon name={iconName} size="xs" fill="currentColor" className={active ? 'text-ink' : 'opacity-50'} />;
}

type PerpsAssetPosition = NonNullable<
  PerpsBurnerAccountSnapshot['clearinghouse']
>['assetPositions'][number]['position'];

const PerpsPositionRow = memo<{ position: PerpsAssetPosition; hideBalances: boolean }>(function PerpsPositionRow({
  position,
  hideBalances
}) {
  const { t } = useTranslation();
  const szi = Number(position.szi);
  const isLong = szi > 0;
  const unrealizedPnl = Number(position.unrealizedPnl);
  const pnlPositive = unrealizedPnl >= 0;
  const hiddenAmountText = formatPrivateAmount('', true);
  const markPx = usePerpsStore(state => state.mids[position.coin]) ?? '0';
  const markNum = Number(markPx);
  const liqNum = position.liquidationPx ? Number(position.liquidationPx) : null;
  const distPct = liqNum && markNum > 0 ? computeDistanceToLiqPct(markNum, liqNum, isLong) : null;
  const tier = distPct !== null ? classifyPositionHealth(distPct) : 'safe';

  return (
    <button
      type="button"
      data-testid={`perps-position-row-${position.coin}`}
      onClick={() => navigate(`/perps/position/${position.coin}`)}
      className="flex min-h-11 w-full items-center justify-between gap-3 rounded-2xl bg-fill p-3.5 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="text-row-title font-semibold text-ink">{position.coin}</span>
          <Pill size="xs" tone={isLong ? 'positive' : 'negative'}>
            {`${isLong ? t('perpsLong') : t('perpsShort')} ${position.leverage.value}x`}
          </Pill>
        </div>
        <div className="mt-0.5 text-caption text-muted tabular-nums">
          {`${formatPrivateAmount(String(Math.abs(szi)), hideBalances)} @ ${formatUsdDisplay(position.entryPx)}`}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
        {hideBalances ? (
          <span className="text-value font-semibold text-ink">{hiddenAmountText}</span>
        ) : (
          <UsdAmount className="text-value font-semibold text-ink" amount={position.positionValue} />
        )}
        <span
          className={cn(
            'text-badge font-semibold',
            hideBalances ? 'text-muted' : pnlPositive ? 'text-positive-ink' : 'text-negative-ink'
          )}
        >
          {hideBalances ? hiddenAmountText : formatGroupedSignedUsd(unrealizedPnl)}
        </span>
        {distPct !== null && (
          <span
            className={cn(
              'text-tag font-semibold',
              tier === 'danger'
                ? 'text-negative-ink'
                : tier === 'caution' || tier === 'moderate'
                  ? 'text-pending-ink'
                  : 'text-muted'
            )}
          >
            {t('perpsDistanceToLiq', { pct: distPct.toFixed(1) })}
          </span>
        )}
      </div>
    </button>
  );
});

const perpsMarketLivePrice = (market: PerpsMarket, mid: string | undefined): string => mid ?? market.markPx;

const PerpsMarketRow = memo<{
  market: PerpsMarket;
  closeOnly: boolean;
  onQuickTrade: (coin: string) => void;
}>(function PerpsMarketRow({ market, closeOnly, onQuickTrade }) {
  const { t } = useTranslation();
  const livePrice = perpsMarketLivePrice(
    market,
    usePerpsStore(state => state.mids[market.coin])
  );
  const changePct = resolvePerpsChange24hPct(market);
  const changeTone = deltaTextToneClass(changePct);
  const changeText = formatSignedDeltaPct(changePct, 2);
  const funding = formatPerpsFundingRate(market.fundingRate);
  const oiUsd = computePerpsOpenInterestUsd(market.openInterest, livePrice);
  const oiLabel = oiUsd > 0 ? formatCompactUsd(oiUsd) : EMPTY_METRIC_DASH;
  const fundingClass =
    funding.tone === 'positive'
      ? 'text-positive-ink'
      : funding.tone === 'negative'
        ? 'text-negative-ink'
        : 'text-muted';
  const tradeLabel = t('marketsQuickTrade');
  const levBadgeLabel = `${market.maxLeverage}x`;
  const tickerLabel = t('marketsPerpTicker', { coin: market.coin });
  const subtitleSnap = `${t('marketsMaxLeverageBadge', { leverage: market.maxLeverage })} ${t('marketsVenuePerp')}`;
  const snap = buildCanonicalWatchlistSnapshot({ kind: 'perps', market, title: tickerLabel, subtitle: subtitleSnap });

  return (
    <div className="group flex items-center gap-1.5 px-3 py-1 transition-colors [@media(hover:hover)]:hover:bg-fill-pressed/60 md:gap-3">
      <button
        type="button"
        disabled={closeOnly}
        data-testid={`perps-market-row-${market.coin}`}
        onClick={() => navigate(`/perps/market/${encodeURIComponent(market.coin)}`)}
        className={cn(
          'flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 min-[390px]:gap-3 rounded-xl py-1 text-left transition-colors outline-none',
          'md:grid md:grid-cols-[minmax(0,1.7fr)_96px_84px_104px_76px] md:items-center md:gap-3',
          'focus-visible:ring-2 focus-visible:ring-accent-perps/40',
          closeOnly ? 'cursor-default opacity-50' : ''
        )}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-row-title font-semibold text-ink">{market.coin}</span>
            <Pill size="tag" tone="page">
              {levBadgeLabel}
            </Pill>
          </div>
          <div className="flex items-center gap-1.5 min-[390px]:gap-2 whitespace-nowrap text-caption tabular-nums md:hidden">
            <span className={cn('whitespace-nowrap', fundingClass)}>{funding.label}</span>
            {oiUsd > 0 && (
              <span className="hidden min-[360px]:inline whitespace-nowrap text-muted">{`${t('perpsOiShort')} ${oiLabel}`}</span>
            )}
          </div>
        </div>
        <div className="flex min-w-[82px] shrink-0 flex-col items-end tabular-nums md:hidden">
          <span className="text-value font-semibold text-ink">{formatUsdDisplay(livePrice)}</span>
          <span className={cn('text-badge font-semibold', changeTone)}>{changeText}</span>
        </div>

        {/* Desktop Aligned Columns */}
        <span className="hidden text-right text-value font-semibold text-ink tabular-nums md:block">
          {formatUsdDisplay(livePrice)}
        </span>
        <span className={cn('hidden text-right text-badge font-semibold tabular-nums md:block', changeTone)}>
          {changeText}
        </span>
        <span className={cn('hidden text-right text-caption tabular-nums md:block', fundingClass)}>
          {funding.label}
        </span>
        <span className="hidden text-right text-caption text-muted tabular-nums md:block">{oiLabel}</span>
      </button>
      <div className="flex shrink-0 items-center justify-end gap-1 md:w-[116px]">
        {!closeOnly && (
          <button
            type="button"
            data-testid={`perps-quick-trade-${market.coin}`}
            onClick={() => onQuickTrade(market.coin)}
            className="hidden h-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps/40 md:inline-flex md:opacity-0 md:transition-opacity md:group-hover:opacity-100 md:group-focus-within:opacity-100"
          >
            <span className="inline-flex h-7 items-center rounded-full bg-accent-perps-tint px-2.5 text-pill font-semibold text-accent-perps-ink hover:opacity-90">
              {tradeLabel}
            </span>
          </button>
        )}
        <WatchlistStarButton kind="perps" id={market.coin} label={`${market.coin}-PERP`} snapshot={snap} />
      </div>
    </div>
  );
});

/**
 * Perpetuals portfolio & browse-first market discovery hub with Close-Only Safe Mode,
 * burner address switcher, drawer onboarding, and responsive market list.
 */
export const PerpsRoot: FC = () => {
  const { t } = useTranslation();
  const pageActive = usePageActive();
  const command = useFlowPresentation() === 'command';
  const hideBalances = useHideBalances();
  const runtime = usePerpsRuntime({ active: pageActive });
  const {
    closeOnly,
    perpsConfig,
    accountPublicKey,
    exchangeClient,
    marketsError = false,
    refreshSnapshot,
    refreshMarkets
  } = runtime;

  const loaded = usePerpsStore(state => state.loaded);
  const prefsHydrated = usePerpsStore(state => state.prefsHydrated);
  const burnerLoadError = usePerpsStore(state => state.burnerLoadError);
  const acceptedTermsVersion = usePerpsStore(state => state.acceptedTermsVersion);
  const hasAnyExposure = usePerpsStore(state => state.hasAnyExposure);
  const hasRestoredBurners = usePerpsStore(state => state.hasRestoredBurners);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const markets = usePerpsStore(state => state.markets);
  const feedStale = usePerpsStore(state => state.feedStale);
  const watchlistItems = useMarketsWatchlistStore(s => s.items);

  const [filter, setFilter] = useState<MarketFilter>('all');
  const [sortColumn, setSortColumn] = useState<PerpsSortColumn>('default');
  const [sortAsc, setSortAsc] = useState(false);
  const sortMids = usePerpsStore(state => (sortColumn === 'price' || sortColumn === 'oi' ? state.mids : null));
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const pendingRouteRef = useRef<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<FlowHandle | null>(null);

  useEffect(() => {
    flowRef.current = beginFlow('perps');
    return () => {
      flowRef.current?.complete();
    };
  }, []);

  useEffect(() => {
    const onReset = () => {
      setFilter('all');
      setSortColumn('default');
      const scrollContainer =
        (scrollRef.current?.closest('.overflow-y-auto') as HTMLElement | null) ?? scrollRef.current;
      scrollContainer?.scrollTo?.({ top: 0, behavior: 'smooth' });
    };
    window.addEventListener('markets-tab-reset', onReset);
    return () => window.removeEventListener('markets-tab-reset', onReset);
  }, []);

  const requiredTerms = perpsConfig?.termsVersion || 'v1';
  const needsOnboarding = prefsHydrated && !closeOnly && acceptedTermsVersion !== requiredTerms;

  const closeOnboarding = () => {
    pendingRouteRef.current = null;
    setOnboardingOpen(false);
  };

  const openGatedRoute = (route: string) => {
    if (needsOnboarding) {
      pendingRouteRef.current = route;
      setOnboardingOpen(true);
      return;
    }
    navigate(route);
  };

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const snapshot = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const snapshotReady = loaded && (burners.length === 0 || snapshot !== undefined);
  const showEnableBanner =
    snapshotReady &&
    prefsHydrated &&
    needsOnboarding &&
    !hasAnyExposure &&
    !hasRestoredBurners &&
    burners.length <= 1 &&
    !snapshot?.activated &&
    !acceptedTermsVersion;
  const openOrders = snapshot?.openOrders ?? [];
  const positions = useMemo(
    () =>
      (snapshot?.clearinghouse?.assetPositions ?? []).filter(item => {
        const szi = Number(item.position.szi);
        return Number.isFinite(szi) && Math.abs(szi) > 0;
      }),
    [snapshot]
  );

  const watchlistedCoins = useMemo(() => {
    const set = new Set<string>();
    for (const item of watchlistItems) {
      if (item.kind === 'perps') set.add(item.id);
    }
    return set;
  }, [watchlistItems]);

  const marketFilters = useMemo(
    () => [
      { id: 'all' as const, label: t('perpsMarketFilterAll') },
      { id: 'volume' as const, label: t('perpsMarketFilterVolume') },
      { id: 'funding' as const, label: t('perpsMarketFilterFunding') },
      { id: 'watchlist' as const, label: t('marketsWatchlistTitle') }
    ],
    [t]
  );

  const filteredMarkets = useMemo(() => {
    let matched = [...markets];
    if (filter === 'watchlist') {
      matched = matched.filter(m => watchlistedCoins.has(m.coin));
    } else if (filter === 'volume') {
      matched.sort((a, b) =>
        compareFiniteValues(parseFiniteNumber(a.dayNtlVlm), parseFiniteNumber(b.dayNtlVlm), 'desc')
      );
    } else if (filter === 'funding') {
      matched.sort((a, b) => {
        const fa = parseFiniteNumber(a.fundingRate);
        const fb = parseFiniteNumber(b.fundingRate);
        return compareFiniteValues(fa === null ? null : Math.abs(fa), fb === null ? null : Math.abs(fb), 'desc');
      });
    }
    if (sortColumn !== 'default') {
      const dir = sortAsc ? 'asc' : 'desc';
      matched.sort((a, b) => {
        if (sortColumn === 'coin') {
          return dir === 'asc' ? a.coin.localeCompare(b.coin) : b.coin.localeCompare(a.coin);
        }
        if (sortColumn === 'price') {
          return compareFiniteValues(
            parseFiniteNumber(perpsMarketLivePrice(a, sortMids?.[a.coin])),
            parseFiniteNumber(perpsMarketLivePrice(b, sortMids?.[b.coin])),
            dir
          );
        }
        if (sortColumn === 'change24h') {
          return compareFiniteValues(
            parseFiniteNumber(resolvePerpsChange24hPct(a)),
            parseFiniteNumber(resolvePerpsChange24hPct(b)),
            dir
          );
        }
        if (sortColumn === 'funding') {
          return compareFiniteValues(parseFiniteNumber(a.fundingRate), parseFiniteNumber(b.fundingRate), dir);
        }
        const aOi = computePerpsOpenInterestUsd(a.openInterest, perpsMarketLivePrice(a, sortMids?.[a.coin]));
        const bOi = computePerpsOpenInterestUsd(b.openInterest, perpsMarketLivePrice(b, sortMids?.[b.coin]));
        return compareFiniteValues(aOi > 0 ? aOi : null, bOi > 0 ? bOi : null, dir);
      });
    }
    return matched;
  }, [filter, markets, sortAsc, sortColumn, sortMids, watchlistedCoins]);

  const togglePerpsSort = (col: Exclude<PerpsSortColumn, 'default'>) => {
    if (sortColumn === col) {
      setSortAsc(prev => !prev);
      return;
    }
    setSortColumn(col);
    setSortAsc(col === 'coin');
  };

  const equityNum = snapshot ? Number(snapshot.accountValueUsd) : null;
  const marginUsedNum = snapshot ? Number(snapshot.clearinghouse?.marginSummary.totalMarginUsed) : null;
  const withdrawableNum = snapshot ? Number(snapshot.withdrawableUsd) : null;
  const marginDisplay =
    marginUsedNum !== null && Number.isFinite(marginUsedNum)
      ? formatPrivateAmount(formatUsdDisplay(marginUsedNum), hideBalances)
      : EMPTY_METRIC_DASH;
  const withdrawableDisplay =
    withdrawableNum !== null && Number.isFinite(withdrawableNum)
      ? formatPrivateAmount(formatUsdDisplay(withdrawableNum), hideBalances)
      : EMPTY_METRIC_DASH;
  const bodyScrollClass = command ? 'px-0 pt-0 pb-4' : 'px-4 pt-1 pb-28';
  const activeBurnerLabel =
    activeBurner?.alias ||
    (activeBurner ? truncateAddress(activeBurner.address, false, 6) : t('perpsDefaultAddressName', { num: 1 }));

  return (
    <div data-testid="perps-root" data-address={activeBurner?.address} className="flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className={cn('flex min-h-0 flex-1 flex-col gap-3.5', bodyScrollClass)}>
        {closeOnly && (
          <Notice
            tone="warning"
            icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
            title={t('perpsCloseOnlyTitle')}
            data-testid="perps-close-only-banner"
          >
            {t('perpsCloseOnlyBody')}
          </Notice>
        )}

        {feedStale && !closeOnly && (
          <Notice
            tone="warning"
            icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
            data-testid="perps-stale-feed-banner"
          >
            {t('perpsStaleFeedBanner')}
          </Notice>
        )}

        <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-12 lg:items-start lg:gap-5">
          <div className="flex flex-col gap-3 lg:sticky lg:top-0 lg:col-span-4">
            {burnerLoadError ? (
              <Notice
                tone="warning"
                icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
                data-testid="perps-root-unavailable"
              >
                {burnerLoadError === 'no-evm-key' ? t('perpsUnavailableNoEvmKey') : t('perpsBurnerLoadFailed')}
              </Notice>
            ) : showEnableBanner ? (
              <Card
                surface="fill"
                data-testid="perps-enable-banner"
                className="flex flex-col gap-2.5 p-3.5 sm:flex-row sm:items-center sm:justify-between lg:flex-col lg:items-stretch"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="size-2 shrink-0 rounded-full bg-accent-perps" />
                    <span className="text-row-title font-semibold text-ink">{t('perpsOnboardingTitle')}</span>
                  </div>
                  <p className="mt-0.5 text-caption text-muted">
                    {t('perpsOnboardingSubtitle', { maxLeverage: perpsConfig?.maxLeverage ?? 40 })}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    size="sm"
                    accent="perps"
                    title={t('perpsEnableCta')}
                    data-testid="perps-enable-trigger"
                    className="min-h-11 w-full sm:w-auto sm:px-4 lg:w-full"
                    onClick={() => {
                      pendingRouteRef.current = null;
                      setOnboardingOpen(true);
                    }}
                  />
                </div>
              </Card>
            ) : (
              <Card
                surface="fill"
                data-testid={!loaded ? 'perps-root-loading' : undefined}
                className="flex flex-col gap-2.5 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-caption text-muted">{t('perpsTotalEquity')}</div>
                    {!snapshotReady || equityNum === null || !Number.isFinite(equityNum) ? (
                      <Skeleton data-testid="perps-equity-skeleton" className="mt-1 h-7 w-28 rounded-lg" />
                    ) : (
                      <div
                        data-testid="perps-equity-value"
                        className="text-title-tab font-extrabold text-ink tabular-nums"
                      >
                        {formatPrivateAmount(formatUsdDisplay(equityNum), hideBalances)}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="perps-burner-switcher-trigger"
                      aria-label={t('perpsSwitchAddressLabel')}
                      onClick={() => setSwitcherOpen(true)}
                      className="-my-2 inline-flex min-h-11 items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <Pill
                        size="xs"
                        tone={snapshot?.activated ? 'positive' : 'warning'}
                        icon={<Icon name={IconName.Key} size="xs" fill="currentColor" />}
                        trailingIcon={<Icon name={IconName.ChevronDownLucide} size="xs" />}
                      >
                        {activeBurnerLabel}
                      </Pill>
                    </button>
                    <button
                      type="button"
                      aria-label={t('perpsSettingsButton')}
                      data-testid="perps-settings-trigger"
                      onClick={() => setSettingsOpen(true)}
                      className="flex size-11 items-center justify-center rounded-full bg-fill-pressed/70 text-ink hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <Icon name={IconName.Settings2} size="sm" fill="currentColor" />
                    </button>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-muted tabular-nums">
                    {!snapshotReady ? (
                      <Skeleton className="h-4 w-44 rounded" />
                    ) : (
                      <>
                        <span>
                          {t('perpsMarginUsed')}: <strong className="font-semibold text-ink">{marginDisplay}</strong>
                        </span>
                        <span>
                          {t('perpsWithdrawable')}:{' '}
                          <strong className="font-semibold text-ink">{withdrawableDisplay}</strong>
                        </span>
                      </>
                    )}
                  </div>

                  <div className="grid grid-cols-3 gap-1.5">
                    <Button
                      size="sm"
                      accent="perps"
                      disabled={closeOnly}
                      title={t('perpsDeposit')}
                      className="min-h-11"
                      data-testid="perps-action-deposit"
                      onClick={() => openGatedRoute('/perps/deposit')}
                    />
                    <Button
                      size="sm"
                      variant={ButtonVariant.Secondary}
                      title={t('perpsWithdraw')}
                      className="min-h-11 border border-hairline bg-page text-ink hover:bg-fill-pressed"
                      data-testid="perps-action-withdraw"
                      onClick={() => navigate('/perps/withdraw')}
                    />
                    <Button
                      size="sm"
                      variant={ButtonVariant.Secondary}
                      title={t('perpsHistory')}
                      className="min-h-11 border border-hairline bg-page text-ink hover:bg-fill-pressed"
                      data-testid="perps-action-history"
                      onClick={() => navigate('/perps/history')}
                    />
                  </div>
                </div>
              </Card>
            )}

            {openOrders.length > 0 && (
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  data-testid="perps-open-orders-trigger"
                  onClick={() => setOrdersOpen(true)}
                  className="-my-1.5 inline-flex min-h-11 items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                >
                  <Pill size="md" tone="neutral" icon={<Icon name={IconName.List} size="xs" fill="currentColor" />}>
                    {openOrders.length === 1
                      ? t('perpsOpenOrdersCountOne')
                      : t('perpsOpenOrdersCount', { count: openOrders.length })}
                  </Pill>
                </button>
              </div>
            )}

            {positions.length > 0 && (
              <section className="flex flex-col gap-2" aria-label={t('perpsOpenPositions')}>
                <h2 className="text-caption-heading text-muted">{t('perpsOpenPositions')}</h2>
                {positions.map(({ position }) => (
                  <PerpsPositionRow key={position.coin} position={position} hideBalances={hideBalances} />
                ))}
              </section>
            )}
          </div>

          <section className="flex min-w-0 flex-col gap-2.5 lg:col-span-8" aria-label={t('perpsMarkets')}>
            <div
              role="tablist"
              aria-label={t('perpsMarkets')}
              className="-mx-1 flex items-center gap-0.5 overflow-x-auto px-1 no-scrollbar"
            >
              {marketFilters.map(chip => {
                const active = filter === chip.id;
                const chipClass = active ? PERPS_TAB_ACTIVE_CLASS : PERPS_TAB_IDLE_CLASS;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-testid={`perps-filter-${chip.id}`}
                    onClick={() => {
                      if (!active) void hapticSelection();
                      setFilter(chip.id);
                      setSortColumn('default');
                    }}
                    className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                  >
                    <span
                      className={cn(
                        'inline-flex h-7 items-center rounded-full px-3 text-pill font-semibold motion-safe:transition-colors',
                        chipClass
                      )}
                    >
                      {chip.label}
                    </span>
                  </button>
                );
              })}
            </div>

            {filteredMarkets.length === 0 ? (
              markets.length === 0 ? (
                marketsError ? (
                  <Card
                    surface="fill"
                    data-testid="perps-markets-error"
                    className="flex flex-col items-center gap-2 p-5 text-center"
                  >
                    <div className="text-row-title font-semibold text-ink">{t('perpsMarketsLoadErrorTitle')}</div>
                    <div className="text-caption text-muted">{t('perpsMarketsLoadErrorBody')}</div>
                    {refreshMarkets && (
                      <Button size="sm" accent="perps" title={t('retry')} onClick={() => void refreshMarkets()} />
                    )}
                  </Card>
                ) : (
                  <div data-testid={loaded ? 'perps-markets-loading' : undefined} className="space-y-2">
                    <Skeleton className="h-14 w-full rounded-2xl" />
                    <Skeleton className="h-14 w-full rounded-2xl" />
                    <Skeleton className="h-14 w-full rounded-2xl" />
                  </div>
                )
              ) : (
                <div className="rounded-2xl bg-fill p-4 text-center text-body-sm text-muted">
                  {t('perpsNoMarketsMatch')}
                </div>
              )
            ) : (
              <div className="flex flex-col divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
                <div
                  role="row"
                  className="hidden md:grid md:grid-cols-[minmax(0,1.7fr)_96px_84px_104px_76px_116px] md:items-center md:gap-3 md:px-3 md:text-badge md:font-semibold md:text-muted"
                >
                  <div
                    role="columnheader"
                    aria-sort={sortColumn === 'coin' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                  >
                    <button
                      type="button"
                      data-testid="perps-sort-coin"
                      onClick={() => togglePerpsSort('coin')}
                      className="flex min-h-11 w-full items-center gap-1 text-left hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <span>{t('marketsColMarket')}</span>
                      {renderPerpsSortArrow(sortColumn === 'coin', sortAsc)}
                    </button>
                  </div>
                  <div
                    role="columnheader"
                    aria-sort={sortColumn === 'price' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                  >
                    <button
                      type="button"
                      data-testid="perps-sort-price"
                      onClick={() => togglePerpsSort('price')}
                      className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <span>{t('marketsColPrice')}</span>
                      {renderPerpsSortArrow(sortColumn === 'price', sortAsc)}
                    </button>
                  </div>
                  <div
                    role="columnheader"
                    aria-sort={sortColumn === 'change24h' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                  >
                    <button
                      type="button"
                      data-testid="perps-sort-change"
                      onClick={() => togglePerpsSort('change24h')}
                      className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <span>{t('marketsColChange24h')}</span>
                      {renderPerpsSortArrow(sortColumn === 'change24h', sortAsc)}
                    </button>
                  </div>
                  <div
                    role="columnheader"
                    aria-sort={sortColumn === 'funding' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                  >
                    <button
                      type="button"
                      data-testid="perps-sort-funding"
                      onClick={() => togglePerpsSort('funding')}
                      className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <span>{t('marketsColFunding')}</span>
                      {renderPerpsSortArrow(sortColumn === 'funding', sortAsc)}
                    </button>
                  </div>
                  <div
                    role="columnheader"
                    aria-sort={sortColumn === 'oi' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                  >
                    <button
                      type="button"
                      data-testid="perps-sort-oi"
                      onClick={() => togglePerpsSort('oi')}
                      className="flex min-h-11 w-full items-center justify-end gap-1 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                    >
                      <span>{t('marketsColOi')}</span>
                      {renderPerpsSortArrow(sortColumn === 'oi', sortAsc)}
                    </button>
                  </div>
                  <span aria-hidden="true" />
                </div>
                {filteredMarkets.map(market => (
                  <PerpsMarketRow
                    key={market.coin}
                    market={market}
                    closeOnly={closeOnly}
                    onQuickTrade={coin => openGatedRoute(`/perps/trade/${encodeURIComponent(coin)}?side=long`)}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      <TradingAddressSwitcher open={switcherOpen} onOpenChange={setSwitcherOpen} accountPublicKey={accountPublicKey} />

      <PerpsSettingsDrawer
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        maxBuilderFeeBps={perpsConfig?.maxBuilderFeeBps ?? 0}
      />

      <OpenOrdersDrawer
        open={ordersOpen}
        onOpenChange={setOrdersOpen}
        orders={openOrders}
        markets={markets}
        onCancelOrder={async (assetIndex, oid) => {
          if (!exchangeClient || !activeBurner || !accountPublicKey) return;
          await exchangeClient.cancelOrders(accountPublicKey, activeBurner.index, activeBurner.address, [
            { asset: assetIndex, oid }
          ]);
          await refreshSnapshot(activeBurner.index);
        }}
      />

      <Drawer
        open={onboardingOpen}
        onOpenChange={open => {
          if (!open) closeOnboarding();
        }}
        screenKey="perps-onboarding"
      >
        <DrawerContent data-testid="perps-onboarding-drawer">
          <DrawerHeader>
            <DrawerTitle>{t('perpsOnboardingTitle')}</DrawerTitle>
          </DrawerHeader>
          <PerpsOnboarding
            hideTitle
            termsVersion={requiredTerms}
            maxLeverage={perpsConfig?.maxLeverage ?? 40}
            onAccepted={() => {
              const route = pendingRouteRef.current;
              closeOnboarding();
              if (route) navigate(route);
            }}
          />
        </DrawerContent>
      </Drawer>
    </div>
  );
};
