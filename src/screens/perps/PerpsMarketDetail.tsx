import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { useCommandWorkbenchHeaderSlots, useFlowPresentation } from 'components/flow/FlowPresentation';
import {
  Button,
  ButtonVariant,
  CandlestickChart,
  Card,
  CardButton,
  MetricCard,
  Notice,
  OrderBook,
  Pill,
  SegmentedControl,
  Toggle
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import {
  buildCanonicalWatchlistSnapshot,
  computePerpsOpenInterestUsd,
  formatPerpsFundingRate,
  resolvePerpsChange24hPct
} from 'lib/markets/selectors';
import { classifyMarketDelta } from 'lib/markets/sparkline';
import { usePerpsStore } from 'lib/perps/store';
import type { CandleBar, CandleInterval, L2BookSnapshot } from 'lib/perps/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { RelatedMarketsSection } from 'screens/markets/RelatedMarketsSection';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';

import { formatCandleTooltipTime, formatCompactUsd, formatGroupedSignedUsd, formatSignedPct } from './formatters';
import { PerpsOnboarding } from './PerpsOnboarding';
import { usePerpsRuntime } from './usePerpsRuntime';

type ProTab = 'chart' | 'book';

const INTERVAL_LOOKBACK_MS: Record<'15m' | '1h' | '4h' | '1d', number> = {
  '15m': 24 * 60 * 60 * 1000,
  '1h': 48 * 60 * 60 * 1000,
  '4h': 7 * 24 * 60 * 60 * 1000,
  '1d': 30 * 24 * 60 * 60 * 1000
};

function useIsWideSplit(minWidthPx = 560): boolean {
  const [wide, setWide] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(`(min-width: ${minWidthPx}px)`).matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(`(min-width: ${minWidthPx}px)`);
    setWide(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setWide(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [minWidthPx]);

  return wide;
}

export interface PerpsMarketDetailProps {
  coin: string;
}

/**
 * Interactive Perpetuals market screen switching seamlessly between Simple AreaChart and Pro
 * Mode (CandlestickChart + tap-to-fill L2 OrderBook), adapting <560px tabs to >=560px 62/38 split.
 */
export const PerpsMarketDetail: FC<PerpsMarketDetailProps> = ({ coin }) => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const { closeOnly, perpsConfig, infoClient } = usePerpsRuntime();
  const command = useFlowPresentation() === 'command';
  const hideBalances = useHideBalances();

  const acceptedTermsVersion = usePerpsStore(state => state.acceptedTermsVersion);
  const prefsHydrated = usePerpsStore(state => state.prefsHydrated);
  const proMode = usePerpsStore(state => state.proMode);
  const setProMode = usePerpsStore(state => state.setProMode);
  const markets = usePerpsStore(state => state.markets);
  const mids = usePerpsStore(state => state.mids);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);

  const wideSplit = useIsWideSplit(560);
  const [interval, setInterval] = useState<'15m' | '1h' | '4h' | '1d'>('1h');
  const [proTab, setProTab] = useState<ProTab>('chart');
  const [candles, setCandles] = useState<CandleBar[]>([]);
  const [book, setBook] = useState<L2BookSnapshot | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [pendingTradeRoute, setPendingTradeRoute] = useState<string | null>(null);

  const market = useMemo(() => markets.find(m => m.coin === coin), [coin, markets]);
  const livePrice = mids[coin] ?? market?.markPx ?? '0';
  const snapshot = burnerSnapshots[activeBurnerIndex];
  const position = useMemo(() => {
    const item = snapshot?.clearinghouse?.assetPositions.find(p => p.position.coin === coin)?.position;
    const size = Number(item?.szi);
    return Number.isFinite(size) && size !== 0 ? item : undefined;
  }, [coin, snapshot]);

  const entryPx = position ? Number(position.entryPx) : null;
  const liqPx = position?.liquidationPx ? Number(position.liquidationPx) : null;

  useEffect(() => {
    if (!infoClient || !coin) return undefined;
    const controller = new AbortController();
    const endTime = Date.now();
    const startTime = endTime - INTERVAL_LOOKBACK_MS[interval];

    void infoClient
      .fetchCandleSnapshot(coin, interval as CandleInterval, startTime, endTime, controller.signal)
      .then(bars => {
        if (!controller.signal.aborted) setCandles(bars);
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [coin, infoClient, interval]);

  useEffect(() => {
    if (!infoClient || !coin || !proMode) return undefined;
    const controller = new AbortController();

    void infoClient
      .fetchL2Book(coin, undefined, controller.signal)
      .then(nextBook => {
        if (!controller.signal.aborted) setBook(nextBook);
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [coin, infoClient, proMode]);

  const simpleSeries = useMemo(
    () =>
      candles.map(bar => ({
        time: bar.t,
        close: Number(bar.c)
      })),
    [candles]
  );

  const intervalItems = useMemo(
    () => [
      { id: '15m' as const, label: t('perpsInterval15m') },
      { id: '1h' as const, label: t('perpsInterval1h') },
      { id: '4h' as const, label: t('perpsInterval4h') },
      { id: '1d' as const, label: t('perpsInterval1d') }
    ],
    [t]
  );

  const proTabItems = useMemo(
    () => [
      { id: 'chart' as const, label: t('perpsChartTab') },
      { id: 'book' as const, label: t('perpsOrderBookTab') }
    ],
    [t]
  );

  const openInterestUsd = useMemo(() => {
    if (!market) return formatCompactUsd('0');
    return formatCompactUsd(computePerpsOpenInterestUsd(market.openInterest, livePrice));
  }, [livePrice, market]);
  const dayVolumeUsd = useMemo(() => formatCompactUsd(market?.dayNtlVlm ?? '0'), [market]);

  const watchTitle = t('marketsPerpTicker', { coin });
  const watchVenue = t('marketsVenuePerp');
  const watchAction = (
    <WatchlistStarButton
      kind="perps"
      id={coin}
      label={watchTitle}
      snapshot={
        market
          ? buildCanonicalWatchlistSnapshot({
              kind: 'perps',
              market,
              title: watchTitle,
              subtitle: `${t('marketsMaxLeverageBadge', { leverage: market.maxLeverage })} ${watchVenue}`
            })
          : { title: watchTitle, subtitle: watchVenue }
      }
      data-testid="perps-detail-watchlist-btn"
    />
  );
  const headerSlots = useCommandWorkbenchHeaderSlots(null, command ? watchAction : null);

  const change24hPct = market ? resolvePerpsChange24hPct(market) : undefined;
  const change24hText = change24hPct === undefined ? '—' : formatSignedPct(change24hPct);
  const priceDisplay = formatUsdDisplay(livePrice);
  const fundingDisplay = formatPerpsFundingRate(market?.fundingRate ?? '0');

  const requiredTerms = perpsConfig?.termsVersion || 'v1';
  const needsOnboarding = prefsHydrated && !closeOnly && acceptedTermsVersion !== requiredTerms;

  const openGatedTrade = (route: string) => {
    if (needsOnboarding) {
      setPendingTradeRoute(route);
      setOnboardingOpen(true);
      return;
    }
    navigate(route);
  };

  const handleSelectBookPrice = (px: string) => {
    openGatedTrade(
      `/perps/trade/${encodeURIComponent(coin)}?side=long&orderType=limit&price=${encodeURIComponent(px)}`
    );
  };

  const footer = (
    <div className="flex w-full flex-col gap-2">
      <div className="grid grid-cols-2 gap-2">
        <Button
          accent="perps"
          disabled={closeOnly || !market}
          title={t('perpsOpenLongCta', { coin })}
          data-testid="perps-open-long-cta"
          onClick={() => openGatedTrade(`/perps/trade/${encodeURIComponent(coin)}?side=long`)}
        />
        <Button
          variant={ButtonVariant.Secondary}
          disabled={closeOnly || !market}
          title={t('perpsOpenShortCta', { coin })}
          data-testid="perps-open-short-cta"
          onClick={() => openGatedTrade(`/perps/trade/${encodeURIComponent(coin)}?side=short`)}
        />
      </div>
    </div>
  );

  const proToggle = (
    <label className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5">
      <span className="whitespace-nowrap text-caption text-muted">{t('perpsProModeLabel')}</span>
      <Toggle
        checked={proMode}
        onCheckedChange={setProMode}
        accent="perps"
        aria-label={t('perpsProModeLabel')}
        data-testid="perps-market-pro-toggle"
      />
    </label>
  );

  const chartControl = (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <SegmentedControl
          items={intervalItems}
          value={interval}
          onChange={setInterval}
          size="lg"
          accent="perps"
          aria-label={t('perpsIntervalLabel')}
        />
        {(!proMode || wideSplit) && proToggle}
      </div>

      {!proMode ? (
        <div data-testid="perps-simple-chart" className="h-52 w-full rounded-2xl border border-hairline bg-fill p-2">
          {simpleSeries.length === 0 ? (
            <div className="flex h-full items-center justify-center text-body-sm text-muted">
              {t('perpsChartEmpty')}
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={simpleSeries}>
                <defs>
                  <linearGradient id="perpsSimpleChartGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--action-perps)" stopOpacity={0.28} />
                    <stop offset="100%" stopColor="var(--action-perps)" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis dataKey="time" hide />
                <YAxis domain={['auto', 'auto']} hide />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'var(--ds-page)',
                    border: '1px solid var(--ds-hairline)',
                    borderRadius: '12px',
                    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
                    padding: '8px 10px'
                  }}
                  labelStyle={{ color: 'var(--ds-muted)', fontSize: '11px', marginBottom: '2px' }}
                  itemStyle={{ color: 'var(--ds-ink)', fontSize: '13px', fontWeight: 600 }}
                  labelFormatter={label => formatCandleTooltipTime(label as number | string)}
                  formatter={value => [formatUsdDisplay(value as number | string), t('perpsMarkPrice')]}
                />
                <Area
                  type="monotone"
                  dataKey="close"
                  stroke="var(--action-perps)"
                  fill="url(#perpsSimpleChartGrad)"
                  fillOpacity={1}
                  strokeWidth={2}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      ) : (
        <CandlestickChart
          candles={candles}
          entryPx={entryPx}
          liquidationPx={liqPx}
          entryLabel={t('perpsEntryLineLabel')}
          liquidationLabel={t('perpsLiqLineLabel')}
          emptyLabel={t('perpsChartEmpty')}
          loadingLabel={t('perpsChartLoading')}
          height={240}
          data-testid="perps-candlestick-chart"
        />
      )}
    </div>
  );

  const bookView = (
    <OrderBook
      book={book}
      szDecimals={market?.szDecimals ?? 4}
      levelsCount={wideSplit ? 5 : 3}
      priceLabel={t('perpsPriceColumn')}
      sizeLabel={t('perpsSizeColumn')}
      spreadLabel={t('perpsSpreadLabel')}
      emptyLabel={t('perpsOrderBookEmpty')}
      onSelectPrice={handleSelectBookPrice}
      data-testid="perps-order-book"
    />
  );

  const positionBanner = position
    ? (() => {
        const szi = Number(position.szi);
        const isLong = szi > 0;
        const pnl = Number(position.unrealizedPnl);
        const pnlPositive = pnl >= 0;
        const sideLevLabel = `${isLong ? t('perpsLong') : t('perpsShort')} ${position.leverage.value}x`;
        const hiddenAmountText = formatPrivateAmount('', true);
        const valText = hideBalances ? hiddenAmountText : formatUsdDisplay(position.positionValue);
        const pnlText = hideBalances ? hiddenAmountText : formatGroupedSignedUsd(pnl);
        const pnlClass = hideBalances ? 'text-muted' : pnlPositive ? 'text-positive-ink' : 'text-negative-ink';
        return (
          <CardButton
            surface="fill"
            padding="none"
            data-testid="perps-market-open-position-card"
            onClick={() => navigate(`/perps/position/${encodeURIComponent(coin)}`)}
            className="flex min-h-11 w-full items-center justify-between gap-1.5 px-3 py-2.5 text-caption tabular-nums"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="whitespace-nowrap text-muted">{t('perpsPositionTitle', { coin })}</span>
              <Pill size="xs" tone={isLong ? 'positive' : 'negative'} className="shrink-0">
                {sideLevLabel}
              </Pill>
            </div>
            <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold">
              <span className="text-ink">{valText}</span>
              <span className={pnlClass}>{pnlText}</span>
              <Icon name={IconName.ChevronRight} size="xs" className="text-muted" />
            </span>
          </CardButton>
        );
      })()
    : null;

  const summaryCard = (
    <Card surface="fill" padding="tile" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-display text-ink tabular-nums" data-testid="perps-market-price">
          {priceDisplay}
        </div>
        <Pill size="sm" tone={classifyMarketDelta(change24hPct) ?? 'neutral'} className="tabular-nums">
          {change24hText}
        </Pill>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        <MetricCard
          className="px-1.5 py-2"
          valueClassName="text-body-sm font-semibold"
          label={t('perps24hVolume')}
          value={dayVolumeUsd}
        />
        <MetricCard
          className="px-1.5 py-2"
          valueClassName={cn(
            'text-body-sm font-semibold',
            fundingDisplay.tone === 'positive'
              ? 'text-positive-ink'
              : fundingDisplay.tone === 'negative'
                ? 'text-negative-ink'
                : undefined
          )}
          label={t('perpsFundingRate')}
          value={fundingDisplay.label}
        />
        <MetricCard
          className="px-1.5 py-2"
          valueClassName="text-body-sm font-semibold"
          label={t('perpsOpenInterest')}
          value={openInterestUsd}
        />
      </div>
    </Card>
  );

  return (
    <SubPageLayout
      data-testid="perps-market"
      data-coin={coin}
      title={<span className="whitespace-nowrap">{t('perpsMarketTitle', { coin })}</span>}
      commandTitle={t('perpsMarketTitle', { coin })}
      onBack={handleBack}
      footer={footer}
      headerActions={!command ? watchAction : undefined}
    >
      {command && headerSlots.node}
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

      {!proMode ? (
        wideSplit ? (
          <div className="grid grid-cols-[minmax(0,62fr)_minmax(0,38fr)] items-start gap-4">
            <div className="flex min-w-0 flex-col gap-3">
              {chartControl}
              <RelatedMarketsSection kind="perps" id={coin} symbol={coin} className="pt-1" />
            </div>
            <div className="flex min-w-0 flex-col gap-3">
              {positionBanner}
              {summaryCard}
            </div>
          </div>
        ) : (
          <>
            {positionBanner}
            {summaryCard}
            {chartControl}
            <RelatedMarketsSection kind="perps" id={coin} symbol={coin} className="pt-1" />
          </>
        )
      ) : (
        <>
          {positionBanner}
          {summaryCard}
          {wideSplit ? (
            <div data-testid="perps-pro-split" className="grid grid-cols-[minmax(0,62fr)_minmax(0,38fr)] gap-3">
              <div>{chartControl}</div>
              <div>{bookView}</div>
            </div>
          ) : (
            <div data-testid="perps-pro-tabs" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl
                  items={proTabItems}
                  value={proTab}
                  onChange={setProTab}
                  layout="fill"
                  size="lg"
                  accent="perps"
                  aria-label={t('perpsChartTab')}
                />
                {proToggle}
              </div>
              {proTab === 'chart' ? chartControl : bookView}
            </div>
          )}
          <RelatedMarketsSection kind="perps" id={coin} symbol={coin} className="pt-1" />
        </>
      )}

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
              if (pendingTradeRoute) {
                const target = pendingTradeRoute;
                setPendingTradeRoute(null);
                navigate('/markets/perps');
              }
            }}
          />
        </DrawerContent>
      </Drawer>
    </SubPageLayout>
  );
};
