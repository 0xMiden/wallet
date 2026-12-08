import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import {
  Button,
  ButtonVariant,
  Card,
  MetricCard,
  Notice,
  Pill,
  PositionHealthBar,
  SearchInput,
  SegmentedControl,
  Skeleton,
  TabHeaderAction,
  TabRootHeader
} from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { classifyPositionHealth, computeDistanceToLiqPct } from 'lib/perps/margin';
import { usePerpsStore } from 'lib/perps/store';
import { beginFlow, type FlowHandle } from 'lib/telemetry';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { formatSignedPct, formatSignedUsd } from './formatters';
import { OpenOrdersDrawer } from './OpenOrdersDrawer';
import { PerpsOnboarding } from './PerpsOnboarding';
import { PerpsSettingsDrawer } from './PerpsSettingsDrawer';
import { TradingAddressSwitcher } from './TradingAddressSwitcher';
import { usePerpsRuntime } from './usePerpsRuntime';

type MarketFilter = 'all' | 'volume' | 'funding';

/**
 * Main Perpetuals portfolio & market discovery hub with Close-Only Safe Mode,
 * burner address switcher, open orders drawer, and responsive market list.
 */
export const PerpsRoot: FC = () => {
  const { t } = useTranslation();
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

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<MarketFilter>('all');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);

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

  const marketFilters = useMemo(
    () => [
      { id: 'all' as const, label: t('perpsMarketFilterAll') },
      { id: 'volume' as const, label: t('perpsMarketFilterVolume') },
      { id: 'funding' as const, label: t('perpsMarketFilterFunding') }
    ],
    [t]
  );

  const filteredMarkets = useMemo(() => {
    const query = search.trim().toLowerCase();
    const matched = query ? markets.filter(m => m.coin.toLowerCase().includes(query)) : [...markets];
    if (filter === 'volume') {
      matched.sort((a, b) => Number(b.dayNtlVlm) - Number(a.dayNtlVlm));
    } else if (filter === 'funding') {
      matched.sort((a, b) => Math.abs(Number(b.fundingRate)) - Math.abs(Number(a.fundingRate)));
    }
    return matched;
  }, [filter, markets, search]);

  if (burnerLoadError) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-page">
        <TabRootHeader title={t('perps')} />
        <div className="px-4 pt-2">
          <Notice
            tone="warning"
            icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
            data-testid="perps-root-unavailable"
          >
            {burnerLoadError === 'no-evm-key' ? t('perpsUnavailableNoEvmKey') : t('perpsBurnerLoadFailed')}
          </Notice>
        </div>
      </div>
    );
  }

  if (!loaded) {
    return (
      <div data-testid="perps-root-loading" className="flex flex-1 flex-col gap-4 px-4 pt-4">
        <Skeleton className="h-8 w-36 rounded-xl" />
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-16 w-full rounded-2xl" />
        <Skeleton className="h-16 w-full rounded-2xl" />
      </div>
    );
  }

  const requiredTerms = perpsConfig?.termsVersion ?? 'v1';
  if (!closeOnly && acceptedTermsVersion !== requiredTerms) {
    return <PerpsOnboarding termsVersion={requiredTerms} maxLeverage={perpsConfig?.maxLeverage ?? 40} />;
  }

  const equityNum = Number(snapshot?.accountValueUsd ?? '0');
  const marginUsedNum = Number(snapshot?.clearinghouse?.marginSummary.totalMarginUsed ?? '0');
  const withdrawableNum = Number(snapshot?.withdrawableUsd ?? '0');
  const activeBurnerLabel =
    activeBurner?.alias ||
    (activeBurner ? truncateAddress(activeBurner.address, false, 6) : t('perpsDefaultAddressName', { num: 1 }));

  return (
    <div data-testid="perps-root" data-address={activeBurner?.address} className="flex min-h-0 flex-1 flex-col bg-page">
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

      <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-2 pb-24">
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

        <Card surface="fill" padding="tile" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-label text-muted">{t('perpsTotalEquity')}</span>
            <Pill
              size="xs"
              tone={snapshot?.activated ? 'positive' : 'warning'}
              icon={<Icon name={IconName.Key} size="xs" fill="currentColor" />}
              trailingIcon={<Icon name={IconName.ChevronDownLucide} size="xs" />}
              data-testid="perps-burner-switcher-trigger"
              aria-label={t('perpsSwitchAddressLabel')}
              onClick={() => setSwitcherOpen(true)}
            >
              {activeBurnerLabel}
            </Pill>
          </div>

          <div data-testid="perps-equity-value" className="text-display text-ink tabular-nums">
            {formatUsdDisplay(equityNum)}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <MetricCard label={t('perpsMarginUsed')} value={formatUsdDisplay(marginUsedNum)} />
            <MetricCard label={t('perpsWithdrawable')} value={formatUsdDisplay(withdrawableNum)} />
          </div>

          <div className="grid grid-cols-3 gap-2 pt-1">
            <Button
              size="sm"
              accent="perps"
              disabled={closeOnly}
              title={t('perpsDeposit')}
              data-testid="perps-action-deposit"
              onClick={() => navigate('/perps/deposit')}
            />
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              title={t('perpsWithdraw')}
              data-testid="perps-action-withdraw"
              onClick={() => navigate('/perps/withdraw')}
            />
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              title={t('perpsHistory')}
              data-testid="perps-action-history"
              onClick={() => navigate('/perps/history')}
            />
          </div>
        </Card>

        {openOrders.length > 0 && (
          <div className="flex items-center justify-between">
            <Pill
              size="md"
              tone="neutral"
              icon={<Icon name={IconName.List} size="xs" fill="currentColor" />}
              data-testid="perps-open-orders-trigger"
              onClick={() => setOrdersOpen(true)}
            >
              {t('perpsOpenOrdersCount', { count: openOrders.length })}
            </Pill>
          </div>
        )}

        {positions.length > 0 && (
          <section className="flex flex-col gap-2" aria-label={t('perpsOpenPositions')}>
            <h2 className="text-caption-heading text-muted">{t('perpsOpenPositions')}</h2>
            {positions.map(({ position }) => {
              const szi = Number(position.szi);
              const isLong = szi > 0;
              const pnl = Number(position.unrealizedPnl);
              const mark = Number(mids[position.coin] ?? position.entryPx);
              const distPct = computeDistanceToLiqPct(mark, position.liquidationPx, isLong);
              const health = classifyPositionHealth(distPct);
              const pnlText = formatSignedUsd(pnl);

              return (
                <button
                  key={position.coin}
                  type="button"
                  data-testid={`perps-position-row-${position.coin}`}
                  onClick={() => navigate(`/perps/position/${position.coin}`)}
                  className="flex w-full flex-col gap-2 rounded-2xl border border-hairline bg-fill p-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-row-title font-semibold text-ink">{position.coin}</span>
                      <Pill size="xs" tone={isLong ? 'positive' : 'negative'}>
                        {`${isLong ? t('perpsLong') : t('perpsShort')} ${position.leverage.value}x`}
                      </Pill>
                    </div>
                    <span
                      className={cn(
                        'text-value tabular-nums',
                        pnl >= 0 ? 'text-positive-tint-ink' : 'text-negative-tint-ink'
                      )}
                    >
                      {pnlText}
                    </span>
                  </div>
                  <PositionHealthBar
                    health={health}
                    distanceToLiqPct={distPct}
                    compact
                    label={
                      distPct === null ? t('perpsNoLiqRisk') : t('perpsDistanceToLiq', { pct: distPct.toFixed(1) })
                    }
                    aria-label={t('perpsHealthAriaLabel')}
                  />
                </button>
              );
            })}
          </section>
        )}

        <section className="flex flex-col gap-2.5" aria-label={t('perpsMarkets')}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-caption-heading text-muted">{t('perpsMarkets')}</h2>
          </div>

          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={t('perpsSearchMarkets')}
            size="sm"
            data-testid="perps-market-search"
          />

          <SegmentedControl
            items={marketFilters}
            value={filter}
            onChange={setFilter}
            layout="fill"
            size="sm"
            accent="perps"
            aria-label={t('perpsMarkets')}
          />

          {filteredMarkets.length === 0 ? (
            <div className="rounded-2xl bg-fill p-4 text-center text-body-sm text-muted">
              {t('perpsNoMarketsMatch')}
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-rule-default overflow-hidden rounded-2xl border border-hairline bg-fill">
              {filteredMarkets.map(market => {
                const livePrice = mids[market.coin] ?? market.markPx;
                const up = market.change24hPct >= 0;
                const changeText = formatSignedPct(market.change24hPct);
                return (
                  <button
                    key={market.coin}
                    type="button"
                    disabled={closeOnly}
                    data-testid={`perps-market-row-${market.coin}`}
                    onClick={() => navigate(`/perps/market/${market.coin}`)}
                    className={cn(
                      'flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors outline-none',
                      'focus-visible:bg-fill-pressed',
                      closeOnly ? 'cursor-default opacity-50' : 'hover:bg-fill-pressed'
                    )}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-row-title font-semibold text-ink">{market.coin}</span>
                        <Pill size="tag" tone="neutral">{`${market.maxLeverage}x`}</Pill>
                      </div>
                      <div className="text-caption text-muted tabular-nums">
                        {`${(Number(market.fundingRate) * 100).toFixed(4)}%`}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end tabular-nums">
                      <span className="text-value text-ink">{formatUsdDisplay(livePrice)}</span>
                      <span
                        className={cn(
                          'text-badge font-semibold',
                          up ? 'text-positive-tint-ink' : 'text-negative-tint-ink'
                        )}
                      >
                        {changeText}
                      </span>
                    </div>
                  </button>
                );
              })}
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
    </div>
  );
};
