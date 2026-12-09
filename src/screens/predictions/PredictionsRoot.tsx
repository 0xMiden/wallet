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
  SegmentedControl,
  Skeleton,
  TabHeaderAction,
  TabRootHeader,
  UsdAmount
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { classifyPredictionsError } from 'lib/predictions/errors';
import { computeImpliedScalarValue } from 'lib/predictions/math';
import { computePredictionBurnerEquityUsd, usePredictionsStore } from 'lib/predictions/store';
import type { PredictionCategory, PredictionOutcomeMarket, PredictionQuestionGroup } from 'lib/predictions/types';
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { beginFlow, type FlowHandle } from 'lib/telemetry';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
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
import { WatchlistStarIcon } from './WatchlistStarIcon';

type CategoryFilter = 'all' | PredictionCategory | 'watchlist';
type MarketSort = 'volume' | 'ending';

/**
 * Main Prediction Markets discovery & portfolio screen featuring category pills,
 * binary/multi-outcome/scalar cards with single-tap Yes/No buttons (zero nested buttons),
 * active/settled positions, Close-Only Safe Mode, and burner address switcher.
 */
export const PredictionsRoot: FC = () => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'en';
  const handleBack = useBackWithFallback('/');
  const command = useFlowPresentation() === 'command';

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
  const burnerLoadError = usePredictionsStore(s => s.burnerLoadError);
  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const markets = usePredictionsStore(s => s.markets);
  const questionGroups = usePredictionsStore(s => s.questionGroups);
  const settledOutcomes = usePredictionsStore(s => s.settledOutcomes);
  const watchlist = usePredictionsStore(s => s.watchlist);
  const toggleWatchlist = usePredictionsStore(s => s.toggleWatchlist);
  const feedStale = usePredictionsStore(s => s.feedStale);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);

  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [sortBy, setSortBy] = useState<MarketSort>('volume');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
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
    window.addEventListener('predictions-tab-reset', onReset);
    return () => window.removeEventListener('predictions-tab-reset', onReset);
  }, []);

  const termsVersion = predictionsConfig?.termsVersion ?? null;
  const needsOnboarding = !closeOnly && Boolean(termsVersion) && acceptedTermsVersion !== termsVersion;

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
      { id: 'other' as const, label: t('predictionsCategoryOther'), 'data-testid': 'predictions-cat-other' }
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
      {openOrders.length > 0 && (
        <button
          type="button"
          data-testid="predictions-open-orders-trigger"
          onClick={() => setOrdersOpen(true)}
          className="group -my-1.5 inline-flex min-h-11 items-center focus-visible:outline-none"
        >
          <Pill
            size="sm"
            tone="selected"
            accent="predictions"
            className="cursor-pointer group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions"
          >
            {t('predictionsOpenOrdersChip', { count: openOrders.length })}
          </Pill>
        </button>
      )}
      {command ? (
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

  const renderBinaryCard = (outcome: PredictionOutcomeMarket, isStarred: boolean) => {
    const yesPct = Math.round(Math.min(100, Math.max(0, Number(outcome.yesPx) * 100)));
    const expiry = outcome.settled ? t('predictionsSettledBadge') : formatExpiryCountdown(outcome.closeTime);
    const impliedScalar = outcome.scalarBounds?.isScalar
      ? computeImpliedScalarValue(Number(outcome.yesPx), outcome.scalarBounds.low, outcome.scalarBounds.high)
      : null;

    return (
      <div
        key={`outcome-${outcome.outcomeId}`}
        data-testid={`predictions-market-card-${outcome.outcomeId}`}
        className="flex h-full flex-col justify-between gap-3 rounded-2xl border border-hairline bg-fill p-3.5 transition-[border-color] hover:border-rule-strong"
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

          <button
            type="button"
            aria-label={isStarred ? t('predictionsUnwatchAria') : t('predictionsWatchAria')}
            aria-pressed={isStarred}
            data-testid={`predictions-watchlist-toggle-${outcome.outcomeId}`}
            onClick={() => toggleWatchlist(outcome.outcomeId)}
            className="-mr-1.5 -my-1.5 flex size-11 shrink-0 items-center justify-center rounded-full transition-[background-color] hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
          >
            <WatchlistStarIcon filled={isStarred} />
          </button>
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
          <div className="flex items-center gap-2">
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

        <div className="grid grid-cols-2 gap-2">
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
              'flex items-center justify-between rounded-xl px-3 py-2 text-body-sm font-semibold transition-opacity hover:opacity-90 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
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
              'flex items-center justify-between rounded-xl px-3 py-2 text-body-sm font-semibold transition-opacity hover:opacity-90 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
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
      return renderBinaryCard(primary, watchlist.includes(primary.outcomeId));
    }

    const isStarred = group.outcomes.some(o => watchlist.includes(o.outcomeId));
    const topOutcomes = [...group.outcomes].sort((a, b) => Number(b.yesPx) - Number(a.yesPx)).slice(0, 3);
    const remainingCount = group.outcomes.length - topOutcomes.length;

    return (
      <div
        key={group.groupKey}
        data-testid={`predictions-group-card-${primary.outcomeId}`}
        className="flex h-full flex-col justify-between gap-2.5 rounded-2xl border border-hairline bg-fill p-3.5 transition-[border-color] hover:border-rule-strong"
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

          <button
            type="button"
            aria-label={isStarred ? t('predictionsUnwatchAria') : t('predictionsWatchAria')}
            aria-pressed={isStarred}
            onClick={() => {
              if (isStarred) {
                for (const o of group.outcomes) {
                  if (watchlist.includes(o.outcomeId)) toggleWatchlist(o.outcomeId);
                }
              } else {
                toggleWatchlist(primary.outcomeId);
              }
            }}
            className="-mr-1.5 -my-1.5 flex size-11 shrink-0 items-center justify-center rounded-full transition-[background-color] hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
          >
            <WatchlistStarIcon filled={isStarred} />
          </button>
        </div>

        <div className="flex flex-col gap-1.5">
          {topOutcomes.map(item => (
            <button
              key={item.outcomeId}
              type="button"
              onClick={() => navigate(`/predictions/event/${item.outcomeId}`)}
              className="flex items-center justify-between gap-2 rounded-xl bg-page px-3 py-2 text-left transition-[background-color] hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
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
              className="text-left text-caption font-semibold text-accent-predictions-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions"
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

      {/* Portfolio Hero */}
      <Card
        surface="fill"
        padding="none"
        className="flex flex-col gap-2.5 border border-hairline p-4 sm:gap-2 sm:p-3.5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <span className="text-caption text-muted">{t('predictionsPortfolioValue')}</span>
            {!loaded ? (
              <Skeleton className="mt-1 h-8 w-28 rounded-lg" />
            ) : (
              <UsdAmount
                data-testid="predictions-portfolio-equity"
                amount={Number.isFinite(totalEquityUsd) ? totalEquityUsd : 0}
                rounding="down"
                className="text-display font-bold text-ink tabular-nums"
              />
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
            {command && toolbarActions}
          </div>
        </div>

        <div className="flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-muted tabular-nums">
            <span>
              {t('predictionsCashAvailableWithAmount', {
                amount: formatUsdDisplay(Number.isFinite(spotUsdcAvailableUsd) ? spotUsdcAvailableUsd : 0, {
                  rounding: 'down'
                })
              })}
            </span>
            <span>
              {holdings.length === 1
                ? t('predictionsPositionsCountOne')
                : t('predictionsPositionsCount', { count: holdings.length })}
            </span>
          </div>

          <div className={cn('grid gap-2 md:flex md:items-center', closeOnly ? 'grid-cols-1' : 'grid-cols-2')}>
            {!closeOnly && (
              <Button
                accent="predictions"
                size="sm"
                className="md:min-w-[128px]"
                data-testid="predictions-deposit-btn"
                title={t('predictionsDeposit')}
                onClick={() => openGatedRoute('/predictions/deposit')}
              />
            )}
            <Button
              variant={ButtonVariant.Secondary}
              size="sm"
              className="border border-hairline bg-page text-ink hover:bg-fill-pressed md:min-w-[128px]"
              data-testid="predictions-withdraw-btn"
              title={t('predictionsWithdraw')}
              onClick={() => navigate('/predictions/withdraw')}
            />
          </div>
        </div>
      </Card>

      {/* Active & Settled Positions */}
      {holdings.length > 0 && (
        <section className="flex flex-col gap-2" data-testid="predictions-positions-section">
          <div className="text-title-section font-bold text-ink">{t('predictionsYourPositions')}</div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {holdings.map(h => {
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
              const entryNum = h.entryNtlUsd !== undefined ? Number(h.entryNtlUsd) : NaN;
              const hasPnl = Number.isFinite(valNum) && Number.isFinite(entryNum) && entryNum > 0;
              const pnl = hasPnl ? valNum - entryNum : 0;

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
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-badge font-semibold',
                          h.side === 0
                            ? 'bg-predictions-yes-bg text-predictions-yes-on'
                            : 'bg-predictions-no-bg text-predictions-no-on'
                        )}
                      >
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
                      {`${formatSharesCount(h.shares)} ${t('predictionsSharesUnit')} · ${formatOutcomeCents(markPxStr, locale)}`}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                    <UsdAmount amount={valNum} rounding="down" className="text-value font-bold text-ink" />
                    {hasPnl && (
                      <span
                        className={cn(
                          'text-badge font-semibold',
                          pnl > 0 ? 'text-positive-tint-ink' : pnl < 0 ? 'text-negative-tint-ink' : 'text-muted'
                        )}
                      >
                        {formatSignedUsd(pnl)}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Discovery Search, Category Pills & Sort */}
      <section className="flex min-w-0 flex-col gap-3">
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder={t('predictionsSearchMarkets')}
          data-testid="predictions-search-input"
        />

        <SegmentedControl
          items={categoryItems}
          value={category}
          onChange={setCategory}
          layout="scroll"
          size="sm"
          accent="predictions"
          className="gap-1.5 [&_button]:px-2.5"
          aria-label={t('predictionsCategoriesAria')}
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-title-section font-bold text-ink">
            {t('predictionsMarketsHeading', { count: filteredGroups.length })}
          </span>
          <div className="-my-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={category === 'watchlist'}
              data-testid="predictions-cat-watchlist"
              onClick={() => setCategory(cur => (cur === 'watchlist' ? 'all' : 'watchlist'))}
              className="group inline-flex min-h-11 items-center focus-visible:outline-none"
            >
              <Pill
                size="sm"
                tone={category === 'watchlist' ? 'selected' : 'neutral'}
                accent="predictions"
                icon={<WatchlistStarIcon filled={category === 'watchlist'} />}
                className="cursor-pointer group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions"
              >
                {t('predictionsCategoryWatchlist')}
              </Pill>
            </button>
            <button
              type="button"
              aria-pressed={sortBy === 'volume'}
              onClick={() => setSortBy('volume')}
              className="group inline-flex min-h-11 items-center focus-visible:outline-none"
            >
              <Pill
                size="sm"
                tone={sortBy === 'volume' ? 'selected' : 'neutral'}
                accent="predictions"
                className="cursor-pointer group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions"
              >
                {t('predictionsSortVolume')}
              </Pill>
            </button>
            <button
              type="button"
              aria-pressed={sortBy === 'ending'}
              onClick={() => setSortBy('ending')}
              className="group inline-flex min-h-11 items-center focus-visible:outline-none"
            >
              <Pill
                size="sm"
                tone={sortBy === 'ending' ? 'selected' : 'neutral'}
                accent="predictions"
                className="cursor-pointer group-focus-visible:ring-2 group-focus-visible:ring-accent-predictions"
              >
                {t('predictionsSortEndingSoon')}
              </Pill>
            </button>
          </div>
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
                      <div className="mt-0.5 text-caption text-muted tabular-nums">
                        {`${order.side === 'B' ? t('predictionsBuy') : t('predictionsSell')} ${sideLabel} · ${order.sz} @ ${formatOutcomeCents(order.limitPx, locale)}`}
                      </div>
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
