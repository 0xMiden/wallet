import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import {
  Button,
  ButtonVariant,
  Card,
  ErrorLine,
  Notice,
  Pill,
  SearchInput,
  Skeleton,
  TabHeaderAction,
  TabRootHeader
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { buildCanonicalWatchlistSnapshot } from 'lib/markets/selectors';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { classifyPredictionsError } from 'lib/predictions/errors';
import { computeImpliedScalarValue } from 'lib/predictions/math';
import { computePredictionBurnerEquityUsd, usePredictionsStore } from 'lib/predictions/store';
import type { PredictionCategory, PredictionOutcomeMarket, PredictionQuestionGroup } from 'lib/predictions/types';
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { beginFlow, type FlowHandle } from 'lib/telemetry';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { WatchlistStarButton } from 'screens/markets/WatchlistStarButton';
import { truncateAddress } from 'utils/string';

import { getPredictionCategoryLabel } from './category-label';
import {
  formatCompactVolume,
  formatExpiryCountdown,
  formatOutcomeCents,
  formatProbabilityPct,
  formatScalarValue,
  formatSharesCount,
  formatSignedUsd
} from './formatters';
import { PredictionsOnboarding } from './PredictionsOnboarding';
import { PredictionsTradingAddressSwitcher } from './PredictionsTradingAddressSwitcher';
import { usePredictionsRuntime } from './usePredictionsRuntime';

type CategoryFilter = 'all' | PredictionCategory | 'watchlist';
type MarketSort = 'volume' | 'ending';

const USD_ROUNDING_DOWN = { rounding: 'down' } as const;
const PREDICTIONS_YES_PILL_CLASS = 'bg-predictions-yes-bg text-predictions-yes-on';
const PREDICTIONS_NO_PILL_CLASS = 'bg-predictions-no-bg text-predictions-no-on';
const PNL_POSITIVE_CLASS = 'text-positive-tint-ink';
const PNL_NEGATIVE_CLASS = 'text-negative-tint-ink';
const PNL_MUTED_CLASS = 'text-muted';

export interface PredictionsRootProps {
  embedded?: boolean;
}

/**
 * Main Prediction Markets discovery & portfolio screen featuring category pills,
 * binary/multi-outcome/scalar cards with single-tap Yes/No buttons (zero nested buttons),
 * active/settled positions, Close-Only Safe Mode, and burner address switcher.
 */
export const PredictionsRoot: FC<PredictionsRootProps> = ({ embedded = false }) => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'en';
  const handleBack = useBackWithFallback('/');
  const command = useFlowPresentation() === 'command';
  const hideBalances = useHideBalances();

  const runtime = usePredictionsRuntime();
  const {
    closeOnly,
    predictionsConfig,
    accountPublicKey,
    venueClient,
    marketsLoading,
    marketsError,
    refreshMarkets,
    refreshSnapshot
  } = runtime;

  const loaded = usePredictionsStore(s => s.loaded);
  const prefsScopeKey = usePredictionsStore(s => s.prefsScopeKey);
  const prefsHydratedScopeKey = usePredictionsStore(s => s.prefsHydratedScopeKey);
  const hasAnyExposure = usePredictionsStore(s => s.hasAnyExposure);
  const hasRestoredBurners = usePredictionsStore(s => s.hasRestoredBurners);
  const burnerLoadError = usePredictionsStore(s => s.burnerLoadError);
  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const markets = usePredictionsStore(s => s.markets);
  const questionGroups = usePredictionsStore(s => s.questionGroups);
  const settledOutcomes = usePredictionsStore(s => s.settledOutcomes);
  const watchlistItems = useMarketsWatchlistStore(s => s.items);
  const hydrateWatchlist = useMarketsWatchlistStore(s => s.hydrate);
  const watchlist = useMemo(
    () =>
      watchlistItems
        .filter(item => item.kind === 'predictions')
        .map(item => Number(item.id))
        .filter(n => Number.isFinite(n)),
    [watchlistItems]
  );
  const feedStale = usePredictionsStore(s => s.feedStale);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);

  useEffect(() => {
    void hydrateWatchlist({ accountPublicKey, networkScope: getEffectiveNetworkName() });
  }, [accountPublicKey, hydrateWatchlist]);

  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [sortBy, setSortBy] = useState<MarketSort>('volume');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [positionsExpandedMobile, setPositionsExpandedMobile] = useState(false);
  const [cancelingOids, setCancelingOids] = useState<ReadonlySet<number>>(() => new Set());
  const [cancelOrderError, setCancelOrderError] = useState<string | null>(null);
  const cancelingOidsRef = useRef(new Set<number>());
  const mountedRef = useRef(true);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCancelOrderError(null);
  }, [accountPublicKey, activeBurnerIndex]);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const pendingActionRouteRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<FlowHandle | null>(null);

  useEffect(() => {
    flowRef.current = beginFlow('predictions');
    return () => {
      flowRef.current?.complete();
    };
  }, []);

  useEffect(() => {
    const onReset = () => {
      setSearch('');
      setCategory('all');
      setSortBy('volume');
      scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    };
    window.addEventListener('markets-tab-reset', onReset);
    return () => window.removeEventListener('markets-tab-reset', onReset);
  }, []);

  const prefsHydrated = prefsScopeKey !== null && prefsHydratedScopeKey === prefsScopeKey;
  const termsVersion = predictionsConfig?.termsVersion || 'v1';
  const needsOnboarding = prefsHydrated && !closeOnly && acceptedTermsVersion !== termsVersion;
  const showEnableBanner =
    prefsHydrated && needsOnboarding && burners.length === 0 && !hasAnyExposure && !hasRestoredBurners;

  const openGatedRoute = (path: string) => {
    if (needsOnboarding && termsVersion) {
      pendingActionRouteRef.current = path;
      setOnboardingOpen(true);
      return;
    }
    navigate(path);
  };

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const snapshot = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const snapshotReady = loaded && (burners.length === 0 || snapshot !== undefined);
  const holdings = snapshot?.holdings ?? [];
  const openOrders = snapshot?.openOrders ?? [];
  const spotUsdcAvailableUsd = snapshot ? Number(snapshot.spotUsdcAvailableUsd ?? snapshot.spotUsdcUsd) : 0;
  const totalEquityUsd = snapshot ? computePredictionBurnerEquityUsd(snapshot) : 0;

  const marketById = useMemo(() => new Map(markets.map(m => [m.outcomeId, m])), [markets]);

  // Fall back to 1-outcome synthetic groups when venueClient returned outcomes without questionGroups
  const displayGroups = useMemo<PredictionQuestionGroup[]>(() => {
    if (questionGroups.length > 0) return questionGroups;
    return markets.map(m => ({
      groupKey: `outcome:${m.outcomeId}`,
      questionId: m.questionId,
      title: m.title,
      category: m.category,
      outcomes: [m],
      totalDayNtlVlm: Number(m.dayNtlVlm) || 0,
      settled: m.settled
    }));
  }, [markets, questionGroups]);

  const categoryItems = useMemo(
    () => [
      { id: 'all' as const, label: t('predictionsCategoryAll'), 'data-testid': 'predictions-cat-all' },
      { id: 'crypto' as const, label: t('predictionsCategoryCrypto'), 'data-testid': 'predictions-cat-crypto' },
      { id: 'macro' as const, label: t('predictionsCategoryMacro'), 'data-testid': 'predictions-cat-macro' },
      { id: 'sports' as const, label: t('predictionsCategorySports'), 'data-testid': 'predictions-cat-sports' },
      { id: 'other' as const, label: t('predictionsCategoryOther'), 'data-testid': 'predictions-cat-other' },
      { id: 'watchlist' as const, label: t('predictionsCategoryWatchlist'), 'data-testid': 'predictions-cat-watchlist' }
    ],
    [t]
  );

  const filteredGroups = useMemo(() => {
    const query = search.trim().toLowerCase();
    const watchSet = new Set(watchlist);

    const list = displayGroups.filter(group => {
      if (category === 'watchlist') {
        if (!group.outcomes.some(o => watchSet.has(o.outcomeId))) return false;
      } else if (category !== 'all' && group.category !== category) {
        return false;
      }

      if (!query) return true;
      if (group.title.toLowerCase().includes(query)) return true;
      return group.outcomes.some(
        o => o.title.toLowerCase().includes(query) || o.shortLabel.toLowerCase().includes(query)
      );
    });

    const sorted = [...list];
    if (sortBy === 'ending') {
      sorted.sort((a, b) => {
        const aClose = Math.min(...a.outcomes.map(o => o.closeTime ?? Number.MAX_SAFE_INTEGER));
        const bClose = Math.min(...b.outcomes.map(o => o.closeTime ?? Number.MAX_SAFE_INTEGER));
        return aClose - bClose;
      });
    } else {
      sorted.sort((a, b) => b.totalDayNtlVlm - a.totalDayNtlVlm);
    }
    return sorted;
  }, [category, displayGroups, search, sortBy, watchlist]);

  const handleCancelOrder = async (coin: string, oid: number) => {
    if (!venueClient || !activeBurner || !accountPublicKey || cancelingOidsRef.current.has(oid)) return;
    const parsed = parseOutcomeCoin(coin);
    if (!parsed) return;
    const capturedAccountKey = accountPublicKey;
    cancelingOidsRef.current.add(oid);
    setCancelingOids(prev => {
      const next = new Set(prev);
      next.add(oid);
      return next;
    });
    setCancelOrderError(null);
    try {
      await venueClient.cancelOrders({
        accountPublicKey: capturedAccountKey,
        burnerIndex: activeBurner.index,
        burnerAddress: activeBurner.address,
        cancels: [{ outcomeId: parsed.outcomeId, side: parsed.side, oid }]
      });
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      await refreshSnapshot(activeBurner.index, undefined, { force: true }).catch(() => undefined);
    } catch (err) {
      if (mountedRef.current && accountPublicKeyRef.current === capturedAccountKey) {
        const classified = classifyPredictionsError(err, 'predictionsCancelOrderFailed');
        setCancelOrderError(t(classified.userErrorId));
      }
    } finally {
      cancelingOidsRef.current.delete(oid);
      if (mountedRef.current) {
        setCancelingOids(prev => {
          const next = new Set(prev);
          next.delete(oid);
          return next;
        });
      }
    }
  };

  const toolbarActions = (
    <div className="flex items-center gap-1.5">
      {command || embedded ? (
        <button
          type="button"
          aria-label={t('predictionsHistoryTitle')}
          data-testid="predictions-history-btn"
          onClick={() => navigate('/predictions/history')}
          className="flex size-11 items-center justify-center rounded-full border border-hairline bg-page text-ink transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
        >
          <Icon name={IconName.Time} size="md" />
        </button>
      ) : (
        <TabHeaderAction
          label={t('predictionsHistoryTitle')}
          icon={IconName.Time}
          onClick={() => navigate('/predictions/history')}
          data-testid="predictions-history-btn"
        />
      )}
    </div>
  );

  const renderBinaryCard = (outcome: PredictionOutcomeMarket) => {
    const yesPct = Math.round(Math.min(100, Math.max(0, Number(outcome.yesPx) * 100)));
    const expiry = outcome.settled ? t('predictionsSettledBadge') : formatExpiryCountdown(outcome.closeTime);
    const impliedScalar = outcome.scalarBounds?.isScalar
      ? computeImpliedScalarValue(Number(outcome.yesPx), outcome.scalarBounds.low, outcome.scalarBounds.high)
      : null;

    return (
      <div
        key={`outcome-${outcome.outcomeId}`}
        data-testid={`predictions-market-card-${outcome.outcomeId}`}
        className="flex h-full flex-col gap-2 rounded-2xl border border-hairline bg-fill p-3 transition-[border-color] [@media(hover:hover)]:hover:border-rule-strong"
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={() => navigate(`/predictions/event/${outcome.outcomeId}`)}
            className="flex min-w-0 flex-1 flex-col gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
          >
            <div className="flex flex-wrap items-center gap-1.5 text-badge text-muted">
              <Pill size="tag" tone="page">
                {getPredictionCategoryLabel(outcome.category, t)}
              </Pill>
              <span className="tabular-nums">{formatCompactVolume(outcome.dayNtlVlm)}</span>
              {expiry && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{expiry}</span>
                </>
              )}
            </div>
            <div className="text-row-title font-bold text-ink">{outcome.title}</div>
          </button>

          <WatchlistStarButton
            kind="predictions"
            id={String(outcome.outcomeId)}
            label={outcome.shortLabel || outcome.title}
            snapshot={buildCanonicalWatchlistSnapshot({
              kind: 'predictions',
              market: outcome,
              venueLabel: t('marketsVenuePredict')
            })}
            data-testid={`predictions-watchlist-toggle-${outcome.outcomeId}`}
            className="-mr-1.5 -my-1.5"
          />
        </div>

        {outcome.scalarBounds?.isScalar && impliedScalar !== null ? (
          <div className="flex items-center justify-between rounded-xl bg-page px-3 py-2">
            <span className="text-caption text-muted">{t('predictionsImpliedValue')}</span>
            <div className="flex items-baseline gap-2 tabular-nums">
              <span className="text-value font-bold text-ink">
                {formatScalarValue(impliedScalar, outcome.scalarBounds.unit)}
              </span>
              <span className="text-badge text-muted">
                {`${formatScalarValue(outcome.scalarBounds.low, outcome.scalarBounds.unit)}–${formatScalarValue(outcome.scalarBounds.high, outcome.scalarBounds.unit)}`}
              </span>
            </div>
          </div>
        ) : (
          <div className="my-auto flex items-center gap-2">
            <div className="h-2 flex-1 overflow-hidden rounded-full bg-fill-pressed">
              <div
                className="h-full rounded-full bg-predictions-yes-bg transition-[width]"
                style={{ width: `${yesPct}%` }}
              />
            </div>
            <span className="shrink-0 text-value font-bold text-ink tabular-nums">
              {formatProbabilityPct(outcome.yesPx)}
            </span>
          </div>
        )}

        <div className="mt-auto grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={outcome.settled}
            data-testid={`predictions-quick-yes-${outcome.outcomeId}`}
            onClick={() =>
              closeOnly
                ? navigate(`/predictions/event/${outcome.outcomeId}`)
                : openGatedRoute(`/predictions/trade/${outcome.outcomeId}?side=0&action=buy`)
            }
            className={cn(
              'flex min-h-11 items-center justify-between rounded-xl px-3 py-2 text-body-sm font-semibold transition-opacity hover:opacity-90 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
              closeOnly ? 'border border-hairline bg-page text-ink' : 'bg-predictions-yes-bg text-predictions-yes-on'
            )}
          >
            <span className="truncate">{outcome.sideSpecs[0]?.shortLabel || t('predictionsYes')}</span>
            <span className="tabular-nums">{formatOutcomeCents(outcome.yesPx, locale)}</span>
          </button>

          <button
            type="button"
            disabled={outcome.settled}
            data-testid={`predictions-quick-no-${outcome.outcomeId}`}
            onClick={() =>
              closeOnly
                ? navigate(`/predictions/event/${outcome.outcomeId}`)
                : openGatedRoute(`/predictions/trade/${outcome.outcomeId}?side=1&action=buy`)
            }
            className={cn(
              'flex min-h-11 items-center justify-between rounded-xl px-3 py-2 text-body-sm font-semibold transition-opacity hover:opacity-90 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
              closeOnly ? 'border border-hairline bg-page text-ink' : 'bg-predictions-no-bg text-predictions-no-on'
            )}
          >
            <span className="truncate">{outcome.sideSpecs[1]?.shortLabel || t('predictionsNo')}</span>
            <span className="tabular-nums">{formatOutcomeCents(outcome.noPx, locale)}</span>
          </button>
        </div>
      </div>
    );
  };

  const renderGroupCard = (group: PredictionQuestionGroup) => {
    const primary = group.outcomes[0];
    if (!primary) return null;
    if (group.outcomes.length === 1) {
      return renderBinaryCard(primary);
    }
    const topOutcomes = [...group.outcomes].sort((a, b) => Number(b.yesPx) - Number(a.yesPx)).slice(0, 3);
    const remainingCount = group.outcomes.length - topOutcomes.length;

    return (
      <div
        key={group.groupKey}
        data-testid={`predictions-group-card-${primary.outcomeId}`}
        className="flex h-full flex-col gap-2 rounded-2xl border border-hairline bg-fill p-3 transition-[border-color] [@media(hover:hover)]:hover:border-rule-strong"
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={() => navigate(`/predictions/event/${primary.outcomeId}`)}
            className="flex min-w-0 flex-1 flex-col gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
          >
            <div className="flex flex-wrap items-center gap-1.5 text-badge text-muted">
              <Pill size="tag" tone="page">
                {getPredictionCategoryLabel(group.category, t)}
              </Pill>
              <span className="tabular-nums">{formatCompactVolume(group.totalDayNtlVlm)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {group.outcomes.length === 1
                  ? t('predictionsOutcomesCountOne')
                  : t('predictionsOutcomesCount', { count: group.outcomes.length })}
              </span>
            </div>
            <div className="text-row-title font-bold text-ink">{group.title}</div>
          </button>

          <WatchlistStarButton
            kind="predictions"
            id={String(primary.outcomeId)}
            ids={group.outcomes.map(o => String(o.outcomeId))}
            label={group.title}
            snapshot={buildCanonicalWatchlistSnapshot({
              kind: 'predictions',
              market: primary,
              venueLabel: t('marketsVenuePredict')
            })}
            data-testid={`predictions-watchlist-toggle-${primary.outcomeId}`}
            className="-mr-1.5 -my-1.5"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          {topOutcomes.map(item => (
            <button
              key={item.outcomeId}
              type="button"
              onClick={() => navigate(`/predictions/event/${item.outcomeId}`)}
              className="flex min-h-11 items-center justify-between gap-2 rounded-xl bg-page px-3 py-1.5 text-left transition-[background-color] hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
            >
              <span className="truncate text-body-sm font-medium text-ink">{item.shortLabel || item.title}</span>
              <span className="shrink-0 rounded-full bg-accent-predictions-tint px-2 py-0.5 text-badge font-semibold text-accent-predictions-ink tabular-nums">
                {formatProbabilityPct(item.yesPx)}
              </span>
            </button>
          ))}
          {remainingCount > 0 && (
            <button
              type="button"
              onClick={() => navigate(`/predictions/event/${primary.outcomeId}`)}
              className="inline-flex min-h-11 items-center rounded-lg px-1 text-left text-caption font-semibold text-accent-predictions-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
            >
              {remainingCount === 1
                ? t('predictionsMoreOutcomesOne')
                : t('predictionsMoreOutcomes', { count: remainingCount })}
            </button>
          )}
        </div>
      </div>
    );
  };

  const portfolioEquityDisplay = formatPrivateAmount(
    formatUsdDisplay(Number.isFinite(totalEquityUsd) ? totalEquityUsd : 0, USD_ROUNDING_DOWN),
    hideBalances
  );
  const cashAvailableDisplay = t('predictionsCashAvailableWithAmount', {
    amount: formatPrivateAmount(
      formatUsdDisplay(Number.isFinite(spotUsdcAvailableUsd) ? spotUsdcAvailableUsd : 0, USD_ROUNDING_DOWN),
      hideBalances
    )
  });

  const positionsSummaryCountText =
    holdings.length === 1
      ? t('predictionsPositionsCountOne')
      : t('predictionsPositionsCount', { count: holdings.length });
  const totalPositionsExposure = holdings.reduce((sum, h) => {
    const market = marketById.get(h.outcomeId);
    const settled = h.settled ?? settledOutcomes[h.outcomeId];
    const markPxStr = settled
      ? settled.settledPxBySide[h.side]
      : market
        ? h.side === 0
          ? market.yesPx
          : market.noPx
        : h.markPx;
    const computedVal = Number(h.shares) * Number(markPxStr);
    const valNum = Number.isFinite(computedVal) ? computedVal : Number(h.marketValueUsd);
    return sum + (Number.isFinite(valNum) ? valNum : 0);
  }, 0);
  const compactExposureDisplay = formatPrivateAmount(
    formatUsdDisplay(totalPositionsExposure, USD_ROUNDING_DOWN),
    hideBalances
  );
  const compactToggleLabel = `${positionsSummaryCountText} · ${compactExposureDisplay}`;

  const bodyContent = (
    <>
      {burnerLoadError && (
        <Notice
          tone="warning"
          icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
          title={t('predictionsBurnerLoadErrorTitle')}
        >
          {t('predictionsBurnerLoadErrorBody')}
        </Notice>
      )}

      {closeOnly && (
        <Notice
          tone="warning"
          data-testid="predictions-close-only-banner"
          icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
          title={t('predictionsCloseOnlyBannerTitle')}
        >
          {t('predictionsCloseOnlyBannerBody')}
        </Notice>
      )}

      {feedStale && (
        <Notice
          tone="warning"
          data-testid="predictions-stale-feed-banner"
          icon={<Icon name={IconName.Time} size="xs" />}
          title={t('predictionsFeedStaleTitle')}
        >
          {t('predictionsFeedStaleBody')}
        </Notice>
      )}

      <div className="flex flex-col gap-2.5 lg:grid lg:grid-cols-12 lg:items-start lg:gap-5">
        <div className="flex flex-col gap-2.5 lg:sticky lg:top-0 lg:col-span-4">
          {/* Portfolio Hero / Browse-first Enable Banner */}
          {showEnableBanner ? (
            <Card
              surface="fill"
              data-testid="predictions-enable-banner"
              className="flex flex-col gap-2.5 border border-hairline p-3.5 sm:flex-row sm:items-center sm:justify-between lg:flex-col lg:items-stretch"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="size-2 shrink-0 rounded-full bg-accent-predictions" />
                  <span className="text-row-title font-semibold text-ink">{t('predictionsOnboardingTitle')}</span>
                </div>
                <p className="mt-0.5 text-caption text-muted">{t('predictionsOnboardingSubtitle')}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  size="sm"
                  accent="predictions"
                  title={t('predictionsOnboardingTitle')}
                  data-testid="predictions-enable-trigger"
                  className="min-h-11 w-full sm:w-auto sm:px-4 lg:w-full"
                  onClick={() => setOnboardingOpen(true)}
                />
              </div>
            </Card>
          ) : (
            <Card surface="fill" padding="none" className="flex flex-col gap-1.5 border border-hairline p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex flex-col gap-0.5">
                  <span className="whitespace-nowrap text-caption text-muted">{t('predictionsPortfolioValue')}</span>
                  {!snapshotReady ? (
                    <Skeleton className="mt-1 h-7 w-28 rounded-lg" />
                  ) : (
                    <span
                      data-testid="predictions-portfolio-equity"
                      className="text-title-tab font-bold text-ink tabular-nums"
                    >
                      {portfolioEquityDisplay}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {activeBurner && (
                    <button
                      type="button"
                      data-testid="predictions-burner-address"
                      data-address={activeBurner.address}
                      onClick={() => setSwitcherOpen(true)}
                      className="group -my-2 inline-flex min-h-11 items-center focus-visible:outline-none"
                    >
                      <span className="flex items-center gap-1 rounded-full bg-page px-2.5 py-1 text-badge text-muted transition-colors group-hover:text-ink group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions">
                        <span>{truncateAddress(activeBurner.address, false, 4)}</span>
                        <Icon name={IconName.ChevronDown} size="xs" fill="currentColor" />
                      </span>
                    </button>
                  )}
                  {(command || embedded) && toolbarActions}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-caption text-muted tabular-nums">
                  {!snapshotReady ? (
                    <Skeleton data-testid="predictions-cash-skeleton" className="h-4 w-28 rounded" />
                  ) : (
                    <>
                      <span>{cashAvailableDisplay}</span>
                      {holdings.length > 0 ? (
                        <>
                          <button
                            type="button"
                            data-testid="predictions-positions-compact-toggle"
                            aria-expanded={positionsExpandedMobile}
                            onClick={() => setPositionsExpandedMobile(prev => !prev)}
                            className="group -my-1.5 inline-flex min-h-11 items-center lg:hidden focus-visible:outline-none"
                          >
                            <Pill
                              size="xs"
                              tone="page"
                              trailingIcon={
                                <Icon
                                  name={positionsExpandedMobile ? IconName.ChevronUp : IconName.ChevronDown}
                                  size="xs"
                                  fill="currentColor"
                                />
                              }
                              className="cursor-pointer border border-hairline group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions"
                            >
                              {compactToggleLabel}
                            </Pill>
                          </button>
                          <span className="hidden lg:inline">{positionsSummaryCountText}</span>
                        </>
                      ) : (
                        <span>{positionsSummaryCountText}</span>
                      )}
                      {openOrders.length > 0 && (
                        <button
                          type="button"
                          data-testid="predictions-open-orders-trigger"
                          onClick={() => setOrdersOpen(true)}
                          className="group -my-1.5 inline-flex min-h-11 items-center focus-visible:outline-none"
                        >
                          <Pill
                            size="xs"
                            tone="selected"
                            accent="predictions"
                            className="cursor-pointer group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions"
                          >
                            {t('predictionsOpenOrdersChip', { count: openOrders.length })}
                          </Pill>
                        </button>
                      )}
                    </>
                  )}
                </div>

                <div className={cn('grid gap-2', closeOnly ? 'grid-cols-1' : 'grid-cols-2')}>
                  {!closeOnly && (
                    <Button
                      accent="predictions"
                      size="sm"
                      className="min-h-11"
                      data-testid="predictions-deposit-btn"
                      title={t('predictionsDeposit')}
                      onClick={() => openGatedRoute('/predictions/deposit')}
                    />
                  )}
                  <Button
                    variant={ButtonVariant.Secondary}
                    size="sm"
                    className="min-h-11 border border-hairline bg-page text-ink hover:bg-fill-pressed"
                    data-testid="predictions-withdraw-btn"
                    title={t('predictionsWithdraw')}
                    onClick={() => navigate('/predictions/withdraw')}
                  />
                </div>
              </div>
            </Card>
          )}

          {/* Active & Settled Positions */}
          {holdings.length > 0 &&
            (() => {
              const positionCards = holdings.map(h => {
                const market = marketById.get(h.outcomeId);
                const settled = h.settled ?? settledOutcomes[h.outcomeId];
                const sideLabel =
                  market?.sideSpecs[h.side]?.shortLabel || (h.side === 0 ? t('predictionsYes') : t('predictionsNo'));
                const markPxStr = settled
                  ? settled.settledPxBySide[h.side]
                  : market
                    ? h.side === 0
                      ? market.yesPx
                      : market.noPx
                    : h.markPx;
                const computedVal = Number(h.shares) * Number(markPxStr);
                const valNum = Number.isFinite(computedVal) ? computedVal : Number(h.marketValueUsd);
                const valDisplay = formatPrivateAmount(formatUsdDisplay(valNum, USD_ROUNDING_DOWN), hideBalances);
                const entryNum = h.entryNtlUsd !== undefined ? Number(h.entryNtlUsd) : NaN;
                const hasPnl = Number.isFinite(valNum) && Number.isFinite(entryNum) && entryNum > 0;
                const pnl = hasPnl ? valNum - entryNum : 0;
                const sidePillClass = h.side === 0 ? PREDICTIONS_YES_PILL_CLASS : PREDICTIONS_NO_PILL_CLASS;
                const pnlClass = hideBalances
                  ? PNL_MUTED_CLASS
                  : pnl > 0
                    ? PNL_POSITIVE_CLASS
                    : pnl < 0
                      ? PNL_NEGATIVE_CLASS
                      : PNL_MUTED_CLASS;

                return (
                  <button
                    key={h.encoding}
                    type="button"
                    data-testid={`predictions-position-row-${h.encoding}`}
                    onClick={() => navigate(`/predictions/position/${h.encoding}`)}
                    className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-fill p-3.5 text-left transition-[background-color] hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className={cn('rounded-full px-2 py-0.5 text-badge font-semibold', sidePillClass)}>
                          {sideLabel}
                        </span>
                        {settled && (
                          <Pill size="tag" tone="warning">
                            {t('predictionsSettledBadge')}
                          </Pill>
                        )}
                      </div>
                      <div className="mt-1 truncate text-row-title font-semibold text-ink">
                        {market?.title ?? t('predictionsOutcomeFallbackTitle', { id: h.outcomeId })}
                      </div>
                      <div className="mt-0.5 text-caption text-muted tabular-nums">
                        {`${formatPrivateAmount(formatSharesCount(h.shares), hideBalances)} ${t('predictionsSharesUnit')} · ${formatOutcomeCents(markPxStr, locale)}`}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                      <span className="text-value font-bold text-ink">{valDisplay}</span>
                      {hasPnl && (
                        <span className={cn('text-badge font-semibold', pnlClass)}>
                          {formatPrivateAmount(formatSignedUsd(pnl), hideBalances)}
                        </span>
                      )}
                    </div>
                  </button>
                );
              });

              return (
                <section
                  className={cn('flex-col gap-2', positionsExpandedMobile ? 'flex' : 'hidden lg:flex')}
                  data-testid="predictions-positions-section"
                >
                  <div className="text-title-section font-bold text-ink">{t('predictionsYourPositions')}</div>
                  {positionCards}
                </section>
              );
            })()}
        </div>

        {/* Discovery Search, Consolidated Open Category Strip & Inline Sort */}
        <section className="flex min-w-0 flex-col gap-2 lg:col-span-8">
          {!embedded && (
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder={t('predictionsSearchMarkets')}
              data-testid="predictions-search-input"
            />
          )}

          <div className="relative">
            <div
              role="tablist"
              aria-label={t('predictionsCategoriesAria')}
              className="-mx-1 -my-1.5 flex items-center gap-0.5 overflow-x-auto px-1 pr-6 no-scrollbar md:pr-1"
            >
              {categoryItems.map(chip => {
                const active = category === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-testid={chip['data-testid']}
                    onClick={() => setCategory(chip.id)}
                    className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
                  >
                    <span
                      className={cn(
                        'inline-flex h-7 items-center rounded-full px-3 text-pill font-semibold motion-safe:transition-colors',
                        active
                          ? 'bg-accent-predictions-tint text-accent-predictions-ink'
                          : 'bg-transparent text-muted hover:bg-fill hover:text-ink'
                      )}
                    >
                      {chip.label}
                    </span>
                  </button>
                );
              })}
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 -right-1 w-8 bg-linear-to-l from-app-bg to-transparent md:hidden"
            />
          </div>

          <div className="-my-1 flex items-center justify-between gap-2">
            <span className="text-title-section font-bold text-ink">
              {t('predictionsMarketsHeading', { count: filteredGroups.length })}
            </span>
            <button
              type="button"
              data-testid="predictions-sort-toggle"
              onClick={() => setSortBy(cur => (cur === 'volume' ? 'ending' : 'volume'))}
              className="inline-flex h-11 min-w-11 items-center gap-1 rounded-full px-2 text-pill font-semibold text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
            >
              <span>{sortBy === 'volume' ? t('predictionsSortVolume') : t('predictionsSortEndingSoon')}</span>
              <Icon name={IconName.ArrowUpDown} size="xs" />
            </button>
          </div>

          {marketsError ? (
            <Card surface="fill" className="flex flex-col items-center gap-2 p-5 text-center">
              <div className="text-row-title font-semibold text-ink">{t('predictionsMarketsLoadErrorTitle')}</div>
              <div className="text-caption text-muted">{t('predictionsMarketsLoadErrorBody')}</div>
              <Button size="sm" accent="predictions" title={t('retry')} onClick={() => void refreshMarkets()} />
            </Card>
          ) : marketsLoading && filteredGroups.length === 0 ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Skeleton className="h-32 w-full rounded-2xl" />
              <Skeleton className="h-32 w-full rounded-2xl" />
            </div>
          ) : filteredGroups.length === 0 ? (
            <Card surface="fill" className="p-6 text-center text-body-sm text-muted">
              {category === 'watchlist' ? t('predictionsWatchlistEmpty') : t('predictionsMarketsEmpty')}
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">{filteredGroups.map(renderGroupCard)}</div>
          )}
        </section>
      </div>

      {activeBurner && (
        <PredictionsTradingAddressSwitcher
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          accountPublicKey={accountPublicKey}
          closeOnly={closeOnly}
        />
      )}

      {termsVersion && (
        <PredictionsOnboarding
          open={onboardingOpen}
          onOpenChange={setOnboardingOpen}
          termsVersion={termsVersion}
          onAccepted={() => {
            const nextRoute = pendingActionRouteRef.current;
            pendingActionRouteRef.current = null;
            if (nextRoute) navigate(nextRoute);
          }}
        />
      )}

      <Drawer
        open={ordersOpen}
        onOpenChange={nextOpen => {
          if (!nextOpen) setCancelOrderError(null);
          setOrdersOpen(nextOpen);
        }}
        screenKey="predictions-open-orders"
      >
        <DrawerContent data-testid="predictions-open-orders-drawer">
          <DrawerHeader>
            <DrawerTitle>{t('predictionsOpenOrdersTitle')}</DrawerTitle>
          </DrawerHeader>
          <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto px-4 pb-6">
            <ErrorLine errorId="predictionsCancelOrderFailed">{cancelOrderError}</ErrorLine>
            {openOrders.length === 0 ? (
              <div className="rounded-2xl bg-fill p-6 text-center text-body-sm text-muted">
                {t('predictionsNoOpenOrders')}
              </div>
            ) : (
              openOrders.map(order => {
                const parsed = parseOutcomeCoin(order.coin);
                const market = parsed ? marketById.get(parsed.outcomeId) : undefined;
                const sideLabel =
                  market?.sideSpecs[parsed?.side ?? 0]?.shortLabel ||
                  (parsed?.side === 0 ? t('predictionsYes') : t('predictionsNo'));
                const orderMetaText = `${order.side === 'B' ? t('predictionsBuy') : t('predictionsSell')} ${sideLabel} · ${formatPrivateAmount(String(order.sz), hideBalances)} @ ${formatOutcomeCents(order.limitPx, locale)}`;
                return (
                  <Card
                    key={order.oid}
                    surface="fill"
                    padding="tile"
                    className="flex items-center justify-between gap-3 border border-hairline"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-row-title font-semibold text-ink">
                        {market?.title ?? order.coin}
                      </div>
                      <div className="mt-0.5 text-caption text-muted tabular-nums">{orderMetaText}</div>
                    </div>
                    <Button
                      variant={ButtonVariant.Destructive}
                      size="sm"
                      className="border border-hairline bg-page hover:bg-fill-pressed"
                      isLoading={cancelingOids.has(order.oid)}
                      disabled={cancelingOids.has(order.oid)}
                      title={t('predictionsCancelOrder')}
                      onClick={() => void handleCancelOrder(order.coin, order.oid)}
                    />
                  </Card>
                );
              })
            )}
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );

  if (embedded) {
    return (
      <div
        data-testid="predictions-root"
        data-address={activeBurner?.address}
        className={cn('flex min-h-0 flex-1 flex-col gap-4', command ? 'px-0 pt-0 pb-4' : 'px-4 pt-1 pb-28')}
      >
        {bodyContent}
      </div>
    );
  }

  if (command) {
    return (
      <SubPageLayout data-testid="predictions-root" title={t('predictions')} onBack={handleBack}>
        {bodyContent}
      </SubPageLayout>
    );
  }

  return (
    <div
      data-testid="predictions-root"
      data-address={activeBurner?.address}
      className="flex min-h-0 flex-1 flex-col bg-app-bg"
    >
      <TabRootHeader title={t('predictions')} actions={toolbarActions} />
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-[calc(6rem+var(--wallet-control-safe-bottom,0px))] scroll-pb-24"
      >
        {bodyContent}
      </div>
    </div>
  );
};
