import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { AmountInput } from 'components/AmountInput';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import {
  Button,
  Card,
  ErrorLine,
  Notice,
  Pill,
  PositionHealthBar,
  SegmentedControl,
  Skeleton,
  Slider,
  SwipeToConfirm,
  Toggle
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { useKeyboardOpen } from 'lib/mobile/keyboard-inset';
import type { HyperliquidOrderGrouping, HyperliquidWireOrderType } from 'lib/perps/canonicalize';
import { PERPS_MIN_ORDER_NOTIONAL_USD } from 'lib/perps/config';
import { classifyHyperliquidError, PerpsError } from 'lib/perps/errors';
import type { PlaceOrderLegInput } from 'lib/perps/exchange-client';
import {
  classifyPositionHealth,
  computeDistanceToLiqPct,
  computeOneWayPreview,
  estimateInitialMargin,
  estimateLiquidationPrice,
  validateTpSl
} from 'lib/perps/margin';
import {
  computeMarketLimitPrice,
  isAboveMinNotional,
  quantizePerpsPrice,
  quantizePerpsSize
} from 'lib/perps/precision';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsOrderType, PerpsTif } from 'lib/perps/types';
import { isMobile } from 'lib/platform';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { computeEffectiveBuilderFee } from 'lib/rewards/fee-tier';
import { selectEffectiveFeeTierId, useRewardsStore } from 'lib/rewards/store';
import { formatRewardsTierLabel } from 'lib/rewards/tiers';
import { classifyError } from 'lib/telemetry';
import { reportOperation } from 'lib/telemetry/report-operation';
import {
  toPerpsOrderErrorCode,
  type PerpsOrderErrorCode,
  type PerpsOrderSubmitOrigin,
  type UiEvidenceInput
} from 'lib/telemetry/ui-producer-diagnostics';
import { cn } from 'lib/ui/util';
import { goBack, useLocation } from 'lib/woozie';
import { useOptionalCommandDrafts } from 'screens/command/command-drafts';

import { formatLeverageBadge, formatPctBadge } from './formatters';
import { FundingSourceDrawer } from './FundingSourceDrawer';
import { PerpsOnboarding } from './PerpsOnboarding';
import { usePerpsRuntime } from './usePerpsRuntime';

const PCT_PRESETS = [0.25, 0.5, 0.75, 1] as const;

function buildLeveragePresets(maxLev: number): number[] {
  const candidates = [1, 2, 5, 10, 20, maxLev];
  return Array.from(new Set(candidates.filter(v => v >= 1 && v <= maxLev))).sort((a, b) => a - b);
}

function parseQueryOrderInit(search: string): {
  side?: 'long' | 'short';
  orderType?: PerpsOrderType;
  price?: string;
} {
  try {
    const params = new URLSearchParams(search);
    const sideParam = params.get('side');
    const typeParam = params.get('orderType');
    const priceParam = params.get('price');
    const side = sideParam === 'long' || sideParam === 'short' ? sideParam : undefined;
    const orderType =
      typeParam === 'market' || typeParam === 'limit' || typeParam === 'stopMarket' || typeParam === 'stopLimit'
        ? typeParam
        : undefined;
    const price = priceParam && Number(priceParam) > 0 ? priceParam : undefined;
    return { side, orderType, price };
  } catch {
    return {};
  }
}

function perpsOrderErrorCodeOf(error: unknown): PerpsOrderErrorCode {
  try {
    const classified = classifyHyperliquidError(error);
    const code =
      classified.code === 'UNKNOWN' && error instanceof PerpsError
        ? classifyHyperliquidError(error.message).code
        : classified.code;
    return toPerpsOrderErrorCode(code);
  } catch {
    return 'unknown';
  }
}

function parsePositiveDecimal(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bn = new BigNumber(trimmed);
  if (!bn.isFinite() || bn.lte(0)) return null;
  const num = bn.toNumber();
  return Number.isFinite(num) && num > 0 ? num : null;
}

export interface PerpsOrderEntryProps {
  coin: string;
}

interface PerpsOrderConfirmButtonProps {
  side: 'long' | 'short';
  coin: string;
  submitting: boolean;
  canSubmit: boolean;
  onConfirm: () => void;
}

const PerpsOrderConfirmButton: FC<PerpsOrderConfirmButtonProps> = ({
  side,
  coin,
  submitting,
  canSubmit,
  onConfirm
}) => {
  const { t } = useTranslation();

  if (isMobile()) {
    const label = submitting ? t('perpsSwipeSubmitting') : side === 'long' ? t('perpsSwipeLong') : t('perpsSwipeShort');
    return (
      <SwipeToConfirm
        accent="perps"
        label={label}
        disabled={!canSubmit}
        loading={submitting}
        data-testid="perps-order-swipe"
        onConfirm={onConfirm}
      />
    );
  }

  return (
    <Button
      accent="perps"
      title={side === 'long' ? t('perpsOpenLongCta', { coin }) : t('perpsOpenShortCta', { coin })}
      isLoading={submitting}
      disabled={!canSubmit}
      className="w-full max-w-none"
      data-testid="perps-order-swipe"
      onClick={onConfirm}
    />
  );
};

/**
 * Consolidated Perpetuals order entry supporting Simple & Pro controls, One-Way netting preview,
 * stale-feed protection, explicit $1 unactivated burner warning, and a docked Liquidation Risk Ribbon.
 */
export const PerpsOrderEntry: FC<PerpsOrderEntryProps> = ({ coin }) => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const location = useLocation();
  const commandDrafts = useOptionalCommandDrafts();
  const perpsDraft = commandDrafts?.readDraft('perps');
  const runtime = usePerpsRuntime();
  const command = useFlowPresentation() === 'command';
  const {
    closeOnly,
    snapshot: configSnapshot,
    perpsConfig,
    accountPublicKey,
    exchangeClient,
    infoClient,
    refreshSnapshot
  } = runtime;

  const prefsHydrated = usePerpsStore(state => state.prefsHydrated);
  const acceptedTermsVersion = usePerpsStore(state => state.acceptedTermsVersion);
  const requiredTerms = perpsConfig?.termsVersion || 'v1';
  const termsAccepted = closeOnly || acceptedTermsVersion === requiredTerms;
  const proMode = usePerpsStore(state => state.proMode);
  const slippageBps = usePerpsStore(state => state.slippageBps);
  const builderFeeConsentedBps = usePerpsStore(state => state.builderFeeConsentedBps);
  const builderFeeConsentedByAddress = usePerpsStore(state => state.builderFeeConsentedByAddress);
  const setBuilderFeeConsent = usePerpsStore(state => state.setBuilderFeeConsent);
  const feeTierId = useRewardsStore(selectEffectiveFeeTierId);
  const rewardsConfig = selectRewardsConfig(configSnapshot);
  const feedStale = usePerpsStore(state => state.feedStale);
  const markets = usePerpsStore(state => state.markets);
  const mids = usePerpsStore(state => state.mids);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);

  const keyboardOpen = useKeyboardOpen();
  const queryInit = useMemo(() => parseQueryOrderInit(location.search), [location.search]);

  const market = useMemo(() => markets.find(m => m.coin === coin), [coin, markets]);
  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const ceilingBuilderFeeBps = Math.max(0, perpsConfig?.maxBuilderFeeBps ?? 0);
  const feeSummary = useMemo(
    () =>
      computeEffectiveBuilderFee('perps', feeTierId, ceilingBuilderFeeBps, {
        obsidianOmitsBuilder: rewardsConfig?.obsidianOmitsBuilder === true
      }),
    [ceilingBuilderFeeBps, feeTierId, rewardsConfig?.obsidianOmitsBuilder]
  );
  const addressKey = activeBurner?.address?.toLowerCase() ?? '';
  const addrConsent = addressKey ? builderFeeConsentedByAddress?.[addressKey] : undefined;
  const hasPerAddressConsents = Object.keys(builderFeeConsentedByAddress ?? {}).length > 0;
  const consentedForBurner =
    addrConsent !== undefined
      ? addrConsent
      : !hasPerAddressConsents && burners.length <= 1
        ? builderFeeConsentedBps
        : 0;
  const burnerSnapshot = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const existingPosition = useMemo(
    () => burnerSnapshot?.clearinghouse?.assetPositions.find(p => p.position.coin === coin)?.position ?? null,
    [burnerSnapshot, coin]
  );
  const hasOpenPosition = existingPosition !== null && Number(existingPosition.szi) !== 0;
  const positionLeverage = hasOpenPosition ? existingPosition.leverage : undefined;
  const lockedMarginMode = market?.onlyIsolated ? 'isolated' : positionLeverage?.type;

  const maxLeverage = Math.max(1, Math.min(market?.maxLeverage ?? 40, perpsConfig?.maxLeverage ?? 40));
  const initialDraft = perpsDraft && perpsDraft.coin === coin ? perpsDraft : undefined;
  const scopeKey = `${coin}:${activeBurner?.index ?? ''}`;

  const [side, setSide] = useState<'long' | 'short'>(() => queryInit.side ?? initialDraft?.side ?? 'long');
  const [orderType, setOrderType] = useState<PerpsOrderType>(
    () => queryInit.orderType ?? initialDraft?.orderType ?? 'market'
  );
  const [tif, setTif] = useState<'Gtc' | 'Ioc' | 'Alo'>(() =>
    initialDraft?.tif === 'Ioc' || initialDraft?.tif === 'Alo' ? initialDraft.tif : 'Gtc'
  );
  const [reduceOnly, setReduceOnly] = useState<boolean>(() => initialDraft?.reduceOnly ?? false);
  const [marginOverride, setMarginOverride] = useState<{ scopeKey: string; mode: 'cross' | 'isolated' } | null>(null);
  const [leverageOverride, setLeverageOverride] = useState<{ scopeKey: string; value: number } | null>(null);
  const marginMode: 'cross' | 'isolated' =
    lockedMarginMode ??
    (marginOverride?.scopeKey === scopeKey ? marginOverride.mode : (initialDraft?.marginMode ?? 'cross'));
  const leverage = Math.min(
    maxLeverage,
    Math.max(
      1,
      leverageOverride?.scopeKey === scopeKey
        ? leverageOverride.value
        : (initialDraft?.leverage ?? positionLeverage?.value ?? Math.min(10, maxLeverage))
    )
  );
  const [sizeStr, setSizeStr] = useState(() => initialDraft?.size ?? '');
  const [limitPriceStr, setLimitPriceStr] = useState(() => queryInit.price ?? initialDraft?.limitPrice ?? '');
  const [triggerPriceStr, setTriggerPriceStr] = useState(() => initialDraft?.triggerPrice ?? '');
  const [tpStr, setTpStr] = useState(() => initialDraft?.takeProfit ?? '');
  const [slStr, setSlStr] = useState(() => initialDraft?.stopLoss ?? '');
  const [fundingOpen, setFundingOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [orderSubmitted, setOrderSubmitted] = useState(false);
  const [partialSubmitted, setPartialSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitErrorDiagnostics, setSubmitErrorDiagnostics] = useState<UiEvidenceInput | undefined>(undefined);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;
  const activeBurnerAddressRef = useRef(activeBurner?.address);
  activeBurnerAddressRef.current = activeBurner?.address;
  const pageActive = usePageActive();
  const pageActiveRef = useRef(pageActive);
  pageActiveRef.current = pageActive;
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

  useEffect(() => {
    setOrderSubmitted(false);
    setPartialSubmitted(false);
  }, [coin, accountPublicKey, activeBurner?.index]);

  useEffect(() => {
    if (queryInit.price) {
      setLimitPriceStr(queryInit.price);
    }
  }, [queryInit.price]);

  const markPxStr = mids[coin] ?? market?.markPx ?? '0';
  const markPxNum = Number(markPxStr);
  const usesLimitPrice = orderType === 'limit' || orderType === 'stopLimit';
  const usesTriggerPrice = orderType === 'stopMarket' || orderType === 'stopLimit';

  const parsedLimitPrice = parsePositiveDecimal(limitPriceStr);
  const parsedTriggerPrice = parsePositiveDecimal(triggerPriceStr);
  const parsedRawSize = parsePositiveDecimal(sizeStr);
  const quantizedSize = market && parsedRawSize !== null ? quantizePerpsSize(sizeStr.trim(), market.szDecimals) : '0';
  const effectivePriceStr = usesLimitPrice && parsedLimitPrice !== null ? limitPriceStr.trim() : markPxStr;
  const effectivePriceNum = Number(effectivePriceStr);
  const sizeNum = Number(quantizedSize);

  const availableMarginBn = useMemo(() => {
    if (!burnerSnapshot) return new BigNumber(0);
    const withdrawable = new BigNumber(burnerSnapshot.withdrawableUsd);
    const totalEq = new BigNumber(burnerSnapshot.accountValueUsd);
    const used = new BigNumber(burnerSnapshot.clearinghouse?.marginSummary.totalMarginUsed ?? 0);
    const free = totalEq.isFinite() && used.isFinite() ? BigNumber.max(0, totalEq.minus(used)) : new BigNumber(0);
    return BigNumber.max(withdrawable.isFinite() ? withdrawable : 0, free);
  }, [burnerSnapshot]);
  const availableMarginNum = availableMarginBn.toNumber();

  const requiredMarginBn = useMemo(() => {
    if (!Number.isFinite(sizeNum) || sizeNum <= 0 || !Number.isFinite(effectivePriceNum) || effectivePriceNum <= 0) {
      return new BigNumber(0);
    }
    if (reduceOnly) return new BigNumber(0);
    const notional = new BigNumber(sizeNum).times(effectivePriceNum);
    return estimateInitialMargin(notional, leverage);
  }, [effectivePriceNum, leverage, reduceOnly, sizeNum]);

  const hasTpslInput = !reduceOnly && (tpStr.trim() !== '' || slStr.trim() !== '');
  const builderEligible =
    feeSummary.builderEnabled &&
    !reduceOnly &&
    !hasTpslInput &&
    !closeOnly &&
    ceilingBuilderFeeBps > 0 &&
    Boolean(perpsConfig?.builderAddress);

  const estFeeBn = useMemo(() => {
    if (!Number.isFinite(sizeNum) || sizeNum <= 0 || !Number.isFinite(effectivePriceNum) || effectivePriceNum <= 0) {
      return new BigNumber(0);
    }
    const builderRate = builderEligible ? feeSummary.effectiveFeeBps / 10_000 : 0;
    return new BigNumber(sizeNum).times(effectivePriceNum).times(0.00035 + builderRate);
  }, [builderEligible, effectivePriceNum, feeSummary.effectiveFeeBps, sizeNum]);

  const estLiqBn = useMemo(() => {
    if (
      !market ||
      !Number.isFinite(sizeNum) ||
      sizeNum <= 0 ||
      !Number.isFinite(effectivePriceNum) ||
      effectivePriceNum <= 0
    ) {
      return null;
    }
    return estimateLiquidationPrice({
      isLong: side === 'long',
      entryPrice: effectivePriceNum,
      size: sizeNum,
      leverage,
      marginMode,
      crossAccountValue: availableMarginNum > 0 ? availableMarginNum : undefined,
      maxLeverage: market.maxLeverage
    });
  }, [availableMarginNum, effectivePriceNum, leverage, marginMode, market, side, sizeNum]);

  const distToLiqPct = useMemo(
    () => (markPxNum > 0 ? computeDistanceToLiqPct(markPxNum, estLiqBn, side === 'long') : null),
    [estLiqBn, markPxNum, side]
  );

  const oneWayPreview = useMemo(() => {
    if (
      !existingPosition ||
      !Number.isFinite(sizeNum) ||
      sizeNum <= 0 ||
      !Number.isFinite(effectivePriceNum) ||
      effectivePriceNum <= 0
    ) {
      return null;
    }
    return computeOneWayPreview(
      { szi: existingPosition.szi, entryPx: existingPosition.entryPx },
      side,
      sizeNum,
      effectivePriceNum
    );
  }, [effectivePriceNum, existingPosition, side, sizeNum]);

  const tpSlValidation = useMemo(() => {
    if ((!tpStr || tpStr.trim() === '') && (!slStr || slStr.trim() === '')) {
      return { valid: true as const };
    }
    if (!Number.isFinite(effectivePriceNum) || effectivePriceNum <= 0) {
      return { valid: true as const };
    }
    return validateTpSl({
      isLong: side === 'long',
      entryOrMarkPrice: effectivePriceNum,
      liqPrice: estLiqBn,
      takeProfit: tpStr,
      stopLoss: slStr
    });
  }, [effectivePriceNum, estLiqBn, side, slStr, tpStr]);

  const hasValidSize = Number.isFinite(sizeNum) && sizeNum > 0;
  const belowMinNotional =
    hasValidSize &&
    !reduceOnly &&
    Number.isFinite(effectivePriceNum) &&
    effectivePriceNum > 0 &&
    !isAboveMinNotional(effectivePriceNum, sizeNum);

  const insufficientMargin = !reduceOnly && hasValidSize && requiredMarginBn.gt(availableMarginNum);
  const hidePostSubmitValidation = submitting || orderSubmitted;
  const showInsufficientMargin = !hidePostSubmitValidation && insufficientMargin;
  const staleBlocked = feedStale && !reduceOnly;
  const triggerMissing = usesTriggerPrice && parsedTriggerPrice === null;
  const limitMissing = usesLimitPrice && parsedLimitPrice === null;

  const canSubmit =
    termsAccepted &&
    !closeOnly &&
    !staleBlocked &&
    !submitting &&
    !partialSubmitted &&
    Boolean(market && exchangeClient && activeBurner && accountPublicKey) &&
    hasValidSize &&
    !belowMinNotional &&
    !insufficientMargin &&
    !triggerMissing &&
    !limitMissing &&
    tpSlValidation.valid;

  const sideItems = useMemo(
    () => [
      { id: 'long' as const, label: t('perpsLong') },
      { id: 'short' as const, label: t('perpsShort') }
    ],
    [t]
  );

  const orderTypeItems = useMemo(() => {
    const base = [
      { id: 'market' as const, label: t('perpsOrderTypeMarket') },
      { id: 'limit' as const, label: t('perpsOrderTypeLimit') }
    ];
    if (!proMode) return base;
    return [
      ...base,
      { id: 'stopMarket' as const, label: t('perpsOrderTypeStopMarket') },
      { id: 'stopLimit' as const, label: t('perpsOrderTypeStopLimit') }
    ];
  }, [proMode, t]);

  const marginModeItems = useMemo(
    () => [
      { id: 'cross' as const, label: t('perpsMarginCross'), disabled: hasOpenPosition },
      { id: 'isolated' as const, label: t('perpsMarginIsolated'), disabled: hasOpenPosition }
    ],
    [hasOpenPosition, t]
  );

  const tifItems = useMemo(
    () => [
      { id: 'Gtc' as const, label: t('perpsTifGtc') },
      { id: 'Ioc' as const, label: t('perpsTifIoc') },
      { id: 'Alo' as const, label: t('perpsTifAlo') }
    ],
    [t]
  );

  const leveragePresets = useMemo(() => buildLeveragePresets(maxLeverage), [maxLeverage]);

  const applyMarginFraction = (fraction: number) => {
    const effectivePriceBn = new BigNumber(effectivePriceStr);
    if (!market || availableMarginBn.lte(0) || !effectivePriceBn.isFinite() || effectivePriceBn.lte(0)) return;
    const rawSize = availableMarginBn.times(fraction).times(leverage).div(effectivePriceBn);
    setSizeStr(quantizePerpsSize(rawSize, market.szDecimals));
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
    if (
      !termsAccepted ||
      !canSubmit ||
      !market ||
      !exchangeClient ||
      !activeBurner ||
      !accountPublicKey ||
      submittingRef.current
    ) {
      return;
    }
    const token = ++submissionTokenRef.current;
    submissionAbortRef.current?.abort();
    const controller = new AbortController();
    submissionAbortRef.current = controller;
    const signal = controller.signal;
    lockTokenRef.current = token;
    submittingRef.current = true;
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerAddress = activeBurner.address;
    const isSubmissionCurrent = () =>
      mountedRef.current &&
      pageActiveRef.current &&
      !signal.aborted &&
      lockTokenRef.current === token &&
      accountPublicKeyRef.current === capturedAccountKey &&
      activeBurnerAddressRef.current === capturedBurnerAddress;

    setSubmitting(true);
    setSubmitError(null);
    setSubmitErrorDiagnostics(undefined);
    const startedAt = performance.now();
    const isBuy = side === 'long';
    const szDecimals = market.szDecimals;
    let placed = false;
    let submitStep: PerpsOrderSubmitOrigin = 'ensure_agent_approved';

    try {
      await exchangeClient.ensureAgentApproved(accountPublicKey, activeBurner.index);
      if (!isSubmissionCurrent()) return;
      const matchesExistingLeverage =
        positionLeverage !== undefined && positionLeverage.type === marginMode && positionLeverage.value === leverage;
      if (!reduceOnly && !matchesExistingLeverage) {
        submitStep = 'update_leverage';
        await exchangeClient.updateLeverage(
          accountPublicKey,
          activeBurner.index,
          activeBurner.address,
          market.assetIndex,
          marginMode === 'cross',
          leverage
        );
        if (!isSubmissionCurrent()) return;
      }

      submitStep = 'prepare_order';
      const quantizedSize = quantizePerpsSize(sizeStr, szDecimals);
      let primaryOrderType: HyperliquidWireOrderType;
      let primaryPrice: string;

      if (orderType === 'market') {
        primaryPrice = computeMarketLimitPrice(markPxNum, isBuy, slippageBps, szDecimals);
        primaryOrderType = { limit: { tif: 'FrontendMarket' } };
      } else if (orderType === 'limit') {
        primaryPrice = quantizePerpsPrice(limitPriceStr, szDecimals, isBuy ? 'buy' : 'sell');
        primaryOrderType = { limit: { tif: tif as PerpsTif } };
      } else if (orderType === 'stopMarket') {
        const triggerPx = quantizePerpsPrice(triggerPriceStr, szDecimals);
        primaryPrice = computeMarketLimitPrice(triggerPriceStr, isBuy, slippageBps, szDecimals);
        primaryOrderType = { trigger: { isMarket: true, triggerPx, tpsl: 'sl' } };
      } else {
        const triggerPx = quantizePerpsPrice(triggerPriceStr, szDecimals);
        primaryPrice = quantizePerpsPrice(limitPriceStr, szDecimals, isBuy ? 'buy' : 'sell');
        primaryOrderType = { trigger: { isMarket: false, triggerPx, tpsl: 'sl' } };
      }

      const orders: PlaceOrderLegInput[] = [
        {
          asset: market.assetIndex,
          coin: market.coin,
          isBuy,
          price: primaryPrice,
          size: quantizedSize,
          reduceOnly,
          orderType: primaryOrderType
        }
      ];

      let hasTpsl = false;
      if (!reduceOnly && tpStr.trim() !== '') {
        hasTpsl = true;
        const tpPx = quantizePerpsPrice(tpStr, szDecimals);
        orders.push({
          asset: market.assetIndex,
          coin: market.coin,
          isBuy: !isBuy,
          price: computeMarketLimitPrice(tpPx, !isBuy, slippageBps, szDecimals),
          size: quantizedSize,
          reduceOnly: true,
          orderType: { trigger: { isMarket: true, triggerPx: tpPx, tpsl: 'tp' } }
        });
      }
      if (!reduceOnly && slStr.trim() !== '') {
        hasTpsl = true;
        const slPx = quantizePerpsPrice(slStr, szDecimals);
        orders.push({
          asset: market.assetIndex,
          coin: market.coin,
          isBuy: !isBuy,
          price: computeMarketLimitPrice(slPx, !isBuy, slippageBps, szDecimals),
          size: quantizedSize,
          reduceOnly: true,
          orderType: { trigger: { isMarket: true, triggerPx: slPx, tpsl: 'sl' } }
        });
      }

      const grouping: HyperliquidOrderGrouping = hasTpsl ? 'normalTpsl' : 'na';
      const needsBuilderApproval =
        feeSummary.builderEnabled &&
        ceilingBuilderFeeBps > 0 &&
        Boolean(perpsConfig?.builderAddress) &&
        !reduceOnly &&
        !hasTpsl &&
        !closeOnly &&
        consentedForBurner < ceilingBuilderFeeBps;
      if (needsBuilderApproval && perpsConfig?.builderAddress) {
        submitStep = 'approve_builder_fee';
        await exchangeClient.approveBuilderFee(
          perpsConfig.isTestnet ? 'testnet' : 'mainnet',
          accountPublicKey,
          activeBurner.index,
          activeBurner.address,
          perpsConfig.builderAddress as Address,
          ceilingBuilderFeeBps
        );
        if (!isSubmissionCurrent()) return;
        setBuilderFeeConsent(ceilingBuilderFeeBps, activeBurner.address);
      }
      submitStep = 'place_order';

      const builder =
        feeSummary.builderEnabled &&
        !reduceOnly &&
        !hasTpsl &&
        !closeOnly &&
        ceilingBuilderFeeBps > 0 &&
        perpsConfig?.builderAddress
          ? { address: perpsConfig.builderAddress as Address, feeBps: feeSummary.effectiveFeeBps }
          : null;

      if (!isSubmissionCurrent()) return;
      placed = true;
      orderInFlightRef.current = {
        token,
        accountPublicKey: capturedAccountKey,
        burnerAddress: capturedBurnerAddress
      };
      let res;
      try {
        res = await exchangeClient.placeOrder({
          accountPublicKey,
          burnerIndex: activeBurner.index,
          burnerAddress: activeBurner.address,
          orders,
          grouping,
          builder
        });
      } finally {
        if (orderInFlightRef.current?.token === token) {
          orderInFlightRef.current = null;
        }
      }

      if (res?.partialErrors?.length) {
        reportOperation({
          operation: 'perps_order',
          result: 'errored',
          errorKind: classifyError(res.partialErrors[0]?.error),
          durationMs: Math.round(performance.now() - startedAt)
        });
        if (!isSubmissionCurrent()) return;
        setPartialSubmitted(true);
        setSubmitError(t('perpsOrderSubmitFailed'));
        setSubmitErrorDiagnostics({
          kind: 'perps_order_submit',
          perpsOrderSubmitOrigin: 'partial_errors',
          perpsOrderErrorCode: perpsOrderErrorCodeOf(res.partialErrors[0]?.error)
        });
        await refreshSnapshot(activeBurner.index, signal);
        return;
      }

      reportOperation({
        operation: 'perps_order',
        result: 'completed',
        durationMs: Math.round(performance.now() - startedAt)
      });
      if (!isSubmissionCurrent()) return;
      await refreshSnapshot(activeBurner.index, signal);
      if (isSubmissionCurrent()) {
        setOrderSubmitted(true);
        goBack();
      }
    } catch (error) {
      if (placed || isSubmissionCurrent()) {
        reportOperation({
          operation: 'perps_order',
          result: 'errored',
          errorKind: classifyError(error),
          durationMs: Math.round(performance.now() - startedAt)
        });
      }
      if (isSubmissionCurrent()) {
        setSubmitError(t('perpsOrderSubmitFailed'));
        setSubmitErrorDiagnostics({
          kind: 'perps_order_submit',
          perpsOrderSubmitOrigin: submitStep,
          perpsOrderErrorCode: perpsOrderErrorCodeOf(error)
        });
      }
    } finally {
      releaseLockRef.current(token);
    }
  };

  const oneWayText = useMemo(() => {
    if (!oneWayPreview) return '';
    const sideWord = oneWayPreview.resultingSide === 'short' ? t('perpsShort') : t('perpsLong');
    switch (oneWayPreview.effect) {
      case 'open':
        return t('perpsOneWayEffectOpen', { side: sideWord, size: oneWayPreview.resultingSzi, coin });
      case 'increase':
        return t('perpsOneWayEffectIncrease', { side: sideWord, size: oneWayPreview.resultingSzi, coin });
      case 'reduce':
        return t('perpsOneWayEffectReduce', { size: oneWayPreview.resultingSzi, coin });
      case 'close':
        return t('perpsOneWayEffectClose');
      case 'flip':
        return t('perpsOneWayEffectFlip', { side: sideWord, size: oneWayPreview.resultingSzi, coin });
    }
  }, [coin, oneWayPreview, t]);

  const liqPriceDisplay = !showInsufficientMargin && estLiqBn ? formatUsdDisplay(estLiqBn) : t('unavailable');
  const hasDistance = distToLiqPct !== null && Number.isFinite(distToLiqPct);

  const riskRibbonFooter = (
    <div
      data-testid="perps-risk-ribbon"
      data-compact={keyboardOpen ? 'true' : 'false'}
      className="flex w-full flex-col gap-2"
    >
      {!showInsufficientMargin && hasDistance && (
        <PositionHealthBar
          health={classifyPositionHealth(distToLiqPct)}
          distanceToLiqPct={distToLiqPct}
          compact={keyboardOpen}
          label={t('perpsDistanceToLiq', { pct: distToLiqPct.toFixed(1) })}
          aria-label={t('perpsHealthAriaLabel')}
        />
      )}

      {keyboardOpen ? (
        <div className="flex items-center justify-between text-caption tabular-nums text-muted">
          <span>{`${t('perpsEstLiqPrice')}: ${liqPriceDisplay}`}</span>
          <span>{`${t('perpsReqMargin')}: ${formatUsdDisplay(requiredMarginBn)}`}</span>
        </div>
      ) : (
        <div className="grid grid-cols-4 gap-2 text-center text-caption tabular-nums">
          <div className="flex flex-col">
            <span className="text-muted">{t('perpsEstEntry')}</span>
            <span className="text-ink font-semibold">{formatUsdDisplay(effectivePriceStr)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-muted">{t('perpsEstLiqPrice')}</span>
            <span className="text-ink font-semibold">{liqPriceDisplay}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-muted">{t('perpsReqMargin')}</span>
            <span className="text-ink font-semibold">{formatUsdDisplay(requiredMarginBn)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-muted">{t('perpsEstFee')}</span>
            <span className="text-ink font-semibold">{formatUsdDisplay(estFeeBn)}</span>
          </div>
        </div>
      )}

      {isRewardsUiEnabled() &&
        feeSummary.maxTenths > 0 &&
        feeSummary.discountActive &&
        Boolean(perpsConfig?.builderAddress) &&
        !reduceOnly &&
        !hasTpslInput &&
        !closeOnly && (
          <div className="flex justify-end">
            <Pill size="sm" tone="positive" data-testid="perps-fee-tier-pill">
              {`${formatRewardsTierLabel(feeTierId, t)} · -${Math.round(feeSummary.discountBps / 100)}%`}
            </Pill>
          </div>
        )}

      <ErrorLine errorId="perpsOrderSubmitFailed" errorDiagnostics={submitErrorDiagnostics}>
        {submitError}
      </ErrorLine>

      <PerpsOrderConfirmButton
        side={side}
        coin={coin}
        submitting={submitting}
        canSubmit={canSubmit}
        onConfirm={() => void handleSubmit()}
      />
    </div>
  );

  const activationBadge = (
    <Pill size="sm" tone={burnerSnapshot?.activated ? 'positive' : 'warning'}>
      {burnerSnapshot?.activated ? t('perpsActivatedBadge') : t('perpsUnactivatedBadge')}
    </Pill>
  );

  if (!termsAccepted) {
    return (
      <SubPageLayout
        data-testid="perps-trade"
        data-coin={coin}
        title={t('perpsTradeTitle', { coin })}
        onBack={handleBack}
      >
        {!prefsHydrated ? (
          <Skeleton className="h-32 w-full rounded-2xl" />
        ) : (
          <PerpsOnboarding termsVersion={requiredTerms} maxLeverage={perpsConfig?.maxLeverage ?? 40} />
        )}
      </SubPageLayout>
    );
  }

  return (
    <SubPageLayout
      data-testid="perps-trade"
      data-coin={coin}
      title={t('perpsTradeTitle', { coin })}
      onBack={handleBack}
      footer={riskRibbonFooter}
      headerActions={command ? undefined : activationBadge}
    >
      {command && <div className="flex justify-end">{activationBadge}</div>}
      {burnerSnapshot && !burnerSnapshot.activated && (
        <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
          {t('perpsUnactivatedFeeNotice')}
        </Notice>
      )}

      {feedStale && !reduceOnly && (
        <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
          {t('perpsStaleOpenBlocked')}
        </Notice>
      )}

      <SegmentedControl
        items={sideItems}
        value={side}
        onChange={setSide}
        layout="fill"
        size="md"
        accent="perps"
        aria-label={t('perpsTradeTitle', { coin })}
      />

      <SegmentedControl
        items={orderTypeItems}
        value={orderType}
        onChange={setOrderType}
        layout="scroll"
        size="sm"
        accent="perps"
        className="shrink-0"
        aria-label={t('perpsOrderTypeMarket')}
      />

      {market?.onlyIsolated ? (
        <Notice tone="neutral">{t('perpsOnlyIsolatedNotice')}</Notice>
      ) : (
        <SegmentedControl
          items={marginModeItems}
          value={marginMode}
          onChange={mode => setMarginOverride({ scopeKey, mode })}
          layout="fill"
          size="sm"
          accent="perps"
          aria-label={t('perpsMarginCross')}
        />
      )}

      <Card surface="fill" padding="tile" className="flex flex-col gap-3">
        <div className="flex items-center justify-between text-body-sm">
          <span className="text-muted">{t('perpsLeverageLabel')}</span>
          <span className="font-semibold text-ink tabular-nums">{formatLeverageBadge(leverage)}</span>
        </div>
        <Slider
          min={1}
          max={maxLeverage}
          value={leverage}
          presets={leveragePresets}
          formatPreset={formatLeverageBadge}
          onChange={value => setLeverageOverride({ scopeKey, value })}
          accent="perps"
          aria-label={t('perpsLeverageLabel')}
          data-testid="perps-leverage-slider"
        />
      </Card>

      {usesTriggerPrice && (
        <Card surface="fill" padding="tile" className="border border-hairline">
          <AmountInput
            value={triggerPriceStr}
            preservePrecision
            decimalsLimit={8}
            size="compact"
            prefix="$"
            accent="perps"
            placeholder={t('perpsPricePlaceholder')}
            label={t('perpsTriggerPriceLabel')}
            aria-label={t('perpsTriggerPriceLabel')}
            data-testid="perps-trigger-price-input"
            onValueChange={value => setTriggerPriceStr(value ?? '')}
          />
        </Card>
      )}

      {usesLimitPrice && (
        <Card surface="fill" padding="tile" className="border border-hairline">
          <AmountInput
            value={limitPriceStr}
            preservePrecision
            decimalsLimit={8}
            size="compact"
            prefix="$"
            accent="perps"
            placeholder={t('perpsPricePlaceholder')}
            label={t('perpsLimitPriceLabel')}
            aria-label={t('perpsLimitPriceLabel')}
            data-testid="perps-limit-price-input"
            onValueChange={value => setLimitPriceStr(value ?? '')}
          />
        </Card>
      )}

      <Card surface="fill" padding="tile" className="flex flex-col gap-3 border border-hairline">
        <AmountInput
          value={sizeStr}
          preservePrecision
          decimalsLimit={Math.max(market?.szDecimals ?? 6, 8)}
          accent="perps"
          placeholder={t('perpsSizePlaceholder')}
          label={
            <div className="flex items-center justify-between text-caption text-muted">
              <span>{t('perpsSizeLabel', { coin })}</span>
              <span className="tabular-nums">
                {t('perpsAvailableMargin', {
                  amount: formatUsdDisplay(availableMarginNum)
                })}
              </span>
            </div>
          }
          aria-label={t('perpsSizeLabel', { coin })}
          unitControl={<span className="text-caption font-semibold text-muted">{coin}</span>}
          data-testid="perps-size-input"
          onValueChange={value => setSizeStr(value ?? '')}
        />
        <div className="grid grid-cols-4 gap-2">
          {PCT_PRESETS.map(fraction => (
            <button
              key={fraction}
              type="button"
              onClick={() => applyMarginFraction(fraction)}
              className="rounded-lg border border-hairline bg-page py-1.5 text-caption font-semibold text-ink hover:bg-fill-pressed"
            >
              {formatPctBadge(fraction)}
            </button>
          ))}
        </div>
      </Card>

      {proMode && usesLimitPrice && (
        <div className="flex flex-col gap-1">
          <span className="text-label text-muted">{t('perpsTifLabel')}</span>
          <SegmentedControl
            items={tifItems}
            value={tif}
            onChange={setTif}
            layout="fill"
            size="sm"
            accent="perps"
            aria-label={t('perpsTifLabel')}
          />
        </div>
      )}

      {(proMode || feedStale) && (
        <div className="flex items-center justify-between rounded-2xl border border-hairline bg-fill px-3 py-2.5">
          <span className="text-body-sm text-ink">{t('perpsReduceOnlyLabel')}</span>
          <Toggle
            checked={reduceOnly}
            onCheckedChange={setReduceOnly}
            accent="perps"
            aria-label={t('perpsReduceOnlyLabel')}
            data-testid="perps-reduce-only-toggle"
          />
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <Card surface="fill" padding="none" className="border border-hairline p-3">
          <AmountInput
            value={tpStr}
            preservePrecision
            decimalsLimit={8}
            size="compact"
            prefix="$"
            showDivider={false}
            accent="perps"
            placeholder={t('perpsPricePlaceholder')}
            label={t('perpsTpLabel')}
            aria-label={t('perpsTpLabel')}
            data-testid="perps-tp-input"
            onValueChange={value => setTpStr(value ?? '')}
          />
        </Card>
        <Card surface="fill" padding="none" className="border border-hairline p-3">
          <AmountInput
            value={slStr}
            preservePrecision
            decimalsLimit={8}
            size="compact"
            prefix="$"
            showDivider={false}
            accent="perps"
            placeholder={t('perpsPricePlaceholder')}
            label={t('perpsSlLabel')}
            aria-label={t('perpsSlLabel')}
            data-testid="perps-sl-input"
            onValueChange={value => setSlStr(value ?? '')}
          />
        </Card>
      </div>

      {!hidePostSubmitValidation && !tpSlValidation.valid && (tpSlValidation.tpError || tpSlValidation.slError) && (
        <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
          {t((tpSlValidation.slError ?? tpSlValidation.tpError) as string)}
        </Notice>
      )}

      {belowMinNotional && (
        <ErrorLine errorId="perpsOrderValidationError">
          {t('perpsMinNotionalError', { min: PERPS_MIN_ORDER_NOTIONAL_USD })}
        </ErrorLine>
      )}

      {showInsufficientMargin && (
        <Notice
          tone="warning"
          title={t('perpsInsufficientMarginTitle')}
          icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
        >
          <div className="flex flex-col gap-2">
            <span>{t('perpsInsufficientMarginBody', { required: requiredMarginBn.toFixed(2) })}</span>
            <Button
              size="sm"
              accent="perps"
              title={t('perpsQuickFundCta')}
              data-testid="perps-open-quick-fund"
              onClick={() => setFundingOpen(true)}
            />
          </div>
        </Notice>
      )}

      {oneWayPreview && (
        <div
          data-testid="perps-one-way-preview"
          className={cn(
            'flex items-center justify-between rounded-2xl border border-hairline bg-accent-perps-tint px-3 py-2 text-caption'
          )}
        >
          <span className="text-muted">{t('perpsOneWayPreviewLabel')}</span>
          <span className="font-semibold text-accent-perps-ink">{oneWayText}</span>
        </div>
      )}

      {activeBurner && (
        <FundingSourceDrawer
          open={fundingOpen}
          onOpenChange={setFundingOpen}
          accountPublicKey={accountPublicKey}
          burnerIndex={activeBurner.index}
          burnerAddress={activeBurner.address}
          burnerActivated={burnerSnapshot?.activated ?? false}
          slippageBps={slippageBps}
          snapshot={configSnapshot}
          exchangeClient={exchangeClient}
          infoClient={infoClient}
          onFunded={() => {
            void refreshSnapshot(activeBurner.index);
          }}
        />
      )}
    </SubPageLayout>
  );
};
