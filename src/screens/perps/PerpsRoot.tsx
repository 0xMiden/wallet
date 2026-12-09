import React, { FC, memo, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import {
  Button,
  ButtonVariant,
  Card,
  Notice,
  Pill,
  SearchInput,
  Skeleton,
  TabHeaderAction,
  TabRootHeader
} from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { computePerpsOpenInterestUsd, formatPerpsFundingRate, resolvePerpsChange24hPct } from 'lib/markets/selectors';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { classifyPositionHealth, computeDistanceToLiqPct } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { beginFlow, type FlowHandle } from 'lib/telemetry';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';
import { truncateAddress } from 'utils/string';

import { formatCompactUsd, formatSignedPct, formatSignedUsd } from './formatters';
import { OpenOrdersDrawer } from './OpenOrdersDrawer';
import { PerpsOnboarding } from './PerpsOnboarding';
import { PerpsSettingsDrawer } from './PerpsSettingsDrawer';
import { TradingAddressSwitcher } from './TradingAddressSwitcher';
import { usePerpsRuntime } from './usePerpsRuntime';

type MarketFilter = 'all' | 'volume' | 'funding' | 'watchlist';

export interface PerpsRootProps {
  embedded?: boolean;
}

const PerpsMarketRow = memo<{ market: PerpsMarket; closeOnly: boolean }>(function PerpsMarketRow({
  market,
  closeOnly
}) {
  const { t } = useTranslation();
  const livePrice = usePerpsStore(state => state.mids[market.coin]) ?? market.markPx;
  const changePct = resolvePerpsChange24hPct(market);
  const changeTone =
    changePct === undefined || changePct === 0
      ? 'text-muted'
      : changePct > 0
        ? 'text-positive-ink'
        : 'text-negative-ink';
  const changeText = changePct === undefined ? '—' : formatSignedPct(changePct);
  const funding = formatPerpsFundingRate(market.fundingRate);
  const oiUsd = computePerpsOpenInterestUsd(market.openInterest, livePrice);

  return (
    <div className="flex items-center gap-1.5 px-3 py-1 transition-colors hover:bg-fill-pressed/60">
      <button
        type="button"
        disabled={closeOnly}
        data-testid={`perps-market-row-${market.coin}`}
        onClick={() => navigate(`/perps/market/${encodeURIComponent(market.coin)}`)}
        className={cn(
          'flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 min-[390px]:gap-3 rounded-xl py-1 text-left transition-colors outline-none',
          'focus-visible:ring-2 focus-visible:ring-accent-perps/40',
          closeOnly ? 'cursor-default opacity-50' : ''
        )}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-row-title font-semibold text-ink">{market.coin}</span>
            <Pill size="tag" tone="neutral">{`${market.maxLeverage}x`}</Pill>
          </div>
          <div className="flex items-center gap-1.5 min-[390px]:gap-2 whitespace-nowrap text-caption tabular-nums">
            <span
              className={cn(
                'whitespace-nowrap',
                funding.tone === 'positive'
                  ? 'text-positive-ink'
                  : funding.tone === 'negative'
                    ? 'text-negative-ink'
                    : 'text-muted'
              )}
            >
              {funding.label}
            </span>
            {oiUsd > 0 && (
              <span className="hidden min-[360px]:inline whitespace-nowrap text-muted">{`${t('perpsOiShort')} ${formatCompactUsd(oiUsd)}`}</span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end tabular-nums">
          <span className="text-value font-semibold text-ink">{formatUsdDisplay(livePrice)}</span>
          <span className={cn('text-badge font-semibold', changeTone)}>{changeText}</span>
        </div>
      </button>
      <WatchlistStarButton kind="perps" id={market.coin} label={`${market.coin}-PERP`} />
    </div>
  );
});

/**
 * Perpetuals portfolio & browse-first market discovery hub with Close-Only Safe Mode,
 * burner address switcher, drawer onboarding, and responsive market list.
 */
export const PerpsRoot: FC<PerpsRootProps> = ({ embedded = false }) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const hideBalances = useHideBalances();
  const runtime = usePerpsRuntime();
  const { closeOnly, perpsConfig, accountPublicKey, exchangeClient, refreshSnapshot } = runtime;

  const loaded = usePerpsStore(state => state.loaded);
  const burnerLoadError = usePerpsStore(state => state.burnerLoadError);
  const acceptedTermsVersion = usePerpsStore(state => state.acceptedTermsVersion);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const markets = usePerpsStore(state => state.markets);
  const mids = usePerpsStore(state => state.mids);
  const feedStale = usePerpsStore(state => state.feedStale);
  const watchlistItems = useMarketsWatchlistStore(s => s.items);

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<MarketFilter>('all');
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
      setSearch('');
      setFilter('all');
      scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    };
    window.addEventListener('perps-tab-reset', onReset);
    return () => window.removeEventListener('perps-tab-reset', onReset);
  }, []);

  const requiredTerms = perpsConfig?.termsVersion ?? 'v1';
  const needsOnboarding = loaded && !closeOnly && acceptedTermsVersion !== requiredTerms;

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
    const query = search.trim().toLowerCase();
    let matched = query ? markets.filter(m => m.coin.toLowerCase().includes(query)) : [...markets];
    if (filter === 'watchlist') {
      matched = matched.filter(m => watchlistedCoins.has(m.coin));
    } else if (filter === 'volume') {
      matched.sort((a, b) => Number(b.dayNtlVlm) - Number(a.dayNtlVlm));
    } else if (filter === 'funding') {
      matched.sort((a, b) => Math.abs(Number(b.fundingRate)) - Math.abs(Number(a.fundingRate)));
    }
    return matched;
  }, [filter, markets, search, watchlistedCoins]);

  const equityNum = snapshot ? Number(snapshot.accountValueUsd) : null;
  const marginUsedNum = snapshot ? Number(snapshot.clearinghouse?.marginSummary.totalMarginUsed) : null;
  const withdrawableNum = snapshot ? Number(snapshot.withdrawableUsd) : null;
  const snapshotReady = loaded && snapshot !== undefined;
  const activeBurnerLabel =
    activeBurner?.alias ||
    (activeBurner ? truncateAddress(activeBurner.address, false, 6) : t('perpsDefaultAddressName', { num: 1 }));

  return (
    <div
      data-testid="perps-root"
      data-address={activeBurner?.address}
      className={cn('flex min-h-0 flex-1 flex-col', !embedded && 'bg-page')}
    >
      {!embedded && (
        <TabRootHeader
          title={t('perps')}
          actions={
            <TabHeaderAction
              icon={IconName.Settings2}
              label={t('perpsSettingsButton')}
              onClick={() => setSettingsOpen(true)}
              data-testid="perps-settings-trigger"
            />
          }
        />
      )}

      <div
        ref={scrollRef}
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-3.5',
          embedded ? (command ? 'px-6 py-4' : 'px-4 pt-1 pb-28') : 'overflow-y-auto px-4 pt-2 pb-24'
        )}
      >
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

        {burnerLoadError ? (
          <Notice
            tone="warning"
            icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
            data-testid="perps-root-unavailable"
          >
            {burnerLoadError === 'no-evm-key' ? t('perpsUnavailableNoEvmKey') : t('perpsBurnerLoadFailed')}
          </Notice>
        ) : needsOnboarding ? (
          <Card
            surface="fill"
            data-testid="perps-enable-banner"
            className="flex flex-col gap-2.5 p-3.5 sm:flex-row sm:items-center sm:justify-between"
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
                className="min-h-11 w-full sm:w-auto sm:px-4"
                onClick={() => setOnboardingOpen(true)}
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
                  <div data-testid="perps-equity-value" className="text-title-tab font-extrabold text-ink tabular-nums">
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
                {embedded && (
                  <button
                    type="button"
                    aria-label={t('perpsSettingsButton')}
                    data-testid="perps-settings-trigger"
                    onClick={() => setSettingsOpen(true)}
                    className="flex size-11 items-center justify-center rounded-full bg-fill-pressed/70 text-ink hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                  >
                    <Icon name={IconName.Settings2} size="sm" fill="currentColor" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-muted tabular-nums">
                {!snapshotReady ? (
                  <Skeleton className="h-4 w-44 rounded" />
                ) : (
                  <>
                    <span>
                      {t('perpsMarginUsed')}:{' '}
                      <strong className="font-semibold text-ink">
                        {marginUsedNum !== null && Number.isFinite(marginUsedNum)
                          ? formatPrivateAmount(formatUsdDisplay(marginUsedNum), hideBalances)
                          : '—'}
                      </strong>
                    </span>
                    <span>
                      {t('perpsWithdrawable')}:{' '}
                      <strong className="font-semibold text-ink">
                        {withdrawableNum !== null && Number.isFinite(withdrawableNum)
                          ? formatPrivateAmount(formatUsdDisplay(withdrawableNum), hideBalances)
                          : '—'}
                      </strong>
                    </span>
                  </>
                )}
              </div>

              <div className="grid grid-cols-3 gap-1.5 md:flex md:items-center">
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
                  className="min-h-11"
                  data-testid="perps-action-withdraw"
                  onClick={() => navigate('/perps/withdraw')}
                />
                <Button
                  size="sm"
                  variant={ButtonVariant.Secondary}
                  title={t('perpsHistory')}
                  className="min-h-11"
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
                {t('perpsOpenOrdersCount', { count: openOrders.length })}
              </Pill>
            </button>
          </div>
        )}

        {positions.length > 0 && (
          <section className="flex flex-col gap-2" aria-label={t('perpsOpenPositions')}>
            <h2 className="text-caption-heading text-muted">{t('perpsOpenPositions')}</h2>
            {positions.map(({ position }) => {
              const szi = Number(position.szi);
              const isLong = szi > 0;
              const unrealizedPnl = Number(position.unrealizedPnl);
              const pnlPositive = unrealizedPnl >= 0;
              const markPx = mids[position.coin] ?? '0';
              const markNum = Number(markPx);
              const liqNum = position.liquidationPx ? Number(position.liquidationPx) : null;
              const distPct = liqNum && markNum > 0 ? computeDistanceToLiqPct(markNum, liqNum, isLong) : null;
              const tier = distPct !== null ? classifyPositionHealth(distPct) : 'safe';

              return (
                <button
                  key={position.coin}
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
                      {`${Math.abs(szi)} @ ${formatUsdDisplay(position.entryPx)}`}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                    <span className="text-value font-semibold text-ink">
                      {formatPrivateAmount(formatUsdDisplay(position.positionValue), hideBalances)}
                    </span>
                    <span
                      className={cn(
                        'text-badge font-semibold',
                        hideBalances ? 'text-muted' : pnlPositive ? 'text-positive-ink' : 'text-negative-ink'
                      )}
                    >
                      {formatPrivateAmount(formatSignedUsd(unrealizedPnl), hideBalances)}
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
            })}
          </section>
        )}

        <section className="flex flex-col gap-2.5" aria-label={t('perpsMarkets')}>
          {!embedded && (
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder={t('perpsSearchMarkets')}
              size="sm"
              data-testid="perps-market-search"
            />
          )}

          <div
            role="tablist"
            aria-label={t('perpsMarkets')}
            className="-mx-1 flex items-center gap-0.5 overflow-x-auto px-1 no-scrollbar"
          >
            {marketFilters.map(chip => {
              const active = filter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`perps-filter-${chip.id}`}
                  onClick={() => setFilter(chip.id)}
                  className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                >
                  <span
                    className={cn(
                      'inline-flex h-7 items-center rounded-full px-3 text-pill font-semibold motion-safe:transition-colors',
                      active
                        ? 'bg-accent-perps-tint text-accent-perps-ink'
                        : 'bg-transparent text-muted hover:bg-fill hover:text-ink'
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
              <div data-testid={loaded ? 'perps-markets-loading' : undefined} className="space-y-2">
                <Skeleton className="h-14 w-full rounded-2xl" />
                <Skeleton className="h-14 w-full rounded-2xl" />
                <Skeleton className="h-14 w-full rounded-2xl" />
              </div>
            ) : (
              <div className="rounded-2xl bg-fill p-4 text-center text-body-sm text-muted">
                {t('perpsNoMarketsMatch')}
              </div>
            )
          ) : (
            <div className="flex flex-col divide-y divide-hairline overflow-hidden rounded-2xl bg-fill">
              {filteredMarkets.map(market => (
                <PerpsMarketRow key={market.coin} market={market} closeOnly={closeOnly} />
              ))}
            </div>
          )}
        </section>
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

      <Drawer open={onboardingOpen} onOpenChange={setOnboardingOpen} screenKey="perps-onboarding">
        <DrawerContent data-testid="perps-onboarding-drawer">
          <DrawerHeader>
            <DrawerTitle>{t('perpsOnboardingTitle')}</DrawerTitle>
          </DrawerHeader>
          <PerpsOnboarding
            hideTitle
            termsVersion={requiredTerms}
            maxLeverage={perpsConfig?.maxLeverage ?? 40}
            onAccepted={() => {
              setOnboardingOpen(false);
              const route = pendingRouteRef.current;
              pendingRouteRef.current = null;
              if (route) navigate(route);
            }}
          />
        </DrawerContent>
      </Drawer>
    </div>
  );
};
