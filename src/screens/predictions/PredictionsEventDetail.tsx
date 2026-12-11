import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { useCommandWorkbenchHeaderSlots, useFlowPresentation } from 'components/flow/FlowPresentation';
import {
  Button,
  ButtonVariant,
  CandlestickChart,
  Card,
  Notice,
  OrderBook,
  Pill,
  SegmentedControl,
  Skeleton
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { parseAlertDeepLink } from 'lib/alerts/deep-link';
import { predictionOddsTargetPercent } from 'lib/alerts/engine';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { buildCanonicalWatchlistSnapshot } from 'lib/markets/selectors';
import { classifyMarketDelta } from 'lib/markets/sparkline';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { computeImpliedScalarValue } from 'lib/predictions/math';
import { usePredictionsStore } from 'lib/predictions/store';
import type { CandleInterval, L2BookSnapshot, PredictionSideIndex } from 'lib/predictions/types';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { HistoryAction, navigate } from 'lib/woozie';
import { formatPredictionThresholdPercent } from 'screens/alerts/alert-formatting';
import { AlertBellButton } from 'screens/alerts/AlertBellButton';
import { QuickAlertDrawer } from 'screens/alerts/QuickAlertDrawer';
import { useAlertLocation } from 'screens/alerts/useAlertLocation';
import { RelatedMarketsSection } from 'screens/markets/RelatedMarketsSection';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';

import { getPredictionCategoryLabel } from './category-label';
import {
  formatCompactVolume,
  formatExpiryCountdown,
  formatOutcomeBookCents,
  formatOutcomeCents,
  formatProbabilityPct,
  formatScalarValue,
  formatSharesCount,
  formatSignedPct
} from './formatters';
import { PredictionsOnboarding } from './PredictionsOnboarding';
import { usePredictionsRuntime } from './usePredictionsRuntime';

type DetailTab = 'book' | 'rules';

const formatHoldingValue = (marketValueUsd: string): string => formatUsdDisplay(marketValueUsd, { rounding: 'down' });

const CANDLE_PRICE_FORMAT = {
  type: 'custom' as const,
  minMove: 0.01,
  formatter: (price: number) => `${Math.round(price * 100)}¢`
};

const INTERVAL_LOOKBACK_MS: Record<'1h' | '4h' | '1d', number> = {
  '1h': 48 * 60 * 60 * 1000,
  '4h': 7 * 24 * 60 * 60 * 1000,
  '1d': 30 * 24 * 60 * 60 * 1000
};

export interface PredictionsEventDetailProps {
  eventId: number;
}

/**
 * Interactive Prediction Event screen with live probability chart, scalar implied-value
 * breakdown, multi-outcome selector, live merged YES/NO L2 OrderBook, resolution rules,
 * and browse-first onboarding upon first trade click.
 */
export const PredictionsEventDetail: FC<PredictionsEventDetailProps> = ({ eventId }) => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'en';
  const handleBack = useBackWithFallback('/markets/predictions');
  const command = useFlowPresentation() === 'command';
  const pageActive = usePageActive();

  const { closeOnly, predictionsConfig, venueClient } = usePredictionsRuntime();

  const markets = usePredictionsStore(s => s.markets);
  const questionGroups = usePredictionsStore(s => s.questionGroups);
  const orderBooks = usePredictionsStore(s => s.orderBooks);
  const applyOrderBook = usePredictionsStore(s => s.applyOrderBook);
  const candlesMap = usePredictionsStore(s => s.candles);
  const applyCandles = usePredictionsStore(s => s.applyCandles);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const feedStale = usePredictionsStore(s => s.feedStale);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);
  const prefsScopeKey = usePredictionsStore(s => s.prefsScopeKey);
  const prefsHydratedScopeKey = usePredictionsStore(s => s.prefsHydratedScopeKey);
  const hideBalances = useHideBalances();

  const [selectedOutcomeId, setSelectedOutcomeId] = useState(eventId);
  const [activeSide, setActiveSide] = useState<PredictionSideIndex>(0);
  const [interval, setInterval] = useState<'1h' | '4h' | '1d'>('1h');
  const [detailTab, setDetailTab] = useState<DetailTab>('book');
  const [pendingTradeRoute, setPendingTradeRoute] = useState<string | null>(null);
  const [alertDrawerOpen, setAlertDrawerOpen] = useState(false);
  const handledDeepLinkRef = useRef<string | null>(null);
  const location = useAlertLocation();

  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const alertScope = buildAlertScopeKey(accountPublicKey, getEffectiveNetworkName());
  const rulesByScope = useAlertsStore(s => s.rulesByScope);
  const markInboxRead = useAlertsStore(s => s.markInboxRead);

  useEffect(() => {
    setSelectedOutcomeId(eventId);
  }, [eventId]);

  const outcome = useMemo(
    () => markets.find(m => m.outcomeId === selectedOutcomeId) ?? markets.find(m => m.outcomeId === eventId),
    [eventId, markets, selectedOutcomeId]
  );

  const siblingGroup = useMemo(() => {
    if (!outcome) return undefined;
    return questionGroups.find(g => g.outcomes.some(o => o.outcomeId === outcome.outcomeId));
  }, [outcome, questionGroups]);

  const currentOutcomeId = outcome?.outcomeId ?? eventId;
  const resolvedOutcomeId = outcome?.outcomeId;
  const candleKey = `${currentOutcomeId}:${activeSide}:${interval}`;
  const candles = candlesMap[candleKey] ?? [];
  const mergedBook = orderBooks[currentOutcomeId];
  const [candlesLoaded, setCandlesLoaded] = useState(candles.length > 0);
  const showChartSkeleton = !candlesLoaded && candles.length === 0;

  // Fetch initial candles + subscribe WS updates while pageActive
  useEffect(() => {
    if (!venueClient || resolvedOutcomeId === undefined || !pageActive) return undefined;
    const controller = new AbortController();
    setCandlesLoaded((usePredictionsStore.getState().candles[candleKey]?.length ?? 0) > 0);
    const endTime = Date.now();
    const startTime = endTime - INTERVAL_LOOKBACK_MS[interval];

    void venueClient
      .fetchOutcomeCandles(
        resolvedOutcomeId,
        activeSide,
        interval as CandleInterval,
        startTime,
        endTime,
        controller.signal
      )
      .then(bars => {
        if (!controller.signal.aborted) applyCandles(candleKey, bars);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setCandlesLoaded(true);
      });

    const ws = venueClient.getWsConnection();
    const unsubCandle = ws.subscribeOutcomeCandles(resolvedOutcomeId, activeSide, interval as CandleInterval, bar => {
      const prev = usePredictionsStore.getState().candles[candleKey] ?? [];
      const filtered = prev.filter(item => item.t !== bar.t);
      filtered.push(bar);
      filtered.sort((a, b) => a.t - b.t);
      applyCandles(candleKey, filtered);
    });

    return () => {
      controller.abort();
      unsubCandle();
    };
  }, [activeSide, applyCandles, candleKey, interval, pageActive, resolvedOutcomeId, venueClient]);

  // Fetch initial merged L2 book + subscribe WS updates while pageActive
  useEffect(() => {
    if (!venueClient || resolvedOutcomeId === undefined || !pageActive) return undefined;
    const controller = new AbortController();

    void venueClient
      .fetchMergedOrderBook(resolvedOutcomeId, controller.signal)
      .then(book => {
        if (!controller.signal.aborted) applyOrderBook(book);
      })
      .catch(() => undefined);

    const ws = venueClient.getWsConnection();
    const unsubBook = ws.subscribeOutcomeBook(resolvedOutcomeId, book => {
      applyOrderBook(book);
    });

    return () => {
      controller.abort();
      unsubBook();
    };
  }, [applyOrderBook, pageActive, resolvedOutcomeId, venueClient]);

  const l2Snapshot = useMemo<L2BookSnapshot | null>(() => {
    if (!mergedBook || !outcome) return null;
    return {
      coin: outcome.sideSpecs[activeSide]?.coin ?? mergedBook.yesCoin,
      time: mergedBook.time,
      levels: activeSide === 0 ? [mergedBook.yesBids, mergedBook.yesAsks] : [mergedBook.noBids, mergedBook.noAsks]
    };
  }, [activeSide, mergedBook, outcome]);

  const activeHoldings = useMemo(() => {
    const snap = burnerSnapshots[activeBurnerIndex];
    if (!snap) return [];
    return snap.holdings.filter(h => h.outcomeId === currentOutcomeId && Number(h.shares) > 0);
  }, [activeBurnerIndex, burnerSnapshots, currentOutcomeId]);

  const prefsHydrated = prefsScopeKey !== null && prefsHydratedScopeKey === prefsScopeKey;
  const termsVersion = predictionsConfig?.termsVersion || 'v1';
  const needsOnboarding = prefsHydrated && !closeOnly && acceptedTermsVersion !== termsVersion;

  const goTrade = (side: PredictionSideIndex, pricePx?: string) => {
    if (closeOnly || !outcome || outcome.settled) return;
    const query = new URLSearchParams({ side: String(side), action: 'buy' });
    if (pricePx) query.set('px', pricePx);
    const route = `/predictions/trade/${outcome.outcomeId}?${query.toString()}`;
    if (needsOnboarding) {
      setPendingTradeRoute(route);
      return;
    }
    navigate(route);
  };

  const yesPriceStr = outcome?.yesPx ?? '0.5';
  const noPriceStr = outcome?.noPx ?? '0.5';
  const displayedPxStr = activeSide === 0 ? yesPriceStr : noPriceStr;

  const activeOutcomeRules = useMemo(
    () =>
      (rulesByScope[alertScope] ?? []).filter(
        r =>
          r.status === 'active' &&
          r.kind === 'prediction_odds_target' &&
          r.params.outcomeId === currentOutcomeId &&
          r.params.side === activeSide
      ),
    [activeSide, alertScope, currentOutcomeId, rulesByScope]
  );

  const predictionAlertLines = useMemo(
    () =>
      activeOutcomeRules.flatMap(r => {
        if (r.kind !== 'prediction_odds_target') return [];
        const target = predictionOddsTargetPercent(r.params.targetProbability);
        if (target === undefined) return [];
        const arrow = r.params.direction === 'above' ? '↑' : '↓';
        return [{ id: r.id, price: target / 100, label: `${arrow} ${formatPredictionThresholdPercent(target)}` }];
      }),
    [activeOutcomeRules]
  );

  useEffect(() => {
    if (!pageActive) return;
    const rawRoute = `${location.pathname}${location.search ?? ''}`;
    const parsed = parseAlertDeepLink(rawRoute);
    if (parsed.alertId) {
      markInboxRead(alertScope, parsed.alertId);
    }
    if (handledDeepLinkRef.current === rawRoute || (!parsed.action && !parsed.side)) return;
    const pathOutcomeId = /^\/predictions\/event\/(\d+)$/.exec(parsed.pathname)?.[1];
    const linkedOutcome = markets.find(market => market.outcomeId === Number(pathOutcomeId));
    if (!linkedOutcome) return;
    handledDeepLinkRef.current = rawRoute;
    setSelectedOutcomeId(linkedOutcome.outcomeId);

    const resolvedSide: PredictionSideIndex = parsed.side === '1' ? 1 : parsed.side === '0' ? 0 : activeSide;
    if (parsed.side === '0' || parsed.side === '1') {
      setActiveSide(resolvedSide);
    }

    if (parsed.action === 'trade' && !closeOnly && !linkedOutcome.settled) {
      const source = parsed.side ? `${parsed.pathname}?side=${parsed.side}` : parsed.pathname;
      navigate(source, HistoryAction.Replace);
      const query = new URLSearchParams({ side: String(resolvedSide), action: 'buy' });
      const route = `/predictions/trade/${linkedOutcome.outcomeId}?${query.toString()}`;
      if (needsOnboarding && termsVersion) {
        setPendingTradeRoute(route);
      } else {
        navigate(route);
      }
    }
  }, [
    activeSide,
    alertScope,
    closeOnly,
    location.pathname,
    location.search,
    markInboxRead,
    markets,
    needsOnboarding,
    pageActive,
    termsVersion
  ]);

  const impliedScalar = outcome?.scalarBounds?.isScalar
    ? computeImpliedScalarValue(Number(outcome.yesPx), outcome.scalarBounds.low, outcome.scalarBounds.high)
    : null;
  const scalarRangeSpan =
    outcome?.scalarBounds?.isScalar && outcome.scalarBounds.high > outcome.scalarBounds.low
      ? Math.min(100, Math.max(0, Number(outcome.yesPx) * 100))
      : 50;

  const intervalItems = useMemo(
    () => [
      { id: '1h' as const, label: '1H' },
      { id: '4h' as const, label: '4H' },
      { id: '1d' as const, label: '1D' }
    ],
    []
  );

  const tabItems = useMemo(
    () => [
      { id: 'book' as const, label: t('predictionsOrderBookTab') },
      { id: 'rules' as const, label: t('predictionsRulesTab') }
    ],
    [t]
  );

  const headerWatchAction = (
    <div className="flex items-center gap-1.5 shrink-0">
      <AlertBellButton
        activeRuleCount={activeOutcomeRules.length}
        onClick={() => setAlertDrawerOpen(true)}
        testId="predictions-detail-alert-bell"
      />
      <WatchlistStarButton
        kind="predictions"
        id={String(currentOutcomeId)}
        label={outcome?.shortLabel || outcome?.title || t('predictionsEventDetailTitle')}
        snapshot={
          outcome
            ? buildCanonicalWatchlistSnapshot({
                kind: 'predictions',
                market: outcome,
                venueLabel: t('marketsVenuePredict')
              })
            : undefined
        }
        data-testid="predictions-detail-watchlist-btn"
      />
    </div>
  );
  const headerSlots = useCommandWorkbenchHeaderSlots(null, command ? headerWatchAction : null);

  if (!outcome) {
    return (
      <SubPageLayout
        data-testid="predictions-event-detail"
        title={t('predictionsEventDetailTitle')}
        commandTitle={t('predictionsEventDetailTitle')}
        onBack={handleBack}
      >
        <Card surface="fill" className="p-6 text-center text-body-sm text-muted">
          {t('predictionsOutcomeNotFound')}
        </Card>
      </SubPageLayout>
    );
  }

  const expiry = outcome.settled ? t('predictionsSettledBadge') : formatExpiryCountdown(outcome.closeTime);
  const displayedChange24h = activeSide === 1 ? -outcome.change24hPct : outcome.change24hPct;

  const footer =
    closeOnly || outcome.settled ? (
      activeHoldings[0] ? (
        <Button
          variant={ButtonVariant.Secondary}
          size="lg"
          title={t('predictionsManagePosition')}
          onClick={() => navigate(`/predictions/position/${activeHoldings[0]!.encoding}`)}
        />
      ) : (
        <Button
          variant={ButtonVariant.Secondary}
          size="lg"
          title={t('predictionsWithdraw')}
          onClick={() => navigate('/predictions/withdraw')}
        />
      )
    ) : (
      <div className="grid w-full grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="predictions-detail-buy-yes"
          onClick={() => goTrade(0)}
          className="flex h-12 items-center justify-center gap-1.5 rounded-full bg-predictions-yes-bg px-4 text-cta font-semibold text-predictions-yes-on transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
        >
          <span className="truncate">{`${t('predictionsBuy')} ${outcome.sideSpecs[0]?.shortLabel || t('predictionsYes')}`}</span>
          <span className="tabular-nums">{formatOutcomeCents(yesPriceStr, locale)}</span>
        </button>
        <button
          type="button"
          data-testid="predictions-detail-buy-no"
          onClick={() => goTrade(1)}
          className="flex h-12 items-center justify-center gap-1.5 rounded-full bg-predictions-no-bg px-4 text-cta font-semibold text-predictions-no-on transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
        >
          <span className="truncate">{`${t('predictionsBuy')} ${outcome.sideSpecs[1]?.shortLabel || t('predictionsNo')}`}</span>
          <span className="tabular-nums">{formatOutcomeCents(noPriceStr, locale)}</span>
        </button>
      </div>
    );

  const shortTitle = outcome.shortLabel?.trim();
  const headerTitle = shortTitle && shortTitle !== outcome.title.trim() ? shortTitle : t('predictionsEventDetailTitle');

  return (
    <SubPageLayout
      data-testid="predictions-event-detail"
      title={headerTitle}
      commandTitle={headerTitle}
      onBack={handleBack}
      headerActions={!command ? headerWatchAction : undefined}
      footer={footer}
    >
      {command && headerSlots.node}
      {closeOnly && (
        <Notice tone="warning" title={t('predictionsCloseOnlyBannerTitle')}>
          {t('predictionsCloseOnlyBannerBody')}
        </Notice>
      )}

      {feedStale && (
        <Notice tone="warning" data-testid="predictions-stale-feed-banner" title={t('predictionsFeedStaleTitle')}>
          {t('predictionsFeedStaleBody')}
        </Notice>
      )}

      {/* Event Hero */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-badge text-muted">
            <Pill size="tag" tone="neutral">
              {getPredictionCategoryLabel(outcome.category, t)}
            </Pill>
            <span className="tabular-nums">{`${t('predictionsVolume24h')} ${formatCompactVolume(outcome.dayNtlVlm)}`}</span>
            {expiry && (
              <>
                <span aria-hidden="true">·</span>
                <span>{expiry}</span>
              </>
            )}
          </div>
        </div>

        <h1 className="text-title-section font-bold text-ink">{outcome.title}</h1>

        <div className="flex items-baseline justify-between gap-3">
          {outcome.scalarBounds?.isScalar && impliedScalar !== null ? (
            <div className="flex items-baseline gap-2">
              <span
                data-testid="predictions-detail-probability"
                className="text-display font-bold text-ink tabular-nums"
              >
                {formatScalarValue(impliedScalar, outcome.scalarBounds.unit)}
              </span>
              <span className="text-caption text-muted">{t('predictionsImpliedValue')}</span>
            </div>
          ) : (
            <div className="flex items-baseline gap-2">
              <span
                data-testid="predictions-detail-probability"
                className="text-display font-bold text-ink tabular-nums"
              >
                {formatProbabilityPct(displayedPxStr)}
              </span>
              <span className="text-caption text-muted">
                {activeSide === 0 ? outcome.sideSpecs[0]?.shortLabel : outcome.sideSpecs[1]?.shortLabel}
              </span>
            </div>
          )}
          <Pill size="sm" tone={classifyMarketDelta(displayedChange24h) ?? 'neutral'} className="tabular-nums">
            {formatSignedPct(displayedChange24h)}
          </Pill>
        </div>

        {outcome.scalarBounds?.isScalar && impliedScalar !== null && (
          <Card
            surface="fill"
            padding="none"
            data-testid="predictions-scalar-implied-card"
            className="flex flex-col gap-2 border border-hairline p-3.5"
          >
            <div className="text-caption text-muted tabular-nums">
              {t('predictionsScalarRangeSubtitle', {
                low: formatScalarValue(outcome.scalarBounds.low, outcome.scalarBounds.unit),
                high: formatScalarValue(outcome.scalarBounds.high, outcome.scalarBounds.unit),
                pct: formatProbabilityPct(outcome.yesPx)
              })}
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-fill-pressed">
              <div
                className="h-full rounded-full bg-accent-predictions transition-[width]"
                style={{ width: `${scalarRangeSpan}%` }}
              />
            </div>
            <div className="flex justify-between text-badge text-muted tabular-nums">
              <span>{formatScalarValue(outcome.scalarBounds.low, outcome.scalarBounds.unit)}</span>
              <span>{formatScalarValue(outcome.scalarBounds.high, outcome.scalarBounds.unit)}</span>
            </div>
          </Card>
        )}
      </div>

      {/* Live Position Banner */}
      {activeHoldings.length > 0 && (
        <div className="flex flex-col gap-2">
          {activeHoldings.map(h => {
            const marketValueText = formatHoldingValue(h.marketValueUsd);
            return (
              <button
                key={h.encoding}
                type="button"
                onClick={() => navigate(`/predictions/position/${h.encoding}`)}
                className="flex items-center justify-between gap-3 rounded-2xl border border-accent-predictions bg-accent-predictions-tint p-3.5 text-left transition-[background-color] hover:bg-fill-pressed"
              >
                <div className="min-w-0">
                  <div className="text-row-title font-semibold text-accent-predictions-ink">
                    {t('predictionsHoldingBannerTitle', {
                      shares: formatPrivateAmount(formatSharesCount(h.shares), hideBalances),
                      side: h.side === 0 ? outcome.sideSpecs[0]?.shortLabel : outcome.sideSpecs[1]?.shortLabel
                    })}
                  </div>
                  <div className="text-caption text-muted tabular-nums">
                    {`${formatPrivateAmount(marketValueText, hideBalances)} · ${formatOutcomeCents(h.markPx, locale)}`}
                  </div>
                </div>
                <Icon name={IconName.ChevronRight} size="sm" className="shrink-0 text-accent-predictions-ink" />
              </button>
            );
          })}
        </div>
      )}

      <div className={cn(command && 'grid grid-cols-[minmax(0,62fr)_minmax(0,38fr)] items-start gap-4')}>
        <div className="flex min-w-0 flex-col gap-4">
          {/* Probability Chart */}
          <Card surface="fill" padding="none" className="flex flex-col gap-2 border border-hairline p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-pressed={activeSide === 0}
                  onClick={() => setActiveSide(0)}
                  className="-my-1.5 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
                >
                  <Pill size="md" tone={activeSide === 0 ? 'selected' : 'page'} accent="predictions">
                    {outcome.sideSpecs[0]?.shortLabel || t('predictionsYes')}
                  </Pill>
                </button>
                <button
                  type="button"
                  aria-pressed={activeSide === 1}
                  onClick={() => setActiveSide(1)}
                  className="-my-1.5 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
                >
                  <Pill size="md" tone={activeSide === 1 ? 'selected' : 'page'} accent="predictions">
                    {outcome.sideSpecs[1]?.shortLabel || t('predictionsNo')}
                  </Pill>
                </button>
              </div>
              <SegmentedControl
                items={intervalItems}
                value={interval}
                onChange={setInterval}
                size="lg"
                accent="predictions"
                layout="scroll"
              />
            </div>

            {outcome.scalarBounds?.isScalar && (
              <div className="text-badge text-muted tabular-nums">
                {t('predictionsScalarChartUnitHint', {
                  low: formatScalarValue(outcome.scalarBounds.low, outcome.scalarBounds.unit),
                  high: formatScalarValue(outcome.scalarBounds.high, outcome.scalarBounds.unit)
                })}
              </div>
            )}

            {showChartSkeleton ? (
              <Skeleton
                className={
                  command
                    ? 'h-[210px] w-full rounded-xl'
                    : outcome.scalarBounds?.isScalar
                      ? 'h-[148px] w-full rounded-xl'
                      : 'h-[184px] w-full rounded-xl'
                }
              />
            ) : (
              <CandlestickChart
                candles={candles}
                seriesKey={candleKey}
                alertLines={predictionAlertLines}
                height={command ? 210 : outcome.scalarBounds?.isScalar ? 148 : 184}
                priceFormat={CANDLE_PRICE_FORMAT}
                emptyLabel={t('predictionsChartEmpty')}
                emptyMessage={t('predictionsChartInsufficientHistory')}
                loadingLabel={t('predictionsChartLoading')}
                data-testid="predictions-candlestick-chart"
              />
            )}
          </Card>

          {/* Multi-Outcome Breakdown when group has sibling contracts */}
          {siblingGroup && siblingGroup.outcomes.length > 1 && (
            <section className="flex flex-col gap-2">
              <div className="text-title-section font-bold text-ink">{t('predictionsAllOutcomes')}</div>
              <div className="flex flex-col gap-1.5">
                {siblingGroup.outcomes.map(item => {
                  const selected = item.outcomeId === outcome.outcomeId;
                  return (
                    <button
                      key={item.outcomeId}
                      type="button"
                      onClick={() => setSelectedOutcomeId(item.outcomeId)}
                      className={cn(
                        'flex items-center justify-between gap-2 rounded-2xl border p-3 text-left transition-[background-color,border-color]',
                        selected
                          ? 'border-accent-predictions bg-accent-predictions-tint'
                          : 'border-hairline bg-fill hover:bg-fill-pressed'
                      )}
                    >
                      <span className="truncate text-row-title font-semibold text-ink">
                        {item.shortLabel || item.title}
                      </span>
                      <span className="shrink-0 text-value font-bold text-ink tabular-nums">
                        {formatProbabilityPct(item.yesPx)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        {/* Order Book & Rules Tabs */}
        <section className="flex min-w-0 flex-col gap-2">
          <SegmentedControl
            items={tabItems}
            value={detailTab}
            onChange={setDetailTab}
            layout="fill"
            size="lg"
            accent="predictions"
          />

          {detailTab === 'book' ? (
            <OrderBook
              book={l2Snapshot}
              szDecimals={0}
              levelsCount={command ? 5 : 3}
              priceLabel={t('predictionsBookPrice')}
              sizeLabel={t('predictionsBookShares')}
              spreadLabel={t('predictionsBookSpread')}
              emptyLabel={t('predictionsBookEmpty')}
              formatPrice={px => formatOutcomeBookCents(px, locale)}
              formatSpread={spread => formatOutcomeBookCents(spread, locale)}
              onSelectPrice={closeOnly ? undefined : px => goTrade(activeSide, px)}
              data-testid="predictions-order-book"
            />
          ) : (
            <Card surface="fill" className="flex flex-col gap-2 border border-hairline p-4">
              <div className="text-row-title font-bold text-ink">{t('predictionsResolutionRulesTitle')}</div>
              <p className="text-body-sm text-muted">
                {outcome.description || t('predictionsDefaultResolutionDescription')}
              </p>
              {outcome.scalarBounds?.isScalar && (
                <p className="text-caption text-muted">
                  {t('predictionsScalarFormulaNote', {
                    low: formatScalarValue(outcome.scalarBounds.low, outcome.scalarBounds.unit),
                    high: formatScalarValue(outcome.scalarBounds.high, outcome.scalarBounds.unit)
                  })}
                </p>
              )}
              <p className="text-caption text-muted">{t('predictionsVenueDisclosureNote')}</p>
            </Card>
          )}
        </section>
      </div>

      <RelatedMarketsSection kind="predictions" id={String(outcome.outcomeId)} title={outcome.title} className="pt-1" />

      {termsVersion && (
        <PredictionsOnboarding
          open={pendingTradeRoute !== null}
          onOpenChange={open => {
            if (!open) setPendingTradeRoute(null);
          }}
          termsVersion={termsVersion}
          onAccepted={() => {
            if (pendingTradeRoute) navigate(pendingTradeRoute);
          }}
        />
      )}

      <QuickAlertDrawer
        open={alertDrawerOpen}
        onOpenChange={setAlertDrawerOpen}
        target={{
          kind: 'prediction',
          outcomeId: outcome.outcomeId,
          eventId: outcome.outcomeId,
          title: outcome.title,
          side: activeSide,
          sideLabel:
            activeSide === 0
              ? outcome.sideSpecs[0]?.shortLabel || t('predictionsYes')
              : outcome.sideSpecs[1]?.shortLabel || t('predictionsNo'),
          currentProbability: Number.isFinite(Number(displayedPxStr)) ? Number(displayedPxStr) : undefined
        }}
      />
    </SubPageLayout>
  );
};
