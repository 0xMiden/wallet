import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { usePageActive } from 'app/layouts/page-active';
import {
  Button,
  ButtonVariant,
  Card,
  ErrorLine,
  Notice,
  Pill,
  SegmentedControl,
  Skeleton,
  SwipeToConfirm,
  UsdAmount
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { isMobile } from 'lib/platform';
import { PREDICTIONS_MIN_ORDER_NOTIONAL_USD } from 'lib/predictions/config';
import { classifyPredictionsError } from 'lib/predictions/errors';
import {
  computeBinaryPayoutSummary,
  computeImpliedScalarValue,
  computeMaxBuyShares,
  computeOrderReservationUsd,
  computeOutcomeMarketLimitCap,
  estimateBookDepthFill
} from 'lib/predictions/math';
import { formatPredictionsDecimal, quantizeOutcomePrice } from 'lib/predictions/precision';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOrderTif, PredictionSideIndex } from 'lib/predictions/types';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { computeEffectiveBuilderFee } from 'lib/rewards/fee-tier';
import { selectEffectiveFeeTierId, useRewardsStore } from 'lib/rewards/store';
import { formatRewardsTierLabel } from 'lib/rewards/tiers';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { cn } from 'lib/ui/util';
import { navigate, useLocation } from 'lib/woozie';

import {
  formatCentStep,
  formatOutcomeBookCents,
  formatOutcomeCents,
  formatProbabilityPct,
  formatScalarValue,
  formatSharesCount
} from './formatters';
import { PredictionsOnboarding } from './PredictionsOnboarding';
import { usePredictionsRuntime } from './usePredictionsRuntime';

type OrderAction = 'buy' | 'sell';
type OrderTypeMode = 'market' | 'limit';

const MIN_LIMIT_PRICE = '0.00001';
const MAX_LIMIT_PRICE = '0.99999';

function priceToCents(px: string | null): string | null {
  if (!px) return null;
  const price = new BigNumber(px);
  return price.isFinite() && price.gt(0) && price.lt(1) ? formatPredictionsDecimal(price.times(100)) : null;
}

const MIN_LIMIT_CENTS = formatPredictionsDecimal(new BigNumber(MIN_LIMIT_PRICE).times(100));
const MAX_LIMIT_CENTS = formatPredictionsDecimal(new BigNumber(MAX_LIMIT_PRICE).times(100));

export interface PredictionsOrderEntryProps {
  outcomeId: number;
}

/**
 * Binary & Scalar Outcome order entry screen featuring Buy/Sell & Yes/No selection,
 * Spot-reservation-accurate Max computation, L2 depth estimation & slippage warning,
 * binary payout / scalar breakeven preview, and Slide-to-Confirm submission.
 */
export const PredictionsOrderEntry: FC<PredictionsOrderEntryProps> = ({ outcomeId }) => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? 'en';
  const handleBack = useBackWithFallback(`/predictions/event/${outcomeId}`);
  const pageActive = usePageActive();
  const pageActiveRef = useRef(pageActive);
  pageActiveRef.current = pageActive;
  const {
    closeOnly,
    snapshot: configSnapshot,
    predictionsConfig,
    accountPublicKey,
    venueClient,
    refreshSnapshot
  } = usePredictionsRuntime();

  const location = useLocation();
  const initialQuery = useMemo(() => {
    if (location.search) {
      return new URLSearchParams(location.search.startsWith('?') ? location.search : `?${location.search}`);
    }
    const hash = typeof window !== 'undefined' ? window.location.hash : '';
    const qIdx = hash.indexOf('?');
    const searchStr = qIdx >= 0 ? hash.slice(qIdx + 1) : '';
    return new URLSearchParams(searchStr);
  }, [location.search]);

  const initialSide: PredictionSideIndex = initialQuery.get('side') === '1' ? 1 : 0;
  const initialAction: OrderAction = closeOnly || initialQuery.get('action') === 'sell' ? 'sell' : 'buy';
  const initialPx = initialQuery.get('px');

  const markets = usePredictionsStore(s => s.markets);
  const orderBooks = usePredictionsStore(s => s.orderBooks);
  const applyOrderBook = usePredictionsStore(s => s.applyOrderBook);
  const slippageBps = usePredictionsStore(s => s.slippageBps);
  const builderFeeConsentedBps = usePredictionsStore(s => s.builderFeeConsentedBps);
  const builderFeeConsentedByAddress = usePredictionsStore(s => s.builderFeeConsentedByAddress);
  const setBuilderFeeConsent = usePredictionsStore(s => s.setBuilderFeeConsent);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burners = usePredictionsStore(s => s.burners);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);
  const prefsScopeKey = usePredictionsStore(s => s.prefsScopeKey);
  const prefsHydratedScopeKey = usePredictionsStore(s => s.prefsHydratedScopeKey);
  const feeTierId = useRewardsStore(selectEffectiveFeeTierId);
  const rewardsConfig = selectRewardsConfig(configSnapshot);

  const [action, setAction] = useState<OrderAction>(initialAction);
  const [side, setSide] = useState<PredictionSideIndex>(initialSide);
  const [orderType, setOrderType] = useState<OrderTypeMode>(initialPx ? 'limit' : 'market');
  const [limitCentsInput, setLimitCentsInput] = useState(() => priceToCents(initialPx) ?? '50');
  const [sharesInput, setSharesInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [orderSubmitted, setOrderSubmitted] = useState(false);
  const [errorId, setErrorId] = useState<UserErrorId | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const seededLimitKeyRef = useRef<string | null>(null);
  const editedLimitByKeyRef = useRef<Map<string, string>>(new Map());
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;
  const submissionTokenRef = useRef(0);
  const lockTokenRef = useRef(0);
  const submissionAbortRef = useRef<AbortController | null>(null);
  const orderInFlightRef = useRef<{
    token: number;
    accountPublicKey: string;
    burnerAddress: string;
  } | null>(null);
  const releaseLockRef = useRef<(token: number) => void>(() => {});
  releaseLockRef.current = (token: number) => {
    if (token === 0 || lockTokenRef.current !== token) return;
    lockTokenRef.current = 0;
    submittingRef.current = false;
    if (mountedRef.current) setSubmitting(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submissionAbortRef.current?.abort();
      if (!orderInFlightRef.current) {
        releaseLockRef.current(lockTokenRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (pageActive) return;
    submissionAbortRef.current?.abort();
    if (!orderInFlightRef.current) {
      releaseLockRef.current(lockTokenRef.current);
    }
  }, [pageActive]);

  const outcome = useMemo(() => markets.find(m => m.outcomeId === outcomeId), [markets, outcomeId]);
  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const activeBurnerAddressRef = useRef(activeBurner?.address);
  activeBurnerAddressRef.current = activeBurner?.address;
  const snapshot = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;

  useEffect(() => {
    setOrderSubmitted(false);
    setErrorId(null);
    setErrorMsg(null);
  }, [accountPublicKey, activeBurnerIndex]);

  useEffect(() => {
    if (closeOnly) setAction('sell');
  }, [closeOnly]);

  // Fetch initial L2 orderbook and subscribe live updates while pageActive
  useEffect(() => {
    if (!venueClient || !pageActive) return undefined;
    const controller = new AbortController();
    void venueClient
      .fetchMergedOrderBook(outcomeId, controller.signal)
      .then(book => {
        if (!controller.signal.aborted) applyOrderBook(book);
      })
      .catch(() => undefined);

    const unsub = venueClient.getWsConnection().subscribeOutcomeBook(outcomeId, book => applyOrderBook(book));
    return () => {
      controller.abort();
      unsub();
    };
  }, [applyOrderBook, outcomeId, pageActive, venueClient]);

  // Default limit cents once per (outcomeId, side) load so 15s quote polls never overwrite user edits
  const seedKey = `${outcomeId}:${side}:${initialPx ?? ''}`;
  useEffect(() => {
    if (seededLimitKeyRef.current === seedKey) return;
    const savedEdit = editedLimitByKeyRef.current.get(seedKey);
    if (savedEdit !== undefined) {
      seededLimitKeyRef.current = seedKey;
      setLimitCentsInput(savedEdit);
      return;
    }
    const hadSeededBefore = seededLimitKeyRef.current !== null;
    if (initialPx && side === initialSide) {
      seededLimitKeyRef.current = seedKey;
      const cents = priceToCents(initialPx);
      if (hadSeededBefore && cents !== null) {
        setLimitCentsInput(cents);
      }
      return;
    }
    if (!outcome) return;
    const cents = priceToCents(side === 0 ? outcome.yesPx : outcome.noPx);
    if (cents !== null) {
      seededLimitKeyRef.current = seedKey;
      setLimitCentsInput(cents);
    }
  }, [initialPx, initialSide, outcome, seedKey, side]);

  const spotUsdcBalance = useMemo(() => {
    if (snapshot?.spotUsdcAvailableUsd !== undefined) {
      return BigNumber.max(0, new BigNumber(snapshot.spotUsdcAvailableUsd));
    }
    const usdcRow = snapshot?.spotBalances.find(b => b.coin.toUpperCase() === 'USDC');
    const total = new BigNumber(usdcRow?.total ?? snapshot?.spotUsdcUsd ?? '0');
    const hold = new BigNumber(usdcRow?.hold ?? '0');
    return BigNumber.max(0, total.minus(hold));
  }, [snapshot]);

  const holding = useMemo(
    () => snapshot?.holdings.find(h => h.outcomeId === outcomeId && h.side === side),
    [outcomeId, side, snapshot]
  );
  const availableShares = useMemo(() => Math.floor(Math.max(0, Number(holding?.availableShares ?? '0'))), [holding]);

  const mergedBook = orderBooks[outcomeId];
  const relevantLevels = useMemo(() => {
    if (!mergedBook) return [];
    if (side === 0) {
      return action === 'buy' ? mergedBook.yesAsks : mergedBook.yesBids;
    }
    return action === 'buy' ? mergedBook.noAsks : mergedBook.noBids;
  }, [action, mergedBook, side]);

  const refMidPx = useMemo(() => {
    const raw = side === 0 ? outcome?.yesPx : outcome?.noPx;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 && num < 1 ? raw! : '0.5';
  }, [outcome, side]);

  const exactLimitPx = useMemo(() => {
    const cents = new BigNumber(limitCentsInput);
    if (!cents.isFinite()) return null;
    const price = cents.div(100);
    const up = quantizeOutcomePrice(price, 'up');
    const down = quantizeOutcomePrice(price, 'down');
    if (up !== down || !new BigNumber(up).times(100).eq(cents)) return null;
    return action === 'buy' ? up : down;
  }, [action, limitCentsInput]);
  const invalidLimitPrice = orderType === 'limit' && exactLimitPx === null;
  const parsedLimitPx = exactLimitPx ?? '0.5';

  // Market cap for IOC orders includes slippage cushion; limit uses exact limit price
  const marketBestRef = relevantLevels[0]?.px ?? refMidPx;
  const orderLimitCapPx = useMemo(() => {
    if (orderType === 'limit') return parsedLimitPx;
    return computeOutcomeMarketLimitCap(marketBestRef, action === 'buy', slippageBps);
  }, [action, marketBestRef, orderType, parsedLimitPx, slippageBps]);

  const ceilingBuilderFeeBps =
    action === 'sell' || closeOnly || !predictionsConfig?.builderAddress
      ? 0
      : Math.max(0, predictionsConfig?.maxBuilderFeeBps ?? 0);
  const feeSummary = useMemo(
    () =>
      computeEffectiveBuilderFee('predictions', feeTierId, ceilingBuilderFeeBps, {
        obsidianOmitsBuilder: rewardsConfig?.obsidianOmitsBuilder === true
      }),
    [ceilingBuilderFeeBps, feeTierId, rewardsConfig?.obsidianOmitsBuilder]
  );
  const activeBuilderFeeBps = feeSummary.builderEnabled ? feeSummary.effectiveFeeBps : 0;

  const sharesInt = Math.floor(Number(sharesInput) || 0);
  const depth = useMemo(
    () => estimateBookDepthFill(relevantLevels, sharesInt, marketBestRef),
    [marketBestRef, relevantLevels, sharesInt]
  );

  const execPxStr = orderType === 'limit' ? parsedLimitPx : (depth.avgFillPrice ?? marketBestRef);

  const maxBuyShares = useMemo(
    () => computeMaxBuyShares(spotUsdcBalance, orderLimitCapPx, activeBuilderFeeBps),
    [activeBuilderFeeBps, orderLimitCapPx, spotUsdcBalance]
  );

  const reservationUsd = useMemo(
    () =>
      action === 'buy' ? computeOrderReservationUsd(sharesInt, orderLimitCapPx, activeBuilderFeeBps) : new BigNumber(0),
    [action, activeBuilderFeeBps, orderLimitCapPx, sharesInt]
  );

  const payoutSummary = useMemo(
    () =>
      computeBinaryPayoutSummary({
        shares: sharesInt,
        avgPrice: execPxStr,
        builderFeeBps: activeBuilderFeeBps
      }),
    [activeBuilderFeeBps, execPxStr, sharesInt]
  );
  const maxPayoutDisplay = `${formatUsdDisplay(payoutSummary.maxPayoutUsd, { rounding: 'down' })} (+${formatUsdDisplay(payoutSummary.netProfitUsd, { rounding: 'down' })})`;

  const minNotionalUsd = predictionsConfig?.minOrderNotionalUsd ?? PREDICTIONS_MIN_ORDER_NOTIONAL_USD;
  const estNotionalUsd = sharesInt * Number(execPxStr);
  const hidePostSubmitValidation = submitting || orderSubmitted;
  const insufficientSpotUsdc = action === 'buy' && reservationUsd.gt(spotUsdcBalance);
  const insufficientShares = action === 'sell' && sharesInt > availableShares;
  const belowMinNotional = action === 'buy' && sharesInt > 0 && estNotionalUsd < minNotionalUsd;

  const termsVersion = predictionsConfig?.termsVersion || 'v1';
  const prefsHydrating =
    action === 'buy' && !closeOnly && (prefsScopeKey === null || prefsHydratedScopeKey !== prefsScopeKey);
  const needsOnboarding = action === 'buy' && !closeOnly && acceptedTermsVersion !== termsVersion;

  const emptyMarketBook = orderType === 'market' && mergedBook !== undefined && relevantLevels.length === 0;
  const canSubmit =
    Boolean(venueClient && activeBurner && outcome) &&
    !prefsHydrating &&
    !needsOnboarding &&
    !outcome?.settled &&
    !invalidLimitPrice &&
    !emptyMarketBook &&
    sharesInt >= 1 &&
    !belowMinNotional &&
    !insufficientSpotUsdc &&
    !insufficientShares &&
    !submitting &&
    !(closeOnly && action === 'buy');

  const handleSharePreset = (shares: number) => {
    const capped = action === 'buy' ? Math.max(1, shares) : Math.min(availableShares, shares);
    setSharesInput(String(capped));
    setErrorMsg(null);
  };

  const handleSellPct = (pct: number) => {
    const qty = Math.max(0, Math.floor((availableShares * pct) / 100));
    setSharesInput(String(qty));
    setErrorMsg(null);
  };

  const handleStepCents = (delta: number) => {
    const current = new BigNumber(limitCentsInput);
    const stepped = (current.isFinite() ? current : new BigNumber(50)).plus(delta);
    const next = formatPredictionsDecimal(BigNumber.min(MAX_LIMIT_CENTS, BigNumber.max(MIN_LIMIT_CENTS, stepped)));
    editedLimitByKeyRef.current.set(seedKey, next);
    setLimitCentsInput(next);
  };

  const handleSubmit = async () => {
    if (!pageActiveRef.current) return;
    const inFlightOrder = orderInFlightRef.current;
    if (
      inFlightOrder &&
      inFlightOrder.accountPublicKey === accountPublicKey &&
      inFlightOrder.burnerAddress === activeBurner?.address
    ) {
      return;
    }
    if (prefsHydrating || needsOnboarding) return;
    if (!canSubmit || !venueClient || !activeBurner || !outcome || !accountPublicKey || submittingRef.current) return;

    const token = ++submissionTokenRef.current;
    submissionAbortRef.current?.abort();
    const controller = new AbortController();
    submissionAbortRef.current = controller;
    const signal = controller.signal;
    lockTokenRef.current = token;
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerAddress = activeBurner.address;
    const isSubmissionCurrent = () =>
      mountedRef.current &&
      pageActiveRef.current &&
      !signal.aborted &&
      lockTokenRef.current === token &&
      accountPublicKeyRef.current === capturedAccountKey &&
      activeBurnerAddressRef.current === capturedBurnerAddress;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorId(null);
    setErrorMsg(null);
    try {
      const approvalConfig =
        feeSummary.builderEnabled && ceilingBuilderFeeBps > 0 && predictionsConfig?.builderAddress
          ? { address: predictionsConfig.builderAddress, feeBps: ceilingBuilderFeeBps }
          : null;
      const orderBuilder =
        feeSummary.builderEnabled && action === 'buy' && !closeOnly && predictionsConfig?.builderAddress
          ? { address: predictionsConfig.builderAddress, feeBps: feeSummary.effectiveFeeBps }
          : null;

      const addressKey = activeBurner.address.toLowerCase();
      const addrConsent = builderFeeConsentedByAddress?.[addressKey];
      const hasPerAddressConsents = Object.keys(builderFeeConsentedByAddress ?? {}).length > 0;
      const consentedForBurner =
        addrConsent !== undefined
          ? addrConsent
          : !hasPerAddressConsents && burners.length <= 1
            ? builderFeeConsentedBps
            : 0;

      if (approvalConfig && consentedForBurner < approvalConfig.feeBps && predictionsConfig) {
        await venueClient.approveBuilderFee(
          predictionsConfig.isTestnet ? 'testnet' : 'mainnet',
          capturedAccountKey,
          activeBurner.index,
          activeBurner.address,
          approvalConfig.address,
          approvalConfig.feeBps
        );
        if (!isSubmissionCurrent()) return;
        setBuilderFeeConsent(approvalConfig.feeBps, activeBurner.address);
      }

      if (!isSubmissionCurrent()) return;
      orderInFlightRef.current = {
        token,
        accountPublicKey: capturedAccountKey,
        burnerAddress: capturedBurnerAddress
      };
      const tif: PredictionOrderTif = orderType === 'market' ? 'Ioc' : 'Gtc';
      try {
        await venueClient.placeOrder({
          accountPublicKey: capturedAccountKey,
          burnerIndex: activeBurner.index,
          burnerAddress: activeBurner.address,
          outcomeId: outcome.outcomeId,
          side,
          isBuy: action === 'buy',
          price: orderLimitCapPx,
          shares: String(sharesInt),
          tif,
          closeOnly,
          builder: orderBuilder
        });
      } finally {
        if (orderInFlightRef.current?.token === token) {
          orderInFlightRef.current = null;
        }
      }
      if (!isSubmissionCurrent()) return;

      await refreshSnapshot(activeBurner.index, signal, { force: true }).catch(() => undefined);
      if (!isSubmissionCurrent()) return;
      setOrderSubmitted(true);
      navigate('/predictions');
    } catch (err) {
      if (isSubmissionCurrent()) {
        const classified = classifyPredictionsError(err);
        setErrorId(classified.userErrorId);
        setErrorMsg(t(classified.userErrorId));
      }
    } finally {
      releaseLockRef.current(token);
    }
  };

  const actionItems = useMemo(
    () => [
      { id: 'buy' as const, label: t('predictionsBuy'), disabled: closeOnly },
      { id: 'sell' as const, label: t('predictionsSell') }
    ],
    [closeOnly, t]
  );

  const orderTypeItems = useMemo(
    () => [
      { id: 'market' as const, label: t('predictionsOrderMarket') },
      { id: 'limit' as const, label: t('predictionsOrderLimit') }
    ],
    [t]
  );

  const impliedScalarAtExec =
    outcome?.scalarBounds?.isScalar && side === 0
      ? computeImpliedScalarValue(Number(execPxStr), outcome.scalarBounds.low, outcome.scalarBounds.high)
      : outcome?.scalarBounds?.isScalar && side === 1
        ? computeImpliedScalarValue(1 - Number(execPxStr), outcome.scalarBounds.low, outcome.scalarBounds.high)
        : null;

  const activeSideLabel =
    outcome?.sideSpecs[side]?.shortLabel || (side === 0 ? t('predictionsYes') : t('predictionsNo'));
  const cashAvailableText = formatUsdDisplay(spotUsdcBalance, { rounding: 'down' });
  const availableSharesText =
    availableShares === 1
      ? t('predictionsSharesAvailableLabelOne')
      : t('predictionsSharesAvailableLabel', { count: availableShares });
  const availableCaption =
    action === 'buy' ? t('predictionsCashAvailableWithAmount', { amount: cashAvailableText }) : availableSharesText;

  if (prefsHydrating || needsOnboarding) {
    return (
      <SubPageLayout
        data-testid="predictions-order-entry"
        title={t('predictionsOrderTitle')}
        commandTitle={t('predictionsOrderTitle')}
        onBack={handleBack}
      >
        {prefsHydrating ? (
          <Skeleton data-testid="predictions-order-loading" className="h-32 w-full rounded-2xl" />
        ) : (
          <PredictionsOnboarding inline open onOpenChange={() => undefined} termsVersion={termsVersion} />
        )}
      </SubPageLayout>
    );
  }

  return (
    <SubPageLayout
      data-testid="predictions-order-entry"
      title={t('predictionsOrderTitle')}
      commandTitle={t('predictionsOrderTitle')}
      onBack={handleBack}
      footer={
        isMobile() ? (
          <SwipeToConfirm
            accent="predictions"
            label={
              action === 'buy'
                ? t('predictionsSwipeToBuy', { side: activeSideLabel })
                : t('predictionsSwipeToSell', { side: activeSideLabel })
            }
            disabled={!canSubmit}
            loading={submitting}
            onConfirm={() => void handleSubmit()}
            data-testid="predictions-order-submit"
          />
        ) : (
          <Button
            accent="predictions"
            title={
              action === 'buy'
                ? t('predictionsBuySide', { side: activeSideLabel })
                : t('predictionsSellSide', { side: activeSideLabel })
            }
            isLoading={submitting}
            disabled={!canSubmit}
            className="w-full max-w-none"
            data-testid="predictions-order-submit"
            onClick={() => void handleSubmit()}
          />
        )
      }
    >
      {outcome && (
        <div className="flex flex-col gap-1">
          <div className="text-row-title font-bold text-ink">{outcome.title}</div>
          <div className="flex items-center gap-2 text-caption text-muted tabular-nums">
            <span>{`${outcome.sideSpecs[0]?.shortLabel || t('predictionsYes')} ${formatOutcomeCents(outcome.yesPx, locale)}`}</span>
            <span aria-hidden="true">·</span>
            <span>{`${outcome.sideSpecs[1]?.shortLabel || t('predictionsNo')} ${formatOutcomeCents(outcome.noPx, locale)}`}</span>
          </div>
        </div>
      )}

      {closeOnly && (
        <Notice tone="warning" title={t('predictionsCloseOnlyBannerTitle')}>
          {t('predictionsCloseOnlySellOnlyHint')}
        </Notice>
      )}

      {/* Buy / Sell + Market / Limit */}
      <div className="flex flex-col gap-2">
        <SegmentedControl
          items={actionItems}
          value={action}
          onChange={v => {
            setAction(v);
            setErrorMsg(null);
          }}
          layout="fill"
          size="md"
          accent="predictions"
        />
        <SegmentedControl
          items={orderTypeItems}
          value={orderType}
          onChange={setOrderType}
          layout="fill"
          size="sm"
          accent="predictions"
        />
      </div>

      {/* Yes / No Outcome Pill Toggle */}
      <div className="grid grid-cols-2 gap-2">
        {([0, 1] as const).map(s => {
          const active = side === s;
          const px = s === 0 ? outcome?.yesPx : outcome?.noPx;
          return (
            <button
              key={s}
              type="button"
              data-testid={s === 0 ? 'predictions-side-yes' : 'predictions-side-no'}
              onClick={() => {
                setSide(s);
                setErrorMsg(null);
              }}
              className={cn(
                'flex items-center justify-between rounded-2xl border px-3.5 py-3 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-predictions',
                active
                  ? s === 0
                    ? 'border-transparent bg-predictions-yes-bg text-predictions-yes-on'
                    : 'border-transparent bg-predictions-no-bg text-predictions-no-on'
                  : 'border-hairline bg-fill text-ink hover:bg-fill-pressed'
              )}
            >
              <span className="text-row-title font-bold">
                {outcome?.sideSpecs[s]?.shortLabel || (s === 0 ? t('predictionsYes') : t('predictionsNo'))}
              </span>
              <span className="text-value font-bold tabular-nums">{formatOutcomeCents(px, locale)}</span>
            </button>
          );
        })}
      </div>

      {/* Limit Price Control */}
      {orderType === 'limit' && (
        <Card
          surface="fill"
          padding="none"
          className="flex items-center justify-between gap-2 border border-hairline p-3.5"
        >
          <div className="flex flex-col">
            <span className="text-caption text-muted">{t('predictionsLimitPriceCents')}</span>
            <span className="text-badge text-muted tabular-nums">{formatProbabilityPct(parsedLimitPx)}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              title={formatCentStep(-1)}
              onClick={() => handleStepCents(-1)}
            />
            <input
              type="number"
              min={MIN_LIMIT_CENTS}
              max={MAX_LIMIT_CENTS}
              step="any"
              value={limitCentsInput}
              onChange={e => {
                editedLimitByKeyRef.current.set(seedKey, e.target.value);
                setLimitCentsInput(e.target.value);
              }}
              data-testid="predictions-limit-price-input"
              className="w-16 rounded-xl border border-hairline bg-page px-2 py-1.5 text-center text-value font-bold text-ink tabular-nums outline-none focus:border-accent-predictions [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              title={formatCentStep(1)}
              onClick={() => handleStepCents(1)}
            />
          </div>
        </Card>
      )}

      {/* Shares Quantity & Presets */}
      <Card surface="fill" padding="none" className="flex flex-col gap-3 border border-hairline p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <span className="text-caption text-muted">{t('predictionsSharesLabel')}</span>
            {sharesInt > 0 && (
              <span className="text-badge text-muted tabular-nums">
                {t('predictionsEstUsdValue', {
                  amount: formatUsdDisplay(payoutSummary.costUsd, { rounding: action === 'buy' ? 'up' : 'down' })
                })}
              </span>
            )}
          </div>
          <span className="text-caption text-muted tabular-nums">{availableCaption}</span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <input
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={sharesInput}
            onChange={e => {
              setSharesInput(e.target.value.replace(/[^\d]/g, ''));
              setErrorMsg(null);
            }}
            data-testid="predictions-shares-input"
            className="w-full min-w-0 flex-1 rounded-xl border border-hairline bg-page px-3 py-2 text-hero-value font-bold text-ink tabular-nums outline-none focus:border-accent-predictions [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <Button
            size="sm"
            variant={ButtonVariant.Secondary}
            className="border border-hairline bg-page hover:bg-fill-pressed"
            data-testid="predictions-max-shares-btn"
            title={t('max')}
            onClick={() => {
              setSharesInput(String(action === 'buy' ? maxBuyShares : availableShares));
              setErrorMsg(null);
            }}
          />
        </div>

        <div className="flex flex-wrap gap-1.5">
          {action === 'buy'
            ? [10, 25, 50, 100].map(shares => (
                <Pill
                  key={shares}
                  size="sm"
                  tone={sharesInt === shares ? 'selected' : 'page'}
                  accent="predictions"
                  onClick={() => handleSharePreset(shares)}
                >
                  {`${shares} ${t('predictionsSharesUnit')}`}
                </Pill>
              ))
            : [25, 50, 75, 100].map(pct => (
                <Pill key={pct} size="sm" tone="page" accent="predictions" onClick={() => handleSellPct(pct)}>
                  {`${pct}%`}
                </Pill>
              ))}
        </div>
      </Card>

      {invalidLimitPrice && (
        <ErrorLine errorId="predictionsOrderValidationError">
          {t('predictionsInvalidLimitPrice', {
            min: formatOutcomeBookCents(MIN_LIMIT_PRICE, locale),
            max: formatOutcomeBookCents(MAX_LIMIT_PRICE, locale)
          })}
        </ErrorLine>
      )}
      {!hidePostSubmitValidation && !invalidLimitPrice && insufficientShares && (
        <ErrorLine errorId="predictionsOrderValidationError">{t('predictionsInsufficientSharesError')}</ErrorLine>
      )}
      {!invalidLimitPrice && !insufficientShares && belowMinNotional && (
        <ErrorLine errorId="predictionsOrderValidationError">
          {t('predictionsBelowMinNotionalError', { min: formatUsdDisplay(minNotionalUsd, { rounding: 'up' }) })}
        </ErrorLine>
      )}

      {/* Depth / Insufficient Funds Warnings */}
      {!hidePostSubmitValidation && (
        <>
          {insufficientSpotUsdc && (
            <Notice
              tone="warning"
              title={t('predictionsInsufficientSpotTitle')}
              trailing={
                closeOnly ? undefined : (
                  <Button
                    size="sm"
                    variant={ButtonVariant.Secondary}
                    title={t('predictionsDeposit')}
                    onClick={() => navigate('/predictions/deposit')}
                  />
                )
              }
            >
              {t('predictionsInsufficientSpotBody', {
                needed: formatUsdDisplay(reservationUsd, { rounding: 'up' }),
                available: formatUsdDisplay(spotUsdcBalance, { rounding: 'down' })
              })}
            </Notice>
          )}

          {emptyMarketBook && (
            <Notice tone="warning" title={t('predictionsEmptyBookTitle')}>
              {t('predictionsEmptyBookBody')}
            </Notice>
          )}

          {!insufficientSpotUsdc && sharesInt > 0 && depth.insufficientDepth && relevantLevels.length > 0 && (
            <Notice tone="warning" title={t('predictionsLowDepthTitle')}>
              {t('predictionsLowDepthBody', { filled: formatSharesCount(depth.filledShares) })}
            </Notice>
          )}

          {depth.slippagePct > 3 && !depth.insufficientDepth && (
            <Notice tone="warning" title={t('predictionsHighSlippageTitle')}>
              {t('predictionsHighSlippageBody', { pct: depth.slippagePct.toFixed(1) })}
            </Notice>
          )}
        </>
      )}

      {/* Order & Payout Summary */}
      <Card
        surface="fill"
        padding="none"
        className="flex flex-col gap-2 border border-hairline p-4 text-body-sm tabular-nums"
      >
        <div className="flex items-center justify-between">
          <span className="text-muted">{t('predictionsEstFillPrice')}</span>
          <span className="font-semibold text-ink">{formatOutcomeBookCents(execPxStr, locale)}</span>
        </div>

        <div className="flex items-center justify-between">
          <span className="text-muted">{action === 'buy' ? t('predictionsEstCost') : t('predictionsEstProceeds')}</span>
          <div className="flex items-center gap-2">
            {feeSummary.maxTenths > 0 && feeSummary.discountActive && action === 'buy' && !closeOnly && (
              <Pill size="sm" tone="positive" data-testid="predictions-fee-tier-pill">
                {`${formatRewardsTierLabel(feeTierId, t)} · -${Math.round(feeSummary.discountBps / 100)}%`}
              </Pill>
            )}
            <UsdAmount
              amount={payoutSummary.costUsd}
              rounding={action === 'buy' ? 'up' : 'down'}
              className="font-semibold text-ink"
            />
          </div>
        </div>

        {action === 'buy' && (
          <>
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center justify-between">
                <span className="text-muted">{t('predictionsMaxReservation')}</span>
                <UsdAmount amount={reservationUsd} rounding="up" className="font-semibold text-ink" />
              </div>
              <span className="text-badge text-muted">
                {t('predictionsMaxReservationHint', { pct: (slippageBps / 100).toFixed(1) })}
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-hairline pt-2">
              <span className="text-muted">{t('predictionsPayoutOnWin')}</span>
              <span className="font-bold text-positive-tint-ink">{maxPayoutDisplay}</span>
            </div>
          </>
        )}

        {impliedScalarAtExec !== null && outcome?.scalarBounds && (
          <div className="flex items-center justify-between border-t border-hairline pt-2">
            <span className="text-muted">{t('predictionsScalarBreakeven')}</span>
            <span className="font-semibold text-ink">
              {formatScalarValue(impliedScalarAtExec, outcome.scalarBounds.unit)}
            </span>
          </div>
        )}
      </Card>

      <ErrorLine errorId={errorId ?? 'predictionsOrderSubmitFailed'}>{errorMsg}</ErrorLine>
    </SubPageLayout>
  );
};
